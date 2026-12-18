import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isPidAlive, removeIfUnchanged, writeExclusiveFile, writeFileAtomic } from '../fs-utils.ts';
import { delay } from '../utils.ts';
import {
  BrowserMcpSocketClientTransport,
  isOwnerOnlyRealDir,
  socketAuthExchange,
} from './socket.ts';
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
  'read',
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
  'downloads',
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

const SNAP_COMMANDS = new Set([
  'open',
  'goto',
  'back',
  'forward',
  'reload',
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
]);

type FlagSpec = string | readonly [key: string, kind: 'bool' | 'number' | 'json'];

function parseNumberFlag(flag: string, raw: string): number {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (!trimmed || !Number.isFinite(num)) {
    throw new TypeError(`Invalid numeric value for ${flag}: ${raw}`);
  }
  return num;
}

function pickFlags(
  flags: Map<string, string | boolean>,
  target: Record<string, unknown>,
  map: Record<string, FlagSpec>,
): void {
  for (const [flag, spec] of Object.entries(map)) {
    const value = flags.get(flag);
    if (value === undefined) continue;
    flags.delete(flag);
    if (typeof spec === 'string') {
      if (typeof value === 'string') target[spec] = value;
      continue;
    }
    const [key, kind] = spec;
    if (kind === 'bool') {
      if (value) target[key] = true;
    } else if (typeof value === 'string') {
      target[key] = kind === 'number' ? parseNumberFlag(flag, value) : JSON.parse(value);
    }
  }
}

function daemonStatePath(): string {
  return process.env.STEALTHCDP_CLI_STATE || join(daemonDir(), 'daemon.json');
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
    await delay(40);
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

async function removeLockIfUnchanged(
  filePath: string,
  expectedContent: string,
  expectedMtimeMs?: number,
): Promise<void> {
  if (expectedContent === '' && expectedMtimeMs !== undefined) {
    try {
      if ((await lstat(filePath)).mtimeMs !== expectedMtimeMs) return;
    } catch {
      return;
    }
  }
  await removeIfUnchanged(filePath, expectedContent);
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
      await writeExclusiveFile(lockPath, lockToken, 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      checkDeadline();
      const snapshot = await inspectLockFile(lockPath, LOCK_STALE_MS);
      if (!snapshot) {
        await delay(10);
        continue;
      }
      if (snapshot.stale) {
        const reclaimPath = `${lockPath}.reclaim`;
        const reclaimToken = `${process.pid}\n${Date.now()}\n${randomUUID()}\n`;
        try {
          await writeExclusiveFile(reclaimPath, reclaimToken, 0o600);
          try {
            await removeLockIfUnchanged(lockPath, snapshot.content, snapshot.mtimeMs);
          } finally {
            await removeLockIfUnchanged(reclaimPath, reclaimToken);
          }
          checkDeadline();
          continue;
        } catch (reclaimErr) {
          if ((reclaimErr as NodeJS.ErrnoException).code === 'EEXIST') {
            const reclaimSnapshot = await inspectLockFile(reclaimPath, RECLAIM_STALE_MS);
            if (reclaimSnapshot?.stale) {
              await removeLockIfUnchanged(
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
      await delay(40);
    }
  }
  try {
    return await task();
  } finally {
    await removeLockIfUnchanged(lockPath, lockToken);
  }
}

async function writeDaemonStateAtomically(record: DaemonRecord): Promise<void> {
  const statePath = daemonStatePath();
  await ensureStateParentDir(statePath);
  await writeFileAtomic(statePath, JSON.stringify(record), 0o600);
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
  try {
    const { socket, reply } = await socketAuthExchange(
      conn.path,
      { type: 'stealthcdp-auth', token: conn.token, action: 'shutdown' },
      timeoutMs,
    );
    socket.destroy();
    const acked = reply !== null && reply.type === 'stealthcdp-auth' && reply.shutdown === true;
    const pid =
      reply && typeof reply.pid === 'number' && Number.isInteger(reply.pid) && reply.pid > 0
        ? reply.pid
        : undefined;
    return {
      acked,
      ...(pid !== undefined ? { pid } : {}),
      ...(!acked ? { reason: 'rejected' as const } : {}),
    };
  } catch (error) {
    if (isEndpointDefinitelyGone(error)) return { acked: false, reason: 'dead' };
    const cause = error instanceof Error ? error.cause : undefined;
    const timedOut =
      (error instanceof Error && error.message === 'Socket connect deadline exceeded') ||
      (cause instanceof Error &&
        (cause.message === 'Socket connect deadline exceeded' ||
          cause.message === 'Socket authentication timed out'));
    return { acked: false, reason: timedOut ? 'timeout' : 'rejected' };
  }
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
    const hasCustomToolsetOrExtensions = launchFlags.some(
      (flag) => flag === '--extensions' || flag === '--toolset' || flag === '--read-only',
    );
    const daemonExtensionFlags = hasCustomToolsetOrExtensions
      ? []
      : ['--extensions', 'downloads,evaluate,network,console,admin'];
    const child = spawn(
      process.execPath,
      [
        cliEntry,
        '--mcp-transport',
        'socket',
        '--socket-path',
        sockPath,
        ...daemonExtensionFlags,
        ...launchFlags,
      ],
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
      await delay(80);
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

const MAX_STDIN_BATCH_BYTES = 1_048_576;

async function readBatchStepsFromStdin(
  source: AsyncIterable<Uint8Array | string> | string,
): Promise<unknown[]> {
  let raw: string;
  if (typeof source === 'string') {
    if (Buffer.byteLength(source, 'utf8') > MAX_STDIN_BATCH_BYTES)
      throw new RangeError(`batch --stdin input exceeds ${MAX_STDIN_BATCH_BYTES} bytes`);
    raw = source;
  } else {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of source) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_STDIN_BATCH_BYTES)
        throw new RangeError(`batch --stdin input exceeds ${MAX_STDIN_BATCH_BYTES} bytes`);
      chunks.push(buf);
    }
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  }
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new TypeError('No JSON steps received on stdin');
  return parseBatchStepsJson(trimmed);
}

function parseBatchStepsJson(raw: string): unknown[] {
  const parsed: unknown = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed;
  if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { steps?: unknown }).steps)
  ) {
    const extraKeys = Object.keys(parsed).filter((key) => key !== 'steps');
    if (extraKeys.length) {
      throw new TypeError(
        `Unsupported top-level batch key(s): ${extraKeys.join(', ')}; pass CLI flags such as --tab or --timeout instead`,
      );
    }
    return (parsed as { steps: unknown[] }).steps;
  }
  throw new TypeError('Expected a JSON array of steps (or { "steps": [...] })');
}

/**
 * Executes a thin-client CLI subcommand over the authenticated local socket MCP transport.
 * Pass `connection` (and optional `stdin`) in unit tests to run against an in-process
 * `startBrowserMcpSocketServer`.
 */
export async function runCliSubcommand(
  rawArgs: readonly string[],
  connection?: CliConnectionOverride,
  stdin: AsyncIterable<Uint8Array | string> | string = process.stdin,
): Promise<CliOutput> {
  const cmd = rawArgs[0]!;
  const rest = rawArgs.slice(1);

  if (cmd === 'daemon') {
    const sub = rest[0] ?? 'status';
    if (sub === 'status') {
      if (rest.length > 1) {
        throw new TypeError(
          `stealthcdp daemon status does not accept extra arguments: ${rest.slice(1).join(' ')}`,
        );
      }
      const rec = await readDaemonRecord();
      const alive = rec ? await probeSocketConnection({ path: rec.path, token: rec.token }) : false;
      const info =
        alive && rec ? { running: true, pid: rec.pid, path: rec.path } : { running: false };
      return { exitCode: 0, stdout: JSON.stringify(info), data: info };
    }
    if (sub === 'stop') {
      if (rest.length > 1) {
        throw new TypeError(
          `stealthcdp daemon stop does not accept extra arguments: ${rest.slice(1).join(' ')}`,
        );
      }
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
        const clearAndReturn = async (stopped: boolean): Promise<CliOutput> => {
          await rm(statePath, { force: true }).catch(() => {});
          return { exitCode: 0, stdout: JSON.stringify({ stopped }) };
        };
        const raw = await readRawDaemonRecord();
        if (!raw || !isPidAlive(raw.pid)) return clearAndReturn(false);
        // Always shut down via the authenticated socket channel; never send an OS signal to an
        // unverified PID from a state file, because PIDs can be recycled between checks.
        const shutdown = await requestDaemonShutdown({ path: raw.path, token: raw.token });
        if (shutdown.acked) {
          const exited =
            shutdown.pid !== undefined
              ? await waitForPidExit(shutdown.pid, 7000)
              : !(await probeSocketConnection({ path: raw.path, token: raw.token }));
          if (exited) return clearAndReturn(true);
          return {
            exitCode: 1,
            stdout: '',
            stderr: `stealthcdp daemon (pid ${shutdown.pid ?? raw.pid}) acknowledged shutdown but did not exit within 7000ms`,
          };
        }
        if (shutdown.reason === 'dead') return clearAndReturn(false);
        const probe = await probeSocketIdentity({ path: raw.path, token: raw.token });
        if (probe.status === 'dead') return clearAndReturn(false);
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
  let leaseSet = false;
  let timeout: number | undefined;
  let jsonOut = false;
  let socketPath = connection?.path;
  let socketPathSet = false;
  let tokenEnv = 'STEALTHCDP_MCP_TOKEN';
  let tokenEnvSet = false;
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
    '--exclude-disabled',
    '--exclude-readonly',
    '--exact',
    '--all-frames',
    '--visible',
    '--full-page',
    '--right',
    '--double',
    '--submit',
    '--replace',
    '--uncheck',
    '--main',
    '--stdin',
    '--errors',
    '--runtime',
    '--reload',
    '--overwrite',
    '--background',
    '--verbose',
  ]);

  const valueFlags = new Set([
    '--tab',
    '--lease',
    '--timeout',
    '--socket-path',
    '--token-env',
    '--root',
    '--frame',
    '--since',
    '--limit',
    '--offset',
    '--ms',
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
    '--script-file',
    '--save-as',
    '--encoding',
    '--after',
    '--id',
    '--filter',
    '--request-id',
  ]);

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') jsonOut = true;
    else if (arg === '--snap') snapAfter = true;
    else if (boolFlags.has(arg)) {
      if (flags.has(arg)) throw new TypeError(`Duplicate option: ${arg}`);
      flags.set(arg, true);
    } else if (arg.startsWith('--')) {
      if (!valueFlags.has(arg)) throw new TypeError(`Unknown option: ${arg}`);
      const val = rest[++i];
      if (val === undefined) throw new TypeError(`Missing value for ${arg}`);
      if (arg === '--tab') {
        if (tabId !== undefined) throw new TypeError('Duplicate option: --tab');
        tabId = val;
      } else if (arg === '--lease') {
        if (leaseSet) throw new TypeError('Duplicate option: --lease');
        leaseSet = true;
        leaseId = val;
      } else if (arg === '--timeout') {
        if (timeout !== undefined) throw new TypeError('Duplicate option: --timeout');
        timeout = parseNumberFlag(arg, val);
      } else if (arg === '--socket-path') {
        if (socketPathSet) throw new TypeError('Duplicate option: --socket-path');
        socketPathSet = true;
        socketPath = val;
      } else if (arg === '--token-env') {
        if (tokenEnvSet) throw new TypeError('Duplicate option: --token-env');
        tokenEnvSet = true;
        tokenEnv = val;
      } else {
        if (flags.has(arg)) throw new TypeError(`Duplicate option: ${arg}`);
        flags.set(arg, val);
      }
    } else {
      positionals.push(arg);
    }
  }
  if (flags.get('--stdin') && cmd !== 'batch')
    throw new TypeError('--stdin is only supported with stealthcdp batch');
  if (flags.get('--diff') && cmd !== 'snap' && !SNAP_COMMANDS.has(cmd))
    throw new TypeError('--diff is only supported on snap, navigation, and interaction commands');
  if (snapAfter && !SNAP_COMMANDS.has(cmd))
    throw new TypeError('--snap is only supported on navigation and interaction commands');

  const takeFlag = (name: string): string | boolean | undefined => {
    const value = flags.get(name);
    if (value !== undefined) flags.delete(name);
    return value;
  };

  let toolName: string;
  const toolArgs: Record<string, unknown> = {};
  if (tabId !== undefined) toolArgs.tabId = tabId;
  if (timeout !== undefined) toolArgs.timeout = timeout;
  let shotOutputPath: string | undefined;

  const actStep = (step: Record<string, unknown>): string => {
    toolArgs.steps = [step];
    return 'browser_act';
  };

  const assertMaxPositionals = (max: number, usage: string): void => {
    if (positionals.length > max) {
      throw new TypeError(`Unexpected extra argument(s) in stealthcdp ${cmd}; usage: ${usage}`);
    }
  };

  switch (cmd) {
    case 'open':
      assertMaxPositionals(1, 'stealthcdp open [url] [--background]');
      toolName = 'browser_navigate';
      toolArgs.action = 'open';
      if (positionals[0]) toolArgs.url = positionals[0];
      if (takeFlag('--background')) toolArgs.background = true;
      break;
    case 'goto':
      if (!positionals[0] || positionals.length > 1)
        throw new TypeError('Usage: stealthcdp goto <url>');
      toolName = 'browser_navigate';
      toolArgs.action = 'goto';
      toolArgs.url = positionals[0];
      if (takeFlag('--reload')) toolArgs.reloadIfSameDocument = true;
      break;
    case 'back':
    case 'forward':
    case 'reload':
      assertMaxPositionals(0, `stealthcdp ${cmd}`);
      toolName = 'browser_navigate';
      toolArgs.action = cmd;
      break;
    case 'tabs':
      assertMaxPositionals(0, 'stealthcdp tabs [--filter <pat>] [--verbose]');
      if (tabId !== undefined)
        throw new TypeError('Option --tab is not supported by stealthcdp tabs');
      if (timeout !== undefined)
        throw new TypeError('Option --timeout is not supported by stealthcdp tabs');
      toolName = 'browser_tabs';
      delete toolArgs.tabId;
      delete toolArgs.timeout;
      pickFlags(flags, toolArgs, { '--filter': 'filter' });
      if (takeFlag('--verbose')) toolArgs.verbose = true;
      break;
    case 'close': {
      const closeAll = takeFlag('--all') === true;
      if (flags.size > 0) {
        throw new TypeError(`Option ${[...flags.keys()][0]} is not supported by stealthcdp close`);
      }
      if (positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp close <tabId> | --tab <tabId> | browser | --all');
      }
      if (closeAll) {
        if (positionals.length > 0 || tabId !== undefined) {
          throw new TypeError('Cannot combine --all with a tabId or browser target in close');
        }
        toolName = 'browser_admin';
        toolArgs.command = { action: 'close_browser' };
        delete toolArgs.tabId;
      } else if (positionals[0] === 'browser') {
        if (tabId !== undefined) {
          throw new TypeError('Cannot combine --tab with browser in close');
        }
        toolName = 'browser_admin';
        toolArgs.command = { action: 'close_browser' };
        delete toolArgs.tabId;
      } else if (positionals[0] || tabId !== undefined) {
        if (positionals[0] && tabId !== undefined) {
          throw new TypeError('Pass either a positional tabId or --tab <id>, not both');
        }
        const targetTab = positionals[0] ?? tabId!;
        if (targetTab === 'active') {
          throw new TypeError(
            'stealthcdp close requires an explicit tabId such as "t1", not "active"',
          );
        }
        toolName = 'browser_close_tab';
        toolArgs.tabId = targetTab;
      } else {
        throw new TypeError('Usage: stealthcdp close <tabId> | --tab <tabId> | browser | --all');
      }
      break;
    }
    case 'snap': {
      assertMaxPositionals(0, 'stealthcdp snap [--full|--viewport|--diff] [--since sN]');
      const wantDiff = takeFlag('--diff') === true;
      const wantFull = takeFlag('--full') === true;
      const wantViewport = takeFlag('--viewport') === true;
      if ([wantDiff, wantFull, wantViewport].filter(Boolean).length > 1) {
        throw new TypeError('Specify at most one of --diff, --full, or --viewport in snap');
      }
      toolName = 'browser_snapshot';
      toolArgs.mode = wantDiff
        ? 'diff'
        : wantFull
          ? 'full'
          : wantViewport
            ? 'viewport'
            : 'interactive';
      pickFlags(flags, toolArgs, {
        '--boxes': ['includeBoxes', 'bool'],
        '--exclude-disabled': ['excludeDisabled', 'bool'],
        '--exclude-readonly': ['excludeReadonly', 'bool'],
        '--since': 'since',
        '--root': 'root',
        '--frame': 'frameId',
        '--limit': ['limit', 'number'],
        '--offset': ['offset', 'number'],
      });
      break;
    }
    case 'find': {
      assertMaxPositionals(1, 'stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      toolName = 'browser_find';
      pickFlags(flags, toolArgs, {
        '--all-frames': ['allFrames', 'bool'],
        '--visible': ['visible', 'bool'],
        '--frame': 'frameId',
        '--limit': ['limit', 'number'],
      });
      const exactFlag = takeFlag('--exact') === true;
      const exact = exactFlag ? { exact: true } : {};
      const roleVal = takeFlag('--role');
      const nameVal = takeFlag('--name');
      const xpathVal = takeFlag('--xpath');
      const textVal = takeFlag('--text');
      const cssVal = takeFlag('--css');
      const positionalCss = roleVal === undefined ? positionals[0] : undefined;
      const primaryCount = [roleVal, xpathVal, textVal, cssVal, positionalCss].filter(
        (v) => v !== undefined,
      ).length;
      if (primaryCount === 0) {
        throw new TypeError('Usage: stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      }
      if (primaryCount > 1) {
        throw new TypeError('Specify only one locator in stealthcdp find');
      }
      if (nameVal !== undefined && roleVal === undefined) {
        throw new TypeError('Option --name requires --role in stealthcdp find');
      }
      if (roleVal !== undefined && nameVal !== undefined && positionals[0] !== undefined) {
        throw new TypeError('Pass either --name or a positional role name, not both');
      }
      if (exactFlag && roleVal === undefined && textVal === undefined) {
        throw new TypeError('Option --exact requires --role or --text in stealthcdp find');
      }
      if (typeof roleVal === 'string') {
        const name = typeof nameVal === 'string' ? nameVal : positionals[0];
        toolArgs.target = {
          role: roleVal,
          ...(name !== undefined ? { name } : {}),
          ...exact,
        };
      } else if (typeof xpathVal === 'string') {
        toolArgs.target = { xpath: xpathVal };
      } else if (typeof textVal === 'string') {
        toolArgs.target = { text: textVal, ...exact };
      } else if (typeof cssVal === 'string') {
        toolArgs.target = { css: cssVal };
      } else {
        toolArgs.target = { css: positionalCss };
      }
      break;
    }
    case 'read':
      if (!positionals.length) throw new TypeError('Usage: stealthcdp read <ref...>');
      toolName = 'browser_read';
      toolArgs.refs = positionals;
      break;
    case 'wait': {
      assertMaxPositionals(1, 'stealthcdp wait [css] [--ms N] [--text <t>] ...');
      toolName = 'browser_wait';
      const msVal = takeFlag('--ms');
      if (typeof msVal === 'string') {
        toolArgs.ms = parseNumberFlag('--ms', msVal);
      }
      const frameVal = takeFlag('--frame');
      const stateVal = takeFlag('--state');
      const frameOpt = typeof frameVal === 'string' ? { frameId: frameVal } : {};
      const stateOpt = typeof stateVal === 'string' ? { state: stateVal } : {};
      const exactFlag = takeFlag('--exact') === true;
      const exactOpt = exactFlag ? { exact: true } : {};
      const cssFlag = takeFlag('--css');
      const cssArg = typeof cssFlag === 'string' ? cssFlag : undefined;
      if (positionals[0] && cssArg !== undefined) {
        throw new TypeError('Pass either a positional css selector or --css, not both');
      }
      const effectiveCss = cssArg ?? positionals[0];
      const condCandidates: Array<Record<string, unknown>> = [];
      const roleVal = takeFlag('--role');
      const nameVal = takeFlag('--name');
      const xpathVal = takeFlag('--xpath');
      const textVal = takeFlag('--text');
      const refVal = takeFlag('--ref');
      const urlVal = takeFlag('--url');
      const textGoneVal = takeFlag('--text-gone');
      const loadStateVal = takeFlag('--load-state');
      if (nameVal !== undefined && roleVal === undefined) {
        throw new TypeError('Option --name requires --role in stealthcdp wait');
      }
      if (exactFlag && roleVal === undefined && textVal === undefined) {
        throw new TypeError('Option --exact requires --role or --text in stealthcdp wait');
      }
      const hasElementTarget =
        roleVal !== undefined ||
        xpathVal !== undefined ||
        effectiveCss !== undefined ||
        textVal !== undefined ||
        refVal !== undefined;
      if (stateVal !== undefined && !hasElementTarget) {
        throw new TypeError(
          'Option --state applies only with --role, --xpath, --css, --text, or --ref in stealthcdp wait',
        );
      }
      if (typeof roleVal === 'string') {
        const name = typeof nameVal === 'string' ? nameVal : undefined;
        condCandidates.push({
          target: {
            role: roleVal,
            ...(name !== undefined ? { name } : {}),
            ...exactOpt,
          },
          ...stateOpt,
          ...frameOpt,
        });
      }
      if (typeof xpathVal === 'string') {
        condCandidates.push({ target: { xpath: xpathVal }, ...stateOpt, ...frameOpt });
      }
      if (effectiveCss !== undefined) {
        condCandidates.push({ target: { css: effectiveCss }, ...stateOpt, ...frameOpt });
      }
      if (typeof textVal === 'string') {
        condCandidates.push({
          target: { text: textVal, ...exactOpt },
          ...stateOpt,
          ...frameOpt,
        });
      }
      if (typeof refVal === 'string') {
        condCandidates.push({ ref: refVal, ...stateOpt, ...frameOpt });
      }
      if (typeof urlVal === 'string') {
        condCandidates.push({ url: urlVal, ...frameOpt });
      }
      if (typeof textGoneVal === 'string') {
        condCandidates.push({ textGone: textGoneVal, ...frameOpt });
      }
      if (typeof loadStateVal === 'string') {
        condCandidates.push({ loadState: loadStateVal, ...frameOpt });
      }
      if (condCandidates.length > 1) {
        throw new TypeError('Specify only one wait condition per stealthcdp wait invocation');
      }
      if (msVal !== undefined && (condCandidates.length > 0 || frameVal !== undefined)) {
        throw new TypeError('Option --ms cannot be combined with wait conditions or --frame');
      }
      if (msVal === undefined && condCandidates.length === 0) {
        throw new TypeError(
          'Usage: stealthcdp wait [css] | --ms <n> | --ref <e> | --text <t> | --text-gone <t> | --url <pat> | --load-state <s>',
        );
      }
      if (condCandidates.length === 1) {
        toolArgs.condition = condCandidates[0];
      }
      break;
    }
    case 'shot':
      assertMaxPositionals(1, 'stealthcdp shot [file.png]');
      toolName = 'browser_screenshot';
      shotOutputPath = positionals[0];
      pickFlags(flags, toolArgs, {
        '--full-page': ['fullPage', 'bool'],
        '--ref': 'ref',
        '--marks': 'marks',
        '--format': 'format',
      });
      break;
    case 'click': {
      if (!positionals[0] || positionals.length > 1)
        throw new TypeError('Usage: stealthcdp click <ref|x,y>');
      const target = parseEndpointArg(positionals[0]);
      const step: Record<string, unknown> =
        'ref' in target
          ? { action: 'click', ref: target.ref }
          : { action: 'click_at', x: target.x, y: target.y };
      if (takeFlag('--right')) step.button = 'right';
      if (takeFlag('--double')) step.clickCount = 2;
      toolName = actStep(step);
      break;
    }
    case 'fill': {
      if (positionals.length < 2) throw new TypeError('Usage: stealthcdp fill <ref> <text>');
      const step: Record<string, unknown> = {
        action: 'fill',
        ref: positionals[0],
        text: positionals.slice(1).join(' '),
      };
      pickFlags(flags, step, { '--submit': ['submit', 'bool'] });
      toolName = actStep(step);
      break;
    }
    case 'type': {
      if (!positionals.length) throw new TypeError('Usage: stealthcdp type [ref] <text>');
      const step: Record<string, unknown> =
        positionals.length >= 2 && /^e\d+$/.test(positionals[0]!)
          ? { action: 'type', ref: positionals[0], text: positionals.slice(1).join(' ') }
          : { action: 'type', text: positionals.join(' ') };
      pickFlags(flags, step, {
        '--replace': ['replace', 'bool'],
        '--submit': ['submit', 'bool'],
      });
      if (step.replace && !step.ref)
        throw new TypeError(
          'Usage: stealthcdp type <ref> <text> --replace (requires an element ref)',
        );
      toolName = actStep(step);
      break;
    }
    case 'press':
      if (!positionals[0] || positionals.length > 1)
        throw new TypeError('Usage: stealthcdp press <key>');
      toolName = actStep({ action: 'press_key', key: positionals[0] });
      break;
    case 'select':
      if (positionals.length < 2) throw new TypeError('Usage: stealthcdp select <ref> <value...>');
      toolName = actStep({ action: 'select', ref: positionals[0], values: positionals.slice(1) });
      break;
    case 'check':
      if (!positionals[0] || positionals.length > 1)
        throw new TypeError('Usage: stealthcdp check <ref> [--uncheck]');
      toolName = actStep({
        action: 'check',
        ref: positionals[0],
        checked: !takeFlag('--uncheck'),
      });
      break;
    case 'hover':
      if (!positionals[0] || positionals.length > 1)
        throw new TypeError('Usage: stealthcdp hover <ref|x,y>');
      toolName = actStep({ action: 'hover', ...parseEndpointArg(positionals[0]) });
      break;
    case 'drag': {
      if (positionals.length !== 2)
        throw new TypeError('Usage: stealthcdp drag <fromRef|x,y> <toRef|x,y>');
      const step: Record<string, unknown> = {
        action: 'drag',
        from: parseEndpointArg(positionals[0]!),
        to: parseEndpointArg(positionals[1]!),
      };
      pickFlags(flags, step, { '--mode': 'mode' });
      toolName = actStep(step);
      break;
    }
    case 'scroll': {
      assertMaxPositionals(1, 'stealthcdp scroll [up|down|left|right|top|bottom|intoView]');
      const dir = positionals[0] ?? 'down';
      const step: Record<string, unknown> = ['top', 'bottom', 'intoView'].includes(dir)
        ? { action: 'scroll', to: dir }
        : { action: 'scroll', direction: dir };
      pickFlags(flags, step, { '--ref': 'ref', '--amount': ['amount', 'number'] });
      toolName = actStep(step);
      break;
    }
    case 'dialog': {
      const verb = positionals[0];
      if (verb !== 'accept' && verb !== 'dismiss') {
        throw new TypeError(
          `Usage: stealthcdp dialog <accept|dismiss> [prompt]${verb ? ` (got: ${verb})` : ''}`,
        );
      }
      if (verb === 'dismiss' && positionals.length > 1) {
        throw new TypeError('stealthcdp dialog dismiss does not accept prompt text');
      }
      assertMaxPositionals(2, 'stealthcdp dialog <accept|dismiss> [prompt]');
      toolName = 'browser_dialog';
      toolArgs.accept = verb === 'accept';
      if (positionals[1] !== undefined) toolArgs.promptText = positionals[1];
      break;
    }
    case 'batch': {
      const fromStdin = takeFlag('--stdin') === true;
      if (fromStdin && positionals.length > 0)
        throw new TypeError('Pass either a JSON steps argument or --stdin, not both');
      if (!fromStdin && positionals.length !== 1)
        throw new TypeError('Usage: stealthcdp batch <jsonStepsArray> | --stdin');
      toolName = 'browser_act';
      toolArgs.steps = fromStdin
        ? await readBatchStepsFromStdin(stdin)
        : parseBatchStepsJson(positionals[0]!);
      break;
    }
    case 'eval': {
      assertMaxPositionals(1, 'stealthcdp eval <script> | --script-file <file>');
      const scriptFile = takeFlag('--script-file');
      if (positionals[0] && typeof scriptFile === 'string')
        throw new TypeError('Pass either inline script or --script-file, not both');
      if (!positionals[0] && typeof scriptFile !== 'string')
        throw new TypeError('Usage: stealthcdp eval <script> | --script-file <file>');
      toolName = 'browser_evaluate';
      if (positionals[0]) toolArgs.script = positionals[0];
      if (typeof scriptFile === 'string') toolArgs.scriptFile = scriptFile;
      pickFlags(flags, toolArgs, { '--ref': 'ref', '--arg': ['arg', 'json'] });
      if (takeFlag('--main')) toolArgs.world = 'main';
      const saveAsName = takeFlag('--save-as');
      const overwrite = takeFlag('--overwrite');
      const encoding = takeFlag('--encoding');
      if ((overwrite || encoding !== undefined) && typeof saveAsName !== 'string') {
        throw new TypeError('--overwrite and --encoding require --save-as <name>');
      }
      if (typeof saveAsName === 'string') {
        toolArgs.saveAs = {
          name: saveAsName,
          ...(overwrite ? { overwrite: true } : {}),
          ...(typeof encoding === 'string' ? { encoding } : {}),
        };
      }
      break;
    }
    case 'downloads': {
      assertMaxPositionals(1, 'stealthcdp downloads [list|wait|get]');
      const sub = positionals[0] ?? 'list';
      if (sub !== 'list' && sub !== 'wait' && sub !== 'get') {
        throw new TypeError(`Usage: stealthcdp downloads [list|wait|get] (got: ${sub})`);
      }
      toolName = 'browser_downloads';
      toolArgs.action = sub;
      if (sub === 'list') {
        pickFlags(flags, toolArgs, { '--filter': 'filter' });
      } else if (sub === 'wait') {
        pickFlags(flags, toolArgs, {
          '--after': ['after', 'number'],
          '--filter': 'filter',
        });
      } else {
        pickFlags(flags, toolArgs, { '--id': 'id' });
        if (!toolArgs.id) {
          throw new TypeError('Usage: stealthcdp downloads get --id <guid|sequence>');
        }
      }
      break;
    }
    case 'net': {
      assertMaxPositionals(1, 'stealthcdp net [start|stop|read|clear|body]');
      const sub = positionals[0] ?? 'read';
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'network';
        toolArgs.action = sub;
      } else if (sub === 'body') {
        toolName = 'browser_response_body';
        pickFlags(flags, toolArgs, { '--request-id': 'requestId' });
        if (!toolArgs.requestId) {
          throw new TypeError('Usage: stealthcdp net body --request-id <id>');
        }
      } else if (sub === 'read') {
        if (timeout !== undefined)
          throw new TypeError('Option --timeout is not supported by stealthcdp net read');
        toolName = 'browser_network';
        delete toolArgs.timeout;
        pickFlags(flags, toolArgs, {
          '--filter': 'filter',
          '--errors': ['onlyErrors', 'bool'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp net [start|stop|read|clear|body] (got: ${sub})`);
      }
      break;
    }
    case 'console': {
      assertMaxPositionals(1, 'stealthcdp console [start|stop|read|clear]');
      const sub = positionals[0] ?? 'read';
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'console';
        toolArgs.action = sub;
        pickFlags(flags, toolArgs, { '--runtime': ['includeRuntime', 'bool'] });
      } else if (sub === 'read') {
        if (timeout !== undefined)
          throw new TypeError('Option --timeout is not supported by stealthcdp console read');
        toolName = 'browser_console';
        delete toolArgs.timeout;
        pickFlags(flags, toolArgs, {
          '--filter': 'filter',
          '--errors': ['onlyErrors', 'bool'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp console [start|stop|read|clear] (got: ${sub})`);
      }
      break;
    }
    default:
      throw new TypeError(`Unknown CLI subcommand: ${cmd}`);
  }
  if (cmd !== 'snap' && takeFlag('--diff')) {
    toolArgs.snapshot = { mode: 'diff' };
  } else if (snapAfter && SNAP_COMMANDS.has(cmd)) {
    toolArgs.snapshot = true;
  }
  if (flags.size > 0) {
    throw new TypeError(`Option ${[...flags.keys()][0]} is not supported by stealthcdp ${cmd}`);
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

  const transport = new BrowserMcpSocketClientTransport({
    path: resolvedConn.path,
    token: resolvedConn.token,
    leaseId: resolvedConn.leaseId,
  });
  const client = new Client({ name: 'stealthcdp-cli', version: PACKAGE.version });
  try {
    await client.connect(transport);
    let reply: CallToolResult;
    try {
      reply = (await client.callTool({
        name: toolName,
        arguments: toolArgs,
      })) as CallToolResult;
    } catch (callError) {
      const msg = callError instanceof Error ? callError.message : String(callError);
      if (/Tool browser_[a-z_]+ not found/i.test(msg)) {
        throw new Error(
          `Connected daemon does not expose "${toolName}". Ensure the daemon uses the agent toolset with the required extensions and matches StealthCDP ${PACKAGE.version}; run "stealthcdp daemon stop" to restart it after upgrading.`,
          { cause: callError },
        );
      }
      throw callError;
    }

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
