import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';

/** @internal Returns true when the OS reports `pid` is still alive (`EPERM` counts as live). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * @internal Atomically creates `path` with `O_CREAT | O_EXCL` (`wx`), writes `content`, and
 * returns the open handle. Removes the partial file if writing fails.
 */
export async function createExclusiveFile(
  path: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<FileHandle> {
  const handle = await open(path, 'wx', mode);
  try {
    await handle.writeFile(content, typeof content === 'string' ? 'utf8' : undefined);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/** @internal Atomically creates `path` exclusively (`wx`), writes `content`, and closes it. */
export async function writeExclusiveFile(
  path: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const handle = await createExclusiveFile(path, content, mode);
  await handle.close();
}

/**
 * @internal Writes `content` to a unique exclusive sibling temp file (never following symlinks at
 * the staging path) and atomically renames it onto `path`.
 */
export async function writeFileAtomic(
  path: string,
  content: string | Uint8Array,
  mode = 0o600,
): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeExclusiveFile(temp, content, mode);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** @internal Removes `path` only when its current UTF-8 text still matches `expected`. */
export async function removeIfUnchanged(path: string, expected: string): Promise<boolean> {
  try {
    if ((await readFile(path, 'utf8')) !== expected) return false;
    await rm(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
