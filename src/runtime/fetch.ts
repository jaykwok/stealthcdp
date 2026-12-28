import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { sanitizeDownloadFilename } from '../browser/download.ts';
import { abortPageFetch, pageFetchBlob } from '../dom/browser-runtime.ts';
import { EvaluationError, FetchCancelledError, TimeoutError } from '../errors.ts';
import { decodeStrictBase64 } from '../fs-utils.ts';
import { frameFetch } from '../page/fetch.ts';
import type { Frame } from '../page/frames.ts';
import { releaseRemoteObjects, throwEvaluationException } from '../page/runtime.ts';
import type { Tab } from '../page/tab.ts';
import { abortReason, bounded, MAX_TIMEOUT } from '../utils.ts';
import { DispatchLedger, type ToolExecution } from '../mcp/execution.ts';
import {
  ArtifactSaveError,
  MAX_ARTIFACT_BYTES,
  MAX_STREAM_ARTIFACT_BYTES,
  saveArtifactStream,
  STREAM_BINARY_CHUNK_BYTES,
  validateSaveArtifactOptions,
  type SaveArtifactOptions,
} from '../mcp/scripts.ts';
import type { FrameLocator, FrameTarget } from '../mcp/policy.ts';
import { assertDocumentPin, captureDocumentPin, validateFrameTarget } from '../mcp/targets.ts';
import { result, toolError, type McpOpsContext } from '../mcp/ops/schemas.ts';

const DEFAULT_INLINE_FETCH_MAX_BYTES = 262_144;
const MAX_FETCH_BODY_LENGTH = 1_048_576;

export const fetchUrlSchema = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => {
    // eslint-disable-next-line no-control-regex -- reject control characters in URLs
    if (/[\x00-\x1f\x7f]/.test(value)) return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    // Allow relative URLs (resolved against the frame's current origin in page fetch())
    // or explicit absolute http:/https: URLs; reject file:/javascript:/data:/blob:/etc.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
      try {
        return ['http:', 'https:'].includes(new URL(trimmed).protocol);
      } catch {
        return false;
      }
    }
    return !trimmed.startsWith('//');
  }, 'Use an HTTP(S) URL or a relative path on the frame origin');

export const fetchMethodSchema = z.enum([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

export const fetchHeadersSchema = z
  .record(z.string().min(1).max(200), z.string().max(8192))
  .refine((headers) => Object.keys(headers).length <= 50, 'At most 50 request headers are allowed');

export const fetchSaveAsSchema = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(255)
      .describe('Plain destination file name inside downloadDir (no path separators)'),
    overwrite: z
      .boolean()
      .optional()
      .describe('When true, atomically replace an existing file instead of auto-suffixing'),
    minBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Require at least this many bytes before committing the file'),
    expectedBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Require this exact byte length before committing the file'),
  })
  .describe('Stream response bytes directly inside downloadDir');

export const fetchBodySchema = z.string().max(MAX_FETCH_BODY_LENGTH);

const MIME_PATTERN_RE = /^[a-z0-9!#$&^_.+-]+\/(?:\*|[a-z0-9!#$&^_.+-]+)$/;
export const MAX_REJECT_CONTENT_TYPES = 20;

export const fetchRejectContentTypesSchema = z
  .array(z.string().trim().min(1).max(200))
  .min(1)
  .max(MAX_REJECT_CONTENT_TYPES)
  .describe(
    'Reject responses matching any MIME type or type/* pattern before reading body or writing to disk (case-insensitive)',
  );

/**
 * Validates and normalizes `rejectContentTypes` entries to deduplicated lowercase MIME types
 * (`type/subtype` or `type/*`).
 */
export function normalizeRejectContentTypes(
  input: readonly string[] | undefined,
): readonly string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError('rejectContentTypes must contain at least one MIME type');
  }
  if (input.length > MAX_REJECT_CONTENT_TYPES) {
    throw new RangeError(
      `rejectContentTypes supports at most ${MAX_REJECT_CONTENT_TYPES} MIME types`,
    );
  }
  const unique = new Set<string>();
  for (const raw of input) {
    const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!base || !MIME_PATTERN_RE.test(base) || raw.includes(';')) {
      throw new TypeError(
        `Invalid MIME pattern in rejectContentTypes: ${JSON.stringify(raw)} (use "type/subtype" or "type/*")`,
      );
    }
    unique.add(base);
  }
  return [...unique];
}

/**
 * Parses a safe single-segment filename from a `Content-Disposition` header (RFC 5987 `filename*`
 * preferred over RFC 6266 `filename`), returning `undefined` when absent or unsafe.
 */
export function parseContentDispositionFilename(
  headerValue: string | undefined,
): string | undefined {
  if (!headerValue) return undefined;
  // 1. RFC 5987 extended parameter: filename*=UTF-8''%E5%90%88%E5%90%8C.pdf
  const extMatch = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i.exec(headerValue);
  if (extMatch) {
    const rawExt = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const firstQuote = rawExt.indexOf("'");
    const secondQuote = firstQuote >= 0 ? rawExt.indexOf("'", firstQuote + 1) : -1;
    if (firstQuote > 0 && secondQuote > firstQuote) {
      const charset = rawExt.slice(0, firstQuote).trim().toLowerCase();
      const encoded = rawExt.slice(secondQuote + 1).trim();
      let decoded: string | undefined;
      if (
        charset === 'utf-8' ||
        charset === 'utf8' ||
        charset === 'us-ascii' ||
        charset === 'ascii'
      ) {
        try {
          decoded = decodeURIComponent(encoded);
        } catch {
          decoded = undefined;
        }
      } else if (charset === 'iso-8859-1' || charset === 'latin1') {
        try {
          const bytes: number[] = [];
          for (let i = 0; i < encoded.length; i++) {
            if (encoded[i] === '%' && i + 2 < encoded.length) {
              const hex = Number.parseInt(encoded.slice(i + 1, i + 3), 16);
              if (!Number.isNaN(hex)) {
                bytes.push(hex);
                i += 2;
                continue;
              }
            }
            bytes.push(encoded.charCodeAt(i) & 0xff);
          }
          decoded = Buffer.from(bytes).toString('latin1');
        } catch {
          decoded = undefined;
        }
      }
      if (decoded) {
        const sanitized = sanitizeDownloadFilename(decoded, '');
        if (sanitized) return sanitized;
      }
    }
  }
  // 2. RFC 6266 standard parameter: filename="report.pdf" or filename=report.pdf
  const plainMatch = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]+))/i.exec(
    headerValue,
  );
  if (plainMatch) {
    const rawPlain =
      plainMatch[1] !== undefined
        ? plainMatch[1].replace(/\\(["\\])/g, '$1')
        : (plainMatch[2] ?? '').trim();
    const sanitized = sanitizeDownloadFilename(rawPlain, '');
    if (sanitized) return sanitized;
  }
  return undefined;
}

function headerContentDisposition(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  if (typeof headers['content-disposition'] === 'string') return headers['content-disposition'];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-disposition' && typeof v === 'string') return v;
  }
  return undefined;
}

export interface FetchOpArgs {
  tabId?: string;
  frameId?: string;
  frame?: FrameLocator;
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  headers?: Record<string, string>;
  body?: string;
  credentials?: 'omit' | 'same-origin' | 'include';
  mode?: 'cors' | 'no-cors' | 'same-origin';
  cache?: 'default' | 'no-store' | 'reload' | 'no-cache' | 'force-cache' | 'only-if-cached';
  redirect?: 'follow' | 'error' | 'manual';
  referrer?: string;
  referrerPolicy?: string;
  responseType?: 'text' | 'json' | 'base64';
  maxBytes?: number;
  requireOk?: boolean;
  rejectContentTypes?: readonly string[];
  saveAs?: Omit<SaveArtifactOptions, 'encoding'>;
  timeout: number;
}

export interface ValidatedFetchArgs {
  readonly frameTarget: FrameTarget;
  readonly maxBytes: number;
  readonly requireOk: boolean;
  readonly rejectContentTypes?: readonly string[];
}

const READ_FETCH_META_FN = `function() {
  return {
    url: this.url,
    status: this.status,
    statusText: this.statusText,
    ok: this.ok,
    redirected: this.redirected,
    type: this.type,
    headers: this.headers,
    mediaType: typeof this.mediaType === 'string' ? this.mediaType : '',
    rejectedContentType: typeof this.rejectedContentType === 'string' ? this.rejectedContentType : '',
    size: this.size,
    kind: this.kind,
  };
}`;

const READ_FETCH_BLOB_CHUNK_FN = `async function(start, end) {
  let buf;
  if (this.kind === 'blob') {
    buf = new Uint8Array(await this.data.slice(start, end).arrayBuffer());
  } else {
    buf = this.data.subarray(start, end);
  }
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}`;

export function validateFetchArgs(
  ops: Pick<McpOpsContext, 'effectiveReadOnly' | 'session'>,
  args: Pick<
    FetchOpArgs,
    | 'frameId'
    | 'frame'
    | 'responseType'
    | 'maxBytes'
    | 'requireOk'
    | 'rejectContentTypes'
    | 'saveAs'
  >,
): ValidatedFetchArgs {
  if (ops.effectiveReadOnly) {
    throw new Error('browser_fetch is disabled in read-only / inspect mode');
  }
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'frame');
  const rejectContentTypes = normalizeRejectContentTypes(args.rejectContentTypes);
  if (args.saveAs) {
    if (args.responseType !== undefined) {
      throw new TypeError('responseType cannot be combined with saveAs in browser_fetch');
    }
    validateSaveArtifactOptions(
      ops.session.options.downloadDir,
      ops.effectiveReadOnly,
      args.saveAs,
    );
    const maxBytes = args.maxBytes ?? MAX_STREAM_ARTIFACT_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_STREAM_ARTIFACT_BYTES) {
      throw new RangeError(
        `maxBytes with saveAs must be an integer between 0 and ${MAX_STREAM_ARTIFACT_BYTES}`,
      );
    }
    return {
      frameTarget,
      maxBytes,
      requireOk: args.requireOk ?? true,
      ...(rejectContentTypes ? { rejectContentTypes } : {}),
    };
  }
  const maxBytes = args.maxBytes ?? DEFAULT_INLINE_FETCH_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_ARTIFACT_BYTES) {
    throw new RangeError(
      `maxBytes for inline fetch must be an integer between 0 and ${MAX_ARTIFACT_BYTES}`,
    );
  }
  return {
    frameTarget,
    maxBytes,
    requireOk: args.requireOk ?? false,
    ...(rejectContentTypes ? { rejectContentTypes } : {}),
  };
}

function buildFetchInit(args: FetchOpArgs): Record<string, unknown> {
  const init: Record<string, unknown> = {};
  if (args.method !== undefined) init.method = args.method;
  if (args.headers !== undefined) init.headers = args.headers;
  if (args.body !== undefined) init.body = args.body;
  if (args.credentials !== undefined) init.credentials = args.credentials;
  if (args.mode !== undefined) init.mode = args.mode;
  if (args.cache !== undefined) init.cache = args.cache;
  if (args.redirect !== undefined) init.redirect = args.redirect;
  if (args.referrer !== undefined) init.referrer = args.referrer;
  if (args.referrerPolicy !== undefined) init.referrerPolicy = args.referrerPolicy;
  return init;
}

/**
 * Executes an authenticated `fetch()` inside the target frame's isolated world on the shared
 * per-tab read lane (concurrent with other `browser_fetch` / parallel `browser_run_script` calls
 * on the same tab, mutually exclusive with navigations and DOM writes).
 */
export async function opFetch(
  ops: McpOpsContext,
  args: FetchOpArgs,
  signal: AbortSignal,
  exec: ToolExecution,
  validated?: ValidatedFetchArgs,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  const ledger = new DispatchLedger();
  let pre: ValidatedFetchArgs;
  let tab: Tab;
  let tabAlias: string;
  let frame: Frame;
  let framePin: ReturnType<typeof captureDocumentPin>;
  try {
    pre = validated ?? validateFetchArgs(ops, args);
    exec.remaining(signal);
    tab = await exec.boundedSignal(
      (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
    tabAlias = session.tabAlias(tab.id);
    frame =
      pre.frameTarget.frameId !== undefined || pre.frameTarget.frame !== undefined
        ? session.resolveFrameTarget(tabAlias, pre.frameTarget)
        : session.frame(tabAlias, undefined);
    framePin = captureDocumentPin(frame, pre.frameTarget);
    await exec.guard(
      guardAction,
      {
        action: 'fetch',
        tabId: tabAlias,
        tab,
        args: { ...args },
      },
      signal,
    );
    assertDocumentPin(session, tab, framePin, 'fetch');
  } catch (preflightError) {
    return toolError(preflightError, { failedPhase: 'preflight' });
  }

  // Inline response path (reuses core frameFetch with isolated-world abort + dispatch tracking).
  if (!args.saveAs) {
    let dispatched = false;
    try {
      const slice = exec.remaining(signal);
      assertDocumentPin(session, tab, framePin, 'fetch');
      const response = await frameFetch(
        frame,
        args.url,
        {
          ...buildFetchInit(args),
          responseType: args.responseType ?? 'text',
          maxBytes: pre.maxBytes,
          timeout: slice.timeout!,
          signal: slice.signal!,
        },
        {
          beforeDispatch: () => {
            exec.remaining(signal);
            assertDocumentPin(session, tab, framePin, 'fetch');
          },
          onSent: () => {
            dispatched = true;
            ledger.markDispatched();
          },
          requireOk: pre.requireOk,
          ...(pre.rejectContentTypes ? { rejectContentTypes: pre.rejectContentTypes } : {}),
        },
      );
      if (pre.requireOk && !response.ok) {
        return toolError(
          new Error(
            `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} fetching ${response.url}`,
          ),
          {
            failedPhase: 'http',
            tabId: tabAlias,
            status: response.status,
            statusText: response.statusText,
            url: response.url,
            headers: response.headers,
          },
        );
      }
      if (response.rejectedContentType) {
        return toolError(
          new Error(
            `Rejected response Content-Type "${response.rejectedContentType}" fetching ${response.url}`,
          ),
          {
            failedPhase: 'content_type',
            retryable: false,
            tabId: tabAlias,
            status: response.status,
            statusText: response.statusText,
            url: response.url,
            mediaType: response.rejectedContentType,
            headers: response.headers,
          },
        );
      }
      const { rejectedContentType: _, ...cleanResponse } = response;
      const contentDispositionFilename = parseContentDispositionFilename(
        headerContentDisposition(cleanResponse.headers),
      );
      return result({
        tabId: tabAlias,
        ...cleanResponse,
        ...(contentDispositionFilename ? { contentDispositionFilename } : {}),
      });
    } catch (error) {
      return toolError(error, {
        ...ledger.errorFields(),
        failedPhase: dispatched ? 'fetch' : 'preflight',
        tabId: tabAlias,
      });
    }
  }

  // Streaming binary file path: fetch into a RemoteObject Blob inside Chrome, validate HTTP
  // status, and stream 3 MiB chunks directly to `downloadDir` via `saveArtifactStream`.
  const fetchId = randomUUID();
  const { generation, session: cdpSession } = frame;
  const fetchSlice = exec.remaining(signal);
  const fetchTimeout = fetchSlice.timeout!;
  const fetchSignal = fetchSlice.signal!;
  const dispatchGate = new AbortController();
  let dispatched = false;
  let preDispatchCancelled = false;
  const onAbort = () => {
    if (dispatched) return;
    preDispatchCancelled = true;
    dispatchGate.abort(abortReason(fetchSignal));
  };
  fetchSignal.addEventListener('abort', onAbort, { once: true });
  const detachAbort = () => fetchSignal.removeEventListener('abort', onAbort);

  let handle: Awaited<ReturnType<Frame['evaluateHandle']>> | undefined;
  try {
    const request = frame.evaluateHandle(
      pageFetchBlob,
      {
        id: fetchId,
        url: args.url,
        init: buildFetchInit(args),
        maxBytes: pre.maxBytes,
        requireOk: pre.requireOk,
        ...(pre.rejectContentTypes ? { rejectContentTypes: [...pre.rejectContentTypes] } : {}),
      },
      {
        world: 'isolated',
        timeout: Math.min(fetchTimeout + 5_000, MAX_TIMEOUT),
        signal: dispatchGate.signal,
        beforeDispatch: () => {
          exec.remaining(signal);
          assertDocumentPin(session, tab, framePin, 'fetch');
        },
        onSent: () => {
          dispatched = true;
          ledger.markDispatched();
          detachAbort();
        },
      },
    );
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
      handle = await bounded(request, { timeout: fetchTimeout, signal: fetchSignal }, 'Page fetch');
    } catch (error) {
      detachAbort();
      // Release any late-arriving RemoteObject handle after wait abandonment (timeout/abort).
      void request.then(
        (lateHandle) => {
          if (lateHandle.object.objectId) {
            releaseRemoteObjects(lateHandle.session, [lateHandle.object.objectId]);
          }
        },
        () => {},
      );
      if (finished && !preDispatchCancelled) throw error;
      if (!dispatched) {
        if (!dispatchGate.signal.aborted) dispatchGate.abort(error);
        const cause = preDispatchCancelled
          ? fetchSignal.aborted
            ? abortReason(fetchSignal)
            : new TimeoutError(`Page fetch timed out after ${fetchTimeout}ms`)
          : error;
        throw new FetchCancelledError(
          `Page fetch of ${args.url} was cancelled before dispatch`,
          true,
          { cause },
        );
      }
      let aborted: boolean;
      if (frame.generation !== generation || frame.session !== cdpSession || frame.detached) {
        aborted = true;
      } else {
        try {
          aborted = await frame.evaluate(abortPageFetch, fetchId, {
            world: 'isolated',
            timeout: 2_000,
          });
        } catch {
          aborted =
            frame.generation !== generation || frame.session !== cdpSession || frame.detached;
        }
      }
      throw new FetchCancelledError(
        aborted
          ? `Page fetch of ${args.url} was cancelled and aborted in the page`
          : `Page fetch of ${args.url} was cancelled; the page request had already finished or could not be reached`,
        aborted,
        { cause: error },
      );
    }

    const objectId = handle.object.objectId;
    if (!objectId) {
      throw new EvaluationError('Expected remote handle for streamed fetch response');
    }

    const metaWait = exec.remaining(signal);
    const metaCall = await handle.session.sendWith('Runtime.callFunctionOn', metaWait, {
      objectId,
      functionDeclaration: READ_FETCH_META_FN,
      returnByValue: true,
      awaitPromise: true,
    });
    throwEvaluationException(metaCall, handle.session);
    frame.assertDocument(handle.generation, handle.session, 'while reading fetch metadata');
    const meta = metaCall.result.value as {
      url: string;
      status: number;
      statusText: string;
      ok: boolean;
      redirected: boolean;
      type: string;
      headers: Record<string, string>;
      mediaType: string;
      rejectedContentType?: string;
      size: number;
      kind: 'none' | 'blob' | 'buffer';
    };
    if (!meta || typeof meta !== 'object' || typeof meta.status !== 'number') {
      throw new EvaluationError('Invalid fetch metadata envelope');
    }
    if (pre.requireOk && !meta.ok) {
      return toolError(
        new Error(
          `HTTP ${meta.status}${meta.statusText ? ` ${meta.statusText}` : ''} fetching ${meta.url}`,
        ),
        {
          failedPhase: 'http',
          tabId: tabAlias,
          status: meta.status,
          statusText: meta.statusText,
          url: meta.url,
          headers: meta.headers,
        },
      );
    }
    if (meta.rejectedContentType) {
      return toolError(
        new Error(
          `Rejected response Content-Type "${meta.rejectedContentType}" fetching ${meta.url}`,
        ),
        {
          failedPhase: 'content_type',
          retryable: false,
          tabId: tabAlias,
          status: meta.status,
          statusText: meta.statusText,
          url: meta.url,
          mediaType: meta.rejectedContentType,
          headers: meta.headers,
        },
      );
    }
    if (meta.kind !== 'blob' && meta.kind !== 'buffer') {
      throw new EvaluationError('Invalid streamed fetch body kind');
    }
    if (!Number.isInteger(meta.size) || meta.size < 0 || meta.size > pre.maxBytes) {
      throw new RangeError(
        `Fetched artifact size (${String(meta.size)}) exceeds ${pre.maxBytes} bytes limit`,
      );
    }

    const totalSize = meta.size;
    const mediaType = meta.mediaType || undefined;
    try {
      const artifact = await exec.boundedSignal(
        (saveSignal) =>
          saveArtifactStream(
            config.downloadDir,
            ops.effectiveReadOnly,
            args.saveAs!,
            { size: totalSize, ...(mediaType ? { mediaType } : {}) },
            async (writeChunk) => {
              for (let offset = 0; offset < totalSize; offset += STREAM_BINARY_CHUNK_BYTES) {
                const end = Math.min(totalSize, offset + STREAM_BINARY_CHUNK_BYTES);
                const expectedLen = end - offset;
                saveSignal.throwIfAborted();
                frame.assertDocument(
                  handle!.generation,
                  handle!.session,
                  'during fetch saveAs transfer',
                );
                const chunkWait = exec.remaining(saveSignal);
                const chunkCall = await handle!.session.sendWith(
                  'Runtime.callFunctionOn',
                  chunkWait,
                  {
                    objectId,
                    functionDeclaration: READ_FETCH_BLOB_CHUNK_FN,
                    arguments: [{ value: offset }, { value: end }],
                    returnByValue: true,
                    awaitPromise: true,
                  },
                );
                throwEvaluationException(chunkCall, handle!.session);
                frame.assertDocument(
                  handle!.generation,
                  handle!.session,
                  'during fetch saveAs transfer',
                );
                const rawB64 = chunkCall.result.value;
                const maxB64Len = Math.ceil(expectedLen / 3) * 4;
                const buf =
                  typeof rawB64 === 'string'
                    ? decodeStrictBase64(rawB64, { maxLength: maxB64Len })
                    : undefined;
                if (!buf) {
                  throw new EvaluationError('Invalid base64 chunk during fetch saveAs transfer');
                }
                if (buf.byteLength !== expectedLen) {
                  throw new EvaluationError(
                    `Binary chunk size mismatch during fetch saveAs transfer: expected ${expectedLen} bytes, received ${buf.byteLength}`,
                  );
                }
                await writeChunk(buf);
                saveSignal.throwIfAborted();
              }
            },
            pre.maxBytes,
            () => {
              saveSignal.throwIfAborted();
              frame.assertDocument(
                handle!.generation,
                handle!.session,
                'during fetch saveAs transfer',
              );
            },
            (commit) => session.holdCurrent(commit),
          ),
        'Saving fetched artifact',
        signal,
      );
      const contentDispositionFilename = parseContentDispositionFilename(
        headerContentDisposition(meta.headers),
      );
      return result({
        saved: true,
        tabId: tabAlias,
        ok: meta.ok,
        status: meta.status,
        statusText: meta.statusText,
        url: meta.url,
        redirected: meta.redirected,
        headers: meta.headers,
        ...(contentDispositionFilename ? { contentDispositionFilename } : {}),
        ...artifact,
      });
    } catch (saveCause) {
      throw new ArtifactSaveError(
        saveCause instanceof Error ? saveCause.message : String(saveCause),
        { cause: saveCause },
      );
    }
  } catch (error) {
    if (error instanceof ArtifactSaveError) {
      return toolError(error.cause ?? error, {
        ...ledger.errorFields(),
        failedPhase: 'save',
        tabId: tabAlias,
      });
    }
    return toolError(error, {
      ...ledger.errorFields(),
      failedPhase: dispatched ? 'fetch' : 'preflight',
      tabId: tabAlias,
    });
  } finally {
    detachAbort();
    if (handle?.object.objectId) {
      releaseRemoteObjects(handle.session, [handle.object.objectId]);
    }
  }
}
