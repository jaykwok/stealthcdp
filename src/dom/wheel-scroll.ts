import type { Protocol } from 'devtools-protocol';
import { ProtocolError, StaleElementError } from '../errors.ts';
import type { InputCheckpoint } from '../input/behavior.ts';
import type { Frame } from '../page/frames.ts';
import {
  decodeRemoteValue,
  resolveBackendNode,
  throwEvaluationException,
  type ReleaseGroupRef,
  type ResolveNodeSend,
} from '../page/runtime.ts';
import type { Command, Params, Result, Session } from '../protocol/connection.ts';
import { isNodeGone } from '../protocol/errors.ts';
import { delay, type WaitOptions } from '../utils.ts';
import { waitForFrameInPage } from './browser-runtime.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  discoverFrameClosedShadowRoots,
  type ClosedShadowRootEntry,
} from './closed-shadow.ts';
import type { Point } from './geometry.ts';
import {
  decodeAttributes,
  isOpaqueFrameHostTag,
  isWheelMutableTag,
  SCROLL_GEOMETRY_HELPERS_BODY,
} from './hit-test.ts';

/** How long human-mode scrolling wheels toward an element before Chrome finishes. */
const WHEEL_INTO_VIEW = 3000;

const READ_WHEEL_BOX_DECLARATION = `function(...__scdp_a){if(!this.isConnected)return null;const __scdp_start=0;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}${SCROLL_GEOMETRY_HELPERS_BODY}const el=this;const r=el.getBoundingClientRect();const doc=el.ownerDocument||document;const scrollingEl=doc.scrollingElement||doc.documentElement||doc.body;const isViewportProp=n=>n===scrollingEl||__scdp_isViewportPropagated(n,doc);let scrollEl=null;let canScrollX=false,canScrollY=false;let escapingFixed=getComputedStyle(el).position==='fixed';for(let n=__scdp_composedParent(el);n;n=__scdp_composedParent(n)){if(n.nodeType!==1)continue;const s=getComputedStyle(n);if(escapingFixed){if(!__scdp_isFixedContainingBlock(s))continue;escapingFixed=false;}if(!isViewportProp(n)){const ox=s.overflowX||s.overflow||'visible';const oy=s.overflowY||s.overflow||'visible';const sx=__scdp_scrollOverflow(ox)&&n.scrollWidth>n.clientWidth+1;const sy=__scdp_scrollOverflow(oy)&&n.scrollHeight>n.clientHeight+1;if(sx||sy){scrollEl=n;canScrollX=sx;canScrollY=sy;break;}}if(s.position==='fixed')escapingFixed=true;}if(!scrollEl&&scrollingEl){const hs=doc.documentElement?getComputedStyle(doc.documentElement):null;const bs=doc.body?getComputedStyle(doc.body):null;const hox=hs?(hs.overflowX||hs.overflow||'visible'):'visible';const hoy=hs?(hs.overflowY||hs.overflow||'visible'):'visible';const dox=hox==='visible'&&bs?(bs.overflowX||bs.overflow||'visible'):hox;const doy=hoy==='visible'&&bs?(bs.overflowY||bs.overflow||'visible'):hoy;const rw=scrollingEl.clientWidth>0?scrollingEl.clientWidth:innerWidth;const rh=scrollingEl.clientHeight>0?scrollingEl.clientHeight:innerHeight;canScrollX=dox!=='hidden'&&dox!=='clip'&&scrollingEl.scrollWidth>rw+1;canScrollY=doy!=='hidden'&&doy!=='clip'&&scrollingEl.scrollHeight>rh+1;}let left=0,top=0,right=innerWidth,bottom=innerHeight;if(scrollEl){const cr=scrollEl.getBoundingClientRect();left=Math.max(0,cr.left+(scrollEl.clientLeft||0));top=Math.max(0,cr.top+(scrollEl.clientTop||0));right=Math.min(innerWidth,cr.left+(scrollEl.clientLeft||0)+(scrollEl.clientWidth>0?scrollEl.clientWidth:cr.width));bottom=Math.min(innerHeight,cr.top+(scrollEl.clientTop||0)+(scrollEl.clientHeight>0?scrollEl.clientHeight:cr.height));let clipEscaping=getComputedStyle(scrollEl).position==='fixed';for(let n=__scdp_composedParent(scrollEl);n;n=__scdp_composedParent(n)){if(n.nodeType!==1||isViewportProp(n))continue;const s=getComputedStyle(n);if(clipEscaping){if(!__scdp_isFixedContainingBlock(s))continue;clipEscaping=false;}const ox=s.overflowX||s.overflow||'visible';const oy=s.overflowY||s.overflow||'visible';if(__scdp_clipOverflow(ox)||__scdp_clipOverflow(oy)){const nr=n.getBoundingClientRect();if(__scdp_clipOverflow(ox)){left=Math.max(left,nr.left+(n.clientLeft||0));right=Math.min(right,nr.left+(n.clientLeft||0)+(n.clientWidth>0?n.clientWidth:nr.width));}if(__scdp_clipOverflow(oy)){top=Math.max(top,nr.top+(n.clientTop||0));bottom=Math.min(bottom,nr.top+(n.clientTop||0)+(n.clientHeight>0?n.clientHeight:nr.height));}}if(s.position==='fixed')clipEscaping=true;}}const scrollerClippedOut=Boolean(scrollEl&&(right<=left||bottom<=top));return {x:r.left+r.width/2,y:r.top+r.height/2,w: innerWidth,h: innerHeight,hasBox:r.width>0||r.height>0||el.getClientRects().length>0,canScrollX,canScrollY,scrollerClippedOut,scrollArea:right>left&&bottom>top?{x:left,y:top,w:right-left,h:bottom-top}:{x:0,y:0,w:innerWidth,h:innerHeight}};}`;
const CHECK_WHEEL_TARGET_SAFE_DECLARATION = `function(...__scdp_a){const hit=__scdp_a[0],dx=__scdp_a[1],dy=__scdp_a[2];const __scdp_start=3;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}${SCROLL_GEOMETRY_HELPERS_BODY}if(!this.isConnected||!hit||!hit.isConnected)return false;const doc=this.ownerDocument||document;const root=doc.scrollingElement||doc.documentElement||doc.body;const canScrollAxis=(el,delta,horizontal)=>{if(!delta)return false;if(el===root){const hs=doc.documentElement?getComputedStyle(doc.documentElement):null;const bs=doc.body?getComputedStyle(doc.body):null;const ho=hs?(horizontal?(hs.overflowX||hs.overflow||'visible'):(hs.overflowY||hs.overflow||'visible')):'visible';const o=ho==='visible'&&bs?(horizontal?(bs.overflowX||bs.overflow||'visible'):(bs.overflowY||bs.overflow||'visible')):ho;if(o==='hidden'||o==='clip')return false;const vw=el.clientWidth>0?el.clientWidth:innerWidth;const vh=el.clientHeight>0?el.clientHeight:innerHeight;return horizontal?(el.scrollWidth>vw+1):(el.scrollHeight>vh+1);}const s=getComputedStyle(el);const o=horizontal?(s.overflowX||s.overflow||"visible"):(s.overflowY||s.overflow||"visible");if(!__scdp_scrollOverflow(o))return false;const max=horizontal?(el.scrollWidth-el.clientWidth):(el.scrollHeight-el.clientHeight);if(max<=1)return false;const pos=horizontal?el.scrollLeft:el.scrollTop;return delta>0?(pos<max-1):(pos>1);};const scrollerFor=(start,initialEscaping)=>{let escaping=initialEscaping;for(let n=start;n;n=__scdp_composedParent(n)){if(n.nodeType!==1)continue;const s=getComputedStyle(n);if(escaping){if(!__scdp_isFixedContainingBlock(s))continue;escaping=false;}if(n===root)return root;if(canScrollAxis(n,dx,true)||canScrollAxis(n,dy,false))return n;if(s.position==="fixed")escaping=true;}return root;};const targetScroller=scrollerFor(__scdp_composedParent(this),getComputedStyle(this).position==="fixed");const hitStart=hit.nodeType===1?hit:__scdp_composedParent(hit);const hitScroller=scrollerFor(hitStart,false);return hitScroller===targetScroller;}`;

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

/** @internal */
export interface WheelScrollHost {
  readonly frame: Frame;
  readonly session: Session;
  step(): WaitOptions;
  operationWait(): WaitOptions;
  activeGroup(name: string): ReleaseGroupRef | undefined;
  send<M extends Command>(session: Session, method: M, ...params: Params<M>): Promise<Result<M>>;
  sendResolve(session: Session): ResolveNodeSend;
  withIsolatedObject<T>(
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected?: boolean,
  ): Promise<T>;
  resolveClosedShadowIds(
    contextId: number,
    group: string,
    entries: readonly ClosedShadowRootEntry[],
  ): Promise<Protocol.Runtime.RemoteObjectId[]>;
  hitTest(
    session: Session,
    point: Point,
    preFetchedMetrics?: Protocol.Page.GetLayoutMetricsResponse,
  ): Promise<Protocol.DOM.GetNodeForLocationResponse | undefined>;
  readViewportMetrics(fallback: { w: number; h: number }): Promise<{
    metrics: Protocol.Page.GetLayoutMetricsResponse;
    vw: number;
    vh: number;
  }>;
}

async function discoverClosedShadowForWheel(
  host: WheelScrollHost,
): Promise<readonly ClosedShadowRootEntry[]> {
  return host.withIsolatedObject((objectId, group) =>
    discoverFrameClosedShadowRoots(
      (method, ...params) => host.send(host.session, method, ...params),
      { objectId, objectGroup: group },
      { includeOpen: false, ignoreUnsupported: true },
    ),
  );
}

async function waitForFrameBeforeNextNotch(host: WheelScrollHost, until: number): Promise<boolean> {
  const left = until - performance.now();
  if (left <= 0) return false;
  // Wait two animation frames (bounded by rafTimeoutMs) so compositor-queued wheel scrolls commit
  // to the main thread and dispatch scroll listeners (e.g. dynamic modals) before re-probing.
  const rafTimeoutMs = Math.min(150, Math.max(1, Math.floor(left)));
  const hiddenDelayMs = Math.min(16, rafTimeoutMs);
  try {
    return await host.withIsolatedObject(async (objectId) => {
      const res = await host.send(host.session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(arg){if(!this.isConnected)return false;return (${waitForFrameInPage.toString()})(arg).then(function(){return true;});}`,
        arguments: [{ value: { frames: 2, rafTimeoutMs, hiddenDelayMs } }],
        awaitPromise: true,
        returnByValue: true,
      });
      throwEvaluationException(res, host.session);
      return res.result.value !== false;
    }, false);
  } catch (error) {
    if (error instanceof StaleElementError) return false;
    throw error;
  }
}

async function readWheelBox(
  host: WheelScrollHost,
  closedEntries: readonly ClosedShadowRootEntry[],
): Promise<WheelBox> {
  return host.withIsolatedObject(async (objectId, group, contextId) => {
    const shadowIds = closedEntries.length
      ? await host.resolveClosedShadowIds(contextId, group, closedEntries)
      : [];
    const res = await host.send(host.session, 'Runtime.callFunctionOn', {
      objectId,
      objectGroup: group,
      functionDeclaration: READ_WHEEL_BOX_DECLARATION,
      arguments: shadowIds.map((id) => ({ objectId: id })),
      returnByValue: true,
    });
    throwEvaluationException(res);
    const val = decodeRemoteValue(res.result) as WheelBox | null | undefined;
    if (!val) throw new StaleElementError('Node is disconnected', { reason: 'node-detached' });
    return val;
  }, false);
}

async function checkWheelTargetSafe(
  host: WheelScrollHost,
  hitBackendNodeId: Protocol.DOM.BackendNodeId,
  dx: number,
  dy: number,
  closedEntries: readonly ClosedShadowRootEntry[],
): Promise<boolean> {
  return host.withIsolatedObject(async (objectId, group, contextId) => {
    const [hitObjectId, shadowIds] = await Promise.all([
      resolveBackendNode(host.sendResolve(host.session), hitBackendNodeId, {
        session: host.session,
        wait: host.operationWait(),
        group: host.activeGroup(group),
        objectGroup: group,
        executionContextId: contextId,
      }),
      host.resolveClosedShadowIds(contextId, group, closedEntries),
    ]);
    if (!hitObjectId) return false;
    const res = await host.send(host.session, 'Runtime.callFunctionOn', {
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
    throwEvaluationException(res);
    return res.result.value === true;
  }, false);
}

async function probeWheelPoint(
  host: WheelScrollHost,
  pt: Point,
  dx: number,
  dy: number,
  metrics: Protocol.Page.GetLayoutMetricsResponse,
  vw: number,
  vh: number,
  closedEntries: readonly ClosedShadowRootEntry[],
): Promise<'safe' | 'unsafe' | 'unsupported'> {
  if (pt.x < 0 || pt.y < 0 || pt.x >= vw || pt.y >= vh) return 'unsafe';
  const tab = host.frame.tab;
  let hit: Protocol.DOM.GetNodeForLocationResponse | undefined;
  try {
    hit = await host.hitTest(tab.session, pt, metrics);
  } catch (error) {
    if (error instanceof ProtocolError && error.code === -32601) return 'unsupported';
    throw error;
  }
  if (!hit || hit.frameId !== host.frame.id) return 'unsafe';
  let node: Protocol.DOM.Node;
  try {
    ({ node } = await host.send(tab.session, 'DOM.describeNode', {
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
  const compatible = await checkWheelTargetSafe(host, hit.backendNodeId, dx, dy, closedEntries);
  return compatible ? 'safe' : 'unsafe';
}

async function ensureSafeWheelAnchor(
  host: WheelScrollHost,
  dx: number,
  dy: number,
  area: { x: number; y: number; w: number; h: number },
  viewport: { w: number; h: number },
  until: number,
  closedEntries: readonly ClosedShadowRootEntry[],
): Promise<'safe' | 'unsafe' | 'unsupported'> {
  const tab = host.frame.tab;
  const { metrics, vw, vh } = await host.readViewportMetrics(viewport);
  const probePoint = (pt: Point) =>
    probeWheelPoint(host, pt, dx, dy, metrics, vw, vh, closedEntries);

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
      await tab.mouse.move(candidate.x, candidate.y, host.step());
      return 'safe';
    }
  }
  return 'unsafe';
}

/** @internal */
export async function wheelIntoView(
  host: WheelScrollHost,
  beforeDispatch?: () => void,
  onSent?: () => void,
): Promise<void> {
  const tab = host.frame.tab;
  const random = () => tab.inputBehavior.random();
  let closedEntries = await discoverClosedShadowForWheel(host);
  const offset = (center: number, extent: number) =>
    center >= extent * 0.08 && center <= extent * 0.92
      ? 0
      : Math.max(-2 * extent, Math.min(2 * extent, center - extent * (0.3 + 0.3 * random())));
  let current = await readWheelBox(host, closedEntries);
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
      const verdict = await ensureSafeWheelAnchor(
        host,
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
      ...host.step(),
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
              const alive = await waitForFrameBeforeNextNotch(host, until);
              if (!alive) {
                notchStoppedUnsafe = true;
                return false;
              }
              await ctx.pace();
              if (performance.now() >= until) return false;
              // Refresh closed shadow roots after commit + inter-notch pause so overlays that
              // dynamically call attachShadow({ mode: 'closed' }) on scroll are seen immediately.
              try {
                closedEntries = await discoverClosedShadowForWheel(host);
              } catch (error) {
                if (error instanceof StaleElementError) {
                  notchStoppedUnsafe = true;
                  return false;
                }
                throw error;
              }
              const { metrics, vw, vh } = await host.readViewportMetrics(current);
              const pos = tab.mouse.position;
              const verdict = await probeWheelPoint(
                host,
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
      const { timeout = Infinity, signal } = host.step();
      await delay(Math.min(40 + 60 * random(), timeout + 1), signal);
    }
    if (!probeUnsupported) closedEntries = await discoverClosedShadowForWheel(host);
    const next = await readWheelBox(host, closedEntries);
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
