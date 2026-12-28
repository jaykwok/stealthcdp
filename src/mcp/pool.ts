import { Browser } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import { DisconnectedError } from '../errors.ts';
import type { BrowserMcpOptions } from './policy.ts';
import { OperationQueue } from './queue.ts';
import { BrowserScheduler, DEFAULT_MAX_CONCURRENT_TABS } from './scheduler.ts';
import { defaultMcpLaunchOptions, validateMcpProxyOption } from './auth.ts';
import type { DaemonConcurrencyStats } from '../runtime/config.ts';
import { abortReason, bounded, positiveInt, settleAll } from '../utils.ts';

export interface BrowserAllocation {
  browser: Browser;
  context?: BrowserContext;
  scheduler: BrowserScheduler;
  release(): Promise<void>;
}
interface Entry {
  browser: Browser;
  users: number;
  lastUsed: number;
  scheduler: BrowserScheduler;
}
/** A blocked connection refuses managed input, so it gets no new allocations. */
const unusable = ({ browser }: Entry) => browser.closed || !!browser.input.blocked;

export class BrowserPool {
  private entries = new Set<Entry>();
  private pendingClose = new Set<Browser>();
  private closingBrowsers = new Map<Browser, Promise<void>>();
  private draining = new Map<Browser, Promise<void>>();
  private gate = new OperationQueue(128);
  private closed = false;
  readonly exclusive: boolean;
  readonly options: BrowserMcpOptions;
  readonly maxBrowsers: number;
  readonly contextsPerBrowser: number;
  readonly queueLimit: number;
  readonly maxConcurrentTabs: number;
  constructor(
    options: BrowserMcpOptions,
    maxBrowsers: number,
    contextsPerBrowser: number,
    queueLimit: number,
    maxConcurrentTabs = options.maxConcurrentTabs ?? DEFAULT_MAX_CONCURRENT_TABS,
  ) {
    this.options = options;
    this.maxBrowsers = maxBrowsers;
    this.contextsPerBrowser = contextsPerBrowser;
    this.queueLimit = queueLimit;
    this.maxConcurrentTabs = positiveInt(maxConcurrentTabs, 'maxConcurrentTabs');
    this.exclusive = !!(options.connect || options.launch?.userDataDir);
    validateMcpProxyOption(options);
  }
  private launchOptions() {
    const launch = defaultMcpLaunchOptions(this.options.launch);
    // A persistent profile has no per-lease context, so its proxy is browser-wide.
    if (this.options.proxy && this.exclusive) launch.proxyServer ??= this.options.proxy;
    return launch;
  }
  private contextOptions() {
    const proxy = this.options.proxy;
    if (!proxy) return {};
    const parsed = new URL(proxy);
    return parsed.username || parsed.password ? { proxy } : { proxyServer: proxy };
  }
  private closeBrowser(browser: Browser): Promise<void> {
    const existing = this.closingBrowsers.get(browser);
    if (existing) return existing;
    let closing!: Promise<void>;
    closing = (async () => {
      try {
        await browser.close();
        this.pendingClose.delete(browser);
      } catch (error) {
        if (browser.needsClose) this.pendingClose.add(browser);
        else this.pendingClose.delete(browser);
        throw error;
      } finally {
        if (this.closingBrowsers.get(browser) === closing) this.closingBrowsers.delete(browser);
      }
    })();
    this.closingBrowsers.set(browser, closing);
    return closing;
  }
  private closeTracked(browser: Browser): Promise<void> {
    return this.draining.get(browser) ?? this.closeBrowser(browser);
  }
  private closeEntry(entry: Entry): Promise<void> {
    const existing = this.draining.get(entry.browser);
    if (existing) return existing;
    this.entries.delete(entry);
    this.pendingClose.add(entry.browser);
    entry.scheduler.retireAll(new DisconnectedError('Browser closed'));
    let task!: Promise<void>;
    task = entry.scheduler
      .runExclusive(new AbortController().signal, () => this.closeBrowser(entry.browser), {
        bypassLimit: true,
        blockInterrupts: true,
      })
      .finally(() => {
        if (this.draining.get(entry.browser) === task) this.draining.delete(entry.browser);
      });
    this.draining.set(entry.browser, task);
    void task.catch(() => {});
    return task;
  }
  private async closeWithSignal(task: Promise<void>, signal: AbortSignal): Promise<void> {
    this.gate.hold(task);
    await bounded(task, { signal }, 'Browser cleanup');
  }
  async acquire(signal: AbortSignal): Promise<BrowserAllocation> {
    let cleanupError: unknown;
    const triedThisCall = new Set<Browser>();
    while (true) {
      signal.throwIfAborted();
      let waitOutsideGate:
        { browser: Browser; task: Promise<void>; checkUnreported: boolean } | undefined;
      const allocation = await this.gate.run(
        signal,
        async (): Promise<BrowserAllocation | undefined> => {
          if (this.closed) throw new Error('Browser pool closed');
          const findReusable = () =>
            [...this.entries].find(
              (e) => !unusable(e) && e.users < (this.exclusive ? 1 : this.contextsPerBrowser),
            );
          if (this.exclusive) {
            // Exclusive pools share a single persistent profile or external endpoint, so dead entries
            // and pending closes must finish tearing down before a replacement launches.
            for (const entry of [...this.entries])
              if (unusable(entry) && !entry.users) {
                signal.throwIfAborted();
                await this.closeWithSignal(this.closeEntry(entry), signal);
              }
            for (const browser of [...this.pendingClose]) {
              signal.throwIfAborted();
              await this.closeWithSignal(this.closeTracked(browser), signal);
            }
            signal.throwIfAborted();
          }
          let entry = findReusable();
          if (!entry) {
            if (!this.exclusive) {
              // Shared pools reuse healthy browsers above without waiting on unrelated cleanup.
              // When capacity cleanup is needed, detach/select one close task and await it OUTSIDE
              // the global pool gate so cancelling or slow cleanup never blocks releasing or
              // reusing healthy browsers.
              for (const candidate of [...this.entries])
                if (unusable(candidate) && !candidate.users) {
                  waitOutsideGate = {
                    browser: candidate.browser,
                    task: this.closeEntry(candidate),
                    checkUnreported: true,
                  };
                  return undefined;
                }
              if (this.entries.size + this.pendingClose.size >= this.maxBrowsers) {
                for (const browser of [...this.pendingClose]) {
                  if (triedThisCall.has(browser)) continue;
                  const task = this.closeTracked(browser);
                  void task.catch(() => {});
                  waitOutsideGate = { browser, task, checkUnreported: false };
                  return undefined;
                }
                throw cleanupError ?? new Error('Browser pool capacity reached');
              }
            } else if (this.entries.size + this.pendingClose.size >= 1) {
              throw new Error('Browser pool capacity reached');
            }
            const browser = this.options.connect
              ? await Browser.connect({
                  ...this.options.connect,
                  attach:
                    this.options.connect.attach ??
                    (this.options.exposeExistingTabs ? 'all' : 'created'),
                  signal,
                })
              : await Browser.launch({ ...this.launchOptions(), signal });
            entry = {
              browser,
              users: 0,
              lastUsed: Date.now(),
              scheduler: new BrowserScheduler({
                maxConcurrentTabs: this.maxConcurrentTabs,
                queueLimit: this.queueLimit,
              }),
            };
            this.entries.add(entry);
          }
          const selected = entry;
          let context: BrowserContext | undefined;
          if (!this.exclusive) {
            const creating = selected.browser.newContext(this.contextOptions());
            let adopted = false;
            try {
              context = await bounded(creating, { signal }, 'Creating browser context');
              if (signal.aborted) {
                await context.close().catch(() => {});
                throw abortReason(signal);
              }
              adopted = true;
            } finally {
              if (!adopted) {
                void creating.then(
                  (late) => {
                    if (late !== context) return late.close().catch(() => {});
                  },
                  () => {},
                );
              }
            }
          } else if (signal.aborted) {
            throw abortReason(signal);
          }
          selected.users++;
          let released = false;
          return {
            browser: selected.browser,
            context,
            scheduler: selected.scheduler,
            release: async () => {
              if (released) return;
              released = true;
              try {
                await context?.close();
              } finally {
                let sharedClose: Promise<void> | undefined;
                await this.gate.run(
                  new AbortController().signal,
                  async () => {
                    selected.users--;
                    selected.lastUsed = Date.now();
                    if (this.exclusive) {
                      await this.closeEntry(selected);
                    } else if (unusable(selected) && !selected.users) {
                      // Detach and begin draining outside the global pool gate so unrelated healthy
                      // browsers remain immediately acquirable while still counting against capacity.
                      sharedClose = this.closeEntry(selected);
                    }
                  },
                  undefined,
                  { bypassLimit: true },
                );
                if (sharedClose) await sharedClose;
              }
            },
          };
        },
      );
      if (allocation) return allocation;
      if (!waitOutsideGate) continue;
      const { browser, task, checkUnreported } = waitOutsideGate;
      triedThisCall.add(browser);
      try {
        await bounded(task, { signal }, 'Browser cleanup');
      } catch (error) {
        if (signal.aborted) throw error;
        if (checkUnreported && !this.pendingClose.has(browser)) throw error;
        cleanupError ??= error;
      }
    }
  }
  async reap(idleMs: number): Promise<void> {
    const tasks = new Set<Promise<void>>();
    await this.gate.run(
      new AbortController().signal,
      async () => {
        const now = Date.now();
        for (const entry of [...this.entries])
          if (!entry.users && now - entry.lastUsed >= idleMs) {
            const task = this.closeEntry(entry);
            void task.catch(() => {});
            tasks.add(task);
            if (this.exclusive) await task.catch(() => {});
          }
        for (const browser of [...this.pendingClose]) {
          const task = this.closeTracked(browser);
          void task.catch(() => {});
          tasks.add(task);
          if (this.exclusive) await task.catch(() => {});
        }
      },
      undefined,
      { bypassLimit: true },
    );
    let firstError: unknown;
    for (const task of tasks) {
      try {
        await task;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }
  stats() {
    let activeSlots = 0;
    let waitingOperations = 0;
    for (const entry of this.entries) {
      activeSlots += entry.scheduler.activeTabs;
      waitingOperations += entry.scheduler.waiting;
    }
    const activeBrowsers = this.entries.size;
    const maxBrowsers = this.exclusive ? 1 : this.maxBrowsers;
    const capacitySlots = activeBrowsers * this.maxConcurrentTabs;
    const maxCapacitySlots = maxBrowsers * this.maxConcurrentTabs;
    const concurrency: DaemonConcurrencyStats = {
      maxConcurrentTabs: this.maxConcurrentTabs,
      activeBrowsers,
      maxBrowsers,
      capacitySlots,
      maxCapacitySlots,
      activeSlots,
      availableSlots: Math.max(0, capacitySlots - activeSlots),
      waitingOperations,
      queueLimit: this.queueLimit,
    };
    return {
      browsers: activeBrowsers,
      allocations: [...this.entries].reduce((n, e) => n + e.users, 0),
      exclusive: this.exclusive,
      concurrency,
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.gate.run(
      new AbortController().signal,
      async () => {
        const browsers = new Set<Browser>(this.pendingClose);
        for (const entry of this.entries) {
          entry.scheduler.retireAll(new DisconnectedError('Browser pool closed'));
          browsers.add(entry.browser);
        }
        this.entries.clear();
        await settleAll([...browsers].map((b) => this.closeTracked(b)));
      },
      undefined,
      { bypassLimit: true },
    );
  }
}
