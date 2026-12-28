import { once } from 'node:events';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { isPidAlive } from '../fs-utils.ts';
import { abortReason } from '../utils.ts';

export const DEFAULT_SOCKET_MAX_MESSAGE_BYTES = 256 * 1024;
/** Maximum inbound client authentication request line size (keeps pre-auth memory tiny). */
export const MAX_AUTH_REQUEST_LINE_BYTES = 4096;
/** Maximum server authentication reply line size (accommodates full `EffectiveRuntimeConfig`). */
export const MAX_AUTH_REPLY_LINE_BYTES = 65_536;

const WIN_PIPE_PREFIX = '\\\\.\\pipe\\';
export const WIN_BUSY_PIPE_RETRY_DELAYS_MS = [80, 160, 320, 320] as const;

export function hasErrnoCode(error: unknown, targetCode: string): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 5; depth++) {
    if ((cur as NodeJS.ErrnoException).code === targetCode) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function isWindowsNamedPipePath(pipePath: string): boolean {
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

export async function isTransientBusyPipeEnoent(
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

export interface NdjsonLineReaderOptions {
  readonly maxBytes: number;
  readonly isClosed: () => boolean;
  readonly onFrame: (parsed: unknown) => void;
  readonly onOverflow: () => void;
  readonly onInvalidJson: () => void;
}

/**
 * Creates a bounded newline-delimited JSON chunk reader shared by daemon RPC server and client.
 */
export function createNdjsonLineReader(options: NdjsonLineReaderOptions): {
  onData: (chunk: Buffer) => void;
  reset: () => void;
} {
  let lineBuf: Buffer = Buffer.alloc(0);
  const reset = () => {
    lineBuf = Buffer.alloc(0);
  };
  const onData = (chunk: Buffer): void => {
    if (options.isClosed()) return;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) {
        const tail = chunk.subarray(start);
        if (lineBuf.length + tail.length > options.maxBytes) {
          options.onOverflow();
          return;
        }
        if (tail.length > 0) {
          lineBuf = lineBuf.length ? Buffer.concat([lineBuf, tail]) : Buffer.from(tail);
        }
        return;
      }
      const part = chunk.subarray(start, nl);
      if (lineBuf.length + part.length > options.maxBytes) {
        options.onOverflow();
        return;
      }
      const full = lineBuf.length ? Buffer.concat([lineBuf, part]) : part;
      lineBuf = Buffer.alloc(0);
      start = nl + 1;
      const text = full.toString('utf8').trim();
      if (!text) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        options.onInvalidJson();
        return;
      }
      options.onFrame(parsed);
      if (options.isClosed()) return;
    }
  };
  return { onData, reset };
}

/** Validates that `path` is a local Unix domain socket or local Windows named pipe path. */
export function localPath(path: string): void {
  if (process.platform === 'win32') {
    if (!/^\\\\\.\\pipe\\stealthcdp-[A-Za-z0-9._-]{1,80}$/.test(path))
      throw new TypeError('Use a local \\.\\pipe\\stealthcdp-NAME path');
  } else if (!isAbsolute(path) || Buffer.byteLength(path) > 100 || path.includes('\0'))
    throw new TypeError('Use an absolute Unix socket path of at most 100 bytes');
}

/**
 * Reads a single bounded newline-delimited JSON handshake frame from `socket` and leaves any
 * buffered trailing bytes pushed back onto the socket while pausing it.
 */
export async function readAuthLine(
  socket: Socket,
  timeout: number,
  maxBytes = MAX_AUTH_REQUEST_LINE_BYTES,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw abortReason(signal);
  return new Promise((done, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error('Socket authentication timed out')), timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.off('data', data);
      socket.off('error', fail);
      socket.off('end', onClose);
      socket.off('close', onClose);
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal!));
    };
    const fail = (cause?: Error, emptyClose = false) => {
      cleanup();
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const err = new Error('Socket authentication failed or timed out', { cause });
      if (emptyClose) Object.assign(err, { emptyClose: true });
      reject(err);
    };
    const stop = () => fail();
    const onClose = () => fail(undefined, buffer.length === 0);
    const data = (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      if (buffer.length + part.length > maxBytes) return stop();
      buffer = Buffer.concat([buffer, part]);
      if (newline < 0) return;
      socket.pause();
      cleanup();
      try {
        const parsed: unknown = JSON.parse(buffer.toString('utf8'));
        if (newline + 1 < chunk.length) socket.unshift(chunk.subarray(newline + 1));
        done(parsed);
      } catch {
        // No cause: a parse error quotes the raw line, which may hold a credential.
        stop();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('data', data).once('error', fail).once('end', onClose).once('close', onClose);
    socket.resume();
  });
}

/** @internal Returns true on Windows or when `dir` is a real directory owned by the current uid with zero group/other permission bits (`(mode & 0o077) === 0`). */
export async function isOwnerOnlyRealDir(dir: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  try {
    const info = await lstat(dir);
    return (
      info.isDirectory() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o077) === 0 &&
      (await realpath(dir)) === resolve(dir)
    );
  } catch {
    return false;
  }
}

/** @internal Connects to a local IPC socket, writes one JSON auth line, and reads one bounded JSON reply line. */
export async function socketAuthExchange(
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  onSocket?: (socket: Socket) => void,
  maxReplyBytes = MAX_AUTH_REPLY_LINE_BYTES,
  signal?: AbortSignal,
): Promise<{ socket: Socket; reply: Record<string, unknown> | null }> {
  if (signal?.aborted) throw abortReason(signal);
  localPath(path);
  const socket = createConnection(path);
  onSocket?.(socket);
  socket.on('error', () => {});
  const onAbort = () => {
    socket.destroy(abortReason(signal!));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => socket.destroy(new Error('Socket connect deadline exceeded')),
    timeoutMs,
  );
  try {
    await once(socket, 'connect', signal ? { signal } : undefined);
    if (signal?.aborted) throw abortReason(signal);
    socket.write(JSON.stringify(payload) + '\n');
    const reply = (await readAuthLine(socket, timeoutMs, maxReplyBytes, signal)) as Record<
      string,
      unknown
    > | null;
    if (signal?.aborted) throw abortReason(signal);
    return { socket, reply };
  } catch (error) {
    socket.destroy();
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
