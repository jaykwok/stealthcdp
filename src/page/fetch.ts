import { randomUUID } from 'node:crypto';
import type { Frame } from './frames.ts';
import { abortPageFetch, pageFetch } from '../dom/browser-runtime.ts';
import { FetchCancelledError } from '../errors.ts';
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
}
/** @internal See Frame.fetch(). */
export async function frameFetch<T>(
  frame: Frame,
  url: string,
  options: FetchOptions,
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
  // The page request must outlive the caller's wait, so it is stopped explicitly below.
  const request = frame.evaluate(
    pageFetch,
    { id, url, init, responseType, maxBytes },
    { world: 'isolated', timeout: Math.min(timeout + 5_000, MAX_TIMEOUT) },
  );
  // Registered before bounded() subscribes, so it is set before the caller sees the outcome.
  let finished = false;
  void request.then(
    () => (finished = true),
    () => (finished = true),
  );
  try {
    return (await bounded(request, { timeout, signal }, 'Page fetch')) as FetchResponse<T>;
  } catch (error) {
    // Otherwise the caller stopped waiting: a timeout, or an abort with any reason.
    if (finished) throw error;
    let aborted: boolean;
    try {
      aborted = await frame.evaluate(abortPageFetch, id, { world: 'isolated', timeout: 2_000 });
    } catch {
      // A replaced document has cancelled its own requests.
      aborted = frame.generation !== generation || frame.session !== session || frame.detached;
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
