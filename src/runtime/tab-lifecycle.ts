import type { Browser, NewTabOptions } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import { DisconnectedError, TimeoutError } from '../errors.ts';
import type { Tab } from '../page/tab.ts';
import { abortReason, type WaitOptions } from '../utils.ts';

/** Captures a tab-mutation observation window for concurrency-safe `newTabs` attribution. */
export interface NewTabAttributionScope {
  readonly tabId: string;
  readonly beforeTabs: ReadonlySet<string>;
  readonly startEpoch: number;
  readonly hadConcurrentPeers: boolean;
}

/** Scheduler and browser hooks passed by `BrowserMcpSession.newTab()` into `TabLifecycleTracker.createTab()`. */
export interface TabCreateHooks {
  readonly browser: Browser;
  readonly background: boolean;
  readonly claimNewTab?: (targetId: string) => boolean;
  readonly holdPermit?: (work: Promise<unknown>) => void;
  readonly holdTab: (targetId: string, work: Promise<unknown>) => void;
  readonly prepareTab?: (tab: Tab, step: () => WaitOptions) => Promise<void>;
}

/**
 * Unified MCP-internal tab creation, visibility isolation, late-cleanup recovery, and `newTabs`
 * attribution tracker. Keeps all explicit `open` and concurrent tab-mutation invariants in one
 * place so `BrowserMcpSession` does not coordinate scattered counters and target sets.
 */
export class TabLifecycleTracker {
  private generation = 0;
  private mutationEpoch = 0;
  private activeMutations = new Map<string, number>();
  private activeOpens = new Set<symbol>();
  private pendingCreates = new Set<symbol>();
  private unconfirmedCreateTabIds = new Set<string>();
  private abandonedCreateTabIds = new Set<string>();
  private explicitlyOpenedTabIds = new Set<string>();
  private readonly onTabVisible: (targetId: string) => void;

  constructor(onTabVisible: (targetId: string) => void) {
    this.onTabVisible = onTabVisible;
  }

  /** Returns true when `targetId` should be exposed in MCP tab lists and target lookups. */
  isVisible(targetId: string): boolean {
    return !this.unconfirmedCreateTabIds.has(targetId) && !this.abandonedCreateTabIds.has(targetId);
  }

  /**
   * Registers a newly attached tab. Returns `true` if it is immediately visible (caller should emit
   * `tab-opened`), or `false` if it is hidden while an explicit `about:blank` create or teardown is
   * in flight.
   */
  onTabAttached(tab: Tab, openerId: string | undefined): boolean {
    if (this.abandonedCreateTabIds.has(tab.id)) return false;
    const isUnconfirmedCreate =
      this.pendingCreates.size > 0 &&
      (!tab.url || tab.url === 'about:blank') &&
      openerId === undefined &&
      !this.explicitlyOpenedTabIds.has(tab.id);
    if (isUnconfirmedCreate) {
      this.unconfirmedCreateTabIds.add(tab.id);
      return false;
    }
    return true;
  }

  /** Clears per-target tracking once a tab disconnects or its CDP target is destroyed. */
  onTabClosed(targetId: string): void {
    this.unconfirmedCreateTabIds.delete(targetId);
    this.abandonedCreateTabIds.delete(targetId);
    this.explicitlyOpenedTabIds.delete(targetId);
  }

  /** Resets all tracked state on session release/recreation without risking counter underflow. */
  reset(): void {
    this.generation++;
    this.activeMutations.clear();
    this.activeOpens.clear();
    this.pendingCreates.clear();
    this.unconfirmedCreateTabIds.clear();
    this.abandonedCreateTabIds.clear();
    this.explicitlyOpenedTabIds.clear();
  }

  /** Begins a tracked tab-mutation observation window for concurrency-safe `newTabs` attribution. */
  beginMutation(
    tab: Tab,
    visibleTabIds: readonly string[],
  ): { scope: NewTabAttributionScope; end: () => void } {
    const gen = this.generation;
    const prevDepth = this.activeMutations.get(tab.id) ?? 0;
    this.activeMutations.set(tab.id, prevDepth + 1);
    if (prevDepth === 0) this.mutationEpoch++;
    const scope: NewTabAttributionScope = {
      tabId: tab.id,
      beforeTabs: new Set(visibleTabIds),
      startEpoch: this.mutationEpoch,
      hadConcurrentPeers: this.activeMutations.size > 1 || this.activeOpens.size > 0,
    };
    let ended = false;
    return {
      scope,
      end: () => {
        if (ended || this.generation !== gen) return;
        ended = true;
        const depth = (this.activeMutations.get(tab.id) ?? 1) - 1;
        if (depth <= 0) this.activeMutations.delete(tab.id);
        else this.activeMutations.set(tab.id, depth);
      },
    };
  }

  /**
   * Unified `newTabs` attribution shared across `session.act`, `browser_act`, and `expect.newTab`:
   * 1. Explicitly `open`-created tabs are never attributed to unrelated tab actions.
   * 2. Explicit CDP `openerId === scope.tabId` -> always attributed.
   * 3. Explicit CDP `openerId` belonging to another tab -> never attributed.
   * 4. No `openerId` (e.g. `rel="noopener"`) -> attributed only when no competing tab mutation
   *    or explicit `open` overlapped at any point during `[startEpoch, now]`.
   */
  attributedNewTabs(
    scope: NewTabAttributionScope,
    visibleTabs: readonly Tab[],
    rawOpenerId: (tab: Tab) => string | undefined,
  ): Tab[] {
    const competed = scope.hadConcurrentPeers || this.mutationEpoch !== scope.startEpoch;
    return visibleTabs.filter((candidate) => {
      if (scope.beforeTabs.has(candidate.id) || candidate.closed) return false;
      if (this.explicitlyOpenedTabIds.has(candidate.id)) return false;
      const opener = rawOpenerId(candidate);
      if (opener !== undefined) return opener === scope.tabId;
      return !competed;
    });
  }

  /**
   * Executes explicit tab creation with unified concurrency, focus, visibility, and cleanup guards:
   * - Bounds unfinished creates against `maxConcurrentTabs` via `holdPermit`.
   * - Coordinates foreground `Target.createTarget` with `browser.input` before send, releasing
   *   `browser.input` on caller timeout/abort while keeping the create promise alive to close late replies.
   * - Keeps early `about:blank` `Target.targetCreated` targets hidden until `Target.createTarget`
   *   replies and `claimNewTab` succeeds.
   * - Isolates closing orphans via `holdTab`, unhiding live targets if `Target.closeTarget` fails.
   */
  async createTab(
    context: BrowserContext,
    url: string,
    options: NewTabOptions & WaitOptions,
    hooks: TabCreateHooks,
  ): Promise<Tab> {
    const { browser, background, claimNewTab, holdPermit, holdTab, prepareTab } = hooks;
    const gen = this.generation;
    const openToken = Symbol('open');
    this.activeOpens.add(openToken);
    this.mutationEpoch++;

    const createAbort = new AbortController();
    const onOpenAbort = () => createAbort.abort(abortReason(options.signal!));
    options.signal?.addEventListener('abort', onOpenAbort, { once: true });

    const useInputLock =
      !background && !browser.input.blocked && typeof browser.input?.run === 'function';

    const aroundCreate = (fn: () => Promise<string>): Promise<string> => {
      const startCreate = (): Promise<string> => {
        if (createAbort.signal.aborted) return Promise.reject(abortReason(createAbort.signal));
        if (!background) browser.frontTab = undefined;
        const createToken = Symbol('create');
        if (this.generation === gen) this.pendingCreates.add(createToken);
        const finalized = fn()
          .then((targetId) => {
            if (this.generation === gen) {
              this.explicitlyOpenedTabIds.add(targetId);
              this.mutationEpoch++;
            }
            if (createAbort.signal.aborted) {
              if (this.generation === gen) {
                this.abandonedCreateTabIds.add(targetId);
                this.unconfirmedCreateTabIds.delete(targetId);
              }
              if (!background) browser.frontTab = undefined;
            } else {
              if (claimNewTab && !claimNewTab(targetId)) {
                if (this.generation === gen) {
                  this.abandonedCreateTabIds.add(targetId);
                  this.unconfirmedCreateTabIds.delete(targetId);
                }
                throw new DisconnectedError(`Unable to claim newly created tab "${targetId}"`);
              }
              if (this.generation === gen && this.unconfirmedCreateTabIds.delete(targetId)) {
                this.onTabVisible(targetId);
              }
            }
            return targetId;
          })
          .finally(() => {
            if (this.generation !== gen) return;
            this.pendingCreates.delete(createToken);
            if (this.pendingCreates.size === 0 && this.unconfirmedCreateTabIds.size > 0) {
              const released = [...this.unconfirmedCreateTabIds];
              this.unconfirmedCreateTabIds.clear();
              for (const id of released) this.onTabVisible(id);
            }
          });
        holdPermit?.(finalized);
        return finalized;
      };

      if (!useInputLock) return startCreate();
      let resolveCreated!: (value: Promise<string>) => void;
      let rejectCreated!: (error: unknown) => void;
      const created = new Promise<string>((resolve, reject) => {
        resolveCreated = resolve;
        rejectCreated = reject;
      });
      void browser.input
        .run(async () => {
          let pending: Promise<string>;
          try {
            pending = startCreate();
          } catch (error) {
            rejectCreated(error);
            throw error;
          }
          resolveCreated(pending);
          if (createAbort.signal.aborted) {
            browser.frontTab = undefined;
            return;
          }
          await new Promise<void>((done) => {
            const finish = () => {
              createAbort.signal.removeEventListener('abort', onAbort);
              done();
            };
            const onAbort = () => {
              browser.frontTab = undefined;
              finish();
            };
            createAbort.signal.addEventListener('abort', onAbort, { once: true });
            void pending.then(finish, finish);
          });
        })
        .catch((error) => {
          rejectCreated(error);
        });
      return created;
    };

    const onClosing = (targetId: string, closing: Promise<void>) => {
      if (this.generation !== gen) return;
      this.abandonedCreateTabIds.add(targetId);
      this.unconfirmedCreateTabIds.delete(targetId);
      const recovery = closing.catch(async () => {
        // Close refused while the target may still be live: unhide (or attach under
        // attach='created') so browser_tabs and browser_close_tab can discover and recover it.
        if (this.generation !== gen || !this.abandonedCreateTabIds.delete(targetId)) return;
        if (browser.tabs.some((t) => t.id === targetId && !t.closed)) {
          this.onTabVisible(targetId);
          return;
        }
        if (browser.closed || typeof browser.attachTarget !== 'function') return;
        const info = browser.targetInfo?.get(targetId);
        if (context.id && info?.browserContextId && info.browserContextId !== context.id) return;
        await browser.attachTarget(targetId, { timeout: 2000 }).catch(() => {});
      });
      holdTab(targetId, recovery);
    };

    try {
      const tab =
        typeof browser.createAndOpenTab === 'function'
          ? await browser.createAndOpenTab(context, url, options, {
              aroundCreate,
              onClosing,
              ...(prepareTab ? { prepareTab } : {}),
            })
          : await context.newTab(url, options);
      if (this.generation === gen) this.explicitlyOpenedTabIds.add(tab.id);
      return tab;
    } finally {
      options.signal?.removeEventListener('abort', onOpenAbort);
      createAbort.abort(new TimeoutError('Opening tab timed out'));
      if (this.generation === gen) this.activeOpens.delete(openToken);
    }
  }
}
