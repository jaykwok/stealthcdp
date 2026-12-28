import type { OpResult } from '../result.ts';
import {
  normalizeActExpect,
  type ActExpectInput,
  type NormalizedActExpect,
  type NormalizedWaitStep,
} from '../conditions/index.ts';
import { validateInteractionStep, type ExecutableStep } from '../steps/index.ts';
import {
  normalizeSnapshotArg,
  toolError,
  type NormalizedSnapshotRequest,
  type SnapshotArg,
} from './schemas.ts';

export function stepTargetRef(step: ExecutableStep): string | undefined {
  if ('ref' in step && typeof step.ref === 'string') return step.ref;
  if (step.action === 'drag') {
    if (typeof step.from === 'string') return step.from;
    if ('ref' in step.from) return step.from.ref;
  }
  return undefined;
}

export function stepRefs(step: ExecutableStep): string[] {
  const refs: string[] = [];
  if ('ref' in step && typeof step.ref === 'string') refs.push(step.ref);
  if (step.action === 'drag') {
    if (typeof step.from === 'string') refs.push(step.from);
    else if ('ref' in step.from) refs.push(step.from.ref);
    if (typeof step.to === 'string') refs.push(step.to);
    else if ('ref' in step.to) refs.push(step.to.ref);
  }
  return refs;
}

export interface PreparedBatch {
  readonly preparedWaits: Map<number, NormalizedWaitStep>;
  readonly expect?: NormalizedActExpect;
  readonly snapshot: NormalizedSnapshotRequest;
  readonly allowDownload: boolean;
}

/** Single-pass static validation and normalization of `browser_act` steps, `expect`, and `snapshot`. */
export function prepareBatch(
  steps: readonly ExecutableStep[],
  options?: {
    allowUpload?: boolean;
    allowDownload?: boolean;
    expect?: ActExpectInput;
    snapshot?: SnapshotArg;
  },
): { ok: true; batch: PreparedBatch } | { ok: false; error: OpResult } {
  const preparedWaits = new Map<number, NormalizedWaitStep>();
  for (let i = 0; i < steps.length; i++) {
    const stepItem = steps[i]!;
    try {
      if (stepItem.action === 'upload' && options?.allowUpload === false) {
        throw new Error('Uploads are disabled; the host must configure an upload directory');
      }
      const normalizedWait = validateInteractionStep(stepItem, {
        allowUpload: options?.allowUpload,
        batch: { steps, stepIndex: i },
      });
      if (normalizedWait) preparedWaits.set(i, normalizedWait);
    } catch (validationError) {
      return {
        ok: false,
        error: toolError(validationError, {
          failedStepIndex: i,
          failedStepAction: stepItem.action,
          completedSteps: 0,
          stepResults: [],
          retryable: false,
        }),
      };
    }
  }
  let normalizedExpect: NormalizedActExpect | undefined;
  if (options?.expect !== undefined) {
    try {
      normalizedExpect = normalizeActExpect(options.expect, {
        allowDownload: options.allowDownload ?? true,
        steps,
      });
    } catch (expectErr) {
      return {
        ok: false,
        error: toolError(expectErr, {
          failedPhase: 'expect',
          completedSteps: 0,
          stepResults: [],
          retryable: false,
        }),
      };
    }
  }
  let snapshot: NormalizedSnapshotRequest;
  try {
    snapshot = normalizeSnapshotArg(options?.snapshot, 'browser_act.snapshot');
  } catch (snapErr) {
    return {
      ok: false,
      error: toolError(snapErr, {
        failedPhase: 'preflight',
        completedSteps: 0,
        stepResults: [],
        retryable: false,
      }),
    };
  }
  return {
    ok: true,
    batch: {
      preparedWaits,
      ...(normalizedExpect ? { expect: normalizedExpect } : {}),
      snapshot,
      allowDownload: options?.allowDownload ?? true,
    },
  };
}
