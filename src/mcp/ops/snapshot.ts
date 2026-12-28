import type { CallToolResult } from '@modelcontextprotocol/server';
import { StaleElementError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import type { WaitOptions } from '../../utils.ts';
import type { ToolExecution } from '../execution.ts';
import type { FrameLocator } from '../policy.ts';
import { BrowserMcpSession } from '../session.ts';
import {
  finalizeSnapshotQuery,
  parseSnapshotFilterOverrides,
  parseSnapshotRoot,
  type ActiveModalSummary,
  type NormalizedFilterOverrides,
  type SnapshotFrameTarget,
  type SnapshotMode,
  type SnapshotRoot,
  type SnapshotRootInput,
} from '../snapshot/index.ts';
import { validateFrameTarget } from '../targets.ts';
import { result, type McpOpsContext, type NormalizedSnapshotRequest } from './schemas.ts';

export async function attachSnapshot(
  ops: McpOpsContext,
  tab: Tab,
  data: Record<string, unknown>,
  opts: {
    snapshot: NormalizedSnapshotRequest;
    preferredFrame?: Frame;
    expectModal?: { modal: ActiveModalSummary; frameId: string };
    waitStep: () => WaitOptions;
  },
): Promise<CallToolResult> {
  const { session, defaultIncludeBoxes } = ops;
  const req = opts.snapshot;
  if (!req.enabled || tab.closed || session.dialog(tab.id)) return result(data);
  const explicitLogicalFrame = req.frameTarget?.frame;
  const hasExplicitOverrideFrame = req.frameTarget !== undefined;
  let explicitFrameId: string | undefined;
  if (hasExplicitOverrideFrame) {
    try {
      explicitFrameId = session.resolveFrameTarget(tab.id, req.frameTarget!).id;
    } catch (error) {
      return result({
        ...data,
        snapshotError: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const preferred =
    explicitFrameId ??
    (opts.preferredFrame &&
    !opts.preferredFrame.detached &&
    tab.frames.includes(opts.preferredFrame)
      ? opts.preferredFrame.id
      : undefined);
  const frameTargetFor = (targetFrameId?: string): SnapshotFrameTarget | undefined => {
    if (explicitLogicalFrame !== undefined && targetFrameId === explicitFrameId) {
      return { frame: explicitLogicalFrame };
    }
    return targetFrameId !== undefined ? { frameId: targetFrameId } : undefined;
  };
  const capture = (targetFrameId?: string, root?: SnapshotRoot, mode = req.mode) =>
    session.snapshotQuery(
      tab.id,
      finalizeSnapshotQuery({
        mode,
        frameTarget: frameTargetFor(targetFrameId),
        root,
        filters: req.filters,
        defaultIncludeBoxes,
        includeFrameList: req.includeFrameList,
        limit: req.limit,
      }),
      opts.waitStep(),
    );

  if (req.root?.kind === 'activeDialog') {
    try {
      let reuseExpectModal = Boolean(opts.expectModal);
      if (reuseExpectModal && hasExplicitOverrideFrame && opts.expectModal) {
        let expectModalRawId: string | undefined;
        try {
          expectModalRawId = session.frame(tab.id, opts.expectModal.frameId).id;
        } catch {}
        if (expectModalRawId !== explicitFrameId) reuseExpectModal = false;
      }
      let modalRef = reuseExpectModal ? (opts.expectModal?.modal.ref ?? undefined) : undefined;
      let modalFrameId = reuseExpectModal ? opts.expectModal?.frameId : undefined;
      let matchedWithoutRef = Boolean(reuseExpectModal && opts.expectModal && !modalRef);
      if (!reuseExpectModal) {
        const modalTarget =
          explicitLogicalFrame !== undefined ? { frame: explicitLogicalFrame } : preferred;
        let found = await session.findActiveModal(tab.id, modalTarget, undefined, opts.waitStep());
        if (!found && !hasExplicitOverrideFrame && preferred && preferred !== tab.mainFrame.id) {
          found = await session.findActiveModal(
            tab.id,
            tab.mainFrame.id,
            undefined,
            opts.waitStep(),
          );
        }
        matchedWithoutRef = Boolean(found && !found.modal.ref);
        modalRef = found?.modal.ref ?? undefined;
        modalFrameId = found?.frameId;
      }
      if (!modalRef) {
        return result({
          ...data,
          snapshotError: matchedWithoutRef
            ? 'Active modal dialog matched without a DOM ref for snapshot.root="activeDialog"; run browser_snapshot to observe the page'
            : 'No active modal dialog found for snapshot.root="activeDialog"; run browser_snapshot to observe the page',
        });
      }
      const snapshot = await session.snapshotQuery(
        tab.id,
        finalizeSnapshotQuery({
          mode: req.mode,
          frameTarget:
            explicitLogicalFrame !== undefined
              ? { frame: explicitLogicalFrame }
              : modalFrameId !== undefined
                ? { frameId: modalFrameId }
                : undefined,
          root: { kind: 'ref', ref: modalRef },
          filters: req.filters,
          defaultIncludeBoxes,
          includeFrameList: req.includeFrameList,
          limit: req.limit,
          requireActiveDialogRoot: true,
        }),
        opts.waitStep(),
      );
      const enriched = snapshot.activeDialog
        ? { ...data, activeDialog: snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return result({
        ...data,
        snapshotError: `${detail}; run browser_snapshot to observe the page`,
      });
    }
  }

  const useDiff = req.mode === 'diff' && !req.root;
  const captureDiff = (targetFrameId?: string) => {
    const frameTarget = frameTargetFor(targetFrameId);
    const inherited = session.latestInteractiveDiffScope(
      tab.id,
      frameTarget?.frame ? { frame: frameTarget.frame } : frameTarget?.frameId,
    );
    const query = finalizeSnapshotQuery({
      mode: 'diff',
      frameTarget,
      filters: req.filters,
      inheritedScope: inherited,
      defaultIncludeBoxes,
      includeFrameList: req.includeFrameList,
      limit: req.limit,
    });
    return session.snapshotDiffQuery(tab.id, query, opts.waitStep());
  };
  const withFallback = async <T>(
    canRetry: boolean,
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await primary();
    } catch (error) {
      if (canRetry && error instanceof StaleElementError && !tab.closed) return fallback();
      throw error;
    }
  };
  try {
    if (useDiff) {
      const outcome = await withFallback(
        Boolean(preferred) && !hasExplicitOverrideFrame,
        () => captureDiff(preferred),
        () => captureDiff(undefined),
      );
      if (outcome.isDiff) {
        const enriched = outcome.snapshot.activeDialog
          ? { ...data, activeDialog: outcome.snapshot.activeDialog }
          : data;
        return result(
          { ...enriched, snapshotDiff: outcome.diff },
          `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotDiffText(outcome.diff)}`,
        );
      }
      const enriched = outcome.snapshot.activeDialog
        ? { ...data, activeDialog: outcome.snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot: outcome.snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(outcome.snapshot)}`,
      );
    }
    const snapshot = await withFallback(
      Boolean(preferred) && !hasExplicitOverrideFrame && !req.root,
      () => capture(preferred, req.root),
      () => capture(undefined, undefined),
    );
    const enriched = snapshot.activeDialog
      ? { ...data, activeDialog: snapshot.activeDialog }
      : data;
    return result(
      { ...enriched, snapshot },
      `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
    );
  } catch (error) {
    return result({
      ...data,
      snapshotError: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface SnapshotArgs {
  tabId?: string;
  mode?: SnapshotMode;
  frameId?: string;
  frame?: FrameLocator;
  root?: SnapshotRootInput;
  rootCss?: string;
  includeBoxes?: boolean;
  includeFrameList?: boolean;
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  excludeOffscreen?: boolean;
  maxValueLength?: number;
  roles?: readonly string[];
  excludeRoles?: readonly string[];
  since?: string;
  includeViewportChurn?: boolean;
  limit?: number;
  offset: number;
}

export interface ValidatedSnapshotArgs {
  readonly frameTarget: SnapshotFrameTarget;
  readonly effectiveRequestedMode: SnapshotMode;
  readonly root?: SnapshotRoot;
  readonly filters: NormalizedFilterOverrides;
}

export function validateSnapshotArgs(args: SnapshotArgs): ValidatedSnapshotArgs {
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'browser_snapshot.frame');
  const effectiveRequestedMode: SnapshotMode = args.mode ?? (args.since ? 'diff' : 'interactive');
  const root = parseSnapshotRoot(
    {
      root: args.root,
      rootCss: args.rootCss,
      mode: effectiveRequestedMode,
      since: args.since,
      offset: args.offset,
    },
    'browser_snapshot',
  );
  const filters = parseSnapshotFilterOverrides(args, 'browser_snapshot');
  return { frameTarget, effectiveRequestedMode, ...(root ? { root } : {}), filters };
}

export async function opSnapshot(
  ops: McpOpsContext,
  args: SnapshotArgs,
  signal: AbortSignal,
  exec: ToolExecution,
  validated?: ValidatedSnapshotArgs,
): Promise<CallToolResult> {
  const { frameTarget, effectiveRequestedMode, root, filters } =
    validated ?? validateSnapshotArgs(args);
  const { session, defaultIncludeBoxes } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const useDiff = args.mode === 'diff' || args.since !== undefined;
  const hasExplicitRoot = root !== undefined;
  const sinceScope =
    args.since !== undefined && !hasExplicitRoot && args.offset === 0
      ? session.snapshotScopeById(tabAlias, args.since, frameTarget)
      : undefined;
  const resolvedMode: SnapshotMode =
    args.mode !== undefined && args.mode !== 'diff'
      ? args.mode
      : sinceScope
        ? sinceScope.viewportOnly
          ? 'viewport'
          : sinceScope.interactiveOnly
            ? 'interactive'
            : 'full'
        : effectiveRequestedMode;
  const sinceScopeMatchesMode =
    sinceScope !== undefined &&
    (args.mode === undefined ||
      args.mode === 'diff' ||
      (resolvedMode === 'viewport'
        ? sinceScope.viewportOnly
        : resolvedMode === 'interactive'
          ? sinceScope.interactiveOnly && !sinceScope.viewportOnly
          : !sinceScope.interactiveOnly && !sinceScope.viewportOnly));
  const inheritedScope =
    (sinceScopeMatchesMode ? sinceScope : undefined) ??
    (args.mode === 'diff' && args.since === undefined && !hasExplicitRoot && args.offset === 0
      ? session.latestInteractiveDiffScope(tabAlias, frameTarget)
      : undefined);
  const query = finalizeSnapshotQuery({
    mode: resolvedMode,
    frameTarget,
    root,
    filters,
    inheritedScope,
    defaultIncludeBoxes,
    includeBoxes: args.includeBoxes,
    includeFrameList: args.includeFrameList,
    limit: args.limit,
    offset: args.offset,
    since: args.since,
    includeViewportChurn: args.includeViewportChurn,
  });
  if (useDiff) {
    const outcome = await session.snapshotDiffQuery(tabAlias, query, exec.remaining(signal));
    if (outcome.isDiff) {
      return result({ diff: outcome.diff }, BrowserMcpSession.snapshotDiffText(outcome.diff));
    }
    return result(outcome.snapshot, BrowserMcpSession.snapshotText(outcome.snapshot));
  }
  const snapshot = await session.snapshotQuery(tabAlias, query, exec.remaining(signal));
  return result(snapshot, BrowserMcpSession.snapshotText(snapshot));
}
