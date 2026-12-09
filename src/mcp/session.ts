import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Protocol } from 'devtools-protocol';
import { Browser, type ConnectOptions } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import type { Tab } from '../page/tab.ts';
import type { Frame } from '../page/frames.ts';
import type { NavigationOptions } from '../page/navigation.ts';
import { batchEvaluateIsolated, Element } from '../dom/element.ts';
import { query } from '../dom/query.ts';
import { isElementEnabled, isElementVisible } from '../dom/browser-runtime.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import {
  createIsolatedWorldPool,
  createProbeWorld,
  type IsolatedWorldPool,
} from '../page/isolated-world.ts';
import {
  DisconnectedError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import { abortReason, budget, delay, EventHub, normalizeText, type WaitOptions } from '../utils.ts';
import { defaultMcpLaunchOptions } from './auth.ts';
import { OperationQueue } from './queue.ts';
import type { BrowserAllocation } from './pool.ts';
import { cloneInputPolicy, type InputPolicy } from '../input/behavior.ts';
import type { DiagnoseEnvironmentOptions, GeoIPResolver } from '../page/diagnostics.ts';
import {
  axProperty,
  diffSnapshots,
  frameGeometry,
  frameViewportClip,
  intersectBox,
  LANDMARK_ROLES,
  scrollClipOrigins,
  inViewport,
  renderSnapshot,
  renderSnapshotDiff,
  selectNodes,
  type Box,
  type FrameGeometry,
  type Snapshot,
  type SnapshotDiff,
  type SnapshotLandmark,
  type SnapshotNode,
  type SnapshotOptions,
} from './snapshot.ts';
export type {
  Box,
  Snapshot,
  SnapshotDiff,
  SnapshotLandmark,
  SnapshotNode,
  SnapshotOptions,
  SnapshotScroll,
} from './snapshot.ts';
import type { RemoteHandoff, RemoteHandoffOptions } from './handoff.ts';
import type { Session } from '../protocol/connection.ts';
import { McpRegistry, type RefMeta } from './registry.ts';
export type { RefMeta } from './registry.ts';
import {
  DevtoolsCaptureManager,
  type ConsoleReadOptions,
  type NetworkBodyResult,
  type NetworkReadOptions,
} from './devtools-capture.ts';
export type {
  ConsoleEntry,
  ConsoleLevel,
  ConsoleReadOptions,
  NetworkBodyResult,
  NetworkEntry,
  NetworkReadOptions,
} from './devtools-capture.ts';

export type BrowserActionName =
  | 'open'
  | 'goto'
  | 'back'
  | 'forward'
  | 'reload'
  | 'close_tab'
  | 'close_browser'
  | 'evaluate'
  | 'click'
  | 'click_at'
  | 'hover'
  | 'drag'
  | 'fill'
  | 'type'
  | 'press_key'
  | 'select'
  | 'check'
  | 'scroll'
  | 'upload'
  | 'dialog'
  | 'wait'
  | 'input_policy'
  | 'environment'
  | 'storage_state';

export interface BrowserActionContext {
  readonly action: BrowserActionName;
  readonly tabId?: string;
  readonly tab?: Tab;
  readonly element?: Element;
  readonly toElement?: Element;
  readonly dialog?: { type: string; message: string; defaultPrompt: string } | null;
  readonly args: Readonly<Record<string, unknown>>;
  readonly batch?: { readonly stepIndex: number; readonly totalSteps: number };
  readonly signal: AbortSignal;
}

export interface BrowserMcpOptions {
  /** Lazy launch; mutually exclusive with connect. */
  launch?: LaunchOptions;
  /** Disconnecting from this browser never terminates its process. */
  connect?: ConnectOptions;
  /** Connect mode only: also expose tabs that existed before or were opened outside this server. */
  exposeExistingTabs?: boolean;
  /** Upstream proxy URL (http, https or socks). Applied per lease context; not available with connect. */
  proxy?: string;
  /** Explicitly allow asking the user to operate an accessible browser window. */
  humanInteraction?: boolean;
  /** Allows browser_handoff with mode "remote" over the HTTP service. */
  remoteHandoff?: boolean | RemoteHandoffOptions;
  inputPolicy?: InputPolicy;
  /** Host-configured probes only; tools cannot supply arbitrary egress URLs. */
  environmentDiagnostics?: DiagnoseEnvironmentOptions;
  geoIPResolver?: GeoIPResolver;
  /** Files upload steps may send; tools pass names relative to this directory. */
  uploadDir?: string;
  /** Enables downloads in browser_devtools; completed files are saved under sanitized original filenames. */
  downloadDir?: string;
  /** Enables storage_state in browser_devtools. Named JSON files live in a subdirectory per principal. */
  stateDir?: string;
  /** Encrypts the files of stateDir with this 32-byte key or passphrase. */
  stateKey?: Uint8Array | string;
  /** Tool names that are not registered. */
  disabledTools?: string[];
  /** Registers only observation, navigation/lifecycle and read-only devtools. */
  readOnly?: boolean;
  /** Host opt-in allowing browser_devtools({ action: 'network', subAction: 'body' }). */
  allowNetworkBody?: boolean | { maxBytes?: number };
  /** Host opt-in allowing browser_devtools({ action: 'console', subAction: 'start', includeRuntime: true }). */
  allowConsoleRuntime?: boolean;
  /** Optional host policy hook invoked before state-mutating or navigation actions. */
  beforeAction?: (ctx: BrowserActionContext) => void | Promise<void>;
  /** Default value of `includeBoxes` for snapshots. Defaults to `true`. */
  defaultIncludeBoxes?: boolean;
  /** Custom class-name matcher for non-ARIA selected/active/checked state extraction in snapshots. */
  selectedClassPattern?: RegExp | false;
  /** Omit MCP 2026-07-28 HTTP-only schema extensions such as `x-mcp-header`. */
  compatibleSchemas?: boolean;
  /** Default per-tool timeout in milliseconds when omitted. */
  defaultTimeout?: number;
}

interface SessionOptions extends BrowserMcpOptions {
  acquire?: (signal: AbortSignal) => Promise<BrowserAllocation>;
  queueLimit?: number;
  operationTimeout?: number;
}

export type WaitFor = 'none' | 'auto' | 'settle' | 'load';
export type TabFrameInfo = {
  frameId: string;
  parentId: string | null;
  url: string;
  generation: number;
};
export type TabLastInputSummary = {
  action: string;
  status: string;
  events: number;
  completedSegments: number;
  cleanup: unknown;
};
export type TabInfo = {
  tabId: string;
  url: string;
  title?: string;
  openerTabId?: string;
  inputPolicy?: InputPolicy;
  lastInput?: TabLastInputSummary;
  dialog: { type: string; message: string; defaultPrompt: string } | null;
  frames: TabFrameInfo[];
};
export type TabActivityInfo = TabInfo & {
  active: boolean;
  visible?: boolean;
  focused?: boolean;
};
export type SessionStatus = {
  connected: boolean;
  owned: boolean;
  contextId: string | null;
  queuedOperations: number;
  retainedRefs: number;
  retainedTabAliases: number;
  tabs: TabInfo[];
};
export type SessionActivityStatus = Omit<SessionStatus, 'tabs'> & {
  activeTabId: string | null;
  tabs: TabActivityInfo[];
};
export interface DownloadEntry {
  guid: string;
  sequence: number;
  tabId: string;
  url: string;
  suggestedFilename: string;
  state: 'inProgress' | 'completed' | 'canceled';
  file: string;
}
export interface ElementDescription {
  ref: string;
  frameId: string;
  role: string;
  name: string;
  tag: string;
  text: string;
  visible: boolean;
  enabled: boolean;
  inViewport: boolean;
}
export type ObstructionDiagnostic =
  | { clippedOutOfViewport: true }
  | { opaqueHost: true; tag: string }
  | {
      ref: string;
      frameId: string;
      tag: string;
      role: string;
      name: string;
      text: string;
    };
export interface RoleQuery {
  role: string;
  name?: string;
  exact?: boolean;
}
type TabInfoDetail = 'full' | 'compact';

const STATES = [
  'disabled',
  'focused',
  'checked',
  'selected',
  'expanded',
  'pressed',
  'required',
  'readonly',
  'invalid',
  'multiselectable',
  'level',
];
const ROLE_SYNONYMS: Record<string, readonly string[]> = {
  option: ['option', 'listboxoption', 'menulistoption'],
  combobox: ['combobox', 'popupbutton'],
};
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

const DESCRIBE_ELEMENT_FN = `(el) => {
  const isVisible = ${isElementVisible.toString()};
  const isEnabled = ${isElementEnabled.toString()};
  const normalize = ${normalizeText.toString()};
  const r = el.getBoundingClientRect();
  const password = el instanceof HTMLInputElement && el.type === 'password';
  return {
    tag: el.tagName.toLowerCase(),
    text: password ? '' : normalize(el.innerText ?? el.textContent ?? '').slice(0, 160),
    visible: isVisible(el),
    enabled: isEnabled(el),
    inViewport:
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth,
  };
}` as unknown as (el: HTMLElement) => {
  tag: string;
  text: string;
  visible: boolean;
  enabled: boolean;
  inViewport: boolean;
};

/** One browser and short-ref registry per MCP connection or lease. */
export class BrowserMcpSession {
  private browser?: Browser;
  private opening?: Promise<Browser>;
  private queue: OperationQueue;
  private tasks = new Set<Promise<unknown>>();
  private allocation?: BrowserAllocation;
  private lifetime = new AbortController();
  private closing?: Promise<void>;
  private readonly registry = new McpRegistry();
  private readonly devtools: DevtoolsCaptureManager;
  private readonly worldPools = new Map<Session, IsolatedWorldPool>();
  private lastActiveTabId?: string;
  private dialogs = new Map<string, { type: string; message: string; defaultPrompt: string }>();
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
  private downloads: DownloadEntry[] = [];
  private downloadSequence = 0;
  private downloadCursors = new Map<string, number>();
  private downloadContexts = new WeakMap<BrowserContext, Promise<void>>();
  readonly options: SessionOptions;

  constructor(options: SessionOptions) {
    const cap =
      typeof options.allowNetworkBody === 'object' ? options.allowNetworkBody.maxBytes : undefined;
    if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 0))
      throw new RangeError('allowNetworkBody.maxBytes must be a non-negative safe integer');
    this.options = options;
    if (options.launch && options.connect)
      throw new TypeError('Choose launch or connect, not both');
    if (options.connect && !options.acquire)
      throw new TypeError('Connecting to a browser requires a browser pool');
    this.queue = new OperationQueue(options.queueLimit ?? 32);
    this.devtools = new DevtoolsCaptureManager({
      readOnly: options.readOnly,
      allowNetworkBody: options.allowNetworkBody,
      allowConsoleRuntime: options.allowConsoleRuntime,
    });
  }

  /** @internal Exposed for snapshot cache tests. */
  get lastSnapshots(): Map<string, Snapshot> {
    return this.registry.lastSnapshots;
  }

  tabAlias(rawId: string): string {
    return this.registry.tabAlias(rawId);
  }

  resolveTabId(id: string): string {
    if (id === 'active') {
      const liveTabs = this.tabs();
      const chosen =
        (this.browser?.frontTab && liveTabs.includes(this.browser.frontTab)
          ? this.browser.frontTab
          : undefined) ??
        (this.lastActiveTabId ? liveTabs.find((t) => t.id === this.lastActiveTabId) : undefined) ??
        liveTabs.at(-1);
      return chosen?.id ?? id;
    }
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

  run<T>(signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>, open = false): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new TimeoutError('Browser operation deadline exceeded')),
      this.options.operationTimeout ?? 30000,
    );
    const combined = AbortSignal.any([signal, this.lifetime.signal, controller.signal]);
    const result = this.queue.run(
      combined,
      async () => {
        combined.throwIfAborted();
        if (open) await this.getBrowser(combined);
        const invoke = () => task(combined);
        return this.allocation ? this.allocation.queue.run(combined, invoke) : invoke();
      },
      () => {
        clearTimeout(timer);
        this.changes.emit();
      },
    );
    this.changes.emit();
    return this.track(result);
  }

  interrupt<T>(signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    combined.throwIfAborted();
    return this.track(Promise.resolve().then(() => task(combined)));
  }

  async getBrowser(signal: AbortSignal): Promise<Browser> {
    signal.throwIfAborted();
    if (this.opening) return this.opening;
    if (this.browser) {
      if (this.browser.closed)
        throw new DisconnectedError(
          'Browser disconnected; call browser_navigate({ action: "close_browser" }) before reopening',
        );
      return this.browser;
    }
    const options = this.options.connect ?? this.options.launch;
    const signals = [signal, this.lifetime.signal];
    if (options?.signal) signals.push(options.signal);
    const combined = AbortSignal.any(signals);
    let opening!: Promise<Browser>;
    opening = (async () => {
      let allocation: BrowserAllocation | undefined;
      let browser: Browser | undefined;
      try {
        if (this.options.acquire) {
          allocation = await this.options.acquire(combined);
          browser = allocation.browser;
        } else {
          browser = await Browser.launch({
            ...defaultMcpLaunchOptions(this.options.launch),
            signal: combined,
          });
        }
        if (combined.aborted) throw abortReason(combined);
        if (this.options.downloadDir) {
          const contexts = new Set<BrowserContext>();
          if (allocation?.context) {
            contexts.add(allocation.context);
          } else {
            for (const tab of browser.tabs) if (tab.context) contexts.add(tab.context);
          }
          for (const context of contexts) await this.prepareContext(context);
          if (combined.aborted) throw abortReason(combined);
        }
        const opened = browser;
        this.allocation = allocation;
        this.browser = opened;
        const watch = (tab: Tab) => {
          if (this.allocation?.context && tab.context !== this.allocation.context) return;
          this.tabAlias(tab.id);
          const info = opened.targetInfo?.get(tab.id);
          const knownTitle = info?.title?.trim();
          if (knownTitle) this.registry.titles.set(tab.id, knownTitle.slice(0, 500));
          if (info?.openerId && this.registry.hasTabAlias(info.openerId)) {
            this.registry.openers.set(tab.id, info.openerId);
          }
          tab.framesManager.retired?.on((frame) => {
            this.registry.clearFrameSnapshots(tab.id, frame.id);
          });
          tab.framesManager.changes.on((event) => {
            if (event && !event.sameDocument && event.frame === tab.mainFrame)
              this.registry.titles.delete(tab.id);
            if (event && !event.sameDocument)
              this.registry.clearFrameSnapshots(tab.id, event.frame.id);
            this.changed('navigation', tab.id);
          });
          tab.session.on('Page.javascriptDialogOpening', (event) => {
            this.dialogs.set(tab.id, {
              type: event.type,
              message: event.message.slice(0, 2000),
              defaultPrompt: event.defaultPrompt ?? '',
            });
            this.changed('dialog', tab.id);
          });
          tab.session.on('Page.javascriptDialogClosed', () => {
            this.dialogs.delete(tab.id);
            this.changed('dialog-closed', tab.id);
          });
          tab.session.disconnected.on(() => {
            const closedAlias = this.registry.peekTabAlias(tab.id);
            this.dialogs.delete(tab.id);
            if (this.lastActiveTabId === tab.id) this.lastActiveTabId = undefined;
            if (!this.downloads.some((d) => d.tabId === tab.id)) {
              this.downloadCursors.delete(tab.id);
            }
            this.registry.onTabClosed(
              tab.id,
              this.tabs().filter((t) => t.id !== tab.id),
              this.downloads.map((d) => d.tabId),
            );
            this.devtools.onTabClosed(tab.id);
            this.recordEvent('tab-closed', closedAlias);
          });
          tab.downloads.on((download) => {
            const entry: DownloadEntry = {
              guid: download.guid,
              sequence: ++this.downloadSequence,
              tabId: tab.id,
              url: download.url.slice(0, 2000),
              suggestedFilename: download.suggestedFilename.slice(0, 500),
              state: 'inProgress',
              file: download.filename,
            };
            this.downloads.push(entry);
            if (this.downloads.length > 100) this.downloads.shift();
            const off = download.updates.on(() => {
              if (download.status === 'inProgress') return;
              off();
              entry.state = download.status;
              entry.file = download.filename;
              this.changed('download', tab.id);
            });
            this.changed('download', tab.id);
          });
          if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
          this.changed('tab-opened', tab.id);
        };
        for (const tab of browser.tabs) watch(tab);
        const offCreated = browser.tabCreated.on(watch);
        const offTargetInfo = browser.cdp?.on?.('Target.targetInfoChanged', ({ targetInfo }) => {
          if (targetInfo.type !== 'page') return;
          // Strict ownership check: never track unowned tabs on a connected shared browser.
          if (!this.registry.hasTabAlias(targetInfo.targetId)) return;
          const title = targetInfo.title.trim();
          if (title) this.registry.titles.set(targetInfo.targetId, title.slice(0, 500));
          else this.registry.titles.delete(targetInfo.targetId);
          if (targetInfo.openerId && this.registry.hasTabAlias(targetInfo.openerId))
            this.registry.openers.set(targetInfo.targetId, targetInfo.openerId);
        });
        this.unwatch = () => {
          offCreated();
          offTargetInfo?.();
        };
        return browser;
      } catch (error) {
        this.unwatch?.();
        this.unwatch = undefined;
        if (allocation) await allocation.release().catch(() => {});
        else await browser?.close().catch(() => {});
        this.allocation = undefined;
        this.browser = undefined;
        throw error;
      } finally {
        if (this.opening === opening) this.opening = undefined;
      }
    })();
    this.opening = opening;
    return opening;
  }

  status(): SessionStatus {
    return {
      connected: !!this.browser && !this.browser.closed,
      owned: this.browser?.owned ?? false,
      contextId: this.allocation?.context?.id ?? null,
      queuedOperations: this.queue.size,
      retainedRefs: this.registry.retainedRefs,
      retainedTabAliases: this.registry.retainedTabAliases,
      tabs: this.tabs().map((t) => this.tabInfo(t, 'full')),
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
          };
        }
        try {
          const res = await tab.mainFrame.evaluate<{ visible: boolean; focused: boolean }>(
            '({ visible: document.visibilityState === "visible", focused: typeof document.hasFocus === "function" ? document.hasFocus() : false })',
            undefined,
            { world: 'isolated', timeout: 150, signal },
          );
          if (
            res &&
            typeof res === 'object' &&
            typeof res.visible === 'boolean' &&
            typeof res.focused === 'boolean'
          ) {
            return { tab, visible: res.visible, focused: res.focused };
          }
        } catch {}
        return {
          tab,
          visible: undefined as boolean | undefined,
          focused: undefined as boolean | undefined,
        };
      }),
    );
    const focusedTab = probes.find((p) => p.focused)?.tab;
    const visibleTabs = probes.filter((p) => p.visible).map((p) => p.tab);
    let activeTab: Tab | undefined = focusedTab;
    if (!activeTab && visibleTabs.length === 1) {
      activeTab = visibleTabs[0];
    } else if (!activeTab && visibleTabs.length > 1) {
      activeTab =
        visibleTabs.find((t) => t === this.browser?.frontTab) ??
        visibleTabs.find((t) => t.id === this.lastActiveTabId) ??
        visibleTabs.at(-1);
    }
    if (!activeTab) {
      activeTab =
        (this.browser?.frontTab && liveTabs.includes(this.browser.frontTab)
          ? this.browser.frontTab
          : undefined) ??
        (this.lastActiveTabId ? liveTabs.find((t) => t.id === this.lastActiveTabId) : undefined) ??
        liveTabs.at(-1);
    }
    if (focusedTab || visibleTabs.length > 0) {
      this.lastActiveTabId = activeTab?.id;
    } else if (activeTab && !this.lastActiveTabId) {
      this.lastActiveTabId = activeTab.id;
    }
    return { probes, activeTab };
  }

  async resolveActiveTab(signal?: AbortSignal): Promise<Tab> {
    const liveTabs = this.tabs();
    if (!liveTabs.length) {
      throw new DisconnectedError(
        'No open tabs; call browser_navigate({ action: "open" }) or browser_navigate({ action: "tabs" })',
      );
    }
    if (liveTabs.length === 1) {
      const only = liveTabs[0]!;
      this.lastActiveTabId = only.id;
      return only;
    }
    const { activeTab } = await this.probeTabActivity(liveTabs, signal);
    const resolved = activeTab ?? liveTabs.at(-1);
    if (!resolved) {
      throw new DisconnectedError(
        'No open tabs; call browser_navigate({ action: "open" }) or browser_navigate({ action: "tabs" })',
      );
    }
    return resolved;
  }

  async resolveTab(tabId: string | undefined, signal?: AbortSignal): Promise<Tab> {
    const tab =
      tabId === undefined || tabId === '' || tabId === 'active'
        ? await this.resolveActiveTab(signal)
        : this.tab(tabId);
    if (tab.context) await this.prepareContext(tab.context);
    return tab;
  }

  async resolveDialogTab(tabId: string | undefined, signal?: AbortSignal): Promise<Tab> {
    if (tabId === undefined || tabId === '' || tabId === 'active') {
      const dialogTabs = this.tabs().filter((t) => this.dialogs.has(t.id));
      if (dialogTabs.length === 1) return dialogTabs[0]!;
    }
    return this.resolveTab(tabId, signal);
  }

  async statusWithActivity(signal?: AbortSignal): Promise<SessionActivityStatus> {
    const base = this.status();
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
      };
    });
    return {
      ...base,
      activeTabId: activeRawId ? this.tabAlias(activeRawId) : null,
      tabs,
    };
  }

  /**
   * Serialized startup helper: connects or launches the browser inside the session operation queue,
   * enforces remote handoff exclusivity, opens an initial tab when none exist, and returns status.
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
      true,
    );
  }

  tabs(): Tab[] {
    return (this.browser?.tabs ?? []).filter(
      (t) => !this.allocation?.context || t.context === this.allocation.context,
    );
  }

  private prepareContext(context: BrowserContext): Promise<void> {
    const dir = this.options.downloadDir;
    if (!dir) return Promise.resolve();
    const existing = this.downloadContexts.get(context);
    if (existing) return existing;
    const task = context.setDownloadDirectory(dir).catch((error) => {
      if (this.downloadContexts.get(context) === task) this.downloadContexts.delete(context);
      throw error;
    });
    this.downloadContexts.set(context, task);
    return task;
  }

  async newTab(
    signal: AbortSignal,
    url = 'about:blank',
    options: NavigationOptions = {},
  ): Promise<Tab> {
    const browser = await this.getBrowser(signal);
    signal.throwIfAborted();
    const context = this.allocation?.context ?? browser.defaultContext;
    await this.prepareContext(context);
    const tab = await context.newTab(url, { signal, ...options });
    if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
    this.lastActiveTabId = tab.id;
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

  clearHandledDialog(
    tabId: string,
    handled: { type: string; message: string; defaultPrompt: string } | null,
  ): void {
    const rawId = this.resolveTabId(tabId);
    if (handled && this.dialogs.get(rawId) === handled) this.dialogs.delete(rawId);
  }

  openerTab(tab: Tab): Tab | undefined {
    const openerRaw =
      this.registry.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    if (!openerRaw) return undefined;
    return this.tabs().find((t) => t.id === openerRaw && !t.closed);
  }

  tabInfo(tab: Tab, detail: TabInfoDetail = 'full'): TabInfo {
    const input = tab.inputBehavior.lastReport;
    const title = this.registry.tabTitle(tab);
    const openerRaw =
      this.registry.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    const openerTabId =
      openerRaw && this.registry.hasTabAlias(openerRaw) ? this.tabAlias(openerRaw) : undefined;
    return {
      tabId: this.tabAlias(tab.id),
      url: tab.url,
      ...(title ? { title } : {}),
      ...(openerTabId ? { openerTabId } : {}),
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
        url: f.url,
        generation: f.generation,
      })),
    };
  }

  tab(id: string): Tab {
    const raw = this.resolveTabId(id);
    const tab = this.tabs().find((t) => t.id === raw);
    if (!tab)
      throw new DisconnectedError(
        'Unknown or closed tab; call browser_navigate({ action: "tabs" })',
      );
    return tab;
  }

  frame(tabId: string, frameId?: string): Frame {
    const tab = this.tab(tabId);
    const rawFrame = frameId ? this.resolveFrameId(frameId) : undefined;
    const frame = rawFrame ? tab.frames.find((f) => f.id === rawFrame) : tab.mainFrame;
    if (!frame)
      throw new StaleElementError(
        'Unknown frame; refresh browser_navigate({ action: "tabs" }) or browser_observe({ action: "snapshot" })',
        { reason: 'frame-detached' },
      );
    return frame;
  }

  assertNoRemoteHandoff(): void {
    if (this.remote)
      throw new HandoffActiveError(
        `A person is operating this browser (handoff ${this.remote.id}); call browser_handoff({ action: "wait", handoffId: "${this.remote.id}" })`,
        { handoffId: this.remote.id },
      );
  }

  addRef(element: Element, meta?: RefMeta): string {
    return this.registry.addRef(element, meta);
  }

  refMeta(ref: string): RefMeta | undefined {
    return this.registry.getRefMeta(ref);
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

  /** Best-effort live candidate search when a ref expires after DOM re-render or navigation. */
  async findStaleCandidates(
    tab: Tab,
    meta: RefMeta | undefined,
    signal: AbortSignal,
  ): Promise<ElementDescription[]> {
    if (!meta || tab.closed || signal.aborted) return [];
    try {
      const wait: WaitOptions = { timeout: 300, signal };
      let found: Element[] = [];
      if (meta.role && meta.role !== 'generic') {
        found = await query(
          tab.mainFrame,
          { role: meta.role, ...(meta.name ? { name: meta.name } : {}) },
          { limit: 3, visible: true, ...wait },
        );
      } else if (meta.name) {
        found = await query(
          tab.mainFrame,
          { text: meta.name },
          { limit: 3, visible: true, ...wait },
        );
      } else if (meta.tag) {
        found = await query(tab.mainFrame, meta.tag, { limit: 3, visible: true, ...wait });
      }
      if (!found.length) return [];
      return await this.describeMany(found, wait);
    } catch {
      return [];
    }
  }

  async describe(
    element: Element,
    wait: WaitOptions = {},
    preKnownAx?: { role: string; name: string },
  ): Promise<ElementDescription> {
    const [dom, ax] = await Promise.all([
      element.evaluate(DESCRIBE_ELEMENT_FN, undefined, wait),
      preKnownAx
        ? Promise.resolve(undefined)
        : element.session
            .sendWith('Accessibility.getPartialAXTree', wait, {
              backendNodeId: element.backendNodeId,
              fetchRelatives: false,
            })
            .catch(() => undefined),
    ]);
    const node =
      ax?.nodes.find((n) => n.backendDOMNodeId === element.backendNodeId) ?? ax?.nodes[0];
    const role = (preKnownAx?.role ?? String(node?.role?.value ?? '')).slice(0, 100);
    const name = (preKnownAx?.name ?? String(node?.name?.value ?? '')).slice(0, 300);
    return {
      ref: this.addRef(element, { role, name, tag: dom.tag }),
      frameId: this.frameAlias(element.frame.id),
      role,
      name,
      ...dom,
    };
  }

  async describeMany(
    elements: readonly Element[],
    wait: WaitOptions = {},
    preKnownAx?: ReadonlyMap<Element, { role: string; name: string }>,
  ): Promise<ElementDescription[]> {
    if (!elements.length) return [];
    const step = budget(wait, 'Describing elements');
    const byFrame = new Map<Frame, Array<{ index: number; element: Element }>>();
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index]!;
      let list = byFrame.get(element.frame);
      if (!list) {
        list = [];
        byFrame.set(element.frame, list);
      }
      list.push({ index, element });
    }
    const output = new Array<ElementDescription | undefined>(elements.length);
    for (const [frame, group] of byFrame) {
      if (frame.detached) continue;
      let probes;
      try {
        probes = await batchEvaluateIsolated(
          group.map((g) => g.element),
          DESCRIBE_ELEMENT_FN,
          undefined,
          step(),
        );
      } catch (error) {
        if (error instanceof StaleElementError) continue;
        throw error;
      }
      const live: Array<{
        index: number;
        element: Element;
        dom: {
          tag: string;
          text: string;
          visible: boolean;
          enabled: boolean;
          inViewport: boolean;
        };
      }> = [];
      for (let i = 0; i < group.length; i++) {
        const probe = probes[i];
        if (probe?.ok) live.push({ ...group[i]!, dom: probe.value });
      }
      await Promise.all(
        live.map(async ({ index, element, dom }) => {
          const known = preKnownAx?.get(element);
          let role = known?.role;
          let name = known?.name;
          if (role === undefined || name === undefined) {
            const ax = await element.session
              .sendWith('Accessibility.getPartialAXTree', step(), {
                backendNodeId: element.backendNodeId,
                fetchRelatives: false,
              })
              .catch(() => undefined);
            const node =
              ax?.nodes.find((n) => n.backendDOMNodeId === element.backendNodeId) ?? ax?.nodes[0];
            role ??= String(node?.role?.value ?? '');
            name ??= String(node?.name?.value ?? '');
          }
          const cleanRole = role.slice(0, 100);
          const cleanName = name.slice(0, 300);
          output[index] = {
            ref: this.addRef(element, { role: cleanRole, name: cleanName, tag: dom.tag }),
            frameId: this.frameAlias(element.frame.id),
            role: cleanRole,
            name: cleanName,
            ...dom,
          };
        }),
      );
    }
    return output.filter((item): item is ElementDescription => item !== undefined);
  }

  /** Finds elements in a frame by ARIA role (and optional accessible name) via the AX tree. */
  async findByRole(
    frame: Frame,
    roleQuery: RoleQuery,
    wait: WaitOptions = {},
  ): Promise<Array<{ element: Element; role: string; name: string }>> {
    const session = frame.session;
    const generation = frame.generation;
    const { nodes } = await session.sendWith('Accessibility.getFullAXTree', wait, {
      frameId: frame.id,
    });
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while querying role', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    const wantedRole = roleQuery.role.trim().toLowerCase();
    const acceptedRoles = new Set(ROLE_SYNONYMS[wantedRole] ?? [wantedRole]);
    const wantedName = roleQuery.name !== undefined ? normalizeText(roleQuery.name) : undefined;
    const wantedNameLower = wantedName?.toLowerCase();
    const seen = new Set<number>();
    const matches: Array<{ element: Element; role: string; name: string }> = [];
    for (const node of nodes) {
      if (node.ignored || !node.backendDOMNodeId || seen.has(node.backendDOMNodeId)) continue;
      const role = String(node.role?.value ?? '');
      if (!acceptedRoles.has(role.toLowerCase())) continue;
      const rawName = String(node.name?.value ?? '');
      if (wantedName !== undefined) {
        const normalized = normalizeText(rawName);
        if (
          roleQuery.exact
            ? normalized !== wantedName
            : !normalized.toLowerCase().includes(wantedNameLower!)
        )
          continue;
      }
      seen.add(node.backendDOMNodeId);
      matches.push({
        element: new Element(frame, node.backendDOMNodeId, generation, session),
        role: role.slice(0, 100),
        name: rawName.slice(0, 300),
      });
    }
    return matches;
  }

  async diagnoseObstruction(
    element: Element,
    signal: AbortSignal,
  ): Promise<ObstructionDiagnostic | undefined> {
    if (signal.aborted) return undefined;
    try {
      element.assertValid();
      const step = budget({ timeout: 500, signal }, 'Obstruction diagnostic');
      const ctx = await inspectScrollContext(
        element.session,
        { backendNodeId: element.backendNodeId, frameId: element.frame.id },
        { includeClosedShadow: true, ...step() },
      );
      if (!ctx.inViewport) return { clippedOutOfViewport: true };
      const { sessionOffset } = await scrollClipOrigins(element.frame, ctx, step);
      const cx = sessionOffset.x + ctx.viewportClip.x + ctx.viewportClip.width / 2;
      const cy = sessionOffset.y + ctx.viewportClip.y + ctx.viewportClip.height / 2;
      const hit = await hitTestPoint(element.session, cx, cy, {
        includeClosedShadow: true,
        ...step(),
      });
      if (!hit) return undefined;
      if (hit.opaqueHost) return { opaqueHost: true, tag: hit.tag ?? 'iframe' };
      if (!hit.backendNodeId) return undefined;
      const hitFrame = element.frame.tab.frames.find((f) => f.id === hit.frameId) ?? element.frame;
      if (hitFrame === element.frame && hit.backendNodeId === element.backendNodeId)
        return undefined;
      const sameFrame = hitFrame === element.frame;
      const world = createProbeWorld(hitFrame.session, hitFrame.id);
      let info;
      try {
        info = await world.withClosedShadowRoots(
          (shadow, arg: { sameFrame: boolean }, nodes) => {
            const rawHit = nodes[0];
            const target = arg.sameFrame ? nodes[1] : null;
            if (!rawHit) return null;
            const el = rawHit.nodeType === 1 ? rawHit : shadow.composedParent(rawHit);
            if (!(el instanceof HTMLElement || el instanceof SVGElement)) return null;
            if (target) {
              for (let n: Node | null = rawHit; n; n = shadow.composedParent(n)) {
                if (n === target) return null;
              }
            }
            const interactiveTags = new Set([
              'BUTTON',
              'A',
              'INPUT',
              'SELECT',
              'TEXTAREA',
              'SUMMARY',
              'DIALOG',
            ]);
            const interactiveRoles = new Set([
              'button',
              'link',
              'dialog',
              'alertdialog',
              'menu',
              'menuitem',
              'tab',
              'option',
              'checkbox',
              'radio',
              'switch',
            ]);
            let subject: globalThis.Element = el;
            for (
              let n: Node | null = el;
              n instanceof globalThis.Element &&
              n !== document.body &&
              n !== document.documentElement;
              n = shadow.composedParent(n)
            ) {
              const role = (n.getAttribute('role') || '').toLowerCase();
              const tabindex = n.getAttribute('tabindex');
              if (
                interactiveTags.has(n.tagName) ||
                interactiveRoles.has(role) ||
                (tabindex !== null && tabindex !== '' && tabindex !== '-1')
              ) {
                subject = n;
                break;
              }
            }
            const isPassword = subject instanceof HTMLInputElement && subject.type === 'password';
            const role = (subject.getAttribute('role') || '').slice(0, 100);
            const name = (
              subject.getAttribute('aria-label') ||
              subject.getAttribute('title') ||
              subject.getAttribute('alt') ||
              ''
            )
              .trim()
              .slice(0, 200);
            const text = isPassword
              ? ''
              : (subject instanceof HTMLElement ? subject.innerText : (subject.textContent ?? ''))
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 160);
            return { tag: subject.tagName.toLowerCase(), role, name, text };
          },
          { sameFrame },
          {
            nodeBackendIds: sameFrame
              ? [hit.backendNodeId, element.backendNodeId]
              : [hit.backendNodeId],
            ...step(),
          },
        );
      } finally {
        world.dispose();
      }
      if (!info) return undefined;
      const blocker = new Element(
        hitFrame,
        hit.backendNodeId,
        hitFrame.generation,
        hitFrame.session,
      );
      return {
        ref: this.addRef(blocker, { role: info.role, name: info.name, tag: info.tag }),
        frameId: this.frameAlias(hitFrame.id),
        ...info,
      };
    } catch {
      return undefined;
    }
  }

  async snapshot(tabId: string, options: SnapshotOptions, wait: WaitOptions): Promise<Snapshot> {
    const rootElement = options.root ? this.element(tabId, options.root) : undefined;
    const rawFrameId = options.frameId ? this.resolveFrameId(options.frameId) : undefined;
    if (rootElement && rawFrameId && rootElement.frame.id !== rawFrameId)
      throw new StaleElementError('root ref belongs to a different frame');
    const frame = rootElement?.frame ?? this.frame(tabId, options.frameId);
    const session = frame.session,
      generation = frame.generation;
    const [{ nodes }, geometry] = await Promise.all([
      session.sendWith('Accessibility.getFullAXTree', wait, { frameId: frame.id }),
      frameGeometry(frame, wait, { selectedClassPattern: this.options.selectedClassPattern }).catch(
        (error: unknown): FrameGeometry => {
          if (wait.signal?.aborted || error instanceof TimeoutError || options.viewportOnly)
            throw error;
          return {
            boxes: new Map<number, Box>(),
            viewport: null,
            scroll: null,
            title: null,
            snapshotInputTypes: undefined,
          };
        },
      ),
    ]);
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while taking snapshot', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    if (geometry.title && frame === frame.tab.mainFrame)
      this.registry.titles.set(frame.tab.id, geometry.title);
    const { selected, capped, rootFound } = selectNodes(nodes, {
      root: rootElement?.backendNodeId,
      interactiveOnly: options.interactiveOnly,
      domHints: geometry,
    });
    if (rootElement && !rootFound)
      throw new StaleElementError('root ref is not in the accessibility tree');
    const box = (node: Protocol.Accessibility.AXNode) =>
      (node.backendDOMNodeId !== undefined && geometry.boxes.get(node.backendDOMNodeId)) || null;
    let subframeClip: Box | null | undefined;
    if (geometry.viewport && frame !== frame.tab.mainFrame) {
      subframeClip = await frameViewportClip(frame, geometry.viewport, () => wait).catch(() => ({
        x: 0,
        y: 0,
        width: geometry.viewport!.width,
        height: geometry.viewport!.height,
      }));
    }
    const isBoxInViewport = (b: Box, viewport: { width: number; height: number }): boolean => {
      if (subframeClip !== undefined) {
        return subframeClip !== null && intersectBox(b, subframeClip) !== null;
      }
      return inViewport(b, viewport);
    };
    let out = selected;
    if (options.viewportOnly) {
      const viewport = geometry.viewport;
      if (!viewport) throw new Error('Chrome did not report the viewport; omit viewportOnly');
      out = out.filter(({ node }) => {
        const b = box(node);
        return !!b && isBoxInViewport(b, viewport);
      });
    }
    const offset = options.offset ?? 0;
    const page = out.slice(offset, offset + options.limit);
    const includeBoxes = options.includeBoxes !== false;
    const childFrames = frame.children;
    const items: SnapshotNode[] = await Promise.all(
      page.map(async ({ node, depth, syntheticName, clickable, selected, noRef: foldedNoRef }) => {
        const role = String(node.role?.value ?? '').slice(0, 100);
        const name = (syntheticName ?? String(node.name?.value ?? '')).slice(0, 300);
        const rawBox = box(node);
        const backendId = node.backendDOMNodeId;
        const noRef =
          Boolean(foldedNoRef) ||
          role === 'StaticText' ||
          role === 'InlineTextBox' ||
          role === 'LineBreak' ||
          (backendId !== undefined && geometry.nonElementNodes?.has(backendId) === true);
        const states: Record<string, unknown> = Object.fromEntries(
          (node.properties ?? [])
            .filter((p) => STATES.includes(p.name))
            .map((p) => [p.name, p.value.value]),
        );
        if (clickable) states.clickable = true;
        if (
          selected &&
          !('selected' in states) &&
          !('checked' in states) &&
          !('pressed' in states) &&
          axProperty(node, 'current') === undefined
        ) {
          states.selected = true;
        }
        const tag = backendId !== undefined ? geometry.snapshotTags?.get(backendId) : undefined;
        const isOffscreen = Boolean(
          rawBox && geometry.viewport && !isBoxInViewport(rawBox, geometry.viewport),
        );
        let childFrameAlias: string | undefined;
        if ((role === 'Iframe' || tag === 'iframe') && backendId !== undefined) {
          const directId = geometry.snapshotFrameIds?.get(backendId);
          if (directId && frame.tab.frames.some((f) => f.id === directId)) {
            childFrameAlias = this.frameAlias(directId);
          } else if (childFrames.length === 1) {
            childFrameAlias = this.frameAlias(childFrames[0]!.id);
          } else if (childFrames.length > 1) {
            const desc = await session
              .sendWith('DOM.describeNode', wait, { backendNodeId: backendId })
              .catch(() => undefined);
            if (desc?.node.frameId && frame.tab.frames.some((f) => f.id === desc.node.frameId)) {
              childFrameAlias = this.frameAlias(desc.node.frameId);
            }
          }
        }
        const item: SnapshotNode = {
          ref:
            backendId && !noRef
              ? this.addRef(new Element(frame, backendId, generation, session), {
                  role,
                  name,
                  ...(tag ? { tag } : {}),
                })
              : null,
          role,
          name,
          depth,
          states,
          ...(childFrameAlias ? { childFrameId: childFrameAlias } : {}),
          box: includeBoxes ? rawBox : null,
          ...(isOffscreen ? { offscreen: true } : {}),
        };
        const url = axProperty(node, 'url');
        if (typeof url === 'string' && url) item.url = url.slice(0, 2000);
        const description = normalizeText(String(node.description?.value ?? ''));
        if (description && description !== name) item.description = description.slice(0, 200);
        const value = node.value?.value;
        if (VALUED.has(role) && backendId) {
          if (value !== undefined && value !== '') {
            let secret: boolean;
            if (geometry.snapshotInputTypes?.has(backendId)) {
              secret = geometry.snapshotInputTypes.get(backendId) === 'password';
            } else {
              const { node: dom } = await session
                .send('DOM.describeNode', { backendNodeId: backendId })
                .catch(() => ({ node: undefined }));
              const attributes = dom?.attributes ?? [];
              let type: string | undefined;
              for (let i = 0; i < attributes.length && type === undefined; i += 2)
                if (attributes[i] === 'type') type = attributes[i + 1]?.toLowerCase();
              secret = !dom || type === 'password';
            }
            item.value = secret ? '••••' : String(value).slice(0, 500);
          } else {
            const placeholder =
              geometry.snapshotPlaceholders?.get(backendId) ??
              (typeof axProperty(node, 'placeholder') === 'string'
                ? String(axProperty(node, 'placeholder')).trim()
                : '');
            if (placeholder && placeholder !== name) {
              item.placeholder = placeholder.slice(0, 200);
            }
          }
        }
        return item;
      }),
    );
    if (frame.detached || frame.session !== session || frame.generation !== generation)
      throw new StaleElementError('Frame changed while taking snapshot', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    const next = offset + page.length;
    const truncated = next < out.length || capped;
    let landmarks: SnapshotLandmark[] | undefined;
    if (truncated && !options.root) {
      const foundLandmarks: SnapshotLandmark[] = [];
      for (const { node } of selected) {
        if (foundLandmarks.length >= 16) break;
        const role = String(node.role?.value ?? '');
        if (!LANDMARK_ROLES.has(role)) continue;
        const rawBox = box(node);
        const lmName = String(node.name?.value ?? '').slice(0, 200);
        foundLandmarks.push({
          ref: node.backendDOMNodeId
            ? this.addRef(new Element(frame, node.backendDOMNodeId, generation, session), {
                role,
                name: lmName,
              })
            : null,
          role,
          name: lmName,
          ...(rawBox && geometry.viewport && !isBoxInViewport(rawBox, geometry.viewport)
            ? { offscreen: true }
            : {}),
        });
      }
      if (foundLandmarks.length) landmarks = foundLandmarks;
    }
    const info = this.tabInfo(frame.tab, 'compact');
    const title = geometry.title ?? info.title;
    const built: Snapshot = {
      ...info,
      ...(title ? { title } : {}),
      frameId: this.frameAlias(frame.id),
      generation,
      viewport: geometry.viewport,
      ...(geometry.deviceScaleFactor !== undefined
        ? { deviceScaleFactor: geometry.deviceScaleFactor }
        : {}),
      ...(geometry.scroll ? { scroll: geometry.scroll } : {}),
      ...(includeBoxes ? {} : { includeBoxes: false }),
      ...(landmarks ? { landmarks } : {}),
      nodes: items,
      offset,
      truncated,
      nextOffset: next < out.length ? next : null,
      totalNodes: out.length,
      capped,
    };
    if (offset === 0 && !options.root) {
      this.registry.lastSnapshots.set(
        this.registry.snapshotCacheKey(frame.tab.id, frame.id, options),
        built,
      );
    }
    return built;
  }

  async snapshotDiff(
    tabId: string,
    options: SnapshotOptions,
    wait: WaitOptions,
  ): Promise<
    { isDiff: true; diff: SnapshotDiff; snapshot: Snapshot } | { isDiff: false; snapshot: Snapshot }
  > {
    const resolvedFrame = options.root
      ? this.element(tabId, options.root).frame
      : this.frame(tabId, options.frameId);
    const cacheKey = this.registry.snapshotCacheKey(
      resolvedFrame.tab.id,
      resolvedFrame.id,
      options,
    );
    const prev =
      !options.root && (options.offset ?? 0) === 0
        ? this.registry.lastSnapshots.get(cacheKey)
        : undefined;
    const current = await this.snapshot(tabId, options, wait);
    if (prev && prev.generation === current.generation) {
      return { isDiff: true, diff: diffSnapshots(prev, current), snapshot: current };
    }
    return { isDiff: false, snapshot: current };
  }

  static snapshotText(snapshot: Snapshot): string {
    return renderSnapshot(snapshot);
  }

  static snapshotDiffText(diff: SnapshotDiff): string {
    return renderSnapshotDiff(diff);
  }

  async act<T>(
    tab: Tab,
    options: { waitFor: WaitFor; timeout: number; signal: AbortSignal },
    action: () => Promise<T>,
  ): Promise<{
    result?: T;
    summary: ReturnType<BrowserMcpSession['summary']> & { pending?: boolean };
  }> {
    const openerBeforeRaw =
      this.registry.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    const before = {
      tabAlias: this.tabAlias(tab.id),
      openerTabId:
        openerBeforeRaw && this.registry.hasTabAlias(openerBeforeRaw)
          ? this.tabAlias(openerBeforeRaw)
          : undefined,
      url: tab.url,
      generation: tab.mainFrame.generation,
      frame: tab.mainFrame,
      tabs: new Set(this.tabs().map((t) => t.id)),
      downloadSeq: this.downloadSequence,
    };
    let started = false,
      stopped = false,
      crashed = tab.crashed === true,
      dialogOpened!: () => void;
    const dialog = new Promise<undefined>((resolve) => {
      dialogOpened = () => resolve(undefined);
    });
    if (this.dialogs.has(tab.id)) dialogOpened();
    const end = performance.now() + options.timeout;
    const offs = [
      tab.session.on('Page.javascriptDialogOpening', () => dialogOpened()),
      tab.session.crashed
        ? tab.session.crashed.on(() => {
            crashed = true;
          })
        : tab.session.on('Inspector.targetCrashed', () => {
            crashed = true;
          }),
      tab.session.on('Page.frameStartedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) {
          started = true;
          stopped = false;
        }
      }),
      tab.session.on('Page.frameStoppedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) stopped = true;
      }),
      tab.framesManager.changes.on(({ frame, sameDocument, restored }) => {
        if (frame === tab.mainFrame && (sameDocument || restored)) {
          started = true;
          stopped = true;
        }
      }),
    ];
    try {
      const running = action();
      const finished = await Promise.race([running.then((result) => ({ result })), dialog]);
      if (!finished) {
        this.settleInBackground(tab.id, running);
        return { summary: { ...this.summary(tab, before, started && !stopped), pending: true } };
      }
      if (options.waitFor !== 'none') {
        const begin = performance.now();
        const grace =
          options.waitFor === 'auto' || options.waitFor === 'settle'
            ? Math.min(begin + 250, end)
            : end;
        const waitNav = async () => {
          while (!tab.closed && !crashed && !tab.crashed && !this.dialogs.has(tab.id)) {
            if (options.signal.aborted) {
              const cause = abortReason(options.signal);
              throw new TimeoutError(
                `Action completed, but the wait for its navigation stopped: ${String(cause)}; the action was not replayed`,
                { cause },
              );
            }
            const now = performance.now();
            if (started && stopped) break;
            if (now >= end && (started || options.waitFor === 'load'))
              throw new TimeoutError(
                `Action completed, but navigation ${started ? 'did not finish' : 'did not start'} within ${options.timeout}ms; the action was not replayed`,
              );
            if (!started && now >= grace) break;
            await delay(
              Math.max(0, Math.min(25, (started ? end : grace) - now)),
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
          !this.dialogs.has(tab.id) &&
          !options.signal.aborted
        ) {
          const remaining = Math.max(0, Math.floor(end - performance.now()));
          if (remaining >= 40) {
            await this.settleSpaQuietWindow(tab, Math.min(remaining, 1500), options.signal);
            if (started && !stopped) await waitNav();
          }
        }
      }
      return { ...finished, summary: this.summary(tab, before, started && !stopped) };
    } finally {
      for (const off of offs) off();
    }
  }

  private async settleSpaQuietWindow(tab: Tab, maxMs: number, signal: AbortSignal): Promise<void> {
    const interrupt = new AbortController();
    const offs = [
      tab.session.on('Page.javascriptDialogOpening', () => interrupt.abort()),
      tab.session.on('Page.frameStartedLoading', (e) => {
        if (e.frameId === tab.mainFrame.id) interrupt.abort();
      }),
    ];
    try {
      const combined = AbortSignal.any([signal, interrupt.signal]);
      await tab.mainFrame
        .evaluate(
          `((capMs) => new Promise((resolve) => {
            const quietMs = Math.min(120, Math.max(20, Math.floor(capMs / 2)));
            let quietTimer = 0;
            let hardTimer = 0;
            let done = false;
            let mo = null;
            let po = null;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(quietTimer);
              clearTimeout(hardTimer);
              try { mo?.disconnect(); } catch {}
              try { po?.disconnect(); } catch {}
              if (typeof requestAnimationFrame === 'function' && document.visibilityState === 'visible') {
                const t = setTimeout(resolve, 16);
                requestAnimationFrame(() => { clearTimeout(t); resolve(true); });
              } else {
                resolve(true);
              }
            };
            const bump = () => {
              if (done) return;
              clearTimeout(quietTimer);
              quietTimer = setTimeout(finish, quietMs);
            };
            try {
              if (typeof MutationObserver === 'function' && (document.documentElement || document.body)) {
                mo = new MutationObserver(bump);
                mo.observe(document.documentElement || document.body, {
                  childList: true,
                  subtree: true,
                  attributes: true,
                  characterData: true,
                });
              }
            } catch {}
            try {
              if (typeof PerformanceObserver === 'function') {
                po = new PerformanceObserver(bump);
                po.observe({ type: 'resource', buffered: false });
              }
            } catch {}
            bump();
            hardTimer = setTimeout(finish, capMs);
          }))(${Math.max(40, Math.floor(maxMs))})`,
          undefined,
          { world: 'isolated', timeout: maxMs + 250, signal: combined },
        )
        .catch(() => {});
    } finally {
      interrupt.abort();
      for (const off of offs) off();
    }
  }

  private settleInBackground(tabId: string, running: Promise<unknown>): void {
    const displayTabId = this.registry.peekTabAlias(tabId) ?? this.tabAlias(tabId);
    const settled = this.track(
      running.then(
        () => {
          if (!this.closing) this.recordEvent('action-completed', displayTabId);
        },
        (error: unknown) => {
          if (!this.closing)
            this.recordEvent(
              'action-failed',
              displayTabId,
              (error instanceof Error ? error.message : String(error)).slice(0, 2000),
            );
        },
      ),
    );
    this.queue.hold(settled);
    this.allocation?.queue.hold(settled);
  }

  private summary(
    tab: Tab,
    before: {
      tabAlias: string;
      openerTabId?: string;
      url: string;
      generation: number;
      frame: Frame;
      tabs: Set<string>;
      downloadSeq: number;
    },
    loading: boolean,
  ) {
    const closed = tab.closed;
    const openerRaw =
      this.registry.openers.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.openerId;
    const openerTabId =
      (openerRaw && this.registry.hasTabAlias(openerRaw) ? this.tabAlias(openerRaw) : undefined) ??
      before.openerTabId;
    const displayTabId = closed ? before.tabAlias : this.tabAlias(tab.id);
    const newDownloads = this.downloads
      .filter((d) => d.sequence > before.downloadSeq && d.tabId === tab.id)
      .map((d) => ({ ...d, tabId: d.tabId === tab.id ? displayTabId : this.tabAlias(d.tabId) }));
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
      newTabs: this.tabs()
        .filter((t) => !before.tabs.has(t.id))
        .map((t) => ({ tabId: this.tabAlias(t.id), url: t.url })),
      ...(newDownloads.length ? { downloads: newDownloads } : {}),
      dialog: this.dialogs.get(tab.id) ?? null,
    };
  }

  async uploadPaths(files: string[]): Promise<string[]> {
    const base = this.options.uploadDir;
    if (!base) throw new Error('Uploads are disabled; the host must configure an upload directory');
    const root = await realpath(resolve(base)).catch((cause: unknown) => {
      throw new Error('The upload directory is not available', { cause });
    });
    const outside = (path: string) => {
      const inside = relative(root, path);
      return !inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
    };
    return Promise.all(
      files.map(async (file) => {
        if (isAbsolute(file))
          throw new TypeError('Use a file name relative to the upload directory');
        const path = join(root, file);
        if (outside(path)) throw new TypeError(`File is outside the upload directory: ${file}`);
        const real = await realpath(path).catch((cause: unknown) => {
          throw new Error(`Cannot read upload file: ${file}`, { cause });
        });
        if (outside(real)) throw new TypeError(`File is outside the upload directory: ${file}`);
        const info = await lstat(real).catch((cause: unknown) => {
          throw new Error(`Cannot read upload file: ${file}`, { cause });
        });
        if (!info.isFile() || info.nlink !== 1)
          throw new TypeError(`Upload file must be a regular file without hard links: ${file}`);
        return real;
      }),
    );
  }

  context(tab?: Tab): BrowserContext {
    if (tab) return tab.context;
    if (this.allocation?.context) return this.allocation.context;
    if (!this.browser || this.browser.closed)
      throw new DisconnectedError(
        'No browser yet; call browser_navigate({ action: "open" }) first',
      );
    return this.browser.defaultContext;
  }

  downloadList(): DownloadEntry[] {
    if (!this.options.downloadDir)
      throw new Error('Downloads are disabled; the host must configure a download directory');
    const tabs = new Set(this.tabs().map((t) => t.id));
    return this.downloads
      .filter((d) => tabs.has(d.tabId) || d.state !== 'inProgress')
      .map((d) => ({ ...d, tabId: this.tabAlias(d.tabId) }));
  }

  get latestDownload(): number {
    return this.downloadSequence;
  }

  async waitForDownload(
    tabId: string,
    after: number | undefined,
    wait: WaitOptions,
  ): Promise<DownloadEntry> {
    const tab = this.tab(tabId);
    const { browser, id: rawTabId } = tab;
    this.downloadList();
    const cursor = after ?? this.downloadCursors.get(rawTabId) ?? 0;
    const next = () => this.downloads.find((d) => d.tabId === rawTabId && d.sequence > cursor);
    const settled = () => {
      const entry = next();
      return entry && entry.state !== 'inProgress' ? entry : undefined;
    };
    let entry = settled();
    if (!entry)
      try {
        await browser.waitEvent(this.changes, () => !!(entry = settled()), wait, 'download');
      } catch (error) {
        const pending = next();
        if (error instanceof TimeoutError && pending)
          throw new TimeoutError(
            `Download ${pending.sequence} (${pending.guid}) is still in progress; call browser_devtools({ tabId: "${this.tabAlias(rawTabId)}", action: "downloads", subAction: "wait" }) again to continue`,
          );
        throw error;
      }
    this.downloadCursors.set(
      rawTabId,
      Math.max(entry!.sequence, this.downloadCursors.get(rawTabId) ?? 0),
    );
    return { ...entry!, tabId: this.tabAlias(entry!.tabId) };
  }

  capture(tabId: string, action: 'start' | 'stop' | 'clear'): Promise<boolean> {
    return this.devtools.captureNetwork(this.tab(tabId), action);
  }

  captured(tabId: string, filterOrOptions: string | NetworkReadOptions | undefined, limit = 50) {
    return this.devtools.readNetwork(this.tab(tabId), filterOrOptions, limit);
  }

  networkBody(
    tabId: string,
    requestId: string,
    maxBytes?: number,
    wait: WaitOptions = {},
  ): Promise<NetworkBodyResult> {
    return this.devtools.networkBody(this.tab(tabId), requestId, maxBytes, wait);
  }

  consoleCapture(
    tabId: string,
    action: 'start' | 'stop' | 'clear',
    options: { includeRuntime?: boolean } = {},
    wait: WaitOptions = {},
  ): Promise<{ capturing: boolean; runtimeEnabled: boolean }> {
    return this.devtools.consoleCapture(this.tab(tabId), action, options, wait);
  }

  consoleRead(tabId: string, options: ConsoleReadOptions) {
    return this.devtools.consoleRead(this.tab(tabId), options);
  }

  /** @internal Returns a reusable `IsolatedWorldPool` for `cdpSession`. */
  worldPoolFor(cdpSession: Session): IsolatedWorldPool {
    let pool = this.worldPools.get(cdpSession);
    if (!pool) {
      pool = createIsolatedWorldPool(cdpSession);
      this.worldPools.set(cdpSession, pool);
      cdpSession.disconnected.on(() => {
        pool?.dispose();
        this.worldPools.delete(cdpSession);
      });
    }
    return pool;
  }

  async release(): Promise<void> {
    await this.remote?.end('released');
    this.registry.clear();
    for (const pool of this.worldPools.values()) pool.dispose();
    this.worldPools.clear();
    this.lastActiveTabId = undefined;
    this.dialogs.clear();
    this.unwatch?.();
    this.unwatch = undefined;
    this.handoffs.clear();
    await this.devtools.clear();
    const browser = this.browser;
    this.browser = undefined;
    const allocation = this.allocation;
    this.allocation = undefined;
    if (allocation) await allocation.release();
    else await browser?.close();
    this.changed('released');
  }

  dispose(): Promise<void> {
    return (this.closing ??= (async () => {
      this.lifetime.abort(new DisconnectedError('MCP session closed'));
      await this.opening?.catch(() => {});
      await Promise.all([...this.tasks].map((t) => t.catch(() => {})));
      await this.release();
      this.changes.clear();
    })());
  }
}
