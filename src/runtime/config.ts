import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { BrowserSessionManagerOptions } from '../mcp/manager.ts';
import {
  resolveToolsetPolicy,
  type BrowserMcpExtension,
  type BrowserMcpOptions,
  type BrowserMcpToolset,
} from '../mcp/policy.ts';
import { DEFAULT_OPERATION_TIMEOUT_MS, defaultMcpLaunchOptions } from '../mcp/auth.ts';
import { DEFAULT_MAX_CONCURRENT_TABS } from '../mcp/scheduler.ts';
import { PACKAGE } from '../version.ts';

/** Default extensions enabled in `agent` mode when `extensions` is omitted (low schema overhead). */
export const DEFAULT_AGENT_EXTENSIONS: readonly BrowserMcpExtension[] = [
  'downloads',
  'evaluate',
  'handoff',
];

/** Default extensions enabled by the background CLI daemon when `--extensions` is omitted. */
export const DAEMON_DEFAULT_EXTENSIONS: readonly BrowserMcpExtension[] = [
  'downloads',
  'evaluate',
  'fetch',
  'network',
  'console',
  'admin',
];

/** Resolves the active extension set given toolset, host options, and handoff availability. */
export function resolveActiveExtensions(
  toolset: BrowserMcpToolset,
  config: Pick<BrowserMcpOptions, 'readOnly' | 'extensions' | 'downloadDir' | 'scriptDir'>,
  handoffAvailable: boolean,
): Set<BrowserMcpExtension> {
  const effectiveReadOnly = config.readOnly === true || toolset === 'inspect';
  const requested = config.extensions
    ? new Set<BrowserMcpExtension>(config.extensions)
    : effectiveReadOnly
      ? new Set<BrowserMcpExtension>()
      : new Set<BrowserMcpExtension>(DEFAULT_AGENT_EXTENSIONS);

  const active = new Set<BrowserMcpExtension>();
  if (effectiveReadOnly) {
    // Strictly read-only: only allow explicit read-only telemetry readers.
    if (requested.has('network')) active.add('network');
    if (requested.has('console')) active.add('console');
    return active;
  }

  if (requested.has('downloads') && config.downloadDir) active.add('downloads');
  if (requested.has('evaluate')) active.add('evaluate');
  if (requested.has('fetch')) active.add('fetch');
  if (requested.has('run_script') && config.scriptDir) active.add('run_script');
  if (requested.has('network')) active.add('network');
  if (requested.has('console')) active.add('console');
  if (requested.has('handoff') && handoffAvailable) active.add('handoff');
  if (requested.has('admin')) active.add('admin');
  return active;
}

export interface EffectiveRuntimeBrowserLaunchConfig {
  readonly mode: 'launch';
  readonly headless: boolean;
  readonly virtualDisplay: boolean;
  readonly transport: 'pipe' | 'websocket';
  readonly preset: 'agent' | 'default';
  readonly executablePath: string | null;
  readonly userDataDir: string | null;
  readonly userAgent: string | null;
  readonly lang: string | null;
  readonly windowSize: { readonly width: number; readonly height: number } | null;
}

export interface EffectiveRuntimeBrowserConnectConfig {
  readonly mode: 'connect';
  readonly endpoint: string;
  readonly endpointFingerprint: string;
  readonly attach: string;
}

/** Live scheduler slot occupancy and queue depth reported by daemon status and `client.status()`. */
export interface DaemonConcurrencyStats {
  readonly maxConcurrentTabs: number;
  readonly activeBrowsers: number;
  readonly maxBrowsers: number;
  readonly capacitySlots: number;
  readonly maxCapacitySlots: number;
  readonly activeSlots: number;
  readonly availableSlots: number;
  readonly waitingOperations: number;
  readonly queueLimit: number;
}

export function isDaemonConcurrencyStats(value: unknown): value is DaemonConcurrencyStats {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const fields = [
    'maxConcurrentTabs',
    'activeBrowsers',
    'maxBrowsers',
    'capacitySlots',
    'maxCapacitySlots',
    'activeSlots',
    'availableSlots',
    'waitingOperations',
    'queueLimit',
  ] as const;
  return fields.every(
    (k) => typeof v[k] === 'number' && Number.isSafeInteger(v[k]) && (v[k] as number) >= 0,
  );
}

export interface EffectiveRuntimeConfig {
  readonly version: string;
  readonly toolset: BrowserMcpToolset;
  readonly readOnly: boolean;
  readonly extensions: readonly BrowserMcpExtension[];
  readonly disabledTools: readonly string[];
  readonly maxConcurrentTabs: number;
  readonly queueLimit: number;
  readonly operationTimeout: number;
  readonly maxBrowsers: number;
  readonly contextsPerBrowser: number;
  readonly maxLeases: number;
  readonly leaseIdleMs: number;
  readonly browserIdleMs: number;
  readonly defaultTimeout: number;
  readonly scriptDir: string | null;
  readonly uploadDir: string | null;
  readonly downloadDir: string | null;
  readonly stateDir: string | null;
  readonly stateKeyFingerprint: string | null;
  readonly inputPolicy: {
    readonly mode: 'instant' | 'human';
    readonly activateTab: 'auto' | 'never';
  };
  readonly allowNetworkBody: boolean | { readonly maxBytes: number };
  readonly allowConsoleRuntime: boolean;
  readonly exposeExistingTabs: boolean;
  readonly humanInteraction: boolean;
  readonly proxy: {
    readonly origin: string;
    readonly authFingerprint: string | null;
  } | null;
  readonly browser: EffectiveRuntimeBrowserLaunchConfig | EffectiveRuntimeBrowserConnectConfig;
}

export interface RuntimeConfigDiffEntry {
  readonly current: unknown;
  readonly desired: unknown;
}

export type RuntimeConfigDiff = Record<string, RuntimeConfigDiffEntry>;

function fingerprintSecret(secret: string | Uint8Array): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function normalizeOptionalDir(dir: string | undefined): string | null {
  return dir ? resolve(dir) : null;
}

function summarizeConnectEndpoint(rawUrl: string): {
  endpoint: string;
  endpointFingerprint: string;
} {
  try {
    const parsed = new URL(rawUrl);
    return {
      endpoint: `${parsed.protocol}//${parsed.host}`,
      endpointFingerprint: fingerprintSecret(parsed.href),
    };
  } catch {
    return {
      endpoint: '<invalid>',
      endpointFingerprint: fingerprintSecret(rawUrl),
    };
  }
}

function summarizeProxy(proxy: string | undefined): EffectiveRuntimeConfig['proxy'] {
  if (!proxy) return null;
  try {
    const parsed = new URL(proxy);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const authFingerprint = hasAuth
      ? fingerprintSecret(`${parsed.username}:${parsed.password}`)
      : null;
    const origin = `${parsed.protocol}//${parsed.host}`;
    return { origin, authFingerprint };
  } catch {
    return { origin: '<invalid>', authFingerprint: fingerprintSecret(proxy) };
  }
}

export interface EffectiveConfigLimitsOverride {
  maxLeases?: number;
  maxConcurrentTabs?: number;
  queueLimit?: number;
  operationTimeout?: number;
  leaseIdleMs?: number;
  browserIdleMs?: number;
  maxBrowsers?: number;
  contextsPerBrowser?: number;
}

/**
 * Computes the single canonical, redacted, diffable effective runtime configuration from
 * manager/server options and resolved limits. Never exposes raw credentials (`token`, `stateKey`,
 * or proxy passwords).
 */
export function summarizeEffectiveConfig(
  options: BrowserSessionManagerOptions = {},
  limits: EffectiveConfigLimitsOverride = {},
  version = PACKAGE.version,
): EffectiveRuntimeConfig {
  const { toolset, effectiveReadOnly } = resolveToolsetPolicy(options);
  const localHandoffAvailable =
    Boolean(options.humanInteraction) || options.launch?.headless === false;
  const handoffAvailable =
    !effectiveReadOnly && (Boolean(options.remoteHandoff) || localHandoffAvailable);
  const activeExtensions = [...resolveActiveExtensions(toolset, options, handoffAvailable)].sort();
  const disabledTools = [...new Set(options.disabledTools ?? [])].sort();

  const operationTimeout =
    limits.operationTimeout ?? options.operationTimeout ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const maxConcurrentTabs =
    limits.maxConcurrentTabs ?? options.maxConcurrentTabs ?? DEFAULT_MAX_CONCURRENT_TABS;
  const queueLimit = limits.queueLimit ?? options.queueLimit ?? 32;
  const maxBrowsers = limits.maxBrowsers ?? options.maxBrowsers ?? 2;
  const contextsPerBrowser = limits.contextsPerBrowser ?? options.contextsPerBrowser ?? 4;
  const maxLeases = limits.maxLeases ?? options.maxLeases ?? 16;
  const leaseIdleMs = limits.leaseIdleMs ?? options.leaseIdleMs ?? 1_800_000;
  const browserIdleMs = limits.browserIdleMs ?? options.browserIdleMs ?? 30_000;
  const defaultTimeout = Math.min(options.defaultTimeout ?? 10_000, operationTimeout);

  const allowNetworkBody: EffectiveRuntimeConfig['allowNetworkBody'] = effectiveReadOnly
    ? false
    : typeof options.allowNetworkBody === 'object' && options.allowNetworkBody !== null
      ? { maxBytes: options.allowNetworkBody.maxBytes ?? 131_072 }
      : Boolean(options.allowNetworkBody);

  const browser: EffectiveRuntimeConfig['browser'] = options.connect
    ? {
        mode: 'connect',
        ...summarizeConnectEndpoint(options.connect.endpoint),
        attach: options.connect.attach ?? (options.exposeExistingTabs ? 'all' : 'created'),
      }
    : (() => {
        const launch = defaultMcpLaunchOptions(options.launch);
        return {
          mode: 'launch',
          headless: launch.headless === true,
          virtualDisplay: launch.virtualDisplay === true,
          transport: launch.transport ?? 'pipe',
          preset: launch.preset ?? 'agent',
          executablePath: launch.executablePath ? resolve(launch.executablePath) : null,
          userDataDir: launch.userDataDir ? resolve(launch.userDataDir) : null,
          userAgent: launch.userAgent ?? null,
          lang: launch.lang ?? null,
          windowSize: launch.windowSize
            ? { width: launch.windowSize.width, height: launch.windowSize.height }
            : null,
        };
      })();

  return {
    version,
    toolset,
    readOnly: effectiveReadOnly,
    extensions: activeExtensions,
    disabledTools,
    maxConcurrentTabs,
    queueLimit,
    operationTimeout,
    maxBrowsers,
    contextsPerBrowser,
    maxLeases,
    leaseIdleMs,
    browserIdleMs,
    defaultTimeout,
    scriptDir: normalizeOptionalDir(options.scriptDir),
    uploadDir: normalizeOptionalDir(options.uploadDir),
    downloadDir: normalizeOptionalDir(options.downloadDir),
    stateDir: normalizeOptionalDir(options.stateDir),
    stateKeyFingerprint: options.stateKey ? fingerprintSecret(options.stateKey) : null,
    inputPolicy: {
      mode: options.inputPolicy?.mode ?? 'instant',
      activateTab: options.inputPolicy?.activateTab ?? 'auto',
    },
    allowNetworkBody,
    allowConsoleRuntime: effectiveReadOnly ? false : Boolean(options.allowConsoleRuntime),
    exposeExistingTabs: Boolean(options.exposeExistingTabs),
    humanInteraction: Boolean(options.humanInteraction),
    proxy: summarizeProxy(options.proxy),
    browser,
  };
}

function normalizePathValue(value: unknown): unknown {
  if (typeof value === 'string' && process.platform === 'win32') {
    return resolve(value).toLowerCase();
  }
  return value;
}

const PATH_FIELDS = new Set<keyof EffectiveRuntimeConfig>([
  'scriptDir',
  'uploadDir',
  'downloadDir',
  'stateDir',
]);

function normalizeBrowserForCompare(
  browser: EffectiveRuntimeConfig['browser'],
): EffectiveRuntimeConfig['browser'] {
  if (browser.mode === 'connect' || process.platform !== 'win32') return browser;
  return {
    ...browser,
    executablePath: browser.executablePath ? resolve(browser.executablePath).toLowerCase() : null,
    userDataDir: browser.userDataDir ? resolve(browser.userDataDir).toLowerCase() : null,
  };
}

function canonicalEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Compares two `EffectiveRuntimeConfig` snapshots and returns only mismatched top-level fields.
 * Returns an empty object `{}` when the running daemon matches the desired configuration.
 */
export function diffEffectiveConfigs(
  current: EffectiveRuntimeConfig,
  desired: EffectiveRuntimeConfig,
): RuntimeConfigDiff {
  const diff: RuntimeConfigDiff = {};
  const keys = Object.keys(desired) as Array<keyof EffectiveRuntimeConfig>;
  for (const key of keys) {
    const curVal = current[key];
    const desVal = desired[key];
    let equal: boolean;
    if (PATH_FIELDS.has(key)) {
      equal = canonicalEquals(normalizePathValue(curVal), normalizePathValue(desVal));
    } else if (key === 'browser') {
      equal = canonicalEquals(
        normalizeBrowserForCompare(curVal as EffectiveRuntimeConfig['browser']),
        normalizeBrowserForCompare(desVal as EffectiveRuntimeConfig['browser']),
      );
    } else {
      equal = canonicalEquals(curVal, desVal);
    }
    if (!equal) {
      diff[key] = { current: curVal, desired: desVal };
    }
  }
  return diff;
}

/** Type guard verifying that a wire payload looks like an `EffectiveRuntimeConfig`. */
export function isEffectiveRuntimeConfig(value: unknown): value is EffectiveRuntimeConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.version === 'string' &&
    (rec.toolset === 'agent' || rec.toolset === 'inspect') &&
    typeof rec.readOnly === 'boolean' &&
    Array.isArray(rec.extensions) &&
    typeof rec.maxConcurrentTabs === 'number' &&
    typeof rec.queueLimit === 'number' &&
    typeof rec.operationTimeout === 'number' &&
    typeof rec.browser === 'object' &&
    rec.browser !== null
  );
}
