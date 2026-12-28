import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Browser, type NewTabOptions } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import type { EditTargetReceipt, Element } from '../dom/element.ts';
import {
  ActionBlockedError,
  ActionabilityError,
  DisconnectedError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import { cloneInputPolicy } from '../input/behavior.ts';
import { ProxyForwarder } from '../optional/proxy.ts';
import type { Frame } from '../page/frames.ts';
import { IsolatedWorldPool } from '../page/isolated-world.ts';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import {
  abortReason,
  bounded,
  boundedSignal,
  budget,
  EventHub,
  matchGlob,
  type WaitOptions,
} from '../utils.ts';
import { runSessionAct, type ActRunnerHost } from './act-runner.ts';
import { readTextFileInDir, resolveUploadPaths } from './artifacts.ts';
import { defaultMcpLaunchOptions, validateMcpProxyOption } from './auth.ts';
import {
  DevtoolsCaptureManager,
  type ConsoleReadOptions,
  type NetworkBodyResult,
  type NetworkReadOptions,
} from './devtools-capture.ts';
import {
  describeElements,
  diagnoseElementObstruction,
  findElementsByRole,
  findStaleCandidates,
  probeActiveModal,
  readRefStates,
  type DomProbeHost,
} from './dom-probes.ts';
import { DownloadTracker } from './downloads.ts';
import type { RemoteHandoff } from './handoff.ts';
import {
  resolveToolsetPolicy,
  type ActFinalizeContext,
  type ActSummary,
  type BrowserMcpToolset,
  type DownloadEntry,
  type ElementDescription,
  type FrameLocator,
  type FrameTarget,
  type ObstructionDiagnostic,
  type ReadRefItem,
  type RoleQuery,
  type RunBrowserOptions,
  type RunScheduleOptions,
  type SessionActivityStatus,
  type SessionOptions,
  type SessionStatus,
  type TabActivityInfo,
  type TabInfo,
  type TabInfoDetail,
  type WaitFor,
} from './policy.ts';
import type { BrowserAllocation } from './pool.ts';
import {
  McpRegistry,
  type InteractiveDiffScope,
  type RefMeta,
  type SnapshotHistoryScope,
  type TabMeta,
} from './registry.ts';
import {
  BrowserScheduler,
  DEFAULT_MAX_CONCURRENT_TABS,
  LifecycleBarrier,
  runWithOperationHold,
  WaitBudget,
  type OpenOperationHandle,
} from './scheduler.ts';
import {
  executeSnapshot,
  executeSnapshotDiff,
  renderSnapshot,
  renderSnapshotDiff,
  snapshotQueryFromOptions,
  type ActiveModalSummary,
  type Snapshot,
  type SnapshotDiff,
  type SnapshotHost,
  type SnapshotOptions,
  type SnapshotQuery,
} from './snapshot/index.ts';
import { TabLifecycleTracker, type NewTabAttributionScope } from './tab-lifecycle.ts';
import { EnrichedStepError } from './targets.ts';
import { ClientScopeTracker } from '../runtime/scope.ts';

export {
  AGENT_EXTENSION_TOOLS,
  AGENT_MCP_TOOLS,
  BROWSER_MCP_TOOLS,
  BROWSER_MCP_TOOLSETS,
  DownloadWaitTimeoutError,
  INSPECT_MCP_TOOLS,
  matchesPattern,
  resolveToolsetPolicy,
  type ActFinalizeContext,
  type ActSummary,
  type AgentExtensionToolName,
  type AgentMcpToolName,
  type BrowserActionContext,
  type BrowserActionName,
  type BrowserMcpExtension,
  type BrowserMcpOptions,
  type BrowserMcpToolName,
  type BrowserMcpToolset,
  type DownloadEntry,
  type ElementDescription,
  type FrameLocator,
  type FrameTarget,
  type InspectMcpToolName,
  type NewTabAttributionScope,
  type ObstructionDiagnostic,
  type ReadRefItem,
  type RoleQuery,
  type RunBrowserOptions,
  type RunScheduleOptions,
  type SessionActivityStatus,
  type SessionStatus,
  type TabActivityInfo,
  type TabFrameInfo,
  type TabInfo,
  type TabLastInputSummary,
  type WaitFor,
  type WindowOpenEntry,
} from './policy.ts';
/** @internal */
export { actWaitOutcomes, inputBlockedCause } from './policy.ts';
export type {
  ActiveModalSummary,
  Box,
  ModalButtonSummary,
  Snapshot,
  SnapshotDiff,
  SnapshotFilters,
  SnapshotLandmark,
  SnapshotMode,
  SnapshotNode,
  SnapshotOptions,
  SnapshotScroll,
} from './snapshot/index.ts';
export type { RefMeta, TabMeta } from './registry.ts';
export type {
  ConsoleEntry,
  ConsoleLevel,
  ConsoleReadOptions,
  NetworkBodyResult,
  NetworkEntry,
  NetworkReadOptions,
} from './devtools-capture.ts';

interface ScheduledOpContext {
  readonly hold: (work: Promise<unknown>) => void;
  readonly claimNewTab?: (targetId: string) => boolean;
  readonly holdPermit?: (work: Promise<unknown>) => void;
  readonly boundTab?: Tab;
  readonly inSessionWrite?: boolean;
}

const EXITED_BROWSER_WAIT_MS = 2_000;

interface OpeningState {
  promise: Promise<Browser>;
  controller: AbortController;
  waiters: Map<AbortSignal, () => void>;
}

/** One browser and short-ref registry per MCP connection or lease. */
export class BrowserMcpSession {
  private browser?: Browser;
  private browserGeneration = 0;
  private proxyForwarder?: ProxyForwarder;
  private opening?: OpeningState;
  private releasing?: Promise<void>;
  /** True while an exited owned browser has begun recovery teardown and has not yet acquired a replacement. */
  private pendingRecovery = false;
  private readonly lifecycle = new LifecycleBarrier();
  private readonly waitBudget: WaitBudget;
  private readonly standaloneScheduler: BrowserScheduler;
  private readonly opContext = new AsyncLocalStorage<ScheduledOpContext>();
  private activeOps = 0;
  private readonly tabLifecycle = new TabLifecycleTracker((targetId) =>
    this.changed('tab-opened', targetId),
  );
  private readonly scopes = new ClientScopeTracker();
  private tasks = new Set<Promise<unknown>>();
  private allocation?: BrowserAllocation;
  private lifetime = new AbortController();
  private closing?: Promise<void>;
  private readonly registry = new McpRegistry();
  private readonly editTargets = new WeakMap<Element, EditTargetReceipt>();
  private readonly devtools: DevtoolsCaptureManager;
  private readonly downloadTracker: DownloadTracker;
  private readonly worldPools = new Map<Session, IsolatedWorldPool>();
  private lastActiveTabId?: string;
  private dialogs = new Map<string, { type: string; message: string; defaultPrompt: string }>();
  private dialogFrames = new Map<string, string>();
  private unwatch?: () => void;
  readonly changes = new EventHub<void>();
  private sequence = 0;
  private events: Array<{
    sequence: number;
    type: string;
    tabId?: string;
    time: number;
    error?: string;
  }> = [];
  /** While set, tools that could interfere with the user are refused. */
  remote?: RemoteHandoff;
  private handoffs = new Map<string, { tabId: string; expires: number; completed: boolean }>();
  readonly options: SessionOptions;
  readonly effectiveToolset: BrowserMcpToolset;
  readonly effectiveReadOnly: boolean;

  constructor(options: SessionOptions = {}) {
    const cap =
      typeof options.allowNetworkBody === 'object' ? options.allowNetworkBody.maxBytes : undefined;
    if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 0))
      throw new RangeError('allowNetworkBody.maxBytes must be a non-negative safe integer');
    const policy = resolveToolsetPolicy(options);
    this.options = options;
    this.effectiveToolset = policy.toolset;
    this.effectiveReadOnly = policy.effectiveReadOnly;
    if (options.launch && options.connect)
      throw new TypeError('Choose launch or connect, not both');
    if (options.connect && !options.acquire)
      throw new TypeError('Connecting to a browser requires a browser pool');
    if (!options.acquire) validateMcpProxyOption(options);
    const queueLimit = options.queueLimit ?? 32;
    const maxConcurrentTabs = options.maxConcurrentTabs ?? DEFAULT_MAX_CONCURRENT_TABS;
    this.waitBudget = new WaitBudget(queueLimit, () => this.changes.emit());
    this.standaloneScheduler = new BrowserScheduler({
      maxConcurrentTabs,
      queueLimit,
      onChange: () => this.changes.emit(),
    });
    this.devtools = new DevtoolsCaptureManager({
      readOnly: this.effectiveReadOnly,
      allowNetworkBody: this.effectiveReadOnly ? false : options.allowNetworkBody,
      allowConsoleRuntime: this.effectiveReadOnly ? false : options.allowConsoleRuntime,
    });
    this.downloadTracker = new DownloadTracker({
      downloadDir: options.downloadDir,
      readOnly: this.effectiveReadOnly,
    });
  }

  private browserScheduler(): BrowserScheduler {
    return this.allocation?.scheduler ?? this.standaloneScheduler;
  }

  /** @internal Current browser scheduler (for benchmarks and scheduling telemetry). */
  get scheduler(): BrowserScheduler {
    return this.browserScheduler();
  }

  /** @internal Number of active per-tab download wait cursors (for unit tests). */
  get downloadCursorCount(): number {
    return this.downloadTracker.cursorCount;
  }

  /** @internal Exposed for snapshot cache tests. */
  get lastSnapshots(): Map<string, Snapshot> {
    return this.registry.lastSnapshots;
  }

  tabAlias(rawId: string): string {
    return this.registry.tabAlias(rawId);
  }

  private fallbackActiveTab(candidates: readonly Tab[]): Tab | undefined {
    const front = this.browser?.frontTab;
    return (
      (front && candidates.includes(front) ? front : undefined) ??
      (this.lastActiveTabId ? candidates.find((t) => t.id === this.lastActiveTabId) : undefined) ??
      candidates.at(-1)
    );
  }

  resolveTabId(id: string): string {
    if (id === 'active') return this.fallbackActiveTab(this.tabs())?.id ?? id;
    return this.registry.resolveTabAlias(id);
  }

  frameAlias(rawId: string): string {
    return this.registry.frameAlias(rawId, () => this.tabs());
  }

  resolveFrameId(id: string): string {
    return this.registry.resolveFrameId(id);
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  }

  private recordEvent(type: string, displayTabId?: string, error?: string): void {
    this.events.push({
      sequence: ++this.sequence,
      type,
      tabId: displayTabId,
      time: Date.now(),
      ...(error === undefined ? {} : { error }),
    });
    if (this.events.length > 64) this.events.shift();
    this.changes.emit();
  }

  changed(type: string, tabId?: string, error?: string): void {
    const raw = tabId === undefined ? undefined : this.resolveTabId(tabId);
    const displayTabId =
      raw === undefined
        ? undefined
        : (this.registry.peekTabAlias(raw) ??
          (this.tabs().some((t) => t.id === raw) ? this.tabAlias(raw) : raw));
    this.recordEvent(type, displayTabId, error);
  }

  eventLog() {
    return { events: [...this.events], latestSequence: this.sequence, capacity: 64 };
  }

  run<T>(
    signal: AbortSignal,
    task: (signal: AbortSignal) => Promise<T>,
    options: boolean | RunBrowserOptions | RunScheduleOptions = false,
  ): Promise<T> {
    return this.runWithDeadline(signal, undefined, task, options);
  }

  /** @internal Runs a scheduled task where `setupSignal` bounds queue/barrier/permit wait and setup without aborting post-return cleanup holds. */
  runWithDeadline<T>(
    signal: AbortSignal,
    setupSignal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
    options: boolean | RunBrowserOptions | RunScheduleOptions = false,
  ): Promise<T> {
    const normalized: RunScheduleOptions =
      typeof options === 'boolean' ? (options ? { open: true } : {}) : options;
    const mode = normalized.mode ?? (normalized.open ? 'open' : 'exclusive');
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new TimeoutError('Browser operation deadline exceeded')),
      this.options.operationTimeout ?? 30000,
    );
    timer.unref?.();
    const cancelSignal = AbortSignal.any([signal, this.lifetime.signal, controller.signal]);
    const queueSignal =
      setupSignal && setupSignal !== signal
        ? AbortSignal.any([setupSignal, cancelSignal])
        : cancelSignal;

    let timerCleared = false;
    const clearOpTimer = () => {
      if (timerCleared) return;
      timerCleared = true;
      clearTimeout(timer);
    };
    const markActive = () => {
      this.activeOps++;
      this.changes.emit();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        this.activeOps--;
        clearOpTimer();
        this.changes.emit();
      };
    };

    let timerDelegated = false;
    const withSessionHandoff = async (
      releaseSession: () => void,
      invoke: (hooks: { onStart: () => void; onDone: () => void }) => Promise<T>,
      countActive = true,
    ): Promise<T> => {
      let handedOff = false;
      let endActive: (() => void) | undefined;
      try {
        return await invoke({
          onStart: () => {
            handedOff = true;
            timerDelegated = true;
            if (countActive) endActive = markActive();
          },
          onDone: () => {
            if (endActive) endActive();
            else clearOpTimer();
            releaseSession();
          },
        });
      } finally {
        if (!handedOff) releaseSession();
      }
    };
    const runPromise = (async (): Promise<T> => {
      queueSignal.throwIfAborted();
      switch (mode) {
        case 'interrupt': {
          const releaseSession = await this.lifecycle.acquireInterrupt(queueSignal);
          return withSessionHandoff(
            releaseSession,
            (hooks) =>
              this.browserScheduler().runInterrupt(
                queueSignal,
                (op) => this.opContext.run({ hold: op.hold }, () => task(cancelSignal)),
                hooks,
              ),
            false,
          );
        }

        case 'exclusive': {
          const runExclusiveBody = (releaseSession: () => void): Promise<T> => {
            let delegated = false;
            const startHeld = () => {
              delegated = true;
              timerDelegated = true;
              const endActive = markActive();
              const { result } = runWithOperationHold(
                (hold) => ({ hold }),
                (op) =>
                  this.opContext.run({ hold: op.hold, inSessionWrite: true }, () =>
                    task(cancelSignal),
                  ),
                () => {
                  endActive();
                  releaseSession();
                },
              );
              return result;
            };
            try {
              queueSignal.throwIfAborted();
              if (normalized.open) {
                return (async () => {
                  try {
                    this.assertNoRemoteHandoff();
                    await this.getBrowser(queueSignal);
                    queueSignal.throwIfAborted();
                    return await startHeld();
                  } finally {
                    if (!delegated) releaseSession();
                  }
                })();
              }
              return startHeld();
            } catch (error) {
              if (!delegated) releaseSession();
              return Promise.reject(error);
            }
          };
          const immediateWrite = this.lifecycle.tryAcquireWrite(normalized.blockInterrupts);
          if (immediateWrite) return runExclusiveBody(immediateWrite);
          const releaseSession = await this.lifecycle.acquireWrite(queueSignal, {
            waitBudgets: [this.waitBudget],
            bypassLimit: normalized.bypassLimit,
            blockInterrupts: normalized.blockInterrupts,
          });
          return runExclusiveBody(releaseSession);
        }

        case 'read': {
          const releaseSession = await this.lifecycle.acquireRead(queueSignal, {
            waitBudgets: [this.waitBudget],
            bypassLimit: normalized.bypassLimit,
          });
          return withSessionHandoff(releaseSession, async (hooks) => {
            queueSignal.throwIfAborted();
            if (normalized.open) {
              this.assertNoRemoteHandoff();
              await this.getBrowser(queueSignal);
            }
            return this.browserScheduler().runRead(
              queueSignal,
              (op) => this.opContext.run({ hold: op.hold }, () => task(cancelSignal)),
              {
                sessionWaitBudget: this.waitBudget,
                bypassLimit: normalized.bypassLimit,
                ...hooks,
              },
            );
          });
        }

        case 'open': {
          this.assertNoRemoteHandoff();
          if (normalized.beforeOpen) {
            await normalized.beforeOpen(queueSignal);
            normalized.onOpenGuarded?.();
          }
          queueSignal.throwIfAborted();
          this.assertNoRemoteHandoff();
          let recoveredReported = false;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (normalized.recoverExitedBrowser && (this.browser?.closed || this.pendingRecovery)) {
              const releaseWrite = await this.lifecycle.acquireWrite(queueSignal, {
                waitBudgets: [this.waitBudget],
                bypassLimit: normalized.bypassLimit,
                blockInterrupts: true,
              });
              let writeDelegated = false;
              try {
                queueSignal.throwIfAborted();
                if (this.browser?.closed || this.pendingRecovery) {
                  writeDelegated = true;
                  this.activeOps++;
                  this.changes.emit();
                  const { result: recResult } = runWithOperationHold(
                    (hold) => ({ hold }),
                    async (op) => {
                      const didRecover = await this.recoverExitedBrowserUnderWrite(
                        queueSignal,
                        op.hold,
                      );
                      if (didRecover && !recoveredReported) {
                        recoveredReported = true;
                        normalized.onRecovered?.();
                      }
                    },
                    () => {
                      this.activeOps--;
                      this.changes.emit();
                      releaseWrite();
                    },
                  );
                  await recResult;
                }
              } finally {
                if (!writeDelegated) releaseWrite();
              }
            }

            const releaseSession = await this.lifecycle.acquireRead(queueSignal, {
              waitBudgets: [this.waitBudget],
              bypassLimit: normalized.bypassLimit,
            });
            let retryRecovery = false;
            const opened = await withSessionHandoff(releaseSession, async (hooks) => {
              queueSignal.throwIfAborted();
              this.assertNoRemoteHandoff();
              if (
                attempt === 0 &&
                normalized.recoverExitedBrowser &&
                (this.browser?.closed || this.pendingRecovery)
              ) {
                retryRecovery = true;
                return undefined as T;
              }
              if (normalized.open !== false) await this.getBrowser(queueSignal);
              return this.browserScheduler().runOpen(
                queueSignal,
                (op: OpenOperationHandle) =>
                  this.opContext.run(
                    { hold: op.hold, claimNewTab: op.claimNewTab, holdPermit: op.holdPermit },
                    () => task(cancelSignal),
                  ),
                {
                  sessionWaitBudget: this.waitBudget,
                  bypassLimit: normalized.bypassLimit,
                  ...hooks,
                },
              );
            });
            if (!retryRecovery) return opened;
          }
          throw new DisconnectedError('Browser disconnected during open recovery');
        }

        case 'tab':
        case 'tab_shared': {
          const isShared = mode === 'tab_shared';
          const releaseSession = await this.lifecycle.acquireRead(queueSignal, {
            waitBudgets: [this.waitBudget],
            bypassLimit: normalized.bypassLimit,
          });
          return withSessionHandoff(releaseSession, async (hooks) => {
            queueSignal.throwIfAborted();
            if (normalized.open) {
              this.assertNoRemoteHandoff();
              await this.getBrowser(queueSignal);
            }
            const targetTab =
              normalized.tabId === undefined ||
              normalized.tabId === '' ||
              normalized.tabId === 'active'
                ? await this.resolveActiveTab(queueSignal)
                : this.tab(normalized.tabId);
            if (targetTab.closed) {
              throw new DisconnectedError(`Tab "${normalized.tabId ?? 'active'}" is closed`);
            }
            const tabTask = async (op: { hold: (work: Promise<unknown>) => void }) => {
              if (targetTab.closed || !this.tabs().includes(targetTab)) {
                throw new DisconnectedError(
                  `Tab "${this.registry.peekTabAlias(targetTab.id) ?? targetTab.id}" closed before operation started`,
                );
              }
              if (targetTab.context) {
                await bounded(
                  this.downloadTracker.prepareContext(targetTab.context),
                  { signal: queueSignal },
                  'Preparing download context',
                );
              }
              return this.opContext.run({ hold: op.hold, boundTab: targetTab }, () =>
                task(cancelSignal),
              );
            };
            const scheduleOpts = {
              sessionWaitBudget: this.waitBudget,
              bypassLimit: normalized.bypassLimit,
              ...hooks,
            };
            return isShared
              ? this.browserScheduler().runOnTabShared(
                  targetTab.id,
                  queueSignal,
                  tabTask,
                  scheduleOpts,
                )
              : this.browserScheduler().runOnTab(targetTab.id, queueSignal, tabTask, scheduleOpts);
          });
        }
      }
    })().finally(() => {
      if (!timerDelegated) clearOpTimer();
    });

    return this.track(runPromise);
  }

  private async recoverExitedBrowserUnderWrite(
    signal: AbortSignal,
    holdWrite: (work: Promise<unknown>) => void,
  ): Promise<boolean> {
    signal.throwIfAborted();
    if (this.opening) {
      await this.getBrowser(signal);
      if (this.pendingRecovery) {
        this.pendingRecovery = false;
        return true;
      }
      return false;
    }
    const existing = this.browser;
    if (!existing) {
      if (!this.pendingRecovery) {
        await this.getBrowser(signal);
        return false;
      }
      if (this.effectiveReadOnly || this.effectiveToolset === 'inspect') {
        throw new DisconnectedError(
          'Browser disconnected; restart the read-only MCP session to reconnect',
        );
      }
      await this.getBrowser(signal);
      this.pendingRecovery = false;
      return true;
    }
    if (!existing.closed) {
      this.pendingRecovery = false;
      return false;
    }
    if (this.effectiveReadOnly || this.effectiveToolset === 'inspect') {
      await this.getBrowser(signal);
      return false;
    }
    const proc = existing.owned ? existing.process : undefined;
    if (!proc) {
      throw new DisconnectedError(
        'Browser disconnected; close or reset the browser session before reopening',
      );
    }
    if (!proc.diagnostics.exited) {
      await proc.waitForExit(EXITED_BROWSER_WAIT_MS, signal);
      signal.throwIfAborted();
    }
    if (!proc.diagnostics.exited) {
      throw new DisconnectedError(
        'Browser disconnected while its Chrome process is still running; close or reset the browser session before reopening',
      );
    }
    this.pendingRecovery = true;
    const releasing = this.releaseInternal(true);
    holdWrite(
      this.track(
        releasing.then(
          () => {},
          () => {},
        ),
      ),
    );
    await bounded(releasing, { signal }, 'Releasing exited browser');
    signal.throwIfAborted();
    await this.getBrowser(signal);
    this.pendingRecovery = false;
    return true;
  }

  interrupt<T>(
    signal: AbortSignal,
    task: (signal: AbortSignal) => Promise<T>,
    setupSignal?: AbortSignal,
  ): Promise<T> {
    return this.runWithDeadline(signal, setupSignal, task, { mode: 'interrupt' });
  }

  /** True once a browser launch or external connection has been attached to this session. */
  get started(): boolean {
    return this.browser !== undefined;
  }

  async getBrowser(signal: AbortSignal): Promise<Browser> {
    signal.throwIfAborted();
    const joinOpening = (state: OpeningState): Promise<Browser> => {
      if (!state.waiters.has(signal)) {
        const onAbort = () => {
          state.waiters.delete(signal);
          if (state.waiters.size === 0 && !state.controller.signal.aborted) {
            state.controller.abort(abortReason(signal));
          }
        };
        state.waiters.set(signal, onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      return bounded(state.promise, { signal }, 'Connecting browser').finally(() => {
        const onAbort = state.waiters.get(signal);
        if (onAbort) {
          signal.removeEventListener('abort', onAbort);
          state.waiters.delete(signal);
        }
      });
    };
    while (this.opening) {
      const current = this.opening;
      if (current.controller.signal.aborted) {
        await bounded(
          current.promise.catch(() => {}),
          { signal },
          'Waiting for cancelled browser startup cleanup',
        );
        signal.throwIfAborted();
        continue;
      }
      return joinOpening(current);
    }
    if (this.browser) {
      if (this.browser.closed) {
        throw new DisconnectedError(
          this.effectiveToolset === 'inspect'
            ? 'Browser disconnected; restart the read-only MCP session to reconnect'
            : 'Browser disconnected; close or reset the browser session before reopening',
        );
      }
      return this.browser;
    }
    const options = this.options.connect ?? this.options.launch;
    const openingController = new AbortController();
    const signals = [openingController.signal, this.lifetime.signal];
    if (options?.signal) signals.push(options.signal);
    const combined = AbortSignal.any(signals);
    let state!: OpeningState;
    const promise = (async () => {
      let allocation: BrowserAllocation | undefined;
      let browser: Browser | undefined;
      let forwarder: ProxyForwarder | undefined;
      try {
        if (this.options.acquire) {
          allocation = await this.options.acquire(combined);
          browser = allocation.browser;
        } else {
          const launch = defaultMcpLaunchOptions(this.options.launch);
          if (this.options.proxy && !launch.proxyServer) {
            const parsed = new URL(this.options.proxy);
            if (parsed.username || parsed.password) {
              const creatingForwarder = ProxyForwarder.create(this.options.proxy);
              let adopted = false;
              try {
                forwarder = await bounded(
                  creatingForwarder,
                  { signal: combined },
                  'Starting proxy forwarder',
                );
                adopted = true;
              } finally {
                if (!adopted) {
                  void creatingForwarder.then(
                    (late) => {
                      if (late !== forwarder) return late.close().catch(() => {});
                    },
                    () => {},
                  );
                }
              }
              launch.proxyServer = forwarder.url;
            } else {
              launch.proxyServer = this.options.proxy;
            }
          }
          browser = await Browser.launch({
            ...launch,
            signal: combined,
          });
          this.proxyForwarder = forwarder;
        }
        if (combined.aborted) throw abortReason(combined);
        if (this.options.downloadDir && !this.effectiveReadOnly) {
          const contexts = new Set<BrowserContext>();
          if (allocation?.context) {
            contexts.add(allocation.context);
          } else {
            for (const tab of browser.tabs) if (tab.context) contexts.add(tab.context);
          }
          for (const context of contexts) {
            await bounded(
              this.downloadTracker.prepareContext(context),
              { signal: combined },
              'Preparing download context',
            );
          }
          if (combined.aborted) throw abortReason(combined);
        }
        const opened = browser;
        const openedScheduler = allocation?.scheduler ?? this.standaloneScheduler;
        const allocGen = ++this.browserGeneration;
        this.allocation = allocation;
        this.browser = opened;
        const watch = (tab: Tab) => {
          if (this.browserGeneration !== allocGen) return;
          if (this.allocation?.context && tab.context !== this.allocation.context) return;
          this.tabAlias(tab.id);
          const info = opened.targetInfo?.get(tab.id);
          const knownTitle = info?.title?.trim();
          if (knownTitle) this.registry.titles.set(tab.id, knownTitle.slice(0, 500));
          if (info?.openerId && this.registry.hasTabAlias(info.openerId)) {
            this.registry.openers.set(tab.id, info.openerId);
          }
          tab.framesManager.retired?.on((frame) => {
            if (this.browserGeneration !== allocGen) return;
            this.registry.clearFrameSnapshots(tab.id, frame.id);
          });
          tab.framesManager.changes.on((event) => {
            if (this.browserGeneration !== allocGen) return;
            if (event && !event.sameDocument && event.frame === tab.mainFrame)
              this.registry.titles.delete(tab.id);
            if (event && !event.sameDocument)
              this.registry.clearFrameSnapshots(tab.id, event.frame.id);
            this.changed('navigation', tab.id);
          });
          tab.session.on('Page.javascriptDialogOpening', (event) => {
            if (this.browserGeneration !== allocGen) return;
            this.dialogs.set(tab.id, {
              type: event.type,
              message: event.message.slice(0, 2000),
              defaultPrompt: event.defaultPrompt ?? '',
            });
            if (event.frameId) this.dialogFrames.set(tab.id, event.frameId);
            else this.dialogFrames.delete(tab.id);
            this.changed('dialog', tab.id);
          });
          tab.session.on('Page.javascriptDialogClosed', () => {
            if (this.browserGeneration !== allocGen) return;
            this.dialogs.delete(tab.id);
            this.dialogFrames.delete(tab.id);
            this.changed('dialog-closed', tab.id);
          });
          tab.session.disconnected.on(() => {
            openedScheduler.retireTab(tab.id, new DisconnectedError('Tab closed'));
            if (this.browserGeneration !== allocGen) return;
            const closedAlias = this.registry.peekTabAlias(tab.id);
            this.scopes.unbindTab(tab.id);
            this.tabLifecycle.onTabClosed(tab.id);
            this.dialogs.delete(tab.id);
            this.dialogFrames.delete(tab.id);
            if (this.lastActiveTabId === tab.id) this.lastActiveTabId = undefined;
            this.downloadTracker.onTabClosed(tab.id);
            this.registry.onTabClosed(
              tab.id,
              this.tabs().filter((t) => t.id !== tab.id),
              this.downloadTracker.activeTabIds(allocGen),
            );
            this.devtools.onTabClosed(tab.id);
            this.recordEvent('tab-closed', closedAlias);
          });
          tab.downloads.on((download) => {
            if (this.browserGeneration !== allocGen) return;
            this.downloadTracker.record(tab, download, allocGen, {
              getGeneration: () => this.browserGeneration,
              tabAlias: (id) => this.tabAlias(id),
              track: (task) => this.track(task),
              onChange: (id) => this.changed('download', id),
            });
          });
          if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
          if (this.tabLifecycle.onTabAttached(tab, this.rawOpenerId(tab))) {
            this.changed('tab-opened', tab.id);
          }
        };
        for (const tab of browser.tabs) watch(tab);
        const offCreated = browser.tabCreated.on(watch);
        const offTargetInfo = browser.cdp?.on?.('Target.targetInfoChanged', ({ targetInfo }) => {
          if (this.browserGeneration !== allocGen) return;
          if (targetInfo.type !== 'page') return;
          if (!this.registry.hasTabAlias(targetInfo.targetId)) return;
          const title = targetInfo.title.trim();
          if (title) this.registry.titles.set(targetInfo.targetId, title.slice(0, 500));
          else this.registry.titles.delete(targetInfo.targetId);
          if (targetInfo.openerId && this.registry.hasTabAlias(targetInfo.openerId))
            this.registry.openers.set(targetInfo.targetId, targetInfo.openerId);
        });
        const offTargetDestroyed = browser.cdp?.on?.('Target.targetDestroyed', ({ targetId }) => {
          if (this.browserGeneration !== allocGen) return;
          this.tabLifecycle.onTabClosed(targetId);
        });
        this.unwatch = () => {
          offCreated();
          offTargetInfo?.();
          offTargetDestroyed?.();
        };
        return browser;
      } catch (error) {
        this.unwatch?.();
        this.unwatch = undefined;
        if (allocation) await allocation.release().catch(() => {});
        else await browser?.close().catch(() => {});
        if (forwarder) {
          if (this.proxyForwarder === forwarder) this.proxyForwarder = undefined;
          await forwarder.close().catch(() => {});
        }
        this.allocation = undefined;
        this.browser = undefined;
        throw error;
      } finally {
        if (this.opening === state) this.opening = undefined;
      }
    })();
    void promise.catch(() => {});
    state = { promise, controller: openingController, waiters: new Map() };
    this.opening = state;
    return joinOpening(state);
  }

  get sessionId(): string {
    return this.registry.sessionId;
  }

  /** @internal Snapshot of live session, browser, and context identity for multi-phase open checks. */
  liveBrowserIdentity():
    { sessionId: string; browser: Browser; context: BrowserContext } | undefined {
    if (!this.browser || this.browser.closed) return undefined;
    return {
      sessionId: this.registry.sessionId,
      browser: this.browser,
      context: this.allocation?.context ?? this.browser.defaultContext,
    };
  }

  getTabMeta(tabId: string): TabMeta {
    return this.registry.getTabMeta(this.resolveTabId(tabId));
  }

  setTabMeta(
    tabId: string,
    patch: {
      tag?: string | null;
      protected?: boolean;
      owned?: boolean;
      creatorConnectionId?: string;
    },
  ): TabMeta {
    return this.registry.setTabMeta(this.resolveTabId(tabId), patch);
  }

  /**
   * Synchronously verifies strict CAS preconditions for `uniqueTag: true` without mutating state.
   * Rejects session mismatch, unexpected/multiple conflicts, protected conflict tabs, or stale
   * `expectedPreviousTabId`.
   */
  checkUniqueTag(options: {
    action: 'open' | 'tab_meta';
    tag: string;
    targetRawTabId?: string;
    expectedPreviousTabId?: string;
    expectedSessionId?: string;
  }): { migrateFromRawId?: string; migrateFromAlias?: string } {
    const { action, tag, targetRawTabId, expectedPreviousTabId, expectedSessionId } = options;
    if (expectedSessionId !== undefined && this.sessionId !== expectedSessionId) {
      throw new ActionBlockedError(
        `Session mismatch (expected "${expectedSessionId}", current "${this.sessionId}"); refusing unique tag "${tag}"`,
        {
          action,
          reason: 'session-mismatch',
          hint: 'Re-list tabs via browser_tabs; the browser session was recreated.',
        },
      );
    }
    const liveRawIds = new Set(this.tabs().map((t) => t.id));
    const conflicts = this.registry.findTabsByTag(tag, liveRawIds, targetRawTabId);
    const conflictAliases = conflicts.map((c) => this.tabAlias(c.rawId));
    if (conflicts.length === 0) {
      if (expectedPreviousTabId !== undefined) {
        throw new ActionBlockedError(
          `Expected previous holder "${expectedPreviousTabId}" no longer holds tag ${JSON.stringify(tag)}; refusing unique tag migration`,
          {
            action,
            reason: 'tag-conflict',
            hint: 'Re-list tabs via browser_tabs; the previous tab closed or its tag changed.',
          },
        );
      }
      return {};
    }
    if (conflicts.length > 1) {
      throw new EnrichedStepError(
        new ActionBlockedError(
          `Multiple tabs (${conflictAliases.join(', ')}) currently hold tag ${JSON.stringify(tag)}; refusing unique tag migration`,
          {
            action,
            reason: 'tag-conflict',
            hint: 'Clear duplicate tags via tab_meta first before assigning a unique tag.',
          },
        ),
        { conflictTabIds: conflictAliases },
      );
    }
    const holder = conflicts[0]!;
    const holderAlias = conflictAliases[0]!;
    if (expectedPreviousTabId === undefined) {
      throw new EnrichedStepError(
        new ActionBlockedError(
          `Tag ${JSON.stringify(tag)} is already held by tab "${holderAlias}"; pass expectedPreviousTabId="${holderAlias}" to migrate it`,
          {
            action,
            reason: 'tag-conflict',
            hint: `Inspect tab "${holderAlias}" and pass expectedPreviousTabId="${holderAlias}" if you intend to migrate the tag.`,
          },
        ),
        { conflictTabIds: [holderAlias] },
      );
    }
    const expectedRawId = this.resolveTabId(expectedPreviousTabId);
    if (expectedRawId !== holder.rawId) {
      throw new EnrichedStepError(
        new ActionBlockedError(
          `Tag ${JSON.stringify(tag)} is held by tab "${holderAlias}", not expectedPreviousTabId "${expectedPreviousTabId}"; refusing migration`,
          {
            action,
            reason: 'tag-conflict',
            hint: 'Re-list tabs via browser_tabs; tag ownership changed concurrently.',
          },
        ),
        { conflictTabIds: [holderAlias] },
      );
    }
    if (holder.meta.protected) {
      throw new EnrichedStepError(
        new ActionBlockedError(
          `Tab "${holderAlias}" holds tag ${JSON.stringify(tag)} and is protected; unprotect it before migrating`,
          {
            action,
            reason: 'tab-protected',
            hint: `Unprotect tab "${holderAlias}" via browser_navigate(action="tab_meta", protected=false) before migrating its tag.`,
          },
        ),
        { conflictTabIds: [holderAlias] },
      );
    }
    return { migrateFromRawId: holder.rawId, migrateFromAlias: holderAlias };
  }

  /**
   * Synchronous critical section for strict CAS `uniqueTag`: re-verifies preconditions, clears the
   * sole expected previous holder's tag (preserving its `protected`, `owned`, and creator metadata),
   * and applies `patch` to `targetRawTabId` with zero `await` in between.
   */
  commitUniqueTag(
    targetRawTabId: string,
    patch: {
      tag: string;
      protected?: boolean;
      owned?: boolean;
      creatorConnectionId?: string;
    },
    options: {
      action: 'open' | 'tab_meta';
      expectedPreviousTabId?: string;
      expectedSessionId?: string;
    },
  ): { meta: TabMeta; clearedTagFrom?: string[] } {
    const targetTab = this.tabs().find((t) => t.id === targetRawTabId);
    if (!targetTab || targetTab.closed) {
      throw new DisconnectedError(
        `Target tab "${this.tabAlias(targetRawTabId)}" closed before committing unique tag`,
      );
    }
    const checked = this.checkUniqueTag({
      action: options.action,
      tag: patch.tag,
      targetRawTabId,
      expectedPreviousTabId: options.expectedPreviousTabId,
      expectedSessionId: options.expectedSessionId,
    });
    if (checked.migrateFromRawId !== undefined) {
      this.registry.setTabMeta(checked.migrateFromRawId, { tag: null });
    }
    const meta = this.registry.setTabMeta(targetRawTabId, patch);
    return {
      meta,
      ...(checked.migrateFromAlias ? { clearedTagFrom: [checked.migrateFromAlias] } : {}),
    };
  }

  status(detail: TabInfoDetail = 'full'): SessionStatus {
    const connected = !!this.browser && !this.browser.closed;
    return {
      sessionId: this.registry.sessionId,
      connected,
      owned: this.browser?.owned ?? false,
      inputBlocked: connected && Boolean(this.browser!.input.blocked),
      contextId: this.allocation?.context?.id ?? null,
      queuedOperations: this.activeOps + this.waitBudget.size,
      retainedRefs: this.registry.retainedRefs,
      retainedTabAliases: this.registry.retainedTabAliases,
      tabs: this.tabs().map((t) => this.tabInfo(t, detail)),
    };
  }

  private async probeTabActivity(liveTabs: readonly Tab[], signal?: AbortSignal) {
    const probes = await Promise.all(
      liveTabs.map(async (tab) => {
        if (tab.closed || tab.crashed || this.dialogs.has(tab.id)) {
          return {
            tab,
            visible: undefined as boolean | undefined,
            focused: undefined as boolean | undefined,
            readyState: undefined as 'loading' | 'interactive' | 'complete' | undefined,
          };
        }
        try {
          const res = await tab.mainFrame.evaluate<{
            visible: boolean;
            focused: boolean;
            readyState?: string;
          }>(
            '({ visible: document.visibilityState === "visible", focused: typeof document.hasFocus === "function" ? document.hasFocus() : false, readyState: document.readyState })',
            undefined,
            { world: 'isolated', timeout: 150, signal },
          );
          if (
            res &&
            typeof res === 'object' &&
            typeof res.visible === 'boolean' &&
            typeof res.focused === 'boolean'
          ) {
            const readyState: 'loading' | 'interactive' | 'complete' | undefined =
              res.readyState === 'loading' ||
              res.readyState === 'interactive' ||
              res.readyState === 'complete'
                ? res.readyState
                : undefined;
            return { tab, visible: res.visible, focused: res.focused, readyState };
          }
        } catch {}
        return {
          tab,
          visible: undefined as boolean | undefined,
          focused: undefined as boolean | undefined,
          readyState: undefined as 'loading' | 'interactive' | 'complete' | undefined,
        };
      }),
    );
    const focusedTab = probes.find((p) => p.focused)?.tab;
    const visibleTabs = probes.filter((p) => p.visible).map((p) => p.tab);
    let activeTab: Tab | undefined = focusedTab;
    if (!activeTab && visibleTabs.length === 1) {
      activeTab = visibleTabs[0];
    } else if (!activeTab && visibleTabs.length > 1) {
      activeTab = this.fallbackActiveTab(visibleTabs);
    }
    activeTab ??= this.fallbackActiveTab(liveTabs);
    if (focusedTab || visibleTabs.length > 0) {
      this.lastActiveTabId = activeTab?.id;
    } else if (activeTab && !this.lastActiveTabId) {
      this.lastActiveTabId = activeTab.id;
    }
    return { probes, activeTab };
  }

  private toolDisabled(name: string): boolean {
    return this.options.disabledTools?.includes(name) === true;
  }

  private noOpenTabsMessage(): string {
    const hasTabs = !this.toolDisabled('browser_tabs');
    if (this.effectiveToolset === 'inspect') {
      return hasTabs
        ? 'No accessible open tabs in read-only inspect mode; connect to a browser with an open tab (with exposeExistingTabs enabled) or check browser_tabs'
        : 'No accessible open tabs in read-only inspect mode; connect to a browser with an open tab (with exposeExistingTabs enabled)';
    }
    const hasNavigate = !this.toolDisabled('browser_navigate');
    if (hasNavigate && hasTabs) {
      return 'No open tabs; call browser_navigate({ action: "open" }) or browser_tabs';
    }
    if (hasNavigate) return 'No open tabs; call browser_navigate({ action: "open" })';
    if (hasTabs) return 'No open tabs; check browser_tabs';
    return 'No open tabs are available in this session';
  }

  async resolveActiveTab(signal?: AbortSignal): Promise<Tab> {
    const liveTabs = this.tabs();
    if (!liveTabs.length) {
      throw new DisconnectedError(this.noOpenTabsMessage());
    }
    if (liveTabs.length === 1) {
      const only = liveTabs[0]!;
      this.lastActiveTabId = only.id;
      return only;
    }
    const { activeTab } = await this.probeTabActivity(liveTabs, signal);
    const resolved = activeTab ?? liveTabs.at(-1);
    if (!resolved) {
      throw new DisconnectedError(this.noOpenTabsMessage());
    }
    return resolved;
  }

  async resolveTab(tabId: string | undefined, signal?: AbortSignal): Promise<Tab> {
    const prep = (context: BrowserContext | undefined) => {
      if (!context) return Promise.resolve();
      const task = this.downloadTracker.prepareContext(context);
      return signal ? bounded(task, { signal }, 'Preparing download context') : task;
    };
    const bound = this.opContext.getStore()?.boundTab;
    if (bound) {
      if (tabId === undefined || tabId === '' || tabId === 'active') {
        if (bound.closed) throw new DisconnectedError('Tab is closed');
        await prep(bound.context);
        return bound;
      }
      if (this.resolveTabId(tabId) === bound.id) {
        if (bound.closed) throw new DisconnectedError(`Tab "${tabId}" is closed`);
        await prep(bound.context);
        return bound;
      }
      throw new Error(
        `Tab operation locked to "${this.tabAlias(bound.id)}" cannot target another tab "${tabId}"`,
      );
    }
    const tab =
      tabId === undefined || tabId === '' || tabId === 'active'
        ? await this.resolveActiveTab(signal)
        : this.tab(tabId);
    await prep(tab.context);
    return tab;
  }

  async resolveDialogTab(tabId: string | undefined, signal?: AbortSignal): Promise<Tab> {
    if (tabId === undefined || tabId === '' || tabId === 'active') {
      const dialogTabs = this.tabs().filter((t) => this.dialogs.has(t.id));
      if (dialogTabs.length === 1) return dialogTabs[0]!;
    }
    return this.resolveTab(tabId, signal);
  }

  async statusWithActivity(
    signal?: AbortSignal,
    detail: TabInfoDetail = 'full',
  ): Promise<SessionActivityStatus> {
    const base = this.status(detail);
    const liveTabs = this.tabs();
    if (!liveTabs.length) {
      return { ...base, activeTabId: null, tabs: [] };
    }
    const { probes, activeTab } = await this.probeTabActivity(liveTabs, signal);
    const byId = new Map(probes.map((p) => [p.tab.id, p]));
    const activeRawId = activeTab?.id;
    const tabs: TabActivityInfo[] = base.tabs.map((info) => {
      const rawId = this.resolveTabId(info.tabId);
      const probe = byId.get(rawId);
      return {
        ...info,
        active: rawId === activeRawId,
        ...(probe?.visible !== undefined ? { visible: probe.visible } : {}),
        ...(probe?.focused !== undefined ? { focused: probe.focused } : {}),
        ...(detail === 'full' && probe?.readyState !== undefined
          ? { readyState: probe.readyState }
          : {}),
      };
    });
    return {
      ...base,
      activeTabId: activeRawId ? this.tabAlias(activeRawId) : null,
      tabs,
    };
  }

  /**
   * Exclusive startup helper: connects or launches the browser under the session lifecycle barrier,
   * enforces remote handoff exclusivity, opens an initial tab when none exist (unless
   * `options.ensureTab === false`), and returns status.
   */
  async ensureStarted(
    signal?: AbortSignal,
    options: { ensureTab?: boolean; url?: string } = {},
  ): Promise<SessionActivityStatus> {
    this.assertNoRemoteHandoff();
    const callerSignal = signal ?? new AbortController().signal;
    return this.run(
      callerSignal,
      async (combined) => {
        this.assertNoRemoteHandoff();
        if (options.ensureTab !== false && this.tabs().length === 0) {
          await this.newTab(combined, options.url ?? 'about:blank');
        }
        return this.statusWithActivity(combined);
      },
      { mode: 'exclusive', open: true },
    );
  }

  private ownedTabs(): Tab[] {
    return (this.browser?.tabs ?? []).filter(
      (t) => !this.allocation?.context || t.context === this.allocation.context,
    );
  }

  tabs(): Tab[] {
    return this.ownedTabs().filter((t) => this.tabLifecycle.isVisible(t.id));
  }

  async newTab(
    signal: AbortSignal,
    url = 'about:blank',
    options: NewTabOptions & {
      tag?: string;
      protected?: boolean;
      ephemeralScopeId?: string;
      creatorConnectionId?: string;
      prepareTab?: (tab: Tab, step: () => WaitOptions) => Promise<void>;
    } = {},
  ): Promise<Tab> {
    const {
      tag,
      protected: isProtected,
      ephemeralScopeId,
      creatorConnectionId,
      prepareTab,
      ...newTabOpts
    } = options;
    const baseSignal =
      newTabOpts.signal && newTabOpts.signal !== signal
        ? AbortSignal.any([signal, newTabOpts.signal])
        : signal;
    const step = budget({ timeout: newTabOpts.timeout, signal: baseSignal }, 'Opening tab');
    const browserWait = step();
    const browser = await boundedSignal(
      (connectSignal) => this.getBrowser(connectSignal),
      browserWait,
      'Connecting browser',
    );
    const context = this.allocation?.context ?? browser.defaultContext;
    const prepareWait = step();
    await bounded(
      this.downloadTracker.prepareContext(context),
      prepareWait,
      'Preparing download context',
    );
    const openWait = step();
    const scheduler = this.browserScheduler();
    const opStore = this.opContext.getStore();
    const tab = await this.tabLifecycle.createTab(
      context,
      url,
      { ...newTabOpts, ...openWait },
      {
        browser,
        background: newTabOpts.background === true,
        claimNewTab: opStore?.claimNewTab,
        holdPermit: opStore?.holdPermit,
        holdTab: (targetId, closing) => scheduler.holdTab(targetId, closing),
        ...(prepareTab ? { prepareTab } : {}),
      },
    );
    this.registry.setTabMeta(tab.id, {
      owned: true,
      ...(tag !== undefined ? { tag } : {}),
      ...(isProtected !== undefined ? { protected: isProtected } : {}),
      ...(creatorConnectionId !== undefined ? { creatorConnectionId } : {}),
    });
    if (ephemeralScopeId !== undefined) {
      this.scopes.bind(ephemeralScopeId, tab.id);
    }
    if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
    const hasLiveActive =
      this.lastActiveTabId !== undefined &&
      this.tabs().some((t) => t.id === this.lastActiveTabId && !t.closed);
    if (!newTabOpts.background || !hasLiveActive) {
      this.lastActiveTabId = tab.id;
    }
    return tab;
  }

  beginHandoff(tabId: string): string {
    const tab = this.tab(tabId);
    if (!this.options.humanInteraction && this.options.launch?.headless !== false)
      throw new Error('Human interaction requires an explicitly accessible browser UI');
    for (const [id, handoff] of this.handoffs)
      if (handoff.expires < Date.now()) this.handoffs.delete(id);
    if (this.handoffs.size >= 64) throw new Error('Handoff capacity reached');
    const id = randomUUID();
    this.handoffs.set(id, { tabId: tab.id, expires: Date.now() + 300000, completed: false });
    return id;
  }

  handoff(token: string, tabId: string, complete = false) {
    const rawTabId = this.resolveTabId(tabId);
    const state = this.handoffs.get(token);
    if (!state || state.tabId !== rawTabId || state.expires < Date.now())
      throw new Error('Invalid or expired handoff state');
    if (complete) state.completed = true;
    return state;
  }

  forgetFrontTab(): void {
    if (this.browser) this.browser.frontTab = undefined;
  }

  dialog(tabId: string) {
    return this.dialogs.get(this.resolveTabId(tabId)) ?? null;
  }

  /** @internal Raw CDP `frameId` of the active JS dialog, if reported by Chrome. */
  dialogFrameId(tabId: string): string | undefined {
    return this.dialogFrames.get(this.resolveTabId(tabId));
  }

  clearHandledDialog(
    tabId: string,
    handled: { type: string; message: string; defaultPrompt: string } | null,
  ): void {
    const rawId = this.resolveTabId(tabId);
    if (handled && this.dialogs.get(rawId) === handled) {
      this.dialogs.delete(rawId);
      this.dialogFrames.delete(rawId);
    }
  }

  private rawOpenerId(tab: Tab): string | undefined {
    return this.registry.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
  }

  private openerAlias(tab: Tab): string | undefined {
    const openerRaw = this.rawOpenerId(tab);
    return openerRaw && this.registry.hasTabAlias(openerRaw) ? this.tabAlias(openerRaw) : undefined;
  }

  openerTab(tab: Tab): Tab | undefined {
    const openerRaw = this.rawOpenerId(tab);
    if (!openerRaw) return undefined;
    return this.tabs().find((t) => t.id === openerRaw && !t.closed);
  }

  /** Returns true when `tabId` is bound to a connection-scoped ephemeral lifetime. */
  isEphemeralTab(tabId: string): boolean {
    return this.scopes.scopeOf(this.resolveTabId(tabId)) !== undefined;
  }

  /**
   * Automatically initiates cleanup of all still-open tabs bound to `scopeId` when its persistent
   * client connection closes. Retains scope ownership and records a diagnostic event if closing a
   * tab fails. Returns `undefined` synchronously if no tabs are bound to `scopeId`.
   */
  reapScope(scopeId: string): Promise<void> | undefined {
    const rawIds = this.scopes.tabsOf(scopeId);
    if (rawIds.length === 0) return undefined;
    if (this.closing || !this.browser || this.browser.closed) {
      for (const rawId of rawIds) this.scopes.unbindTab(rawId);
      return undefined;
    }
    const closingTask = (async () => {
      await Promise.allSettled(
        rawIds.map(async (rawId) => {
          const live = this.tabs().find((t) => t.id === rawId && !t.closed);
          if (!live) {
            this.scopes.unbindTab(rawId);
            return;
          }
          try {
            await this.run(
              new AbortController().signal,
              async () => {
                if (live.closed) return;
                const closing = live.close();
                this.holdTab(live.id, closing);
                await closing;
              },
              { mode: 'tab', tabId: rawId, bypassLimit: true },
            );
            this.scopes.unbindTab(rawId);
          } catch (error) {
            if (live.closed) {
              this.scopes.unbindTab(rawId);
            } else {
              this.changed(
                'ephemeral-reap-failed',
                rawId,
                error instanceof Error ? error.message : String(error),
              );
            }
          }
        }),
      );
    })();
    return this.track(closingTask);
  }

  tabInfo(tab: Tab, detail: TabInfoDetail = 'full'): TabInfo {
    const input = tab.inputBehavior.lastReport;
    const title = this.registry.tabTitle(tab);
    const openerTabId = this.openerAlias(tab);
    const meta = this.registry.getTabMeta(tab.id);
    const isEphemeral = this.scopes.scopeOf(tab.id) !== undefined;
    return {
      tabId: this.tabAlias(tab.id),
      url: tab.url,
      ...(title ? { title } : {}),
      ...(openerTabId ? { openerTabId } : {}),
      ...(meta.tag !== undefined ? { tag: meta.tag } : {}),
      protected: meta.protected,
      owned: meta.owned,
      ...(isEphemeral ? { ephemeral: 'connection' as const } : {}),
      ...(detail === 'full'
        ? {
            inputPolicy: cloneInputPolicy(tab.inputBehavior.policy),
            lastInput: input && {
              action: input.action,
              status: input.status,
              events: input.events,
              completedSegments: input.completedSegments,
              cleanup: input.cleanup,
            },
          }
        : {}),
      dialog: this.dialogs.get(tab.id) ?? null,
      frames: tab.frames.map((f) => ({
        frameId: this.frameAlias(f.id),
        parentId: f.parentId ? this.frameAlias(f.parentId) : null,
        ...(f.name ? { name: f.name } : {}),
        url: f.url,
        generation: f.generation,
      })),
    };
  }

  tab(id: string): Tab {
    const raw = this.resolveTabId(id);
    const tab = this.tabs().find((t) => t.id === raw);
    if (!tab) {
      throw new DisconnectedError(
        this.toolDisabled('browser_tabs')
          ? 'Unknown or closed tab'
          : 'Unknown or closed tab; call browser_tabs',
      );
    }
    return tab;
  }

  frame(tabId: string, frameId?: string): Frame {
    const tab = this.tab(tabId);
    const rawFrame = frameId ? this.resolveFrameId(frameId) : undefined;
    const frame = rawFrame ? tab.frames.find((f) => f.id === rawFrame) : tab.mainFrame;
    if (!frame) {
      const hintTools = [
        ...(this.toolDisabled('browser_tabs') ? [] : ['browser_tabs']),
        ...(this.toolDisabled('browser_snapshot') ? [] : ['browser_snapshot']),
      ];
      const refreshHint = hintTools.length ? `; refresh ${hintTools.join(' or ')}` : '';
      const migrationHint = frameId
        ? ', or use frame: { name } to match a child iframe by name (e.g. {"frame":{"name":"checkout"}})'
        : '';
      throw new StaleElementError(`Unknown frame${refreshHint}${migrationHint}`, {
        reason: 'frame-detached',
      });
    }
    return frame;
  }

  matchFrames(tab: Tab, target: FrameTarget = {}): Frame[] {
    if (target.frameId !== undefined && target.frame !== undefined) {
      throw new TypeError('Give either "frameId" or "frame", not both');
    }
    if (target.frame !== undefined) {
      const { name, url } = target.frame;
      if (name === undefined && url === undefined) {
        throw new TypeError('"frame" requires at least one of "name" or "url"');
      }
      return tab.frames.filter(
        (f) =>
          !f.detached &&
          f !== tab.mainFrame &&
          (name === undefined || f.name === name) &&
          (url === undefined || matchGlob(url, f.url, false)),
      );
    }
    if (target.frameId !== undefined) {
      const raw = this.resolveFrameId(target.frameId);
      const byId = tab.frames.find((f) => !f.detached && f.id === raw);
      return byId ? [byId] : [];
    }
    return [tab.mainFrame];
  }

  resolveFrameTarget(tabId: string, target: FrameTarget = {}): Frame {
    const tab = this.tab(tabId);
    const matches = this.matchFrames(tab, target);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const list = matches
        .map(
          (f) =>
            `${this.frameAlias(f.id)}${f.name ? ` name=${JSON.stringify(f.name)}` : ''} (${f.url || 'about:blank'})`,
        )
        .join('; ');
      throw new ActionabilityError(
        `Ambiguous frame selector matched ${matches.length} frames: ${list}. Narrow "frame" or pass an explicit "frameId".`,
      );
    }
    if (target.frame) {
      throw new StaleElementError(`No child frame matched ${JSON.stringify(target.frame)}`, {
        reason: 'frame-detached',
      });
    }
    return this.frame(tabId, target.frameId);
  }

  assertLogicalFrameMatches(frame: Frame, selector: FrameLocator, context: string): void {
    const matches = this.matchFrames(frame.tab, { frame: selector });
    if (matches.length > 1) {
      const list = matches
        .map(
          (f) =>
            `${this.frameAlias(f.id)}${f.name ? ` name=${JSON.stringify(f.name)}` : ''} (${f.url || 'about:blank'})`,
        )
        .join('; ');
      throw new ActionabilityError(
        `Ambiguous frame selector matched ${matches.length} frames ${context}: ${list}. Narrow "frame" or pass an explicit "frameId".`,
      );
    }
    if (matches.length !== 1 || matches[0] !== frame) {
      throw new StaleElementError(
        `Logical frame ${JSON.stringify(selector)} no longer matched target frame ${context}`,
        { reason: frame.detached ? 'frame-detached' : 'context-gone' },
      );
    }
  }

  assertNoRemoteHandoff(): void {
    if (this.remote) {
      throw new HandoffActiveError(
        `A person is operating this browser (handoff ${this.remote.id}); call browser_handoff({ action: "wait", handoffId: "${this.remote.id}" })`,
        { handoffId: this.remote.id },
      );
    }
  }

  addRef(element: Element, meta?: RefMeta): string {
    return this.registry.addRef(element, meta);
  }

  refMeta(ref: string): RefMeta | undefined {
    return this.registry.getRefMeta(ref);
  }

  hasRef(tab: Tab, ref: string): boolean {
    return this.registry.hasRef(tab, ref);
  }

  /** @internal */
  recordEditTarget(element: Element, receipt: EditTargetReceipt): void {
    this.editTargets.set(element, receipt);
  }

  /** @internal */
  lastEditTarget(element: Element): EditTargetReceipt | undefined {
    return this.editTargets.get(element);
  }

  markSensitiveElement(element: Element, editedElement?: Element): void {
    this.registry.markSensitiveElement(element);
    const child = editedElement ?? this.editTargets.get(element)?.editedElement;
    if (child) {
      this.registry.markSensitiveElement(child);
    }
  }

  isSensitiveElement(element: Element): boolean {
    if (this.registry.isSensitiveElement(element)) return true;
    const child = this.editTargets.get(element)?.editedElement;
    return child ? this.registry.isSensitiveElement(child) : false;
  }

  lookupRef(tabId: string, ref: string): { tab: Tab; element: Element; meta?: RefMeta } {
    const tab = this.tab(tabId);
    const stored = this.registry.lookupRef(tab, ref);
    return { tab, element: stored.element, meta: stored.meta };
  }

  element(tabId: string, ref: string): Element {
    const { element } = this.lookupRef(tabId, ref);
    element.assertValid();
    return element;
  }

  private domProbeHost(): DomProbeHost {
    return {
      selectedClassPattern: this.options.selectedClassPattern,
      addRef: (element, meta) => this.addRef(element, meta),
      refMeta: (ref) => this.refMeta(ref),
      element: (tabId, ref) => this.element(tabId, ref),
      frame: (tabId, frameId) => this.frame(tabId, frameId),
      frameAlias: (rawId) => this.frameAlias(rawId),
      resolveFrameTarget: (tabId, target) => this.resolveFrameTarget(tabId, target),
      assertLogicalFrameMatches: (frame, selector, context) =>
        this.assertLogicalFrameMatches(frame, selector, context),
    };
  }

  findStaleCandidates(
    tab: Tab,
    meta: RefMeta | undefined,
    signal: AbortSignal,
  ): Promise<ElementDescription[]> {
    return findStaleCandidates(this.domProbeHost(), tab, meta, signal);
  }

  async describe(
    element: Element,
    wait: WaitOptions = {},
    preKnownAx?: { role: string; name: string },
  ): Promise<ElementDescription> {
    const preKnown = preKnownAx ? new Map([[element, preKnownAx]]) : undefined;
    const [described] = await this.describeMany([element], wait, preKnown);
    if (!described) {
      throw new StaleElementError('Element is no longer available', { reason: 'node-detached' });
    }
    return described;
  }

  describeMany(
    elements: readonly Element[],
    wait: WaitOptions = {},
    preKnownAx?: ReadonlyMap<Element, { role: string; name: string }>,
  ): Promise<ElementDescription[]> {
    return describeElements(this.domProbeHost(), elements, wait, preKnownAx);
  }

  findByRole(
    frame: Frame,
    roleQuery: RoleQuery,
    wait: WaitOptions = {},
    options: { limit?: number; visible?: boolean; enabled?: boolean } = {},
  ): Promise<Array<{ element: Element; role: string; name: string }>> {
    return findElementsByRole(frame, roleQuery, wait, options);
  }

  diagnoseObstruction(
    element: Element,
    signal: AbortSignal,
  ): Promise<ObstructionDiagnostic | undefined> {
    return diagnoseElementObstruction(this.domProbeHost(), element, signal);
  }

  findActiveModal(
    tabId: string,
    frameTarget: string | FrameTarget | undefined,
    needleLower: string | undefined,
    wait: WaitOptions,
  ): Promise<{ modal: ActiveModalSummary; frameId: string } | undefined> {
    return probeActiveModal(this.domProbeHost(), tabId, frameTarget, needleLower, wait);
  }

  private snapshotHost(): SnapshotHost {
    return {
      registry: this.registry,
      selectedClassPattern: this.options.selectedClassPattern,
      element: (tabId, ref) => this.element(tabId, ref),
      frame: (tabId, frameId) => this.frame(tabId, frameId),
      resolveFrameTarget: (tabId, target) => this.resolveFrameTarget(tabId, target),
      assertLogicalFrameMatches: (frame, locator, context) =>
        this.assertLogicalFrameMatches(frame, locator, context),
      frameAlias: (frameId) => this.frameAlias(frameId),
      addRef: (element, meta) => this.addRef(element, meta),
      compactTabInfo: (tab) => this.tabInfo(tab, 'compact'),
    };
  }

  /** @internal Executes a pre-normalized `SnapshotQuery`. */
  snapshotQuery(
    tabId: string,
    query: SnapshotQuery,
    wait: WaitOptions,
    updateDiffBaseline = true,
  ): Promise<Snapshot> {
    return executeSnapshot(this.snapshotHost(), tabId, query, wait, updateDiffBaseline);
  }

  /** @internal Executes a pre-normalized diff `SnapshotQuery`. */
  snapshotDiffQuery(
    tabId: string,
    query: SnapshotQuery,
    wait: WaitOptions,
  ): Promise<
    { isDiff: true; diff: SnapshotDiff; snapshot: Snapshot } | { isDiff: false; snapshot: Snapshot }
  > {
    return executeSnapshotDiff(this.snapshotHost(), tabId, query, wait);
  }

  async snapshot(
    tabId: string,
    options: SnapshotOptions,
    wait: WaitOptions,
    updateDiffBaseline = true,
  ): Promise<Snapshot> {
    return this.snapshotQuery(
      tabId,
      snapshotQueryFromOptions(options, 'snapshot'),
      wait,
      updateDiffBaseline,
    );
  }

  latestInteractiveDiffScope(
    tabId: string,
    frameTarget?: string | FrameTarget,
  ): InteractiveDiffScope | undefined {
    const frame =
      typeof frameTarget === 'string'
        ? this.frame(tabId, frameTarget)
        : frameTarget
          ? this.resolveFrameTarget(tabId, frameTarget)
          : this.frame(tabId, undefined);
    return this.registry.latestInteractiveScope(frame.tab.id, frame.id, frame.generation);
  }

  snapshotScopeById(
    tabId: string,
    snapshotId: string,
    frameTarget?: string | FrameTarget,
  ): SnapshotHistoryScope | undefined {
    const frame =
      typeof frameTarget === 'string'
        ? this.frame(tabId, frameTarget)
        : frameTarget
          ? this.resolveFrameTarget(tabId, frameTarget)
          : this.frame(tabId, undefined);
    return this.registry.lookupSnapshotScope(snapshotId, frame.tab.id, frame.id, frame.generation);
  }

  async snapshotDiff(
    tabId: string,
    options: SnapshotOptions,
    wait: WaitOptions,
  ): Promise<
    { isDiff: true; diff: SnapshotDiff; snapshot: Snapshot } | { isDiff: false; snapshot: Snapshot }
  > {
    return this.snapshotDiffQuery(tabId, snapshotQueryFromOptions(options, 'snapshot'), wait);
  }

  readRefs(tabId: string, refs: readonly string[], wait: WaitOptions): Promise<ReadRefItem[]> {
    return readRefStates(this.domProbeHost(), tabId, refs, wait);
  }

  static snapshotText(snapshot: Snapshot): string {
    return renderSnapshot(snapshot);
  }

  static snapshotDiffText(diff: SnapshotDiff): string {
    return renderSnapshotDiff(diff);
  }

  private actRunnerHost(): ActRunnerHost {
    const session = this;
    return {
      get latestDownload() {
        return session.latestDownload;
      },
      get isClosing() {
        return Boolean(session.closing);
      },
      tabAlias: (rawId) => this.tabAlias(rawId),
      peekTabAlias: (rawId) => this.registry.peekTabAlias(rawId),
      openerAlias: (tab) => this.openerAlias(tab),
      dialogForRawTab: (rawTabId) => this.dialogs.get(rawTabId) ?? null,
      downloadsSince: (rawTabId, afterSeq) =>
        this.downloadTracker.since(this.browserGeneration, rawTabId, afterSeq),
      beginTabMutation: (tab) => this.beginTabMutation(tab),
      attributedNewTabs: (scope) => this.attributedNewTabs(scope),
      recordEvent: (type, displayTabId, error) => this.recordEvent(type, displayTabId, error),
      track: (task) => this.track(task),
      holdCurrent: (work) => this.holdCurrent(work),
    };
  }

  act<T>(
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
    return runSessionAct(this.actRunnerHost(), tab, options, action);
  }

  /** @internal Keeps only the currently executing operation's locks held until `work` settles. */
  holdCurrent(work: Promise<unknown>): void {
    const settled = this.track(
      work.then(
        () => {},
        () => {},
      ),
    );
    this.opContext.getStore()?.hold(settled);
  }

  /** @internal Keeps `tabId`'s Level-3 FIFO queue slot occupied until `work` settles. */
  holdTab(tabId: string, work: Promise<unknown>): void {
    this.browserScheduler().holdTab(tabId, work);
  }

  /** @internal Begins a tracked tab-mutation observation window for concurrency-safe `newTabs` attribution. */
  beginTabMutation(tab: Tab): { scope: NewTabAttributionScope; end: () => void } {
    return this.tabLifecycle.beginMutation(
      tab,
      this.tabs().map((t) => t.id),
    );
  }

  /** @internal Unified `newTabs` attribution shared across `session.act`, `browser_act`, and `expect.newTab`. */
  attributedNewTabs(scope: NewTabAttributionScope): Tab[] {
    return this.tabLifecycle.attributedNewTabs(scope, this.tabs(), (tab) => this.rawOpenerId(tab));
  }

  readTextFile(file: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    return readTextFileInDir(this.options.uploadDir, file, options);
  }

  uploadPaths(files: string[]): Promise<string[]> {
    return resolveUploadPaths(this.options.uploadDir, files);
  }

  context(tab?: Tab): BrowserContext {
    if (tab) return tab.context;
    if (this.allocation?.context) return this.allocation.context;
    if (!this.browser || this.browser.closed) {
      throw new DisconnectedError(
        this.effectiveToolset === 'inspect' || this.toolDisabled('browser_navigate')
          ? 'No browser is connected yet'
          : 'No browser yet; call browser_navigate({ action: "open" }) first',
      );
    }
    return this.browser.defaultContext;
  }

  downloadList(options: { tabId?: string; filter?: string } = {}): DownloadEntry[] {
    const liveTabIds = new Set(this.tabs().map((t) => t.id));
    const rawTabId = options.tabId ? this.resolveTabId(options.tabId) : undefined;
    return this.downloadTracker.list(
      { rawTabId, filter: options.filter },
      liveTabIds,
      this.browserGeneration,
    );
  }

  getDownload(id: string): DownloadEntry | undefined {
    const liveTabIds = new Set(this.tabs().map((t) => t.id));
    return this.downloadTracker.get(id, liveTabIds, this.browserGeneration);
  }

  get latestDownload(): number {
    return this.downloadTracker.latestSequence;
  }

  waitForDownload(
    tabId: string,
    after: number | undefined,
    wait: WaitOptions,
    options: { filter?: string; advanceCursor?: boolean } = {},
  ): Promise<DownloadEntry> {
    const tab = this.tab(tabId);
    return this.downloadTracker.wait(
      tab,
      after,
      wait,
      options,
      this.browserGeneration,
      () => this.browserGeneration,
      this.changes,
    );
  }

  capture(tabId: string, action: 'start' | 'stop' | 'clear'): Promise<boolean> {
    return this.devtools.captureNetwork(this.tab(tabId), action);
  }

  captured(
    tabId: string,
    filterOrOptions: string | NetworkReadOptions | undefined,
    limit = 50,
    canStartCapture?: boolean,
  ) {
    return this.devtools.readNetwork(this.tab(tabId), filterOrOptions, limit, canStartCapture);
  }

  networkBody(
    tabId: string,
    requestId: string,
    maxBytes?: number,
    wait: WaitOptions = {},
    canStartCapture?: boolean,
  ): Promise<NetworkBodyResult> {
    return this.devtools.networkBody(this.tab(tabId), requestId, maxBytes, wait, canStartCapture);
  }

  consoleCapture(
    tabId: string,
    action: 'start' | 'stop' | 'clear',
    options: { includeRuntime?: boolean } = {},
    wait: WaitOptions = {},
  ): Promise<{ capturing: boolean; runtimeEnabled: boolean }> {
    return this.devtools.consoleCapture(this.tab(tabId), action, options, wait);
  }

  consoleRead(tabId: string, options: ConsoleReadOptions, canStartCapture?: boolean) {
    return this.devtools.consoleRead(this.tab(tabId), options, canStartCapture);
  }

  /** @internal Returns a reusable `IsolatedWorldPool` for `cdpSession`. */
  worldPoolFor(cdpSession: Session): IsolatedWorldPool {
    let pool = this.worldPools.get(cdpSession);
    if (!pool) {
      pool = new IsolatedWorldPool(cdpSession);
      this.worldPools.set(cdpSession, pool);
      cdpSession.disconnected.on(() => {
        pool?.dispose();
        this.worldPools.delete(cdpSession);
      });
    }
    return pool;
  }

  async release(): Promise<void> {
    if (this.opContext.getStore()?.inSessionWrite) {
      return this.releaseInternal(false);
    }
    const releaseWrite = await this.lifecycle.acquireWrite(new AbortController().signal, {
      bypassLimit: true,
      blockInterrupts: true,
    });
    try {
      return await this.releaseInternal(false);
    } finally {
      releaseWrite();
    }
  }

  private releaseInternal(preservePendingRecovery: boolean): Promise<void> {
    if (!preservePendingRecovery) this.pendingRecovery = false;
    return (this.releasing ??= (async () => {
      try {
        await this.remote?.end('released');
        const scheduler = this.browserScheduler();
        for (const tab of this.ownedTabs()) {
          scheduler.retireTab(tab.id, new DisconnectedError('Browser session released'));
        }
        this.registry.clear();
        this.scopes.clear();
        this.tabLifecycle.reset();
        for (const pool of this.worldPools.values()) pool.dispose();
        this.worldPools.clear();
        this.lastActiveTabId = undefined;
        this.downloadTracker.clearCursors();
        this.dialogs.clear();
        this.dialogFrames.clear();
        this.unwatch?.();
        this.unwatch = undefined;
        this.handoffs.clear();
        await this.devtools.clear();
        const browser = this.browser;
        this.browserGeneration++;
        this.browser = undefined;
        const allocation = this.allocation;
        this.allocation = undefined;
        const forwarder = this.proxyForwarder;
        this.proxyForwarder = undefined;
        try {
          if (allocation) await allocation.release();
          else if (browser) {
            await this.standaloneScheduler.runExclusive(
              new AbortController().signal,
              () => browser.close(),
              { bypassLimit: true, blockInterrupts: true },
            );
          }
        } catch (error) {
          if (!allocation && browser?.needsClose) this.browser = browser;
          throw error;
        } finally {
          await forwarder?.close().catch(() => {});
        }
        this.changed('released');
      } finally {
        this.releasing = undefined;
      }
    })());
  }

  dispose(): Promise<void> {
    return (this.closing ??= (async () => {
      try {
        this.lifetime.abort(new DisconnectedError('MCP session closed'));
        await this.opening?.promise.catch(() => {});
        const scheduler = this.browserScheduler();
        for (const tab of this.ownedTabs()) {
          scheduler.retireTab(tab.id, new DisconnectedError('MCP session closed'));
        }
        await Promise.all([...this.tasks].map((t) => t.catch(() => {})));
        await this.release();
      } catch (error) {
        this.closing = undefined;
        throw error;
      } finally {
        this.changes.clear();
      }
    })());
  }
}
