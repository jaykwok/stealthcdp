import { randomUUID } from 'node:crypto';
import type { Frame } from './frames.ts';
import { abortPageFetch, pageFetch } from '../dom/browser-runtime.ts';
import { FetchCancelledError, TimeoutError } from '../errors.ts';
import {
  abortReason,
  bounded,
  MAX_TIMEOUT,
  nonNegativeInt,
  timeoutValue,
  type WaitOptions,
} from '../utils.ts';
export interface FetchOptions extends WaitOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** As for the page's fetch(): defaults to same-origin. */
  credentials?: 'omit' | 'same-origin' | 'include';
  mode?: 'cors' | 'no-cors' | 'same-origin';
  cache?: RequestCache;
  redirect?: 'follow' | 'error' | 'manual';
  referrer?: string;
  referrerPolicy?: string;
  /** How the body is returned: text (default), parsed JSON, or base64 for binary data. */
  responseType?: 'text' | 'json' | 'base64';
  /** Larger responses are aborted and rejected. Defaults to 10 MiB. */
  maxBytes?: number;
}
export interface FetchResponse<T = unknown> {
  url: string;
  status: number;
  statusText: string;
  ok: boolean;
  redirected: boolean;
  type: string;
  headers: Record<string, string>;
  body: T;
  /** @internal Present when `FrameFetchHooks.rejectContentTypes` rejected the response before reading its body. */
  rejectedContentType?: string;
}
/** @internal Lifecycle hooks used by runtime `opFetch` to record transport dispatch without changing public `Frame.fetch()`. */
export interface FrameFetchHooks {
  beforeDispatch?: () => void;
  onSent?: () => void;
  requireOk?: boolean;
  rejectContentTypes?: readonly string[];
}
/** @internal See Frame.fetch(). */
export async function frameFetch<T>(
  frame: Frame,
  url: string,
  options: FetchOptions,
  hooks?: FrameFetchHooks,
): Promise<FetchResponse<T>> {
  const {
    timeout = 30_000,
    signal,
    responseType = 'text',
    maxBytes = 10 * 1024 * 1024,
    ...init
  } = options;
  if (!['text', 'json', 'base64'].includes(responseType))
    throw new TypeError('responseType must be text, json or base64');
  nonNegativeInt(maxBytes, 'maxBytes');
  timeoutValue(timeout);
  if (signal?.aborted) throw abortReason(signal);
  const id = randomUUID();
  const { generation, session } = frame;
  const deadline = performance.now() + timeout;
  const dispatchGate = new AbortController();
  let cancelled = false;
  let dispatched = false;
  let preDispatchCancelled = false;
  const forwardAbort = () => {
    if (dispatched) return;
    preDispatchCancelled = true;
    dispatchGate.abort(abortReason(signal!));
  };
  signal?.addEventListener('abort', forwardAbort, { once: true });
  const detachAbort = () => {
    signal?.removeEventListener('abort', forwardAbort);
  };
  // The page request must outlive the caller's wait once dispatched, so it is stopped explicitly below.
  const request = frame.evaluate(
    pageFetch,
    {
      id,
      url,
      init,
      responseType,
      maxBytes,
      ...(hooks?.requireOk !== undefined ? { requireOk: hooks.requireOk } : {}),
      ...(hooks?.rejectContentTypes?.length
        ? { rejectContentTypes: [...hooks.rejectContentTypes] }
        : {}),
    },
    {
      world: 'isolated',
      timeout: Math.min(timeout + 5_000, MAX_TIMEOUT),
      signal: dispatchGate.signal,
      beforeDispatch: () => {
        if (cancelled || signal?.aborted || performance.now() >= deadline) {
          preDispatchCancelled = true;
          throw new Error('Page fetch cancelled before dispatch');
        }
        hooks?.beforeDispatch?.();
      },
      onSent: () => {
        dispatched = true;
        detachAbort();
        hooks?.onSent?.();
      },
    },
  );
  // Registered before bounded() subscribes, so it is set before the caller sees the outcome.
  let finished = false;
  void request.then(
    () => {
      finished = true;
      detachAbort();
    },
    () => {
      finished = true;
      detachAbort();
    },
  );
  try {
    return (await bounded(request, { timeout, signal }, 'Page fetch')) as FetchResponse<T>;
  } catch (error) {
    detachAbort();
    // Otherwise the caller stopped waiting: a timeout, or an abort with any reason.
    if (finished && !preDispatchCancelled) throw error;
    cancelled = true;
    if (!dispatched) {
      if (!dispatchGate.signal.aborted) {
        dispatchGate.abort(error);
      }
      const cause = preDispatchCancelled
        ? signal?.aborted
          ? abortReason(signal)
          : new TimeoutError(`Page fetch timed out after ${timeout}ms`)
        : error;
      throw new FetchCancelledError(
        `Page fetch of ${url} was cancelled before the request was dispatched`,
        true,
        { cause },
      );
    }
    let aborted: boolean;
    if (frame.generation !== generation || frame.session !== session || frame.detached) {
      // A replaced or detached document has already cancelled its own requests.
      aborted = true;
    } else {
      try {
        aborted = await frame.evaluate(abortPageFetch, id, { world: 'isolated', timeout: 2_000 });
      } catch {
        // A replaced document has cancelled its own requests.
        aborted = frame.generation !== generation || frame.session !== session || frame.detached;
      }
    }
    throw new FetchCancelledError(
      aborted
        ? `Page fetch of ${url} was cancelled and aborted in the page`
        : `Page fetch of ${url} was cancelled; the page request had already finished or could not be reached`,
      aborted,
      { cause: error },
    );
  }
}
