import { EnrichedStepError } from '../targets.ts';
import { createStepRuntimeContext, type StepExecutionOptions, type StepResult } from './context.ts';
import {
  executeCheckStep,
  executeSelectStep,
  executeUploadStep,
  executeWaitStep,
} from './controls.ts';
import {
  executeClickAtStep,
  executeClickStep,
  executeDragStep,
  executeHoverStep,
} from './pointer.ts';
import { executeScrollStep } from './scroll.ts';
import { executeFillStep, executePressKeyStep, executeTypeStep } from './text-edit.ts';

export {
  buildSingleStepSchema,
  classifyClickObservedChange,
  delayPairSchema,
  fillDelayPairSchema,
  inputWasSent,
  ModifierReleaseError,
  scrollReceipt,
  stepsPairSchema,
  validateInteractionStep,
  type ClickObservedChange,
  type ExecutableStep,
  type ScrollNoMoveReason,
} from './schema.ts';

/**
 * Executes a single validated browser interaction step, enforcing `beforeAction` policy hooks,
 * post-guard document identity checks, dispatch-boundary `newDocument` baselines, node-identity
 * `textFile` redaction, post-write control readback, and obstruction/stale-ref diagnostics.
 */
export async function executeInteractionStep(options: StepExecutionOptions): Promise<StepResult> {
  const ctx = createStepRuntimeContext(options);
  const { step, ledger } = ctx;

  const runStep = (): Promise<StepResult> => {
    switch (step.action) {
      case 'click':
        return executeClickStep(ctx, step);
      case 'click_at':
        return executeClickAtStep(ctx, step);
      case 'hover':
        return executeHoverStep(ctx, step);
      case 'drag':
        return executeDragStep(ctx, step);
      case 'fill':
        return executeFillStep(ctx, step);
      case 'type':
        return executeTypeStep(ctx, step);
      case 'press_key':
        return executePressKeyStep(ctx, step);
      case 'select':
        return executeSelectStep(ctx, step);
      case 'check':
        return executeCheckStep(ctx, step);
      case 'scroll':
        return executeScrollStep(ctx, step);
      case 'upload':
        return executeUploadStep(ctx, step);
      case 'wait':
        return executeWaitStep(ctx, step);
    }
  };

  try {
    return await runStep();
  } catch (error) {
    if (ledger.stepDispatched) {
      if (error instanceof EnrichedStepError) {
        throw new EnrichedStepError(error.inner, {
          dispatch: 'sent',
          ...error.extra,
          retryable: false,
        });
      }
      throw new EnrichedStepError(error, ledger.errorFields());
    }
    throw error;
  }
}
