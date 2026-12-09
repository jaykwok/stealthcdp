import { readRequestBody } from '@modelcontextprotocol/server';
import { isJsonContentType, jsonError } from './auth.ts';

export interface ReadJsonBodyOptions {
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
  headers?: HeadersInit;
  deadlineMessage?: string;
  tooLargeMessage?: string;
  invalidMessage?: string;
  onReadError?: (cause: unknown) => void;
}

/** Validates JSON content type, reads a request body under size and time limits, and parses JSON. */
export async function readJsonBody(
  request: Request,
  options: ReadJsonBodyOptions,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const fail = (status: number, message: string) => jsonError(status, message, options.headers);
  if (!isJsonContentType(request)) {
    return { ok: false, response: fail(415, 'Use application/json') };
  }
  const readController = new AbortController();
  const timer = setTimeout(
    () =>
      readController.abort(new Error(options.deadlineMessage ?? 'Request body deadline exceeded')),
    options.timeoutMs,
  );
  const signals = options.signal
    ? [request.signal, options.signal, readController.signal]
    : [request.signal, readController.signal];
  const signal = AbortSignal.any(signals);
  try {
    const bounded = new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: cancellableBody(request.body, signal),
      signal,
      duplex: 'half',
    } as RequestInit);
    const read = await readRequestBody(bounded, options.maxBytes);
    if (read.tooLarge) {
      return {
        ok: false,
        response: fail(413, options.tooLargeMessage ?? 'Request body too large'),
      };
    }
    return { ok: true, value: JSON.parse(read.text) };
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) options.onReadError?.(cause);
    return { ok: false, response: fail(400, options.invalidMessage ?? 'Invalid JSON body') };
  } finally {
    clearTimeout(timer);
  }
}

/** Wraps a readable byte stream so `onFinish` runs once on EOF, read error, or cancellation. */
export function observeStream(
  body: ReadableStream<Uint8Array>,
  onFinish: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onFinish();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (finished) return;
        if (next.done) {
          controller.close();
          finish();
        } else controller.enqueue(next.value);
      } catch (error) {
        if (!finished) {
          controller.error(error);
          finish();
        }
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/** Tie a web body reader to a deadline without leaving a locked stream behind. */
export function cancellableBody(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  let stopped = false;
  let abort: () => void;
  const detach = () => signal.removeEventListener('abort', abort);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        if (stopped) return;
        stopped = true;
        void reader.cancel(signal.reason).catch(() => {});
        controller.error(signal.reason);
        detach();
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) {
          stopped = true;
          detach();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        if (!stopped) {
          stopped = true;
          detach();
          controller.error(error);
        }
      }
    },
    async cancel(reason) {
      stopped = true;
      detach();
      await reader.cancel(reason).catch(() => {});
    },
  });
}
