import { z } from 'zod';
import { TimeoutError } from '../../errors.ts';
import type { Tab } from '../../page/tab.ts';
import type { WaitOptions } from '../../utils.ts';
import { conditionSchema } from '../conditions/index.ts';
import {
  assertClonedSessionSourceCurrent,
  httpOrBlankUrl,
  modalSnapshotSchema,
  navigateAnnotations,
  opCloseTab,
  opDialog,
  opNavigate,
  readSessionStorageForClone,
  result,
  tabTagSchema,
  toolError,
  validateCloseTabArgs,
  validateNavigateArgs,
  waitUntilSchema,
  writeAnnotations,
  type ClonedSessionStorage,
} from '../ops/index.ts';
import type { ToolRegistrationContext } from './shared.ts';

export function registerNavigateOperation(ctx: ToolRegistrationContext): void {
  const { runner, optionalTabId, timeout, has, define } = ctx;
  const { ops, runTool } = runner;
  const { session, guardAction } = ops;

  if (has('browser_navigate')) {
    define(
      'browser_navigate',
      {
        description:
          'Open tab, navigate (goto/back/forward/reload), or set tab_meta. Supports uniqueTag CAS migration, cloneSessionStorageFromTabId, reloadIfSameDocument, expect, snapshot.',
        inputSchema: z.strictObject({
          action: z.enum(['open', 'goto', 'back', 'forward', 'reload', 'tab_meta']).default('goto'),
          tabId: optionalTabId,
          url: httpOrBlankUrl.optional(),
          background: z.boolean().optional().describe('Open without focus'),
          tag: tabTagSchema.nullable().optional(),
          uniqueTag: z.boolean().optional().describe('Strict CAS unique tag'),
          expectedPreviousTabId: z.string().min(1).max(200).optional(),
          expectedSessionId: z.string().min(1).max(100).optional(),
          protected: z.boolean().optional(),
          ephemeral: z.literal('connection').optional(),
          cloneSessionStorageFromTabId: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe('Seed same-origin sessionStorage from live tab (open only)'),
          waitUntil: waitUntilSchema,
          reloadIfSameDocument: z.boolean().optional().describe('Reload if same document/hash'),
          expect: conditionSchema.optional().describe('Post-navigation condition to verify'),
          snapshot: modalSnapshotSchema,
          timeout,
        }),
        annotations: navigateAnnotations,
      },
      async (args, context) => {
        let validated: ReturnType<typeof validateNavigateArgs>;
        try {
          validated = validateNavigateArgs(args);
          if (args.ephemeral === 'connection' && !ops.connectionId) {
            throw new TypeError(
              'ephemeral="connection" requires a persistent socket or stdio connection',
            );
          }
        } catch (error) {
          return toolError(error);
        }
        // Two-phase same-origin sessionStorage derivation: Phase 1 reads source tab on tab_shared
        // and releases its permit before Phase 2 acquires the open permit (preventing self-deadlock
        // at maxConcurrentTabs=1 and forbidding cross-browser restart recovery).
        if (args.action === 'open' && args.cloneSessionStorageFromTabId !== undefined) {
          const deadline = performance.now() + args.timeout;
          let cloned: ClonedSessionStorage | undefined;
          const phase1 = await runTool(
            context,
            async (signal, exec) => {
              cloned = await readSessionStorageForClone(ops, args, signal, exec);
              return result({ ok: true });
            },
            {
              mode: 'tab_shared',
              tabId: args.cloneSessionStorageFromTabId,
              open: false,
              timeout: args.timeout,
              label: 'Reading source sessionStorage',
            },
          );
          if (phase1.isError || !cloned) return phase1;
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0) {
            return toolError(new TimeoutError('Opening tab timed out'));
          }
          const captured = cloned;
          const assertOpenIdentity = () => assertClonedSessionSourceCurrent(session, captured);
          const prepareTab =
            Object.keys(captured.values).length > 0
              ? async (tab: Tab, step: () => WaitOptions) => {
                  assertOpenIdentity();
                  await captured.identity.context.seedSessionStorage(
                    tab,
                    captured.origin,
                    captured.values,
                    step,
                    assertOpenIdentity,
                  );
                }
              : undefined;
          return runTool(
            context,
            (signal, exec) =>
              opNavigate(ops, { ...args, timeout: remaining }, signal, exec, {
                openGuarded: true,
                validated,
                assertOpenIdentity,
                ...(prepareTab ? { prepareTab } : {}),
              }),
            {
              mode: 'open',
              open: {
                open: true,
                recoverExitedBrowser: false,
              },
              timeout: remaining,
              label: 'Opening tab',
            },
          );
        }
        let openGuarded = false;
        let browserRecovered = false;
        return runTool(
          context,
          (signal, exec) =>
            opNavigate(ops, args, signal, exec, {
              ...(args.action === 'open' ? { openGuarded, browserRecovered } : {}),
              validated,
            }),
          {
            mode: args.action === 'open' ? 'open' : 'tab',
            ...(args.action !== 'open' ? { tabId: args.tabId } : {}),
            open:
              args.action === 'open'
                ? {
                    open: true,
                    recoverExitedBrowser: true,
                    beforeOpen: async (guardSignal) => {
                      if (args.uniqueTag === true) {
                        session.checkUniqueTag({
                          action: 'open',
                          tag: args.tag!,
                          expectedPreviousTabId: args.expectedPreviousTabId,
                          expectedSessionId: args.expectedSessionId,
                        });
                      }
                      await guardAction({ action: 'open', args, signal: guardSignal });
                    },
                    onOpenGuarded: () => {
                      openGuarded = true;
                    },
                    onRecovered: () => {
                      browserRecovered = true;
                    },
                  }
                : false,
            timeout: args.timeout,
            label: args.action === 'open' ? 'Opening tab' : `browser_navigate (${args.action})`,
            onError: (error) =>
              toolError(
                error,
                args.action === 'open' && browserRecovered ? { browserRecovered: true } : undefined,
              ),
          },
        );
      },
    );
  }
}

export function registerTabControlOperations(ctx: ToolRegistrationContext): void {
  const { runner, optionalTabId, requiredTabId, timeout, optionalTimeout, has, define } = ctx;
  const { ops, runTool, runWithProgress } = runner;
  const { limit } = ops;

  if (has('browser_dialog')) {
    define(
      'browser_dialog',
      {
        description:
          'Accept or dismiss an open JS alert/confirm/prompt/beforeunload dialog on the interrupt lane.',
        inputSchema: z.strictObject({
          tabId: optionalTabId,
          accept: z.boolean(),
          promptText: z.string().max(10_000).optional(),
          snapshot: modalSnapshotSchema,
          timeout: optionalTimeout,
        }),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        try {
          return await runWithProgress(context, (progress) =>
            opDialog(ops, args, context.signal, progress),
          );
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }

  if (has('browser_close_tab')) {
    define(
      'browser_close_tab',
      {
        description:
          'Close a tab by explicit tabId (not "active"; protected tabs need force:true; supports expectedTag/expectedSessionId/onlyOwned).',
        inputSchema: z.strictObject({
          tabId: requiredTabId,
          force: z.boolean().optional(),
          expectedTag: tabTagSchema.optional(),
          expectedSessionId: z.string().min(1).max(100).optional(),
          onlyOwned: z.boolean().optional(),
          timeout,
        }),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        try {
          validateCloseTabArgs(args);
        } catch (error) {
          return toolError(error);
        }
        return runTool(context, (signal, exec) => opCloseTab(ops, args, signal, exec), {
          mode: 'tab',
          tabId: args.tabId,
          timeout: args.timeout >= limit ? undefined : args.timeout,
          label: 'browser_close_tab',
        });
      },
    );
  }
}
