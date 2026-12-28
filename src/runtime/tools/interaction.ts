import { z } from 'zod';
import { DisconnectedError, TimeoutError } from '../../errors.ts';
import { buildActExpectSchema } from '../conditions/index.ts';
import {
  actSnapshotSchema,
  attachSnapshot,
  opActSteps,
  prepareBatch,
  result,
  toolError,
  waitForDesc,
  waitForEnum,
  writeAnnotations,
  type DeferredOpenerSnapshot,
} from '../ops/index.ts';
import { buildSingleStepSchema } from '../steps/index.ts';
import type { ToolRegistrationContext } from './shared.ts';

export function registerInteractionOperations(ctx: ToolRegistrationContext): void {
  const { runner, extensions, optionalTabId, optionalTimeout, has, define } = ctx;
  const { ops, runTool } = runner;
  const { session, limit, defaultToolTimeout, chunkedToolTimeout } = ops;
  const config = session.options;

  if (!has('browser_act')) return;

  const allowDownloadExpect = extensions.has('downloads');
  const allowUpload = Boolean(config.uploadDir);
  const stepActions = allowUpload
    ? 'click, click_at, hover, drag, fill, type, press_key, select, check, scroll, upload, wait'
    : 'click, click_at, hover, drag, fill, type, press_key, select, check, scroll, wait';
  const expectKinds = allowDownloadExpect
    ? 'condition, modal/modalGone, newTab, value/matchStepIndex+stableMs, download, or anyOf'
    : 'condition, modal/modalGone, newTab, value/matchStepIndex+stableMs, or anyOf';
  const actTimeout =
    chunkedToolTimeout > defaultToolTimeout
      ? optionalTimeout.describe(
          `Milliseconds, at most ${limit}; defaults to ${defaultToolTimeout} (${chunkedToolTimeout} for multi-step batches or chunked fill)`,
        )
      : optionalTimeout;

  define(
    'browser_act',
    {
      description: `Run 1-20 sequential trusted input steps (${stepActions}; dynamic click/fill/select/check support optional:true) with expect (${expectKinds}). After a step dispatched a target command, timeout reports dispatch:"sent", retryable:false.`,
      inputSchema: z.strictObject({
        tabId: optionalTabId,
        steps: z.array(buildSingleStepSchema(allowUpload)).min(1).max(20),
        waitFor: waitForEnum.optional().describe(waitForDesc),
        expect: buildActExpectSchema(allowDownloadExpect).optional(),
        snapshot: actSnapshotSchema,
        timeout: actTimeout,
      }),
      annotations: writeAnnotations,
    },
    async (args, context) => {
      try {
        session.assertNoRemoteHandoff();
        const prepared = prepareBatch(args.steps, {
          allowUpload,
          allowDownload: allowDownloadExpect,
          expect: args.expect,
          snapshot: args.snapshot,
        });
        if (!prepared.ok) return prepared.error;
        const mayUseChunked =
          args.steps.length > 1 ||
          args.steps.some((s) => s.action === 'fill' && s.cadence !== 'instant');
        const isUnboundedSingleUpload =
          args.steps.length === 1 &&
          args.steps[0]?.action === 'upload' &&
          args.timeout === undefined &&
          defaultToolTimeout >= limit;
        const initialTimeout =
          args.timeout ??
          (isUnboundedSingleUpload
            ? undefined
            : mayUseChunked
              ? chunkedToolTimeout
              : defaultToolTimeout);
        let deferredOpenerSnap: DeferredOpenerSnapshot | undefined;
        const actReply = await runTool(
          context,
          (signal, exec) =>
            opActSteps(
              ops,
              {
                tabId: args.tabId,
                steps: args.steps,
                waitFor: args.waitFor,
                prepared: prepared.batch,
                timeout: args.timeout,
                onDeferredOpenerSnapshot: (req) => {
                  deferredOpenerSnap = req;
                },
              },
              signal,
              exec,
            ),
          { mode: 'tab', tabId: args.tabId, timeout: initialTimeout, label: 'Browser action' },
        );
        if (!deferredOpenerSnap) return actReply;
        const deferred = deferredOpenerSnap;
        if (deferred.remainingMs !== undefined && deferred.remainingMs <= 0) {
          return result({
            ...deferred.payload,
            snapshotError: new TimeoutError('Browser action timed out').message,
          });
        }
        return await runTool(
          context,
          async (runSignal, snapExec) => {
            if (deferred.opener.closed || session.dialog(deferred.opener.id)) {
              return result(deferred.payload);
            }
            return attachSnapshot(ops, deferred.opener, deferred.payload, {
              snapshot: deferred.snapshot,
              waitStep: snapExec.step(runSignal),
            });
          },
          {
            mode: 'tab',
            tabId: deferred.opener.id,
            timeout: deferred.remainingMs,
            label: 'Opener snapshot',
            onError: (error) => {
              if (error instanceof DisconnectedError && deferred.opener.closed) {
                return result(deferred.payload);
              }
              return result({
                ...deferred.payload,
                snapshotError: error instanceof Error ? error.message : String(error),
              });
            },
          },
        );
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
