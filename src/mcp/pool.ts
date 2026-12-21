import { Browser } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import { DisconnectedError } from '../errors.ts';
import type { BrowserMcpOptions } from './session.ts';
import { OperationQueue } from './queue.ts';
import { BrowserScheduler, DEFAULT_MAX_CONCURRENT_TABS } from './scheduler.ts';
import { defaultMcpLaunchOptions, validateMcpProxyOption } from './auth.ts';
import { bounded, positiveInt, settleAll } from '../utils.ts';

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
  private async closeEntry(entry: Entry): Promise<void> {
    this.entries.delete(entry);
    entry.scheduler.retireAll(new DisconnectedError('Browser closed'));
    await entry.scheduler.runExclusive(
      new AbortController().signal,
      () => this.closeBrowser(entry.browser),
      { bypassLimit: true, blockInterrupts: true },
    );
  }
  private async closeWithSignal(task: Promise<void>, signal: AbortSignal): Promise<void> {
    this.gate.hold(task);
    await bounded(task, { signal }, 'Browser cleanup');
  }
  async acquire(signal: AbortSignal): Promise<BrowserAllocation> {
    return this.gate.run(signal, async () => {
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
          await this.closeWithSignal(this.closeBrowser(browser), signal);
        }
        signal.throwIfAborted();
      }
      let entry = findReusable();
      if (!entry) {
        if (!this.exclusive) {
          // Shared pools reuse healthy browsers above without waiting on unrelated cleanup.
          // When a new browser is needed, close dead idle entries first (failing immediately only
          // if an error cannot be tracked in pendingClose), then retry pending closes only while
          // at maxBrowsers capacity — stopping as soon as one slot opens up.
          let cleanupError: unknown;
          let unreportedCloseError: unknown;
          const triedThisCall = new Set<Browser>();
          for (const candidate of [...this.entries])
            if (unusable(candidate) && !candidate.users) {
              signal.throwIfAborted();
              try {
                await this.closeWithSignal(this.closeEntry(candidate), signal);
              } catch (error) {
                if (signal.aborted) throw error;
                cleanupError ??= error;
                triedThisCall.add(candidate.browser);
                if (!this.pendingClose.has(candidate.browser)) unreportedCloseError ??= error;
              }
            }
          if (unreportedCloseError !== undefined) throw unreportedCloseError;
          for (const browser of [...this.pendingClose]) {
            if (this.entries.size + this.pendingClose.size < this.maxBrowsers) break;
            if (triedThisCall.has(browser)) continue;
            signal.throwIfAborted();
            try {
              await this.closeWithSignal(this.closeBrowser(browser), signal);
            } catch (error) {
              if (signal.aborted) throw error;
              cleanupError ??= error;
            }
          }
          signal.throwIfAborted();
          if (this.entries.size + this.pendingClose.size >= this.maxBrowsers) {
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
      const context = this.exclusive
        ? undefined
        : await selected.browser.newContext(this.contextOptions());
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
            await this.gate.run(
              new AbortController().signal,
              async () => {
                selected.users--;
                selected.lastUsed = Date.now();
                if (
                  this.exclusive ||
                  selected.browser.closed ||
                  (unusable(selected) && !selected.users)
                ) {
                  await this.closeEntry(selected);
                }
              },
              undefined,
              { bypassLimit: true },
            );
          }
        },
      };
    });
  }
  async reap(idleMs: number): Promise<void> {
    await this.gate.run(
      new AbortController().signal,
      async () => {
        let firstError: unknown;
        for (const entry of [...this.entries])
          if (!entry.users && Date.now() - entry.lastUsed >= idleMs) {
            try {
              await this.closeEntry(entry);
            } catch (error) {
              firstError ??= error;
            }
          }
        for (const browser of [...this.pendingClose]) {
          try {
            await this.closeBrowser(browser);
          } catch (error) {
            firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
      },
      undefined,
      { bypassLimit: true },
    );
  }
  stats() {
    return {
      browsers: this.entries.size,
      allocations: [...this.entries].reduce((n, e) => n + e.users, 0),
      exclusive: this.exclusive,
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
        await settleAll([...browsers].map((b) => this.closeBrowser(b)));
      },
      undefined,
      { bypassLimit: true },
    );
  }
}
