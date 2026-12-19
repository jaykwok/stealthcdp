import type { Protocol } from 'devtools-protocol';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { access } from 'node:fs/promises';
import {
  ON_LATE_REPLY,
  withSentHook,
  type Session,
  type Command,
  type Params,
  type Result,
  type LedgerOptions,
} from '../protocol/connection.ts';
import { argument, checkException, valueOf, type Frame, type World } from '../page/frames.ts';
import {
  formatExceptionDetails,
  releaseObjectGroup,
  releaseRemoteObjects,
  resolveBackendNode,
  resolveBackendNodes,
  type ReleaseGroupRef,
  type ResolveNodeSend,
} from '../page/runtime.ts';
import { isContextGone, isNodeGone, isNoLayoutObject, isObjectGone } from '../protocol/errors.ts';
import { ActionabilityError, ProtocolError, StaleElementError } from '../errors.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  discoverFrameClosedShadowRoots,
  type ClosedShadowRootEntry,
} from './closed-shadow.ts';
import {
  decodeAttributes,
  isOpaqueFrameHostTag,
  isWheelMutableTag,
  SCROLL_GEOMETRY_HELPERS_BODY,
  viewportPointToPage,
} from './hit-test.ts';
import {
  abortReason,
  bounded,
  budget,
  delay,
  GRAPHEME_SEGMENTER,
  narrower,
  poll,
  scaleForMaxWidth,
  validateMaxWidth,
  type WaitOptions,
} from '../utils.ts';
import {
  checkComposedHit,
  checkElementValueInPage,
  inspectCheckableElement,
  isEditableTargetFocusedInPage,
  isElementEnabled,
  isElementVisible,
  isInComposedTree,
  prepareEditableElement,
  readElementControlValue,
  readPostEditControlInPage,
  resolveEditableChildInPage,
  type CheckableInspection,
  type EditableChildTarget,
  type ElementValueCheck,
  type PostEditControlState,
} from './browser-runtime.ts';
import { query, type QueryOptions, type Selector } from './query.ts';
import {
  resolveEffectiveFillCadence,
  validateFillCadence,
  type FillCadence,
  type InputCheckpoint,
  type InputOptions,
  type InputReport,
} from '../input/behavior.ts';
export type { FillCadence, FillPolicyCadence } from '../input/behavior.ts';
import type { KeyboardTypeOptions } from '../input/input.ts';
import { targetCoordinate } from '../input/human.ts';
type Point = { x: number; y: number };
export interface ElementEvaluateOptions extends WaitOptions {
  /** Isolated by default; main exposes page-owned properties on the DOM wrapper. */
  world?: World;
}
/**
 * How `fill()` and `type({ replace: true })` clear existing content before writing:
 * - `'auto'` (default): uses DOM selection for standard visible `<input>`/`<textarea>` controls and
 *   platform Select-All (`Meta+a` on macOS, `Control+a` elsewhere) + `Backspace` for visually hidden
 *   or ARIA proxy `<textarea>` editors and `contenteditable` editing hosts.
 * - `'dom'`: always uses `el.select()` / Range selection.
 * - `'shortcut'`: always clears via platform Select-All (`Meta+a` on macOS, `Control+a` elsewhere)
 *   followed by `Backspace`.
 */
export type ClearStrategy = 'auto' | 'dom' | 'shortcut';
export interface FillOptions extends InputOptions {
  /** How existing content is cleared before inserting text. Defaults to `'auto'`. */
  clearStrategy?: ClearStrategy;
  /**
   * Text insertion cadence override (defaults to `tab.inputBehavior.policy.fillCadence`, which
   * defaults to `'instant'`). `'instant'` issues one `Input.insertText`; `'chunked'` streams
   * indent-safe word chunks via `Input.insertText` with light seeded jitter (configured via
   * `InputPolicy.fillDelay`, default `[12, 36]` ms) and mid-insertion focus checks.
   */
  cadence?: FillCadence;
  /** @internal Fail before mutating when wrapper redirection cannot resolve the inner editable node ID. */
  requireResolvedChildIdentity?: boolean;
}
export interface TypeOptions extends KeyboardTypeOptions {
  /** Select the whole value first, so the typed text replaces it. */
  replace?: boolean;
  /** Clearing strategy used when `replace: true`. Defaults to `'auto'`. */
  clearStrategy?: ClearStrategy;
  /** @internal Fail before mutating when wrapper redirection cannot resolve the inner editable node ID. */
  requireResolvedChildIdentity?: boolean;
}
export interface SetCheckedResult {
  changed: boolean;
  /** What was clicked; absent when the input already had the requested state. */
  clicked?: 'control' | 'label';
}
export type DragMode = 'auto' | 'pointer' | 'html5';
export interface DragOptions extends InputOptions {
  /**
   * Drag dispatch mode:
   * - `'auto'` (default): intercepts HTML5 `dragstart` via `Input.setInterceptDrags` when the
   *   source element starts a native drag, otherwise completes a pointer drag.
   * - `'pointer'`: dispatches pointer `mousePressed` -> `mouseMoved` -> `mouseReleased` only.
   * - `'html5'`: dispatches native HTML5 `dragEnter` -> `dragOver` -> `drop` events via CDP
   *   `Input.dispatchDragEvent`.
   */
  mode?: 'auto' | 'pointer' | 'html5';
  steps?: number;
}
let objectGroupId = 0;
/** The budget of an element operation outside an input action, shared by its CDP steps. */
const operation = new AsyncLocalStorage<() => WaitOptions>();
/** How long human-mode scrolling wheels toward an element before Chrome finishes. */
const WHEEL_INTO_VIEW = 3000;
const DEFAULT_FILL_CHUNK_SIZE: [number, number] = [12, 28];
const INTRA_LINE_BREAK_RE = /^[ \t,;)}\].]$/;
const OPEN_DELIMITER_RE = /^[({["'`]$/;
const isLineBreakCluster = (cluster: string): boolean =>
  cluster === '\n' || cluster === '\r' || cluster === '\r\n';
const DEFAULT_MAX_AUTO_CHUNKS = 45;
/** @internal */
export function splitFillChunks(
  text: string,
  chunkSize: [number, number] = DEFAULT_FILL_CHUNK_SIZE,
  rand: () => number = Math.random,
  autoChunkSize = false,
  maxAutoChunks = DEFAULT_MAX_AUTO_CHUNKS,
): string[] {
  const cps = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  const n = cps.length;
  if (n === 0) return [];
  let [minSize, maxSize] = chunkSize;
  if (autoChunkSize && n > 700) {
    const target = Math.ceil(n / Math.max(1, maxAutoChunks - 5));
    minSize = Math.max(minSize, Math.round(target * 0.7));
    maxSize = Math.max(maxSize, Math.round(target * 1.3));
  }
  // Precompute leading-indentation positions and last non-whitespace index in O(N) so we never cut
  // adjacent to a newline, inside leading line indentation (auto-indent stacking), immediately
  // after an opening bracket/quote (auto-close pairing), or leaving a 1-grapheme tail chunk.
  const inLeadingIndent = new Uint8Array(n);
  let leading = true;
  let lastNonWs = -1;
  for (let i = 0; i < n; i++) {
    const ch = cps[i]!;
    inLeadingIndent[i] = leading ? 1 : 0;
    if (isLineBreakCluster(ch)) {
      leading = true;
    } else if (ch !== ' ' && ch !== '\t') {
      leading = false;
      lastNonWs = i;
    }
  }
  const avoidSingleCharChunk = minSize >= 2;
  const isForbiddenCut = (cut: number): boolean => {
    if (cut <= 0 || cut >= n || cut > lastNonWs) return true;
    if (avoidSingleCharChunk && cut >= n - 1) return true;
    const prev = cps[cut - 1]!;
    const next = cps[cut]!;
    if (isLineBreakCluster(prev) || isLineBreakCluster(next)) return true;
    if (inLeadingIndent[cut]) return true;
    if (OPEN_DELIMITER_RE.test(prev)) return true;
    return false;
  };
  const chunks: string[] = [];
  let offset = 0;
  while (offset < n) {
    const span = minSize + Math.floor(rand() * (maxSize - minSize + 1));
    if (offset + span >= n) {
      chunks.push(cps.slice(offset).join(''));
      break;
    }
    const target = offset + span;
    const minBreak = offset + Math.max(avoidSingleCharChunk ? 2 : 1, Math.floor(span * 0.6));
    const maxBreak = Math.min(n - 1, offset + Math.ceil(span * 1.25));
    let cut = -1;
    // 1. Prefer an intra-line word/punctuation boundary near target.
    for (let idx = target; idx <= maxBreak; idx++) {
      if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!) && !isForbiddenCut(idx)) {
        cut = idx;
        break;
      }
    }
    if (cut === -1) {
      for (let idx = target - 1; idx >= minBreak; idx--) {
        if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!) && !isForbiddenCut(idx)) {
          cut = idx;
          break;
        }
      }
    }
    // 2. Otherwise take target if safe, or advance forward past any newline + leading indent + first token.
    if (cut === -1) {
      if (!isForbiddenCut(target)) {
        cut = target;
      } else {
        for (let idx = target + 1; idx < n; idx++) {
          if (!isForbiddenCut(idx)) {
            if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!)) {
              cut = idx;
              break;
            }
            if (cut === -1) cut = idx;
            // Keep extending a short distance to finish the current identifier/token if possible.
            if (idx - cut >= 12) break;
          }
        }
      }
    }
    if (cut === -1 || cut <= offset) {
      chunks.push(cps.slice(offset).join(''));
      break;
    }
    chunks.push(cps.slice(offset, cut).join(''));
    offset = cut;
  }
  if (!autoChunkSize || chunks.length <= maxAutoChunks) return chunks;
  // Coalesce adjacent chunks (removing boundaries never introduces forbidden cuts).
  const merged: string[] = [];
  const targetMerged = Math.max(maxSize, Math.ceil(n / maxAutoChunks));
  for (const piece of chunks) {
    const prev = merged.at(-1);
    if (prev !== undefined && prev.length + piece.length <= targetMerged) {
      merged[merged.length - 1] = prev + piece;
    } else {
      merged.push(piece);
    }
  }
  return merged;
}
function isNoLayoutActionability(error: unknown): boolean {
  return error instanceof ActionabilityError && isNoLayoutObject(error.cause);
}
/** @internal Per-element outcome from `batchEvaluateIsolated()`. */
type BatchProbeResult<T> = { ok: true; value: T } | { ok: false; stale: true };
/** @internal Filter-probe fields returned per element by `batchProbeFilterChunks()`. */
interface ElementFilterProbe {
  text?: string;
  visible?: boolean;
  enabled?: boolean;
}
const PROBE_FILTER_DECLARATION = `function(spec,...els){const isVisible=(${isElementVisible.toString()});const isEnabled=(${isElementEnabled.toString()});return els.map(el=>{if(!el||!el.isConnected)return{ok:false,stale:true};const value={};if(spec.text)value.text=el.textContent??'';if(spec.visible)value.visible=isVisible(el);if(spec.enabled)value.enabled=isEnabled(el);return{ok:true,value}})}`;
const HIT_POINT_FAST_DECLARATION = `function(el, { x, y }) { const target = el.nodeType === 3 ? (el.parentElement ?? (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null)) : el; if (!target) return false; const hit = target.getRootNode().elementFromPoint(x, y); return (${checkComposedHit.toString()})(hit, el); }`;
const HIT_OBJECT_FAST_DECLARATION = `function(hit){const check=(${checkComposedHit.toString()});const res=check(hit,this);if(res==="closed-shadow")return "closed-shadow";return res===true}`;
const LOCAL_POINT_DECLARATION = `function(el, { u, v, requireEnabled, requireHit }) {
  const isText = el.nodeType === 3;
  const target = isText
    ? (el.parentElement ?? (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null))
    : el;
  if (!target || (target.nodeType !== undefined && target.nodeType !== 1)) {
    return { valid: false, closedShadowHitCheck: false, fragmentIndex: 0, hitX: 0, hitY: 0, u: 0.5, v: 0.5 };
  }
  const style = getComputedStyle(target);
  const visible =
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    (typeof target.checkVisibility !== 'function' || target.checkVisibility({ visibilityProperty: true }));
  let rect = target.getBoundingClientRect();
  let fragmentIndex = 0;
  if (isText && typeof document !== 'undefined' && typeof document.createRange === 'function') {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const candidate = rects[i];
      if (candidate.width > 0 && candidate.height > 0) {
        rect = candidate;
        fragmentIndex = i;
        break;
      }
    }
  } else if (typeof target.getClientRects === 'function') {
    const rects = target.getClientRects();
    if (rects.length > 1) {
      for (let i = 0; i < rects.length; i++) {
        const candidate = rects[i];
        if (
          candidate.width > 0 &&
          candidate.height > 0 &&
          candidate.right > 0 &&
          candidate.bottom > 0 &&
          candidate.left < innerWidth &&
          candidate.top < innerHeight
        ) {
          rect = candidate;
          fragmentIndex = i;
          break;
        }
      }
    }
  }
  const x = Math.max(0, rect.left) + (Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) * u;
  const y = Math.max(0, rect.top) + (Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top)) * v;
  let reaches = !requireHit;
  let closedShadowHitCheck = false;
  if (requireHit) {
    const checkHit = (${checkComposedHit.toString()});
    const hit = target.getRootNode().elementFromPoint(x, y);
    const verdict = checkHit(hit, el);
    reaches = verdict === true;
    closedShadowHitCheck = verdict === 'closed-shadow';
  }
  const enabled = !requireEnabled || (!target.matches(':disabled') && target.getAttribute('aria-disabled') !== 'true');
  return {
    valid:
      rect.width > 0 &&
      rect.height > 0 &&
      x >= rect.left &&
      y >= rect.top &&
      x < rect.right &&
      y < rect.bottom &&
      x >= 0 &&
      y >= 0 &&
      x < innerWidth &&
      y < innerHeight &&
      visible &&
      enabled &&
      (reaches || closedShadowHitCheck),
    closedShadowHitCheck,
    fragmentIndex,
    hitX: x,
    hitY: y,
    u: (x - rect.left) / rect.width,
    v: (y - rect.top) / rect.height,
  };
}`;
const READ_WHEEL_BOX_DECLARATION = `function(...__scdp_a){if(!this.isConnected)return null;const __scdp_start=0;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}${SCROLL_GEOMETRY_HELPERS_BODY}const el=this;const r=el.getBoundingClientRect();const doc=el.ownerDocument||document;const scrollingEl=doc.scrollingElement||doc.documentElement||doc.body;const isViewportProp=n=>n===scrollingEl||__scdp_isViewportPropagated(n,doc);let scrollEl=null;let canScrollX=false,canScrollY=false;let escapingFixed=getComputedStyle(el).position==='fixed';for(let n=__scdp_composedParent(el);n;n=__scdp_composedParent(n)){if(n.nodeType!==1)continue;const s=getComputedStyle(n);if(escapingFixed){if(!__scdp_isFixedContainingBlock(s))continue;escapingFixed=false;}if(!isViewportProp(n)){const ox=s.overflowX||s.overflow||'visible';const oy=s.overflowY||s.overflow||'visible';const sx=__scdp_scrollOverflow(ox)&&n.scrollWidth>n.clientWidth+1;const sy=__scdp_scrollOverflow(oy)&&n.scrollHeight>n.clientHeight+1;if(sx||sy){scrollEl=n;canScrollX=sx;canScrollY=sy;break;}}if(s.position==='fixed')escapingFixed=true;}if(!scrollEl){canScrollX=Boolean(scrollingEl&&scrollingEl.scrollWidth>innerWidth+1);canScrollY=Boolean(scrollingEl&&scrollingEl.scrollHeight>innerHeight+1);}let left=0,top=0,right=innerWidth,bottom=innerHeight;if(scrollEl){const cr=scrollEl.getBoundingClientRect();left=Math.max(0,cr.left+(scrollEl.clientLeft||0));top=Math.max(0,cr.top+(scrollEl.clientTop||0));right=Math.min(innerWidth,cr.left+(scrollEl.clientLeft||0)+(scrollEl.clientWidth>0?scrollEl.clientWidth:cr.width));bottom=Math.min(innerHeight,cr.top+(scrollEl.clientTop||0)+(scrollEl.clientHeight>0?scrollEl.clientHeight:cr.height));let clipEscaping=getComputedStyle(scrollEl).position==='fixed';for(let n=__scdp_composedParent(scrollEl);n;n=__scdp_composedParent(n)){if(n.nodeType!==1||isViewportProp(n))continue;const s=getComputedStyle(n);if(clipEscaping){if(!__scdp_isFixedContainingBlock(s))continue;clipEscaping=false;}const ox=s.overflowX||s.overflow||'visible';const oy=s.overflowY||s.overflow||'visible';if(__scdp_clipOverflow(ox)||__scdp_clipOverflow(oy)){const nr=n.getBoundingClientRect();if(__scdp_clipOverflow(ox)){left=Math.max(left,nr.left+(n.clientLeft||0));right=Math.min(right,nr.left+(n.clientLeft||0)+(n.clientWidth>0?n.clientWidth:nr.width));}if(__scdp_clipOverflow(oy)){top=Math.max(top,nr.top+(n.clientTop||0));bottom=Math.min(bottom,nr.top+(n.clientTop||0)+(n.clientHeight>0?n.clientHeight:nr.height));}}if(s.position==='fixed')clipEscaping=true;}}const scrollerClippedOut=Boolean(scrollEl&&(right<=left||bottom<=top));return {x:r.left+r.width/2,y:r.top+r.height/2,w: innerWidth,h: innerHeight,hasBox:r.width>0||r.height>0||el.getClientRects().length>0,canScrollX,canScrollY,scrollerClippedOut,scrollArea:right>left&&bottom>top?{x:left,y:top,w:right-left,h:bottom-top}:{x:0,y:0,w:innerWidth,h:innerHeight}};}`;
const CHECK_WHEEL_TARGET_SAFE_DECLARATION = `function(...__scdp_a){const hit=__scdp_a[0],dx=__scdp_a[1],dy=__scdp_a[2];const __scdp_start=3;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}${SCROLL_GEOMETRY_HELPERS_BODY}if(!this.isConnected||!hit||!hit.isConnected)return false;const doc=this.ownerDocument||document;const root=doc.scrollingElement||doc.documentElement||doc.body;const canScrollAxis=(el,delta,horizontal)=>{if(!delta)return false;if(el===root){return horizontal?(el.scrollWidth>innerWidth+1):(el.scrollHeight>innerHeight+1);}const s=getComputedStyle(el);const o=horizontal?(s.overflowX||s.overflow||"visible"):(s.overflowY||s.overflow||"visible");if(!__scdp_scrollOverflow(o))return false;const max=horizontal?(el.scrollWidth-el.clientWidth):(el.scrollHeight-el.clientHeight);if(max<=1)return false;const pos=horizontal?el.scrollLeft:el.scrollTop;return delta>0?(pos<max-1):(pos>1);};const scrollerFor=(start,initialEscaping)=>{let escaping=initialEscaping;for(let n=start;n;n=__scdp_composedParent(n)){if(n.nodeType!==1)continue;const s=getComputedStyle(n);if(escaping){if(!__scdp_isFixedContainingBlock(s))continue;escaping=false;}if(n===root)return root;if(canScrollAxis(n,dx,true)||canScrollAxis(n,dy,false))return n;if(s.position==="fixed")escaping=true;}return root;};const targetScroller=scrollerFor(__scdp_composedParent(this),getComputedStyle(this).position==="fixed");const hitStart=hit.nodeType===1?hit:__scdp_composedParent(hit);const hitScroller=scrollerFor(hitStart,false);return hitScroller===targetScroller;}`;
interface WheelBox {
  x: number;
  y: number;
  w: number;
  h: number;
  hasBox?: boolean;
  canScrollX?: boolean;
  canScrollY?: boolean;
  scrollerClippedOut?: boolean;
  scrollArea?: { x: number; y: number; w: number; h: number };
}
interface LocalPointState {
  valid: boolean;
  closedShadowHitCheck: boolean;
  fragmentIndex?: number;
  hitX: number;
  hitY: number;
  u: number;
  v: number;
}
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
      name: `scdp-batch-${++objectGroupId}`,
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
        checkException(call);
        first.assertValid();
        const values = valueOf(call.result) as Array<BatchProbeResult<T>>;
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
interface QuadHomography {
  x0: number;
  y0: number;
  a: number;
  b: number;
  d: number;
  e: number;
  g: number;
  h: number;
}
function quadHomography(
  q: number[],
  width: number,
  height: number,
): QuadHomography | 'invalid' | 'degenerate' {
  if (q.length !== 8 || width <= 0 || height <= 0) return 'invalid';
  const [x0, y0, x1, y1, x2, y2, x3, y3] = q as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dx3 = x0 - x1 + x2 - x3,
    dy1 = y1 - y2,
    dy2 = y3 - y2,
    dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return 'degenerate';
  const affine = Math.abs(dx3) + Math.abs(dy3) < 1e-8;
  const g = affine ? 0 : (dx3 * dy2 - dx2 * dy3) / det;
  const h = affine ? 0 : (dx1 * dy3 - dx3 * dy1) / det;
  return {
    x0,
    y0,
    a: x1 - x0 + g * x1,
    b: x3 - x0 + h * x3,
    d: y1 - y0 + g * y1,
    e: y3 - y0 + h * y3,
    g,
    h,
  };
}
/** @internal Walks up in-process ancestors to the root frame sharing `frame.session`. */
export function sessionRoot(frame: Frame): Frame {
  let current = frame;
  while (current.parent?.session === current.session) current = current.parent;
  return current;
}
/** Maps viewport coordinates through a perspective transformed iframe content quad. */
export function project(point: Point, width: number, height: number, q: number[]): Point {
  const m = quadHomography(q, width, height);
  if (m === 'invalid') throw new ActionabilityError('Invalid frame geometry');
  if (m === 'degenerate') throw new ActionabilityError('Degenerate frame transform');
  const u = point.x / width,
    v = point.y / height,
    z = m.g * u + m.h * v + 1;
  const result = {
    x: (m.a * u + m.b * v + m.x0) / z,
    y: (m.d * u + m.e * v + m.y0) / z,
  };
  if (!Number.isFinite(result.x) || !Number.isFinite(result.y))
    throw new ActionabilityError('Degenerate frame transform');
  return result;
}
/** Inverse of `project()`: maps parent viewport coordinates back into an iframe's viewport. */
function unproject(point: Point, width: number, height: number, q: number[]): Point | undefined {
  const m = quadHomography(q, width, height);
  if (typeof m === 'string') return undefined;
  const m00 = m.a - m.g * point.x,
    m01 = m.b - m.h * point.x,
    m10 = m.d - m.g * point.y,
    m11 = m.e - m.h * point.y;
  const invDet = m00 * m11 - m01 * m10;
  if (!Number.isFinite(invDet) || Math.abs(invDet) < 1e-12) return undefined;
  const rx = point.x - m.x0,
    ry = point.y - m.y0;
  const u = (rx * m11 - m01 * ry) / invDet,
    v = (m00 * ry - rx * m10) / invDet;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return undefined;
  return { x: u * width, y: v * height };
}
interface AncestorLayer {
  root: Frame;
  parent: Frame;
  backendNodeId: Protocol.DOM.BackendNodeId;
  ownerQuad: number[];
  size: { width: number; height: number };
}
export class Element {
  readonly frame: Frame;
  readonly backendNodeId: Protocol.DOM.BackendNodeId;
  readonly generation: number;
  readonly session: Session;
  /** @internal Committed document counter at element creation (survives same-doc context loss). */
  readonly documentCommit: number;
  /** @internal Document loader ID at element creation (preserved across BFCache restores). */
  readonly loaderId: string;
  private readonly activeGroups = new Map<string, ReleaseGroupRef>();
  /** @internal True when the most recent `fill()` / `type()` targeted a virtualized proxy `<textarea>`. */
  lastEditableWasProxy = false;
  /** @internal Exact DOM path to the child control when the most recent `fill()` / `type()` resolved a wrapper. */
  lastEditableChildTarget?: EditableChildTarget;
  /** @internal Exact child `Element` (`backendNodeId`) when the most recent `fill()` / `type()` resolved a wrapper. */
  lastEditedElement?: Element;
  /** @internal True when wrapper editing resolved to an inner child whose `backendNodeId` could not be pinned. */
  lastEditedChildIdentityLost = false;
  /** @internal True when the most recent `select()` completed without mutating selection or dispatching events. */
  lastSelectNoOp = false;
  constructor(
    frame: Frame,
    backendNodeId: Protocol.DOM.BackendNodeId,
    generation: number,
    session: Session,
  ) {
    this.frame = frame;
    this.backendNodeId = backendNodeId;
    this.generation = generation;
    this.session = session;
    this.documentCommit = frame.documentCommit;
    this.loaderId = frame.loaderId;
  }
  /** @internal */
  assertValid(): void {
    if (this.frame.detached)
      throw new StaleElementError('Element belongs to a detached frame', {
        reason: 'frame-detached',
      });
    if (
      this.session.closed ||
      this.frame.generation !== this.generation ||
      this.frame.session !== this.session
    )
      throw new StaleElementError('Element belongs to an expired document/session', {
        reason: 'context-gone',
      });
  }
  private send<M extends Command>(
    session: Session,
    method: M,
    ...params: Params<M>
  ): Promise<Result<M>> {
    const action = this.frame.tab.inputBehavior.current;
    const own = operation.getStore()?.();
    if (!action) return session.sendWith(method, own ?? {}, ...params);
    // Inside an input action, a read's own budget still applies, on top of the action's.
    const sending = action.send(session, method, ...params);
    return own ? bounded(sending, own, 'Element read') : sending;
  }
  private sendObserved<M extends Command>(
    session: Session,
    method: M,
    onSent: (() => void) | undefined,
    ...params: Params<M>
  ): Promise<Result<M>> {
    if (!onSent) return this.send(session, method, ...params);
    const action = this.frame.tab.inputBehavior.current;
    const own = operation.getStore()?.();
    if (!action) return session.sendWith(method, withSentHook(own ?? {}, onSent), ...params);
    const sending = action.sendObserved(session, method, { onSent }, ...params);
    return own ? bounded(sending, own, 'Element read') : sending;
  }
  private async sendNode<M extends Command>(
    method: M,
    params: Params<M>[0],
    opts: {
      session?: Session;
      noLayoutMessage?: string;
      staleMessage?: string;
      staleReason?: 'node-detached' | 'frame-detached';
      onSent?: () => void;
    } = {},
  ): Promise<Result<M>> {
    try {
      return await this.sendObserved(
        opts.session ?? this.session,
        method,
        opts.onSent,
        ...([params] as unknown as Params<M>),
      );
    } catch (error) {
      if (opts.noLayoutMessage && isNoLayoutObject(error))
        throw new ActionabilityError(opts.noLayoutMessage, { cause: error });
      if (isNodeGone(error))
        throw new StaleElementError(opts.staleMessage ?? 'Node no longer exists', {
          cause: error,
          reason: opts.staleReason ?? 'node-detached',
        });
      throw error;
    }
  }
  private sendResolve(session: Session): ResolveNodeSend {
    return (params, opts) => {
      const action = this.frame.tab.inputBehavior.current;
      if (!action) return session.sendWith('DOM.resolveNode', opts, params);
      const onLateReply = opts[ON_LATE_REPLY];
      const own = operation.getStore()?.();
      const sending = onLateReply
        ? action.sendObserved(session, 'DOM.resolveNode', { onLateReply }, params)
        : action.send(session, 'DOM.resolveNode', params);
      return own ? bounded(sending, own, 'Element read') : sending;
    };
  }
  private async releaseGroup(objectGroup: string): Promise<void> {
    const action = this.frame.tab.inputBehavior.current;
    if (action) await action.releaseReadObjects(this.session, { objectGroup });
    else await releaseObjectGroup(this.session, objectGroup);
  }
  /**
   * The remaining budget of the current input action and operation. Nested input calls take this,
   * not the caller's options: the action already calls the caller's guard at each checkpoint.
   */
  private step(): WaitOptions {
    const action = this.frame.tab.inputBehavior.current;
    action?.observe(this.session);
    const own = operation.getStore()?.();
    const outer = action?.step();
    return outer && own ? narrower(outer, own) : (outer ?? own ?? {});
  }
  private async input<T>(name: string, options: InputOptions, task: () => Promise<T>): Promise<T> {
    let result!: T;
    await this.frame.tab.inputBehavior.action(name, options, async (action) => {
      this.assertValid();
      for (let frame: Frame | undefined = this.frame; frame; frame = frame.parent)
        action.watch(frame.session, frame.id);
      result = await task();
    });
    return result;
  }
  /**
   * Runs `fn` with a handle to the element in the selected world (isolated by default). Objects
   * that `fn` creates in `group` are released together with the handle.
   */
  async withObject<T>(
    fn: (objectId: string, group: string) => Promise<T>,
    options: ElementEvaluateOptions = {},
  ): Promise<T> {
    if (options.world !== undefined && !['main', 'isolated'].includes(options.world))
      throw new TypeError('Invalid execution world');
    return this.read('element handle', options, () =>
      this.withWorldObject(options.world ?? 'isolated', (objectId, group) => fn(objectId, group)),
    );
  }
  /** Internal probes never inherit the world selected by a public evaluation. */
  private withIsolatedObject<T>(
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected = true,
  ): Promise<T> {
    return this.withWorldObject('isolated', fn, checkConnected);
  }
  private async withWorldObject<T>(
    world: World,
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected = true,
  ): Promise<T> {
    this.assertValid();
    const context = await this.frame.context(world, this.step());
    const group: ReleaseGroupRef & { released: boolean } = {
      name: `scdp-element-${++objectGroupId}`,
      released: false,
    };
    this.activeGroups.set(group.name, group);
    try {
      const objectId = (await resolveBackendNode(
        this.sendResolve(this.session),
        this.backendNodeId,
        {
          session: this.session,
          wait: operation.getStore()?.() ?? {},
          group,
          objectGroup: group.name,
          executionContextId: context,
          required: true,
          missingMessage: 'Node no longer exists',
        },
      ))!;
      this.assertValid();
      if (checkConnected) {
        const connected = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function(){return this.isConnected}',
          returnByValue: true,
        });
        if (connected.result.value !== true)
          throw new StaleElementError('Element was removed from its document', {
            reason: 'node-detached',
          });
      }
      const wait = this.step();
      return await bounded(fn(objectId, group.name, context), wait, 'Element callback');
    } finally {
      group.released = true;
      this.activeGroups.delete(group.name);
      await this.releaseGroup(group.name);
    }
  }
  private evaluateDeclaration<T = unknown, A = unknown>(
    declaration: string,
    arg?: A,
    options: ElementEvaluateOptions = {},
    onBeforeCall?: () => void | Promise<void>,
    onSent?: () => void,
  ): Promise<T> {
    if (options.world !== undefined && !['main', 'isolated'].includes(options.world))
      throw new TypeError('Invalid execution world');
    return this.read('element handle', options, () =>
      this.withWorldObject(
        options.world ?? 'isolated',
        async (objectId, objectGroup) => {
          const detachedSentinel = `__scdp_detached_${randomUUID()}__`;
          await onBeforeCall?.();
          const result = await this.sendObserved(this.session, 'Runtime.callFunctionOn', onSent, {
            objectId,
            objectGroup,
            functionDeclaration: `function(arg){if(!this.isConnected)throw ${JSON.stringify(detachedSentinel)};return (${declaration})(this,arg)}`,
            arguments: [argument(arg)],
            returnByValue: true,
            awaitPromise: true,
          });
          if (result.exceptionDetails) {
            const desc = formatExceptionDetails(result.exceptionDetails);
            if (desc.includes(detachedSentinel)) {
              releaseRemoteObjects(this.session, [result.exceptionDetails.exception?.objectId]);
              throw new StaleElementError('Element was removed from its document', {
                reason: 'node-detached',
              });
            }
          }
          checkException(result);
          this.assertValid();
          return valueOf(result.result) as T;
        },
        false,
      ),
    );
  }
  async evaluate<T = unknown, A = unknown>(
    fn: (element: HTMLElement, arg: A) => T | Promise<T>,
    arg?: A,
    options: ElementEvaluateOptions & {
      /** @internal Synchronous guard invoked right before dispatching the evaluation CDP command. */
      beforeDispatch?: () => void;
      /** @internal Invoked synchronously when the evaluation CDP command reaches the transport. */
      onSent?: () => void;
    } = {},
  ): Promise<T> {
    return this.evaluateDeclaration(
      fn.toString(),
      arg,
      options,
      options.beforeDispatch,
      options.onSent,
    );
  }
  private evaluateIsolated<T = unknown, A = unknown>(
    fn: (element: HTMLElement, arg: A) => T | Promise<T>,
    arg?: A,
  ): Promise<T> {
    return this.evaluate(fn, arg, { world: 'isolated' });
  }
  /** Runs a read under one timeout and signal shared by all of its CDP requests. */
  private read<T>(label: string, options: WaitOptions, fn: () => Promise<T>): Promise<T> {
    if (options.timeout === undefined && !options.signal) return fn();
    const own = budget(options, label),
      outer = operation.getStore();
    return operation.run(outer ? () => narrower(outer(), own()) : own, fn);
  }
  async text(options: WaitOptions = {}): Promise<string> {
    return this.read('text', options, () => this.evaluateIsolated((el) => el.textContent ?? ''));
  }
  async html(options: WaitOptions = {}): Promise<string> {
    return this.read('html', options, () => this.evaluateIsolated((el) => el.outerHTML));
  }
  async attribute(name: string, options: WaitOptions = {}): Promise<string | null> {
    return this.read('attribute', options, () =>
      this.evaluateIsolated((el, key) => el.getAttribute(key), name),
    );
  }
  /**
   * Read-only visibility probe aligned with actionability checks (computed `display`/`visibility`,
   * composed-tree `checkVisibility({ visibilityProperty: true })`, and non-empty bounding box).
   */
  async isVisible(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isVisible', options, () => this.evaluateIsolated(isElementVisible));
  }
  /**
   * Read-only enabled probe aligned with `click()` and `setChecked()` (`:disabled`, including
   * ancestor `<fieldset disabled>`, and `aria-disabled="true"`).
   */
  async isEnabled(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isEnabled', options, () => this.evaluateIsolated(isElementEnabled));
  }
  private async inspectCheckable(message: string): Promise<CheckableInspection> {
    const result = await this.evaluateIsolated(inspectCheckableElement);
    if (!result.ok) throw new ActionabilityError(message);
    return result;
  }
  /**
   * Read-only checked probe for native checkboxes/radios and ARIA checkable elements
   * (`role="checkbox"|"radio"|"switch"|"menuitemcheckbox"|"menuitemradio"` or explicit
   * `aria-checked`). Throws `ActionabilityError` for non-checkable elements.
   */
  async isChecked(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isChecked', options, async () =>
      Boolean(
        (
          await this.inspectCheckable(
            'isChecked() requires a checkbox, radio, or element with aria-checked',
          )
        ).checked,
      ),
    );
  }
  /** Reads the current masked/typed value of a form or editable element in one isolated-world call. */
  async readControlValue(options: WaitOptions = {}): Promise<string | boolean | string[] | null> {
    return this.read('readControlValue', options, () =>
      this.evaluateIsolated(readElementControlValue),
    );
  }
  /** @internal Reads the edited control's value and proxy-buffer state, following the exact edited child identity when fill/type resolved a wrapper. */
  async readPostEditControlState(options: WaitOptions = {}): Promise<PostEditControlState> {
    if (this.lastEditedElement) {
      return this.lastEditedElement.read('readControlValue', options, () =>
        this.lastEditedElement!.evaluateIsolated(readPostEditControlInPage),
      );
    }
    return this.read('readControlValue', options, () =>
      this.evaluateIsolated(readPostEditControlInPage, this.lastEditableChildTarget),
    );
  }
  async describe(options: WaitOptions = {}): Promise<Protocol.DOM.Node> {
    return this.read('describe', options, async () => {
      this.assertValid();
      return (
        await this.sendNode('DOM.describeNode', {
          backendNodeId: this.backendNodeId,
          depth: 1,
          pierce: true,
        })
      ).node;
    });
  }
  async queryAll(selector: Selector, options?: QueryOptions): Promise<Element[]> {
    this.assertValid();
    return query(this.frame, selector, options, this.backendNodeId);
  }
  async query(selector: Selector, options?: QueryOptions): Promise<Element | undefined> {
    return (await this.queryAll(selector, { ...options, limit: 1 }))[0];
  }
  /**
   * One input action: the timeout, signal and guard cover reading the state, waiting while the
   * control is disabled, the click and waiting up to 1 s for the requested state. Supports native
   * checkbox/radio inputs and ARIA checkable elements (`role="checkbox"|"radio"|"switch"|
   * "menuitemcheckbox"|"menuitemradio"` or explicit `aria-checked`). Clicks the control, or its
   * first rendered `<label>` when a native control cannot be hit directly. The click is never
   * repeated. A checked radio cannot be unchecked.
   */
  async setChecked(checked: boolean, options: InputOptions = {}): Promise<SetCheckedResult> {
    return this.input('setChecked', options, async () => {
      const read = () =>
        this.inspectCheckable('setChecked() requires a checkbox, radio, or ARIA checkable element');
      let state = await read();
      if (state.checked === checked) return { changed: false };
      if (state.radio && !checked)
        throw new ActionabilityError(
          'A radio cannot be unchecked by clicking it; check another radio of its group',
        );
      // A label would still run its own click handlers for a disabled control.
      if (state.disabled)
        state = await poll(
          async () => {
            const next = await read();
            return next.disabled && next.checked !== checked ? undefined : next;
          },
          this.step(),
          'enabled control',
        );
      if (state.checked === checked) return { changed: false };
      if (state.rendered) await this.scrollIntoView(this.step());
      const label = state.native === false ? undefined : await this.labelToClick();
      // Reuse the outer setChecked input action's guard and onFirstDispatch via this.step().
      const clickOpts: InputOptions = this.step();
      if (label)
        // The control can become disabled while the pointer moves; its label would still act.
        await label.clickElement(clickOpts, async () => {
          if ((await read()).disabled)
            throw new ActionabilityError(
              'Control became disabled during pointer movement; click not dispatched',
            );
        });
      else await this.click(clickOpts);
      try {
        await poll(
          async () => ((await read()).checked === checked ? true : undefined),
          narrower(this.step(), { timeout: 1000 }),
          'requested checked state',
        );
      } catch (error) {
        if (error instanceof ActionabilityError) throw error;
        if (error instanceof Error && error.name === 'TimeoutError' && !this.step().signal?.aborted)
          throw new ActionabilityError(
            'Input did not reach requested checked state; the click was not repeated',
            { cause: error },
          );
        throw error;
      }
      return { changed: true, clicked: label ? 'label' : 'control' };
    });
  }
  /** The first rendered label of a control that a click at its center would not reach. */
  private labelToClick(): Promise<Element | undefined> {
    const declaration = `function(){const isVisible=(${isElementVisible.toString()});const inside=(${isInComposedTree.toString()});const box=target=>isVisible(target)?target.getBoundingClientRect():undefined;const el=this;const r=box(el);if(r){const x=r.left+r.width/2,y=r.top+r.height/2;const hit=el.getRootNode().elementFromPoint(x,y);if(inside(hit,el))return null;}return Array.from(el.labels??[]).find(label=>box(label))??null;}`;
    return this.withIsolatedObject(async (objectId, objectGroup) => {
      const result = await this.send(this.session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: declaration,
        objectGroup,
      });
      checkException(result);
      if (!result.result.objectId) return undefined;
      const { node } = await this.send(this.session, 'DOM.describeNode', {
        objectId: result.result.objectId,
      });
      return new Element(this.frame, node.backendNodeId, this.generation, this.session);
    });
  }
  async screenshot(
    options: WaitOptions & {
      path?: string;
      format?: 'png' | 'jpeg' | 'webp';
      quality?: number;
      scale?: number;
      maxWidth?: number;
    } = {},
  ): Promise<Buffer> {
    if (options.scale !== undefined && options.maxWidth !== undefined) {
      throw new TypeError('"maxWidth" cannot be combined with "scale"');
    }
    if (options.maxWidth !== undefined) validateMaxWidth(options.maxWidth);
    return this.read('screenshot', options, async () => {
      this.assertValid();
      await this.scrollNodeIntoView();
      if (!(await this.evaluateIsolated(isElementVisible)))
        throw new ActionabilityError('Element is not visible');
      let quad: number[] | undefined;
      try {
        const { model } = await this.sendNode(
          'DOM.getBoxModel',
          { backendNodeId: this.backendNodeId },
          { noLayoutMessage: 'Element is not visible' },
        );
        quad = model.border;
      } catch (error) {
        if (error instanceof ProtocolError && error.code === -32601) {
          // Fallback for minimal CDP mocks that only implement DOM.getContentQuads.
          const { quads } = await this.sendNode(
            'DOM.getContentQuads',
            { backendNodeId: this.backendNodeId },
            { noLayoutMessage: 'Element is not visible' },
          );
          quad = quads[0];
        } else {
          throw error;
        }
      }
      if (!quad || quad.length !== 8) throw new ActionabilityError('Element is not visible');
      const projected = await this.projectToTabViewport(
        [
          { x: quad[0]!, y: quad[1]! },
          { x: quad[2]!, y: quad[3]! },
          { x: quad[4]!, y: quad[5]! },
          { x: quad[6]!, y: quad[7]! },
        ],
        { throwNoLayout: true },
      );
      if (!projected) throw new ActionabilityError('Element is not visible');
      const corners = projected.points;
      const minX = Math.min(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y));
      const maxX = Math.max(...corners.map((c) => c.x));
      const maxY = Math.max(...corners.map((c) => c.y));
      if (maxX <= minX || maxY <= minY) throw new ActionabilityError('Element is not visible');
      const metrics = await this.send(this.frame.tab.session, 'Page.getLayoutMetrics');
      const topLeft = viewportPointToPage(metrics, minX, minY);
      const bottomRight = viewportPointToPage(metrics, maxX, maxY);
      const width = bottomRight.pageX - topLeft.pageX;
      const height = bottomRight.pageY - topLeft.pageY;
      const scale =
        options.scale ??
        (options.maxWidth !== undefined
          ? scaleForMaxWidth(width, metrics, options.maxWidth, true)
          : undefined) ??
        1;
      return this.frame.tab.screenshot({
        ...this.step(),
        path: options.path,
        format: options.format,
        quality: options.quality,
        captureBeyondViewport: true,
        clip: {
          x: topLeft.pageX,
          y: topLeft.pageY,
          width,
          height,
          scale,
        },
      });
    });
  }
  private async projectToTabViewport(
    points: Point[],
    opts: { checkBoundsIndex?: number; requireHit?: boolean; throwNoLayout?: boolean } = {},
  ): Promise<{ points: Point[]; layers: AncestorLayer[] } | undefined> {
    let current = points;
    let frame = this.frame;
    const seen = new Set<string>();
    const layers: AncestorLayer[] = [];
    while (frame.session !== this.frame.tab.session) {
      const root = sessionRoot(frame);
      if (root.detached || !root.parent || seen.has(root.id)) return undefined;
      seen.add(root.id);
      const parent = root.parent;
      let backendNodeId: Protocol.DOM.BackendNodeId;
      let ownerQuad: number[];
      const ownerOpts = {
        session: parent.session,
        noLayoutMessage: 'Element is not visible',
        staleMessage: 'Frame owner no longer exists',
        staleReason: 'frame-detached' as const,
      };
      try {
        ({ backendNodeId } = await this.sendNode(
          'DOM.getFrameOwner',
          { frameId: root.id },
          ownerOpts,
        ));
        const { model } = await this.sendNode('DOM.getBoxModel', { backendNodeId }, ownerOpts);
        ownerQuad = model.content;
      } catch (error) {
        if (!opts.throwNoLayout && isNoLayoutActionability(error)) return undefined;
        throw error;
      }
      const size = await root.evaluate<{ width: number; height: number }>(
        '({width: innerWidth,height: innerHeight})',
        undefined,
        { world: 'isolated', ...this.step() },
      );
      if (opts.checkBoundsIndex !== undefined) {
        const pt = current[opts.checkBoundsIndex]!;
        if (pt.x < 0 || pt.y < 0 || pt.x >= size.width || pt.y >= size.height) return undefined;
      }
      current = current.map((pt) => project(pt, size.width, size.height, ownerQuad));
      if (opts.requireHit && opts.checkBoundsIndex !== undefined) {
        const hit = await this.hitTest(parent.session, current[opts.checkBoundsIndex]!);
        if (hit?.backendNodeId !== backendNodeId && hit?.frameId !== root.id) return undefined;
      }
      layers.push({ root, parent, backendNodeId, ownerQuad, size });
      frame = parent;
    }
    return { points: current, layers };
  }
  async focus(options: WaitOptions = {}): Promise<void> {
    await this.read('focus', options, async () => {
      this.assertValid();
      await this.sendNode('DOM.focus', { backendNodeId: this.backendNodeId });
    });
  }
  async upload(files: string[], options: InputOptions = {}): Promise<void> {
    await this.read('upload', options, async () => {
      if (options.signal?.aborted) throw abortReason(options.signal);
      this.assertValid();
      const paths = files.map((p) => resolve(p));
      for (const path of paths) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        await access(path);
      }
      await options.guard?.({ type: 'step', phase: 'before' });
      this.assertValid();
      await this.sendNode(
        'DOM.setFileInputFiles',
        {
          backendNodeId: this.backendNodeId,
          files: paths,
        },
        { onSent: options.onFirstDispatch ? () => options.onFirstDispatch?.() : undefined },
      );
    });
  }
  private async localPoint(
    u = 0.5,
    v = 0.5,
    {
      requireEnabled = true,
      requireHit = true,
    }: { requireEnabled?: boolean; requireHit?: boolean } = {},
  ): Promise<(Point & { targetWidth: number; layers: AncestorLayer[] }) | undefined> {
    this.assertValid();
    const state = await this.evaluateDeclaration<LocalPointState>(
      LOCAL_POINT_DECLARATION,
      { u, v, requireEnabled, requireHit },
      { world: 'isolated' },
    );
    if (!state.valid) return undefined;
    if (
      state.closedShadowHitCheck &&
      !(await this.isHitPointInside(this.session, { x: state.hitX, y: state.hitY }, true))
    )
      return undefined;
    let quads: Protocol.DOM.Quad[];
    try {
      ({ quads } = await this.sendNode(
        'DOM.getContentQuads',
        { backendNodeId: this.backendNodeId },
        { noLayoutMessage: 'Element does not have a layout object' },
      ));
    } catch (error) {
      if (isNoLayoutActionability(error)) return undefined;
      throw error;
    }
    const quad = quads[state.fragmentIndex ?? 0] ?? quads[0];
    if (!quad) return undefined;
    // CDP returns coordinates in the viewport of the session root, including in-process frame offsets.
    const projected = await this.projectToTabViewport(
      [
        project({ x: state.u, y: state.v }, 1, 1, quad),
        project({ x: 1, y: 0 }, 1, 1, quad),
        project({ x: 0, y: 1 }, 1, 1, quad),
        project({ x: 0, y: 0 }, 1, 1, quad),
      ],
      { checkBoundsIndex: 0, requireHit },
    );
    if (!projected) return undefined;
    const [point, edgeX, edgeY, corner] = projected.points as [Point, Point, Point, Point];
    return {
      ...point,
      layers: projected.layers,
      targetWidth: Math.max(
        1,
        Math.min(
          Math.hypot(edgeX.x - corner.x, edgeX.y - corner.y),
          Math.hypot(edgeY.x - corner.x, edgeY.y - corner.y),
        ),
      ),
    };
  }
  /**
   * Re-verifies an exact root-viewport press coordinate (such as a `pointerGrid`-snapped
   * `checkpoint`) across every ancestor frame and inside the target OOPIF without moving the mouse.
   */
  private async verifyOopifPoint(point: Point, layers: AncestorLayer[]): Promise<boolean> {
    if (!layers.length) return false;
    let current: Point = point;
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i]!;
      const hit = await this.hitTest(layer.parent.session, current);
      if (hit?.backendNodeId !== layer.backendNodeId && hit?.frameId !== layer.root.id)
        return false;
      const mapped = unproject(current, layer.size.width, layer.size.height, layer.ownerQuad);
      if (
        !mapped ||
        mapped.x < 0 ||
        mapped.y < 0 ||
        mapped.x >= layer.size.width ||
        mapped.y >= layer.size.height
      )
        return false;
      current = mapped;
    }
    const rootFrame = layers[0]!.root;
    if (this.frame === rootFrame) {
      return this.isHitPointInside(this.session, current);
    }
    return this.unobscuredInSession(this.session, current);
  }
  /**
   * The topmost node at a viewport point of the session's root frame, possibly inside a shadow
   * tree but never a user-agent one; undefined where there is none.
   */
  private async hitTest(
    session: Session,
    point: Point,
    preFetchedMetrics?: Protocol.Page.GetLayoutMetricsResponse,
  ): Promise<Protocol.DOM.GetNodeForLocationResponse | undefined> {
    // DOM hit testing uses page coordinates; Input dispatch uses visual-viewport coordinates.
    const metrics = preFetchedMetrics ?? (await this.send(session, 'Page.getLayoutMetrics'));
    if (!preFetchedMetrics && session === this.frame.tab.session)
      this.frame.tab.mouse.noteLayoutMetrics(metrics);
    const { pageX, pageY } = viewportPointToPage(metrics, point.x, point.y);
    try {
      return await this.send(session, 'DOM.getNodeForLocation', {
        x: Math.floor(pageX + 1e-9),
        y: Math.floor(pageY + 1e-9),
        includeUserAgentShadowDOM: false,
      });
    } catch (error) {
      if (isNodeGone(error)) return undefined;
      throw error;
    }
  }
  private async readViewportMetrics(fallback: { w: number; h: number }): Promise<{
    metrics: Protocol.Page.GetLayoutMetricsResponse;
    vw: number;
    vh: number;
  }> {
    const tab = this.frame.tab;
    const metrics = await this.send(tab.session, 'Page.getLayoutMetrics');
    tab.mouse.noteLayoutMetrics(metrics);
    return {
      metrics,
      vw: metrics.cssVisualViewport?.clientWidth || fallback.w,
      vh: metrics.cssVisualViewport?.clientHeight || fallback.h,
    };
  }
  private async receivesPointer(
    point: Point & { targetWidth?: number },
    options: WaitOptions,
  ): Promise<boolean> {
    return this.withIsolatedObject(async (objectId) => {
      // Arm the probe right before the final move to the snapped target so intermediate trajectory
      // samples crossing the element cannot report a hit when the resting press point misses it.
      // State gets its own explicit `stateGroup` (omitting `objectGroup` in CDP inherits the
      // receiver's group!) so `withIsolatedObject` releasing `group` cannot invalidate `state`
      // before late-reply cleanup calls `state.remove()`.
      const action = this.frame.tab.inputBehavior.current;
      const stateGroup = `scdp-pointer-probe-${++objectGroupId}`;
      let stateId: string | undefined;
      let disposed = false;
      const cleaned = new Set<string>();
      const cleanupState = (id: string): Promise<void> => {
        if (cleaned.has(id)) return Promise.resolve();
        cleaned.add(id);
        const session = this.session;
        const remove = action
          ? action.sendCleanup(session, 'Runtime.callFunctionOn', {
              objectId: id,
              functionDeclaration: 'function(){this.remove()}',
              returnByValue: true,
            })
          : session.sendWith(
              'Runtime.callFunctionOn',
              { timeout: 1000 },
              {
                objectId: id,
                functionDeclaration: 'function(){this.remove()}',
                returnByValue: true,
              },
            );
        // Queued synchronously right after `remove` so CDP executes them in FIFO order and both
        // `InputAction.cleanup` and `Connection.drain()` wait for listener removal + group release.
        const release = action
          ? action.releaseReadObjects(session, { objectGroup: stateGroup })
          : releaseObjectGroup(session, stateGroup);
        return Promise.all([remove.catch(() => {}), release.catch(() => {})]).then(() => {});
      };
      const arm = async () => {
        if (stateId) {
          await this.send(this.session, 'Runtime.callFunctionOn', {
            objectId: stateId,
            functionDeclaration: 'function(){this.hit=false}',
            returnByValue: true,
          });
          return;
        }
        const params: Protocol.Runtime.CallFunctionOnRequest = {
          objectId,
          objectGroup: stateGroup,
          functionDeclaration:
            'function(){const raw=this;const el=raw.nodeType===3?(raw.parentElement||(raw.parentNode&&raw.parentNode.nodeType===11?raw.parentNode.host:null)):raw;if(!el)return null;const doc=el.ownerDocument;const inside=n=>{for(;n;n=n.assignedSlot??n.parentNode??n.host)if(n===el||n===raw)return true;return false};const state={hit:false,onElMove:()=>{state.hit=true},onDocMove:e=>{state.hit=inside(e.target)},onLeave:()=>{state.hit=false},remove:()=>{el.removeEventListener("mousemove",state.onElMove,true);el.removeEventListener("mouseleave",state.onLeave,false);if(doc&&doc.removeEventListener)doc.removeEventListener("mousemove",state.onDocMove,true)}};el.addEventListener("mousemove",state.onElMove,true);el.addEventListener("mouseleave",state.onLeave,false);if(doc&&doc.addEventListener)doc.addEventListener("mousemove",state.onDocMove,true);return state}',
        };
        const onLateReply = (reply: Protocol.Runtime.CallFunctionOnResponse) => {
          const id = reply?.result?.objectId;
          if (id) void cleanupState(id);
        };
        const own = operation.getStore()?.();
        const raw = action
          ? action.sendObserved(this.session, 'Runtime.callFunctionOn', { onLateReply }, params)
          : this.session.sendWith(
              'Runtime.callFunctionOn',
              { ...(own ?? {}), [ON_LATE_REPLY]: onLateReply } as LedgerOptions,
              params,
            );
        void raw.then(
          (reply) => {
            if (disposed && reply.result.objectId) void cleanupState(reply.result.objectId);
          },
          () => {},
        );
        const { result: state } = await (action && own ? bounded(raw, own, 'Element read') : raw);
        if (!state.objectId)
          throw new StaleElementError('Element pointer probe failed', { reason: 'node-detached' });
        stateId = state.objectId;
      };
      try {
        // OOPIF compositor hit-test data may lag layout after a transform or scroll.
        // Wait for real hover delivery at the final resting point before dispatching the press.
        await this.frame.tab.mouse.reach(point.x, point.y, {
          ...this.step(),
          targetWidth: point.targetWidth,
          beforeFinalMove: arm,
        });
        if (!stateId) return false;
        const end = performance.now() + 100;
        do {
          const r = await this.send(this.session, 'Runtime.callFunctionOn', {
            objectId: stateId,
            functionDeclaration: 'function(){return this.hit}',
            returnByValue: true,
          });
          if (r.result.value === true) return true;
          await delay(10, this.step().signal ?? options.signal);
        } while (performance.now() < end);
        return false;
      } finally {
        disposed = true;
        if (stateId) await cleanupState(stateId);
      }
    });
  }
  /** Root-viewport hit test: true when the point reaches this element (or, in OOPIFs, receives hover). */
  private async unobscured(
    point: Point & { targetWidth?: number },
    options: WaitOptions,
  ): Promise<boolean> {
    const tab = this.frame.tab;
    if (this.session !== tab.session) return this.receivesPointer(point, options);
    return this.unobscuredInSession(tab.session, point);
  }
  /**
   * Shared composed-tree hit check against `this` element, including light-DOM nodes projected
   * into closed shadow `<slot>`s where `hit.assignedSlot` is hidden by DOM encapsulation.
   */
  private async isHitObjectInside(
    session: Session,
    contextId: number,
    objectId: string,
    hitObjectId: string,
    group: string,
    skipFastPath = false,
  ): Promise<boolean> {
    if (!skipFastPath) {
      const result = await this.send(session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: HIT_OBJECT_FAST_DECLARATION,
        arguments: [{ objectId: hitObjectId }],
        returnByValue: true,
      });
      checkException(result);
      if (result.result.value === true) return true;
      if (result.result.value !== 'closed-shadow') return false;
    }
    const closedEntries = await discoverFrameClosedShadowRoots(
      (method, ...params) => this.send(session, method, ...params),
      { executionContextId: contextId, objectGroup: group },
      { includeOpen: false, ignoreUnsupported: true },
    );
    if (!closedEntries.length) return false;
    const shadowIds = await this.resolveClosedShadowIds(contextId, group, closedEntries);
    if (!shadowIds.length) return false;
    const closedRes = await this.send(session, 'Runtime.callFunctionOn', {
      objectId,
      objectGroup: group,
      functionDeclaration: `function(...__scdp_a){const __scdp_hit=__scdp_a[0];const __scdp_start=1;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}return __scdp_lookup.isInComposedTree(__scdp_hit,this);}`,
      arguments: [{ objectId: hitObjectId }, ...shadowIds.map((id) => ({ objectId: id }))],
      returnByValue: true,
    });
    checkException(closedRes);
    return closedRes.result.value === true;
  }
  private async isHitPointInside(
    session: Session,
    point: Point,
    skipFastPath = false,
  ): Promise<boolean> {
    if (!skipFastPath) {
      const fast = await this.evaluateDeclaration<boolean | 'closed-shadow'>(
        HIT_POINT_FAST_DECLARATION,
        point,
        { world: 'isolated' },
      );
      if (fast === true) return true;
      if (fast !== 'closed-shadow') return false;
    }
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const hitRes = await this.send(session, 'Runtime.callFunctionOn', {
        objectId,
        objectGroup: group,
        functionDeclaration: 'function(x,y){return this.getRootNode().elementFromPoint(x,y)||null}',
        arguments: [{ value: point.x }, { value: point.y }],
        returnByValue: false,
      });
      checkException(hitRes);
      if (!hitRes.result.objectId) return false;
      return this.isHitObjectInside(
        session,
        contextId,
        objectId,
        hitRes.result.objectId,
        group,
        skipFastPath,
      );
    });
  }
  private async unobscuredInSession(session: Session, point: Point): Promise<boolean> {
    const hit = await this.hitTest(session, point);
    if (!hit) return false;
    if (hit.frameId === this.frame.id && hit.backendNodeId === this.backendNodeId) return true;
    let node = hit.backendNodeId;
    if (hit.frameId !== this.frame.id) {
      // A hit in a frame below this element's frame counts through that frame's owner element;
      // a hit in any other frame covers the element.
      let frame = this.frame.manager.frames.get(hit.frameId);
      while (frame?.parent && frame.parent !== this.frame) frame = frame.parent;
      if (!frame || frame.parent !== this.frame) return false;
      try {
        ({ backendNodeId: node } = await this.send(session, 'DOM.getFrameOwner', {
          frameId: frame.id,
        }));
      } catch (error) {
        if (isNodeGone(error)) return false;
        throw error;
      }
    }
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const hitObjectId = await resolveBackendNode(this.sendResolve(session), node, {
        session,
        wait: operation.getStore()?.() ?? {},
        group: this.activeGroups.get(group),
        objectGroup: group,
        executionContextId: contextId,
      });
      if (!hitObjectId) return false;
      return this.isHitObjectInside(session, contextId, objectId, hitObjectId, group);
    });
  }
  private async scrollNodeIntoView(
    beforeDispatch?: () => void,
    onSent?: () => void,
  ): Promise<void> {
    beforeDispatch?.();
    this.assertValid();
    await this.sendNode(
      'DOM.scrollIntoViewIfNeeded',
      { backendNodeId: this.backendNodeId },
      { noLayoutMessage: 'Element does not have a layout object', onSent },
    );
  }
  /**
   * Scrolls like a user (wheel at the pointer) in human mode when the element is in the main
   * frame, then lets Chrome finish if needed.
   */
  async scrollIntoView(
    options: WaitOptions & {
      /** @internal Synchronous guard invoked right before dispatching scroll commands. */
      beforeDispatch?: () => void;
      /** @internal Invoked synchronously when the first scroll command reaches the transport. */
      onSent?: () => void;
    } = {},
  ): Promise<void> {
    // One budget covers the geometry reads, the wheel and Chrome's scroll.
    await this.read('Scroll into view', options, async () => {
      this.assertValid();
      const { mode, scroll } = this.frame.tab.inputBehavior.policy;
      if (scroll === 'wheel' || (scroll === 'auto' && mode === 'human'))
        if (this.frame === this.frame.tab.mainFrame)
          await this.wheelIntoView(options.beforeDispatch, options.onSent);
      // A no-op when already visible; also covers clipped scroll containers and nested frames.
      await this.scrollNodeIntoView(options.beforeDispatch, options.onSent);
    });
  }
  private async discoverClosedShadowForWheel(): Promise<readonly ClosedShadowRootEntry[]> {
    return this.withIsolatedObject((objectId, group) =>
      discoverFrameClosedShadowRoots(
        (method, ...params) => this.send(this.session, method, ...params),
        { objectId, objectGroup: group },
        { includeOpen: false, ignoreUnsupported: true },
      ),
    );
  }
  private async resolveClosedShadowIds(
    contextId: number,
    group: string,
    entries: readonly ClosedShadowRootEntry[],
  ): Promise<Protocol.Runtime.RemoteObjectId[]> {
    if (!entries.length) return [];
    const resolved = await resolveBackendNodes(
      this.sendResolve(this.session),
      entries.map((entry) => entry.shadowRootBackendNodeId),
      {
        session: this.session,
        wait: operation.getStore()?.() ?? {},
        group: this.activeGroups.get(group),
        objectGroup: group,
        executionContextId: contextId,
      },
    );
    return resolved.filter((id): id is Protocol.Runtime.RemoteObjectId => Boolean(id));
  }
  private async waitForFrameBeforeNextNotch(until: number): Promise<boolean> {
    const left = until - performance.now();
    if (left <= 0) return false;
    // Wait two animation frames (bounded by rafCap) so compositor-queued wheel scrolls commit to
    // the main thread and dispatch scroll listeners (e.g. dynamic modals) before re-probing.
    const rafCap = Math.min(150, Math.max(1, Math.floor(left)));
    const hiddenCap = Math.min(16, rafCap);
    try {
      return await this.withIsolatedObject(async (objectId) => {
        const res = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration:
            'function(rafCap,hiddenCap){if(!this.isConnected)return false;return new Promise(resolve=>{const vis=typeof document!=="undefined"&&typeof document.visibilityState==="string"?document.visibilityState:"visible";if(vis!=="visible"||typeof requestAnimationFrame!=="function"){setTimeout(()=>resolve(true),hiddenCap);return;}let done=false,rafId=0,remaining=2;const finish=()=>{if(done)return;done=true;clearTimeout(timer);if(rafId&&typeof cancelAnimationFrame==="function"){try{cancelAnimationFrame(rafId);}catch{}}resolve(true);};const tick=()=>{rafId=0;if(done)return;if(--remaining<=0){finish();return;}rafId=requestAnimationFrame(tick);};const timer=setTimeout(finish,rafCap);rafId=requestAnimationFrame(tick);});}',
          arguments: [{ value: rafCap }, { value: hiddenCap }],
          awaitPromise: true,
          returnByValue: true,
        });
        checkException(res);
        return res.result.value !== false;
      }, false);
    } catch (error) {
      if (error instanceof StaleElementError) return false;
      throw error;
    }
  }
  private async readWheelBox(closedEntries: readonly ClosedShadowRootEntry[]): Promise<WheelBox> {
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const shadowIds = closedEntries.length
        ? await this.resolveClosedShadowIds(contextId, group, closedEntries)
        : [];
      const res = await this.send(this.session, 'Runtime.callFunctionOn', {
        objectId,
        objectGroup: group,
        functionDeclaration: READ_WHEEL_BOX_DECLARATION,
        arguments: shadowIds.map((id) => ({ objectId: id })),
        returnByValue: true,
      });
      checkException(res);
      const val = valueOf(res.result) as WheelBox | null | undefined;
      if (!val) throw new StaleElementError('Node is disconnected', { reason: 'node-detached' });
      return val;
    }, false);
  }
  private async checkWheelTargetSafe(
    hitBackendNodeId: Protocol.DOM.BackendNodeId,
    dx: number,
    dy: number,
    closedEntries: readonly ClosedShadowRootEntry[],
  ): Promise<boolean> {
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const [hitObjectId, shadowIds] = await Promise.all([
        resolveBackendNode(this.sendResolve(this.session), hitBackendNodeId, {
          session: this.session,
          wait: operation.getStore()?.() ?? {},
          group: this.activeGroups.get(group),
          objectGroup: group,
          executionContextId: contextId,
        }),
        this.resolveClosedShadowIds(contextId, group, closedEntries),
      ]);
      if (!hitObjectId) return false;
      const res = await this.send(this.session, 'Runtime.callFunctionOn', {
        objectId,
        objectGroup: group,
        functionDeclaration: CHECK_WHEEL_TARGET_SAFE_DECLARATION,
        arguments: [
          { objectId: hitObjectId },
          { value: dx },
          { value: dy },
          ...shadowIds.map((id) => ({ objectId: id })),
        ],
        returnByValue: true,
      });
      checkException(res);
      return res.result.value === true;
    }, false);
  }
  private async probeWheelPoint(
    pt: Point,
    dx: number,
    dy: number,
    metrics: Protocol.Page.GetLayoutMetricsResponse,
    vw: number,
    vh: number,
    closedEntries: readonly ClosedShadowRootEntry[],
  ): Promise<'safe' | 'unsafe' | 'unsupported'> {
    if (pt.x < 0 || pt.y < 0 || pt.x >= vw || pt.y >= vh) return 'unsafe';
    const tab = this.frame.tab;
    let hit: Protocol.DOM.GetNodeForLocationResponse | undefined;
    try {
      hit = await this.hitTest(tab.session, pt, metrics);
    } catch (error) {
      if (error instanceof ProtocolError && error.code === -32601) return 'unsupported';
      throw error;
    }
    if (!hit || hit.frameId !== this.frame.id) return 'unsafe';
    let node: Protocol.DOM.Node;
    try {
      ({ node } = await this.send(tab.session, 'DOM.describeNode', {
        backendNodeId: hit.backendNodeId,
      }));
    } catch (error) {
      if (error instanceof ProtocolError && error.code === -32601) return 'unsupported';
      if (isNodeGone(error)) return 'unsafe';
      throw error;
    }
    const tag = node.nodeType === 1 ? (node.localName || node.nodeName || '').toLowerCase() : '';
    const attrs = decodeAttributes(node.attributes);
    if (isOpaqueFrameHostTag(tag) || isWheelMutableTag(tag, attrs)) return 'unsafe';
    const compatible = await this.checkWheelTargetSafe(hit.backendNodeId, dx, dy, closedEntries);
    return compatible ? 'safe' : 'unsafe';
  }
  private async ensureSafeWheelAnchor(
    dx: number,
    dy: number,
    area: { x: number; y: number; w: number; h: number },
    viewport: { w: number; h: number },
    until: number,
    closedEntries: readonly ClosedShadowRootEntry[],
  ): Promise<'safe' | 'unsafe' | 'unsupported'> {
    const tab = this.frame.tab;
    const { metrics, vw, vh } = await this.readViewportMetrics(viewport);
    const probePoint = (pt: Point) =>
      this.probeWheelPoint(pt, dx, dy, metrics, vw, vh, closedEntries);

    if (tab.mouse.placed) {
      const current = tab.mouse.position;
      const verdict = await probePoint({ x: current.x, y: current.y });
      if (verdict !== 'unsafe') return verdict;
    }

    const left = Math.max(1, Math.min(vw - 1, area.x));
    const top = Math.max(1, Math.min(vh - 1, area.y));
    const right = Math.max(left, Math.min(vw - 1, area.x + area.w));
    const bottom = Math.max(top, Math.min(vh - 1, area.y + area.h));
    const spanW = right - left;
    const spanH = bottom - top;
    const candidates: Point[] = [
      { x: left + spanW * 0.5, y: top + spanH * 0.5 },
      { x: left + spanW * 0.25, y: top + spanH * 0.5 },
      { x: left + spanW * 0.75, y: top + spanH * 0.5 },
      { x: left + spanW * 0.5, y: top + spanH * 0.25 },
      { x: left + spanW * 0.5, y: top + spanH * 0.75 },
      { x: left + spanW * 0.18, y: top + spanH * 0.18 },
      { x: left + spanW * 0.82, y: top + spanH * 0.82 },
    ];
    for (const candidate of candidates) {
      if (performance.now() >= until) return 'unsafe';
      const verdict = await probePoint(candidate);
      if (verdict === 'unsupported') return 'unsupported';
      if (verdict === 'safe') {
        await tab.mouse.move(candidate.x, candidate.y, this.step());
        return 'safe';
      }
    }
    return 'unsafe';
  }
  private async wheelIntoView(beforeDispatch?: () => void, onSent?: () => void): Promise<void> {
    const tab = this.frame.tab;
    const random = () => tab.inputBehavior.random();
    let closedEntries = await this.discoverClosedShadowForWheel();
    const offset = (center: number, extent: number) =>
      center >= extent * 0.08 && center <= extent * 0.92
        ? 0
        : Math.max(-2 * extent, Math.min(2 * extent, center - extent * (0.3 + 0.3 * random())));
    let current = await this.readWheelBox(closedEntries);
    // Skip wheeling when the element has no layout box (e.g. display: none) or its scroll
    // container is itself clipped outside the viewport; Chrome's scroll step finishes cleanly.
    if (current.hasBox === false || current.scrollerClippedOut) return;
    // Distant targets would spend the input budget on wheel packets; Chrome scrolls the rest.
    const until = performance.now() + WHEEL_INTO_VIEW;
    let probeUnsupported = false;
    let consecutiveUnmovedUnsafe = 0;
    for (let attempt = 0; attempt < 12 && performance.now() < until; attempt++) {
      const area = current.scrollArea ?? { x: 0, y: 0, w: current.w, h: current.h };
      const dx = current.canScrollX === false ? 0 : offset(current.x - area.x, area.w),
        dy = current.canScrollY === false ? 0 : offset(current.y - area.y, area.h);
      if (!dx && !dy) return;
      if (!probeUnsupported) {
        const verdict = await this.ensureSafeWheelAnchor(
          dx,
          dy,
          area,
          { w: current.w, h: current.h },
          until,
          closedEntries,
        );
        if (verdict === 'unsafe') return;
        if (verdict === 'unsupported') probeUnsupported = true;
      }
      // The wheel stops at the limit, also within a round; Chrome scrolls the rest. When hit-test
      // probing is supported, re-verify pointer safety and scroll container ownership between
      // consecutive physical notches so mid-batch overlays or wheel-mutable controls stop the batch.
      let notchStoppedUnsafe = false;
      await tab.mouse.wheel(dx, dy, {
        ...this.step(),
        until,
        ...(onSent ? { onFirstDispatch: onSent } : {}),
        ...(beforeDispatch
          ? {
              guard: (checkpoint: InputCheckpoint) => {
                if (checkpoint.type === 'wheel') beforeDispatch();
              },
            }
          : {}),
        ...(probeUnsupported
          ? {}
          : {
              onNotch: async (_index, ctx) => {
                if (probeUnsupported || ctx.remaining === 0) return;
                const alive = await this.waitForFrameBeforeNextNotch(until);
                if (!alive) {
                  notchStoppedUnsafe = true;
                  return false;
                }
                await ctx.pace();
                if (performance.now() >= until) return false;
                // Refresh closed shadow roots after commit + inter-notch pause so overlays that
                // dynamically call attachShadow({ mode: 'closed' }) on scroll are seen immediately.
                try {
                  closedEntries = await this.discoverClosedShadowForWheel();
                } catch (error) {
                  if (error instanceof StaleElementError) {
                    notchStoppedUnsafe = true;
                    return false;
                  }
                  throw error;
                }
                const { metrics, vw, vh } = await this.readViewportMetrics(current);
                const pos = tab.mouse.position;
                const verdict = await this.probeWheelPoint(
                  { x: pos.x, y: pos.y },
                  ctx.remainingX,
                  ctx.remainingY,
                  metrics,
                  vw,
                  vh,
                  closedEntries,
                );
                if (verdict === 'unsupported') {
                  probeUnsupported = true;
                  return;
                }
                if (verdict === 'unsafe') {
                  notchStoppedUnsafe = true;
                  return false;
                }
              },
            }),
      });
      // The pause between rounds spends the same budget; the next read fails once it is spent.
      if (!notchStoppedUnsafe) {
        const { timeout = Infinity, signal } = this.step();
        await delay(Math.min(40 + 60 * random(), timeout + 1), signal);
      }
      if (!probeUnsupported) closedEntries = await this.discoverClosedShadowForWheel();
      const next = await this.readWheelBox(closedEntries);
      if (next.hasBox === false || next.scrollerClippedOut) return;
      const unmoved = Math.abs(next.x - current.x) < 1 && Math.abs(next.y - current.y) < 1;
      if (unmoved) {
        if (!notchStoppedUnsafe || ++consecutiveUnmovedUnsafe > 1) return;
      } else {
        consecutiveUnmovedUnsafe = 0;
      }
      current = next;
    }
  }
  async click(
    options: InputOptions & { button?: Protocol.Input.MouseButton; clickCount?: number } = {},
  ): Promise<void> {
    await this.clickElement(options);
  }
  private pickTargetUV(): { u: number; v: number } {
    const behavior = this.frame.tab.inputBehavior;
    if (behavior.policy.mode !== 'human') return { u: 0.5, v: 0.5 };
    const inset = behavior.policy.targetInset;
    const rand = () => behavior.random();
    return {
      u: targetCoordinate(rand, inset, 0.5),
      v: targetCoordinate(rand, inset, 0.45),
    };
  }
  private scrollOnce(): (step: WaitOptions) => Promise<boolean> {
    let scrolled = false;
    return async (step: WaitOptions) => {
      if (scrolled) return true;
      try {
        await this.scrollIntoView(step);
      } catch (error) {
        if (isNoLayoutActionability(error)) return false;
        throw error;
      }
      scrolled = true;
      return true;
    };
  }
  private async prepareEditable(
    op: 'fill' | 'type',
    selectContent: boolean,
    strategy: ClearStrategy,
    requireResolvedChildIdentity = false,
  ): Promise<{
    mode: 'none' | 'dom' | 'shortcut';
    hadSelection: boolean;
    resolvedToChild: boolean;
  }> {
    this.lastEditableWasProxy = false;
    this.lastEditableChildTarget = undefined;
    this.lastEditedElement = undefined;
    this.lastEditedChildIdentityLost = false;
    const rawOutcome = (await this.evaluateIsolated(prepareEditableElement, {
      op,
      selectContent,
      strategy,
    })) as unknown;
    if (typeof rawOutcome === 'string') throw new ActionabilityError(rawOutcome);
    const parsed =
      rawOutcome && typeof rawOutcome === 'object'
        ? (rawOutcome as Record<string, unknown>)
        : undefined;
    if (parsed && (parsed.ok === false || typeof parsed.error === 'string'))
      throw new ActionabilityError(String(parsed.error));
    const mode =
      parsed?.mode === 'shortcut' || parsed?.mode === 'dom' || parsed?.mode === 'none'
        ? parsed.mode
        : selectContent
          ? 'dom'
          : 'none';
    const hadSelection =
      typeof parsed?.hadSelection === 'boolean'
        ? parsed.hadSelection
        : typeof parsed?.selected === 'boolean'
          ? parsed.selected
          : op === 'fill'
            ? Boolean(rawOutcome)
            : rawOutcome === true && selectContent;
    const resolvedToChild = parsed?.resolvedToChild === true;
    this.lastEditableChildTarget =
      resolvedToChild && parsed?.childTarget && typeof parsed.childTarget === 'object'
        ? (parsed.childTarget as EditableChildTarget)
        : undefined;
    this.lastEditableWasProxy = parsed?.proxyTextarea === true;
    let childResolutionCause: unknown;
    if (resolvedToChild && this.lastEditableChildTarget) {
      const resolved = await this.resolveEditableChildElement(this.lastEditableChildTarget);
      this.lastEditedElement = resolved.element;
      childResolutionCause = resolved.error;
      if (!this.lastEditedElement) this.lastEditedChildIdentityLost = true;
    } else if (resolvedToChild) {
      this.lastEditedChildIdentityLost = true;
    }
    if (requireResolvedChildIdentity && this.lastEditedChildIdentityLost) {
      throw new ActionabilityError(
        'Cannot edit wrapper control: inner editable element identity could not be resolved',
        childResolutionCause !== undefined ? { cause: childResolutionCause } : undefined,
      );
    }
    return { mode, hadSelection, resolvedToChild };
  }
  private async resolveEditableChildElement(
    childTarget: EditableChildTarget,
  ): Promise<{ element?: Element; error?: unknown }> {
    try {
      const backendNodeId = await this.withIsolatedObject(async (objectId, group) => {
        const res = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId,
          objectGroup: group,
          functionDeclaration: `function(t){return (${resolveEditableChildInPage.toString()})(this,t)}`,
          arguments: [{ value: childTarget }],
          returnByValue: false,
        });
        const childObjId = res.result.objectId;
        if (!childObjId) return undefined;
        const described = await this.send(this.session, 'DOM.describeNode', {
          objectId: childObjId,
          depth: 0,
        });
        return described.node.backendNodeId;
      });
      if (typeof backendNodeId === 'number' && backendNodeId > 0) {
        return { element: new Element(this.frame, backendNodeId, this.generation, this.session) };
      }
      return {};
    } catch (error) {
      // Plain edits degrade gracefully via lastEditableChildTarget; textFile fails fast with `error`.
      return { error };
    }
  }
  private async runWithActionFocusHandle<T, A>(
    declaration: string,
    arg: A,
    options: WaitOptions = {},
  ): Promise<T> {
    const action = this.frame.tab.inputBehavior.current;
    if (!action) {
      return this.evaluateDeclaration<T, A>(declaration, arg, {
        world: 'isolated',
        ...options,
      });
    }
    return this.read('focus check', options, async () => {
      this.assertValid();
      const step = this.step();
      const contextId = await this.frame.context('isolated', step);
      this.assertValid();
      const cacheKey = `${this.session.id}:${this.frame.id}:${this.generation}:${this.backendNodeId}`;
      let cached = action.getCachedHandle(cacheKey);
      if (cached && cached.contextId !== contextId) {
        action.invalidateCachedHandle(cacheKey);
        cached = undefined;
      }
      if (!cached) {
        const group: ReleaseGroupRef & { released: boolean } = {
          name: `scdp-element-${++objectGroupId}`,
          released: false,
        };
        this.activeGroups.set(group.name, group);
        let objectId: string;
        try {
          objectId = (await resolveBackendNode(this.sendResolve(this.session), this.backendNodeId, {
            session: this.session,
            wait: operation.getStore()?.() ?? {},
            group,
            objectGroup: group.name,
            executionContextId: contextId,
            required: true,
            missingMessage: 'Node no longer exists',
          }))!;
          this.assertValid();
        } catch (error) {
          group.released = true;
          this.activeGroups.delete(group.name);
          await this.releaseGroup(group.name);
          throw error;
        }
        this.activeGroups.delete(group.name);
        cached = { session: this.session, objectId, group, contextId };
        action.cacheHandle(cacheKey, cached);
      }
      const detachedSentinel = `__scdp_detached_${randomUUID()}__`;
      let result: Protocol.Runtime.CallFunctionOnResponse;
      try {
        result = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId: cached.objectId,
          objectGroup: cached.group.name,
          functionDeclaration: `function(arg){if(!this.isConnected)throw ${JSON.stringify(detachedSentinel)};return (${declaration})(this,arg)}`,
          arguments: [argument(arg)],
          returnByValue: true,
          awaitPromise: true,
        });
      } catch (error) {
        if (isObjectGone(error) || isContextGone(error) || isNodeGone(error)) {
          action.invalidateCachedHandle(cacheKey);
          throw new StaleElementError('Element was removed from its document', {
            cause: error,
            reason: isContextGone(error) ? 'context-gone' : 'node-detached',
          });
        }
        throw error;
      }
      if (result.exceptionDetails) {
        const desc = formatExceptionDetails(result.exceptionDetails);
        if (desc.includes(detachedSentinel)) {
          releaseRemoteObjects(this.session, [result.exceptionDetails.exception?.objectId]);
          action.invalidateCachedHandle(cacheKey);
          throw new StaleElementError('Element was removed from its document', {
            reason: 'node-detached',
          });
        }
        checkException(result, this.session);
      }
      this.assertValid();
      return valueOf(result.result) as T;
    });
  }
  private async checkFocusTarget(
    allowDescendant: boolean,
    options: WaitOptions = {},
  ): Promise<boolean> {
    const result = await this.runWithActionFocusHandle<unknown, boolean>(
      isEditableTargetFocusedInPage.toString(),
      allowDescendant,
      options,
    );
    return result === true;
  }
  /**
   * @internal Verifies editable focus and, when `expectedValue` is supplied, performs a full
   * no-preview value comparison in the same `Runtime.callFunctionOn` on the action-scoped handle.
   */
  async checkEditTargetBeforeSubmit(
    options: WaitOptions & { expectedValue?: string } = {},
  ): Promise<{ focused: boolean; check?: ElementValueCheck }> {
    const { expectedValue, ...waitOptions } = options;
    const focusTarget = this.lastEditedElement ?? this;
    const allowDescendant = !this.lastEditedElement && this.lastEditedChildIdentityLost;
    if (expectedValue === undefined) {
      return { focused: await focusTarget.checkFocusTarget(allowDescendant, waitOptions) };
    }
    const childTarget =
      !this.lastEditedElement && this.lastEditableChildTarget
        ? this.lastEditableChildTarget
        : undefined;
    const combinedDeclaration = `function(el,a){var f=(${isEditableTargetFocusedInPage.toString()})(el,a.allowDescendant);if(!f)return {focused:false};return {focused:true,check:(${checkElementValueInPage.toString()})(el,a.check)};}`;
    const res = await focusTarget.runWithActionFocusHandle<
      { focused?: unknown; check?: ElementValueCheck } | undefined,
      {
        allowDescendant: boolean;
        check: { expected: string; childTarget?: EditableChildTarget; includePreview: false };
      }
    >(
      combinedDeclaration,
      {
        allowDescendant,
        check: {
          expected: expectedValue,
          ...(childTarget ? { childTarget } : {}),
          includePreview: false,
        },
      },
      waitOptions,
    );
    return {
      focused: res?.focused === true,
      ...(res?.check ? { check: res.check } : {}),
    };
  }
  /** @internal Verifies the active editable control (or resolved inner child) still holds focus. */
  async assertEditTargetFocused(
    options: WaitOptions = {},
    message = 'Edit target lost focus before submit',
  ): Promise<void> {
    const focusTarget = this.lastEditedElement ?? this;
    const allowDescendant = !this.lastEditedElement && this.lastEditedChildIdentityLost;
    const focused = await focusTarget.checkFocusTarget(allowDescendant, options);
    if (!focused) throw new ActionabilityError(message);
  }
  private async assertFocused(resolvedToChild: boolean, message: string): Promise<void> {
    // When a wrapper already resolved its specific inner editable child, verify focus on that
    // exact child via the shared browser-runtime predicate so sibling or nested controls inside
    // the same wrapper/contenteditable cannot receive the write.
    const focusTarget = this.lastEditedElement ?? this;
    const allowDescendant = !this.lastEditedElement && resolvedToChild;
    const focused = await focusTarget.checkFocusTarget(allowDescendant);
    if (!focused) throw new ActionabilityError(message);
  }
  private async clearWithShortcut(options: InputOptions): Promise<void> {
    const selectAll = this.frame.tab.keyboard.mac ? 'Meta+a' : 'Control+a';
    await this.frame.tab.keyboard.press(selectAll, options);
    await this.frame.tab.keyboard.press('Backspace', options);
  }
  /** click(), with `check` run again right before the press. */
  private async clickElement(
    options: InputOptions & { button?: Protocol.Input.MouseButton; clickCount?: number },
    check?: () => Promise<void>,
  ): Promise<void> {
    await this.input('click', options, async () => {
      this.assertValid();
      const { u, v } = this.pickTargetUV();
      const oopif = this.session !== this.frame.tab.session;
      const pollBudget =
        options.timeout === undefined ? narrower(this.step(), { timeout: 10_000 }) : this.step();
      const ensureScrolled = this.scrollOnce();
      let confirmedPointer: Point | undefined;
      const point = await poll(
        async (step) => {
          if (!(await ensureScrolled(step))) return undefined;
          const first = await this.localPoint(u, v);
          if (!first) return undefined;
          await delay(32, step.signal);
          const second = await this.localPoint(u, v);
          if (!second || Math.hypot(first.x - second.x, first.y - second.y) > 0.5) return undefined;
          // Root-session hit testing catches overlays covering iframe elements as well as local nodes.
          if (!(await this.unobscured(second, step))) return undefined;
          if (oopif) {
            const pos = this.frame.tab.mouse.position;
            confirmedPointer = { x: pos.x, y: pos.y };
          }
          return second;
        },
        pollBudget,
        'visible, enabled, stable and unobscured element',
      );
      this.assertValid();
      await this.frame.tab.mouse.click(point.x, point.y, {
        ...this.step(),
        button: options.button,
        clickCount: options.clickCount,
        targetWidth: point.targetWidth,
        skipMoveIfAtTarget: oopif && confirmedPointer !== undefined,
        // OOPIF hit confirmation itself moves the pointer; never run it with a held button. A
        // failed check, such as a page removing the element on mousedown, only skips the slip.
        beforeSlip: (x, y) =>
          this.session === this.frame.tab.session
            ? this.unobscured({ x, y }, this.step()).catch(() => false)
            : Promise.resolve(false),
        guard: async (checkpoint) => {
          this.assertValid();
          if (checkpoint.type !== 'mouseDown') return;
          const current = await this.localPoint(u, v);
          if (!current || Math.hypot(current.x - point.x, current.y - point.y) > 0.5)
            throw new ActionabilityError(
              'Target moved or became obstructed during pointer movement; click not dispatched',
            );
          // For OOPIFs, poll() already delivered the pointer to `confirmedPointer` and verified
          // real hover delivery inside the same input lock. Always re-verify the actual press
          // coordinate across ancestor frames and inside the OOPIF (even without `pointerGrid`,
          // transformed/clipped elements can project a quad point away from the bbox hit point),
          // without moving the mouse again.
          const alreadyConfirmed =
            oopif &&
            confirmedPointer !== undefined &&
            Math.hypot(checkpoint.x - confirmedPointer.x, checkpoint.y - confirmedPointer.y) < 0.01;
          const pressPointOk = alreadyConfirmed
            ? await this.verifyOopifPoint({ x: checkpoint.x, y: checkpoint.y }, current.layers)
            : await this.unobscured({ x: checkpoint.x, y: checkpoint.y }, this.step());
          // The press goes where the pointer is, which a pointer grid can set apart from the point.
          if (!pressPointOk)
            throw new ActionabilityError(
              this.session === this.frame.tab.session
                ? 'Pointer is obstructed; click not dispatched'
                : 'Frame pointer hit was lost; click not dispatched',
            );
          await check?.();
          this.assertValid();
        },
      });
    });
  }
  /** Moves the pointer over the element (visible and unobscured) without pressing. */
  async hover(options: InputOptions = {}): Promise<Point> {
    return this.input('hover', options, async () => {
      this.assertValid();
      const { u, v } = this.pickTargetUV();
      const oopif = this.session !== this.frame.tab.session;
      const currentAction = this.frame.tab.inputBehavior.current;
      const pollBudget =
        options.timeout === undefined ? narrower(this.step(), { timeout: 10_000 }) : this.step();
      const ensureScrolled = this.scrollOnce();
      const point = await poll(
        async (step) => {
          if (!(await ensureScrolled(step))) return undefined;
          const local = await this.localPoint(u, v, { requireEnabled: false, requireHit: true });
          if (!local) return undefined;
          // OOPIF hover delivers real pointer movement during `receivesPointer()`; mark only
          // that hit-delivery move as primary hover dispatch so `wheelIntoView` stays excluded.
          const checkHit = () => this.unobscured(local, step);
          return (
            oopif && currentAction
              ? await currentAction.withMoveDispatch(checkHit)
              : await checkHit()
          )
            ? local
            : undefined;
        },
        pollBudget,
        'visible and unobscured element',
      );
      this.assertValid();
      const moveHover = () =>
        this.frame.tab.mouse.move(point.x, point.y, {
          ...this.step(),
          skipMoveIfAtTarget: oopif,
          guard: () => {
            this.assertValid();
          },
        });
      if (currentAction) await currentAction.withMoveDispatch(moveHover);
      else await moveHover();
      return { x: point.x, y: point.y };
    });
  }
  /** Viewport point inside the element, scrolling it into view first. */
  async clickablePoint(options: WaitOptions = {}): Promise<Point> {
    const step = budget({ ...options, timeout: options.timeout ?? 10_000 }, 'clickablePoint');
    return operation.run(step, async () => {
      const ensureScrolled = this.scrollOnce();
      const point = await poll(
        async (remaining) => {
          if (!(await ensureScrolled(remaining))) return undefined;
          return this.localPoint();
        },
        step(),
        'visible element',
      );
      return { x: point.x, y: point.y };
    });
  }
  async fill(text: string, options: FillOptions = {}): Promise<void> {
    const { clearStrategy = 'auto', cadence, requireResolvedChildIdentity, ...input } = options;
    if (!['auto', 'dom', 'shortcut'].includes(clearStrategy))
      throw new TypeError('Invalid clearStrategy');
    const effectiveCadence = resolveEffectiveFillCadence(
      this.frame.tab.inputBehavior.policy,
      cadence,
      text,
    );
    validateFillCadence(effectiveCadence, false);
    await this.input('fill', input, async () => {
      this.lastEditableWasProxy = false;
      this.lastEditableChildTarget = undefined;
      if (input.signal?.aborted) throw abortReason(input.signal);
      const { mode, hadSelection, resolvedToChild } = await this.prepareEditable(
        'fill',
        true,
        clearStrategy,
        requireResolvedChildIdentity === true,
      );
      this.assertValid();
      if (input.signal?.aborted) throw abortReason(input.signal);
      const fillGuard = () => {
        this.assertValid();
      };
      const checkFocus = () =>
        this.assertFocused(resolvedToChild, 'Fill target lost focus before insertion');
      const insertContent = async () => {
        if (effectiveCadence !== 'chunked') {
          await this.frame.tab.keyboard.insertText(text, {
            ...this.step(),
            guard: fillGuard,
          });
          return;
        }
        const behavior = this.frame.tab.inputBehavior;
        const rand = () => behavior.random();
        const chunks = splitFillChunks(text, DEFAULT_FILL_CHUNK_SIZE, rand, true);
        if (chunks.length <= 1) {
          await this.frame.tab.keyboard.insertText(text, {
            ...this.step(),
            guard: fillGuard,
          });
          return;
        }
        const [minDelay, maxDelay] = behavior.policy.fillDelay;
        const focusTarget = this.lastEditedElement ?? this;
        const allowDescendant = !this.lastEditedElement && resolvedToChild;
        await focusTarget.withIsolatedObject(async (objectId) => {
          const verifyChunkFocus = async (completedChunks: number, insertedChars: number) => {
            let reply: Protocol.Runtime.CallFunctionOnResponse;
            try {
              reply = await focusTarget.send(focusTarget.session, 'Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: `function(childAllowed){return (${isEditableTargetFocusedInPage.toString()})(this,childAllowed)}`,
                arguments: [{ value: allowDescendant }],
                returnByValue: true,
              });
            } catch (error) {
              if (isNodeGone(error) || isContextGone(error)) {
                throw new StaleElementError(
                  completedChunks === 0
                    ? 'Fill target became detached before insertion'
                    : `Fill target became detached mid-insertion after ${completedChunks}/${chunks.length} chunks (${insertedChars} chars)`,
                  { cause: error, reason: isContextGone(error) ? 'context-gone' : 'node-detached' },
                );
              }
              throw error;
            }
            if (reply.result.value !== true) {
              throw new ActionabilityError(
                completedChunks === 0
                  ? 'Fill target lost focus before insertion'
                  : `Fill target lost focus mid-insertion after ${completedChunks}/${chunks.length} chunks (${insertedChars} chars)`,
              );
            }
          };
          let insertedChars = 0;
          const activeAction = behavior.current;
          for (let i = 0; i < chunks.length; i++) {
            this.assertValid();
            if (input.signal?.aborted) throw abortReason(input.signal);
            // Re-verify focus on every chunk including chunk 0 so focus loss during
            // withIsolatedObject() / DOM.resolveNode cannot misdeliver the first chunk.
            await verifyChunkFocus(i, insertedChars);
            const stepWait = this.step();
            await this.frame.tab.keyboard.insertText(chunks[i]!, {
              ...stepWait,
              guard: fillGuard,
            });
            insertedChars += Array.from(chunks[i]!).length;
            if (i < chunks.length - 1) {
              const waitAfter = this.step();
              let pause = Math.round(minDelay + rand() * (maxDelay - minDelay));
              if (waitAfter.timeout !== undefined && Number.isFinite(waitAfter.timeout)) {
                pause = Math.min(pause, Math.max(0, waitAfter.timeout));
              }
              if (pause > 0) {
                if (activeAction) await activeAction.pace(pause);
                else await delay(pause, waitAfter.signal ?? input.signal);
              }
            }
          }
        });
      };
      if (mode === 'shortcut') {
        const clearGuard = async (checkpoint: InputCheckpoint) => {
          fillGuard();
          if (checkpoint.type === 'keyDown' || checkpoint.type === 'char') {
            await this.assertFocused(resolvedToChild, 'Fill target lost focus before clearing');
            fillGuard();
          }
        };
        await this.clearWithShortcut({ ...this.step(), guard: clearGuard });
        if (text !== '') {
          await checkFocus();
          await insertContent();
        }
        if (input.signal?.aborted) throw abortReason(input.signal);
        return;
      }
      await checkFocus();
      if (text === '') {
        if (hadSelection) {
          await this.frame.tab.keyboard.press('Backspace', {
            ...this.step(),
            guard: fillGuard,
          });
        }
      } else {
        await insertContent();
      }
      if (input.signal?.aborted) throw abortReason(input.signal);
    });
  }
  /**
   * Types at the current caret/selection one grapheme at a time. With replace: true it first
   * selects the whole value, as fill() does, so the typed text replaces it; an empty text then
   * deletes the value with Backspace.
   */
  async type(text: string | string[], options: TypeOptions = {}): Promise<InputReport> {
    const { replace, clearStrategy = 'auto', requireResolvedChildIdentity, ...input } = options;
    const {
      guard: _guard,
      onFirstDispatch: _onFirstDispatch,
      timeout: _timeout,
      signal: _signal,
      commandTimeout: _commandTimeout,
      cleanupTimeout: _cleanupTimeout,
      ...keyboardTypeExtra
    } = input;
    if (!['auto', 'dom', 'shortcut'].includes(clearStrategy))
      throw new TypeError('Invalid clearStrategy');
    return this.input('type', input, async () => {
      this.lastEditableWasProxy = false;
      this.lastEditableChildTarget = undefined;
      if (input.signal?.aborted) throw abortReason(input.signal);
      this.assertValid();
      const {
        mode,
        hadSelection: selected,
        resolvedToChild,
      } = await this.prepareEditable(
        'type',
        replace === true,
        clearStrategy,
        requireResolvedChildIdentity === true,
      );
      const typeGuard = async (checkpoint: InputCheckpoint) => {
        this.assertValid();
        if (!['keyDown', 'char', 'text'].includes(checkpoint.type)) return;
        await this.assertFocused(
          resolvedToChild,
          'Typing target lost focus; no further text inserted',
        );
        this.assertValid();
      };
      const pressOptions = (): InputOptions => ({ ...this.step(), guard: typeGuard });
      const typeOptions = (): KeyboardTypeOptions => ({
        ...keyboardTypeExtra,
        ...this.step(),
        guard: typeGuard,
      });
      const isEmpty = (typeof text === 'string' ? text : text.join('')) === '';
      if (mode === 'shortcut') {
        await this.clearWithShortcut(pressOptions());
        if (isEmpty) return this.frame.tab.keyboard.type('', typeOptions());
      } else if (selected && isEmpty) {
        await this.frame.tab.keyboard.press('Backspace', pressOptions());
      }
      return this.frame.tab.keyboard.type(text, typeOptions());
    });
  }
  async select(values: string | string[], options: InputOptions = {}): Promise<string[]> {
    const step = budget(options, 'Selecting options');
    const wait = step();
    let acquired!: () => void;
    let abandoned = false;
    const entered = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const work = this.frame.tab.withInput(async () => {
      if (abandoned) return [];
      acquired();
      step();
      const requested = Array.isArray(values) ? values : [values];
      const human = this.frame.tab.inputBehavior.policy.mode === 'human';
      this.lastSelectNoOp = false;
      const selectInPage = (
        el: HTMLElement,
        { requested: req, human: isHuman }: { requested: string[]; human: boolean },
      ) => {
        if (!(el instanceof HTMLSelectElement)) {
          const role = el.getAttribute?.('role')?.trim().toLowerCase();
          if (role === 'combobox' || role === 'listbox') {
            return {
              ok: false as const,
              error: `select() requires a native <select> element (target has role="${role}"; click the combobox and then click the desired option instead)`,
            };
          }
          return { ok: false as const, error: 'select() requires a select element' };
        }
        if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true')
          return { ok: false as const, error: 'select() target is disabled' };
        const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
        const optionsList = Array.from(el.options);
        const matchedIndices = new Set<number>();
        const missing: string[] = [];
        for (const item of req) {
          let found = optionsList.findIndex((o) => o.value === item);
          if (found < 0) {
            const targetLabel = norm(item);
            found = optionsList.findIndex(
              (o) =>
                norm(o.label ?? '') === targetLabel || norm(o.textContent ?? '') === targetLabel,
            );
          }
          if (found < 0) missing.push(item);
          else if (optionsList[found]!.matches(':disabled'))
            return { ok: false as const, error: `Option "${item}" is disabled` };
          else matchedIndices.add(found);
        }
        if (missing.length > 0) {
          const available = optionsList
            .slice(0, 12)
            .map((o) => JSON.stringify(o.value || norm(o.label || o.textContent || '')))
            .join(', ');
          return {
            ok: false as const,
            error: `select() option not found: ${missing.map((m) => JSON.stringify(m)).join(', ')}${available ? ` (available: ${available})` : ''}`,
          };
        }
        // In human mode on single-select with 1 target option, navigate with real keyboard
        // arrows, counting only enabled options (Chromium skips disabled options on Arrow keys).
        if (isHuman && !el.multiple && matchedIndices.size === 1) {
          const targetIndex = [...matchedIndices][0]!;
          const currentIndex = el.selectedIndex;
          if (currentIndex === targetIndex) {
            return {
              ok: true as const,
              mode: 'done' as const,
              changed: false as const,
              values: Array.from(el.selectedOptions, (option) => option.value),
            };
          }
          if (currentIndex >= 0) {
            const dir = targetIndex > currentIndex ? 1 : -1;
            let enabledSteps = 0;
            for (
              let k = currentIndex + dir;
              dir > 0 ? k <= targetIndex : k >= targetIndex;
              k += dir
            ) {
              if (!optionsList[k]?.matches(':disabled')) enabledSteps++;
            }
            if (enabledSteps > 0 && enabledSteps <= 30) {
              el.focus();
              if ((el.getRootNode() as Document | ShadowRoot).activeElement === el) {
                return {
                  ok: true as const,
                  mode: 'keyboard' as const,
                  delta: dir * enabledSteps,
                  targetIndex,
                  targetValue: optionsList[targetIndex]!.value,
                };
              }
            }
          }
        }
        for (let i = 0; i < optionsList.length; i++) {
          optionsList[i]!.selected = matchedIndices.has(i);
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          ok: true as const,
          mode: 'done' as const,
          changed: true as const,
          values: Array.from(el.selectedOptions, (option) => option.value),
        };
      };
      // Re-verify the guard (including logical frame uniqueness) and capture the commit baseline
      // AFTER acquiring the input lock and resolving the node, right before the mutating selection RPC.
      const inspected = await operation.run(step, () =>
        this.evaluateDeclaration<
          ReturnType<typeof selectInPage>,
          { requested: string[]; human: boolean }
        >(
          selectInPage.toString(),
          { requested, human },
          { world: 'isolated' },
          async () => {
            await options.guard?.({ type: 'step', phase: 'before' });
            this.assertValid();
          },
          options.onFirstDispatch ? () => options.onFirstDispatch?.() : undefined,
        ),
      );
      if (!inspected.ok) {
        this.lastSelectNoOp = true;
        throw new ActionabilityError(inspected.error);
      }
      if (inspected.mode === 'keyboard') {
        const key = inspected.delta > 0 ? 'ArrowDown' : 'ArrowUp';
        const stepsCount = Math.abs(inspected.delta);
        let keyboardRearmed = false;
        for (let i = 0; i < stepsCount; i++) {
          await this.frame.tab.keyboard.press(key, {
            ...options,
            ...step(),
            onFirstDispatch: options.onFirstDispatch
              ? () => {
                  if (!keyboardRearmed) {
                    keyboardRearmed = true;
                    options.onFirstDispatch?.(true);
                  }
                }
              : undefined,
            guard: async (checkpoint) => {
              this.assertValid();
              // Re-verify focus on every keyDown before invoking the caller guard once so a
              // sibling control taking focus stops keyboard selection and skips DOM fallback.
              if (checkpoint.type === 'keyDown') {
                await this.assertFocused(
                  false,
                  'Select target lost focus before keyboard selection',
                );
                this.assertValid();
              }
              await options.guard?.(checkpoint);
              this.assertValid();
            },
          });
        }
        const applyFallbackSelect = (
          el: HTMLElement,
          { targetValue, targetIndex }: { targetValue: string; targetIndex: number },
        ) => {
          if (!(el instanceof HTMLSelectElement)) return undefined;
          const option = el.options[targetIndex];
          if (
            !option ||
            option.value !== targetValue ||
            option.matches(':disabled') ||
            el.matches(':disabled')
          )
            return undefined;
          if (el.selectedIndex !== targetIndex) {
            option.selected = true;
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return Array.from(el.selectedOptions, (option) => option.value);
        };
        const verified = await operation.run(step, () =>
          this.evaluateDeclaration<
            string[] | undefined,
            { targetValue: string; targetIndex: number }
          >(
            applyFallbackSelect.toString(),
            { targetValue: inspected.targetValue, targetIndex: inspected.targetIndex },
            { world: 'isolated' },
            async () => {
              await options.guard?.({ type: 'step', phase: 'before' });
              this.assertValid();
            },
          ),
        );
        if (!verified)
          throw new ActionabilityError('Requested select option changed or became disabled');
        return verified;
      }
      if (inspected.changed === false) this.lastSelectNoOp = true;
      return inspected.values;
    });
    // Bound lock acquisition separately so an in-flight input retains its own cleanup and error report.
    try {
      await bounded(Promise.race([entered, work]), wait, 'Selecting options');
    } catch (error) {
      abandoned = true;
      work.catch(() => {});
      throw error;
    }
    return work;
  }
  /**
   * Drags this element to another `Element` or viewport `{ x, y }` coordinate. Supports pointer
   * dragging (`mode: 'pointer'`), explicit HTML5 drag-and-drop (`mode: 'html5'`), or `'auto'`
   * (default, intercepting HTML5 `dragstart` when triggered and completing via `Input.dispatchDragEvent`).
   */
  async dragTo(
    target: Element | Point,
    options: DragOptions = {},
  ): Promise<{ from: Point; to: Point; html5: boolean }> {
    const { mode = 'auto', steps, ...input } = options;
    if (!['auto', 'pointer', 'html5'].includes(mode)) throw new TypeError('Invalid drag mode');
    return this.input('drag', input, async () => {
      const tab = this.frame.tab;
      const from = await this.clickablePoint(this.step());
      const to =
        target instanceof Element
          ? await target.clickablePoint(this.step())
          : { x: target.x, y: target.y };
      if (mode === 'pointer') {
        await tab.mouse.drag(from, to, steps, this.step());
        return { from, to, html5: false };
      }
      let interceptedData: Protocol.Input.DragData | undefined;
      let interceptEnabled = false;
      const offIntercept = tab.session.on('Input.dragIntercepted', (event) => {
        interceptedData = event.data;
      });
      try {
        try {
          await this.send(tab.session, 'Input.setInterceptDrags', { enabled: true });
          interceptEnabled = true;
        } catch (error) {
          if (!(error instanceof ProtocolError && error.code === -32601)) throw error;
          if (mode === 'html5') interceptEnabled = false;
        }
        if (interceptEnabled) {
          await tab.mouse.move(from.x, from.y, {
            ...this.step(),
            guard: () => {
              this.assertValid();
            },
          });
          await tab.mouse.down('left', this.step());
          try {
            const midX = from.x + (to.x - from.x) * 0.35;
            const midY = from.y + (to.y - from.y) * 0.35;
            await tab.mouse.move(midX, midY, this.step());
            if (!interceptedData && mode === 'auto') {
              if (steps !== undefined && steps > 1 && tab.inputBehavior.policy.mode !== 'human') {
                for (let i = 1; i <= steps; i++) {
                  await tab.mouse.move(
                    midX + ((to.x - midX) * i) / steps,
                    midY + ((to.y - midY) * i) / steps,
                    this.step(),
                  );
                }
              } else {
                await tab.mouse.move(to.x, to.y, this.step());
              }
            }
          } finally {
            await tab.mouse.up({ timeout: 2000 }).catch(() => {});
          }
        } else if (mode === 'auto') {
          await tab.mouse.drag(from, to, steps, this.step());
          return { from, to, html5: false };
        }
        if (interceptedData || mode === 'html5') {
          const dragData: Protocol.Input.DragData = interceptedData ?? {
            items: [{ mimeType: 'text/plain', data: '' }],
            dragOperationsMask: 19,
          };
          let dropped = false;
          let dragDispatched = false;
          const assertDragTargets = async () => {
            await input.guard?.({ type: 'step', phase: 'before' });
            this.assertValid();
            if (target instanceof Element) target.assertValid();
          };
          try {
            await assertDragTargets();
            await this.sendObserved(
              tab.session,
              'Input.dispatchDragEvent',
              () => {
                dragDispatched = true;
                input.onFirstDispatch?.();
              },
              {
                type: 'dragEnter',
                x: to.x,
                y: to.y,
                data: dragData,
              },
            );
            await assertDragTargets();
            await this.send(tab.session, 'Input.dispatchDragEvent', {
              type: 'dragOver',
              x: to.x,
              y: to.y,
              data: dragData,
            });
            await assertDragTargets();
            await this.send(tab.session, 'Input.dispatchDragEvent', {
              type: 'drop',
              x: to.x,
              y: to.y,
              data: dragData,
            });
            dropped = true;
          } finally {
            if (!dropped && (dragDispatched || interceptedData)) {
              await tab.session
                .sendWith(
                  'Input.dispatchDragEvent',
                  { timeout: 1000 },
                  { type: 'dragCancel', x: to.x, y: to.y, data: dragData },
                )
                .catch(() => {});
            }
          }
          return { from, to, html5: true };
        }
        return { from, to, html5: false };
      } finally {
        offIntercept();
        if (interceptEnabled) {
          await tab.session
            .sendWith('Input.setInterceptDrags', { timeout: 1000 }, { enabled: false })
            .catch(() => {});
        }
      }
    });
  }
}
