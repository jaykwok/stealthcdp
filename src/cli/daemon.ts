import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { isPidAlive, removeIfUnchanged, writeExclusiveFile, writeFileAtomic } from '../fs-utils.ts';
import { delay } from '../utils.ts';
import {
  BrowserMcpSocketClientTransport,
  isOwnerOnlyRealDir,
  socketAuthExchange,
} from '../mcp/socket.ts';
import { PACKAGE } from '../version.ts';
import { resolveDaemonExtensionFlags, validateDaemonStartFlags } from './server-args.ts';

export interface DaemonRecord {
  pid: number;
  path: string;
  token: string;
  startedAt: number;
  /** Recorded by v0.5.0+ daemons that support zero-lease `action: "ping"` probes. */
  ping?: boolean;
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

export interface CliConnectionFlags {
  leaseId: string;
  socketPath?: string;
  tokenEnv: string;
}

const EMPTY_LOCK_GRACE_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const RECLAIM_STALE_MS = 10_000;
const WIN_PIPE_PREFIX = '\\\\.\\pipe\\';
const WIN_BUSY_PIPE_RETRY_DELAYS_MS = [80, 160, 320, 320] as const;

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

async function readRawDaemonRecord(): Promise<DaemonRecord | undefined> {
  let text: string;
  try {
    text = await readFile(daemonStatePath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `Failed to read stealthcdp daemon state at ${daemonStatePath()}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  try {
    const raw = JSON.parse(text) as Partial<DaemonRecord>;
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
        ...(raw.ping === true ? { ping: true } : {}),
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

function hasErrnoCode(error: unknown, targetCode: string): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 5; depth++) {
    if ((cur as NodeJS.ErrnoException).code === targetCode) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function isEndpointDefinitelyGone(error: unknown): boolean {
  return (
    hasErrnoCode(error, 'ENOENT') ||
    hasErrnoCode(error, 'ECONNREFUSED') ||
    hasErrnoCode(error, 'ENOTSOCK')
  );
}

function isWindowsNamedPipePath(pipePath: string): boolean {
  return process.platform === 'win32' && pipePath.toLowerCase().startsWith(WIN_PIPE_PREFIX);
}

/**
 * Checks whether a Windows named pipe still exists in `\\.\pipe\`.
 * On Windows, libuv translates `ERROR_PIPE_BUSY` on a saturated pipe server into `ENOENT`,
 * so checking pipe existence distinguishes a busy live daemon from a genuinely dead endpoint.
 * Matches both top-level names and AppContainer-namespaced entries (`...\<pipeName>`).
 */
async function windowsNamedPipeExists(pipePath: string): Promise<boolean | undefined> {
  if (!isWindowsNamedPipePath(pipePath)) return undefined;
  const target = pipePath.slice(WIN_PIPE_PREFIX.length).toLowerCase();
  if (!target) return undefined;
  try {
    const names = await readdir(WIN_PIPE_PREFIX);
    const suffix = `\\${target}`;
    return names.some((name) => {
      const lower = name.toLowerCase();
      return lower === target || lower.endsWith(suffix);
    });
  } catch {
    return undefined;
  }
}

async function isTransientBusyPipeEnoent(
  pipePath: string,
  error: unknown,
  pid?: number,
): Promise<boolean> {
  if (!isWindowsNamedPipePath(pipePath) || !hasErrnoCode(error, 'ENOENT')) return false;
  if (pid !== undefined && !isPidAlive(pid)) return false;
  // Only a confirmed `false` proves the pipe is absent; both `true` (pipe exists & busy) and
  // `undefined` (pipe enumeration failed, e.g. EACCES) avoid misclassifying a live daemon as dead.
  return (await windowsNamedPipeExists(pipePath)) !== false;
}

function isSocketTimeoutError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    (error instanceof Error &&
      (error.message === 'Socket connect deadline exceeded' ||
        error.message === 'Socket authentication timed out')) ||
    (cause instanceof Error &&
      (cause.message === 'Socket connect deadline exceeded' ||
        cause.message === 'Socket authentication timed out'))
  );
}

async function requestDaemonShutdown(
  conn: Pick<CliConnectionOverride, 'path' | 'token'>,
  timeoutMs = 2000,
  pidHint?: number,
): Promise<{ acked: boolean; pid?: number; reason?: 'dead' | 'timeout' | 'rejected' }> {
  for (let attempt = 0; attempt <= WIN_BUSY_PIPE_RETRY_DELAYS_MS.length; attempt++) {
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
      if (await isTransientBusyPipeEnoent(conn.path, error, pidHint)) {
        const waitMs = WIN_BUSY_PIPE_RETRY_DELAYS_MS[attempt];
        if (waitMs !== undefined) {
          await delay(waitMs);
          continue;
        }
        return { acked: false, reason: 'timeout' };
      }
      if (isEndpointDefinitelyGone(error)) return { acked: false, reason: 'dead' };
      return { acked: false, reason: isSocketTimeoutError(error) ? 'timeout' : 'rejected' };
    }
  }
  return { acked: false, reason: 'timeout' };
}

async function probeLegacySocketIdentity(
  conn: CliConnectionOverride,
  pidHint?: number,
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
    if (await isTransientBusyPipeEnoent(conn.path, error, pidHint)) {
      return { status: 'unresponsive' };
    }
    return { status: isEndpointDefinitelyGone(error) ? 'dead' : 'unresponsive' };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Probes a local socket daemon without allocating or refreshing any browser lease via
 * authenticated `action: "ping"`. Only historical state records without `ping: true` may fall back
 * once to the legacy MCP handshake, and only when the peer immediately closes cleanly with zero
 * reply bytes on `action: "ping"`.
 */
async function probeSocketIdentity(
  conn: CliConnectionOverride,
  options: { allowLegacyFallback?: boolean; pid?: number; retryBusyPipe?: boolean } = {},
): Promise<{ status: 'alive' | 'dead' | 'unresponsive'; pid?: number }> {
  const maxAttempts = options.retryBusyPipe === false ? 0 : WIN_BUSY_PIPE_RETRY_DELAYS_MS.length;
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      const { socket, reply } = await socketAuthExchange(
        conn.path,
        { type: 'stealthcdp-auth', token: conn.token, action: 'ping' },
        1500,
      );
      socket.destroy();
      if (reply && reply.type === 'stealthcdp-auth' && reply.ok === true) {
        const pid =
          typeof reply.pid === 'number' && Number.isInteger(reply.pid) && reply.pid > 0
            ? reply.pid
            : undefined;
        return { status: 'alive', ...(pid !== undefined ? { pid } : {}) };
      }
      return { status: 'unresponsive' };
    } catch (error) {
      if (await isTransientBusyPipeEnoent(conn.path, error, options.pid)) {
        const waitMs = attempt < maxAttempts ? WIN_BUSY_PIPE_RETRY_DELAYS_MS[attempt] : undefined;
        if (waitMs !== undefined) {
          await delay(waitMs);
          continue;
        }
        return { status: 'unresponsive' };
      }
      if (isEndpointDefinitelyGone(error)) return { status: 'dead' };
      const elapsedMs = Date.now() - startedAt;
      const isImmediateEmptyClose =
        error instanceof Error &&
        (error as { emptyClose?: boolean }).emptyClose === true &&
        elapsedMs < 300;
      if (!isImmediateEmptyClose || options.allowLegacyFallback === false) {
        return { status: 'unresponsive' };
      }
      // Pre-0.5.0 daemons close immediately with 0 bytes on unrecognized `action: "ping"`.
      return probeLegacySocketIdentity(conn, options.pid);
    }
  }
  return { status: 'unresponsive' };
}

async function probeSocketConnection(
  conn: CliConnectionOverride,
  options?: { allowLegacyFallback?: boolean; pid?: number },
): Promise<boolean> {
  return (await probeSocketIdentity(conn, options)).status === 'alive';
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

function daemonRunningConflictError(pid: number): Error {
  return new Error(
    `stealthcdp daemon is already running (pid ${pid}); explicit startup options are not applied to an existing daemon (even if identical). Run "stealthcdp daemon stop" first, or set STEALTHCDP_CLI_STATE to start an isolated instance.`,
  );
}

function daemonUnresponsiveError(record: DaemonRecord): Error {
  return new Error(
    `stealthcdp daemon at ${record.path} (pid ${record.pid}) is still alive but unresponsive (handshake timed out or busy); retry shortly or run "stealthcdp daemon stop" to recover.`,
  );
}

type DaemonMode = 'auto' | 'existing';

function resolveDaemonMode(): DaemonMode {
  const raw = process.env.STEALTHCDP_DAEMON_MODE;
  if (raw === undefined || raw === '') return 'auto';
  if (raw === 'auto' || raw === 'existing') return raw;
  throw new TypeError(
    `Invalid STEALTHCDP_DAEMON_MODE=${JSON.stringify(raw)} (expected "auto" or "existing")`,
  );
}

async function ensureDaemon(
  launchFlags: readonly string[] = [],
  options?: { mode?: DaemonMode },
): Promise<DaemonRecord> {
  if (launchFlags.length > 0) {
    validateDaemonStartFlags(launchFlags);
  }
  const existing = await readDaemonRecord();
  if (existing) {
    const probe = await probeSocketIdentity(
      { path: existing.path, token: existing.token },
      { allowLegacyFallback: existing.ping !== true, pid: existing.pid },
    );
    if (probe.status === 'alive') {
      if (launchFlags.length > 0) throw daemonRunningConflictError(existing.pid);
      return existing;
    }
    if (probe.status === 'unresponsive') {
      throw daemonUnresponsiveError(existing);
    }
  }
  if (options?.mode === 'existing') {
    throw new Error(
      `No running stealthcdp daemon found at ${daemonStatePath()} (STEALTHCDP_DAEMON_MODE=existing). Run "stealthcdp daemon start" first, or pass --socket-path.`,
    );
  }
  return withDaemonLock(async () => {
    const lockedExisting = await readDaemonRecord();
    if (lockedExisting) {
      const probe = await probeSocketIdentity(
        { path: lockedExisting.path, token: lockedExisting.token },
        { allowLegacyFallback: lockedExisting.ping !== true, pid: lockedExisting.pid },
      );
      if (probe.status === 'alive') {
        if (launchFlags.length > 0) throw daemonRunningConflictError(lockedExisting.pid);
        return lockedExisting;
      }
      if (probe.status === 'unresponsive') {
        throw daemonUnresponsiveError(lockedExisting);
      }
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
      new URL(import.meta.url.endsWith('.ts') ? '../mcp/cli.ts' : '../mcp/cli.js', import.meta.url),
    );
    const daemonExtensionFlags = resolveDaemonExtensionFlags(launchFlags);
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
      ping: true,
    };
    const cleanupSpawnedChild = async (): Promise<void> => {
      const shutdown = await requestDaemonShutdown({ path: sockPath, token }, 1000, child.pid);
      if (!shutdown.acked || !(await waitForPidExit(child.pid!, 2000))) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill();
          } catch {}
        }
      }
    };
    try {
      const deadline = Date.now() + 8000;
      let ready = false;
      while (Date.now() < deadline) {
        const probe = await probeSocketIdentity(
          { path: sockPath, token },
          { allowLegacyFallback: false, pid: child.pid, retryBusyPipe: false },
        );
        if (probe.status === 'alive') {
          ready = true;
          break;
        }
        if (!isPidAlive(child.pid)) break;
        await delay(80);
      }
      if (!ready) {
        throw new Error('Timed out waiting for stealthcdp background daemon to listen');
      }
      await writeDaemonStateAtomically(record);
      return record;
    } catch (error) {
      await cleanupSpawnedChild();
      throw error;
    }
  });
}

export async function handleDaemonCommand(rest: readonly string[]): Promise<CliOutput> {
  const sub = rest[0] ?? 'status';
  if (sub === 'status') {
    if (rest.length > 1) {
      throw new TypeError(
        `stealthcdp daemon status does not accept extra arguments: ${rest.slice(1).join(' ')}`,
      );
    }
    const rec = await readDaemonRecord();
    const alive = rec
      ? await probeSocketConnection(
          { path: rec.path, token: rec.token },
          { allowLegacyFallback: rec.ping !== true, pid: rec.pid },
        )
      : false;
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
      const shutdown = await requestDaemonShutdown(
        { path: raw.path, token: raw.token },
        2000,
        raw.pid,
      );
      if (shutdown.acked) {
        const exited =
          shutdown.pid !== undefined
            ? await waitForPidExit(shutdown.pid, 7000)
            : !(await probeSocketConnection(
                { path: raw.path, token: raw.token },
                { allowLegacyFallback: raw.ping !== true, pid: raw.pid },
              ));
        if (exited) return clearAndReturn(true);
        return {
          exitCode: 1,
          stdout: '',
          stderr: `stealthcdp daemon (pid ${shutdown.pid ?? raw.pid}) acknowledged shutdown but did not exit within 7000ms`,
        };
      }
      if (shutdown.reason === 'dead') return clearAndReturn(false);
      const probe = await probeSocketIdentity(
        { path: raw.path, token: raw.token },
        { allowLegacyFallback: raw.ping !== true, pid: raw.pid },
      );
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

export async function resolveCliConnection(
  connFlags: CliConnectionFlags,
  override?: CliConnectionOverride,
): Promise<CliConnectionOverride> {
  if (override) {
    return { ...override, leaseId: connFlags.leaseId };
  }
  if (connFlags.socketPath !== undefined) {
    if (!connFlags.socketPath.trim()) {
      throw new TypeError('Option --socket-path requires a non-empty path');
    }
    const token = process.env[connFlags.tokenEnv];
    if (!token || token.length < 32) {
      throw new TypeError(`Set ${connFlags.tokenEnv} (>=32 chars) when using --socket-path`);
    }
    return { path: connFlags.socketPath, token, leaseId: connFlags.leaseId };
  }
  const mode = resolveDaemonMode();
  const daemon = await ensureDaemon([], { mode });
  return { path: daemon.path, token: daemon.token, leaseId: connFlags.leaseId };
}
