import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const TRANSIENT_UNLINK_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

/** @internal Errno codes indicating hard-linking is unsupported on the target filesystem. */
export const HARDLINK_UNSUPPORTED = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
  'EACCES',
]);

/**
 * @internal Best-effort removal of a staging `.tmp` file with brief backoff retries for transient
 * Windows `EBUSY`/`EPERM`/`EACCES` contention (for example antivirus scanning right after writes).
 */
export async function removeTempFile(path: string, maxAttempts = 5): Promise<void> {
  let delayMs = 25;
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(path, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= maxAttempts || !TRANSIENT_UNLINK_ERRORS.has(code)) return;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 200);
    }
  }
}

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
    await removeTempFile(path);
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
  try {
    await handle.close();
  } catch (error) {
    await removeTempFile(path);
    throw error;
  }
}

/**
 * @internal Writes `content` to a unique exclusive sibling temp file (never following symlinks at
 * the staging path) and atomically renames it onto `path`. When `options.signal` aborts before
 * `rename()`, removes the temp file without replacing `path`.
 */
export async function writeFileAtomic(
  path: string,
  content: string | Uint8Array,
  mode = 0o600,
  options?: {
    signal?: AbortSignal;
    onCommitStart?: (commit: Promise<void>) => void;
  },
): Promise<void> {
  options?.signal?.throwIfAborted();
  let temp: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    options?.signal?.throwIfAborted();
    const candidate = join(dirname(path), `.stealthcdp-${process.pid}-${randomUUID()}.tmp`);
    try {
      await writeExclusiveFile(candidate, content, mode);
      temp = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 2) continue;
      throw error;
    }
  }
  if (!temp) throw new Error('Could not allocate exclusive temporary file');
  try {
    options?.signal?.throwIfAborted();
    const committing = (async () => {
      let delayMs = 25;
      for (let attempt = 1; ; attempt++) {
        try {
          await rename(temp, path);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (attempt >= 5 || !TRANSIENT_UNLINK_ERRORS.has(code) || options?.signal?.aborted) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          delayMs = Math.min(delayMs * 2, 200);
        }
      }
    })();
    options?.onCommitStart?.(committing);
    await committing;
  } catch (error) {
    await removeTempFile(temp);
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

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * @internal Strictly validates base64 text and decodes it to a `Buffer`, returning `undefined`
 * when the input contains invalid characters, bad padding/length, or exceeds `maxLength`.
 */
export function decodeStrictBase64(
  raw: string,
  options?: { stripWhitespace?: boolean; maxLength?: number },
): Buffer | undefined {
  const cleaned = options?.stripWhitespace ? raw.replace(/\s+/g, '') : raw;
  if (
    (options?.maxLength !== undefined && cleaned.length > options.maxLength) ||
    cleaned.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(cleaned)
  ) {
    return undefined;
  }
  return Buffer.from(cleaned, 'base64');
}

const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;

interface BoundedFileOptions {
  maxBytes: number;
  signal?: AbortSignal;
  onNotRegular: () => Error;
  onExceed: (bytes: number) => Error;
  onAbort?: (signal: AbortSignal) => Error;
}

/**
 * @internal Opens, validates, and reads a regular file bounded to `maxBytes` bytes in 64 KiB
 * chunks. Pre-allocates `stat.size + 1` bytes (zero copy on normal files) and expands at most
 * once to `maxBytes + 1` bytes if the file grows concurrently during reading. Always closes the
 * file handle in `finally`.
 */
export async function readBoundedRegularFile(
  path: string,
  options: BoundedFileOptions,
): Promise<Buffer> {
  const { maxBytes, signal, onNotRegular, onExceed, onAbort } = options;
  const checkAbort = () => {
    if (!signal?.aborted) return;
    if (onAbort) throw onAbort(signal);
    signal.throwIfAborted();
  };

  checkAbort();
  const handle = await open(path, 'r');
  try {
    checkAbort();
    const info = await handle.stat();
    checkAbort();
    if (!info.isFile()) throw onNotRegular();
    if (info.size > maxBytes) throw onExceed(info.size);

    const initialSize = Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : 0;
    const initialCapacity = Math.min(initialSize + 1, maxBytes + 1);
    let buffer = Buffer.allocUnsafe(initialCapacity);
    let total = 0;

    while (true) {
      checkAbort();
      const length = Math.min(BOUNDED_READ_CHUNK_BYTES, buffer.length - total);
      const { bytesRead } = await handle.read(buffer, total, length, total);
      checkAbort();
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw onExceed(total);
      if (total === buffer.length) {
        const grown = Buffer.allocUnsafe(maxBytes + 1);
        buffer.copy(grown, 0, 0, total);
        buffer = grown;
      }
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close().catch(() => {});
  }
}
