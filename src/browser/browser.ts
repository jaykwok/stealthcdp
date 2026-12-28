import type { Protocol } from 'devtools-protocol';
import {
  Connection,
  withSentHook,
  type ConnectionOptions,
  type DrainOptions,
  type Session,
  type TargetSession,
} from '../protocol/connection.ts';
import { isTargetGone } from '../protocol/errors.ts';
import { BrowserProcess, type LaunchOptions } from './launcher.ts';
import { ReleaseUncertainError } from '../errors.ts';
import { attachStartupTracker, StartupTracker } from './startup.ts';
import { BrowserContext, type ContextOptions } from './context.ts';
import type { TabScope } from './tab-scope.ts';
import { Tab, type Environment, type TabNavigationEvent } from '../page/tab.ts';
import { applyWorkerEnvironmentOverrides } from '../page/environment.ts';
import { Download } from './download.ts';
import { ProxyForwarder } from '../optional/proxy.ts';
import { verifyNativeEnvironment } from '../optional/native-verification.ts';
import type { Transport } from '../transport/transport.ts';
import { WebSocketTransport } from '../transport/websocket.ts';
import {
  abortReason,
  budget,
  bounded,
  CONNECT_TIMEOUT,
  EventHub,
  MAX_TIMEOUT,
  poll,
  settleAll,
  timeoutValue,
  within,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
import { DisconnectedError, StealthCdpError, TimeoutError } from '../errors.ts';
import {
  checkedInputPolicy,
  cloneInputPolicy,
  inputCoordinator,
  type InputCoordinator,
  type InputPolicy,
} from '../input/behavior.ts';
import { InputScope, type InputScopeOptions } from '../input/scope.ts';
import { PresentationLease, type PresentationLeaseOptions } from '../page/presentation.ts';
import type { NavigationOptions } from '../page/navigation.ts';

export interface NewTabOptions extends NavigationOptions {
  /** Open the tab in the background without activating or stealing foreground focus. */
  background?: boolean;
  /** @internal Invoked if rollback closing a newly created blank tab fails or outlives the open budget. */
  onUnrecoveredClose?: () => void;
}
/**
 * Which page targets a Browser attaches to. "all" adopts every page; "created" adopts only tabs
 * opened through this client and popups they open. "none" discovers targets only and forbids Tabs.
 */
export type AttachPolicy = 'all' | 'created' | 'none';
export interface ConnectOptions extends ConnectionOptions, WaitOptions {
  endpoint: string;
  /** Defaults to "all". "created" adopts this client's tabs; "none" allows raw sessions only. */
  attach?: AttachPolicy;
  /** Input policy of every tab, including those attached while connecting; see setDefaultInputPolicy(). */
  inputPolicy?: InputPolicy;
}
export class Browser {
  readonly input: InputCoordinator;
  inputScope(session: Session, options: InputScopeOptions = {}): InputScope {
    if (session.connection !== this.connection)
      throw new TypeError('Input session belongs to another connection');
    return new InputScope(session, { mac: this.mac, ...options });
  }
  /**
   * @internal Whether Chrome runs on macOS, which selects its editing key bindings: the local
   * platform for a launched browser, as a user agent override can name another platform; for a
   * connected browser, its user agent.
   */
  get mac(): boolean {
    return this.process
      ? process.platform === 'darwin'
      : this.version.userAgent.includes('Macintosh');
  }
  /** Create a bounded background screencast lease for a raw target session. */
  presentationLease(session: Session, options: PresentationLeaseOptions = {}): PresentationLease {
    if (session.connection !== this.connection)
      throw new TypeError('Presentation session belongs to another connection');
    return new PresentationLease(session, options);
  }
  networkPolicy: {
    proxyConfigured: boolean | 'unknown';
    webRtcIPHandlingPolicy: LaunchOptions['webRtcIPHandlingPolicy'] | 'native' | 'unknown';
  } = { proxyConfigured: 'unknown', webRtcIPHandlingPolicy: 'unknown' };
  readonly cdp: Session;
  readonly contextMap = new Map<string, BrowserContext>();
  readonly targetInfo = new Map<string, Protocol.Target.TargetInfo>();
  readonly tabCreated: EventHub<Tab>;
  readonly tabClosed: EventHub<Tab>;
  /** Emits whenever any attached tab commits a cross-document or same-document navigation on any frame. */
  readonly tabNavigated: EventHub<TabNavigationEvent>;
  readonly errors = new EventHub<unknown>();
  readonly version: Protocol.Browser.GetVersionResponse;
  private _frontTab?: Tab;
  private frontEpoch = 0;
  /** Tab last brought to front by this client; cleared when another page may have taken focus. */
  get frontTab(): Tab | undefined {
    return this._frontTab;
  }
  set frontTab(tab: Tab | undefined) {
    this.frontEpoch++;
    this._frontTab = tab;
  }
  /** @internal Begins an activation request, invalidating cached focus and returning a monotonic epoch. */
  beginFrontTab(): number {
    this.frontEpoch++;
    this._frontTab = undefined;
    return this.frontEpoch;
  }
  /** @internal Records `tab` as frontmost only if no newer activation or invalidation occurred since `epoch`. */
  commitFrontTab(tab: Tab, epoch: number): void {
    if (this.frontEpoch === epoch && !tab.closed) {
      this._frontTab = tab;
    }
  }
  /** Environment applied to every page session before the tab's own overrides. */
  baseEnvironment: Environment = {};
  private defaultContextId?: string;
  private pendingBackgroundCreates = 0;
  private pendingBackgroundObserved = new Set<string>();
  private backgroundTargets = new Set<string>();
  private workerAutoAttachInstalled = false;
  private workerAutoAttachPromise?: Promise<void>;
  private inputDefault?: InputPolicy;
  private tabMap = new Map<string, Tab>();
  private attaching = new Map<
    string,
    {
      readonly promise: Promise<Tab>;
      readonly abort: AbortController;
      ownedByBrowser: boolean;
      waiters: number;
      done: boolean;
    }
  >();
  private downloads = new Map<string, Download>();
  private closing?: Promise<void>;
  private closeStarted = false;
  private releasing?: Promise<string>;
  private disconnected = false;
  readonly connection: Connection;
  readonly process?: BrowserProcess;
  readonly endpoint?: string;
  readonly attachPolicy: AttachPolicy;
  private constructor(
    connection: Connection,
    version: Protocol.Browser.GetVersionResponse,
    process?: BrowserProcess,
    endpoint?: string,
    attachPolicy: AttachPolicy = 'all',
  ) {
    this.connection = connection;
    this.input = inputCoordinator(connection);
    this.process = process;
    this.endpoint = endpoint;
    this.attachPolicy = attachPolicy;
    this.cdp = connection.root;
    this.version = version;
    const report = (error: unknown) => this.reportError(error);
    this.tabCreated = new EventHub<Tab>(report);
    this.tabClosed = new EventHub<Tab>(report);
    this.tabNavigated = new EventHub<TabNavigationEvent>(report);
    this.contextMap.set('', new BrowserContext(this));
    connection.disconnected.on(() => {
      this.disconnected = true;
      for (const tab of [...this.tabMap.values()]) tab.dispose();
      this.tabMap.clear();
      this.targetInfo.clear();
      this.downloads.clear();
      this.tabCreated.clear();
      this.tabClosed.clear();
      this.tabNavigated.clear();
      // Chrome disposes a forwarded context with the connection that created it.
      for (const context of this.contexts) void context.proxy?.close().catch(() => {});
    });
  }
  private static open(
    options: ConnectionOptions & WaitOptions & { attach?: AttachPolicy; inputPolicy?: InputPolicy },
    setup: (
      step: () => WaitOptions,
      startup: StartupTracker,
    ) => Promise<{
      transport: Transport;
      process?: BrowserProcess;
      endpoint?: string;
      beforeInitialize?: (browser: Browser) => void;
      afterInitialize?: (
        browser: Browser,
        step: () => WaitOptions,
        startup: StartupTracker,
      ) => Promise<void>;
    }>,
  ): Promise<Browser> {
    return initializeWithin(options, async (step, startup) => {
      const inputPolicy = options.inputPolicy && checkedInputPolicy(options.inputPolicy);
      const opened = await setup(step, startup);
      const connection = new Connection(opened.transport, {
        timeout: options.timeout,
        onError: options.onError,
        trace: options.trace,
        observe: options.observe,
        beforeSend: options.beforeSend,
      });
      try {
        startup.enter('protocol-handshake');
        const version = await connection.root.sendWith('Browser.getVersion', step());
        const browser = new Browser(
          connection,
          version,
          opened.process,
          opened.endpoint,
          options.attach,
        );
        browser.inputDefault = inputPolicy;
        opened.beforeInitialize?.(browser);
        startup.enter('target-initialization');
        const initializing = step();
        await bounded(browser.initialize(step), initializing, 'Browser initialization');
        await opened.afterInitialize?.(browser, step, startup);
        step();
        return browser;
      } catch (e) {
        await opened.process?.captureDiagnostics();
        startup.fail(e);
        // Cleanup failures must not replace the startup error and its diagnostics.
        await connection.close().catch(() => {});
        await opened.process?.close().catch(() => {});
        throw e;
      }
    });
  }
  static launch(options: LaunchOptions = {}): Promise<Browser> {
    return Browser.open(options, async (step, startup) => {
      if (options.attach === 'none' && options.maskHeadless === true)
        throw new TypeError(
          "attach: 'none' does not support maskHeadless; configure raw sessions explicitly",
        );
      const startOptions = { ...options, ...step() };
      attachStartupTracker(startOptions, startup);
      const launched = await BrowserProcess.start(startOptions);
      startup.process = () => launched.process.diagnostics;
      return {
        transport: launched.transport,
        process: launched.process,
        endpoint: launched.endpoint,
        beforeInitialize: (browser) => {
          browser.networkPolicy = {
            proxyConfigured: !!(
              options.proxyServer || options.args?.some((a) => a.startsWith('--proxy-server'))
            ),
            webRtcIPHandlingPolicy: options.webRtcIPHandlingPolicy ?? 'native',
          };
        },
        afterInitialize: async (browser, step, startup) => {
          // With Pipe, CDP can answer before Chrome has created its startup window.
          // Let the command-line about:blank target finish attaching before callers
          // create another tab, otherwise late startup work can abort its navigation.
          if (browser.attachPolicy === 'all')
            await poll(
              async () => {
                if (browser.closed) throw new DisconnectedError('Browser closed during startup');
                const tab = browser.tabs.find((t) => t.mainFrame.url === 'about:blank');
                return tab && !tab.closed ? true : undefined;
              },
              step(),
              'Chrome startup tab',
            );
          if (
            browser.attachPolicy !== 'none' &&
            options.maskHeadless === true &&
            !options.userAgent
          ) {
            startup.enter('environment-configuration');
            await bounded(browser.maskHeadless(step), step(), 'Headless configuration');
          }
          if (launched.nativeEnvironment) {
            step();
            startup.enter('environment-configuration');
            await verifyNativeEnvironment(browser, launched.nativeEnvironment, step);
          }
        },
      };
    });
  }
  static connect(options: ConnectOptions): Promise<Browser> {
    return Browser.open(options, async (step, startup) => {
      let endpoint = options.endpoint;
      if (/^https?:/.test(endpoint)) {
        startup.enter('endpoint-discovery');
        const { signal } = step();
        const response = await fetch(`${endpoint.replace(/\/$/, '')}/json/version`, { signal });
        if (!response.ok)
          throw new DisconnectedError(`Endpoint discovery returned HTTP ${response.status}`);
        endpoint = ((await response.json()) as { webSocketDebuggerUrl: string })
          .webSocketDebuggerUrl;
      }
      startup.enter('websocket-connect');
      const transport = await WebSocketTransport.connect(endpoint, step());
      return { transport, endpoint };
    });
  }
  /**
   * Replaces "HeadlessChrome" with "Chrome" in the UA string and UA-CH brands across page,
   * Dedicated Worker, SharedWorker and ServiceWorker sessions.
   */
  private async maskHeadless(step?: () => WaitOptions): Promise<void> {
    if (!this.version.userAgent.includes('HeadlessChrome')) return;
    const userAgent = this.version.userAgent.replace('HeadlessChrome/', 'Chrome/');
    const rename = (list: unknown) =>
      Array.isArray(list)
        ? (list as Array<{ brand: string; version: string }>).map((b) => ({
            brand: b.brand === 'HeadlessChrome' ? 'Google Chrome' : b.brand,
            version: b.version,
          }))
        : undefined;
    // UA-CH is SecureContext-only and about:blank is not secure; read the native values from
    // a short-lived WebUI tab inside an isolated ephemeral BrowserContext so persistent profiles
    // never record chrome://version in browsing history or recently-closed tabs.
    const creating = this.newContext();
    let probeContext: BrowserContext | undefined;
    try {
      probeContext = await (step ? bounded(creating, step(), 'Headless configuration') : creating);
    } catch (error) {
      void creating.then(
        (late) => late.close().catch(() => {}),
        () => {},
      );
      throw error;
    }
    let ch: Record<string, unknown> | undefined;
    try {
      ch = await probeContext.withTempTab(
        async (probe) => (await probe.inspectEnvironment(step?.())).document.userAgentData,
        'chrome://version',
        step,
      );
    } finally {
      await probeContext.close().catch((error: unknown) => {
        if (!this.closed) this.reportError(error);
      });
    }
    if (!ch || !Array.isArray(ch.brands))
      throw new StealthCdpError('Cannot read native UA client hints to mask headless Chrome');
    const userAgentMetadata = {
      brands: rename(ch.brands),
      fullVersionList: rename(ch.fullVersionList),
      platform: ch.platform,
      platformVersion: ch.platformVersion ?? '',
      architecture: ch.architecture ?? '',
      model: ch.model ?? '',
      mobile: ch.mobile ?? false,
      bitness: ch.bitness,
      wow64: ch.wow64,
    } as Protocol.Emulation.UserAgentMetadata;
    this.baseEnvironment = { ...this.baseEnvironment, userAgent, userAgentMetadata };
    await this.ensureWorkerAutoAttach(step?.());
    for (const t of this.tabs) await t.setEnvironment({ userAgent, userAgentMetadata }, step?.());
  }
  /**
   * @internal Enables root-level auto-attach for newly started SharedWorkers and ServiceWorkers so
   * Worker-compatible environment overrides (`userAgent`, `userAgentMetadata`, `acceptLanguage`,
   * `timezone`) apply before worker scripts run. Ignores manual `attachSession()` attachments
   * (`waitingForDebugger === false`).
   */
  async ensureWorkerAutoAttach(options: WaitOptions = {}): Promise<void> {
    if (!this.workerAutoAttachInstalled) {
      this.workerAutoAttachInstalled = true;
      this.cdp.on('Target.attachedToTarget', (event) => {
        if (!event.waitingForDebugger) return;
        if (event.targetInfo.type !== 'shared_worker' && event.targetInfo.type !== 'service_worker')
          return;
        const workerSession = this.connection.session(event.sessionId);
        const env = this.resolveWorkerEnvironment(event.targetInfo);
        void (async () => {
          try {
            await applyWorkerEnvironmentOverrides(workerSession, env);
          } finally {
            await workerSession
              .sendWith('Runtime.runIfWaitingForDebugger', { timeout: 2000 })
              .catch(() => {});
            await this.cdp
              .sendWith(
                'Target.detachFromTarget',
                { timeout: 2000 },
                { sessionId: event.sessionId },
              )
              .catch(() => {});
            this.connection.detach(event.sessionId);
          }
        })();
      });
    }
    this.workerAutoAttachPromise ??= this.cdp
      .send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'shared_worker' }, { type: 'service_worker' }, { exclude: true }],
      })
      .then(
        () => {},
        (error) => {
          this.workerAutoAttachPromise = undefined;
          throw error;
        },
      );
    await bounded(this.workerAutoAttachPromise, options, 'Worker auto-attach');
  }
  private resolveWorkerEnvironment(info: Protocol.Target.TargetInfo): Environment {
    const workerOrigin = (() => {
      try {
        return new URL(info.url).origin;
      } catch {
        return '';
      }
    })();
    // Resolve browserContextId through contextMap so Chrome's non-empty defaultBrowserContextId
    // matches this.defaultContext (whose public id is undefined) while keeping contexts isolated.
    // Unknown, closing, or already-disposed contexts never inherit overrides, and tabs whose
    // targetInfo carries an unconfirmed foreign browserContextId never leak into defaultContext.
    const workerContext = info.browserContextId
      ? this.contextMap.get(info.browserContextId)
      : this.defaultContext;
    if (!workerContext || workerContext.closed || workerContext.isClosing)
      return this.baseEnvironment;
    const candidates = this.tabs.filter((t) => {
      if (!t.hasWorkerEnvironmentOverrides || t.context !== workerContext) return false;
      if (workerContext === this.defaultContext) {
        const tabCtxId = this.targetInfo.get(t.id)?.browserContextId;
        if (tabCtxId && tabCtxId !== this.defaultContextId) return false;
      }
      return true;
    });
    const originMatch = workerOrigin
      ? candidates.find((t) => t.origins.includes(workerOrigin))
      : undefined;
    const chosen = originMatch ?? candidates.at(-1);
    return chosen
      ? { ...this.baseEnvironment, ...chosen.currentEnvironment }
      : this.baseEnvironment;
  }
  /** Input policy of tabs opened later in contexts without their own default. */
  get defaultInputPolicy(): InputPolicy | undefined {
    return cloneInputPolicy(this.inputDefault);
  }
  /**
   * Sets the input policy of tabs that open later, popups included, in contexts without their own
   * default; undefined restores the built-in policy. Open tabs keep theirs, and a tab's own
   * setInputPolicy() overrides it. Omit seed to give each tab its own random stream.
   */
  setDefaultInputPolicy(policy: InputPolicy | undefined): void {
    this.inputDefault = policy && checkedInputPolicy(policy);
  }
  get tabs(): Tab[] {
    return [...this.tabMap.values()].filter((t) => !t.closed);
  }
  get contexts(): BrowserContext[] {
    return [...new Set(this.contextMap.values())];
  }
  get defaultContext(): BrowserContext {
    return this.contextMap.get('')!;
  }
  get closed(): boolean {
    return this.disconnected || this.connection.closed;
  }
  get owned(): boolean {
    return !!this.process && !this.process.released;
  }
  /** @internal True while the CDP connection or owned browser process/lock still needs close() to finish. */
  get needsClose(): boolean {
    return (
      !this.closed ||
      (this.owned && (this.process?.needsClose ?? !this.process?.diagnostics.exited))
    );
  }
  /** @internal */
  reportError(error: unknown): void {
    try {
      this.connection.options.onError?.(error);
    } catch {}
    this.errors.emit(error);
  }
  /** @internal Finds the open tab containing `frameId`. */
  tabForFrame(frameId: string, tabs: readonly Tab[] = this.tabs): Tab | undefined {
    return tabs.find((tab) => tab.frames.some((frame) => frame.id === frameId));
  }
  // A download can start before a popup attaches, or after its target has gone.
  // Never redirect a known target to another context's download directory.
  private unattachedDownloadContext(frameId: string): BrowserContext | undefined {
    const info = this.targetInfo.get(frameId);
    if (info?.browserContextId) return this.contextMap.get(info.browserContextId);
    if (info?.type === 'page') return this.defaultContext;

    // A vanished target or unmapped subframe leaves only the configured paths.
    let candidate: BrowserContext | undefined;
    for (const context of this.contexts) {
      if (context.closed || context.isClosing || !context.downloadDirectory) continue;
      if (candidate && candidate.downloadDirectory !== context.downloadDirectory) return;
      candidate = context;
    }
    return candidate;
  }
  /** @internal Resolves `browserContextId` to its `BrowserContext`, querying CDP when unknown. */
  async resolveContext(
    id: string | undefined,
    wait: WaitOptions,
    refresh = false,
  ): Promise<BrowserContext> {
    const key = id ?? '';
    if (!refresh) {
      const cached = this.contextMap.get(key);
      if (cached) return cached;
    }
    // Chrome reports an internal ID even for the default context, although
    // getBrowserContexts intentionally lists only non-default contexts.
    const { browserContextIds, defaultBrowserContextId } = await this.cdp.sendWith(
      'Target.getBrowserContexts',
      wait,
    );
    if (defaultBrowserContextId) {
      this.defaultContextId = defaultBrowserContextId;
      this.contextMap.set(defaultBrowserContextId, this.defaultContext);
    }
    for (const contextId of browserContextIds)
      if (!this.contextMap.has(contextId))
        this.contextMap.set(contextId, new BrowserContext(this, contextId));
    const resolved = this.contextMap.get(key) ?? this.defaultContext;
    // Never cache an unrecognized browserContextId as an alias of defaultContext, so
    // resolveWorkerEnvironment() cannot confuse foreign or disposed contexts with defaultContext.
    if (id && (resolved !== this.defaultContext || id === this.defaultContextId))
      this.contextMap.set(key, resolved);
    return resolved;
  }
  private async initialize(step: () => WaitOptions): Promise<void> {
    let initializing = true;
    this.cdp.on('Target.targetCreated', (e) => {
      this.targetInfo.set(e.targetInfo.targetId, e.targetInfo);
      if (e.targetInfo.type === 'page') {
        if (this.backgroundTargets.delete(e.targetInfo.targetId)) {
          // Confirmed background target created by this client (reply arrived before event).
        } else if (
          this.pendingBackgroundCreates > 0 &&
          e.targetInfo.url === 'about:blank' &&
          !e.targetInfo.openerId
        ) {
          this.pendingBackgroundObserved.add(e.targetInfo.targetId);
        } else {
          this.frontTab = undefined;
        }
      }
      if (e.targetInfo.type === 'page' && this.shouldAttach(e.targetInfo))
        void this.attach(e.targetInfo, initializing ? step : undefined).catch((error) => {
          if (!this.closed && !isTargetGone(error)) this.reportError(error);
        });
    });
    this.cdp.on('Target.targetInfoChanged', (e) => {
      this.targetInfo.set(e.targetInfo.targetId, e.targetInfo);
    });
    this.cdp.on('Target.targetDestroyed', (e) => {
      const tab = this.tabMap.get(e.targetId);
      this.tabMap.delete(e.targetId);
      this.targetInfo.delete(e.targetId);
      this.backgroundTargets.delete(e.targetId);
      tab?.dispose();
    });
    this.cdp.on('Browser.downloadWillBegin', (e) => {
      if (!/^[\w-]+$/.test(e.guid)) return;
      const tab = this.tabForFrame(e.frameId);
      const context = tab?.context ?? this.unattachedDownloadContext(e.frameId);
      if (!context?.downloadDirectory) return;
      if (!tab && (context.closed || context.isClosing)) return;
      const download = new Download(
        context,
        e.guid,
        e.url,
        e.suggestedFilename,
        context.downloadDirectory,
      );
      this.downloads.set(e.guid, download);
      // Unattributed downloads only need filename finalization, never a tab receipt.
      tab?.downloads.emit(download);
    });
    this.cdp.on('Browser.downloadProgress', (e) => {
      const download = this.downloads.get(e.guid);
      download?.progress(e.state);
      if (e.state !== 'inProgress') this.downloads.delete(e.guid);
    });
    await this.resolveContext(undefined, step(), true);
    await this.cdp.sendWith('Target.setDiscoverTargets', step(), { discover: true });
    const { targetInfos } = await this.cdp.sendWith('Target.getTargets', step());
    for (const info of targetInfos) {
      this.targetInfo.set(info.targetId, info);
      this.input.registerTarget(info);
    }
    const attached = await Promise.allSettled(
      targetInfos
        .filter((t) => t.type === 'page' && this.shouldAttach(t))
        .map((t) => this.attach(t, step)),
    );
    for (const result of attached)
      if (result.status === 'rejected' && (this.closed || !isTargetGone(result.reason)))
        throw result.reason;
    initializing = false;
  }
  private shouldAttach(info: Protocol.Target.TargetInfo): boolean {
    if (this.attachPolicy === 'none') return false;
    if (this.attachPolicy === 'all') return true;
    if (info.openerId && this.tabMap.has(info.openerId)) return true;
    return !!info.openerFrameId && !!this.tabForFrame(info.openerFrameId);
  }
  /** Page targets known to the browser, including ones not attached under the "created" policy. */
  get pageTargets(): Protocol.Target.TargetInfo[] {
    return [...this.targetInfo.values()].filter((t) => t.type === 'page');
  }
  /**
   * Explicitly adopts an existing page target, e.g. one listed by pageTargets. If its previous
   * session detached, returns a new initialized Tab; the old Tab remains closed.
   */
  async attachTarget(targetId: string, options: WaitOptions = {}): Promise<Tab> {
    this.requireHighLevel();
    const step = budget(options, 'Attaching a target');
    let info = this.targetInfo.get(targetId);
    if (!info) {
      ({ targetInfo: info } = await this.cdp.sendWith('Target.getTargetInfo', step(), {
        targetId,
      }));
      this.targetInfo.set(targetId, info);
    }
    if (info.type !== 'page') throw new TypeError(`Target ${targetId} is not a page`);
    return this.attachForWaiter(info, step, 'Attaching a target');
  }
  /** @internal Removes a disposed tab from the live map before close listeners run. */
  removeTab(tab: Tab): void {
    if (this.tabMap.get(tab.id) === tab) this.tabMap.delete(tab.id);
  }
  /** @internal The attach of a page target still in progress, until its tab is initialized. */
  attachInProgress(targetId: string): Promise<Tab> | undefined {
    return this.attaching.get(targetId)?.promise;
  }
  /** Attach one independent raw session, without enabling domains or configuring the page. */
  attachSession(targetId: string, options: WaitOptions = {}): Promise<TargetSession> {
    return this.connection.attachSession(targetId, options);
  }
  private requireHighLevel(): void {
    if (this.attachPolicy === 'none')
      throw new StealthCdpError(
        "attach: 'none' forbids Tab creation; use attachSession() and raw CDP",
      );
  }
  /**
   * Explicit caller wait on a shared page attach: each caller keeps its own deadline/signal, and
   * the shared attach is cancelled (triggering late-session detach cleanup) only when the last
   * waiter leaves without a browser-level owner.
   */
  private async attachForWaiter(
    info: Protocol.Target.TargetInfo,
    step: () => WaitOptions,
    label: string,
  ): Promise<Tab> {
    const wait = step();
    if (!this.attaching.has(info.targetId)) {
      const ready = this.tabMap.get(info.targetId);
      if (ready && !ready.closed) return ready;
    }
    const entry = this.startAttach(info, undefined, false);
    entry.waiters++;
    try {
      return await bounded(
        entry.promise,
        { ...wait, timeout: wait.timeout ?? this.connection.timeout },
        label,
      );
    } finally {
      entry.waiters--;
      if (!entry.done && !entry.ownedByBrowser && entry.waiters === 0) {
        entry.abort.abort(new TimeoutError(`${label} cancelled: no remaining waiters`));
      }
    }
  }
  private attach(info: Protocol.Target.TargetInfo, step?: () => WaitOptions): Promise<Tab> {
    if (!this.attaching.has(info.targetId)) {
      const ready = this.tabMap.get(info.targetId);
      if (ready && !ready.closed) return Promise.resolve(ready);
    }
    const entry = this.startAttach(info, step, true);
    return entry.promise;
  }
  private startAttach(
    info: Protocol.Target.TargetInfo,
    browserStep: (() => WaitOptions) | undefined,
    ownedByBrowser: boolean,
  ): {
    readonly promise: Promise<Tab>;
    readonly abort: AbortController;
    ownedByBrowser: boolean;
    waiters: number;
    done: boolean;
  } {
    const existing = this.attaching.get(info.targetId);
    if (existing) {
      if (ownedByBrowser) existing.ownedByBrowser = true;
      return existing;
    }
    const ready = this.tabMap.get(info.targetId);
    if (ready) {
      ready.dispose();
      this.tabMap.delete(info.targetId);
    }
    const abort = new AbortController();
    const entry = {
      promise: undefined as unknown as Promise<Tab>,
      abort,
      ownedByBrowser,
      waiters: 0,
      done: false,
    };
    const sharedWait = (): WaitOptions => {
      if (abort.signal.aborted) throw abortReason(abort.signal);
      if (browserStep) return withSignal(browserStep(), abort.signal);
      // Explicit waiter-owned attaches are bounded by each waiter's own deadline (which may be
      // shorter OR longer than connection.timeout) and aborted when the last waiter exits.
      return {
        timeout: entry.ownedByBrowser ? this.connection.timeout : MAX_TIMEOUT,
        signal: abort.signal,
      };
    };
    const task = (async () => {
      const session = await this.connection.attachPlainSession(info.targetId, sharedWait());
      const sessionId = session.id!;
      let tab: Tab | undefined;
      try {
        const context = await this.resolveContext(info.browserContextId, sharedWait());
        tab = new Tab(this, context, info.targetId, session);
        await bounded(tab.initialize(), sharedWait(), 'Tab initialization');
        sharedWait();
        if (!entry.ownedByBrowser && entry.waiters === 0) {
          throw new TimeoutError('Attaching a target cancelled: no remaining waiters');
        }
        entry.done = true;
        if (tab.closed) throw tab.session.closedError();
        this.tabMap.set(info.targetId, tab);
        tab.markReady();
        this.tabCreated.emit(tab);
        return tab;
      } catch (e) {
        tab?.dispose();
        this.tabMap.delete(info.targetId);
        if (!this.closed) void this.connection.cleanupAttachment(sessionId);
        throw e;
      }
    })();
    (entry as { promise: Promise<Tab> }).promise = task;
    this.attaching.set(info.targetId, entry);
    void task
      .finally(() => {
        if (this.attaching.get(info.targetId) === entry) this.attaching.delete(info.targetId);
      })
      .catch(() => {});
    return entry;
  }
  /**
   * Opens a tab and navigates it to `url`. `timeout` and `signal` cover creating the tab, attaching
   * it and the navigation together. A tab that does not finish opening is closed again, including
   * one Chrome creates after the caller stopped waiting; once the deadline has passed or the signal
   * has aborted, the call does not wait for that.
   */
  newTab(
    url = 'about:blank',
    context = this.defaultContext,
    options: NewTabOptions = {},
  ): Promise<Tab> {
    return this.createAndOpenTab(context, url, options);
  }
  /** @internal Creates a blank page in `context`, attaches it, and loads `url` with failure/cancellation cleanup. */
  async createAndOpenTab(
    context: BrowserContext,
    url: string,
    options: NewTabOptions,
    hooks: {
      aroundCreate?: (fn: () => Promise<string>) => Promise<string>;
      onCreated?: (targetId: string) => void;
      onClosing?: (targetId: string, closing: Promise<void>) => void;
      track?: (task: Promise<unknown>) => void;
      isCancelled?: () => boolean;
      cancelledError?: (cause: unknown) => Error;
      close?: (targetId: string) => Promise<void>;
      prepareTab?: (tab: Tab, step: () => WaitOptions) => Promise<void>;
    } = {},
  ): Promise<Tab> {
    this.requireHighLevel();
    const step = budget(options, 'Opening a tab');
    const wait = { timeout: this.connection.timeout, ...step() };
    let createSent = false;
    const runCreate = () =>
      this.createPage(context, options.background === true, () => {
        createSent = true;
      });
    const created = (hooks.aroundCreate ? hooks.aroundCreate(runCreate) : runCreate()).then(
      (targetId) => {
        hooks.onCreated?.(targetId);
        return targetId;
      },
    );
    hooks.track?.(created);
    let targetId: string;
    try {
      targetId = await bounded(created, wait, 'Opening a tab');
    } catch (error) {
      // Once Target.createTarget cleared beforeSend, a new tab may exist in Chrome whose late
      // close has not been confirmed before returning to the caller.
      if (createSent) options.onUnrecoveredClose?.();
      const late = created.then(
        (id) => {
          if (hooks.close) return hooks.close(id);
          const closing = this.closeCreated(id);
          hooks.onClosing?.(id, closing);
          return closing.catch((failure: unknown) => this.reportCloseFailure(id, failure));
        },
        () => {},
      );
      if (hooks.track) hooks.track(late);
      else void late;
      throw error;
    }
    let tab: Tab | undefined;
    let failure: unknown;
    try {
      if (!hooks.isCancelled?.())
        tab = await this.openPage(targetId, url, options, step, hooks.prepareTab);
    } catch (error) {
      failure = error;
    }
    if (tab && !hooks.isCancelled?.()) return tab;
    if (hooks.close) {
      const closing = hooks.close(targetId);
      hooks.track?.(closing);
      await within(closing, step).catch(() => {});
    } else {
      let closeSettled = false;
      const closing = this.closeCreated(targetId).then(
        () => {
          closeSettled = true;
        },
        (closeError: unknown) => {
          options.onUnrecoveredClose?.();
          throw closeError;
        },
      );
      const report = (closeError: unknown) => this.reportCloseFailure(targetId, closeError);
      hooks.onClosing?.(targetId, closing);
      await within(closing, step, report).catch(report);
      if (!closeSettled) options.onUnrecoveredClose?.();
    }
    if (hooks.isCancelled?.() && hooks.cancelledError) throw hooks.cancelledError(failure);
    throw failure;
  }
  /**
   * @internal Reports a failure to close a page that no caller hears of, as the caller has an error
   * of its own or stopped waiting. A page that is gone needed no closing.
   */
  reportCloseFailure(targetId: string, error: unknown): void {
    if (!this.closed && this.targetInfo.has(targetId) && !isTargetGone(error))
      this.reportError(error);
  }
  /**
   * @internal Closes a page from createPage(). One still being attached is closed through its Tab
   * once attached, so that the Tab ends with the page.
   */
  async closeCreated(targetId: string): Promise<void> {
    const tab =
      (await this.attachInProgress(targetId)?.catch(() => undefined)) ?? this.tabMap.get(targetId);
    if (tab && !tab.closed) await tab.close();
    else await this.cdp.send('Target.closeTarget', { targetId });
  }
  /**
   * @internal Creates a blank page in `context` and resolves with its target ID. The command has no
   * deadline of its own, so that a page Chrome creates after its caller stopped waiting is still
   * reported and can be closed.
   */
  async createPage(
    context: BrowserContext,
    background = false,
    onSent?: () => void,
  ): Promise<string> {
    this.requireHighLevel();
    context.assertOpen();
    if (background) this.pendingBackgroundCreates++;
    try {
      const { targetId } = await this.cdp.sendWith(
        'Target.createTarget',
        withSentHook({ timeout: MAX_TIMEOUT }, onSent),
        {
          url: 'about:blank',
          browserContextId: context.id,
          ...(background ? { background: true } : {}),
        },
      );
      if (background) {
        const seen = this.pendingBackgroundObserved.delete(targetId);
        if (!seen && !this.targetInfo.has(targetId)) {
          this.backgroundTargets.add(targetId);
        }
      }
      return targetId;
    } finally {
      if (background) {
        this.pendingBackgroundCreates--;
        if (this.pendingBackgroundCreates === 0 && this.pendingBackgroundObserved.size > 0) {
          this.frontTab = undefined;
          this.pendingBackgroundObserved.clear();
        }
      }
    }
  }
  /** @internal Attaches a page from createPage() and loads `url`, within `step`'s budget. */
  async openPage(
    targetId: string,
    url: string,
    options: NavigationOptions,
    step: () => WaitOptions,
    prepareTab?: (tab: Tab, step: () => WaitOptions) => Promise<void>,
  ): Promise<Tab> {
    const { targetInfo } = await this.cdp.sendWith('Target.getTargetInfo', step(), { targetId });
    this.targetInfo.set(targetId, targetInfo);
    const tab = await this.attachForWaiter(targetInfo, step, 'Opening a tab');
    if (prepareTab) await prepareTab(tab, step);
    if (url !== 'about:blank') await tab.goto(url, { ...options, ...step() });
    return tab;
  }
  /** A scope for the pages of one task in the default context; see TabScope. */
  tabScope(): TabScope {
    return this.defaultContext.tabScope();
  }
  async newContext(options: ContextOptions = {}): Promise<BrowserContext> {
    const inputPolicy = options.inputPolicy && checkedInputPolicy(options.inputPolicy);
    const proxy = options.proxy ? await ProxyForwarder.create(options.proxy) : undefined;
    try {
      const { browserContextId } = await this.cdp.send('Target.createBrowserContext', {
        proxyServer: proxy?.url ?? options.proxyServer,
        proxyBypassList: options.proxyBypassList,
        originsWithUniversalNetworkAccess: options.originsWithUniversalNetworkAccess,
        // The forwarder runs in this process, so the context ends with this client's connection.
        disposeOnDetach: proxy ? true : undefined,
      });
      const context = new BrowserContext(
        this,
        browserContextId,
        proxy,
        !!(options.proxy || options.proxyServer),
      );
      context.setDefaultInputPolicy(inputPolicy);
      this.contextMap.set(browserContextId, context);
      return context;
    } catch (e) {
      await proxy?.close();
      throw e;
    }
  }
  waitForTab(
    predicate: (tab: Tab) => boolean = () => true,
    options: WaitOptions = {},
  ): Promise<Tab> {
    return this.waitEvent(this.tabCreated, predicate, options, 'new tab');
  }
  /** @internal */
  waitEvent<T>(
    hub: EventHub<T>,
    predicate: (event: T) => boolean,
    options: WaitOptions = {},
    label: string,
    session = this.cdp,
  ): Promise<T> {
    if (session.closed)
      return Promise.reject(session.closeReason ?? new DisconnectedError('Session closed'));
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    let done = false;
    let predicateError = false;
    let cleanup = () => {};
    const event = new Promise<T>((resolve, reject) => {
      const off = hub.on((e) => {
        if (done) return;
        try {
          if (predicate(e)) {
            cleanup();
            resolve(e);
          }
        } catch (error) {
          predicateError = true;
          cleanup();
          reject(error);
        }
      });
      const offClose = session.disconnected.on((error) => {
        if (done) return;
        cleanup();
        reject(error);
      });
      cleanup = () => {
        if (done) return;
        done = true;
        options.signal?.removeEventListener('abort', cleanup);
        off();
        offClose();
      };
      options.signal?.addEventListener('abort', cleanup, { once: true });
    });
    return bounded(
      event,
      { timeout: options.timeout ?? this.connection.timeout, signal: options.signal },
      label,
    )
      .catch((error: unknown) => {
        if (!predicateError && !options.signal?.aborted && error instanceof TimeoutError)
          throw new TimeoutError(`Timed out waiting for ${label}`);
        throw error;
      })
      .finally(cleanup);
  }
  /** Wait for wire replies and library attachment cleanup; see Connection.drain(). */
  drain(options: DrainOptions = {}): Promise<void> {
    return this.connection.drain(options);
  }
  /** Disconnect CDP without relinquishing process ownership. Pipe Chrome exits on disconnect. */
  async disconnect(): Promise<void> {
    await this.connection.close();
  }
  /**
   * Leave Chrome running and return its WebSocket endpoint for Browser.connect().
   * Launched browsers require detached: true. Profiles are retained, including temporary ones.
   * Idempotent; subsequent close()/async disposal only disconnects.
   */
  release(): Promise<string> {
    if (this.releasing) return this.releasing;
    if (this.closeStarted) return Promise.reject(new StealthCdpError('Browser is already closing'));
    if (!this.endpoint)
      return Promise.reject(
        new StealthCdpError(
          'release() requires WebSocket transport; Chrome exits when CDP pipes close',
        ),
      );
    try {
      if (this.process) BrowserProcess.prototype.assertReleasable.call(this.process);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.contexts.some((context) => context.proxy))
      return Promise.reject(
        new StealthCdpError(
          'release() cannot hand off an in-process proxy; close its context first',
        ),
      );
    return (this.releasing = this.releaseInternal());
  }
  private async releaseInternal(): Promise<string> {
    try {
      await this.process?.release();
    } catch (error) {
      if (error instanceof ReleaseUncertainError) {
        await this.disconnect();
        this.downloads.clear();
      } else {
        this.releasing = undefined;
      }
      throw error;
    }
    await this.disconnect();
    this.downloads.clear();
    return this.endpoint!;
  }
  /** A failed close is not cached, so a later close() can retry the shutdown. */
  close(): Promise<void> {
    this.closeStarted = true;
    return (this.closing ??= this.closeInternal().catch((error: unknown) => {
      this.closing = undefined;
      throw error;
    }));
  }
  private async closeInternal(): Promise<void> {
    await this.releasing?.catch(() => {});
    try {
      if (this.owned && !this.process!.diagnostics.exited) {
        if (!this.closed) {
          await this.cdp.sendWith('Browser.close', { timeout: 3000 }).catch(() => {});
          // Chrome's own shutdown, which busy Windows hosts take seconds to finish.
          await this.process!.waitForExit(10_000);
        } else if (this.endpoint) {
          // If disconnect() closed our CDP connection earlier, attempt a brief graceful Browser.close
          // before falling back to OS process termination so persistent profiles flush cleanly.
          try {
            const transport = await WebSocketTransport.connect(this.endpoint, { timeout: 1500 });
            const tempConn = new Connection(transport, { timeout: 1500 });
            try {
              await tempConn.root.sendWith('Browser.close', { timeout: 1500 }).catch(() => {});
            } finally {
              await tempConn.close().catch(() => {});
            }
            await this.process!.waitForExit(10_000);
          } catch {}
        } else {
          await this.process!.waitForExit(1500);
        }
      }
    } finally {
      try {
        await this.connection.close();
      } finally {
        try {
          if (this.owned) await this.process!.close();
        } finally {
          try {
            await settleAll(
              [...this.contexts]
                .map((context) => context.proxy?.close())
                .filter((p): p is Promise<void> => p !== undefined),
            );
          } finally {
            this.downloads.clear();
          }
        }
      }
    }
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** A single deadline covers discovery and initialization, not each command separately. */
async function initializeWithin<T>(
  options: WaitOptions,
  run: (step: () => WaitOptions, startup: StartupTracker) => Promise<T>,
): Promise<T> {
  const startup = new StartupTracker(options.signal);
  const timeout = timeoutValue(options.timeout ?? CONNECT_TIMEOUT);
  const controller = new AbortController();
  const { signal } = withSignal(options, controller.signal);
  const timer = setTimeout(
    () => controller.abort(new TimeoutError('Browser initialization timed out')),
    timeout,
  );
  try {
    return await run(budget({ timeout, signal }, 'Browser initialization'), startup);
  } catch (error) {
    startup.fail(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
