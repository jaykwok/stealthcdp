import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { BrowserMcpSocketClientTransport } from './socket.ts';
import { PACKAGE } from '../version.ts';

export const CLI_SUBCOMMANDS = new Set([
  'open',
  'goto',
  'back',
  'forward',
  'reload',
  'tabs',
  'close',
  'snap',
  'find',
  'wait',
  'shot',
  'click',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'hover',
  'drag',
  'scroll',
  'dialog',
  'batch',
  'eval',
  'net',
  'console',
  'daemon',
]);

interface DaemonRecord {
  pid: number;
  path: string;
  token: string;
  startedAt: number;
}

export interface CliConnectionOverride {
  path: string;
  token: string;
  leaseId?: string;
}

export interface CliOutput {
  exitCode: number;
  stdout: string;
  stderr?: string;
  data?: unknown;
}

function daemonDir(): string {
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'stealthcdp');
  }
  const base =
    process.env.XDG_RUNTIME_DIR ?? process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  return join(base, 'stealthcdp');
}

function daemonStatePath(): string {
  return process.env.STEALTHCDP_CLI_STATE || join(daemonDir(), 'daemon.json');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readRawDaemonRecord(): Promise<DaemonRecord | undefined> {
  try {
    const raw = JSON.parse(await readFile(daemonStatePath(), 'utf8')) as Partial<DaemonRecord>;
    if (
      typeof raw.pid === 'number' &&
      Number.isInteger(raw.pid) &&
      raw.pid > 0 &&
      typeof raw.path === 'string' &&
      typeof raw.token === 'string'
    ) {
      return {
        pid: raw.pid,
        path: raw.path,
        token: raw.token,
        startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      };
    }
  } catch {}
  return undefined;
}

async function readDaemonRecord(): Promise<DaemonRecord | undefined> {
  const raw = await readRawDaemonRecord();
  return raw && isPidAlive(raw.pid) ? raw : undefined;
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

async function withDaemonLock<T>(task: () => Promise<T>): Promise<T> {
  const statePath = daemonStatePath();
  const stateDir = dirname(statePath);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700).catch(() => {});
  const lockPath = `${statePath}.lock`;
  const lockToken = `${process.pid}\n${Date.now()}\n${randomUUID()}\n`;
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(lockToken, 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const content = await readFile(lockPath, 'utf8');
        const [pidLine, tsLine] = content.split(/\r?\n/);
        const ownerPid = Number(pidLine);
        const createdAt = Number(tsLine);
        const stalePid = !Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidAlive(ownerPid);
        const expired = !Number.isFinite(createdAt) || Date.now() - createdAt > 30_000;
        if (stalePid || expired) {
          const reclaimPath = `${lockPath}.reclaim`;
          try {
            const reclaimHandle = await open(reclaimPath, 'wx', 0o600);
            try {
              const latest = await readFile(lockPath, 'utf8').catch(() => undefined);
              if (latest === content) await rm(lockPath, { force: true }).catch(() => {});
            } finally {
              await reclaimHandle.close();
              await rm(reclaimPath, { force: true }).catch(() => {});
            }
          } catch (reclaimErr) {
            if ((reclaimErr as NodeJS.ErrnoException).code === 'EEXIST') {
              await rm(reclaimPath, { force: true }).catch(() => {});
            }
          }
          continue;
        }
      } catch {
        // Lock disappeared or could not be read; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for stealthcdp daemon lock');
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  try {
    return await task();
  } finally {
    const current = await readFile(lockPath, 'utf8').catch(() => undefined);
    if (current === lockToken) await rm(lockPath, { force: true }).catch(() => {});
  }
}

async function writeDaemonStateAtomically(record: DaemonRecord): Promise<void> {
  const statePath = daemonStatePath();
  const stateDir = dirname(statePath);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700).catch(() => {});
  const tmpPath = `${statePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmpPath, JSON.stringify(record), { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(tmpPath, 0o600).catch(() => {});
  try {
    await rename(tmpPath, statePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
  if (process.platform !== 'win32') await chmod(statePath, 0o600).catch(() => {});
}

async function requestDaemonShutdown(
  conn: Pick<CliConnectionOverride, 'path' | 'token'>,
  timeoutMs = 2000,
): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let settled = false;
    let buffer = '';
    const socket = createConnection(conn.path);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.once('connect', () => {
      socket.write(
        JSON.stringify({ type: 'stealthcdp-auth', token: conn.token, action: 'shutdown' }) + '\n',
      );
    });
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) {
        if (buffer.length > 4096) finish(false);
        return;
      }
      try {
        const reply = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
        finish(reply.type === 'stealthcdp-auth' && reply.shutdown === true);
      } catch {
        finish(false);
      }
    });
  });
}

async function probeSocketConnection(conn: CliConnectionOverride): Promise<boolean> {
  const transport = new BrowserMcpSocketClientTransport({
    path: conn.path,
    token: conn.token,
    leaseId: conn.leaseId ?? 'cli',
    handshakeTimeout: 1500,
  });
  const client = new Client({ name: 'stealthcdp-cli', version: PACKAGE.version });
  try {
    await client.connect(transport);
    return true;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

async function ensureDaemon(launchFlags: string[] = []): Promise<DaemonRecord> {
  const existing = await readDaemonRecord();
  if (existing && (await probeSocketConnection({ path: existing.path, token: existing.token }))) {
    return existing;
  }
  return withDaemonLock(async () => {
    const lockedExisting = await readDaemonRecord();
    if (
      lockedExisting &&
      (await probeSocketConnection({ path: lockedExisting.path, token: lockedExisting.token }))
    ) {
      return lockedExisting;
    }
    const dir = daemonDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(dir, 0o700).catch(() => {});
    const resolvedDir = process.platform === 'win32' ? dir : await realpath(dir);
    let sockPath: string;
    if (process.platform === 'win32') {
      sockPath = `\\\\.\\pipe\\stealthcdp-cli-${randomUUID().slice(0, 12)}`;
    } else {
      const preferredUnixDir = process.env.STEALTHCDP_CLI_STATE
        ? await realpath(dirname(daemonStatePath()))
        : resolvedDir;
      const candidateUnixSock = join(preferredUnixDir, 'cli.sock');
      sockPath =
        Buffer.byteLength(candidateUnixSock) <= 100
          ? candidateUnixSock
          : join(resolvedDir, `cli-${randomUUID().slice(0, 12)}.sock`);
    }
    if (process.platform !== 'win32') await rm(sockPath, { force: true }).catch(() => {});
    const token = randomBytes(32).toString('base64url');
    const cliEntry = fileURLToPath(
      new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url),
    );
    const child = spawn(
      process.execPath,
      [cliEntry, '--mcp-transport', 'socket', '--socket-path', sockPath, ...launchFlags],
      {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, STEALTHCDP_MCP_TOKEN: token },
      },
    );
    child.unref();
    if (!child.pid) throw new Error('Failed to start stealthcdp daemon');
    const record: DaemonRecord = {
      pid: child.pid,
      path: sockPath,
      token,
      startedAt: Date.now(),
    };
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await probeSocketConnection({ path: sockPath, token })) {
        await writeDaemonStateAtomically(record);
        return record;
      }
      if (!isPidAlive(child.pid)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const acked = await requestDaemonShutdown({ path: sockPath, token }, 1000);
    if (!acked || !(await waitForPidExit(child.pid, 2000))) {
      try {
        process.kill(child.pid);
      } catch {}
    }
    throw new Error('Timed out waiting for stealthcdp background daemon to listen');
  });
}

function parseEndpointArg(raw: string): { ref: string } | { x: number; y: number } {
  if (/^e\d+$/.test(raw)) return { ref: raw };
  const coords = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (coords) return { x: Number(coords[1]), y: Number(coords[2]) };
  throw new TypeError(`Expected element ref (e.g. e12) or x,y coordinates, got: ${raw}`);
}

/**
 * Executes a thin-client CLI subcommand over the authenticated local socket MCP transport.
 * Pass `connection` in unit tests to run against an in-process `startBrowserMcpSocketServer`.
 */
export async function runCliSubcommand(
  rawArgs: readonly string[],
  connection?: CliConnectionOverride,
): Promise<CliOutput> {
  const cmd = rawArgs[0]!;
  const rest = rawArgs.slice(1);

  if (cmd === 'daemon') {
    const sub = rest[0] ?? 'status';
    if (sub === 'status') {
      const rec = await readDaemonRecord();
      const alive = rec ? await probeSocketConnection({ path: rec.path, token: rec.token }) : false;
      const info =
        alive && rec ? { running: true, pid: rec.pid, path: rec.path } : { running: false };
      return { exitCode: 0, stdout: JSON.stringify(info), data: info };
    }
    if (sub === 'stop') {
      return withDaemonLock(async () => {
        const raw = await readRawDaemonRecord();
        if (!raw) {
          await rm(daemonStatePath(), { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        if (!isPidAlive(raw.pid)) {
          await rm(daemonStatePath(), { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        // Prefer authenticated socket shutdown so we never signal a recycled PID and Windows
        // daemons run their graceful BrowserSessionManager.close() path.
        const acked = await requestDaemonShutdown({ path: raw.path, token: raw.token });
        if (acked) {
          if (await waitForPidExit(raw.pid, 5000)) {
            await rm(daemonStatePath(), { force: true }).catch(() => {});
            return { exitCode: 0, stdout: JSON.stringify({ stopped: true }) };
          }
          try {
            process.kill(raw.pid);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              return {
                exitCode: 1,
                stdout: '',
                stderr: `Failed to terminate stealthcdp daemon (pid ${raw.pid}): ${error instanceof Error ? error.message : String(error)}`,
              };
            }
          }
          if (await waitForPidExit(raw.pid, 2000)) {
            await rm(daemonStatePath(), { force: true }).catch(() => {});
            return { exitCode: 0, stdout: JSON.stringify({ stopped: true }) };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: `stealthcdp daemon (pid ${raw.pid}) did not exit after shutdown`,
          };
        }
        // Socket shutdown failed: verify this PID still hosts our authenticated daemon before
        // sending any OS signal. If not, the PID may have been recycled by another process.
        const verified = await probeSocketConnection({ path: raw.path, token: raw.token });
        if (!verified) {
          await rm(daemonStatePath(), { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        try {
          process.kill(raw.pid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            return {
              exitCode: 1,
              stdout: '',
              stderr: `Failed to stop stealthcdp daemon (pid ${raw.pid}): ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }
        if (await waitForPidExit(raw.pid, 3000)) {
          await rm(daemonStatePath(), { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: true }) };
        }
        return {
          exitCode: 1,
          stdout: '',
          stderr: `stealthcdp daemon (pid ${raw.pid}) did not exit after signal`,
        };
      });
    }
    if (sub === 'start') {
      const rec = await ensureDaemon(rest.slice(1));
      const info = { running: true, pid: rec.pid, path: rec.path };
      return { exitCode: 0, stdout: JSON.stringify(info), data: info };
    }
    throw new TypeError(`Unknown daemon subcommand: ${sub} (use start|stop|status)`);
  }

  let tabId: string | undefined;
  let leaseId = connection?.leaseId ?? 'cli';
  let timeout: number | undefined;
  let jsonOut = false;
  let socketPath = connection?.path;
  let tokenEnv = 'STEALTHCDP_MCP_TOKEN';
  let snapAfter = false;
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  const boolFlags = new Set([
    '--json',
    '--snap',
    '--all',
    '--full',
    '--viewport',
    '--diff',
    '--boxes',
    '--exact',
    '--all-frames',
    '--full-page',
    '--right',
    '--double',
    '--submit',
    '--replace',
    '--uncheck',
    '--main',
    '--errors',
    '--runtime',
  ]);

  const valueFlags = new Set([
    '--tab',
    '--lease',
    '--timeout',
    '--socket-path',
    '--token-env',
    '--root',
    '--frame',
    '--limit',
    '--role',
    '--name',
    '--xpath',
    '--text',
    '--css',
    '--text-gone',
    '--url',
    '--ref',
    '--load-state',
    '--state',
    '--marks',
    '--format',
    '--mode',
    '--amount',
    '--arg',
    '--filter',
    '--request-id',
  ]);

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') jsonOut = true;
    else if (arg === '--snap') snapAfter = true;
    else if (boolFlags.has(arg)) flags.set(arg, true);
    else if (arg.startsWith('--')) {
      if (!valueFlags.has(arg)) throw new TypeError(`Unknown option: ${arg}`);
      const val = rest[++i];
      if (val === undefined) throw new TypeError(`Missing value for ${arg}`);
      if (arg === '--tab') tabId = val;
      else if (arg === '--lease') leaseId = val;
      else if (arg === '--timeout') timeout = Number(val);
      else if (arg === '--socket-path') socketPath = val;
      else if (arg === '--token-env') tokenEnv = val;
      else flags.set(arg, val);
    } else {
      positionals.push(arg);
    }
  }

  let resolvedConn: CliConnectionOverride;
  if (connection) {
    resolvedConn = { ...connection, leaseId };
  } else if (socketPath) {
    const token = process.env[tokenEnv];
    if (!token || token.length < 32)
      throw new TypeError(`Set ${tokenEnv} (>=32 chars) when using --socket-path`);
    resolvedConn = { path: socketPath, token, leaseId };
  } else {
    const daemon = await ensureDaemon();
    resolvedConn = { path: daemon.path, token: daemon.token, leaseId };
  }

  let toolName: string;
  const toolArgs: Record<string, unknown> = {};
  if (tabId !== undefined) toolArgs.tabId = tabId;
  if (timeout !== undefined) toolArgs.timeout = timeout;
  let shotOutputPath: string | undefined;

  switch (cmd) {
    case 'open':
      toolName = 'browser_navigate';
      toolArgs.action = 'open';
      if (positionals[0]) toolArgs.url = positionals[0];
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'goto':
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp goto <url>');
      toolName = 'browser_navigate';
      toolArgs.action = 'goto';
      toolArgs.url = positionals[0];
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'back':
    case 'forward':
    case 'reload':
      toolName = 'browser_navigate';
      toolArgs.action = cmd;
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'tabs':
      toolName = 'browser_navigate';
      toolArgs.action = 'tabs';
      break;
    case 'close':
      toolName = 'browser_navigate';
      if (flags.get('--all') || positionals[0] === 'browser') {
        if (tabId !== undefined)
          throw new TypeError('Cannot combine --tab with browser/--all in close');
        toolArgs.action = 'close_browser';
        delete toolArgs.tabId;
      } else if (positionals[0] || tabId !== undefined) {
        if (positionals[0] && tabId !== undefined && positionals[0] !== tabId)
          throw new TypeError('Pass either a positional tabId or --tab <id>, not both');
        toolArgs.action = 'close_tab';
        toolArgs.tabId = positionals[0] ?? tabId;
      } else {
        toolArgs.action = 'close_browser';
        delete toolArgs.tabId;
      }
      break;
    case 'snap':
      toolName = 'browser_observe';
      toolArgs.action = 'snapshot';
      toolArgs.mode = flags.get('--diff')
        ? 'diff'
        : flags.get('--full')
          ? 'full'
          : flags.get('--viewport')
            ? 'viewport'
            : 'interactive';
      if (flags.has('--boxes')) toolArgs.includeBoxes = true;
      if (typeof flags.get('--root') === 'string') toolArgs.root = flags.get('--root');
      if (typeof flags.get('--frame') === 'string') toolArgs.frameId = flags.get('--frame');
      if (typeof flags.get('--limit') === 'string') toolArgs.limit = Number(flags.get('--limit'));
      break;
    case 'find': {
      toolName = 'browser_observe';
      toolArgs.action = 'find';
      if (flags.get('--all-frames')) toolArgs.allFrames = true;
      if (flags.get('--exact')) toolArgs.exact = true;
      if (typeof flags.get('--role') === 'string') {
        toolArgs.role = flags.get('--role');
        if (typeof flags.get('--name') === 'string') toolArgs.name = flags.get('--name');
        else if (positionals[0]) toolArgs.name = positionals[0];
      } else if (typeof flags.get('--xpath') === 'string') {
        toolArgs.xpath = flags.get('--xpath');
      } else if (typeof flags.get('--text') === 'string') {
        toolArgs.text = flags.get('--text');
      } else if (typeof flags.get('--css') === 'string') {
        toolArgs.css = flags.get('--css');
      } else if (positionals[0]) {
        toolArgs.css = positionals[0];
      } else {
        throw new TypeError('Usage: stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      }
      break;
    }
    case 'wait':
      toolName = 'browser_observe';
      toolArgs.action = 'wait';
      if (typeof flags.get('--text') === 'string') toolArgs.text = flags.get('--text');
      else if (typeof flags.get('--text-gone') === 'string')
        toolArgs.textGone = flags.get('--text-gone');
      else if (typeof flags.get('--url') === 'string') toolArgs.url = flags.get('--url');
      else if (typeof flags.get('--ref') === 'string') toolArgs.ref = flags.get('--ref');
      else if (typeof flags.get('--load-state') === 'string')
        toolArgs.loadState = flags.get('--load-state');
      else if (positionals[0]) toolArgs.css = positionals[0];
      if (typeof flags.get('--state') === 'string') toolArgs.state = flags.get('--state');
      break;
    case 'shot':
      toolName = 'browser_observe';
      toolArgs.action = 'screenshot';
      shotOutputPath = positionals[0];
      if (flags.get('--full-page')) toolArgs.fullPage = true;
      if (typeof flags.get('--ref') === 'string') toolArgs.ref = flags.get('--ref');
      if (typeof flags.get('--marks') === 'string') toolArgs.marks = flags.get('--marks');
      if (typeof flags.get('--format') === 'string') toolArgs.format = flags.get('--format');
      break;
    case 'click': {
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp click <ref|x,y>');
      toolName = 'browser_act';
      const target = parseEndpointArg(positionals[0]);
      if ('ref' in target) {
        toolArgs.action = 'click';
        toolArgs.ref = target.ref;
      } else {
        toolArgs.action = 'click_at';
        toolArgs.x = target.x;
        toolArgs.y = target.y;
      }
      if (flags.get('--right')) toolArgs.button = 'right';
      if (flags.get('--double')) toolArgs.clickCount = 2;
      if (snapAfter) toolArgs.snapshot = true;
      break;
    }
    case 'fill':
      if (positionals.length < 2) throw new TypeError('Usage: stealthcdp fill <ref> <text>');
      toolName = 'browser_act';
      toolArgs.action = 'fill';
      toolArgs.ref = positionals[0];
      toolArgs.text = positionals.slice(1).join(' ');
      if (flags.get('--submit')) toolArgs.submit = true;
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'type':
      if (!positionals.length) throw new TypeError('Usage: stealthcdp type [ref] <text>');
      toolName = 'browser_act';
      toolArgs.action = 'type';
      if (positionals.length >= 2 && /^e\d+$/.test(positionals[0]!)) {
        toolArgs.ref = positionals[0];
        toolArgs.text = positionals.slice(1).join(' ');
      } else {
        toolArgs.text = positionals.join(' ');
      }
      if (flags.get('--replace')) toolArgs.replace = true;
      if (flags.get('--submit')) toolArgs.submit = true;
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'press':
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp press <key>');
      toolName = 'browser_act';
      toolArgs.action = 'press_key';
      toolArgs.key = positionals[0];
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'select':
      if (positionals.length < 2) throw new TypeError('Usage: stealthcdp select <ref> <value...>');
      toolName = 'browser_act';
      toolArgs.action = 'select';
      toolArgs.ref = positionals[0];
      toolArgs.values = positionals.slice(1);
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'check':
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp check <ref> [--uncheck]');
      toolName = 'browser_act';
      toolArgs.action = 'check';
      toolArgs.ref = positionals[0];
      toolArgs.checked = !flags.get('--uncheck');
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'hover': {
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp hover <ref|x,y>');
      toolName = 'browser_act';
      toolArgs.action = 'hover';
      Object.assign(toolArgs, parseEndpointArg(positionals[0]));
      break;
    }
    case 'drag':
      if (positionals.length < 2)
        throw new TypeError('Usage: stealthcdp drag <fromRef|x,y> <toRef|x,y>');
      toolName = 'browser_act';
      toolArgs.action = 'drag';
      toolArgs.from = parseEndpointArg(positionals[0]!);
      toolArgs.to = parseEndpointArg(positionals[1]!);
      if (typeof flags.get('--mode') === 'string') toolArgs.mode = flags.get('--mode');
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'scroll': {
      toolName = 'browser_act';
      toolArgs.action = 'scroll';
      const dir = positionals[0] ?? 'down';
      if (['top', 'bottom', 'intoView'].includes(dir)) toolArgs.to = dir;
      else toolArgs.direction = dir;
      if (typeof flags.get('--ref') === 'string') toolArgs.ref = flags.get('--ref');
      if (typeof flags.get('--amount') === 'string')
        toolArgs.amount = Number(flags.get('--amount'));
      if (snapAfter) toolArgs.snapshot = true;
      break;
    }
    case 'dialog':
      toolName = 'browser_act';
      toolArgs.action = 'dialog';
      toolArgs.accept = (positionals[0] ?? 'accept') !== 'dismiss';
      if (positionals[1] !== undefined) toolArgs.promptText = positionals[1];
      break;
    case 'batch':
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp batch <jsonStepsArray>');
      toolName = 'browser_act';
      toolArgs.steps = JSON.parse(positionals[0]) as unknown[];
      if (snapAfter) toolArgs.snapshot = true;
      break;
    case 'eval':
      if (!positionals[0]) throw new TypeError('Usage: stealthcdp eval <script>');
      toolName = 'browser_evaluate';
      toolArgs.script = positionals[0];
      if (typeof flags.get('--ref') === 'string') toolArgs.ref = flags.get('--ref');
      if (typeof flags.get('--arg') === 'string')
        toolArgs.arg = JSON.parse(flags.get('--arg') as string);
      if (flags.get('--main')) toolArgs.world = 'main';
      break;
    case 'net':
      toolName = 'browser_devtools';
      toolArgs.action = 'network';
      toolArgs.subAction = positionals[0] ?? 'read';
      if (typeof flags.get('--filter') === 'string') toolArgs.filter = flags.get('--filter');
      if (flags.get('--errors')) toolArgs.onlyErrors = true;
      if (typeof flags.get('--request-id') === 'string')
        toolArgs.requestId = flags.get('--request-id');
      break;
    case 'console':
      toolName = 'browser_devtools';
      toolArgs.action = 'console';
      toolArgs.subAction = positionals[0] ?? 'read';
      if (typeof flags.get('--filter') === 'string') toolArgs.filter = flags.get('--filter');
      if (flags.get('--errors')) toolArgs.onlyErrors = true;
      if (flags.get('--runtime')) toolArgs.includeRuntime = true;
      break;
    default:
      throw new TypeError(`Unknown CLI subcommand: ${cmd}`);
  }

  const transport = new BrowserMcpSocketClientTransport({
    path: resolvedConn.path,
    token: resolvedConn.token,
    leaseId: resolvedConn.leaseId,
  });
  const client = new Client({ name: 'stealthcdp-cli', version: PACKAGE.version });
  try {
    await client.connect(transport);
    const reply = (await client.callTool({
      name: toolName,
      arguments: toolArgs,
    })) as CallToolResult;

    const imageBlock = reply.content.find(
      (c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image',
    );
    if (imageBlock && shotOutputPath) {
      const targetFile = resolve(shotOutputPath);
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, Buffer.from(imageBlock.data, 'base64'));
    }

    const textBlocks = reply.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n');

    const outputText = jsonOut
      ? JSON.stringify(reply.structuredContent ?? { text: textBlocks })
      : textBlocks || JSON.stringify(reply.structuredContent ?? {});

    return {
      exitCode: reply.isError ? 1 : 0,
      stdout: reply.isError ? '' : outputText,
      ...(reply.isError ? { stderr: outputText } : {}),
      data: reply.structuredContent,
    };
  } finally {
    await client.close().catch(() => {});
  }
}
