import { ActionabilityError } from '../../errors.ts';
import type { Tab } from '../../page/tab.ts';
import { withSentHook } from '../../protocol/connection.ts';
import { DispatchLedger, ToolExecution } from '../execution.ts';
import type { OpResult } from '../result.ts';
import { EnrichedStepError } from '../targets.ts';
import {
  normalizeSnapshotArg,
  result,
  toolError,
  type McpOpsContext,
  type SnapshotArg,
} from './schemas.ts';
import { attachSnapshot } from './snapshot.ts';

export async function opDialog(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    accept: boolean;
    promptText?: string;
    snapshot?: SnapshotArg;
    timeout?: number;
  },
  requestSignal: AbortSignal,
  progress: (value: number, message: string) => Promise<void>,
): Promise<OpResult> {
  const { session, guardAction, defaultToolTimeout } = ops;
  session.assertNoRemoteHandoff();
  const snapReq = normalizeSnapshotArg(args.snapshot, 'browser_dialog.snapshot');
  const exec = new ToolExecution({
    timeout: args.timeout ?? defaultToolTimeout,
    signal: requestSignal,
    label: 'Dialog',
  });
  try {
    let outcome: { tab: Tab; data: Record<string, unknown> };
    try {
      outcome = await session.interrupt(
        requestSignal,
        async (signal) => {
          await progress(1, 'Running');
          session.assertNoRemoteHandoff();
          exec.linkSignal(signal);
          const resolvedTab = await exec.boundedSignal(
            (resolveSignal) => session.resolveDialogTab(args.tabId, resolveSignal),
            'Resolving dialog tab',
            signal,
          );
          const dialogMutation = session.beginTabMutation(resolvedTab);
          const ledger = new DispatchLedger();
          try {
            const current = session.dialog(resolvedTab.id);
            const tabAlias = session.tabAlias(resolvedTab.id);
            await exec.guard(
              guardAction,
              {
                action: 'dialog',
                tabId: tabAlias,
                tab: resolvedTab,
                dialog: current,
                args: { action: 'dialog', accept: args.accept, promptText: args.promptText },
                batch: { stepIndex: 0, totalSteps: 1 },
              },
              signal,
            );
            if (session.dialog(resolvedTab.id) !== current) {
              throw new ActionabilityError(
                current
                  ? 'Active JavaScript dialog changed or closed while awaiting approval'
                  : 'A new JavaScript dialog opened while awaiting approval',
              );
            }
            const dialogWait = exec.remaining(signal);
            dialogWait.signal?.throwIfAborted();
            try {
              await resolvedTab.handleDialog(
                args.accept,
                args.promptText,
                withSentHook(dialogWait, () => ledger.markDispatched()),
              );
            } catch (error) {
              if (ledger.stepDispatched) {
                throw new EnrichedStepError(error, ledger.errorFields());
              }
              throw error;
            }
            session.clearHandledDialog(resolvedTab.id, current);
            return {
              tab: resolvedTab,
              data: {
                action: 'dialog',
                handled: true,
                accepted: args.accept,
                handledDialog: current,
                ...session.tabInfo(resolvedTab, 'compact'),
              },
            };
          } finally {
            dialogMutation.end();
          }
        },
        exec.signal,
      );
    } catch (stepError) {
      return toolError(stepError);
    }
    if (!snapReq.enabled) return result(outcome.data);
    try {
      return await session.runWithDeadline(
        requestSignal,
        exec.signal,
        async (runSignal) => {
          exec.linkSignal(runSignal);
          session.assertNoRemoteHandoff();
          return attachSnapshot(ops, outcome.tab, outcome.data, {
            snapshot: snapReq,
            waitStep: exec.step(runSignal),
          });
        },
        { mode: 'tab', tabId: outcome.tab.id },
      );
    } catch (error) {
      return result({
        ...outcome.data,
        snapshotError: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    exec.dispose();
  }
}
