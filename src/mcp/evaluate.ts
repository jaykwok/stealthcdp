import { randomBytes } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import type { Frame, World } from '../page/frames.ts';
import { checkException } from '../page/frames.ts';
import { releaseRemoteObjects } from '../page/runtime.ts';
import type { Session } from '../protocol/connection.ts';
import type { Element } from '../dom/element.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import { budget, type WaitOptions } from '../utils.ts';
import { DispatchLedger } from './execution.ts';
import { ArtifactSaveError, STREAM_BINARY_CHUNK_BYTES, type SavedArtifact } from './scripts.ts';

export const MAX_SCRIPT_LENGTH = 32_768;
export const MAX_ARGUMENT_LENGTH = 32_768;
export const MAX_SAVE_RESULT_LENGTH = 16 * 1024 * 1024;
const MAX_RESULT_LENGTH = 262_144;

export interface BinaryStreamOptions {
  maxBytes: number;
  chunkBytes?: number;
  inlineBytes?: number;
  saveStream: (
    meta: { size: number; mediaType?: string },
    pump: (writeChunk: (chunk: Buffer) => Promise<void>) => Promise<void>,
    assertCurrent: () => void,
  ) => Promise<SavedArtifact>;
}

export type EvaluatePacketResult =
  | { type: 'undefined' }
  | { type: 'json'; value: unknown }
  | { type: 'binary'; base64: string; mediaType?: string }
  | { type: 'streamed'; artifact: SavedArtifact };

/** Error raised before the user script CDP command is actually dispatched. */
export class EvaluatePreflightError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EvaluatePreflightError';
  }
}

const UNWRAP_EVAL_ENVELOPE_FN = `function() {
  if (this && typeof this === 'object' && this.type === 'stream') {
    return {
      type: 'stream',
      kind: this.kind,
      size: this.size,
      mediaType: typeof this.mediaType === 'string' ? this.mediaType : '',
    };
  }
  return this;
}`;

const READ_BINARY_CHUNK_FN = `async function(start, end) {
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

const SERIALIZE_EVAL_VALUE_BODY = (
  maxResultLength: number,
  acceptBinary: boolean,
  streamLimits?: { maxInlineBytes: number; maxStreamBytes: number },
) => `
        if (value === undefined) return { type: 'undefined' };
        ${
          acceptBinary
            ? streamLimits
              ? `
        if (typeof Blob !== 'undefined' && value instanceof Blob) {
          const blobSize = value.size;
          if (typeof blobSize === 'number' && Number.isFinite(blobSize) && blobSize >= 0) {
            if (blobSize > ${streamLimits.maxStreamBytes}) {
              throw new RangeError('Binary result exceeds ${streamLimits.maxStreamBytes} bytes saveAs streaming limit; use browser_downloads for larger files');
            }
            if (blobSize > ${streamLimits.maxInlineBytes}) {
              return { type: 'stream', kind: 'blob', size: blobSize, mediaType: value.type || '', data: value };
            }
          }
          const buf = new Uint8Array(await value.arrayBuffer());
          if (buf.byteLength > ${streamLimits.maxStreamBytes}) {
            throw new RangeError('Binary result exceeds ${streamLimits.maxStreamBytes} bytes saveAs streaming limit; use browser_downloads for larger files');
          }
          if (buf.byteLength > ${streamLimits.maxInlineBytes}) {
            return { type: 'stream', kind: 'blob', size: buf.byteLength, mediaType: value.type || '', data: new Blob([buf]) };
          }
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          return { type: 'binary', base64: btoa(bin), ...(value.type ? { mediaType: value.type } : {}) };
        }
        if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
          const buf = value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          if (buf.byteLength > ${streamLimits.maxStreamBytes}) {
            throw new RangeError('Binary result exceeds ${streamLimits.maxStreamBytes} bytes saveAs streaming limit; use browser_downloads for larger files');
          }
          if (buf.byteLength > ${streamLimits.maxInlineBytes}) {
            if (typeof Blob !== 'undefined') {
              return { type: 'stream', kind: 'blob', size: buf.byteLength, mediaType: '', data: new Blob([buf]) };
            }
            return { type: 'stream', kind: 'buffer', size: buf.byteLength, mediaType: '', data: buf.slice() };
          }
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          return { type: 'binary', base64: btoa(bin) };
        }
        `
              : `
        if (typeof Blob !== 'undefined' && value instanceof Blob) {
          if (typeof value.size === 'number' && Math.ceil(value.size / 3) * 4 > ${maxResultLength}) {
            throw new RangeError('Binary result exceeds ${maxResultLength} base64 characters');
          }
          const buf = new Uint8Array(await value.arrayBuffer());
          const estLen = Math.ceil(buf.byteLength / 3) * 4;
          if (estLen > ${maxResultLength}) throw new RangeError('Binary result exceeds ${maxResultLength} base64 characters');
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          return { type: 'binary', base64: btoa(bin), ...(value.type ? { mediaType: value.type } : {}) };
        }
        if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
          const buf = value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          const estLen = Math.ceil(buf.byteLength / 3) * 4;
          if (estLen > ${maxResultLength}) throw new RangeError('Binary result exceeds ${maxResultLength} base64 characters');
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          return { type: 'binary', base64: btoa(bin) };
        }
        `
            : ''
        }
        const json = JSON.stringify(value);
        if (json === undefined) throw new TypeError('Return a JSON-serializable value or undefined');
        if (json.length > ${maxResultLength}) throw new RangeError('Script result exceeds ${maxResultLength} JSON characters; return a smaller projection');
        return { type: 'json', json };
`;

/** Script compilation and execution occur in Chrome, never in the MCP host. */
export async function evaluateScript(
  frame: Frame,
  script: string,
  arg: unknown,
  options: WaitOptions & {
    world: World;
    timeout: number;
    element?: Element;
    maxResultLength?: number;
    acceptBinary?: boolean;
    streamBinary?: BinaryStreamOptions;
    beforeDispatch?: () => void;
    ledger: DispatchLedger;
  },
): Promise<EvaluatePacketResult> {
  const maxResultLength = options.maxResultLength ?? MAX_RESULT_LENGTH;
  const acceptBinary = options.acceptBinary === true || options.streamBinary !== undefined;
  const streamBinary = options.streamBinary;
  const maxInlineBytes =
    streamBinary !== undefined
      ? Math.min(
          streamBinary.inlineBytes ?? Math.floor(maxResultLength / 4) * 3,
          streamBinary.maxBytes,
        )
      : Math.floor(maxResultLength / 4) * 3;
  const serializeTail = SERIALIZE_EVAL_VALUE_BODY(
    maxResultLength,
    acceptBinary,
    streamBinary ? { maxInlineBytes, maxStreamBytes: streamBinary.maxBytes } : undefined,
  );
  // Encode twice: a JS string containing JSON, not an object literal. This also
  // preserves own __proto__ keys and keeps argument text separate from code.
  const argument = JSON.stringify(JSON.stringify(arg));
  const { ledger } = options;
  const markDispatched = () => {
    ledger.markDispatched();
  };
  try {
    const step = budget(options, 'evaluation');
    const unwrapRemote = async (
      remote: Protocol.Runtime.RemoteObject,
      session: Session,
      generation: number,
      releaseOwned: boolean,
    ): Promise<
      { kind: 'packet'; packet: unknown } | { kind: 'streamed'; artifact: SavedArtifact }
    > => {
      try {
        if (!remote.objectId) {
          return { kind: 'packet', packet: remote.value };
        }
        const assertCurrent = () => {
          frame.assertDocument(generation, session, 'during binary saveAs transfer');
          step();
        };
        try {
          const metaWait = step();
          const metaCall = await session.sendWith('Runtime.callFunctionOn', metaWait, {
            objectId: remote.objectId,
            functionDeclaration: UNWRAP_EVAL_ENVELOPE_FN,
            returnByValue: true,
            awaitPromise: true,
          });
          checkException(metaCall, session);
          frame.assertDocument(generation, session, 'while reading evaluation result');
          const unwrapped = metaCall.result.value;
          if (
            streamBinary &&
            unwrapped &&
            typeof unwrapped === 'object' &&
            'type' in unwrapped &&
            unwrapped.type === 'stream'
          ) {
            const rawMeta = unwrapped as {
              kind?: unknown;
              size?: unknown;
              mediaType?: unknown;
            };
            if (rawMeta.kind !== 'blob' && rawMeta.kind !== 'buffer') {
              throw new EvaluationError('Invalid streamed binary kind');
            }
            if (
              typeof rawMeta.size !== 'number' ||
              !Number.isInteger(rawMeta.size) ||
              rawMeta.size <= 0 ||
              rawMeta.size > streamBinary.maxBytes
            ) {
              throw new RangeError(
                `Binary artifact size (${String(rawMeta.size)}) exceeds ${streamBinary.maxBytes} bytes saveAs streaming limit; use browser_downloads for larger files`,
              );
            }
            const totalSize = rawMeta.size;
            const mediaType =
              typeof rawMeta.mediaType === 'string' && rawMeta.mediaType
                ? rawMeta.mediaType
                : undefined;
            const chunkBytes = streamBinary.chunkBytes ?? STREAM_BINARY_CHUNK_BYTES;
            const artifact = await streamBinary.saveStream(
              { size: totalSize, ...(mediaType ? { mediaType } : {}) },
              async (writeChunk) => {
                for (let offset = 0; offset < totalSize; offset += chunkBytes) {
                  const end = Math.min(totalSize, offset + chunkBytes);
                  const expectedLen = end - offset;
                  frame.assertDocument(generation, session, 'during binary saveAs transfer');
                  const chunkWait = step();
                  const chunkCall = await session.sendWith('Runtime.callFunctionOn', chunkWait, {
                    objectId: remote.objectId!,
                    functionDeclaration: READ_BINARY_CHUNK_FN,
                    arguments: [{ value: offset }, { value: end }],
                    returnByValue: true,
                    awaitPromise: true,
                  });
                  checkException(chunkCall, session);
                  frame.assertDocument(generation, session, 'during binary saveAs transfer');
                  const rawB64 = chunkCall.result.value;
                  const maxB64Len = Math.ceil(expectedLen / 3) * 4;
                  if (
                    typeof rawB64 !== 'string' ||
                    rawB64.length > maxB64Len ||
                    rawB64.length % 4 !== 0 ||
                    !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64)
                  ) {
                    throw new EvaluationError('Invalid base64 chunk during binary saveAs transfer');
                  }
                  const buf = Buffer.from(rawB64, 'base64');
                  if (buf.byteLength !== expectedLen) {
                    throw new EvaluationError(
                      `Binary chunk size mismatch during saveAs transfer: expected ${expectedLen} bytes, received ${buf.byteLength}`,
                    );
                  }
                  await writeChunk(buf);
                }
              },
              assertCurrent,
            );
            return { kind: 'streamed', artifact };
          }
          return { kind: 'packet', packet: unwrapped };
        } catch (saveCause) {
          const msg = saveCause instanceof Error ? saveCause.message : String(saveCause);
          throw new ArtifactSaveError(msg, { cause: saveCause });
        }
      } finally {
        if (releaseOwned && remote.objectId) {
          releaseRemoteObjects(session, [remote.objectId]);
        }
      }
    };

    const run = async (
      binding?: string,
    ): Promise<
      { kind: 'packet'; packet: unknown } | { kind: 'streamed'; artifact: SavedArtifact }
    > => {
      const bindElement = binding
        ? `
        const boundElement = globalThis[${JSON.stringify(binding)}];
        try { delete globalThis[${JSON.stringify(binding)}]; } catch {}
        if (!boundElement?.isConnected) return { type: 'detached' };
      `
        : '';
      const expression = `(async () => {
        ${bindElement}
        const value = await (async (arg${binding ? ', el' : ''}) => {
          ${script}
        })(JSON.parse(${argument})${binding ? ', boundElement' : ''});
        ${serializeTail}
      })()`;
      const wait = step();
      if (streamBinary) {
        const handle = await frame.evaluateHandle<unknown>(expression, undefined, {
          world: options.world,
          ...wait,
          executionTimeout: wait.timeout,
          beforeDispatch: options.beforeDispatch,
          onSent: markDispatched,
        });
        return unwrapRemote(handle.object, handle.session, handle.generation, true);
      }
      const value = await frame.evaluate<unknown>(expression, undefined, {
        world: options.world,
        ...wait,
        executionTimeout: wait.timeout,
        beforeDispatch: options.beforeDispatch,
        onSent: markDispatched,
      });
      return { kind: 'packet', packet: value };
    };
    let outcome:
      { kind: 'packet'; packet: unknown } | { kind: 'streamed'; artifact: SavedArtifact };
    const element = options.element;
    if (element && options.world === 'main') {
      // In the page's main world, bind `el` via Runtime.callFunctionOn instead of installing a
      // transient getter on globalThis so pages observing Object.defineProperty(globalThis, ...)
      // see zero global writes. CDP callFunctionOn has no synchronous executionTimeout parameter,
      // so the host-side deadline and AbortSignal bound the wait instead.
      const functionDeclaration = `async function(rawArg) {
        if (!this?.isConnected) return { type: 'detached' };
        const value = await (async (arg, el) => {
          ${script}
        })(JSON.parse(rawArg), this);
        ${serializeTail}
      }`;
      outcome = await element.withObject(
        async (objectId, objectGroup) => {
          element.assertValid();
          const callWait = ledger.sentHook(step());
          options.beforeDispatch?.();
          const call = await element.session.sendWith('Runtime.callFunctionOn', callWait, {
            objectId,
            objectGroup,
            functionDeclaration,
            arguments: [{ value: JSON.stringify(arg) }],
            returnByValue: !streamBinary,
            awaitPromise: true,
          });
          checkException(call);
          element.assertValid();
          if (streamBinary) {
            return unwrapRemote(call.result, element.session, element.frame.generation, false);
          }
          return { kind: 'packet', packet: call.result.value };
        },
        { world: 'main', ...step() },
      );
    } else if (element) {
      outcome = await element.withObject(
        async (objectId, objectGroup) => {
          // Only Runtime.evaluate supports a renderer execution deadline. A non-enumerable,
          // self-deleting globalThis getter hands it the exact resolved node (including nodes
          // inside closed shadow roots) without firing DOM events or leaving branded strings.
          const contextId = await frame.context(options.world, step());
          element.assertValid();
          options.beforeDispatch?.();
          const binding = `__$${randomBytes(12).toString('hex')}`;
          let consumed = false;
          try {
            const wait = step();
            const setup = await element.session.sendWith('Runtime.callFunctionOn', wait, {
              objectId,
              objectGroup,
              functionDeclaration: `function(name) {
              const target = this;
              Object.defineProperty(globalThis, name, {
                configurable: true,
                enumerable: false,
                get() {
                  try { delete globalThis[name]; } catch {}
                  return target;
                },
              });
            }`,
              arguments: [{ value: binding }],
              returnByValue: true,
            });
            checkException(setup);
            element.assertValid();
            options.beforeDispatch?.();
            const result = await run(binding);
            consumed = true;
            element.assertValid();
            return result;
          } finally {
            if (!consumed && !element.session.closed) {
              // Disarm in the original realm even when the caller stopped waiting for setup.
              void element.session
                .sendWith(
                  'Runtime.evaluate',
                  { timeout: 1000 },
                  {
                    contextId,
                    expression: `try { delete globalThis[${JSON.stringify(binding)}]; } catch {}`,
                    timeout: 1000,
                    returnByValue: true,
                  },
                )
                .catch(() => {});
            }
          }
        },
        { world: options.world, ...step() },
      );
    } else {
      outcome = await run();
    }
    if (outcome.kind === 'streamed') {
      return { type: 'streamed', artifact: outcome.artifact };
    }
    const packet = outcome.packet;
    // Main-world builtins may be modified by the page. Check the envelope again
    // on the host; this bounds returned data, not arbitrary page memory usage.
    if (!packet || typeof packet !== 'object') throw new EvaluationError('Invalid script result');
    if ('type' in packet && packet.type === 'detached')
      throw new StaleElementError('Element was removed from its document', {
        reason: 'node-detached',
      });
    if ('type' in packet && packet.type === 'undefined') return { type: 'undefined' };
    if (
      acceptBinary &&
      'type' in packet &&
      packet.type === 'binary' &&
      'base64' in packet &&
      typeof packet.base64 === 'string' &&
      packet.base64.length <= maxResultLength
    ) {
      const mediaType =
        'mediaType' in packet && typeof packet.mediaType === 'string'
          ? packet.mediaType
          : undefined;
      return {
        type: 'binary',
        base64: packet.base64,
        ...(mediaType ? { mediaType } : {}),
      };
    }
    if (
      !('type' in packet) ||
      packet.type !== 'json' ||
      !('json' in packet) ||
      typeof packet.json !== 'string' ||
      packet.json.length > maxResultLength
    )
      throw new EvaluationError('Invalid or oversized script result');
    return { type: 'json', value: JSON.parse(packet.json) as unknown };
  } catch (error) {
    if (error instanceof ArtifactSaveError || error instanceof EvaluatePreflightError) throw error;
    if (!ledger.dispatched) {
      throw new EvaluatePreflightError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    if (error instanceof EvaluationError) throw new EvaluationError(error.message.slice(0, 4000));
    throw error;
  }
}
