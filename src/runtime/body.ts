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

async function readStreamTextBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  if (signal.aborted) throw signal.reason ?? new Error('Request body read aborted');
  if (!body) return { tooLarge: false, text: '' };
  const reader = body.getReader();
  let stopped = false;
  const onAbort = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason ?? new Error('Request body read aborted');
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        stopped = true;
        void reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    return {
      tooLarge: false,
      text: new TextDecoder('utf-8').decode(Buffer.concat(chunks, total)),
    };
  } finally {
    stopped = true;
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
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
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > options.maxBytes) {
      void request.body?.cancel().catch(() => {});
      return {
        ok: false,
        response: fail(413, options.tooLargeMessage ?? 'Request body too large'),
      };
    }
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
    const read = await readStreamTextBounded(request.body, options.maxBytes, signal);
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
