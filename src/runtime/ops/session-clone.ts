import { ActionabilityError, DisconnectedError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { httpOrigin } from '../../utils.ts';
import type { ToolExecution } from '../execution.ts';
import type { NavigateArgs } from './navigate.ts';
import type { McpOpsContext } from './schemas.ts';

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
  const assertSourceUnchanged = (identityChangedMessage: string, navigatedMessage: string) => {
    const identity = assertSourceReady();
    if (
      identity.sessionId !== initialIdentity.sessionId ||
      identity.browser !== initialIdentity.browser ||
      identity.context !== initialIdentity.context
    ) {
      throw new DisconnectedError(identityChangedMessage);
    }
    if (
      sourceTab.mainFrame !== initialFrame ||
      sourceTab.mainFrame.generation !== initialGeneration ||
      sourceTab.mainFrame.documentCommit !== initialDocumentCommit
    ) {
      throw new ActionabilityError(navigatedMessage);
    }
    return identity;
  };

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
  assertSourceUnchanged(
    'Browser session or context changed while awaiting approval to clone sessionStorage',
    `Source tab "${sourceAlias}" navigated while awaiting approval to clone sessionStorage`,
  );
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
  const finalIdentity = assertSourceUnchanged(
    'Browser session or context changed while reading source sessionStorage',
    `Source tab "${sourceAlias}" navigated while reading sessionStorage`,
  );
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
