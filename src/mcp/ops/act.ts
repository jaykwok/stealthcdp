import type { CallToolResult } from '@modelcontextprotocol/server';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { bounded } from '../../utils.ts';
import {
  armExpectation,
  collectExpectRefs,
  normalizeActExpect,
  verifyExpectation,
  type ActExpectInput,
  type BatchExecutionState,
  type NormalizedActExpect,
  type NormalizedWaitStep,
} from '../conditions/index.ts';
import { DispatchLedger, type ToolExecution } from '../execution.ts';
import { actWaitOutcomes, type ActFinalizeContext, type WindowOpenEntry } from '../policy.ts';
import type { ActiveModalSummary } from '../snapshot/types.ts';
import {
  executeInteractionStep,
  validateInteractionStep,
  type ExecutableStep,
} from '../steps/index.ts';
import { EnrichedStepError } from '../targets.ts';
import {
  normalizeSnapshotArg,
  result,
  toolError,
  type McpOpsContext,
  type NormalizedSnapshotRequest,
  type SnapshotArg,
} from './schemas.ts';
import { attachSnapshot } from './snapshot.ts';

function stepTargetRef(step: ExecutableStep): string | undefined {
  if ('ref' in step && typeof step.ref === 'string') return step.ref;
  if (step.action === 'drag') {
    if (typeof step.from === 'string') return step.from;
    if ('ref' in step.from) return step.from.ref;
  }
  return undefined;
}

function stepRefs(step: ExecutableStep): string[] {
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
): { ok: true; batch: PreparedBatch } | { ok: false; error: CallToolResult } {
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

export interface DeferredOpenerSnapshot {
  opener: Tab;
  payload: Record<string, unknown>;
  snapshot: NormalizedSnapshotRequest;
  remainingMs: number | undefined;
}

export async function opActSteps(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    steps: ExecutableStep[];
    waitFor?: 'none' | 'auto' | 'settle' | 'load';
    prepared: PreparedBatch;
    timeout?: number;
    onDeferredOpenerSnapshot?: (req: DeferredOpenerSnapshot) => void;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction, defaultToolTimeout, chunkedToolTimeout, limit } = ops;
  if (ops.effectiveReadOnly) {
    throw new Error('browser_act is disabled in read-only / inspect mode');
  }
  const stepsToRun = args.steps;
  const {
    preparedWaits,
    expect: normalizedExpect,
    snapshot: snapReq,
    allowDownload,
  } = args.prepared;

  const isUnboundedSingleUpload =
    stepsToRun.length === 1 &&
    stepsToRun[0]!.action === 'upload' &&
    args.timeout === undefined &&
    defaultToolTimeout >= limit;

  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const policyFillCadence = tab.inputBehavior.policy.fillCadence;
  const policyIsChunked =
    policyFillCadence === 'chunked' ||
    (policyFillCadence === 'auto' && tab.inputBehavior.policy.mode === 'human');
  const usesChunkedFill = stepsToRun.some(
    (s) => s.action === 'fill' && (s.cadence === 'chunked' || (!s.cadence && policyIsChunked)),
  );
  const computedDefaultTimeout =
    stepsToRun.length > 1 || usesChunkedFill ? chunkedToolTimeout : defaultToolTimeout;
  const effectiveTimeout = args.timeout ?? computedDefaultTimeout;
  if (args.timeout === undefined && !isUnboundedSingleUpload) {
    exec.limitTotal(computedDefaultTimeout);
  }
  const waitStep = exec.step(signal);
  waitStep();

  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    for (const ref of stepRefs(stepItem)) {
      if (!session.hasRef(tab, ref)) {
        return toolError(
          new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
          {
            failedStepIndex: i,
            failedStepAction: stepItem.action,
            completedSteps: 0,
            stepResults: [],
          },
        );
      }
    }
  }
  if (normalizedExpect) {
    for (const expectRef of collectExpectRefs(normalizedExpect)) {
      if (!session.hasRef(tab, expectRef)) {
        return toolError(
          new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
          {
            failedPhase: 'expect',
            completedSteps: 0,
            stepResults: [],
          },
        );
      }
    }
  }
  const preloadedTextFiles = new Map<number, string>();
  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    if (
      (stepItem.action === 'fill' || stepItem.action === 'type') &&
      'textFile' in stepItem &&
      typeof stepItem.textFile === 'string'
    ) {
      const textFile = stepItem.textFile;
      try {
        const content = await exec.boundedSignal(
          (readSignal) => session.readTextFile(textFile, { signal: readSignal }),
          'Reading textFile',
          signal,
        );
        preloadedTextFiles.set(i, content);
      } catch (textFileError) {
        const isTimeout = textFileError instanceof TimeoutError;
        return toolError(textFileError, {
          failedStepIndex: i,
          failedStepAction: stepItem.action,
          completedSteps: 0,
          stepResults: [],
          ...(isTimeout
            ? {
                retryable: true,
                hint: 'No steps were dispatched; textFile read timed out before step 0. Increase timeout or verify the file path and retry.',
              }
            : { retryable: false }),
        });
      }
    }
  }
  if (stepsToRun.length > 1) {
    for (let i = 0; i < stepsToRun.length; i++) {
      const stepItem = stepsToRun[i]!;
      if (stepItem.action !== 'upload') continue;
      try {
        const uploadWait = waitStep();
        await bounded(session.uploadPaths(stepItem.files), uploadWait, 'Validating upload files');
      } catch (uploadError) {
        const isTimeout = uploadError instanceof TimeoutError;
        return toolError(uploadError, {
          failedStepIndex: i,
          failedStepAction: 'upload',
          completedSteps: 0,
          stepResults: [],
          ...(isTimeout
            ? {
                retryable: true,
                hint: 'No steps were dispatched; upload file validation timed out before step 0. Increase timeout or verify the file path and retry.',
              }
            : { retryable: false }),
        });
      }
    }
  }

  const batchMutation = session.beginTabMutation(tab);
  try {
    const batchBefore = {
      tabAlias: session.tabAlias(tab.id),
      url: tab.url,
      frame: tab.mainFrame,
      generation: tab.mainFrame.generation,
      documentCommit: tab.mainFrame.documentCommit,
      newTabScope: batchMutation.scope,
      downloadSeq: session.latestDownload,
    };
    const openerBefore = snapReq.enabled ? session.openerTab(tab) : undefined;
    const armed = normalizedExpect
      ? armExpectation(session, tab, normalizedExpect, batchMutation.scope)
      : undefined;
    let lastPreferredFrame: Frame | undefined;
    const ledger = new DispatchLedger();
    const batchState: BatchExecutionState = {
      steps: stepsToRun,
      stepInputs: new Map(),
      preloadedTextFiles,
      ledger,
      navigationBaseline: { kind: 'unavailable' },
    };

    const defaultStepWaitFor = (stepItem: ExecutableStep) =>
      stepItem.action === 'scroll' ||
      stepItem.action === 'upload' ||
      stepItem.action === 'wait' ||
      ((stepItem.action === 'fill' || stepItem.action === 'type') && !stepItem.submit)
        ? 'none'
        : 'auto';

    const stepResults: Array<Record<string, unknown>> = [];
    const batchNewTabs = new Map<string, { tabId: string; url: string }>();
    const batchDownloads = new Map<number, Record<string, unknown>>();
    const batchWindowOpens: WindowOpenEntry[] = [];
    const pushWindowOpens = (entries?: readonly WindowOpenEntry[]) => {
      if (!entries?.length) return;
      for (const entry of entries) {
        if (batchWindowOpens.length < 20) batchWindowOpens.push(entry);
      }
    };
    let stopReason: 'navigated' | 'dialog' | 'tabClosed' | undefined;
    let partialStopped = false;
    let finalSummary: Record<string, unknown> = {};
    let initialGen = tab.mainFrame.generation;

    for (let i = 0; i < stepsToRun.length; i++) {
      const stepItem = stepsToRun[i]!;
      const isLast = i === stepsToRun.length - 1;
      const prevNavigationBaseline = batchState.navigationBaseline;
      try {
        const stepWait = waitStep();
        let watchFrame: Frame | undefined;
        const targetRef = stepTargetRef(stepItem);
        if (targetRef) {
          try {
            const f = session.lookupRef(tab.id, targetRef).element.frame;
            if (f !== tab.mainFrame && !f.detached) watchFrame = f;
          } catch {}
        }
        let finalizeStep: ((ctx: ActFinalizeContext) => Promise<void>) | undefined;
        const { result: stepReceipt, summary } = await session.act(
          tab,
          {
            waitFor: isLast ? (args.waitFor ?? defaultStepWaitFor(stepItem)) : 'none',
            timeout: stepWait.timeout ?? effectiveTimeout,
            signal: stepWait.signal!,
            watchFrame,
            finalize: async (ctx) => {
              await finalizeStep?.(ctx);
            },
          },
          async ({ watchFrame: registerWatchFrame }) => {
            const out = await executeInteractionStep({
              session,
              tab,
              step: stepItem,
              preparedWait: preparedWaits.get(i),
              exec,
              signal: stepWait.signal!,
              guardAction,
              registerFinalize: (fn) => {
                finalizeStep = fn;
              },
              registerWatchFrame,
              batch: { stepIndex: i, totalSteps: stepsToRun.length },
              batchState,
            });
            if (out.preferredFrame) lastPreferredFrame = out.preferredFrame;
            return out.receipt;
          },
        );
        finalSummary = summary;
        for (const openedTab of summary.newTabs) batchNewTabs.set(openedTab.tabId, openedTab);
        if (summary.downloads) {
          for (const dl of summary.downloads) batchDownloads.set(dl.sequence, dl);
        }
        pushWindowOpens(summary.windowOpens);
        const partialStop = (
          stepReceipt as { interruptedBy?: 'navigated' | 'dialog' | 'tabClosed' } | undefined
        )?.interruptedBy;
        const stepNavigated = Boolean(summary.navigated) || tab.mainFrame.generation !== initialGen;
        const stepDialog =
          Boolean(summary.dialog) || Boolean(summary.pending) || Boolean(session.dialog(tab.id));
        const stepTabClosed = Boolean(summary.tabClosed) || tab.closed;
        if (partialStop) {
          stopReason = partialStop;
          partialStopped = true;
          const { interruptedBy: _, ...restReceipt } = stepReceipt as Record<string, unknown>;
          finalSummary = { ...restReceipt, ...finalSummary };
          break;
        }
        stepResults.push({
          index: i,
          ...(stepReceipt ?? {}),
          ...(summary.pending ? { pending: true } : {}),
        });
        const acknowledgedMainNav =
          stepItem.action === 'wait' &&
          stepItem.newDocument === true &&
          !stepItem.frame &&
          !stepItem.frameId;
        if (acknowledgedMainNav) initialGen = tab.mainFrame.generation;
        if (!isLast) {
          if (stepTabClosed) {
            stopReason = 'tabClosed';
            break;
          }
          if (stepDialog) {
            stopReason = 'dialog';
            break;
          }
          const nextStep = stepsToRun[i + 1];
          const nextExpectsMainNav =
            nextStep?.action === 'wait' &&
            nextStep.newDocument === true &&
            !nextStep.frame &&
            !nextStep.frameId;
          if (stepNavigated && !acknowledgedMainNav && !nextExpectsMainNav) {
            stopReason = 'navigated';
            break;
          }
        }
      } catch (stepError) {
        const unwrappedError = stepError instanceof EnrichedStepError ? stepError.inner : stepError;
        if (
          'optional' in stepItem &&
          stepItem.optional === true &&
          !ledger.stepDispatched &&
          unwrappedError instanceof ActionabilityError &&
          (unwrappedError.reason === 'target-not-found' ||
            unwrappedError.reason === 'target-hidden')
        ) {
          batchState.navigationBaseline = prevNavigationBaseline;
          stepResults.push({
            index: i,
            action: stepItem.action,
            skipped: true,
            reason:
              unwrappedError.reason === 'target-hidden' ? 'target_hidden' : 'target_not_found',
          });
          continue;
        }
        const postWait =
          stepError && typeof stepError === 'object' ? actWaitOutcomes.get(stepError) : undefined;
        let postPartial: 'navigated' | 'dialog' | 'tabClosed' | undefined;
        let postPartialFields: Record<string, unknown> | undefined;
        if (postWait) {
          for (const openedTab of postWait.summary.newTabs)
            batchNewTabs.set(openedTab.tabId, openedTab);
          if (postWait.summary.downloads) {
            for (const dl of postWait.summary.downloads) batchDownloads.set(dl.sequence, dl);
          }
          pushWindowOpens(postWait.summary.windowOpens);
          const postReceipt = postWait.result as Record<string, unknown> | undefined;
          postPartial = postReceipt?.interruptedBy as
            'navigated' | 'dialog' | 'tabClosed' | undefined;
          if (postPartial) {
            const { interruptedBy: _, ...restReceipt } = postReceipt!;
            postPartialFields = restReceipt;
          } else {
            stepResults.push({ index: i, ...(postReceipt ?? {}) });
          }
        }
        const errSkippedSteps = stepResults.filter((r) => r.skipped === true).length;
        return toolError(stepError, {
          ...(postPartialFields ?? {}),
          ...ledger.errorFields(),
          ...(postWait
            ? {
                actionCompleted: !postPartial,
                failedPhase: 'wait',
                ...(postPartial
                  ? { stoppedEarly: true, stopReason: postPartial, retryable: false }
                  : {}),
              }
            : {}),
          failedStepIndex: i,
          failedStepAction: stepItem.action,
          completedSteps: stepResults.filter(
            (r) => !r.pending && !r.skipped && !r.interruptedByDialog,
          ).length,
          ...(errSkippedSteps > 0 ? { skippedSteps: errSkippedSteps } : {}),
          stepResults,
          ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
          ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
          ...(batchWindowOpens.length ? { windowOpens: batchWindowOpens } : {}),
        });
      }
    }

    const completedSteps = stepResults.filter(
      (r) => !r.pending && !r.skipped && !r.interruptedByDialog,
    ).length;
    const skippedSteps = stepResults.filter((r) => r.skipped === true).length;
    const pendingSteps = stepResults.filter((r) => r.pending === true).length;
    const remainingSteps = stopReason
      ? Math.max(
          0,
          stepsToRun.length - (partialStopped ? stepResults.length + 1 : stepResults.length),
        )
      : 0;
    if (Object.keys(finalSummary).length === 0) {
      const closed = tab.closed;
      finalSummary = {
        tabId: closed ? batchBefore.tabAlias : session.tabAlias(tab.id),
        url: closed ? null : tab.url,
        navigated:
          !closed &&
          (tab.url !== batchBefore.url ||
            tab.mainFrame !== batchBefore.frame ||
            tab.mainFrame.generation !== batchBefore.generation),
        loading: !closed && tab.mainFrame.loading,
        tabClosed: closed,
        newTabs: [],
        dialog: session.dialog(tab.id) ?? null,
      };
    }
    const payload: Record<string, unknown> = {
      completedSteps,
      ...(skippedSteps > 0 ? { skippedSteps } : {}),
      ...(pendingSteps > 0 ? { pendingSteps } : {}),
      totalSteps: stepsToRun.length,
      ...(stopReason
        ? {
            stoppedEarly: true,
            stopReason,
            remainingSteps,
          }
        : {}),
      stepResults,
      ...finalSummary,
      ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
      ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
      ...(batchWindowOpens.length ? { windowOpens: batchWindowOpens } : {}),
    };

    let expectNavigated = false;
    const refreshActSummary = () => {
      const closed = tab.closed;
      payload.tabClosed = closed;
      payload.url = closed ? null : tab.url;
      payload.loading = !closed && tab.mainFrame.loading;
      payload.navigated =
        !closed &&
        (Boolean(payload.navigated) ||
          expectNavigated ||
          tab.url !== batchBefore.url ||
          tab.mainFrame !== batchBefore.frame ||
          tab.mainFrame.generation !== batchBefore.generation ||
          tab.mainFrame.documentCommit !== batchBefore.documentCommit);
      payload.dialog = session.dialog(tab.id) ?? null;
      for (const liveTab of session.attributedNewTabs(batchBefore.newTabScope)) {
        const alias = session.tabAlias(liveTab.id);
        batchNewTabs.set(alias, { tabId: alias, url: liveTab.url });
      }
      if (batchNewTabs.size) payload.newTabs = [...batchNewTabs.values()];
      if (allowDownload) {
        for (const dl of session.downloadList({ tabId: batchBefore.tabAlias })) {
          if (dl.sequence > batchBefore.downloadSeq) {
            batchDownloads.set(dl.sequence, dl as unknown as Record<string, unknown>);
          }
        }
        if (batchDownloads.size) payload.downloads = [...batchDownloads.values()];
      }
    };

    let expectModal: { modal: ActiveModalSummary; frameId: string } | undefined;
    let expectPreferredFrame: Frame | undefined;
    if (
      normalizedExpect &&
      armed &&
      remainingSteps === 0 &&
      pendingSteps === 0 &&
      !partialStopped
    ) {
      ledger.phase = 'expect';
      ledger.markActionCompleted();
      const offExpectNav = tab.framesManager.changes.on(({ frame }) => {
        if (frame === tab.mainFrame && !frame.detached) expectNavigated = true;
      });
      try {
        const expectWait = waitStep();
        const verification = await verifyExpectation(
          session,
          tab,
          normalizedExpect,
          armed,
          {
            timeout: expectWait.timeout ?? effectiveTimeout,
            signal: expectWait.signal!,
          },
          { batchState },
        );
        refreshActSummary();
        if (ledger.dispatched) payload.dispatch = 'sent';
        payload.expectation = verification.matched ? 'met' : 'interrupted';
        if (verification.matchedIndex !== undefined) {
          payload.matchedIndex = verification.matchedIndex;
        }
        payload.verification = verification;
        if (verification.download) payload.download = verification.download;
        if (verification.modal) {
          payload.activeDialog = verification.modal;
          if (verification.frameId) {
            expectModal = { modal: verification.modal, frameId: verification.frameId };
            try {
              expectPreferredFrame = session.frame(tab.id, verification.frameId);
            } catch {}
          }
        } else if (verification.frameId) {
          try {
            const matchedFrame = session.frame(tab.id, verification.frameId);
            if (!matchedFrame.detached && matchedFrame !== tab.mainFrame) {
              expectPreferredFrame = matchedFrame;
            }
          } catch {}
        }
        if (verification.newTab) payload.newTab = verification.newTab;
      } catch (expectError) {
        refreshActSummary();
        return toolError(expectError, {
          ...payload,
          ...ledger.errorFields({ includePhase: true }),
          actionCompleted: pendingSteps === 0 && !partialStopped,
          expectation: expectError instanceof TimeoutError ? 'timeout' : 'failed',
        });
      } finally {
        offExpectNav();
      }
    }

    if (payload.dialog) return result(payload);
    if (payload.tabClosed) {
      if (!snapReq.enabled) return result(payload);
      if (
        (snapReq.root && snapReq.root.kind !== 'activeDialog') ||
        snapReq.frameTarget !== undefined
      ) {
        return result({
          ...payload,
          snapshotError:
            'Closed tab invalidated explicit snapshot root/frame scope; run browser_snapshot on an open tab to observe the page',
        });
      }
      const candidate = session.openerTab(tab) ?? openerBefore;
      const opener = candidate && !candidate.closed ? candidate : undefined;
      if (!opener || session.dialog(opener.id)) return result(payload);
      if (args.onDeferredOpenerSnapshot) {
        let remainingMs: number | undefined;
        try {
          remainingMs = exec.remainingMs(signal);
        } catch (error) {
          return result({
            ...payload,
            snapshotError: error instanceof Error ? error.message : String(error),
          });
        }
        args.onDeferredOpenerSnapshot({
          opener,
          payload,
          snapshot: snapReq,
          remainingMs,
        });
        return result(payload);
      }
      return attachSnapshot(ops, opener, payload, { snapshot: snapReq, waitStep });
    }
    return attachSnapshot(ops, tab, payload, {
      snapshot: snapReq,
      preferredFrame: expectPreferredFrame ?? (payload.navigated ? undefined : lastPreferredFrame),
      expectModal,
      waitStep,
    });
  } finally {
    batchMutation.end();
  }
}
