import { StaleElementError } from '../errors.ts';
import { argument } from '../page/js-handle.ts';
import {
  decodeRemoteValue,
  releaseObjectGroup,
  resolveBackendNodes,
  throwEvaluationException,
  type ReleaseGroupRef,
  type ResolveNodeSend,
} from '../page/runtime.ts';
import { budget, type WaitOptions } from '../utils.ts';
import { isElementEnabled, isElementVisible } from './browser-runtime.ts';
import type { Element } from './element.ts';

let batchGroupId = 0;

/** @internal Per-element outcome from `batchEvaluateIsolated()`. */
export type BatchProbeResult<T> = { ok: true; value: T } | { ok: false; stale: true };

/** @internal Filter-probe fields returned per element by `batchProbeFilterChunks()`. */
export interface ElementFilterProbe {
  text?: string;
  visible?: boolean;
  enabled?: boolean;
}

const PROBE_FILTER_DECLARATION = `function(spec,...els){const isVisible=(${isElementVisible.toString()});const isEnabled=(${isElementEnabled.toString()});return els.map(el=>{if(!el||!el.isConnected)return{ok:false,stale:true};const value={};if(spec.text)value.text=el.textContent??'';if(spec.visible)value.visible=isVisible(el);if(spec.enabled)value.enabled=isEnabled(el);return{ok:true,value}})}`;

async function* batchEvaluateDeclarationChunks<T, A>(
  elements: readonly Element[],
  functionDeclaration: string,
  arg: A,
  options: WaitOptions = {},
  chunkSize = 256,
): AsyncGenerator<{ offset: number; results: Array<BatchProbeResult<T>> }, void, void> {
  if (!elements.length) return;
  const first = elements[0]!;
  const { frame, session, generation } = first;
  for (const el of elements) {
    el.assertValid();
    if (el.frame !== frame || el.session !== session || el.generation !== generation)
      throw new StaleElementError('Element belongs to an expired document/session', {
        reason: 'context-gone',
      });
  }
  const step = budget(options, 'batch element probe');
  const context = await frame.context('isolated', step());
  const resolveSend: ResolveNodeSend = (params, opts) =>
    session.sendWith('DOM.resolveNode', opts, params);
  for (let offset = 0; offset < elements.length; offset += chunkSize) {
    const chunk = elements.slice(offset, offset + chunkSize);
    const group: ReleaseGroupRef & { released: boolean } = {
      name: `scdp-batch-${++batchGroupId}`,
      released: false,
    };
    let chunkResults: Array<BatchProbeResult<T>>;
    try {
      const resolved = await resolveBackendNodes(
        resolveSend,
        chunk.map((el) => el.backendNodeId),
        { session, wait: step(), group, objectGroup: group.name, executionContextId: context },
      );
      const validIndices: number[] = [];
      const objectIds: string[] = [];
      for (let i = 0; i < resolved.length; i++) {
        const objectId = resolved[i];
        if (objectId) {
          validIndices.push(i);
          objectIds.push(objectId);
        }
      }
      chunkResults = Array.from({ length: chunk.length }, () => ({
        ok: false,
        stale: true,
      }));
      if (objectIds.length) {
        first.assertValid();
        const call = await session.sendWith('Runtime.callFunctionOn', step(), {
          executionContextId: context,
          objectGroup: group.name,
          functionDeclaration,
          arguments: [argument(arg), ...objectIds.map((objectId) => ({ objectId }))],
          returnByValue: true,
        });
        throwEvaluationException(call);
        first.assertValid();
        const values = decodeRemoteValue(call.result) as Array<BatchProbeResult<T>>;
        for (let j = 0; j < validIndices.length; j++)
          chunkResults[validIndices[j]!] = values[j] ?? { ok: false, stale: true };
      }
    } finally {
      group.released = true;
      void releaseObjectGroup(session, group.name);
    }
    yield { offset, results: chunkResults };
  }
}

/**
 * @internal Streams per-chunk isolated-world filter probes (`text`, `visible`, `enabled`) using
 * the single-source-of-truth predicates in `browser-runtime.ts`.
 */
export function batchProbeFilterChunks(
  elements: readonly Element[],
  spec: { text: boolean; visible: boolean; enabled: boolean },
  options: WaitOptions = {},
  chunkSize = 256,
): AsyncGenerator<
  { offset: number; results: Array<BatchProbeResult<ElementFilterProbe>> },
  void,
  void
> {
  return batchEvaluateDeclarationChunks<ElementFilterProbe, typeof spec>(
    elements,
    PROBE_FILTER_DECLARATION,
    spec,
    options,
    chunkSize,
  );
}

/**
 * @internal Streams per-chunk isolated-world evaluations across `elements` of the same frame so
 * callers that already satisfied their target index (`first()` / `nth()`) or found a visible item
 * stop before resolving later chunks.
 */
export function batchEvaluateIsolatedChunks<T, A = undefined>(
  elements: readonly Element[],
  fn: (element: HTMLElement, arg: A) => T,
  arg: A,
  options: WaitOptions = {},
  chunkSize = 256,
): AsyncGenerator<{ offset: number; results: Array<BatchProbeResult<T>> }, void, void> {
  return batchEvaluateDeclarationChunks<T, A>(
    elements,
    `function(arg, ...els){const fn=(${fn.toString()});return els.map(el=>!el||!el.isConnected?{ok:false,stale:true}:{ok:true,value:fn(el,arg)})}`,
    arg,
    options,
    chunkSize,
  );
}

/**
 * @internal Evaluates `fn(element, arg)` across elements of the same frame in one isolated-world
 * call per chunk, sharing one objectGroup and one parallel `DOM.resolveNode` wave. Detached or
 * vanished nodes are reported per index rather than discarding valid results in the same batch.
 */
export async function batchEvaluateIsolated<T, A = undefined>(
  elements: readonly Element[],
  fn: (element: HTMLElement, arg: A) => T,
  arg: A,
  options: WaitOptions = {},
): Promise<Array<BatchProbeResult<T>>> {
  const results: Array<BatchProbeResult<T>> = [];
  for await (const chunk of batchEvaluateIsolatedChunks(elements, fn, arg, options))
    results.push(...chunk.results);
  return results;
}
