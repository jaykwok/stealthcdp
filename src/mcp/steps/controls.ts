import type { Frame } from '../../page/frames.ts';
import { bounded } from '../../utils.ts';
import { executeNormalizedWaitStep } from '../conditions/index.ts';
import type { StepResult, StepRuntimeContext } from './context.ts';
import type { ExecutableStep } from './schema.ts';

/** @internal */
export async function executeSelectStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'select' }>,
): Promise<StepResult> {
  const resolved = await ctx.resolveStepElement(step);
  await ctx.guard({ element: resolved.element });
  ctx.verifyPostGuardTarget(resolved);
  ctx.registerWatchFrame?.(resolved.element.frame);
  return ctx.withRefDiag(resolved, async () => {
    const pinnedWait = ctx.pinnedInputWait(...ctx.pinsFor(resolved));
    const selected = await resolved.element.select(step.values, pinnedWait);
    if (!ctx.baselineCaptured) {
      ctx.recordNoOp('Preceding select step did not change selection or dispatch events');
    }
    return {
      receipt: {
        action: 'select',
        ref: resolved.ref,
        ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
        values: selected,
      },
      preferredFrame: resolved.element.frame,
    };
  });
}

/** @internal */
export async function executeCheckStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'check' }>,
): Promise<StepResult> {
  const { exec, signal } = ctx;
  const resolved = await ctx.resolveStepElement(step);
  const desired = step.checked ?? true;
  await ctx.guard({ element: resolved.element });
  ctx.verifyPostGuardTarget(resolved);
  ctx.registerWatchFrame?.(resolved.element.frame);
  return ctx.withRefDiag(resolved, async () => {
    const res = await resolved.element.setChecked(
      desired,
      ctx.pinnedInputWait(...ctx.pinsFor(resolved)),
    );
    if (res.changed === false || !ctx.baselineCaptured) {
      ctx.recordNoOp('Preceding check step did not dispatch input (already in requested state)');
    }
    const verified = await resolved.element
      .readControlValue(exec.cap(1000, signal))
      .catch(() => null);
    return {
      receipt: {
        action: 'check',
        ref: resolved.ref,
        ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
        checked: typeof verified === 'boolean' ? verified : desired,
        ...res,
      },
      preferredFrame: resolved.element.frame,
    };
  });
}

/** @internal */
export async function executeUploadStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'upload' }>,
): Promise<StepResult> {
  const { session } = ctx;
  const resolved = await ctx.resolveRefWithCandidates(step.ref);
  const paths = await bounded(
    session.uploadPaths(step.files),
    ctx.nextWait(),
    'Resolving upload files',
  );
  await ctx.guard({ element: resolved.element });
  ctx.verifyPostGuardTarget(resolved);
  return ctx.withRefDiag(resolved, async () => {
    const uploadWait = ctx.pinnedInputWait(...ctx.pinsFor(resolved));
    await bounded(resolved.element.upload(paths, uploadWait), uploadWait, 'Uploading files');
    return {
      receipt: {
        action: 'upload',
        ref: step.ref,
        uploaded: paths.length,
      },
      preferredFrame: resolved.element.frame,
    };
  });
}

/** @internal */
export async function executeWaitStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'wait' }>,
): Promise<StepResult> {
  const { session, tab, preparedWait, signal, batch, batchState } = ctx;
  await ctx.guard();
  if (!preparedWait) {
    throw new Error(`Missing prepared wait step at index ${batch?.stepIndex ?? 0}`);
  }
  const waitSlice = ctx.nextWait();
  const waited = await executeNormalizedWaitStep(
    session,
    tab,
    preparedWait,
    { timeout: waitSlice.timeout ?? 10_000, signal: waitSlice.signal ?? signal },
    batchState,
  );
  if (preparedWait.kind === 'delay') {
    return { receipt: { action: 'wait', ...waited } };
  }
  let preferredFrame: Frame = tab.mainFrame;
  const matchedFrameId =
    (waited.element as { frameId?: string } | undefined)?.frameId ??
    (typeof waited.frameId === 'string' ? waited.frameId : undefined) ??
    step.frameId;
  if (matchedFrameId) {
    try {
      const f = session.frame(tab.id, matchedFrameId);
      if (!f.detached) preferredFrame = f;
    } catch {}
  } else if (step.ref) {
    try {
      const f = session.lookupRef(tab.id, step.ref).element.frame;
      if (!f.detached) preferredFrame = f;
    } catch {}
  }
  return {
    receipt: { action: 'wait', ...waited },
    preferredFrame,
  };
}
