import { open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ProfileInUseError, StealthCdpError } from '../errors.ts';
import { createExclusiveFile, isPidAlive, removeTempFile } from '../fs-utils.ts';
import { boundedSignal } from '../utils.ts';

export const PROFILE_LOCK_FILE = '.stealthcdp.lock';
/** Exists while a process checks whether the lock's owner has exited. */
export const PROFILE_RECLAIM_FILE = `${PROFILE_LOCK_FILE}.reclaim`;
/** Tells this process from an earlier one with the same PID. */
const INSTANCE = String(performance.timeOrigin);

export function parseActivePort(contents: string): { port: string; path: string } | undefined {
  const [port, path] = contents.trim().split(/\r?\n/);
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return undefined;
  const numeric = Number(port);
  if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 65535) return undefined;
  return { port, path };
}

/**
 * Rejects while a Chrome still serves the endpoint recorded in the profile's DevToolsActivePort.
 * Removes the file when nothing answers there: a Chrome killed before a clean shutdown (for
 * example together with an MCP server its host terminated) leaves it behind.
 */
export async function removeStaleActivePort(profile: string): Promise<void> {
  const path = join(profile, 'DevToolsActivePort');
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const parsed = parseActivePort(contents);
  if (!parsed) {
    await rm(path, { force: true });
    return;
  }
  const { port, path: browserPath } = parsed;
  const live = await boundedSignal(
    async (signal) => {
      const response = await fetch(`http://127.0.0.1:${Number(port)}/json/version`, { signal });
      return (
        (
          (await response.json()) as { webSocketDebuggerUrl?: string }
        ).webSocketDebuggerUrl?.endsWith(browserPath) === true
      );
    },
    { timeout: 1000 },
    'DevToolsActivePort probe',
  )
    // Nothing answering there, or something other than Chrome's DevTools endpoint.
    .catch(() => false);
  if (live)
    throw new ProfileInUseError(
      profile,
      `Chrome is serving this profile on port ${port}; use connect(), or close that Chrome first`,
    );
  await rm(path, { force: true });
}

/**
 * Windows Chrome holds lockfile with exclusive sharing. Node reports EBUSY for the sharing
 * violation. Mere existence (including an unlocked file left after a crash) is not ownership.
 * Do not classify EACCES/EPERM as an owner: they can be filesystem permissions.
 * Unix SingletonLock/SingletonSocket need separate platform-specific validation.
 */
export async function checkNativeProfileLock(profile: string): Promise<void> {
  if (process.platform !== 'win32') return;
  let handle: FileHandle;
  try {
    handle = await open(join(profile, 'lockfile'), 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if ((error as NodeJS.ErrnoException).code === 'EBUSY')
      throw new ProfileInUseError(
        profile,
        'Chrome holds this profile lock; connect to its debugging endpoint, or close that Chrome first',
      );
    throw error;
  }
  await handle.close();
}

function writeLockFile(filePath: string): Promise<FileHandle> {
  return createExclusiveFile(filePath, `${process.pid}\n${hostname()}\n${INSTANCE}\n`);
}

function inspectLockOwner(contents: string): {
  owner: number;
  host: string;
  localValid: boolean;
  live: boolean;
} {
  const [pid, host = '', instance] = contents.split('\n');
  const owner = Number(pid);
  const localValid = host === hostname() && Number.isSafeInteger(owner) && owner > 0;
  // This PID with another start time was an exited process whose PID this one reuses, as
  // happens to PID 1 when a container restarts.
  const live =
    localValid &&
    !(owner === process.pid && instance && instance !== INSTANCE) &&
    isPidAlive(owner);
  return { owner, host, localValid, live };
}

export async function releaseProfileLock(
  profile: string,
  lock: FileHandle | undefined,
  options: { bestEffort?: boolean; onClosed?: () => void; onRemoved?: () => void } = {},
): Promise<void> {
  if (lock) {
    await (options.bestEffort ? lock.close().catch(() => {}) : lock.close());
    options.onClosed?.();
  }
  const lockPath = join(profile, PROFILE_LOCK_FILE);
  if (!lock) {
    // Retrying unlink after our handle closed: verify we still own the lock file before removing it.
    try {
      const content = await readFile(lockPath, 'utf8');
      const [pid, host = '', instance = ''] = content.split('\n');
      if (Number(pid) !== process.pid || host !== hostname() || instance !== INSTANCE) {
        options.onRemoved?.();
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        options.onRemoved?.();
        return;
      }
      if (!options.bestEffort) throw error;
      return;
    }
  }
  const remove = rm(lockPath, { force: true });
  if (options.bestEffort) {
    await remove.catch(() => {});
    options.onRemoved?.();
  } else {
    await remove;
    options.onRemoved?.();
  }
}

/**
 * Exclusive profile lock containing "pid\nhostname\nstart time". A lock left by a dead local
 * process (crash, kill -9) is replaced; locks held by live processes or other hosts are respected.
 */
export async function acquireProfileLock(profile: string): Promise<FileHandle> {
  const path = join(profile, PROFILE_LOCK_FILE);
  try {
    return await writeLockFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  // A contender that needed no recovery can still create the lock first.
  const claim = async () => {
    try {
      return await writeLockFile(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      throw new ProfileInUseError(profile, 'Another process acquired the profile lock first');
    }
  };
  // Serialize stale-lock deletion. Checking a PID and then unlinking without this guard lets
  // two contenders both read the stale owner and one delete the other's newly acquired lock.
  const recoveryPath = join(profile, PROFILE_RECLAIM_FILE);
  const recoveryBusy = () =>
    new StealthCdpError(
      `Profile lock recovery is in progress; if interrupted, remove ${recoveryPath} only after confirming the recorded owner has exited`,
    );
  const openRecovery = async (): Promise<FileHandle> => {
    try {
      return await writeLockFile(recoveryPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // If a previous recovery process crashed/exited before removing `.stealthcdp.lock.reclaim`,
      // reclaim it safely instead of wedging the persistent profile forever.
      let reclaimContents = '';
      try {
        reclaimContents = await readFile(recoveryPath, 'utf8');
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT')
          return await writeLockFile(recoveryPath);
        throw recoveryBusy();
      }
      if (reclaimContents) {
        const info = inspectLockOwner(reclaimContents);
        if (info.localValid && !info.live) {
          await rm(recoveryPath, { force: true });
          return await writeLockFile(recoveryPath);
        }
      }
      throw recoveryBusy();
    }
  };
  let recovery: FileHandle;
  try {
    recovery = await openRecovery();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw recoveryBusy();
  }
  try {
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return await claim();
    }
    const info = inspectLockOwner(contents);
    if (!info.localValid || info.live) {
      const message = `Profile is locked by ${info.owner > 0 ? `PID ${info.owner} on ${info.host || 'an unknown host'}` : 'another process'}; remove ${path} only after confirming it has exited`;
      if (info.localValid && info.live) throw new ProfileInUseError(profile, message);
      throw new StealthCdpError(message);
    }
    await rm(path, { force: true });
    return await claim();
  } finally {
    await recovery.close().catch(() => {});
    await removeTempFile(recoveryPath);
  }
}
