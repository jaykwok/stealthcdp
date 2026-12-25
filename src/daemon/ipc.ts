import { once } from 'node:events';
import { lstat, realpath } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { abortReason } from '../utils.ts';

export const DEFAULT_SOCKET_MAX_MESSAGE_BYTES = 256 * 1024;
/** Maximum inbound client authentication request line size (keeps pre-auth memory tiny). */
export const MAX_AUTH_REQUEST_LINE_BYTES = 4096;
/** Maximum server authentication reply line size (accommodates full `EffectiveRuntimeConfig`). */
export const MAX_AUTH_REPLY_LINE_BYTES = 65_536;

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
