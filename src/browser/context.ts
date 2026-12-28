import type { Protocol } from 'devtools-protocol';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Browser, NewTabOptions } from './browser.ts';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import type { Frame } from '../page/frames.ts';
import { ProxyForwarder } from '../optional/proxy.ts';
import { DisconnectedError, ProtocolError, SessionEndedError, StealthCdpError } from '../errors.ts';
import { bounded, httpOrigin, within, type WaitOptions } from '../utils.ts';
import { TabScope } from './tab-scope.ts';
import { checkedInputPolicy, cloneInputPolicy, type InputPolicy } from '../input/behavior.ts';
import {
  clearContextSiteData,
  type ClearSiteDataOptions,
  type ClearSiteDataResult,
  type SiteDataHost,
} from './site-data.ts';
export type { ClearSiteDataOptions, ClearSiteDataResult, SiteDataType } from './site-data.ts';
import {
  exportContextStorageState,
  restoreContextStorageState,
  type RestoreStorageOptions,
  type SavedStorageState,
  type StorageState,
  type StorageStateHost,
  type StorageStateOptions,
} from './storage-state.ts';
export type {
  RestoreStorageOptions,
  SavedStorageState,
  StorageState,
  StorageStateOptions,
} from './storage-state.ts';

export interface ContextOptions {
  proxyServer?: string;
  proxyBypassList?: string;
  proxy?: string;
  originsWithUniversalNetworkAccess?: string[];
  /** Input policy of the context's tabs and popups; see setDefaultInputPolicy(). */
  inputPolicy?: InputPolicy;
}

/** Deadline of each step that restores a tab after visiting origins in it. */
const RESTORE_TIMEOUT = 5_000;

export class BrowserContext {
  downloadDirectory?: string;
  private readonly usedOrigins = new Set<string>();
  private closing?: Promise<void>;
  private disposed = false;
  private inputDefault?: InputPolicy;
  readonly browser: Browser;
  readonly id?: string;
  readonly proxy?: ProxyForwarder;
  readonly proxyConfigured: boolean;
  constructor(browser: Browser, id?: string, proxy?: ProxyForwarder, proxyConfigured = false) {
    this.browser = browser;
    this.id = id;
    this.proxy = proxy;
    this.proxyConfigured = proxyConfigured;
  }
  get tabs(): Tab[] {
    return this.browser.tabs.filter((t) => t.context === this);
  }
  get closed(): boolean {
    return this.disposed || this.browser.closed;
  }
  /** @internal True while `Target.disposeBrowserContext` is in flight. */
  get isClosing(): boolean {
    return !!this.closing;
  }
  /**
   * Read-only snapshot of HTTP(S) origins known to this context: origins previously committed by
   * any frame plus origins currently loaded in open tabs' frames.
   */
  get origins(): readonly string[] {
    const known = new Set(this.usedOrigins);
    for (const tab of this.tabs)
      for (const frame of tab.frames) {
        const origin = httpOrigin(frame.url);
        if (origin) known.add(origin);
      }
    return [...known];
  }
  /** @internal Throws if this context or its browser is closed. */
  assertOpen(): void {
    if (this.closed) throw new StealthCdpError('BrowserContext is closed');
  }
  /** Input policy of tabs opened later in this context, if it has its own. */
  get defaultInputPolicy(): InputPolicy | undefined {
    return cloneInputPolicy(this.inputDefault);
  }
  /**
   * Sets the input policy of tabs that open later in this context, popups included, over the
   * browser's default; undefined falls back to it. Open tabs keep theirs.
   */
  setDefaultInputPolicy(policy: InputPolicy | undefined): void {
    this.inputDefault = policy && checkedInputPolicy(policy);
  }
  /** A scope for the pages of one task in this context; see TabScope. */
  tabScope(): TabScope {
    this.assertOpen();
    return new TabScope(this);
  }
  /** Opens a tab in this context; see Browser.newTab(). */
  async newTab(url = 'about:blank', options: NewTabOptions = {}): Promise<Tab> {
    this.assertOpen();
    return this.browser.newTab(url, this, options);
  }
  async cookies(options?: WaitOptions): Promise<Protocol.Network.Cookie[]> {
    this.assertOpen();
    return (
      await this.browser.cdp.sendWith('Storage.getCookies', options ?? {}, {
        browserContextId: this.id,
      })
    ).cookies;
  }
  async setCookies(cookies: Protocol.Network.CookieParam[], options?: WaitOptions): Promise<void> {
    this.assertOpen();
    await this.browser.cdp.sendWith('Storage.setCookies', options ?? {}, {
      cookies,
      browserContextId: this.id,
    });
  }
  async clearCookies(): Promise<void> {
    this.assertOpen();
    await this.browser.cdp.send('Storage.clearCookies', { browserContextId: this.id });
  }
  async grantPermissions(
    permissions: Protocol.Browser.PermissionType[],
    origin?: string,
  ): Promise<void> {
    this.assertOpen();
    await this.browser.cdp.send('Browser.grantPermissions', {
      permissions,
      origin,
      browserContextId: this.id,
    });
  }
  async resetPermissions(): Promise<void> {
    this.assertOpen();
    await this.browser.cdp.send('Browser.resetPermissions', { browserContextId: this.id });
  }
  async setDownloadDirectory(path: string): Promise<void> {
    this.assertOpen();
    const directory = resolve(path);
    await mkdir(directory, { recursive: true });
    await this.browser.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: directory,
      eventsEnabled: true,
      browserContextId: this.id,
    });
    this.downloadDirectory = directory;
  }
  /** Records an HTTP(S) origin committed by any frame, so storageState() covers it later. */
  noteOrigin(url: string): void {
    const origin = httpOrigin(url);
    if (origin) this.usedOrigins.add(origin);
  }
  /** @internal Drops an origin that only a library-owned page used or whose storage was cleared. */
  forgetOrigin(origin: string): void {
    this.usedOrigins.delete(httpOrigin(origin) ?? origin);
  }
  /**
   * @internal Runs `fn` in an owned temporary tab and closes it afterward (sharing `step`'s budget
   * when provided). A failure from `fn` is never masked by a close failure.
   */
  async withTempTab<T>(
    fn: (tab: Tab) => Promise<T>,
    url = 'about:blank',
    step?: () => WaitOptions,
  ): Promise<T> {
    const tab = await this.newTab(url, step?.());
    const report = (failure: unknown) => this.browser.reportCloseFailure(tab.id, failure);
    const close = () => (step ? within(tab.close(), step, report) : tab.close());
    let result: T;
    try {
      result = await fn(tab);
    } catch (error) {
      await close().catch(report);
      throw error;
    }
    await close();
    return result;
  }
  /**
   * Visits each origin in one owned temporary tab whose document requests are fulfilled with an
   * empty page: the site is never contacted, cannot redirect, and runs no script.
   */
  private async atOrigins(
    origins: Iterable<string>,
    fn: (frame: Frame, origin: string) => Promise<void>,
    step?: () => WaitOptions,
  ): Promise<void> {
    const list = [...origins];
    if (!list.length) return;
    await this.withTempTab((tab) => this.visitOrigins(tab, list, fn, step), 'about:blank', step);
  }
  /**
   * @internal Populates `sessionStorage` for a single HTTP(S) `origin` inside `tab` before its
   * first real navigation using an intercepted empty document (never contacts the site, runs zero
   * page scripts, and writes nothing to disk).
   */
  async seedSessionStorage(
    tab: Tab,
    origin: string,
    values: Record<string, string>,
    step: () => WaitOptions = () => ({}),
    beforeWrite?: () => void,
  ): Promise<void> {
    this.assertOpen();
    if (tab.context !== this) throw new TypeError('Tab belongs to another context');
    const normalizedOrigin = httpOrigin(origin);
    if (!normalizedOrigin || normalizedOrigin !== origin) {
      throw new TypeError('seedSessionStorage requires a canonical HTTP(S) origin');
    }
    if (Object.keys(values).length === 0) return;
    await this.visitOrigins(
      tab,
      [normalizedOrigin],
      (frame, currentOrigin) => {
        step();
        beforeWrite?.();
        return frame.setStorage(values, 'session', true, currentOrigin, {
          ...step(),
          ...(beforeWrite ? { beforeDispatch: beforeWrite } : {}),
        });
      },
      step,
    );
  }

  /**
   * Navigates `tab` to each origin on an empty page that is fulfilled ahead of the tab's own
   * routes, so the site is never contacted, cannot redirect and runs no script, then to
   * about:blank.
   */
  private async visitOrigins(
    tab: Tab,
    origins: string[],
    fn: (frame: Frame, origin: string) => Promise<void>,
    step: () => WaitOptions = () => ({}),
  ): Promise<void> {
    if (!origins.length) return;
    let target = '';
    let route: { installed: Promise<void>; remove: () => Promise<void> } | undefined;
    // Whatever was sent is undone, also when Chrome applied it without answering in time.
    let bypassing = false;
    let failure: { error: unknown } | undefined;
    try {
      const wait = step();
      bypassing = true;
      // A registered service worker would otherwise answer the navigation with site code.
      await tab.cdp.sendWith('Network.setBypassServiceWorker', wait, { bypass: true });
      route = tab.network.routeFirst(/.*/, (route) =>
        route.request.request.url === target && route.request.resourceType === 'Document'
          ? route.fulfill({ headers: { 'content-type': 'text/html' }, body: '<!doctype html>' })
          : route.abort('BlockedByClient'),
      );
      void route.installed.catch(() => {});
      await bounded(route.installed, step(), 'Visiting origins');
      for (const origin of origins) {
        target = `${origin}/`;
        await tab.goto(target, step());
        await fn(tab.mainFrame, origin);
      }
      target = '';
      await tab.goto('about:blank', step());
    } catch (error) {
      failure = { error };
    }
    // remove() takes the route out before its first await, even while it is being installed.
    const removing = route?.remove();
    void removing?.catch(() => {});
    // Each step has its own deadline. A closed tab has nothing left to undo.
    const undo: unknown[] = [];
    if (removing && !tab.closed)
      await bounded(removing, { timeout: RESTORE_TIMEOUT }, 'Removing a route').catch(
        (error: unknown) => undo.push(error),
      );
    if (bypassing && !tab.closed)
      await tab.cdp
        .sendWith('Network.setBypassServiceWorker', { timeout: RESTORE_TIMEOUT }, { bypass: false })
        .catch((error: unknown) => undo.push(error));
    const failed = tab.closed ? [] : undo;
    // The visit's own failure stands; undoing it that fails as well is reported apart from it.
    if (failure) {
      for (const error of failed) tab.reportError(error);
      throw failure.error;
    }
    for (const error of failed.slice(1)) tab.reportError(error);
    if (failed.length) throw failed[0];
  }
  /** The page targets among `pages` that belong to this context. */
  private async inContext(
    pages: Protocol.Target.TargetInfo[],
    options: WaitOptions,
  ): Promise<Protocol.Target.TargetInfo[]> {
    if (!pages.length) return [];
    if (this.id) return pages.filter((info) => info.browserContextId === this.id);
    const matched: Protocol.Target.TargetInfo[] = [];
    for (const info of pages) {
      if ((await this.browser.resolveContext(info.browserContextId, options)) === this)
        matched.push(info);
    }
    return matched;
  }
  /**
   * Runs `fn` on the session of an open tab of this context, or of an owned temporary tab. The tab
   * is closed within `step`'s budget; once that is spent, it closes after this returns, and a
   * failure to close it is reported through browser.errors.
   */
  private withPageSession<T>(
    fn: (session: Session) => Promise<T>,
    step: () => WaitOptions,
  ): Promise<T> {
    const open = this.tabs.find((tab) => !tab.crashed);
    if (open) return fn(open.cdp);
    return this.withTempTab((tab) => fn(tab.cdp), 'about:blank', step);
  }
  private siteDataHost(): SiteDataHost {
    const context = this;
    return {
      id: this.id,
      browser: this.browser,
      get tabs() {
        return context.tabs;
      },
      usedOrigins: this.usedOrigins,
      assertOpen: () => this.assertOpen(),
      forgetOrigin: (origin) => this.forgetOrigin(origin),
      inContext: (pages, options) => this.inContext(pages, options),
      visitOrigins: (tab, origins, fn, step) => this.visitOrigins(tab, origins, fn, step),
      withPageSession: (fn, step) => this.withPageSession(fn, step),
    };
  }
  private storageStateHost(): StorageStateHost {
    return {
      context: this,
      get tabs() {
        return this.context.tabs;
      },
      get origins() {
        return this.context.origins;
      },
      assertOpen: () => this.assertOpen(),
      cookies: (options) => this.cookies(options),
      setCookies: (cookies, options) => this.setCookies(cookies, options),
      atOrigins: (origins, fn, step) => this.atOrigins(origins, fn, step),
      visitOrigins: (tab, origins, fn, step) => this.visitOrigins(tab, origins, fn, step),
    };
  }
  /**
   * Deletes the cookies and storage of some sites, keeping everything else in the context.
   * Pages and storage match a listed origin exactly, or any origin under a listed domain.
   * Cookies ignore scheme and port: those of a listed origin's host, of a listed domain and its
   * subdomains, and cookies partitioned under such a site are deleted. Storage is cleared for the
   * listed origins, for `http(s)://<domain>`, and for every origin under a listed domain that this
   * context is known to have used. sessionStorage belongs to a tab: it is cleared in the tabs
   * that hold it, which openTabs must allow. Storage commands go to a page session, which Chrome
   * requires. Once it has started, a call that stops, by timeout, signal or a failed step, throws
   * ClearSiteDataError with what it did so far.
   */
  clearSiteData(options: ClearSiteDataOptions): Promise<ClearSiteDataResult> {
    return clearContextSiteData(this.siteDataHost(), options);
  }
  /**
   * Cookies plus first-party localStorage of every HTTP(S) origin any frame of this context has
   * committed, including iframes and tabs closed since. Origins with empty storage are omitted.
   * Storage partitioned under another top-level site (third-party iframes) is not included.
   * `include` adds the sessionStorage of open tabs, read from their top-level documents, and the
   * IndexedDB databases of those origins. When several tabs show an origin, the first one's
   * sessionStorage is exported.
   */
  storageState(options: StorageStateOptions = {}): Promise<StorageState> {
    return exportContextStorageState(this.storageStateHost(), options);
  }
  /**
   * Sets the cookies, then replaces the localStorage of each listed origin. An open top-level
   * document of the origin sees the values on return; other open documents of that origin receive
   * the change asynchronously, as with a write from another tab. Listed IndexedDB databases are
   * replaced, which is refused while a page shows their origin. A state's sessionStorage goes to
   * `sessionStorageTab`, which is navigated through its origins on empty intercepted pages.
   */
  restoreStorage(state: SavedStorageState, options: RestoreStorageOptions = {}): Promise<void> {
    return restoreContextStorageState(this.storageStateHost(), state, options);
  }
  close(): Promise<void> {
    if (!this.id)
      return Promise.reject(
        new StealthCdpError(
          'The default context cannot be disposed; close individual tabs or the owned browser',
        ),
      );
    if (this.disposed) return Promise.resolve();
    if (this.closing) return this.closing;
    const id = this.id;
    let task!: Promise<void>;
    task = (async () => {
      let gone = this.browser.closed;
      try {
        if (!gone) {
          await this.browser.cdp.send('Target.disposeBrowserContext', { browserContextId: id });
          gone = true;
        }
      } catch (error) {
        if (
          error instanceof ProtocolError &&
          /Failed to find context with id|No browser context/i.test(error.protocolMessage)
        ) {
          gone = true;
        } else if (
          this.browser.closed ||
          error instanceof DisconnectedError ||
          error instanceof SessionEndedError
        ) {
          gone = true;
          throw error;
        } else {
          throw error;
        }
      } finally {
        if (gone) {
          this.disposed = true;
          this.browser.contextMap.delete(id);
          await this.proxy?.close();
        } else if (this.closing === task) {
          this.closing = undefined;
        }
      }
    })();
    this.closing = task;
    return task;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
