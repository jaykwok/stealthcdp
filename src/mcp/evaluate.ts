import { randomBytes } from 'node:crypto';
import type { Frame, World } from '../page/frames.ts';
import { checkException } from '../page/frames.ts';
import type { Element } from '../dom/element.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import { budget, type WaitOptions } from '../utils.ts';

export const MAX_SCRIPT_LENGTH = 32_768;
export const MAX_ARGUMENT_LENGTH = 32_768;
export const MAX_SAVE_RESULT_LENGTH = 16 * 1024 * 1024;
const MAX_RESULT_LENGTH = 262_144;

export type EvaluatePacketResult =
  | { type: 'undefined' }
  | { type: 'json'; value: unknown }
  | { type: 'binary'; base64: string; mediaType?: string };

const SERIALIZE_EVAL_VALUE_BODY = (maxResultLength: number, acceptBinary: boolean) => `
        if (value === undefined) return { type: 'undefined' };
        ${
          acceptBinary
            ? `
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
  },
): Promise<EvaluatePacketResult> {
  const maxResultLength = options.maxResultLength ?? MAX_RESULT_LENGTH;
  const acceptBinary = options.acceptBinary === true;
  const serializeTail = SERIALIZE_EVAL_VALUE_BODY(maxResultLength, acceptBinary);
  // Encode twice: a JS string containing JSON, not an object literal. This also
  // preserves own __proto__ keys and keeps argument text separate from code.
  const argument = JSON.stringify(JSON.stringify(arg));
  try {
    const step = budget(options, 'evaluation');
    const run = (binding?: string) => {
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
      return frame.evaluate<unknown>(expression, undefined, {
        world: options.world,
        ...wait,
        executionTimeout: wait.timeout,
      });
    };
    let packet: unknown;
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
      packet = await element.withObject(
        async (objectId, objectGroup) => {
          element.assertValid();
          const call = await element.session.sendWith('Runtime.callFunctionOn', step(), {
            objectId,
            objectGroup,
            functionDeclaration,
            arguments: [{ value: JSON.stringify(arg) }],
            returnByValue: true,
            awaitPromise: true,
          });
          checkException(call);
          element.assertValid();
          return call.result.value;
        },
        { world: 'main', ...step() },
      );
    } else if (element) {
      packet = await element.withObject(
        async (objectId, objectGroup) => {
          // Only Runtime.evaluate supports a renderer execution deadline. A non-enumerable,
          // self-deleting globalThis getter hands it the exact resolved node (including nodes
          // inside closed shadow roots) without firing DOM events or leaving branded strings.
          const contextId = await frame.context(options.world, step());
          element.assertValid();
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
      packet = await run();
    }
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
    if (error instanceof EvaluationError) throw new EvaluationError(error.message.slice(0, 4000));
    throw error;
  }
}
