import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, tmpdir } from 'node:os';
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

const EMPTY_LOCK_GRACE_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const RECLAIM_STALE_MS = 10_000;

async function ensureLibraryPrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700).catch(() => {});
}

async function ensureStateParentDir(statePath: string): Promise<void> {
  const stateDir = dirname(statePath);
  const ownedByLibrary =
    !process.env.STEALTHCDP_CLI_STATE || resolve(stateDir) === resolve(daemonDir());
  if (ownedByLibrary) {
    await ensureLibraryPrivateDir(stateDir);
    return;
  }
  try {
    await lstat(stateDir);
    // Preserve caller-owned existing directory permissions (never chmod shared directories).
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
  }
}

async function isOwnerOnlyRealDir(dir: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  try {
    const info = await lstat(dir);
    if (!info.isDirectory()) return false;
    if (process.getuid && info.uid !== process.getuid()) return false;
    if ((info.mode & 0o077) !== 0) return false;
    return (await realpath(dir)) === resolve(dir);
  } catch {
    return false;
  }
}

async function inspectLockFile(
  filePath: string,
  staleMs: number,
): Promise<{ content: string; mtimeMs: number; stale: boolean } | undefined> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) {
    throw new Error(`Invalid stealthcdp daemon lock path (expected regular file): ${filePath}`);
  }
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const trimmed = content.trim();
  if (!trimmed) {
    // Protect a brand-new lock file between open('wx') and writeFile().
    return {
      content,
      mtimeMs: info.mtimeMs,
      stale: Date.now() - info.mtimeMs > EMPTY_LOCK_GRACE_MS,
    };
  }
  const [pidLine, tsLine] = content.split(/\r?\n/);
  const ownerPid = Number(pidLine);
  const createdAt = Number(tsLine);
  const stalePid = !Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidAlive(ownerPid);
  const expired = !Number.isFinite(createdAt) || Date.now() - createdAt > staleMs;
  return { content, mtimeMs: info.mtimeMs, stale: stalePid || expired };
}

async function removeIfUnchanged(
  filePath: string,
  expectedContent: string,
  expectedMtimeMs?: number,
): Promise<void> {
  try {
    const [latest, info] = await Promise.all([readFile(filePath, 'utf8'), lstat(filePath)]);
    if (latest !== expectedContent) return;
    if (
      expectedContent === '' &&
      expectedMtimeMs !== undefined &&
      info.mtimeMs !== expectedMtimeMs
    ) {
      return;
    }
    await rm(filePath, { force: true }).catch(() => {});
  } catch {}
}

async function removeStaleUnixSocket(sockPath: string): Promise<void> {
  try {
    const info = await lstat(sockPath);
    if (info.isSocket()) await rm(sockPath, { force: true }).catch(() => {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function withDaemonLock<T>(task: () => Promise<T>): Promise<T> {
  const statePath = daemonStatePath();
  await ensureStateParentDir(statePath);
  const lockPath = `${statePath}.lock`;
  const lockToken = `${process.pid}\n${Date.now()}\n${randomUUID()}\n`;
  const deadline = Date.now() + 10_000;
  const checkDeadline = () => {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for stealthcdp daemon lock');
    }
  };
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
      checkDeadline();
      const snapshot = await inspectLockFile(lockPath, LOCK_STALE_MS);
      if (!snapshot) {
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
      if (snapshot.stale) {
        const reclaimPath = `${lockPath}.reclaim`;
        const reclaimToken = `${process.pid}\n${Date.now()}\n${randomUUID()}\n`;
        try {
          const reclaimHandle = await open(reclaimPath, 'wx', 0o600);
          try {
            await reclaimHandle.writeFile(reclaimToken, 'utf8');
          } finally {
            await reclaimHandle.close();
          }
          try {
            await removeIfUnchanged(lockPath, snapshot.content, snapshot.mtimeMs);
          } finally {
            await removeIfUnchanged(reclaimPath, reclaimToken);
          }
          checkDeadline();
          continue;
        } catch (reclaimErr) {
          if ((reclaimErr as NodeJS.ErrnoException).code === 'EEXIST') {
            const reclaimSnapshot = await inspectLockFile(reclaimPath, RECLAIM_STALE_MS);
            if (reclaimSnapshot?.stale) {
              await removeIfUnchanged(
                reclaimPath,
                reclaimSnapshot.content,
                reclaimSnapshot.mtimeMs,
              );
              checkDeadline();
              continue;
            }
          } else {
            throw reclaimErr;
          }
        }
      }
      checkDeadline();
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  try {
    return await task();
  } finally {
    await removeIfUnchanged(lockPath, lockToken);
  }
}

async function writeDaemonStateAtomically(record: DaemonRecord): Promise<void> {
  const statePath = daemonStatePath();
  await ensureStateParentDir(statePath);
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

function isEndpointDefinitelyGone(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 5; depth++) {
    const code = (cur as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function requestDaemonShutdown(
  conn: Pick<CliConnectionOverride, 'path' | 'token'>,
  timeoutMs = 2000,
): Promise<{ acked: boolean; pid?: number; reason?: 'dead' | 'timeout' | 'rejected' }> {
  return new Promise<{ acked: boolean; pid?: number; reason?: 'dead' | 'timeout' | 'rejected' }>(
    (done) => {
      let settled = false;
      let buffer = '';
      const socket = createConnection(conn.path);
      const finish = (outcome: {
        acked: boolean;
        pid?: number;
        reason?: 'dead' | 'timeout' | 'rejected';
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        done(outcome);
      };
      const timer = setTimeout(() => finish({ acked: false, reason: 'timeout' }), timeoutMs);
      socket.on('error', (error) =>
        finish({ acked: false, reason: isEndpointDefinitelyGone(error) ? 'dead' : 'rejected' }),
      );
      socket.on('close', () => finish({ acked: false, reason: 'rejected' }));
      socket.once('connect', () => {
        socket.write(
          JSON.stringify({ type: 'stealthcdp-auth', token: conn.token, action: 'shutdown' }) + '\n',
        );
      });
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const nl = buffer.indexOf('\n');
        if (nl < 0) {
          if (buffer.length > 4096) finish({ acked: false, reason: 'rejected' });
          return;
        }
        try {
          const reply = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
          const acked = reply.type === 'stealthcdp-auth' && reply.shutdown === true;
          const pid =
            typeof reply.pid === 'number' && Number.isInteger(reply.pid) && reply.pid > 0
              ? reply.pid
              : undefined;
          finish({
            acked,
            ...(pid !== undefined ? { pid } : {}),
            ...(!acked ? { reason: 'rejected' as const } : {}),
          });
        } catch {
          finish({ acked: false, reason: 'rejected' });
        }
      });
    },
  );
}

async function probeSocketIdentity(
  conn: CliConnectionOverride,
): Promise<{ status: 'alive' | 'dead' | 'unresponsive'; pid?: number }> {
  const transport = new BrowserMcpSocketClientTransport({
    path: conn.path,
    token: conn.token,
    leaseId: conn.leaseId ?? 'cli',
    handshakeTimeout: 1500,
  });
  const client = new Client({ name: 'stealthcdp-cli', version: PACKAGE.version });
  try {
    await client.connect(transport);
    return {
      status: 'alive',
      ...(transport.serverPid !== undefined ? { pid: transport.serverPid } : {}),
    };
  } catch (error) {
    return { status: isEndpointDefinitelyGone(error) ? 'dead' : 'unresponsive' };
  } finally {
    await client.close().catch(() => {});
  }
}

async function probeSocketConnection(conn: CliConnectionOverride): Promise<boolean> {
  return (await probeSocketIdentity(conn)).status === 'alive';
}

async function chooseUnixSocketPath(statePath: string, libraryDir: string): Promise<string> {
  const customState = Boolean(process.env.STEALTHCDP_CLI_STATE);
  const stateTag = createHash('sha256').update(resolve(statePath)).digest('hex').slice(0, 12);
  const sockName = customState ? `cli-${stateTag}.sock` : 'cli.sock';
  if (customState) {
    const parent = dirname(statePath);
    if (await isOwnerOnlyRealDir(parent)) {
      const candidate = join(await realpath(parent), sockName);
      if (Buffer.byteLength(candidate) <= 100) return candidate;
    }
  }
  const libCandidate = join(libraryDir, sockName);
  if (Buffer.byteLength(libCandidate) <= 100) return libCandidate;
  const uid = process.getuid?.() ?? 'user';
  const fallbackDir = join(await realpath(tmpdir()), `stealthcdp-${uid}`);
  await ensureLibraryPrivateDir(fallbackDir);
  return join(fallbackDir, `cli-${stateTag}.sock`);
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
    await ensureLibraryPrivateDir(dir);
    const resolvedDir = process.platform === 'win32' ? dir : await realpath(dir);
    let sockPath: string;
    if (process.platform === 'win32') {
      sockPath = `\\\\.\\pipe\\stealthcdp-cli-${randomUUID().slice(0, 12)}`;
    } else {
      sockPath = await chooseUnixSocketPath(daemonStatePath(), resolvedDir);
      await removeStaleUnixSocket(sockPath);
    }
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
    const shutdown = await requestDaemonShutdown({ path: sockPath, token }, 1000);
    if (!shutdown.acked || !(await waitForPidExit(child.pid, 2000))) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {}
      }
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
      const statePath = daemonStatePath();
      try {
        await lstat(dirname(statePath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        throw error;
      }
      return withDaemonLock(async () => {
        const raw = await readRawDaemonRecord();
        if (!raw) {
          await rm(statePath, { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        if (!isPidAlive(raw.pid)) {
          await rm(statePath, { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        // Always shut down via the authenticated socket channel; never send an OS signal to an
        // unverified PID from a state file, because PIDs can be recycled between checks.
        const shutdown = await requestDaemonShutdown({ path: raw.path, token: raw.token });
        if (shutdown.acked) {
          const exited =
            shutdown.pid !== undefined
              ? await waitForPidExit(shutdown.pid, 7000)
              : !(await probeSocketConnection({ path: raw.path, token: raw.token }));
          if (exited) {
            await rm(statePath, { force: true }).catch(() => {});
            return { exitCode: 0, stdout: JSON.stringify({ stopped: true }) };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: `stealthcdp daemon (pid ${shutdown.pid ?? raw.pid}) acknowledged shutdown but did not exit within 7000ms`,
          };
        }
        if (shutdown.reason === 'dead') {
          await rm(statePath, { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        const probe = await probeSocketIdentity({ path: raw.path, token: raw.token });
        if (probe.status === 'dead') {
          await rm(statePath, { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped: false }) };
        }
        if (probe.status === 'unresponsive') {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `stealthcdp daemon at ${raw.path} (pid ${raw.pid}) did not respond before timeout; state file preserved for retry`,
          };
        }
        return {
          exitCode: 1,
          stdout: '',
          stderr: `stealthcdp socket at ${raw.path} is alive${probe.pid !== undefined ? ` (pid ${probe.pid})` : ''} but did not accept authenticated shutdown; stop the hosting process directly`,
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
