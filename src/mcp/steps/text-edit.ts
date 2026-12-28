import { checkElementValueInPage, type ElementValueCheck } from '../../dom/browser-runtime.ts';
import type { EditTargetReceipt, Element } from '../../dom/element.ts';
import { ActionabilityError, StaleElementError } from '../../errors.ts';
import { InputActionError, type InputOptions } from '../../input/behavior.ts';
import type { WaitOptions } from '../../utils.ts';
import { captureDocumentPin, EnrichedStepError } from '../targets.ts';
import type { StepResult, StepRuntimeContext } from './context.ts';
import { inputWasSent, type ExecutableStep } from './schema.ts';

async function finishTextEdit(
  ctx: StepRuntimeContext,
  edit: {
    baseReceipt: Record<string, unknown>;
    mainGenBefore: number;
    element?: Element;
    editTarget?: EditTargetReceipt;
    frameGenBefore?: number;
    submit?: boolean;
    submitWait?: InputOptions;
    fillRef?: string;
    writtenText?: string;
    fromFile?: boolean;
    verifyFullValue?: boolean;
  },
): Promise<StepResult> {
  const { session, tab, exec, signal, batch, batchState } = ctx;
  const {
    baseReceipt,
    mainGenBefore,
    element,
    editTarget,
    frameGenBefore,
    submit,
    submitWait,
    fillRef,
    writtenText,
    fromFile,
    verifyFullValue,
  } = edit;
  let interrupted = ctx.interruptionReason(mainGenBefore, element?.frame, frameGenBefore);
  const sensitive = Boolean(
    fromFile ||
    (element &&
      (session.isSensitiveElement(element) ||
        (editTarget?.editedElement && session.isSensitiveElement(editTarget.editedElement)))),
  );
  let value: unknown = null;
  let valueLength: number | undefined;
  let valueTruncated = false;
  let valueVerified: boolean | undefined;
  let valueReadOk = false;
  let plainReadIsProxy = false;
  let sensitiveCheck: ElementValueCheck | null = null;
  let readbackSlice: WaitOptions | undefined;
  try {
    readbackSlice = exec.cap(1000, signal);
  } catch {
    readbackSlice = undefined;
  }
  if (element && !interrupted && readbackSlice) {
    if (sensitive) {
      if (!editTarget?.proxyTextarea) {
        const verifyTarget = editTarget?.editedElement ?? element;
        const childTarget =
          !editTarget?.editedElement && editTarget?.childTarget
            ? editTarget.childTarget
            : undefined;
        sensitiveCheck = await verifyTarget
          .evaluate(
            checkElementValueInPage,
            {
              expected: writtenText ?? '',
              ...(childTarget ? { childTarget } : {}),
              includePreview: false,
            },
            { world: 'isolated', ...readbackSlice },
          )
          .catch(() => null);
      }
    } else {
      const readState = await element
        .readPostEditControlState(
          readbackSlice,
          editTarget,
          verifyFullValue ? writtenText : undefined,
        )
        .catch(() => null);
      if (readState) {
        valueReadOk = true;
        value = readState.value;
        valueLength = readState.valueLength;
        valueTruncated = Boolean(readState.valueTruncated);
        valueVerified = readState.verified;
        plainReadIsProxy = Boolean(readState.isProxy);
      }
    }
    interrupted = ctx.interruptionReason(mainGenBefore, element.frame, frameGenBefore);
  }
  const stillSameDoc = !interrupted;
  let isProxyControl = Boolean(
    editTarget?.proxyTextarea || sensitiveCheck?.isProxy || plainReadIsProxy,
  );
  const markStepRecordProxy = () => {
    if (batch === undefined || !batchState) return;
    const prev = batchState.stepInputs.get(batch.stepIndex);
    if (prev && !prev.proxyTextarea) {
      batchState.stepInputs.set(batch.stepIndex, { ...prev, proxyTextarea: true });
    }
  };
  if (isProxyControl) markStepRecordProxy();
  const getValueOmitted = () =>
    element && stillSameDoc && isProxyControl && (sensitive || (valueReadOk && value === null))
      ? 'proxy-textarea'
      : undefined;
  const redactedValueFields = (): Record<string, unknown> => {
    const expectedLength = writtenText?.length ?? 0;
    const valueOmitted = getValueOmitted();
    if (valueOmitted) {
      return fromFile
        ? { writtenLength: expectedLength, valueOmitted }
        : { valueOmitted, valueRedacted: true };
    }
    if (
      element &&
      stillSameDoc &&
      sensitiveCheck &&
      sensitiveCheck.connected &&
      !sensitiveCheck.isProxy
    ) {
      const lengthOrMask = sensitiveCheck.isPassword
        ? { valueMasked: true }
        : { valueLength: sensitiveCheck.length };
      if (fromFile) {
        return {
          ...lengthOrMask,
          verified: sensitiveCheck.matches,
          ...(sensitiveCheck.matches ? {} : { expectedLength }),
        };
      }
      return { ...lengthOrMask, valueRedacted: true };
    }
    return fromFile ? { writtenLength: expectedLength } : { valueRedacted: true };
  };
  if (
    submit &&
    stillSameDoc &&
    fromFile &&
    verifyFullValue &&
    !isProxyControl &&
    sensitiveCheck &&
    sensitiveCheck.connected &&
    !sensitiveCheck.matches
  ) {
    throw new EnrichedStepError(
      new ActionabilityError(
        'Aborted submit because written textFile content did not match target control value',
      ),
      {
        retryable: false,
        textWritten: true,
        submitted: false,
        ...redactedValueFields(),
      },
    );
  }
  const plainValueFields = (requireSameDoc: boolean): Record<string, unknown> => {
    if (!element) return {};
    if ((!requireSameDoc || stillSameDoc) && value !== null) {
      return {
        value,
        ...(valueTruncated ? { valueTruncated: true } : {}),
        ...(valueLength !== undefined ? { valueLength } : {}),
        ...(valueVerified !== undefined ? { verified: valueVerified } : {}),
      };
    }
    const omitted = getValueOmitted();
    return omitted ? { valueOmitted: omitted } : {};
  };
  if (submit && stillSameDoc) {
    let enterStarted = false;
    try {
      const enterBudget = ctx.nextWait();
      const baseSubmitWait = submitWait ?? ctx.makeInputWait();
      const enterWait: InputOptions = element
        ? {
            ...baseSubmitWait,
            ...enterBudget,
            guard: async (checkpoint) => {
              ctx.nextWait();
              if (checkpoint.type === 'keyDown' && fromFile && verifyFullValue && !isProxyControl) {
                const probe = await element.checkEditTargetBeforeSubmit({
                  ...exec.cap(1000, signal),
                  expectedValue: writtenText ?? '',
                  editTarget,
                });
                if (!probe.focused) {
                  throw new ActionabilityError('Edit target lost focus before submit');
                }
                if (probe.check) {
                  sensitiveCheck = probe.check;
                  if (probe.check.isProxy) {
                    isProxyControl = true;
                    markStepRecordProxy();
                  } else if (!probe.check.connected) {
                    throw new StaleElementError('Edit target was disconnected before submit', {
                      reason: 'node-detached',
                    });
                  } else if (!probe.check.matches) {
                    throw new ActionabilityError(
                      'Aborted submit because written textFile content did not match target control value',
                    );
                  }
                }
              } else if (checkpoint.type === 'keyDown' || checkpoint.type === 'char') {
                await element.assertEditTargetFocused(
                  exec.cap(1000, signal),
                  'Edit target lost focus before submit',
                  editTarget,
                );
              }
              await baseSubmitWait.guard?.(checkpoint);
            },
          }
        : { ...baseSubmitWait, ...enterBudget };
      enterStarted = true;
      await tab.keyboard.press('Enter', enterWait);
    } catch (error) {
      const enterNotSent =
        !enterStarted || (error instanceof InputActionError && !inputWasSent(error));
      throw new EnrichedStepError(error, {
        retryable: false,
        textWritten: true,
        submitted: enterNotSent ? false : 'unknown',
        ...(sensitive ? redactedValueFields() : plainValueFields(false)),
      });
    }
  }
  return {
    receipt: {
      ...baseReceipt,
      ...(fillRef !== undefined
        ? { filled: submit && !stillSameDoc ? true : fillRef, ref: fillRef }
        : {}),
      ...(sensitive ? redactedValueFields() : plainValueFields(true)),
      ...(submit ? (stillSameDoc ? { submitted: true } : { interruptedBy: interrupted }) : {}),
    },
    ...(element ? { preferredFrame: element.frame } : {}),
  };
}

/** @internal */
export async function executeFillStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'fill' }>,
): Promise<StepResult> {
  const { session, tab } = ctx;
  const resolved = await ctx.resolveStepElement(step);
  const { text, fromFile } = ctx.resolveStepText(step);
  const frameGenBefore = resolved.element.frame.generation;
  const mainGenBefore = tab.mainFrame.generation;
  await ctx.guard({ element: resolved.element });
  ctx.verifyPostGuardTarget(resolved);
  ctx.registerWatchFrame?.(resolved.element.frame);
  return ctx.withRefDiag(resolved, async () => {
    const pinnedWait = ctx.pinnedInputWait(...ctx.pinsFor(resolved));
    let editTarget: EditTargetReceipt | undefined;
    if (fromFile) session.markSensitiveElement(resolved.element);
    await resolved.element.fill(text, {
      ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
      ...(step.cadence ? { cadence: step.cadence } : {}),
      requireResolvedChildIdentity: true,
      onEditTarget: (target) => {
        editTarget = target;
        session.recordEditTarget(resolved.element, target);
        if (fromFile) session.markSensitiveElement(resolved.element, target.editedElement);
      },
      ...pinnedWait,
    });
    ctx.recordStepInput(resolved, text, fromFile, editTarget);
    const finished = await finishTextEdit(ctx, {
      baseReceipt: {
        action: 'fill',
        ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
      },
      fillRef: resolved.ref,
      element: resolved.element,
      editTarget,
      frameGenBefore,
      mainGenBefore,
      submit: step.submit,
      submitWait: pinnedWait,
      writtenText: text,
      fromFile,
      verifyFullValue: true,
    });
    if (!ctx.baselineCaptured) {
      ctx.recordNoOp('Preceding fill step did not dispatch input');
    }
    return finished;
  });
}

/** @internal */
export async function executeTypeStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'type' }>,
): Promise<StepResult> {
  const { session, tab } = ctx;
  const resolved = step.ref ? await ctx.resolveRefWithCandidates(step.ref) : undefined;
  const { text, fromFile } = ctx.resolveStepText(step);
  const frameGenBefore = resolved?.element.frame.generation;
  const mainGenBefore = tab.mainFrame.generation;
  const mainPin = captureDocumentPin(tab.mainFrame);
  await ctx.guard(resolved ? { element: resolved.element } : undefined);
  if (resolved) {
    ctx.verifyPostGuardTarget(resolved);
    ctx.registerWatchFrame?.(resolved.element.frame);
  } else {
    ctx.assertPins([mainPin]);
  }
  return ctx.withRefDiag(resolved, async () => {
    if (resolved) {
      const pinnedWait = ctx.pinnedInputWait(...ctx.pinsFor(resolved));
      let editTarget: EditTargetReceipt | undefined;
      if (fromFile) session.markSensitiveElement(resolved.element);
      const input = await resolved.element.type(text, {
        replace: step.replace,
        ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
        ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
        requireResolvedChildIdentity: true,
        onEditTarget: (target) => {
          editTarget = target;
          session.recordEditTarget(resolved.element, target);
          if (fromFile) session.markSensitiveElement(resolved.element, target.editedElement);
        },
        ...pinnedWait,
      });
      if (step.replace === true) ctx.recordStepInput(resolved, text, fromFile, editTarget);
      const finished = await finishTextEdit(ctx, {
        baseReceipt: { action: 'type', typed: true, ref: resolved.ref, input },
        element: resolved.element,
        editTarget,
        frameGenBefore,
        mainGenBefore,
        submit: step.submit,
        submitWait: pinnedWait,
        writtenText: text,
        fromFile,
        verifyFullValue: step.replace === true,
      });
      if (!ctx.baselineCaptured) {
        ctx.recordNoOp('Preceding type step did not dispatch input');
      }
      return finished;
    }
    if (text.length === 0) {
      if (!step.submit) {
        ctx.recordNoOp('Preceding empty type step did not dispatch input');
        return finishTextEdit(ctx, {
          baseReceipt: { action: 'type', typed: true },
          mainGenBefore,
          submit: false,
          writtenText: text,
          fromFile,
        });
      }
      const noRefWait = ctx.pinnedInputWait(mainPin);
      const finished = await ctx.withBoundedInput('Submitting text', async () => {
        await ctx.activateWithPins(mainPin);
        return finishTextEdit(ctx, {
          baseReceipt: { action: 'type', typed: true },
          mainGenBefore,
          submit: true,
          submitWait: noRefWait,
          writtenText: text,
          fromFile,
        });
      });
      if (!ctx.baselineCaptured) {
        ctx.recordNoOp('Preceding empty type step did not dispatch input');
      }
      return finished;
    }
    const noRefWait = ctx.pinnedInputWait(mainPin);
    return ctx.withBoundedInput('Typing text', async () => {
      await ctx.activateWithPins(mainPin);
      await tab.keyboard.type(text, {
        ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
        ...noRefWait,
      });
      return finishTextEdit(ctx, {
        baseReceipt: { action: 'type', typed: true },
        mainGenBefore,
        submit: step.submit,
        submitWait: noRefWait,
        writtenText: text,
        fromFile,
      });
    });
  });
}

/** @internal */
export async function executePressKeyStep(
  ctx: StepRuntimeContext,
  step: Extract<ExecutableStep, { action: 'press_key' }>,
): Promise<StepResult> {
  const { tab } = ctx;
  const mainPin = captureDocumentPin(tab.mainFrame);
  await ctx.guard();
  return ctx.withBoundedInput('Pressing key', async () => {
    await ctx.activateWithPins(mainPin);
    const repeat = step.repeat ?? 1;
    const mainGenBefore = tab.mainFrame.generation;
    let completedRepeats = 0;
    try {
      for (let i = 0; i < repeat; i++) {
        const interrupted = i > 0 ? ctx.interruptionReason(mainGenBefore) : undefined;
        if (interrupted) {
          return {
            receipt: {
              action: 'press_key',
              pressed: step.key,
              completedRepeats,
              interruptedBy: interrupted,
            },
          };
        }
        await tab.keyboard.press(step.key, ctx.pinnedInputWait(mainPin));
        completedRepeats++;
      }
    } catch (error) {
      if (completedRepeats > 0) {
        throw new EnrichedStepError(error, {
          completedRepeats,
          requestedRepeats: repeat,
          retryable: false,
        });
      }
      throw error;
    }
    return {
      receipt: {
        action: 'press_key',
        pressed: step.key,
        ...(repeat > 1 ? { repeat, completedRepeats } : {}),
      },
    };
  });
}
