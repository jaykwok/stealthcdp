import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  ActionBlockedError,
  ActionabilityError,
  DisconnectedError,
  StaleElementError,
  TimeoutError,
} from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { withSentHook } from '../../protocol/connection.ts';
import { bounded, httpOrigin, type WaitOptions } from '../../utils.ts';
import {
  normalizeCondition,
  waitForDocumentCondition,
  type ConditionInput,
  type NormalizedDocumentCondition,
} from '../conditions/index.ts';
import { DispatchLedger, ToolExecution } from '../execution.ts';
import type { BrowserActionContext } from '../policy.ts';
import {
  assertDocumentStable,
  canonicalHref,
  captureDocumentPin,
  EnrichedStepError,
} from '../targets.ts';
import {
  normalizeSnapshotArg,
  result,
  toolError,
  type McpOpsContext,
  type SnapshotArg,
} from './schemas.ts';
import { attachSnapshot } from './snapshot.ts';

function isSameDocumentUrl(current: string, target: string): boolean {
  if (current === target) return true;
  try {
    const a = new URL(current);
    const b = new URL(target);
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export type NavigateAction = 'open' | 'goto' | 'back' | 'forward' | 'reload' | 'tab_meta';

export type NavigateArgs = {
  action: NavigateAction;
  tabId?: string;
  url?: string;
  background?: boolean;
  tag?: string | null;
  uniqueTag?: boolean;
  expectedPreviousTabId?: string;
  expectedSessionId?: string;
  protected?: boolean;
  ephemeral?: 'connection';
  cloneSessionStorageFromTabId?: string;
  waitUntil: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
  reloadIfSameDocument?: boolean;
  expect?: ConditionInput;
  snapshot?: SnapshotArg;
  timeout: number;
};

export function validateNavigateArgs(args: {
  action: NavigateAction;
  tabId?: string;
  url?: string;
  background?: boolean;
  reloadIfSameDocument?: boolean;
  tag?: string | null;
  uniqueTag?: boolean;
  expectedPreviousTabId?: string;
  expectedSessionId?: string;
  protected?: boolean;
  ephemeral?: 'connection';
  cloneSessionStorageFromTabId?: string;
  expect?: ConditionInput;
  snapshot?: SnapshotArg;
}): {
  normalizedExpect?: NormalizedDocumentCondition;
  snapReq: ReturnType<typeof normalizeSnapshotArg>;
} {
  if (args.action === 'open' && args.tabId !== undefined) {
    throw new TypeError('browser_navigate action="open" does not accept tabId');
  }
  if (args.action === 'open' && args.tag === null) {
    throw new TypeError(
      'browser_navigate action="open" requires a non-empty string tag (use action="tab_meta" with tag: null to clear)',
    );
  }
  if (args.action === 'goto' && !args.url) {
    throw new TypeError('browser_navigate action="goto" requires url');
  }
  if (args.background !== undefined && args.action !== 'open') {
    throw new TypeError('background is only supported with action="open"');
  }
  if (args.ephemeral !== undefined) {
    if (args.action !== 'open') {
      throw new TypeError('ephemeral is only supported with action="open"');
    }
    if (args.protected === true) {
      throw new TypeError('ephemeral="connection" cannot be combined with protected=true');
    }
  }
  if (args.cloneSessionStorageFromTabId !== undefined) {
    if (args.action !== 'open') {
      throw new TypeError('cloneSessionStorageFromTabId is only supported with action="open"');
    }
    if (!args.cloneSessionStorageFromTabId || args.cloneSessionStorageFromTabId === 'active') {
      throw new TypeError(
        'cloneSessionStorageFromTabId requires an explicit tabId such as "t1", not "active"',
      );
    }
    if (!args.url || args.url === 'about:blank') {
      throw new TypeError(
        'cloneSessionStorageFromTabId requires an explicit same-origin HTTP(S) url',
      );
    }
  }
  if (
    (args.tag !== undefined ||
      args.protected !== undefined ||
      args.uniqueTag !== undefined ||
      args.expectedPreviousTabId !== undefined ||
      args.expectedSessionId !== undefined) &&
    args.action !== 'open' &&
    args.action !== 'tab_meta'
  ) {
    throw new TypeError(
      'tag, protected, uniqueTag, expectedPreviousTabId, and expectedSessionId are only supported with action="open" or "tab_meta"',
    );
  }
  if (args.uniqueTag === true && typeof args.tag !== 'string') {
    throw new TypeError('uniqueTag: true requires a non-empty string "tag"');
  }
  if (args.expectedPreviousTabId !== undefined) {
    if (args.uniqueTag !== true) {
      throw new TypeError('expectedPreviousTabId requires uniqueTag: true');
    }
    if (!args.expectedPreviousTabId || args.expectedPreviousTabId === 'active') {
      throw new TypeError(
        'expectedPreviousTabId requires an explicit tabId such as "t1", not "active"',
      );
    }
  }
  if (args.expectedSessionId !== undefined && args.uniqueTag !== true) {
    throw new TypeError('expectedSessionId requires uniqueTag: true');
  }
  if (args.action === 'tab_meta') {
    if (!args.tabId || args.tabId === 'active') {
      throw new TypeError(
        'browser_navigate action="tab_meta" requires an explicit tabId such as "t1", not "active"',
      );
    }
    if (args.tag === undefined && args.protected === undefined) {
      throw new TypeError(
        'browser_navigate action="tab_meta" requires at least one of "tag" or "protected"',
      );
    }
    if (
      args.url !== undefined ||
      args.reloadIfSameDocument !== undefined ||
      args.expect !== undefined ||
      Boolean(args.snapshot)
    ) {
      throw new TypeError(
        'browser_navigate action="tab_meta" does not accept url, reloadIfSameDocument, expect, or snapshot',
      );
    }
  }
  return {
    normalizedExpect: args.expect
      ? normalizeCondition(args.expect, 'browser_navigate.expect')
      : undefined,
    snapReq: normalizeSnapshotArg(args.snapshot, 'browser_navigate.snapshot'),
  };
}

const MAX_CLONE_SESSION_STORAGE_BYTES = 2 * 1024 * 1024;

export interface ClonedSessionStorage {
  readonly origin: string;
  readonly values: Record<string, string>;
  readonly sourceTab: Tab;
  readonly sourceAlias: string;
  readonly sourceFrame: Frame;
  readonly sourceGeneration: number;
  readonly sourceDocumentCommit: number;
  readonly identity: {
    readonly sessionId: string;
    readonly browser: object;
    readonly context: NonNullable<Tab['context']>;
  };
}

/**
 * Re-verifies that the live `(sessionId, browser, context)` and the source tab's liveness,
 * dialog-free state, and same-origin document identity remain unchanged since Phase 1.
 */
export function assertClonedSessionSourceCurrent(
  session: McpOpsContext['session'],
  captured: ClonedSessionStorage,
): void {
  const current = session.liveBrowserIdentity();
  if (
    !current ||
    current.sessionId !== captured.identity.sessionId ||
    current.browser !== captured.identity.browser ||
    current.context !== captured.identity.context
  ) {
    throw new DisconnectedError(
      'Browser session or context changed while cloning sessionStorage; open aborted',
    );
  }
  const { sourceTab, sourceAlias } = captured;
  if (sourceTab.closed || !session.tabs().includes(sourceTab)) {
    throw new DisconnectedError(
      `Source tab "${sourceAlias}" closed while cloning sessionStorage; open aborted`,
    );
  }
  if (sourceTab.crashed) {
    throw new DisconnectedError(
      `Source tab "${sourceAlias}" crashed while cloning sessionStorage; open aborted`,
    );
  }
  if (session.dialog(sourceTab.id)) {
    throw new ActionabilityError(
      `Cannot clone sessionStorage while source tab "${sourceAlias}" has an open JavaScript dialog`,
    );
  }
  if (
    sourceTab.mainFrame !== captured.sourceFrame ||
    sourceTab.mainFrame.generation !== captured.sourceGeneration ||
    sourceTab.mainFrame.documentCommit !== captured.sourceDocumentCommit ||
    httpOrigin(sourceTab.url) !== captured.origin
  ) {
    throw new ActionabilityError(
      `Source tab "${sourceAlias}" navigated while cloning sessionStorage; open aborted`,
    );
  }
}

/**
 * Phase-1 reader for `cloneSessionStorageFromTabId`: validates same-session, same-context,
 * strict same-origin liveness, runs `beforeAction` approval BEFORE touching storage, and reads
 * `sessionStorage` purely in memory within the 2 MiB bound (never echoing values into results,
 * logs, or errors).
 */
export async function readSessionStorageForClone(
  ops: McpOpsContext,
  args: NavigateArgs,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<ClonedSessionStorage> {
  const { session, guardAction } = ops;
  const targetOrigin = httpOrigin(args.url ?? '');
  if (!targetOrigin) {
    throw new TypeError(
      'cloneSessionStorageFromTabId requires an explicit same-origin HTTP(S) url',
    );
  }
  const sourceTab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.cloneSessionStorageFromTabId, resolveSignal),
    'Resolving source tab',
    signal,
  );
  const sourceAlias = session.tabAlias(sourceTab.id);
  const assertSourceReady = () => {
    if (sourceTab.closed) {
      throw new DisconnectedError(`Source tab "${sourceAlias}" is closed`);
    }
    if (sourceTab.crashed) {
      throw new DisconnectedError(`Source tab "${sourceAlias}" crashed`);
    }
    if (session.dialog(sourceTab.id)) {
      throw new ActionabilityError(
        `Cannot clone sessionStorage while source tab "${sourceAlias}" has an open JavaScript dialog`,
      );
    }
    const identity = session.liveBrowserIdentity();
    if (!identity || sourceTab.context !== identity.context) {
      throw new DisconnectedError(
        `Source tab "${sourceAlias}" does not belong to the active browser context`,
      );
    }
    const sourceOrigin = httpOrigin(sourceTab.url);
    if (!sourceOrigin || sourceOrigin !== targetOrigin) {
      throw new ActionabilityError(
        `Cannot clone sessionStorage across origins: source tab "${sourceAlias}" is on ${sourceOrigin ?? 'non-HTTP(S)'}, target url is on ${targetOrigin}`,
      );
    }
    return identity;
  };
  const initialIdentity = assertSourceReady();
  const initialFrame = sourceTab.mainFrame;
  const initialGeneration = initialFrame.generation;
  const initialDocumentCommit = initialFrame.documentCommit;
  if (args.uniqueTag === true) {
    session.checkUniqueTag({
      action: 'open',
      tag: args.tag!,
      expectedPreviousTabId: args.expectedPreviousTabId,
      expectedSessionId: args.expectedSessionId,
    });
  }
  await exec.guard(
    guardAction,
    { action: 'open', tabId: sourceAlias, tab: sourceTab, args },
    signal,
  );
  const postGuardIdentity = assertSourceReady();
  if (
    postGuardIdentity.sessionId !== initialIdentity.sessionId ||
    postGuardIdentity.browser !== initialIdentity.browser ||
    postGuardIdentity.context !== initialIdentity.context
  ) {
    throw new DisconnectedError(
      'Browser session or context changed while awaiting approval to clone sessionStorage',
    );
  }
  if (
    sourceTab.mainFrame !== initialFrame ||
    sourceTab.mainFrame.generation !== initialGeneration ||
    sourceTab.mainFrame.documentCommit !== initialDocumentCommit
  ) {
    throw new ActionabilityError(
      `Source tab "${sourceAlias}" navigated while awaiting approval to clone sessionStorage`,
    );
  }
  const values = await initialFrame.storage('session', targetOrigin, exec.remaining(signal));
  let totalBytes = 0;
  for (const [k, v] of Object.entries(values)) {
    totalBytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
    if (totalBytes > MAX_CLONE_SESSION_STORAGE_BYTES) {
      throw new RangeError(
        `Source tab "${sourceAlias}" sessionStorage exceeds the ${MAX_CLONE_SESSION_STORAGE_BYTES}-byte clone limit`,
      );
    }
  }
  const finalIdentity = assertSourceReady();
  if (
    finalIdentity.sessionId !== initialIdentity.sessionId ||
    finalIdentity.browser !== initialIdentity.browser ||
    finalIdentity.context !== initialIdentity.context
  ) {
    throw new DisconnectedError(
      'Browser session or context changed while reading source sessionStorage',
    );
  }
  if (
    sourceTab.mainFrame !== initialFrame ||
    sourceTab.mainFrame.generation !== initialGeneration ||
    sourceTab.mainFrame.documentCommit !== initialDocumentCommit
  ) {
    throw new ActionabilityError(
      `Source tab "${sourceAlias}" navigated while reading sessionStorage`,
    );
  }
  return {
    origin: targetOrigin,
    values,
    sourceTab,
    sourceAlias,
    sourceFrame: initialFrame,
    sourceGeneration: initialGeneration,
    sourceDocumentCommit: initialDocumentCommit,
    identity: finalIdentity,
  };
}

export async function opNavigate(
  ops: McpOpsContext,
  args: NavigateArgs,
  signal: AbortSignal,
  exec: ToolExecution,
  options?: {
    openGuarded?: boolean;
    browserRecovered?: boolean;
    validated?: ReturnType<typeof validateNavigateArgs>;
    assertOpenIdentity?: () => void;
    prepareTab?: (tab: Tab, step: () => WaitOptions) => Promise<void>;
  },
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const navAction = args.action;
  const { normalizedExpect, snapReq } = options?.validated ?? validateNavigateArgs(args);
  exec.limitTotal(args.timeout);
  const waitStep = exec.step(signal);
  const ledger = new DispatchLedger();

  const resolveNavTab = () =>
    exec.boundedSignal(
      (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
  const guardNav = (ctx: Omit<BrowserActionContext, 'signal'>) =>
    exec.guard(guardAction, ctx, signal);
  const runNav = async <T>(
    tab: Tab | undefined,
    invoke: (navWait: WaitOptions) => Promise<T>,
  ): Promise<T> => {
    ledger.phase = 'action';
    const navWait = ledger.sentHook(exec.remaining(signal));
    try {
      return await invoke(navWait);
    } catch (error) {
      if (ledger.retryForbidden) {
        const hint = ledger.dispatched
          ? 'Navigation was already dispatched; inspect the current page before retrying.'
          : 'A new tab may have been created and could not be confirmed closed; inspect open tabs before retrying.';
        throw new EnrichedStepError(error, {
          ...ledger.errorFields({ hint }),
          ...(tab && !tab.closed ? session.tabInfo(tab, 'compact') : {}),
        });
      }
      throw error;
    }
  };

  const finishWithExpect = async (
    tab: Tab,
    extraFields: Record<string, unknown> = {},
    dispatched = ledger.dispatched,
  ) => {
    ledger.markActionCompleted(dispatched);
    let expectFields: Record<string, unknown> = {};
    let expectFrame: Frame | undefined;
    if (normalizedExpect) {
      ledger.phase = 'expect';
      try {
        const step = exec.remaining(signal);
        const detail = await waitForDocumentCondition(session, tab, normalizedExpect, {
          timeout: step.timeout ?? args.timeout,
          signal: step.signal!,
        });
        expectFields = {
          expectation: detail.matched === true ? 'met' : 'interrupted',
          verification: detail,
        };
        const matchedFrameId =
          (detail.element as { frameId?: string } | undefined)?.frameId ??
          (typeof detail.frameId === 'string' ? detail.frameId : undefined);
        if (matchedFrameId) {
          try {
            const f = session.frame(tab.id, matchedFrameId);
            if (!f.detached && f !== tab.mainFrame) expectFrame = f;
          } catch {}
        }
      } catch (expectError) {
        return toolError(expectError, {
          ...extraFields,
          ...(tab.closed ? { tabClosed: true } : session.tabInfo(tab, 'compact')),
          ...ledger.errorFields({ includePhase: true, includeCompleted: true }),
          expectation: expectError instanceof TimeoutError ? 'timeout' : 'failed',
        });
      }
    }
    const payload = {
      ...extraFields,
      ...session.tabInfo(tab, 'compact'),
      ...expectFields,
    };
    return attachSnapshot(ops, tab, payload, {
      snapshot: snapReq,
      preferredFrame: expectFrame,
      waitStep,
    });
  };

  switch (navAction) {
    case 'open': {
      const targetUrl = args.url ?? 'about:blank';
      if (args.ephemeral === 'connection' && !ops.connectionId) {
        throw new TypeError(
          'ephemeral="connection" requires a persistent socket or stdio connection',
        );
      }
      if (args.uniqueTag === true) {
        session.checkUniqueTag({
          action: 'open',
          tag: args.tag!,
          expectedPreviousTabId: args.expectedPreviousTabId,
          expectedSessionId: args.expectedSessionId,
        });
      }
      if (!options?.openGuarded) await guardNav({ action: 'open', args });
      if (args.uniqueTag === true) {
        session.checkUniqueTag({
          action: 'open',
          tag: args.tag!,
          expectedPreviousTabId: args.expectedPreviousTabId,
          expectedSessionId: args.expectedSessionId,
        });
      }
      options?.assertOpenIdentity?.();
      const tab = await runNav(undefined, (navWait) =>
        session.newTab(signal, targetUrl, {
          waitUntil: args.waitUntil,
          ...(args.background ? { background: true } : {}),
          ...(typeof args.tag === 'string' && args.uniqueTag !== true ? { tag: args.tag } : {}),
          ...(args.protected !== undefined ? { protected: args.protected } : {}),
          ...(args.ephemeral === 'connection' ? { ephemeralScopeId: ops.connectionId } : {}),
          ...(ops.connectionId !== undefined ? { creatorConnectionId: ops.connectionId } : {}),
          ...(options?.prepareTab ? { prepareTab: options.prepareTab } : {}),
          onUnrecoveredClose: () => ledger.markUnrecoveredResource(),
          ...navWait,
        }),
      );
      let clearedTagFrom: string[] | undefined;
      if (args.uniqueTag === true) {
        try {
          ({ clearedTagFrom } = session.commitUniqueTag(
            tab.id,
            { tag: args.tag! },
            {
              action: 'open',
              expectedPreviousTabId: args.expectedPreviousTabId,
              expectedSessionId: args.expectedSessionId,
            },
          ));
        } catch (commitError) {
          let closeConfirmed = tab.closed;
          if (!closeConfirmed) {
            try {
              const closing = tab.close();
              session.holdTab(tab.id, closing);
              await bounded(closing, exec.cleanup(2000), 'Closing uncommitted tab');
              closeConfirmed = true;
            } catch {
              if (tab.closed) closeConfirmed = true;
            }
          }
          if (!closeConfirmed) {
            ledger.markUnrecoveredResource();
            throw new EnrichedStepError(
              commitError instanceof EnrichedStepError ? commitError.inner : commitError,
              {
                ...(commitError instanceof EnrichedStepError ? commitError.extra : {}),
                ...ledger.errorFields({
                  hint: 'Unique tag commit conflicted and the newly opened tab could not be confirmed closed; inspect open tabs.',
                }),
              },
            );
          }
          throw commitError;
        }
      }
      return await finishWithExpect(
        tab,
        {
          sessionId: session.sessionId,
          ...(clearedTagFrom ? { clearedTagFrom } : {}),
          ...(options?.browserRecovered ? { browserRecovered: true } : {}),
        },
        true,
      );
    }
    case 'tab_meta': {
      const tab = await resolveNavTab();
      const alias = session.tabAlias(tab.id);
      if (args.uniqueTag === true) {
        session.checkUniqueTag({
          action: 'tab_meta',
          tag: args.tag!,
          targetRawTabId: tab.id,
          expectedPreviousTabId: args.expectedPreviousTabId,
          expectedSessionId: args.expectedSessionId,
        });
      }
      await guardNav({ action: 'tab_meta', tabId: alias, tab, args });
      if (tab.closed) throw new DisconnectedError(`Tab "${alias}" is closed`);
      if (args.protected === true && session.isEphemeralTab(tab.id)) {
        throw new TypeError(
          `Tab "${alias}" is connection-ephemeral and cannot be marked protected: true`,
        );
      }
      let clearedTagFrom: string[] | undefined;
      if (args.uniqueTag === true) {
        ({ clearedTagFrom } = session.commitUniqueTag(
          tab.id,
          {
            tag: args.tag!,
            ...(args.protected !== undefined ? { protected: args.protected } : {}),
          },
          {
            action: 'tab_meta',
            expectedPreviousTabId: args.expectedPreviousTabId,
            expectedSessionId: args.expectedSessionId,
          },
        ));
      } else {
        session.setTabMeta(tab.id, {
          ...(args.tag !== undefined ? { tag: args.tag } : {}),
          ...(args.protected !== undefined ? { protected: args.protected } : {}),
        });
      }
      return result({
        sessionId: session.sessionId,
        ...(clearedTagFrom ? { clearedTagFrom } : {}),
        ...session.tabInfo(tab, 'compact'),
      });
    }
    case 'goto': {
      const tab = await resolveNavTab();
      const navMutation = session.beginTabMutation(tab);
      try {
        await guardNav({
          action: 'goto',
          tabId: session.tabAlias(tab.id),
          tab,
          args,
        });
        const genBefore = tab.mainFrame.generation;
        if (args.reloadIfSameDocument && isSameDocumentUrl(tab.url, args.url!)) {
          if (tab.url !== args.url) {
            await runNav(tab, (navWait) =>
              tab.goto(args.url!, { waitUntil: args.waitUntil, ...navWait }),
            );
          }
          if (!tab.closed && tab.mainFrame.generation === genBefore) {
            const expectedHref = canonicalHref(args.url!);
            try {
              if (canonicalHref(tab.url) !== expectedHref) {
                throw new StaleElementError(
                  'Page URL drifted away from the requested destination before reload',
                  { reason: 'context-gone' },
                );
              }
              const reloadPin = captureDocumentPin(tab.mainFrame);
              const reloadUrlBefore = tab.url;
              await guardNav({
                action: 'reload',
                tabId: session.tabAlias(tab.id),
                tab,
                args,
              });
              assertDocumentStable(session, tab, reloadPin, 'reload', reloadUrlBefore);
              if (canonicalHref(tab.url) !== expectedHref) {
                throw new StaleElementError(
                  'Page URL drifted away from the requested destination during reload approval',
                  { reason: 'context-gone' },
                );
              }
              await runNav(tab, (navWait) => tab.reload({ waitUntil: args.waitUntil, ...navWait }));
            } catch (reloadError) {
              if (ledger.retryForbidden && !(reloadError instanceof EnrichedStepError)) {
                return toolError(reloadError, {
                  ...ledger.errorFields({
                    hint: 'Same-document navigation already ran before reload failed; inspect page state before retrying.',
                  }),
                  ...session.tabInfo(tab, 'compact'),
                });
              }
              throw reloadError;
            }
          }
        } else {
          await runNav(tab, (navWait) =>
            tab.goto(args.url!, { waitUntil: args.waitUntil, ...navWait }),
          );
        }
        return await finishWithExpect(tab, {}, true);
      } finally {
        navMutation.end();
      }
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const tab = await resolveNavTab();
      const navMutation = session.beginTabMutation(tab);
      try {
        const navPin = captureDocumentPin(tab.mainFrame);
        const navUrlBefore = tab.url;
        await guardNav({
          action: navAction,
          tabId: session.tabAlias(tab.id),
          tab,
          args,
        });
        assertDocumentStable(session, tab, navPin, navAction, navUrlBefore);
        const resultUrl = await runNav(tab, (navWait) => {
          const navOpts = {
            waitUntil: args.waitUntil,
            beforeNavigate: () =>
              assertDocumentStable(session, tab, navPin, navAction, navUrlBefore),
            ...navWait,
          };
          return navAction === 'reload'
            ? tab.reload(navOpts)
            : tab.go(navAction === 'back' ? -1 : 1, navOpts);
        });
        const moved = resultUrl !== undefined;
        return await finishWithExpect(tab, { moved }, navAction === 'reload' || moved);
      } finally {
        navMutation.end();
      }
    }
  }
}

export interface CloseTabArgs {
  tabId: string;
  force?: boolean;
  expectedTag?: string;
  expectedSessionId?: string;
  onlyOwned?: boolean;
  timeout: number;
}

export function validateCloseTabArgs(args: Pick<CloseTabArgs, 'tabId'>): void {
  if (!args.tabId || args.tabId === 'active') {
    throw new TypeError('browser_close_tab requires an explicit tabId such as "t1", not "active"');
  }
}

export async function opCloseTab(
  ops: McpOpsContext,
  args: CloseTabArgs,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  validateCloseTabArgs(args);
  const { session, guardAction, limit } = ops;
  if (args.timeout < limit) exec.limitTotal(args.timeout);
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const closed = session.tabAlias(tab.id);
  const assertClosePreconditions = () => {
    if (args.expectedSessionId !== undefined && session.sessionId !== args.expectedSessionId) {
      throw new ActionBlockedError(
        `Session mismatch (expected "${args.expectedSessionId}", current "${session.sessionId}"); refusing to close tab "${closed}"`,
        {
          action: 'close_tab',
          reason: 'session-mismatch',
          hint: 'Re-list tabs via browser_tabs; the browser session was recreated.',
        },
      );
    }
    const meta = session.getTabMeta(tab.id);
    if (args.onlyOwned === true && !meta.owned) {
      throw new ActionBlockedError(
        `Tab "${closed}" is an external tab not owned by this session; refusing owned-only close`,
        {
          action: 'close_tab',
          reason: 'tab-unowned',
          hint: 'Close external tabs explicitly by tabId (without onlyOwned) when intended.',
        },
      );
    }
    if (args.expectedTag !== undefined && meta.tag !== args.expectedTag) {
      throw new ActionBlockedError(
        `Tab "${closed}" tag changed (expected ${JSON.stringify(args.expectedTag)}, current ${JSON.stringify(meta.tag ?? null)}); refusing to close`,
        {
          action: 'close_tab',
          reason: 'tab-tag-mismatch',
          hint: 'Re-list tabs via browser_tabs; the tab tag changed concurrently.',
        },
      );
    }
    if (meta.protected && !args.force) {
      throw new ActionBlockedError(
        `Tab "${closed}" is protected; pass force: true or unprotect it via browser_navigate(action="tab_meta", protected=false) before closing`,
        {
          action: 'close_tab',
          reason: 'tab-protected',
          hint: 'Pass force: true if you intentionally want to close this protected tab.',
        },
      );
    }
  };
  assertClosePreconditions();
  await exec.guard(
    guardAction,
    { action: 'close_tab', tabId: closed, tab, args: { action: 'close_tab', ...args } },
    signal,
  );
  assertClosePreconditions();
  const closeWait = exec.remaining(signal);
  try {
    const closing = tab.close();
    session.holdTab(tab.id, closing);
    await bounded(closing, closeWait, 'Closing tab');
  } catch (closeError) {
    if (closeError instanceof TimeoutError) {
      return toolError(closeError, {
        dispatch: 'sent',
        retryable: false,
        hint: 'Close tab was already dispatched; check open tabs before acting again.',
      });
    }
    throw closeError;
  }
  return result({ closed });
}

export async function opCloseBrowser(
  ops: McpOpsContext,
  args: { timeout: number },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction, limit } = ops;
  if (args.timeout < limit) exec.limitTotal(args.timeout);
  await exec.guard(
    guardAction,
    { action: 'close_browser', args: { action: 'close_browser', timeout: args.timeout } },
    signal,
  );
  await session.release();
  return result({ connected: false });
}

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
): Promise<CallToolResult> {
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
