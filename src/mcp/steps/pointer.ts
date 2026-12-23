import { randomUUID } from 'node:crypto';
import { finishClickEffectProbe, startClickEffectProbe } from '../../dom/browser-runtime.ts';
import type { InputOptions } from '../../input/behavior.ts';
import { captureDocumentPin, type DocumentPin } from '../targets.ts';
import type { StepResult, StepRuntimeContext } from './context.ts';
import { classifyClickObservedChange, type ExecutableStep } from './schema.ts';

/** @internal */
export async function executeClickStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'click' }>,
): Promise<StepResult> {
  const { session, tab, exec, signal, registerFinalize, registerWatchFrame } = ctx;
  const resolved = await ctx.resolveStepElement(step);
  await ctx.guard({ element: resolved.element });
  ctx.verifyPostGuardTarget(resolved);
  registerWatchFrame?.(resolved.element.frame);
  return ctx.withRefDiag(resolved, async () => {
    const probeFrame = resolved.element.frame;
    const probeGen = probeFrame.generation;
    const probeId = registerFinalize ? randomUUID() : undefined;
    let probeArmed = false;
    const disarmProbe = () => {
      if (!probeArmed || !probeId) return Promise.resolve(null);
      probeArmed = false;
      if (tab.closed || probeFrame.detached || probeFrame.generation !== probeGen) {
        return Promise.resolve(null);
      }
      return probeFrame
        .evaluate(finishClickEffectProbe, probeId, {
          world: 'isolated',
          ...exec.cleanup(500),
        })
        .catch(() => null);
    };
    let point;
    try {
      if (probeId) {
        const probeSlice = exec.cap(500, signal);
        probeArmed =
          (await resolved.element
            .evaluate(
              startClickEffectProbe,
              { id: probeId, ttlMs: (exec.remainingMs(signal) ?? 10_000) + 2_000 },
              { world: 'isolated', ...probeSlice },
            )
            .catch(() => false)) === true;
        ctx.nextWait();
      }
      const pins = ctx.pinsFor(resolved);
      const modifierWait = (): InputOptions => ({
        ...ctx.pinnedInputWait(...pins),
        onFirstDispatch: ctx.markDispatchedOnly,
      });
      point = await ctx.withModifiers(
        step.modifiers,
        () => ctx.activateWithPins(...pins),
        modifierWait,
        () =>
          resolved.element.click({
            button: step.button ?? 'left',
            clickCount: step.clickCount ?? 1,
            ...ctx.pinnedInputWait(...pins),
          }),
      );
    } catch (error) {
      await disarmProbe();
      throw error;
    }
    const receipt: Record<string, unknown> = {
      action: 'click',
      clicked: resolved.ref,
      ...(resolved.dynamic ? { ref: resolved.ref, frameId: resolved.frameId } : {}),
      point,
    };
    if (registerFinalize) {
      registerFinalize(async (finalizeCtx) => {
        const snap = finalizeCtx.pending || session.dialog(tab.id) ? null : await disarmProbe();
        if (finalizeCtx.pending) probeArmed = false;
        const observed = classifyClickObservedChange(
          finalizeCtx,
          snap && typeof snap === 'object' && typeof snap.mutated === 'boolean' ? snap : null,
          probeFrame.detached || probeFrame.generation !== probeGen,
        );
        if (observed !== undefined) receipt.observedChange = observed;
      });
    }
    return { receipt, preferredFrame: probeFrame };
  });
}

/** @internal */
export async function executeClickAtStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'click_at' }>,
): Promise<StepResult> {
  const { tab } = ctx;
  const mainPin = captureDocumentPin(tab.mainFrame);
  await ctx.guard();
  const modifierWait = (): InputOptions => ({
    ...ctx.pinnedInputWait(mainPin),
    onFirstDispatch: ctx.markDispatchedOnly,
  });
  await ctx.withBoundedInput('Clicking coordinates', async () => {
    if (!step.modifiers?.length) await ctx.activateWithPins(mainPin);
    await ctx.withModifiers(
      step.modifiers,
      () => ctx.activateWithPins(mainPin),
      modifierWait,
      () =>
        tab.mouse.click(step.x, step.y, {
          button: step.button ?? 'left',
          clickCount: step.clickCount ?? 1,
          ...ctx.pinnedInputWait(mainPin),
        }),
    );
  });
  return {
    receipt: { action: 'click_at', point: { x: step.x, y: step.y } },
    preferredFrame: tab.mainFrame,
  };
}

/** @internal */
export async function executeHoverStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'hover' }>,
): Promise<StepResult> {
  const { tab } = ctx;
  if (step.ref !== undefined) {
    const resolved = await ctx.resolveRefWithCandidates(step.ref);
    await ctx.guard({ element: resolved.element });
    ctx.verifyPostGuardTarget(resolved);
    return ctx.withRefDiag(resolved, async () => {
      const point = await resolved.element.hover(ctx.pinnedInputWait(...ctx.pinsFor(resolved)));
      if (!ctx.baselineCaptured) {
        ctx.recordNoOp('Preceding hover step did not dispatch pointer movement');
      }
      return {
        receipt: { action: 'hover', ref: step.ref, point },
        preferredFrame: resolved.element.frame,
      };
    });
  }
  const mainPin = captureDocumentPin(tab.mainFrame);
  await ctx.guard();
  await ctx.withBoundedInput('Moving pointer', async () => {
    await ctx.activateWithPins(mainPin);
    await tab.mouse.move(step.x!, step.y!, ctx.pinnedInputWait(mainPin));
  });
  if (!ctx.baselineCaptured) {
    ctx.recordNoOp('Preceding hover step did not dispatch pointer movement');
  }
  return {
    receipt: { action: 'hover', point: { x: step.x!, y: step.y! } },
    preferredFrame: tab.mainFrame,
  };
}

/** @internal */
export async function executeDragStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'drag' }>,
): Promise<StepResult> {
  const { tab } = ctx;
  const fromRef =
    typeof step.from === 'string' ? step.from : 'ref' in step.from ? step.from.ref : undefined;
  const toRef = typeof step.to === 'string' ? step.to : 'ref' in step.to ? step.to.ref : undefined;
  const fromResolved = fromRef ? await ctx.resolveRefWithCandidates(fromRef) : undefined;
  const toResolved = toRef ? await ctx.resolveRefWithCandidates(toRef) : undefined;
  const pins: DocumentPin[] = [];
  const seenFrames = new Set<string>();
  const addPin = (pin: DocumentPin) => {
    if (seenFrames.has(pin.frame.id)) return;
    seenFrames.add(pin.frame.id);
    pins.push(pin);
  };
  if (fromResolved) {
    for (const p of ctx.pinsFor(fromResolved)) addPin(p);
  }
  if (toResolved) {
    for (const p of ctx.pinsFor(toResolved)) addPin(p);
  }
  if (!pins.length) addPin(captureDocumentPin(tab.mainFrame));
  await ctx.guard({
    ...(fromResolved ? { element: fromResolved.element } : {}),
    ...(toResolved ? { toElement: toResolved.element } : {}),
  });
  fromResolved?.element.assertValid();
  toResolved?.element.assertValid();
  ctx.assertPins(pins);
  const pinnedWait = ctx.pinnedInputWait(...pins);
  return ctx.withRefDiag(fromResolved ?? toResolved, async () => {
    if (fromResolved) {
      const target = toResolved ? toResolved.element : (step.to as { x: number; y: number });
      const dragged = await fromResolved.element.dragTo(target, {
        mode: step.mode ?? 'auto',
        steps: step.steps,
        ...pinnedWait,
      });
      return {
        receipt: {
          action: 'drag',
          ...(fromRef ? { dragged: fromRef } : {}),
          ...dragged,
        },
        preferredFrame: toResolved?.element.frame ?? fromResolved.element.frame,
      };
    }
    const fromPt = step.from as { x: number; y: number };
    const toPt = toResolved
      ? await toResolved.element.clickablePoint(ctx.nextWait())
      : (step.to as { x: number; y: number });
    await ctx.withBoundedInput('Dragging pointer', async () => {
      await ctx.activateWithPins(...pins);
      await tab.mouse.drag(fromPt, toPt, step.steps, ctx.pinnedInputWait(...pins));
    });
    return {
      receipt: { action: 'drag', from: fromPt, to: toPt, html5: false },
      preferredFrame: toResolved?.element.frame ?? tab.mainFrame,
    };
  });
}
