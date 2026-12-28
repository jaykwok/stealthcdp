import type { Protocol } from 'devtools-protocol';
import { observeSpaQuietWindow, type SpaQuietOutcome } from '../dom/browser-runtime.ts';
import { TimeoutError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import { abortReason, delay } from '../utils.ts';
import { inputBlockedCause } from '../runtime/input-errors.ts';
import {
  actWaitOutcomes,
  type ActFinalizeContext,
  type ActSummary,
  type DownloadEntry,
  type WaitFor,
  type WindowOpenEntry,
} from './policy.ts';
import type { NewTabAttributionScope } from './tab-lifecycle.ts';

export interface ActRunnerHost {
  readonly latestDownload: number;
  readonly isClosing: boolean;
  tabAlias(rawId: string): string;
  peekTabAlias(rawId: string): string | undefined;
  openerAlias(tab: Tab): string | undefined;
  dialogForRawTab(
    rawTabId: string,
  ): { type: string; message: string; defaultPrompt: string } | null;
  downloadsSince(rawTabId: string, afterSeq: number): DownloadEntry[];
  beginTabMutation(tab: Tab): { scope: NewTabAttributionScope; end: () => void };
  attributedNewTabs(scope: NewTabAttributionScope): Tab[];
  recordEvent(type: string, displayTabId?: string, error?: string): void;
  track<T>(task: Promise<T>): Promise<T>;
  holdCurrent(work: Promise<unknown>): void;
}

interface ActBeforeState {
  tabAlias: string;
  openerTabId?: string;
  url: string;
  generation: number;
  frame: Frame;
  newTabScope: NewTabAttributionScope;
  downloadSeq: number;
}

function buildActSummary(
  host: ActRunnerHost,
  tab: Tab,
  before: ActBeforeState,
  loading: boolean,
  windowOpens: readonly WindowOpenEntry[] = [],
): ActSummary {
  const closed = tab.closed;
  const openerTabId = host.openerAlias(tab) ?? before.openerTabId;
  const displayTabId = closed ? before.tabAlias : host.tabAlias(tab.id);
  const newDownloads = host.downloadsSince(tab.id, before.downloadSeq);
  return {
    tabId: displayTabId,
    ...(openerTabId ? { openerTabId } : {}),
    url: closed ? null : tab.url,
    navigated:
      !closed &&
      (tab.url !== before.url ||
        tab.mainFrame !== before.frame ||
        tab.mainFrame.generation !== before.generation),
    loading,
    tabClosed: closed,
    newTabs: host.attributedNewTabs(before.newTabScope).map((t) => ({
      tabId: host.tabAlias(t.id),
      url: t.url,
    })),
    ...(windowOpens.length ? { windowOpens: [...windowOpens] } : {}),
    ...(newDownloads.length ? { downloads: newDownloads } : {}),
    dialog: host.dialogForRawTab(tab.id),
  };
}

function settleInBackground(host: ActRunnerHost, tabId: string, running: Promise<unknown>): void {
  const displayTabId = host.peekTabAlias(tabId) ?? host.tabAlias(tabId);
  const settled = host.track(
    running.then(
      () => {
        if (!host.isClosing) host.recordEvent('action-completed', displayTabId);
      },
      (error: unknown) => {
        if (!host.isClosing) {
          const base = error instanceof Error ? error.message : String(error);
          const blockedCause = inputBlockedCause(error, 1000);
          const suffix = blockedCause?.message ? ` (${blockedCause.message})` : '';
          const detail = `${base.slice(0, Math.max(0, 2000 - suffix.length))}${suffix}`.slice(
            0,
            2000,
          );
          host.recordEvent('action-failed', displayTabId, detail);
        }
      },
    ),
  );
  host.holdCurrent(settled);
}

async function settleSpaQuietWindow(
  tab: Tab,
  maxMs: number,
  signal: AbortSignal,
  watchFrame?: Frame,
): Promise<SpaQuietOutcome | undefined> {
  const targetFrame = watchFrame && !watchFrame.detached ? watchFrame : tab.mainFrame;
  const interrupt = new AbortController();
  const offs = [
    tab.session.on('Page.javascriptDialogOpening', () => interrupt.abort()),
    tab.session.on('Page.frameStartedLoading', (e) => {
      if (e.frameId === tab.mainFrame.id || e.frameId === targetFrame.id) interrupt.abort();
    }),
  ];
  if (targetFrame.session !== tab.session && !targetFrame.session.closed) {
    offs.push(
      targetFrame.session.on('Page.frameStartedLoading', (e) => {
        if (e.frameId === targetFrame.id) interrupt.abort();
      }),
    );
  }
  try {
    const combined = AbortSignal.any([signal, interrupt.signal]);
    const outcome = await targetFrame
      .evaluate(observeSpaQuietWindow, Math.max(40, Math.floor(maxMs)), {
        world: 'isolated',
        timeout: maxMs + 250,
        signal: combined,
      })
      .catch(() => undefined);
    return outcome && typeof outcome === 'object' && typeof outcome.mutated === 'boolean'
      ? outcome
      : undefined;
  } finally {
    interrupt.abort();
    for (const off of offs) off();
  }
}

export async function runSessionAct<T>(
  host: ActRunnerHost,
  tab: Tab,
  options: {
    waitFor: WaitFor;
    timeout: number;
    signal: AbortSignal;
    watchFrame?: Frame;
    finalize?: (ctx: ActFinalizeContext) => Promise<void> | void;
  },
  action: (ctx: { watchFrame: (frame: Frame) => void }) => Promise<T>,
): Promise<{
  result?: T;
  summary: ActSummary & { pending?: boolean };
}> {
  let watchFrame =
    options.watchFrame && !options.watchFrame.detached && options.watchFrame !== tab.mainFrame
      ? options.watchFrame
      : undefined;
  const mutation = host.beginTabMutation(tab);
  const before: ActBeforeState = {
    tabAlias: host.tabAlias(tab.id),
    openerTabId: host.openerAlias(tab),
    url: tab.url,
    generation: tab.mainFrame.generation,
    frame: tab.mainFrame,
    newTabScope: mutation.scope,
    downloadSeq: host.latestDownload,
  };
  let anyStarted = false;
  let crashed = tab.crashed === true;
  let dialogOpened!: () => void;
  const loadingFrames = new Set<string>();
  const windowOpens: WindowOpenEntry[] = [];
  const recordWindowOpen = (e: Protocol.Page.WindowOpenEvent) => {
    if (windowOpens.length >= 20) return;
    windowOpens.push({
      url: String(e.url ?? '').slice(0, 2000),
      ...(e.windowName ? { windowName: e.windowName.slice(0, 200) } : {}),
      userGesture: Boolean(e.userGesture),
    });
  };
  const dialog = new Promise<undefined>((resolve) => {
    dialogOpened = () => resolve(undefined);
  });
  if (host.dialogForRawTab(tab.id)) dialogOpened();
  const end = performance.now() + options.timeout;
  const watchedFrameIds = new Set<string>([tab.mainFrame.id]);
  const watchedSessions = new Set<Session>([tab.session]);
  const offs = [
    tab.session.on('Page.javascriptDialogOpening', () => dialogOpened()),
    tab.session.on('Page.windowOpen', recordWindowOpen),
    tab.session.crashed
      ? tab.session.crashed.on(() => {
          crashed = true;
        })
      : tab.session.on('Inspector.targetCrashed', () => {
          crashed = true;
        }),
    tab.session.on('Page.frameStartedLoading', (e) => {
      if (watchedFrameIds.has(e.frameId)) {
        anyStarted = true;
        loadingFrames.add(e.frameId);
      }
    }),
    tab.session.on('Page.frameStoppedLoading', (e) => {
      if (watchedFrameIds.has(e.frameId)) loadingFrames.delete(e.frameId);
    }),
    tab.framesManager.changes.on(({ frame, sameDocument, restored }) => {
      if (frame.detached) {
        loadingFrames.delete(frame.id);
        return;
      }
      if (
        (frame === tab.mainFrame || watchedFrameIds.has(frame.id)) &&
        (sameDocument || restored)
      ) {
        anyStarted = true;
        loadingFrames.delete(frame.id);
      }
    }),
  ];
  const attachWatchFrame = (frame: Frame) => {
    if (frame.detached || frame === tab.mainFrame) return;
    watchFrame = frame;
    watchedFrameIds.add(frame.id);
    const childSession = frame.session;
    if (!watchedSessions.has(childSession) && !childSession.closed) {
      watchedSessions.add(childSession);
      const frameId = frame.id;
      offs.push(
        childSession.on('Page.windowOpen', recordWindowOpen),
        childSession.on('Page.frameStartedLoading', (e) => {
          if (watchedFrameIds.has(e.frameId)) {
            anyStarted = true;
            loadingFrames.add(e.frameId);
          }
        }),
        childSession.on('Page.frameStoppedLoading', (e) => {
          if (watchedFrameIds.has(e.frameId)) loadingFrames.delete(e.frameId);
        }),
        childSession.disconnected.on(() => {
          loadingFrames.delete(frameId);
        }),
      );
    }
  };
  if (watchFrame) attachWatchFrame(watchFrame);
  try {
    const running = action({ watchFrame: attachWatchFrame });
    const finished = await Promise.race([running.then((result) => ({ result })), dialog]);
    if (!finished) {
      settleInBackground(host, tab.id, running);
      const summary = {
        ...buildActSummary(host, tab, before, loadingFrames.size > 0, windowOpens),
        pending: true,
      };
      await options.finalize?.({ summary, pending: true });
      return { summary };
    }
    let quiet: SpaQuietOutcome | undefined;
    let waitError: unknown;
    if (options.waitFor !== 'none') {
      try {
        const begin = performance.now();
        const grace =
          options.waitFor === 'auto' || options.waitFor === 'settle'
            ? Math.min(begin + 250, end)
            : end;
        const waitNav = async () => {
          while (!tab.closed && !crashed && !tab.crashed && !host.dialogForRawTab(tab.id)) {
            if (options.signal.aborted) {
              const cause = abortReason(options.signal);
              throw new TimeoutError(
                `Action completed, but the wait for its navigation stopped: ${String(cause)}; the action was not replayed`,
                { cause },
              );
            }
            const now = performance.now();
            if (anyStarted && loadingFrames.size === 0) break;
            if (now >= end && (anyStarted || options.waitFor === 'load')) {
              throw new TimeoutError(
                `Action completed, but navigation ${anyStarted ? 'did not finish' : 'did not start'} within ${options.timeout}ms; the action was not replayed`,
              );
            }
            if (!anyStarted && now >= grace) break;
            await delay(
              Math.max(0, Math.min(25, (anyStarted ? end : grace) - now)),
              options.signal,
            ).catch(() => {});
          }
        };
        await waitNav();
        if (
          options.waitFor === 'settle' &&
          !tab.closed &&
          !crashed &&
          !tab.crashed &&
          !host.dialogForRawTab(tab.id) &&
          !options.signal.aborted
        ) {
          const remaining = Math.max(0, Math.floor(end - performance.now()));
          if (remaining >= 40) {
            quiet = await settleSpaQuietWindow(
              tab,
              Math.min(remaining, 1500),
              options.signal,
              watchFrame,
            );
            if (loadingFrames.size > 0) await waitNav();
          }
        }
      } catch (error) {
        waitError = error;
      }
    }
    const summary = buildActSummary(host, tab, before, loadingFrames.size > 0, windowOpens);
    await options.finalize?.({ quiet, summary, pending: false });
    if (waitError !== undefined) {
      if (waitError && typeof waitError === 'object') {
        actWaitOutcomes.set(waitError, { result: finished.result, summary });
      }
      throw waitError;
    }
    return { ...finished, summary };
  } finally {
    mutation.end();
    for (const off of offs) off();
  }
}
