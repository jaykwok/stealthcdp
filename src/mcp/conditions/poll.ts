import { StealthCdpError, TimeoutError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { budget, delay } from '../../utils.ts';
import type { BrowserMcpSession } from '../session.ts';
import { requireDispatchedBaseline } from './normalize.ts';
import {
  describeConditionForTimeout,
  dialogMatchesFrame,
  probeConditionOnce,
  type ProbeContext,
  type ProbeOutcome,
} from './probe.ts';
import type {
  ArmedExpectation,
  BatchExecutionState,
  ExpectationVerification,
  NavigationBaseline,
  NormalizedActExpect,
  NormalizedDocumentCondition,
  NormalizedExpectBranch,
  NormalizedWaitStep,
} from './schemas.ts';
import {
  resolveValueExpectation,
  settleProbe,
  verifyElementValueStability,
} from './value-stability.ts';

/** Shared cooperative poll loop for a single condition or `anyOf` branches. */
async function pollConditions(
  branches: readonly NormalizedExpectBranch[],
  ctx: ProbeContext,
  waitOptions: { timeout: number; signal: AbortSignal },
  mode: 'single' | 'anyOf',
): Promise<{ verification: ExpectationVerification; matchedFrame?: Frame }> {
  const { session, tab } = ctx;
  const deadline = performance.now() + waitOptions.timeout;
  const dialogAbort = new AbortController();
  let openedDialog: { type: string; message: string; defaultPrompt: string } | undefined;
  let openedDialogFrameId: string | undefined;
  const offDialog = tab.session.on('Page.javascriptDialogOpening', (event) => {
    openedDialog = {
      type: event.type,
      message: event.message.slice(0, 2000),
      defaultPrompt: event.defaultPrompt ?? '',
    };
    openedDialogFrameId = event.frameId || undefined;
    dialogAbort.abort(new Error('Interrupted by JavaScript dialog'));
  });
  const combinedSignal = AbortSignal.any([waitOptions.signal, dialogAbort.signal]);

  const handleOpenDialog = (
    dialog: { type: string; message: string; defaultPrompt: string },
    dialogFrameId: string | undefined,
  ): { verification: ExpectationVerification; matchedFrame?: Frame } => {
    for (let idx = 0; idx < branches.length; idx++) {
      const branch = branches[idx]!;
      if (branch.kind === 'modal') {
        const needle = branch.name?.toLowerCase();
        if (!needle || dialog.message.toLowerCase().includes(needle)) {
          const dialogScope = dialogMatchesFrame(session, tab, branch.frameTarget, dialogFrameId);
          if (!dialogScope) continue;
          const matchedFrame = dialogScope !== 'unscoped' ? dialogScope : undefined;
          const matchedModal: ExpectationVerification = {
            matched: true,
            kind: 'modal',
            dialog,
            ...(matchedFrame ? { frameId: session.frameAlias(matchedFrame.id) } : {}),
          };
          if (mode === 'anyOf') {
            return {
              matchedFrame,
              verification: {
                matched: true,
                kind: 'anyOf',
                matchedIndex: idx,
                verification: matchedModal,
                dialog,
                ...(matchedFrame ? { frameId: session.frameAlias(matchedFrame.id) } : {}),
              },
            };
          }
          return { verification: matchedModal, matchedFrame };
        }
      }
    }
    return {
      verification: {
        matched: false,
        kind:
          mode === 'anyOf'
            ? 'anyOf'
            : branches[0]!.kind === 'document'
              ? 'condition'
              : branches[0]!.kind,
        interruptedByDialog: true,
        dialog,
      },
    };
  };

  try {
    while (true) {
      waitOptions.signal.throwIfAborted();
      if (tab.closed) {
        throw new StealthCdpError(
          mode === 'anyOf'
            ? 'Tab closed while waiting for anyOf expectation'
            : `Tab closed while waiting for ${describeConditionForTimeout(branches[0]!)}`,
        );
      }
      if (deadline - performance.now() <= 0) break;
      const currentDialog = openedDialog ?? session.dialog(tab.id);
      if (currentDialog) {
        const currentDialogFrameId = openedDialog
          ? openedDialogFrameId
          : session.dialogFrameId(tab.id);
        return handleOpenDialog(currentDialog, currentDialogFrameId);
      }

      for (let idx = 0; idx < branches.length; idx++) {
        waitOptions.signal.throwIfAborted();
        if (dialogAbort.signal.aborted) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const sliceMs = Math.min(Math.ceil(remaining), 1500);
        const pollStep = budget({ timeout: sliceMs, signal: combinedSignal }, 'Probing condition');
        let outcome: ProbeOutcome;
        try {
          outcome = await probeConditionOnce(branches[idx]!, ctx, pollStep);
        } catch (error) {
          if (dialogAbort.signal.aborted && !waitOptions.signal.aborted) break;
          if (error instanceof TimeoutError) {
            if (deadline - performance.now() > 0) continue;
            break;
          }
          throw error;
        }
        if (outcome.status === 'matched') {
          const settled = settleProbe({
            signal: waitOptions.signal,
            deadline,
            session,
            tabId: tab.id,
            checkDialog: !outcome.verification.dialog,
            dialogAborted: dialogAbort.signal.aborted,
          });
          if (settled.status !== 'ok') break;
          if (mode === 'anyOf') {
            const hit = outcome.verification;
            return {
              matchedFrame: outcome.matchedFrame,
              verification: {
                matched: true,
                kind: 'anyOf',
                matchedIndex: idx,
                verification: hit,
                ...(hit.modal ? { modal: hit.modal } : {}),
                ...(hit.frameId ? { frameId: hit.frameId } : {}),
                ...(hit.newTab ? { newTab: hit.newTab } : {}),
                ...(hit.download ? { download: hit.download } : {}),
                ...(hit.dialog ? { dialog: hit.dialog } : {}),
              },
            };
          }
          return { verification: outcome.verification, matchedFrame: outcome.matchedFrame };
        }
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (dialogAbort.signal.aborted || session.dialog(tab.id)) continue;
      await delay(Math.min(40, Math.ceil(remaining)), combinedSignal).catch(() => {});
    }

    const desc =
      mode === 'anyOf'
        ? `anyOf (${branches.length} branches)`
        : describeConditionForTimeout(branches[0]!);
    const missingFrameIds = new Set<string>();
    for (const branch of branches) {
      const targetFrameId =
        branch.kind === 'document' || branch.kind === 'modal' || branch.kind === 'modalGone'
          ? branch.frameTarget.frameId
          : undefined;
      if (targetFrameId && session.matchFrames(tab, { frameId: targetFrameId }).length === 0) {
        missingFrameIds.add(targetFrameId);
      }
    }
    const frameHint = missingFrameIds.size
      ? `; frameId ${[...missingFrameIds].map((id) => JSON.stringify(id)).join(', ')} did not match any live frame (use frame: { name } to match by iframe name, e.g. {"frame":{"name":"checkout"}})`
      : '';
    throw new TimeoutError(
      `Timed out after ${waitOptions.timeout}ms waiting for ${desc}${frameHint}`,
    );
  } finally {
    offDialog();
  }
}

/** Evaluates a normalized `browser_wait` or `browser_navigate.expect` condition. */
export async function waitForDocumentCondition(
  session: BrowserMcpSession,
  tab: Tab,
  condition: NormalizedDocumentCondition,
  waitOptions: { timeout: number; signal: AbortSignal },
  navigationBaseline?: NavigationBaseline,
): Promise<Record<string, unknown>> {
  const commitBaseline =
    condition.newDocument === true ? requireDispatchedBaseline(navigationBaseline) : undefined;
  const tabAlias = session.tabAlias(tab.id);
  const { verification, matchedFrame } = await pollConditions(
    [condition],
    { session, tab, tabAlias, commitBaseline },
    waitOptions,
    'single',
  );
  if (verification.interruptedByDialog) {
    return {
      matched: false,
      interruptedByDialog: true,
      tabId: tabAlias,
      url: tab.url,
      dialog: verification.dialog,
    };
  }
  if (condition.newDocument === true && commitBaseline && matchedFrame) {
    commitBaseline.set(matchedFrame.id, {
      frame: matchedFrame,
      documentCommit: matchedFrame.documentCommit,
    });
  }
  return verification.detail ?? { matched: true, tabId: tabAlias, url: tab.url };
}

/** Evaluates a normalized `browser_act` `wait` step (`delay`, `value`, `matchStep`, or single-document condition). */
export async function executeNormalizedWaitStep(
  session: BrowserMcpSession,
  tab: Tab,
  step: NormalizedWaitStep,
  waitOptions: { timeout: number; signal: AbortSignal },
  batchState?: BatchExecutionState,
): Promise<Record<string, unknown>> {
  const tabAlias = session.tabAlias(tab.id);
  const openDialog = session.dialog(tab.id);
  if (openDialog) {
    return {
      matched: false,
      interruptedByDialog: true,
      tabId: tabAlias,
      url: tab.url,
      dialog: openDialog,
    };
  }

  if (step.kind === 'value' || step.kind === 'matchStep') {
    const resolved = resolveValueExpectation(session, tab, step, batchState, 'matchStepIndex');
    const verified = await verifyElementValueStability({
      session,
      tab,
      ...resolved,
      waitOptions,
    });
    return { ...verified, tabId: tabAlias, url: tab.url };
  }

  const timerStep = budget(waitOptions, 'Wait');
  const waitDelayMs = async (delayMs: number): Promise<Record<string, unknown> | undefined> => {
    const dialogAbort = new AbortController();
    let openedDialog: { type: string; message: string; defaultPrompt: string } | undefined;
    const offDialog = tab.session.on('Page.javascriptDialogOpening', (event) => {
      openedDialog = {
        type: event.type,
        message: event.message.slice(0, 2000),
        defaultPrompt: event.defaultPrompt ?? '',
      };
      dialogAbort.abort(new Error('Interrupted by JavaScript dialog'));
    });
    const delaySignal = AbortSignal.any([waitOptions.signal, dialogAbort.signal]);
    try {
      const slice = timerStep();
      const budgetMs = slice.timeout;
      if (budgetMs !== undefined && delayMs > budgetMs) {
        await delay(budgetMs, delaySignal);
        if (openedDialog) {
          timerStep();
          return {
            matched: false,
            interruptedByDialog: true,
            tabId: tabAlias,
            url: tab.url,
            dialog: openedDialog,
          };
        }
        throw new TimeoutError(`Timed out waiting ${delayMs}ms after ${budgetMs}ms`);
      }
      await delay(delayMs, delaySignal);
      timerStep();
      return undefined;
    } catch (error) {
      if (!waitOptions.signal.aborted && (openedDialog || dialogAbort.signal.aborted)) {
        timerStep();
        return {
          matched: false,
          interruptedByDialog: true,
          tabId: tabAlias,
          url: tab.url,
          dialog: openedDialog ?? session.dialog(tab.id),
        };
      }
      throw error;
    } finally {
      offDialog();
    }
  };

  if (step.kind === 'delay') {
    const interrupted = await waitDelayMs(step.ms);
    return interrupted ?? { matched: true, tabId: tabAlias, url: tab.url };
  }
  if (step.delayMs !== undefined) {
    const interrupted = await waitDelayMs(step.delayMs);
    if (interrupted) return interrupted;
  }

  const remaining = timerStep();
  return waitForDocumentCondition(
    session,
    tab,
    step,
    { timeout: remaining.timeout ?? waitOptions.timeout, signal: remaining.signal! },
    step.newDocument === true ? batchState?.navigationBaseline : undefined,
  );
}

/** Verifies a post-action `browser_act.expect` (pre-normalized by `normalizeActExpect`). */
export async function verifyExpectation(
  session: BrowserMcpSession,
  tab: Tab,
  expect: NormalizedActExpect,
  armed: ArmedExpectation,
  waitOptions: { timeout: number; signal: AbortSignal },
  options?: { batchState?: BatchExecutionState },
): Promise<ExpectationVerification> {
  const tabAlias = session.tabAlias(tab.id);

  if (expect.kind === 'value' || expect.kind === 'matchStep') {
    const resolved = resolveValueExpectation(
      session,
      tab,
      expect,
      options?.batchState,
      'expect.matchStepIndex',
    );
    const res = await verifyElementValueStability({
      session,
      tab,
      ...resolved,
      waitOptions,
    });
    return { kind: 'value', ...res };
  }

  if (expect.kind === 'anyOf') {
    const { verification } = await pollConditions(
      expect.branches,
      { session, tab, tabAlias, armed, inAnyOf: true },
      waitOptions,
      'anyOf',
    );
    return verification;
  }

  const { verification } = await pollConditions(
    [expect],
    { session, tab, tabAlias, armed, inAnyOf: false },
    waitOptions,
    'single',
  );
  return verification;
}
