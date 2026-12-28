import { Element } from '../../dom/element.ts';
import { hitTestPoint, inspectScrollContext } from '../../dom/hit-test.ts';
import { ActionabilityError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { waitForFrame } from '../../page/wait-for-frame.ts';
import type { WaitOptions } from '../../utils.ts';
import { hitsFrameOwners, scrollClipOrigins } from '../geometry.ts';
import { captureDocumentPin } from '../targets.ts';
import type { StepResult, StepRuntimeContext } from './context.ts';
import { scrollReceipt, type ExecutableStep, type ScrollMetrics } from './schema.ts';

async function readDocumentScrollMetrics(
  tab: Tab,
  wait: WaitOptions,
): Promise<ScrollMetrics | undefined> {
  try {
    const metrics = await tab.mainFrame.session.sendWith('Page.getLayoutMetrics', wait);
    const v = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
    const c = metrics.cssContentSize;
    if (!v || !c) return undefined;
    return {
      scrollLeft: v.pageX,
      scrollTop: v.pageY,
      scrollWidth: c.width,
      scrollHeight: c.height,
      clientWidth: v.clientWidth,
      clientHeight: v.clientHeight,
    };
  } catch {
    return undefined;
  }
}

function computeScrollDelta(
  step: Extract<ExecutableStep, { action: 'scroll' }>,
  before: ScrollMetrics | undefined,
  useDefaultViewport: boolean,
): { dx: number; dy: number } {
  const rawDx = step.deltaX ?? 0;
  const rawDy = step.deltaY ?? 0;
  const hasDeltas = rawDx !== 0 || rawDy !== 0;
  if (step.to === 'top') return { dx: rawDx, dy: -Math.max(1, before?.scrollHeight ?? 10_000) };
  if (step.to === 'bottom') return { dx: rawDx, dy: Math.max(1, before?.scrollHeight ?? 10_000) };
  if (step.direction) {
    const pages = step.pages ?? 0.8;
    const clientH = useDefaultViewport ? before?.clientHeight || 600 : (before?.clientHeight ?? 0);
    const clientW = useDefaultViewport ? before?.clientWidth || 800 : (before?.clientWidth ?? 0);
    const stepY = step.amount ?? Math.max(1, Math.round(clientH * pages));
    const stepX = step.amount ?? Math.max(1, Math.round(clientW * pages));
    return {
      dx: step.direction === 'right' ? stepX : step.direction === 'left' ? -stepX : 0,
      dy: step.direction === 'down' ? stepY : step.direction === 'up' ? -stepY : 0,
    };
  }
  if (step.amount !== undefined && !hasDeltas) return { dx: rawDx, dy: step.amount };
  return { dx: rawDx, dy: rawDy };
}

/** @internal */
export async function executeScrollStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'scroll' }>,
): Promise<StepResult> {
  const { tab } = ctx;
  const rawDx = step.deltaX ?? 0;
  const rawDy = step.deltaY ?? 0;
  const hasDeltas = rawDx !== 0 || rawDy !== 0;

  const resolved = step.ref ? await ctx.resolveRefWithCandidates(step.ref) : undefined;
  const pins = resolved ? ctx.pinsFor(resolved) : [captureDocumentPin(tab.mainFrame)];
  await ctx.guard(resolved ? { element: resolved.element } : undefined);
  resolved?.element.assertValid();
  ctx.assertPins(pins);

  const stepBudget = ctx.nextWait;
  const onlyIntoView =
    step.to === 'intoView' ||
    (Boolean(resolved) &&
      !step.direction &&
      !hasDeltas &&
      step.amount === undefined &&
      step.to === undefined);
  if (onlyIntoView) {
    if (!resolved) throw new TypeError('scroll to="intoView" requires ref');
    await ctx.withBoundedInput('Scrolling into view', async () => {
      await ctx.activateWithPins(...pins);
      await resolved.element.scrollIntoView({
        ...stepBudget(),
        beforeDispatch: () => ctx.assertPins(pins),
        onSent: ctx.captureBaselineNow,
      });
    });
    if (!ctx.baselineCaptured) {
      ctx.recordNoOp('Preceding scroll step did not dispatch scroll commands');
    }
    return {
      receipt: {
        action: 'scroll',
        scrolledTo: step.ref,
        scrolledIntoView: true,
      },
      preferredFrame: resolved.element.frame,
    };
  }

  const inspectContainer = (
    targetSession: Tab['session'],
    backendNodeId: number,
    frameId: string,
  ) =>
    inspectScrollContext(
      targetSession,
      { backendNodeId, frameId },
      { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
    )
      .then((res) => res.scrollContainer)
      .catch(() => undefined);

  let frame: Frame;
  let targetSession: Tab['session'];
  let waitFrameId: string;
  let scrollerNodeId: number | undefined;
  let opaqueHit = false;
  let before: ScrollMetrics | undefined;
  let readAfter: () => Promise<ScrollMetrics | undefined>;
  let dispatchWheel: (dx: number, dy: number) => Promise<unknown>;
  const baseReceipt: Record<string, unknown> = resolved
    ? { action: 'scroll', ref: step.ref }
    : { action: 'scroll' };
  const preferredFrame = resolved?.element.frame ?? tab.mainFrame;

  if (resolved) {
    const element = resolved.element;
    const wantY =
      step.direction === 'up' ||
      step.direction === 'down' ||
      step.to === 'top' ||
      step.to === 'bottom' ||
      (rawDy !== 0 && rawDx === 0);
    const wantX =
      step.direction === 'left' || step.direction === 'right' || (rawDx !== 0 && rawDy === 0);
    let scrollCtx = await inspectScrollContext(
      element.session,
      { backendNodeId: element.backendNodeId, frameId: element.frame.id },
      { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
    );
    for (let hops = 0; hops < 8 && !scrollCtx.scrollContainer.isDocument; hops++) {
      const sc = scrollCtx.scrollContainer;
      const axisMismatch =
        (wantY && !wantX && !sc.canScrollY && sc.canScrollX) ||
        (wantX && !wantY && !sc.canScrollX && sc.canScrollY);
      if (!axisMismatch || sc.backendNodeId === undefined) break;
      scrollCtx = await inspectScrollContext(
        element.session,
        { backendNodeId: sc.backendNodeId, frameId: scrollCtx.frameId },
        { includeSelf: false, includeClosedShadow: true, ...stepBudget() },
      );
    }
    const clip = scrollCtx.containerViewportClip;
    if (clip.width <= 0 || clip.height <= 0) {
      throw new ActionabilityError(
        'Scroll container is outside the viewport; scroll it into view first with browser_act({ steps: [{ action: "scroll", ref }] })',
      );
    }
    frame = tab.frames.find((f) => f.id === scrollCtx.frameId) ?? element.frame;
    targetSession = frame.session;
    waitFrameId = scrollCtx.frameId;
    scrollerNodeId = scrollCtx.scrollContainer.backendNodeId;
    before = scrollCtx.scrollContainer;
    const targetNodeId = scrollerNodeId ?? element.backendNodeId;
    readAfter = () => inspectContainer(element.session, targetNodeId, scrollCtx.frameId);
    dispatchWheel = async (dx, dy) => {
      const { sessionOffset, tabOffset } = await scrollClipOrigins(
        element.frame,
        scrollCtx,
        stepBudget,
      );
      const candidates: Array<[number, number]> = [
        [0.5, 0.5],
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75],
      ];
      let anchor: { x: number; y: number } | undefined;
      for (const [rx, ry] of candidates) {
        const lx = clip.x + clip.width * rx;
        const ly = clip.y + clip.height * ry;
        const hit = await hitTestPoint(
          element.session,
          sessionOffset.x + lx,
          sessionOffset.y + ly,
          {
            includeScrollContext: true,
            includeClosedShadow: true,
            ...stepBudget(),
          },
        );
        if (!hit || hit.opaqueHost || hit.wheelMutable || hit.frameId !== scrollCtx.frameId)
          continue;
        if (
          scrollerNodeId !== undefined &&
          hit.scrollContext?.scrollContainer.backendNodeId !== scrollerNodeId
        )
          continue;
        const point = { x: tabOffset.x + lx, y: tabOffset.y + ly };
        if (!(await hitsFrameOwners(element.frame, point, stepBudget))) continue;
        anchor = point;
        break;
      }
      if (!anchor) {
        throw new ActionabilityError(
          'No unobstructed wheel anchor found inside the scroll container',
        );
      }
      return ctx.withBoundedInput('Scrolling container', async () => {
        await ctx.activateWithPins(...pins);
        await tab.mouse.move(anchor.x, anchor.y, {
          ...stepBudget(),
          guard: () => ctx.assertPins(pins),
        });
        ctx.assertPins(pins);
        return tab.mouse.wheel(dx, dy, {
          ...stepBudget(),
          onFirstDispatch: ctx.captureBaselineNow,
          guard: async (checkpoint) => {
            if (checkpoint.type === 'wheel') {
              element.assertValid();
              if (!(await hitsFrameOwners(element.frame, checkpoint, stepBudget)))
                throw new ActionabilityError('Frame was obscured before wheel dispatch');
              ctx.assertPins(pins);
            } else if (checkpoint.type === 'step' && checkpoint.phase === 'before') {
              element.assertValid();
              ctx.assertPins(pins);
            }
          },
        });
      });
    };
  } else {
    const docBefore = await readDocumentScrollMetrics(tab, stepBudget());
    const probeX =
      step.x ?? (tab.mouse.placed ? tab.mouse.position.x : (docBefore?.clientWidth ?? 800) / 2);
    const probeY =
      step.y ?? (tab.mouse.placed ? tab.mouse.position.y : (docBefore?.clientHeight ?? 600) / 2);
    const hitBefore = await hitTestPoint(tab.session, probeX, probeY, {
      includeScrollContext: true,
      includeClosedShadow: true,
      ...stepBudget(),
    }).catch(() => undefined);
    const innerBefore =
      hitBefore?.scrollContext && !hitBefore.scrollContext.scrollContainer.isDocument
        ? hitBefore.scrollContext
        : undefined;
    frame =
      (innerBefore ? tab.frames.find((f) => f.id === innerBefore.frameId) : undefined) ??
      tab.mainFrame;
    targetSession = frame.session;
    waitFrameId = frame.id;
    opaqueHit = Boolean(hitBefore?.opaqueHost);
    scrollerNodeId = innerBefore?.scrollContainer.backendNodeId;
    before = innerBefore?.scrollContainer ?? docBefore;
    readAfter = () =>
      scrollerNodeId !== undefined
        ? inspectContainer(tab.session, scrollerNodeId, innerBefore!.frameId)
        : readDocumentScrollMetrics(tab, stepBudget());
    dispatchWheel = (dx, dy) =>
      ctx.withBoundedInput('Scrolling page', async () => {
        await ctx.activateWithPins(...pins);
        const moveGuard = () => ctx.assertPins(pins);
        if (step.x !== undefined || step.y !== undefined) {
          await tab.mouse.move(step.x ?? tab.mouse.position.x, step.y ?? tab.mouse.position.y, {
            ...stepBudget(),
            guard: moveGuard,
          });
        } else if (!tab.mouse.placed && innerBefore) {
          await tab.mouse.move(probeX, probeY, { ...stepBudget(), guard: moveGuard });
        }
        ctx.assertPins(pins);
        return tab.mouse.wheel(dx, dy, {
          ...stepBudget(),
          onFirstDispatch: ctx.captureBaselineNow,
          guard: (checkpoint) => {
            if (
              checkpoint.type === 'wheel' ||
              (checkpoint.type === 'step' && checkpoint.phase === 'before')
            ) {
              ctx.assertPins(pins);
            }
          },
        });
      });
  }

  const { dx, dy } = computeScrollDelta(step, before, !resolved);
  const runDomScroll = async () => {
    const beforeDomScroll = () => ctx.assertPins(pins);
    beforeDomScroll();
    if (scrollerNodeId !== undefined) {
      const scrollerEl = new Element(frame, scrollerNodeId, frame.generation, targetSession);
      await scrollerEl.evaluate(
        (el, delta) => {
          el.scrollBy(delta.dx, delta.dy);
        },
        { dx, dy },
        {
          world: 'isolated',
          ...stepBudget(),
          beforeDispatch: beforeDomScroll,
          onSent: ctx.captureBaselineNow,
        },
      );
    } else {
      await frame.evaluate(
        `((dx, dy) => { (document.scrollingElement || document.documentElement || window).scrollBy(dx, dy); })(${dx}, ${dy})`,
        undefined,
        {
          world: 'isolated',
          ...stepBudget(),
          beforeDispatch: beforeDomScroll,
          onSent: ctx.captureBaselineNow,
        },
      );
    }
  };

  const finishScroll = (after: ScrollMetrics | undefined, input?: unknown): StepResult => ({
    receipt: {
      ...baseReceipt,
      ...(input !== undefined ? { input } : {}),
      ...(before && after ? scrollReceipt(before, after, dx, dy, opaqueHit) : {}),
    },
    ...(preferredFrame ? { preferredFrame } : {}),
  });

  if (dx === 0 && dy === 0) {
    ctx.recordNoOp('Preceding zero-delta scroll did not move viewport');
    return finishScroll(before);
  }
  const safeReadAfter = async () => {
    try {
      return await readAfter();
    } catch {
      return undefined;
    }
  };
  if (tab.inputBehavior.policy.scroll === 'dom') {
    await runDomScroll();
    if (!ctx.baselineCaptured) {
      ctx.recordNoOp('Preceding scroll step did not dispatch scroll commands');
    }
    return finishScroll(before ? await safeReadAfter() : undefined);
  }
  const input = await dispatchWheel(dx, dy);
  if (!ctx.baselineCaptured) {
    ctx.recordNoOp('Preceding scroll step did not dispatch wheel events');
  }
  if (!before) return finishScroll(undefined, input);
  const waitCommitFrame = async () => {
    try {
      const frameWait = stepBudget();
      await waitForFrame(targetSession, {
        frameId: waitFrameId,
        timeout: Math.min(250, frameWait.timeout ?? 250),
        signal: frameWait.signal,
      }).catch(() => {});
    } catch {}
  };
  await waitCommitFrame();
  let after = await safeReadAfter();
  if (after && after.scrollTop === before.scrollTop && after.scrollLeft === before.scrollLeft) {
    await waitCommitFrame();
    after = await safeReadAfter();
  }
  return finishScroll(after, input);
}
