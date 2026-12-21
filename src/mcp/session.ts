import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Protocol } from 'devtools-protocol';
import { readBoundedRegularFile } from '../fs-utils.ts';
import { Browser, type ConnectOptions, type NewTabOptions } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import type { Tab } from '../page/tab.ts';
import type { Frame } from '../page/frames.ts';
import { batchEvaluateIsolated, Element } from '../dom/element.ts';
import { query, queryByRole } from '../dom/query.ts';
import {
  describeElement,
  diagnoseObstructionInFrame,
  observeSpaQuietWindow,
  readElementStateInPage,
  type SpaQuietOutcome,
} from '../dom/browser-runtime.ts';
import { decodeAttributes, hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { createProbeWorld, IsolatedWorldPool } from '../page/isolated-world.ts';
import {
  ActionabilityError,
  DisconnectedError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import {
  abortReason,
  bounded,
  boundedSignal,
  budget,
  delay,
  EventHub,
  matchGlob,
  normalizeText,
  type WaitOptions,
} from '../utils.ts';
import { defaultMcpLaunchOptions } from './auth.ts';
import { validateScriptDirIsolation } from './scripts.ts';
import type { BrowserAllocation } from './pool.ts';
import {
  BrowserScheduler,
  DEFAULT_MAX_CONCURRENT_TABS,
  LifecycleBarrier,
  runWithOperationHold,
  WaitBudget,
  type OpenOperationHandle,
} from './scheduler.ts';
import { TabLifecycleTracker, type NewTabAttributionScope } from './tab-lifecycle.ts';
import {
  cloneInputPolicy,
  InputActionError,
  InputBlockedError,
  type InputPolicy,
} from '../input/behavior.ts';
import type { DiagnoseEnvironmentOptions, GeoIPResolver } from '../page/diagnostics.ts';
import {
  axProperty,
  axSubtreeContainsText,
  diffSnapshots,
  frameGeometry,
  frameViewportClip,
  intersectBox,
  LANDMARK_ROLES,
  scrollClipOrigins,
  selectActiveDialogNode,
  sliceWithFocus,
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
import {
  type InteractiveDiffScope,
  McpRegistry,
  type RefMeta,
  type SnapshotHistoryScope,
} from './registry.ts';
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

/** @internal Extracts and truncates the root cause carried by a bare or wrapped `InputBlockedError`. */
export function inputBlockedCause(
  error: unknown,
  maxLength = 1000,
): { name?: string; message: string } | undefined {
  const blocked =
    error instanceof InputBlockedError
      ? error
      : error instanceof InputActionError && error.cause instanceof InputBlockedError
        ? error.cause
        : undefined;
  if (!blocked || blocked.cause === undefined) return undefined;
  const { cause } = blocked;
  const raw =
    cause instanceof Error
      ? cause.message
        ? `${cause.name}: ${cause.message}`
        : cause.name
      : String(cause);
  return {
    ...(cause instanceof Error ? { name: cause.name } : {}),
    message: raw.slice(0, maxLength),
  };
}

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

export type BrowserMcpToolset = 'agent' | 'inspect';
export type BrowserMcpExtension =
  'downloads' | 'evaluate' | 'run_script' | 'network' | 'console' | 'handoff' | 'admin';

/** Case-insensitive substring match, or anchored `*` glob when `pattern` contains `*`. */
export function matchesPattern(value: string, pattern: string): boolean {
  if (!pattern) return true;
  if (!pattern.includes('*')) return value.toLowerCase().includes(pattern.toLowerCase());
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

async function measureDownloadFile(
  filePath: string,
): Promise<{ sizeBytes: number; sha256: string } | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return undefined;
    const hash = createHash('sha256');
    await new Promise<void>((done, fail) => {
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.once('end', () => done());
      stream.once('error', fail);
    });
    return { sizeBytes: info.size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  }
}

export const INSPECT_MCP_TOOLS = [
  'browser_tabs',
  'browser_snapshot',
  'browser_find',
  'browser_read',
  'browser_wait',
  'browser_screenshot',
] as const;

export const AGENT_MCP_TOOLS = [
  ...INSPECT_MCP_TOOLS,
  'browser_navigate',
  'browser_act',
  'browser_dialog',
  'browser_close_tab',
] as const;

export const AGENT_EXTENSION_TOOLS = [
  'browser_downloads',
  'browser_evaluate',
  'browser_run_script',
  'browser_network',
  'browser_console',
  'browser_capture',
  'browser_response_body',
  'browser_handoff',
  'browser_admin',
] as const;

export const BROWSER_MCP_TOOLS = [...AGENT_MCP_TOOLS, ...AGENT_EXTENSION_TOOLS] as const;

export const BROWSER_MCP_TOOLSETS = ['agent', 'inspect'] as const;

export type InspectMcpToolName = (typeof INSPECT_MCP_TOOLS)[number];
export type AgentMcpToolName = (typeof AGENT_MCP_TOOLS)[number];
export type AgentExtensionToolName = (typeof AGENT_EXTENSION_TOOLS)[number];
export type BrowserMcpToolName = (typeof BROWSER_MCP_TOOLS)[number];

const KNOWN_MCP_TOOLS = new Set<string>(BROWSER_MCP_TOOLS);
const LEGACY_CLASSIC_ONLY_TOOLS = new Set(['browser_observe', 'browser_devtools']);

/**
 * Single source of truth for effective toolset, read-only enforcement, `disabledTools`
 * validation, and `scriptDir` isolation against agent-writable directories.
 */
export function resolveToolsetPolicy(
  options: Pick<
    BrowserMcpOptions,
    'toolset' | 'readOnly' | 'disabledTools' | 'scriptDir' | 'downloadDir' | 'stateDir'
  >,
): { toolset: BrowserMcpToolset; effectiveReadOnly: boolean } {
  if (
    options.toolset !== undefined &&
    options.toolset !== 'agent' &&
    options.toolset !== 'inspect'
  ) {
    const raw = String(options.toolset);
    if (raw === 'classic') {
      throw new TypeError(
        'toolset: "classic" was removed in v0.3.1; migrate to toolset: "agent" (default) or "inspect" (read-only), or pin stealthcdp@0.2.5',
      );
    }
    throw new TypeError(`Invalid toolset: ${JSON.stringify(raw)}; expected "agent" or "inspect"`);
  }
  if (options.readOnly && options.toolset === 'agent') {
    throw new TypeError(
      'readOnly: true cannot be combined with toolset: "agent"; omit toolset (defaults to "inspect") or use toolset: "inspect"',
    );
  }
  const toolset: BrowserMcpToolset = options.toolset ?? (options.readOnly ? 'inspect' : 'agent');
  const effectiveReadOnly = options.readOnly === true || toolset === 'inspect';
  if (options.disabledTools?.length) {
    const legacy = options.disabledTools.filter((name) => LEGACY_CLASSIC_ONLY_TOOLS.has(name));
    if (legacy.length) {
      throw new TypeError(
        `disabledTools contains removed legacy tool name(s) (${legacy.join(', ')}); disable the corresponding agent tool names or configure extensions`,
      );
    }
    const unknown = options.disabledTools.filter((name) => !KNOWN_MCP_TOOLS.has(name));
    if (unknown.length) {
      throw new TypeError(
        `disabledTools contains unknown tool name(s) (${unknown.join(', ')}); valid tools: ${BROWSER_MCP_TOOLS.join(', ')}`,
      );
    }
  }
  validateScriptDirIsolation(options);
  return { toolset, effectiveReadOnly };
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
  /** Enables downloads; completed files are saved under sanitized original filenames. */
  downloadDir?: string;
  /** Read-only allowlisted directory for `browser_evaluate({ scriptFile })` / `browser_run_script`. */
  scriptDir?: string;
  /** MCP toolset preset: `'agent'` (default 10 core tools + extensions) or `'inspect'` (6 core read-only observation tools plus optional read-only `network`/`console` readers when enabled in `extensions`). */
  toolset?: BrowserMcpToolset;
  /** Explicit extension list for `'agent'`/`'inspect'` toolsets (intersected with host permissions). */
  extensions?: readonly BrowserMcpExtension[];
  /** Enables storage_state. Named JSON files live in a subdirectory per principal. */
  stateDir?: string;
  /** Encrypts the files of stateDir with this 32-byte key or passphrase. */
  stateKey?: Uint8Array | string;
  /** Tool names that are not registered. */
  disabledTools?: string[];
  /** Shortcut for strictly read-only mode (defaults to `toolset: 'inspect'`). */
  readOnly?: boolean;
  /** Host opt-in allowing `browser_response_body`. */
  allowNetworkBody?: boolean | { maxBytes?: number };
  /** Host opt-in allowing `browser_capture({ channel: 'console', action: 'start', includeRuntime: true })`. */
  allowConsoleRuntime?: boolean;
  /** Optional host policy hook invoked before state-mutating or navigation actions. */
  beforeAction?: (ctx: BrowserActionContext) => void | Promise<void>;
  /** Default value of `includeBoxes` for `full`/`viewport` snapshots (defaults to `true`; `interactive` and `diff` default to `false`, and `diff`/`since` inherit from their baseline unless overridden). */
  defaultIncludeBoxes?: boolean;
  /** Custom class-name matcher for non-ARIA selected/active/checked state extraction in snapshots. */
  selectedClassPattern?: RegExp | false;
  /** Omit MCP 2026-07-28 HTTP-only schema extensions such as `x-mcp-header`. */
  compatibleSchemas?: boolean;
  /** Default per-tool timeout in milliseconds when omitted. */
  defaultTimeout?: number;
  /** Max tabs executing concurrently per browser in MCP/CLI mode (defaults to `4`; set `1` for single-tab serial page execution). */
  maxConcurrentTabs?: number;
}

interface SessionOptions extends BrowserMcpOptions {
  acquire?: (signal: AbortSignal) => Promise<BrowserAllocation>;
  queueLimit?: number;
  operationTimeout?: number;
}

export type { NewTabAttributionScope } from './tab-lifecycle.ts';

export type WaitFor = 'none' | 'auto' | 'settle' | 'load';
export type TabFrameInfo = {
  frameId: string;
  parentId: string | null;
  name?: string;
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
export interface FrameLocator {
  name?: string;
  url?: string;
}
export interface FrameTarget {
  frameId?: string;
  frame?: FrameLocator;
}
export interface WindowOpenEntry {
  url: string;
  windowName?: string;
  userGesture: boolean;
}
export type TabActivityInfo = TabInfo & {
  active: boolean;
  visible?: boolean;
  focused?: boolean;
  readyState?: 'loading' | 'interactive' | 'complete';
};
export type SessionStatus = {
  connected: boolean;
  owned: boolean;
  inputBlocked: boolean;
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
  /** Full resolved path inside `downloadDir` when finalized. */
  path?: string;
  sizeBytes?: number;
  sha256?: string;
}
export type ReadRefItem =
  | {
      ref: string;
      found: true;
      frameId: string;
      role?: string;
      name?: string;
      tag: string;
      visible: boolean;
      enabled: boolean;
      disabled: boolean;
      readonly: boolean;
      value?: string;
      checked?: boolean;
      selected?: boolean;
      selectedIndex?: number;
      selectedText?: string;
      href?: string;
      text: string;
    }
  | {
      ref: string;
      found: false;
      reason: 'stale';
    };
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
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

function compactFrameUrl(parentUrl: string, childUrl: string): string {
  if (!childUrl || childUrl === 'about:blank') return 'about:blank';
  try {
    const child = new URL(childUrl);
    if (child.protocol === 'http:' || child.protocol === 'https:') {
      let sameOrigin = false;
      try {
        sameOrigin = Boolean(parentUrl) && new URL(parentUrl).origin === child.origin;
      } catch {}
      const raw = sameOrigin ? child.pathname : `${child.origin}${child.pathname}`;
      return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
    }
    const stripped = `${child.protocol}${child.pathname}`.split('?')[0] ?? child.protocol;
    return stripped.length > 60 ? `${stripped.slice(0, 59)}…` : stripped;
  } catch {
    const stripped = childUrl.split(/[?#]/)[0] ?? childUrl;
    return stripped.length > 120 ? `${stripped.slice(0, 119)}…` : stripped;
  }
}

const MAX_TEXT_FILE_CHARS = 100_000;
const MAX_TEXT_FILE_BYTES = 400_000;

/** Context delivered to an `act()` finalize callback after post-action waits complete. */
export interface ActFinalizeContext {
  quiet?: SpaQuietOutcome;
  summary: ReturnType<BrowserMcpSession['summary']> & { pending?: boolean };
  pending: boolean;
}

/** @internal Completed step outcome attached to errors thrown during post-action waits in `act()`. */
export const actWaitOutcomes = new WeakMap<
  object,
  { result?: unknown; summary: ReturnType<BrowserMcpSession['summary']> }
>();

/** Timeout thrown by `waitForDownload()` carrying whether a matching download already started. */
export class DownloadWaitTimeoutError extends TimeoutError {
  readonly phase: 'wait_start' | 'in_progress';
  readonly download?: DownloadEntry;
  constructor(
    message: string,
    phase: 'wait_start' | 'in_progress',
    download?: DownloadEntry,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.phase = phase;
    this.download = download;
  }
}

/** Controls browser acquisition and controlled recovery for scheduled session tasks. */
export interface RunBrowserOptions {
  /** Ensure a browser exists before running the task. */
  open?: boolean;
  /**
   * When true, allow controlled auto-recovery if the current owned browser's CDP connection closed
   * and its Chrome process has exited (or exits within a brief bounded wait).
   */
  recoverExitedBrowser?: boolean;
  /** Optional approval hook executed before any recovery cleanup/relaunch or browser launch. */
  beforeOpen?: (signal: AbortSignal) => Promise<void>;
  /** Invoked once `beforeOpen` succeeded so the caller can avoid running `beforeAction` twice. */
  onOpenGuarded?: () => void;
  /** Invoked only after an exited owned browser was released and a replacement browser was acquired. */
  onRecovered?: () => void;
}

/** Scheduling options for `BrowserMcpSession.run` / `runWithDeadline`. */
export interface RunScheduleOptions extends RunBrowserOptions {
  /**
   * Execution lane:
   * - `'tab'`: Level 1 read -> bind `tabId`/`active` -> Level 2 read -> Level 3 Tab FIFO -> Level 4 permit
   * - `'open'`: approval -> recovery (Level 1 write if needed) -> Level 1 read -> Level 2 read -> Level 4 permit -> claimNewTab
   * - `'read'`: Level 1 read -> Level 2 read (metadata queries such as `browser_tabs`)
   * - `'interrupt'`: Level 1 interrupt -> Level 2 interrupt (bypasses Levels 3/4, and bypasses waiting destructive writers while active readers exist)
   * - `'exclusive'`: Level 1 write (session lifecycle: `close_browser`, `handoff request`, `storage_*`, `release`)
   */
  mode?: 'tab' | 'open' | 'read' | 'interrupt' | 'exclusive';
  /** Target tab alias, CDP targetId, or `'active'` for `mode: 'tab'`. */
  tabId?: string;
  /** Skip queue-limit checks (reserved for teardown/close). */
  bypassLimit?: boolean;
  /** For `mode: 'exclusive'`, also wait for and block interrupt-lane operations during destructive teardown. */
  blockInterrupts?: boolean;
}

interface ScheduledOpContext {
  readonly hold: (work: Promise<unknown>) => void;
  readonly claimNewTab?: (targetId: string) => boolean;
  readonly holdPermit?: (work: Promise<unknown>) => void;
  readonly boundTab?: Tab;
  readonly inSessionWrite?: boolean;
}

interface TrackedDownload {
  readonly generation: number;
  readonly rawTabId: string;
  readonly entry: DownloadEntry;
}

const EXITED_BROWSER_WAIT_MS = 2_000;

/** One browser and short-ref registry per MCP connection or lease. */
export class BrowserMcpSession {
  private browser?: Browser;
  private browserGeneration = 0;
  private opening?: Promise<Browser>;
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
  private tasks = new Set<Promise<unknown>>();
  private allocation?: BrowserAllocation;
  private lifetime = new AbortController();
  private closing?: Promise<void>;
  private readonly registry = new McpRegistry();
  private readonly devtools: DevtoolsCaptureManager;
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
  private downloads: TrackedDownload[] = [];
  private downloadSequence = 0;
  private downloadCursors = new Map<string, number>();
  private downloadContexts = new WeakMap<BrowserContext, Promise<void>>();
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
  }

  private browserScheduler(): BrowserScheduler {
    return this.allocation?.scheduler ?? this.standaloneScheduler;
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
    ): Promise<T> => {
      let handedOff = false;
      let endActive: (() => void) | undefined;
      try {
        return await invoke({
          onStart: () => {
            handedOff = true;
            timerDelegated = true;
            endActive = markActive();
          },
          onDone: () => {
            endActive?.();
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
          return withSessionHandoff(releaseSession, (hooks) =>
            this.browserScheduler().runInterrupt(
              queueSignal,
              (op) => this.opContext.run({ hold: op.hold }, () => task(cancelSignal)),
              hooks,
            ),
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

        case 'tab': {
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
            return this.browserScheduler().runOnTab(
              targetTab.id,
              queueSignal,
              async (op) => {
                if (targetTab.closed || !this.tabs().includes(targetTab)) {
                  throw new DisconnectedError(
                    `Tab "${this.registry.peekTabAlias(targetTab.id) ?? targetTab.id}" closed before operation started`,
                  );
                }
                if (targetTab.context) {
                  await bounded(
                    this.prepareContext(targetTab.context),
                    { signal: queueSignal },
                    'Preparing download context',
                  );
                }
                return this.opContext.run({ hold: op.hold, boundTab: targetTab }, () =>
                  task(cancelSignal),
                );
              },
              {
                sessionWaitBudget: this.waitBudget,
                bypassLimit: normalized.bypassLimit,
                ...hooks,
              },
            );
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
    // Mark recovery pending before teardown so an interrupted/timed-out release preserves
    // recovery semantics (and browserRecovered: true) for the next open.
    this.pendingRecovery = true;
    // Bound caller wait by `signal` while holding the session write barrier until teardown settles
    // so no subsequent operation can bypass unfinished release cleanup.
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
    const cancelSignal = AbortSignal.any([signal, this.lifetime.signal]);
    const waitSignal =
      setupSignal && setupSignal !== signal
        ? AbortSignal.any([setupSignal, cancelSignal])
        : cancelSignal;
    waitSignal.throwIfAborted();
    return this.track(
      (async () => {
        const releaseSession = await this.lifecycle.acquireInterrupt(waitSignal);
        let handedOff = false;
        try {
          const scheduler = this.browserScheduler();
          return await scheduler.runInterrupt(
            waitSignal,
            (op) => this.opContext.run({ hold: op.hold }, () => task(cancelSignal)),
            {
              onStart: () => {
                handedOff = true;
              },
              onDone: () => {
                releaseSession();
              },
            },
          );
        } finally {
          if (!handedOff) releaseSession();
        }
      })(),
    );
  }

  /** True once a browser launch or external connection has been attached to this session. */
  get started(): boolean {
    return this.browser !== undefined;
  }

  async getBrowser(signal: AbortSignal): Promise<Browser> {
    signal.throwIfAborted();
    if (this.opening) return bounded(this.opening, { signal }, 'Connecting browser');
    if (this.browser) {
      if (this.browser.closed)
        throw new DisconnectedError(
          this.effectiveToolset === 'inspect'
            ? 'Browser disconnected; restart the read-only MCP session to reconnect'
            : 'Browser disconnected; close or reset the browser session before reopening',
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
        if (this.options.downloadDir && !this.effectiveReadOnly) {
          const contexts = new Set<BrowserContext>();
          if (allocation?.context) {
            contexts.add(allocation.context);
          } else {
            for (const tab of browser.tabs) if (tab.context) contexts.add(tab.context);
          }
          for (const context of contexts) {
            await bounded(
              this.prepareContext(context),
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
            this.tabLifecycle.onTabClosed(tab.id);
            this.dialogs.delete(tab.id);
            this.dialogFrames.delete(tab.id);
            if (this.lastActiveTabId === tab.id) this.lastActiveTabId = undefined;
            this.downloadCursors.delete(tab.id);
            this.registry.onTabClosed(
              tab.id,
              this.tabs().filter((t) => t.id !== tab.id),
              this.downloads.filter((d) => d.generation === allocGen).map((d) => d.rawTabId),
            );
            this.devtools.onTabClosed(tab.id);
            this.recordEvent('tab-closed', closedAlias);
          });
          tab.downloads.on((download) => {
            if (this.browserGeneration !== allocGen) return;
            const entry: DownloadEntry = {
              guid: download.guid,
              sequence: ++this.downloadSequence,
              tabId: this.tabAlias(tab.id),
              url: download.url.slice(0, 2000),
              suggestedFilename: download.suggestedFilename.slice(0, 500),
              state: 'inProgress',
              file: download.filename,
            };
            this.downloads.push({ generation: allocGen, rawTabId: tab.id, entry });
            if (this.downloads.length > 100) this.downloads.shift();
            const off = download.updates.on(() => {
              if (download.status === 'inProgress') return;
              off();
              const finalStatus = download.status;
              const finalFile = download.filename;
              const fullPath = join(download.directory, finalFile);
              if (finalStatus === 'completed') {
                if (this.browserGeneration !== allocGen) {
                  entry.file = finalFile;
                  entry.path = fullPath;
                  entry.state = finalStatus;
                  return;
                }
                void this.track(
                  measureDownloadFile(fullPath).then((stats) => {
                    entry.file = finalFile;
                    entry.path = fullPath;
                    if (stats) {
                      entry.sizeBytes = stats.sizeBytes;
                      entry.sha256 = stats.sha256;
                    }
                    entry.state = finalStatus;
                    if (this.browserGeneration === allocGen) this.changed('download', tab.id);
                  }),
                );
                return;
              }
              entry.state = finalStatus;
              entry.file = finalFile;
              if (this.browserGeneration === allocGen) this.changed('download', tab.id);
            });
            this.changed('download', tab.id);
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
          // Strict ownership check: never track unowned tabs on a connected shared browser.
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

  status(detail: TabInfoDetail = 'full'): SessionStatus {
    const connected = !!this.browser && !this.browser.closed;
    return {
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
    const bound = this.opContext.getStore()?.boundTab;
    if (bound) {
      if (tabId === undefined || tabId === '' || tabId === 'active') {
        if (bound.closed) throw new DisconnectedError('Tab is closed');
        if (bound.context) await this.prepareContext(bound.context);
        return bound;
      }
      if (this.resolveTabId(tabId) === bound.id) {
        if (bound.closed) throw new DisconnectedError(`Tab "${tabId}" is closed`);
        if (bound.context) await this.prepareContext(bound.context);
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
      true,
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

  private prepareContext(context: BrowserContext): Promise<void> {
    const dir = this.options.downloadDir;
    if (!dir || this.effectiveReadOnly) return Promise.resolve();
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
    options: NewTabOptions = {},
  ): Promise<Tab> {
    const baseSignal =
      options.signal && options.signal !== signal
        ? AbortSignal.any([signal, options.signal])
        : signal;
    const step = budget({ timeout: options.timeout, signal: baseSignal }, 'Opening tab');
    const browserWait = step();
    const browser = await boundedSignal(
      (connectSignal) => this.getBrowser(connectSignal),
      browserWait,
      'Connecting browser',
    );
    const context = this.allocation?.context ?? browser.defaultContext;
    const prepareWait = step();
    await bounded(this.prepareContext(context), prepareWait, 'Preparing download context');
    const openWait = step();
    const scheduler = this.browserScheduler();
    const opStore = this.opContext.getStore();
    const tab = await this.tabLifecycle.createTab(
      context,
      url,
      { ...options, ...openWait },
      {
        browser,
        background: options.background === true,
        claimNewTab: opStore?.claimNewTab,
        holdPermit: opStore?.holdPermit,
        holdTab: (targetId, closing) => scheduler.holdTab(targetId, closing),
      },
    );
    if (this.options.inputPolicy) tab.setInputPolicy(this.options.inputPolicy);
    const hasLiveActive =
      this.lastActiveTabId !== undefined &&
      this.tabs().some((t) => t.id === this.lastActiveTabId && !t.closed);
    if (!options.background || !hasLiveActive) {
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

  tabInfo(tab: Tab, detail: TabInfoDetail = 'full'): TabInfo {
    const input = tab.inputBehavior.lastReport;
    const title = this.registry.tabTitle(tab);
    const openerTabId = this.openerAlias(tab);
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
        ...(f.name ? { name: f.name } : {}),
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
        this.toolDisabled('browser_tabs')
          ? 'Unknown or closed tab'
          : 'Unknown or closed tab; call browser_tabs',
      );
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

  /**
   * Matches live non-detached frames for `target` (`frameId` or logical child `frame: { name?, url? }`).
   * `frameId` strictly matches known frame aliases/IDs (never falling back to iframe `name`).
   * Returns 0, 1, or multiple matches so callers can poll or fail fast on ambiguity.
   */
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

  /** Resolves a unique frame from `target` (`frameId` or logical `frame`), throwing on 0 or >1 matches. */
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

  /** Re-verifies that a logical frame selector still uniquely resolves to `frame` after async I/O. */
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

  hasRef(tab: Tab, ref: string): boolean {
    return this.registry.hasRef(tab, ref);
  }

  /** Marks an element's DOM node identity (and its resolved edited child, if any) as sensitive `textFile` input. */
  markSensitiveElement(element: Element): void {
    this.registry.markSensitiveElement(element);
    if (element.lastEditedElement) {
      this.registry.markSensitiveElement(element.lastEditedElement);
    }
  }

  /** Returns true if `element` (or its resolved edited child) holds sensitive `textFile` input. */
  isSensitiveElement(element: Element): boolean {
    if (this.registry.isSensitiveElement(element)) return true;
    return element.lastEditedElement
      ? this.registry.isSensitiveElement(element.lastEditedElement)
      : false;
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
    const preKnown = preKnownAx ? new Map([[element, preKnownAx]]) : undefined;
    const [described] = await this.describeMany([element], wait, preKnown);
    if (!described) {
      throw new StaleElementError('Element is no longer available', { reason: 'node-detached' });
    }
    return described;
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
          describeElement,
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
    options: { limit?: number; visible?: boolean; enabled?: boolean } = {},
  ): Promise<Array<{ element: Element; role: string; name: string }>> {
    const axOut = new Map<Element, { role: string; name: string }>();
    const step = budget(wait, 'Querying role');
    const elements = await queryByRole(
      frame,
      roleQuery,
      options,
      step,
      undefined,
      undefined,
      axOut,
    );
    return elements.map((element) => {
      const meta = axOut.get(element);
      return {
        element,
        role: (meta?.role ?? '').slice(0, 100),
        name: (meta?.name ?? '').slice(0, 300),
      };
    });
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
          diagnoseObstructionInFrame,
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

  /**
   * Single-capture active modal probe used by `expect.modal`: selects the active dialog and checks
   * any requested text against its un-truncated AX subtree within the same AX tree capture.
   */
  async findActiveModal(
    tabId: string,
    frameTarget: string | FrameTarget | undefined,
    needleLower: string | undefined,
    wait: WaitOptions,
  ): Promise<{ modal: SnapshotLandmark; frameId: string } | undefined> {
    const frame =
      typeof frameTarget === 'string'
        ? this.frame(tabId, frameTarget)
        : frameTarget
          ? this.resolveFrameTarget(tabId, frameTarget)
          : this.frame(tabId, undefined);
    const logicalFrame = typeof frameTarget === 'object' ? frameTarget.frame : undefined;
    const session = frame.session;
    const generation = frame.generation;
    const step = budget(wait, 'Active modal probe');
    const assertCurrent = () => {
      if (frame.detached || frame.session !== session || frame.generation !== generation)
        throw new StaleElementError('Frame changed while checking active modal', {
          reason: frame.detached ? 'frame-detached' : 'context-gone',
        });
      if (logicalFrame) {
        this.assertLogicalFrameMatches(frame, logicalFrame, 'while checking active modal');
      }
    };
    const captureWait = step();
    const [{ nodes }, geometry] = await Promise.all([
      session.sendWith('Accessibility.getFullAXTree', captureWait, { frameId: frame.id }),
      frameGeometry(frame, captureWait, {
        selectedClassPattern: this.options.selectedClassPattern,
      }).catch((error: unknown): FrameGeometry => {
        if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
        return {
          boxes: new Map<number, Box>(),
          viewport: null,
          scroll: null,
          title: null,
          snapshotInputTypes: undefined,
        };
      }),
    ]);
    assertCurrent();
    const box = (node: Protocol.Accessibility.AXNode) =>
      (node.backendDOMNodeId !== undefined && geometry.boxes.get(node.backendDOMNodeId)) || null;
    let subframeClip: Box | null | undefined;
    if (geometry.viewport && frame !== frame.tab.mainFrame) {
      subframeClip = await frameViewportClip(frame, geometry.viewport, step).catch(
        (error: unknown) => {
          if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
          return {
            x: 0,
            y: 0,
            width: geometry.viewport!.width,
            height: geometry.viewport!.height,
          };
        },
      );
      assertCurrent();
    }
    const isBoxInViewport = (b: Box, vp: { width: number; height: number }): boolean =>
      subframeClip !== undefined
        ? subframeClip !== null && intersectBox(b, subframeClip) !== null
        : inViewport(b, vp);
    const picked = selectActiveDialogNode(
      nodes,
      geometry.boxes.size > 0,
      box,
      geometry.viewport,
      isBoxInViewport,
    );
    if (!picked) return undefined;
    if (needleLower && !axSubtreeContainsText(picked.nodesById, picked.node, needleLower)) {
      return undefined;
    }
    step();
    const role = String(picked.node.role?.value ?? '');
    const dlgName = String(picked.node.name?.value ?? '').slice(0, 200);
    const modal: SnapshotLandmark = {
      ref: picked.node.backendDOMNodeId
        ? this.addRef(new Element(frame, picked.node.backendDOMNodeId, generation, session), {
            role,
            name: dlgName,
          })
        : null,
      role,
      name: dlgName,
      ...(picked.offscreen ? { offscreen: true } : {}),
    };
    return { modal, frameId: this.frameAlias(frame.id) };
  }

  async snapshot(
    tabId: string,
    options: SnapshotOptions,
    wait: WaitOptions,
    updateDiffBaseline = true,
  ): Promise<Snapshot> {
    if (options.frameId !== undefined && options.frame !== undefined) {
      throw new TypeError('Give either "frameId" or "frame", not both');
    }
    const rootElement = options.root ? this.element(tabId, options.root) : undefined;
    const explicitFrame =
      options.frameId !== undefined || options.frame !== undefined
        ? this.resolveFrameTarget(tabId, { frameId: options.frameId, frame: options.frame })
        : undefined;
    if (rootElement && explicitFrame && rootElement.frame.id !== explicitFrame.id)
      throw new StaleElementError('root ref belongs to a different frame');
    const frame = rootElement?.frame ?? explicitFrame ?? this.frame(tabId, undefined);
    const session = frame.session,
      generation = frame.generation;
    const assertSnapshotFrameCurrent = () => {
      if (frame.detached || frame.session !== session || frame.generation !== generation)
        throw new StaleElementError('Frame changed while taking snapshot', {
          reason: frame.detached ? 'frame-detached' : 'context-gone',
        });
      if (options.frame) {
        this.assertLogicalFrameMatches(frame, options.frame, 'while taking snapshot');
      }
    };
    const step = budget(wait, 'Snapshot');
    const [{ nodes }, geometry] = await Promise.all([
      session.sendWith('Accessibility.getFullAXTree', step(), { frameId: frame.id }),
      frameGeometry(frame, step(), {
        selectedClassPattern: this.options.selectedClassPattern,
      }).catch((error: unknown): FrameGeometry => {
        if (wait.signal?.aborted || error instanceof TimeoutError || options.viewportOnly)
          throw error;
        return {
          boxes: new Map<number, Box>(),
          viewport: null,
          scroll: null,
          title: null,
          snapshotInputTypes: undefined,
        };
      }),
    ]);
    assertSnapshotFrameCurrent();
    if (geometry.title && frame === frame.tab.mainFrame)
      this.registry.titles.set(frame.tab.id, geometry.title);
    const { selected, capped, rootFound } = selectNodes(nodes, {
      root: rootElement?.backendNodeId,
      interactiveOnly: options.interactiveOnly,
      excludeDisabled: options.excludeDisabled,
      excludeReadonly: options.excludeReadonly,
      domHints: geometry,
    });
    if (rootElement && !rootFound)
      throw new StaleElementError('root ref is not in the accessibility tree');
    const box = (node: Protocol.Accessibility.AXNode) =>
      (node.backendDOMNodeId !== undefined && geometry.boxes.get(node.backendDOMNodeId)) || null;
    let subframeClip: Box | null | undefined;
    if (geometry.viewport && frame !== frame.tab.mainFrame) {
      subframeClip = await frameViewportClip(frame, geometry.viewport, step).catch(
        (error: unknown) => {
          if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
          return {
            x: 0,
            y: 0,
            width: geometry.viewport!.width,
            height: geometry.viewport!.height,
          };
        },
      );
      assertSnapshotFrameCurrent();
    }
    const isBoxInViewport = (b: Box, viewport: { width: number; height: number }): boolean => {
      if (subframeClip !== undefined) {
        return subframeClip !== null && intersectBox(b, subframeClip) !== null;
      }
      return inViewport(b, viewport);
    };
    const hasBoxes = geometry.boxes.size > 0;
    const pickedDialog = selectActiveDialogNode(
      nodes,
      hasBoxes,
      box,
      geometry.viewport,
      isBoxInViewport,
    );
    if (
      options.requireActiveDialogRoot &&
      rootElement &&
      pickedDialog?.node.backendDOMNodeId !== rootElement.backendNodeId
    ) {
      throw new StaleElementError('Active modal dialog changed or closed during snapshot', {
        reason: 'node-detached',
      });
    }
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
    const { page, nextOffset, pinnedTailStart, omittedBeforeTail } = sliceWithFocus(
      out,
      offset,
      options.limit,
      !options.root,
    );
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
        let resolvedChildFrame: Frame | undefined;
        if ((role === 'Iframe' || tag === 'iframe') && backendId !== undefined) {
          const directId = geometry.snapshotFrameIds?.get(backendId);
          if (directId) {
            resolvedChildFrame = frame.tab.frames.find((f) => f.id === directId);
          } else if (childFrames.length === 1) {
            resolvedChildFrame = childFrames[0];
          } else if (childFrames.length > 1) {
            const desc = await session
              .sendWith('DOM.describeNode', step(), { backendNodeId: backendId })
              .catch((error: unknown) => {
                if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
                return undefined;
              });
            if (desc?.node.frameId) {
              resolvedChildFrame = frame.tab.frames.find((f) => f.id === desc.node.frameId);
            }
          }
          if (resolvedChildFrame) {
            childFrameAlias = this.frameAlias(resolvedChildFrame.id);
          }
        }
        const childFrameMeta = resolvedChildFrame
          ? {
              url: compactFrameUrl(frame.url, resolvedChildFrame.url),
              ...(resolvedChildFrame.name ? { name: resolvedChildFrame.name.slice(0, 120) } : {}),
              ...(rawBox !== null ? { width: rawBox.width, height: rawBox.height } : {}),
              ...(resolvedChildFrame.loading ? { loading: true } : {}),
            }
          : undefined;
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
          ...(childFrameMeta ? { childFrame: childFrameMeta } : {}),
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
                .sendWith('DOM.describeNode', step(), { backendNodeId: backendId })
                .catch((error: unknown) => {
                  if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
                  return { node: undefined };
                });
              const type = decodeAttributes(dom?.attributes).type?.toLowerCase();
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
    assertSnapshotFrameCurrent();
    const truncated = nextOffset !== null || capped;
    const activeDialogNode = pickedDialog?.node;
    const activeDialogOffscreen = pickedDialog?.offscreen ?? false;
    let activeDialog: SnapshotLandmark | undefined;
    if (
      activeDialogNode &&
      (!rootElement || activeDialogNode.backendDOMNodeId !== rootElement.backendNodeId)
    ) {
      const role = String(activeDialogNode.role?.value ?? '');
      const dlgName = String(activeDialogNode.name?.value ?? '').slice(0, 200);
      activeDialog = {
        ref: activeDialogNode.backendDOMNodeId
          ? this.addRef(
              new Element(frame, activeDialogNode.backendDOMNodeId, generation, session),
              {
                role,
                name: dlgName,
              },
            )
          : null,
        role,
        name: dlgName,
        ...(activeDialogOffscreen ? { offscreen: true } : {}),
      };
    }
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
    step();
    assertSnapshotFrameCurrent();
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
      ...(activeDialog ? { activeDialog } : {}),
      ...(pinnedTailStart !== undefined ? { pinnedTailStart, omittedBeforeTail } : {}),
      ...(landmarks ? { landmarks } : {}),
      nodes: items,
      offset,
      truncated,
      nextOffset,
      totalNodes: out.length,
      capped,
    };
    if (offset === 0 && !options.root && updateDiffBaseline) {
      this.registry.recordSnapshot(
        this.registry.snapshotCacheKey(frame.tab.id, frame.id, options),
        built,
        {
          tabId: frame.tab.id,
          frameId: frame.id,
          generation,
          interactiveOnly: Boolean(options.interactiveOnly),
          viewportOnly: Boolean(options.viewportOnly),
          excludeDisabled: Boolean(options.excludeDisabled),
          excludeReadonly: Boolean(options.excludeReadonly),
          limit: options.limit,
          includeBoxes: options.includeBoxes !== false,
        },
      );
    }
    return built;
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
    if (options.frameId !== undefined && options.frame !== undefined) {
      throw new TypeError('Give either "frameId" or "frame", not both');
    }
    const resolvedFrame = options.root
      ? this.element(tabId, options.root).frame
      : this.resolveFrameTarget(tabId, { frameId: options.frameId, frame: options.frame });
    const cacheKey = this.registry.snapshotCacheKey(
      resolvedFrame.tab.id,
      resolvedFrame.id,
      options,
    );
    const explicitSince = options.since;
    const prev =
      !options.root && (options.offset ?? 0) === 0
        ? explicitSince
          ? this.registry.lookupSnapshot(explicitSince, cacheKey)
          : this.registry.lastSnapshots.get(cacheKey)
        : undefined;
    const current = await this.snapshot(tabId, options, wait);
    if (prev && prev.generation === current.generation) {
      return {
        isDiff: true,
        diff: diffSnapshots(prev, current, { includeViewportChurn: options.includeViewportChurn }),
        snapshot: current,
      };
    }
    if (explicitSince) {
      return { isDiff: false, snapshot: { ...current, sinceExpired: true } };
    }
    return { isDiff: false, snapshot: current };
  }

  async readRefs(
    tabId: string,
    refs: readonly string[],
    wait: WaitOptions,
  ): Promise<ReadRefItem[]> {
    const step = budget(wait, 'Reading refs');
    const results: ReadRefItem[] = [];
    for (const ref of refs) {
      let element: Element;
      try {
        element = this.element(tabId, ref);
        element.assertValid();
      } catch (error) {
        if (error instanceof StaleElementError) {
          results.push({ ref, found: false, reason: 'stale' });
          continue;
        }
        throw error;
      }
      const meta = this.refMeta(ref);
      try {
        const state = await element.evaluate(readElementStateInPage, undefined, {
          world: 'isolated',
          ...step(),
        });
        if (!state || typeof state !== 'object') {
          results.push({ ref, found: false, reason: 'stale' });
          continue;
        }
        results.push({
          ref,
          found: true,
          frameId: this.frameAlias(element.frame.id),
          ...(meta?.role ? { role: meta.role } : {}),
          ...(meta?.name ? { name: meta.name } : {}),
          ...state,
        });
      } catch (error) {
        if (error instanceof StaleElementError) {
          results.push({ ref, found: false, reason: 'stale' });
          continue;
        }
        throw error;
      }
    }
    return results;
  }

  static snapshotText(snapshot: Snapshot): string {
    return renderSnapshot(snapshot);
  }

  static snapshotDiffText(diff: SnapshotDiff): string {
    return renderSnapshotDiff(diff);
  }

  async act<T>(
    tab: Tab,
    options: {
      waitFor: WaitFor;
      timeout: number;
      signal: AbortSignal;
      /** Optional child frame targeted by the step so subframe reloads are also awaited. */
      watchFrame?: Frame;
      finalize?: (ctx: ActFinalizeContext) => Promise<void> | void;
    },
    action: (ctx: { watchFrame: (frame: Frame) => void }) => Promise<T>,
  ): Promise<{
    result?: T;
    summary: ReturnType<BrowserMcpSession['summary']> & { pending?: boolean };
  }> {
    let watchFrame =
      options.watchFrame && !options.watchFrame.detached && options.watchFrame !== tab.mainFrame
        ? options.watchFrame
        : undefined;
    const mutation = this.beginTabMutation(tab);
    const before = {
      tabAlias: this.tabAlias(tab.id),
      openerTabId: this.openerAlias(tab),
      url: tab.url,
      generation: tab.mainFrame.generation,
      frame: tab.mainFrame,
      newTabScope: mutation.scope,
      downloadSeq: this.downloadSequence,
    };
    let anyStarted = false,
      crashed = tab.crashed === true,
      dialogOpened!: () => void;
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
    if (this.dialogs.has(tab.id)) dialogOpened();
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
        this.settleInBackground(tab.id, running);
        const summary = {
          ...this.summary(tab, before, loadingFrames.size > 0, windowOpens),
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
            while (!tab.closed && !crashed && !tab.crashed && !this.dialogs.has(tab.id)) {
              if (options.signal.aborted) {
                const cause = abortReason(options.signal);
                throw new TimeoutError(
                  `Action completed, but the wait for its navigation stopped: ${String(cause)}; the action was not replayed`,
                  { cause },
                );
              }
              const now = performance.now();
              if (anyStarted && loadingFrames.size === 0) break;
              if (now >= end && (anyStarted || options.waitFor === 'load'))
                throw new TimeoutError(
                  `Action completed, but navigation ${anyStarted ? 'did not finish' : 'did not start'} within ${options.timeout}ms; the action was not replayed`,
                );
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
            !this.dialogs.has(tab.id) &&
            !options.signal.aborted
          ) {
            const remaining = Math.max(0, Math.floor(end - performance.now()));
            if (remaining >= 40) {
              quiet = await this.settleSpaQuietWindow(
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
      const summary = this.summary(tab, before, loadingFrames.size > 0, windowOpens);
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

  private async settleSpaQuietWindow(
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

  private settleInBackground(tabId: string, running: Promise<unknown>): void {
    const displayTabId = this.registry.peekTabAlias(tabId) ?? this.tabAlias(tabId);
    const settled = this.track(
      running.then(
        () => {
          if (!this.closing) this.recordEvent('action-completed', displayTabId);
        },
        (error: unknown) => {
          if (!this.closing) {
            const base = error instanceof Error ? error.message : String(error);
            const blockedCause = inputBlockedCause(error, 1000);
            const suffix = blockedCause?.message ? ` (${blockedCause.message})` : '';
            const detail = `${base.slice(0, Math.max(0, 2000 - suffix.length))}${suffix}`.slice(
              0,
              2000,
            );
            this.recordEvent('action-failed', displayTabId, detail);
          }
        },
      ),
    );
    this.holdCurrent(settled);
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

  /**
   * @internal Keeps `tabId`'s Level-3 FIFO queue slot occupied until `work` settles without
   * holding Level 1/2/4 locks itself (used when `close_tab` times out while `Target.closeTarget`
   * is still in flight; already-admitted waiters still bound graceful `release()` by their
   * deadline while `dispose()` cancels immediately).
   */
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

  private summary(
    tab: Tab,
    before: {
      tabAlias: string;
      openerTabId?: string;
      url: string;
      generation: number;
      frame: Frame;
      newTabScope: NewTabAttributionScope;
      downloadSeq: number;
    },
    loading: boolean,
    windowOpens: readonly WindowOpenEntry[] = [],
  ) {
    const closed = tab.closed;
    const openerTabId = this.openerAlias(tab) ?? before.openerTabId;
    const displayTabId = closed ? before.tabAlias : this.tabAlias(tab.id);
    const newDownloads = this.downloads
      .filter(
        (d) =>
          d.generation === this.browserGeneration &&
          d.entry.sequence > before.downloadSeq &&
          d.rawTabId === tab.id,
      )
      .map((d) => ({ ...d.entry }));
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
      newTabs: this.attributedNewTabs(before.newTabScope).map((t) => ({
        tabId: this.tabAlias(t.id),
        url: t.url,
      })),
      ...(windowOpens.length ? { windowOpens: [...windowOpens] } : {}),
      ...(newDownloads.length ? { downloads: newDownloads } : {}),
      dialog: this.dialogs.get(tab.id) ?? null,
    };
  }

  /**
   * Reads a strict UTF-8 text file inside the host-configured `uploadDir` for `fill`/`type`
   * `textFile` inputs, enforcing realpath containment, regular file, single link, byte/char limits.
   */
  async readTextFile(file: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    options.signal?.throwIfAborted();
    const [real] = await this.uploadPaths([file]);
    const raw = await readBoundedRegularFile(real!, {
      maxBytes: MAX_TEXT_FILE_BYTES,
      signal: options.signal,
      onNotRegular: () => new TypeError(`Text file must be a regular file: ${file}`),
      onExceed: (bytes) =>
        new RangeError(
          `Text file exceeds ${MAX_TEXT_FILE_BYTES} bytes limit (${bytes} bytes): ${file}`,
        ),
    });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new TypeError(`Text file is not valid UTF-8: ${file}`);
    }
    if (text.length > MAX_TEXT_FILE_CHARS) {
      throw new RangeError(
        `Text file exceeds ${MAX_TEXT_FILE_CHARS} characters limit (${text.length} chars): ${file}`,
      );
    }
    return text;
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
        this.effectiveToolset === 'inspect' || this.toolDisabled('browser_navigate')
          ? 'No browser is connected yet'
          : 'No browser yet; call browser_navigate({ action: "open" }) first',
      );
    return this.browser.defaultContext;
  }

  downloadList(options: { tabId?: string; filter?: string } = {}): DownloadEntry[] {
    if (!this.options.downloadDir)
      throw new Error('Downloads are disabled; the host must configure a download directory');
    const tabs = new Set(this.tabs().map((t) => t.id));
    const currentGen = this.browserGeneration;
    const rawFilterTab = options.tabId ? this.resolveTabId(options.tabId) : undefined;
    const filter = options.filter;
    return this.downloads
      .filter(
        (d) =>
          (d.generation === currentGen && tabs.has(d.rawTabId)) || d.entry.state !== 'inProgress',
      )
      .filter((d) => !rawFilterTab || (d.generation === currentGen && d.rawTabId === rawFilterTab))
      .filter(
        (d) =>
          !filter ||
          matchesPattern(d.entry.file, filter) ||
          matchesPattern(d.entry.suggestedFilename, filter),
      )
      .map((d) => ({ ...d.entry }));
  }

  getDownload(id: string): DownloadEntry | undefined {
    if (!this.options.downloadDir)
      throw new Error('Downloads are disabled; the host must configure a download directory');
    const numeric = /^\d+$/.test(id) ? Number(id) : undefined;
    const tracked = this.downloads.find(
      (d) => d.entry.guid === id || (numeric !== undefined && d.entry.sequence === numeric),
    );
    return tracked ? { ...tracked.entry } : undefined;
  }

  get latestDownload(): number {
    return this.downloadSequence;
  }

  async waitForDownload(
    tabId: string,
    after: number | undefined,
    wait: WaitOptions,
    options: { filter?: string; advanceCursor?: boolean } = {},
  ): Promise<DownloadEntry> {
    const tab = this.tab(tabId);
    const { browser, id: rawTabId } = tab;
    const waitGen = this.browserGeneration;
    this.downloadList();
    const cursor = after ?? this.downloadCursors.get(rawTabId) ?? 0;
    const filter = options.filter;
    const matches = (d: TrackedDownload) =>
      d.generation === waitGen &&
      d.rawTabId === rawTabId &&
      d.entry.sequence > cursor &&
      (!filter ||
        matchesPattern(d.entry.file, filter) ||
        matchesPattern(d.entry.suggestedFilename, filter));
    const next = () => this.downloads.find(matches);
    const settled = () => {
      const tracked = next();
      return tracked && tracked.entry.state !== 'inProgress' ? tracked : undefined;
    };
    let tracked = settled();
    if (!tracked)
      try {
        await browser.waitEvent(this.changes, () => !!(tracked = settled()), wait, 'download');
      } catch (error) {
        const pending = next();
        if (error instanceof TimeoutError && pending) {
          throw new DownloadWaitTimeoutError(
            `Download ${pending.entry.sequence} (${pending.entry.guid}) is still in progress; retry wait to continue`,
            'in_progress',
            { ...pending.entry },
            { cause: error },
          );
        }
        if (error instanceof TimeoutError) {
          throw new DownloadWaitTimeoutError(error.message, 'wait_start', undefined, {
            cause: error,
          });
        }
        throw error;
      }
    const shouldAdvance = options.advanceCursor ?? (after === undefined && !filter);
    if (shouldAdvance && !tab.closed && !tab.session.closed && this.browserGeneration === waitGen) {
      this.downloadCursors.set(
        rawTabId,
        Math.max(tracked!.entry.sequence, this.downloadCursors.get(rawTabId) ?? 0),
      );
    }
    return { ...tracked!.entry };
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
        this.tabLifecycle.reset();
        for (const pool of this.worldPools.values()) pool.dispose();
        this.worldPools.clear();
        this.lastActiveTabId = undefined;
        this.downloadCursors.clear();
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
        }
        this.changed('released');
      } finally {
        this.releasing = undefined;
      }
    })());
  }

  dispose(): Promise<void> {
    return (this.closing ??= (async () => {
      this.lifetime.abort(new DisconnectedError('MCP session closed'));
      await this.opening?.catch(() => {});
      const scheduler = this.browserScheduler();
      for (const tab of this.ownedTabs()) {
        scheduler.retireTab(tab.id, new DisconnectedError('MCP session closed'));
      }
      await Promise.all([...this.tasks].map((t) => t.catch(() => {})));
      await this.release();
      this.changes.clear();
    })());
  }
}
