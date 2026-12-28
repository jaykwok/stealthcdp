import type { ConnectOptions } from '../browser/browser.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import type { Element } from '../dom/element.ts';
import { TimeoutError } from '../errors.ts';
import { InputActionError, InputBlockedError, type InputPolicy } from '../input/behavior.ts';
import type { DiagnoseEnvironmentOptions, GeoIPResolver } from '../page/diagnostics.ts';
import type { Tab } from '../page/tab.ts';
import type { SpaQuietOutcome } from '../dom/browser-runtime.ts';
import type { RemoteHandoffOptions } from './handoff.ts';
import type { BrowserAllocation } from './pool.ts';
import { validateScriptDirIsolation } from './scripts.ts';

export type { NewTabAttributionScope } from './tab-lifecycle.ts';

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
  | 'tab_meta'
  | 'close_tab'
  | 'close_browser'
  | 'evaluate'
  | 'fetch'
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
  'downloads' | 'evaluate' | 'fetch' | 'run_script' | 'network' | 'console' | 'handoff' | 'admin';

/** Case-insensitive substring match, or anchored `*` glob when `pattern` contains `*`. */
export function matchesPattern(value: string, pattern: string): boolean {
  if (!pattern) return true;
  if (!pattern.includes('*')) return value.toLowerCase().includes(pattern.toLowerCase());
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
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
  'browser_fetch',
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
    throw new TypeError(
      `Invalid toolset: ${JSON.stringify(String(options.toolset))}; expected "agent" or "inspect"`,
    );
  }
  if (options.readOnly && options.toolset === 'agent') {
    throw new TypeError(
      'readOnly: true cannot be combined with toolset: "agent"; omit toolset (defaults to "inspect") or use toolset: "inspect"',
    );
  }
  const toolset: BrowserMcpToolset = options.toolset ?? (options.readOnly ? 'inspect' : 'agent');
  const effectiveReadOnly = options.readOnly === true || toolset === 'inspect';
  if (options.disabledTools?.length) {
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
  /** Enables browser_admin storage_* actions. Named JSON files live in a subdirectory per principal. */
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

export interface SessionOptions extends BrowserMcpOptions {
  acquire?: (signal: AbortSignal) => Promise<BrowserAllocation>;
  queueLimit?: number;
  operationTimeout?: number;
}

export type WaitFor = 'none' | 'auto' | 'settle' | 'load';
export type TabInfoDetail = 'full' | 'compact';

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
  tag?: string;
  protected: boolean;
  owned: boolean;
  ephemeral?: 'connection';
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
  sessionId: string;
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

export type DownloadEntry = {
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
};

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
      valueTruncated?: boolean;
      valueLength?: number;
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

export type ActSummary = {
  tabId: string;
  openerTabId?: string;
  url: string | null;
  navigated: boolean;
  loading: boolean;
  tabClosed: boolean;
  newTabs: Array<{ tabId: string; url: string }>;
  windowOpens?: WindowOpenEntry[];
  downloads?: DownloadEntry[];
  dialog: { type: string; message: string; defaultPrompt: string } | null;
};

/** Context delivered to an `act()` finalize callback after post-action waits complete. */
export interface ActFinalizeContext {
  quiet?: SpaQuietOutcome;
  summary: ActSummary & { pending?: boolean };
  pending: boolean;
}

/** @internal Completed step outcome attached to errors thrown during post-action waits in `act()`. */
export const actWaitOutcomes = new WeakMap<object, { result?: unknown; summary: ActSummary }>();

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
   * - `'tab'`: Level 1 read -> bind `tabId`/`active` -> Level 2 read -> Level 3 Tab exclusive FIFO -> Level 4 permit
   * - `'tab_shared'`: Level 1 read -> bind `tabId`/`active` -> Level 2 read -> Level 3 Tab shared (writer-preferring) -> Level 4 permit
   * - `'open'`: approval -> recovery (Level 1 write if needed) -> Level 1 read -> Level 2 read -> Level 4 permit -> claimNewTab
   * - `'read'`: Level 1 read -> Level 2 read (lease-scoped resource reads such as network/console snapshots)
   * - `'interrupt'`: Level 1 interrupt -> Level 2 interrupt (bypasses Levels 3/4, and bypasses waiting destructive writers while active readers exist)
   * - `'exclusive'`: Level 1 write (session lifecycle: `close_browser`, `handoff request`, `storage_*`, `release`)
   */
  mode?: 'tab' | 'tab_shared' | 'open' | 'read' | 'interrupt' | 'exclusive';
  /** Target tab alias, CDP targetId, or `'active'` for `mode: 'tab'` / `'tab_shared'`. */
  tabId?: string;
  /** Skip queue-limit checks (reserved for teardown/close). */
  bypassLimit?: boolean;
  /** For `mode: 'exclusive'`, also wait for and block interrupt-lane operations during destructive teardown. */
  blockInterrupts?: boolean;
}
