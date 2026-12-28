import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_MCP_TOOLSETS,
  resolveToolsetPolicy,
  type BrowserMcpExtension,
  type BrowserMcpOptions,
  type BrowserMcpToolset,
} from '../runtime/policy.ts';
import type { BrowserSessionManagerOptions } from '../runtime/manager.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import {
  defaultMcpLaunchOptions,
  ENV_NAME_RE,
  positiveMs,
  resolveDerivedHttpTimeouts,
  resolveDerivedSocketWriteTimeout,
  validateMcpProxyOption,
} from '../runtime/auth.ts';
import {
  DAEMON_DEFAULT_EXTENSIONS,
  summarizeEffectiveConfig,
  type EffectiveRuntimeConfig,
} from '../runtime/config.ts';
import { DEFAULT_OPERATION_TIMEOUT_MS } from '../runtime/validation.ts';
import { isProxyProtocol, positiveInt } from '../utils.ts';

interface ParsedServerCliOptions {
  browser: BrowserSessionManagerOptions;
  transport: 'stdio' | 'http' | 'socket';
  socketPath?: string;
  port: number;
  tokenEnv: string;
  maxSessionsPerLease?: number;
  sessionIdleMs?: number;
}

const DAEMON_DEFAULT_EXTENSIONS_CSV = DAEMON_DEFAULT_EXTENSIONS.join(',');

const DAEMON_MANAGED_FLAGS = new Set([
  '--mcp-transport',
  '--http',
  '--socket-path',
  '--token-env',
  '--port',
  '--max-sessions-per-lease',
  '--session-idle-ms',
  '--remote-handoff',
  '--remote-handoff-link-in-result',
]);

const LAUNCH_ONLY_FLAGS = new Set([
  '--virtual-display',
  '--transport',
  '--browser-transport',
  '--headful',
  '--headless',
  '--executable',
  '--user-data-dir',
  '--user-agent',
  '--lang',
  '--window-size',
  '--preset',
  '--proxy',
]);

const INT_LIMITS: Record<string, keyof BrowserSessionManagerOptions> = {
  '--max-browsers': 'maxBrowsers',
  '--contexts-per-browser': 'contextsPerBrowser',
  '--max-leases': 'maxLeases',
  '--max-concurrent-tabs': 'maxConcurrentTabs',
  '--queue-limit': 'queueLimit',
};

const MS_LIMITS: Record<string, keyof BrowserSessionManagerOptions> = {
  '--lease-idle-ms': 'leaseIdleMs',
  '--operation-timeout': 'operationTimeout',
};

const LAUNCH_STRINGS: Record<string, 'executablePath' | 'userDataDir' | 'userAgent' | 'lang'> = {
  '--executable': 'executablePath',
  '--user-data-dir': 'userDataDir',
  '--user-agent': 'userAgent',
  '--lang': 'lang',
};

const OPTION_STRINGS: Record<string, 'uploadDir' | 'downloadDir' | 'stateDir' | 'scriptDir'> = {
  '--upload-dir': 'uploadDir',
  '--download-dir': 'downloadDir',
  '--state-dir': 'stateDir',
  '--script-dir': 'scriptDir',
};

const VALID_EXTENSIONS = new Set<string>([
  'downloads',
  'evaluate',
  'fetch',
  'run_script',
  'network',
  'console',
  'handoff',
  'admin',
]);

export const SERVER_BOOL_FLAGS = new Set([
  '--http',
  '--remote-handoff',
  '--remote-handoff-link-in-result',
  '--virtual-display',
  '--headful',
  '--headless',
  '--read-only',
  '--no-download-dir',
  '--expose-existing-tabs',
  '--allow-handoff',
  '--allow-network-body',
  '--allow-console-runtime',
]);

export const SERVER_VALUE_FLAGS = new Set([
  '--transport',
  '--browser-transport',
  '--window-size',
  '--preset',
  '--proxy',
  '--input-policy',
  '--input-mode',
  '--input-activate-tab',
  '--disable-tool',
  '--toolset',
  '--extensions',
  '--state-key-env',
  '--endpoint',
  '--mcp-transport',
  '--socket-path',
  '--port',
  '--max-sessions-per-lease',
  '--session-idle-ms',
  '--token-env',
  ...Object.keys(LAUNCH_STRINGS),
  ...Object.keys(OPTION_STRINGS),
  ...Object.keys(INT_LIMITS),
  ...Object.keys(MS_LIMITS),
]);

const REPEATABLE_FLAGS = new Set(['--disable-tool', '--extensions']);

/** Maps equivalent flag aliases to a single semantic slot for duplicate/conflict rejection. */
const CANONICAL_SLOT: Record<string, string> = {
  '--http': 'transport',
  '--mcp-transport': 'transport',
  '--transport': '--browser-transport',
  '--browser-transport': '--browser-transport',
  '--input-mode': '--input-policy',
  '--input-policy': '--input-policy',
  '--headful': 'headless',
  '--headless': 'headless',
};

function optionNameOf(arg: string): string {
  const eq = arg.indexOf('=');
  return eq > 2 ? arg.slice(0, eq) : arg;
}

export function resolveDaemonExtensionFlags(launchFlags: readonly string[]): string[] {
  let hasCustomExtensions = false;
  let hasReadOnlyOrInspect = false;
  for (let i = 0; i < launchFlags.length; i++) {
    const flag = launchFlags[i]!;
    const key = optionNameOf(flag);
    if (key === '--extensions') hasCustomExtensions = true;
    if (key === '--read-only') hasReadOnlyOrInspect = true;
    if (key === '--toolset') {
      const value = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : launchFlags[i + 1];
      if (value !== 'agent') hasReadOnlyOrInspect = true;
    }
  }
  return hasCustomExtensions || hasReadOnlyOrInspect
    ? []
    : ['--extensions', DAEMON_DEFAULT_EXTENSIONS_CSV];
}

export function validateDaemonStartFlags(launchFlags: readonly string[]): ParsedServerCliOptions {
  for (const arg of launchFlags) {
    const key = optionNameOf(arg);
    if (DAEMON_MANAGED_FLAGS.has(key)) {
      throw new TypeError(
        `Option ${key} is managed by stealthcdp daemon and cannot be passed to daemon start/ensure`,
      );
    }
  }
  const effectiveArgs = [
    '--mcp-transport',
    'socket',
    ...resolveDaemonExtensionFlags(launchFlags),
    ...launchFlags,
  ];
  return parseServerArgs(effectiveArgs);
}

/** Computes the exact effective runtime config a daemon launched with `launchFlags` will run under. */
export function summarizeDaemonStartConfig(launchFlags: readonly string[]): EffectiveRuntimeConfig {
  const parsed = validateDaemonStartFlags(launchFlags);
  return summarizeEffectiveConfig(parsed.browser);
}

export function parseServerArgs(args: readonly string[]): ParsedServerCliOptions {
  const launch: LaunchOptions = defaultMcpLaunchOptions();
  const options: BrowserMcpOptions = { launch };
  const disabled: string[] = [];
  const extensions: BrowserMcpExtension[] = [];
  let extensionsConfigured = false;
  let extensionsSawNone = false;
  let extensionsSawList = false;
  let endpoint: string | undefined;
  let transport: ParsedServerCliOptions['transport'] = 'stdio';
  let port = 3100;
  let portSet = false;
  let tokenEnv = 'STEALTHCDP_MCP_TOKEN';
  let socketPath: string | undefined;
  let socketPathSet = false;
  let noDownloadDir = false;
  let maxSessionsPerLease: number | undefined;
  let sessionIdleMs: number | undefined;
  let usedLaunchOnly = false;
  const limits: Partial<BrowserSessionManagerOptions> = {};
  const seenSlots = new Map<string, string>();

  const claimScalarSlot = (flag: string): void => {
    if (REPEATABLE_FLAGS.has(flag)) return;
    const slot = CANONICAL_SLOT[flag] ?? flag;
    const prev = seenSlots.get(slot);
    if (prev !== undefined) {
      if (prev === flag) {
        throw new TypeError(`Duplicate option: ${flag}`);
      }
      if (slot === 'headless') {
        throw new TypeError('Choose --headful or --headless, not both');
      }
      throw new TypeError(`Conflicting options: ${prev} and ${flag} cannot be combined`);
    }
    seenSlots.set(slot, flag);
  };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    if (!raw.startsWith('--') || raw === '--') {
      throw new TypeError(`Unknown option or invalid value: ${raw}`);
    }
    const eqIdx = raw.indexOf('=');
    const hasInlineValue = eqIdx > 2;
    const option = hasInlineValue ? raw.slice(0, eqIdx) : raw;
    const inlineValue = hasInlineValue ? raw.slice(eqIdx + 1) : undefined;

    const isBool = SERVER_BOOL_FLAGS.has(option);
    const isValue = SERVER_VALUE_FLAGS.has(option);
    if (!isBool && !isValue) {
      throw new TypeError(`Unknown option or invalid value: ${option}`);
    }

    claimScalarSlot(option);
    if (LAUNCH_ONLY_FLAGS.has(option)) usedLaunchOnly = true;

    if (isBool) {
      if (hasInlineValue) {
        throw new TypeError(`Option ${option} does not accept a value`);
      }
      if (option === '--http') transport = 'http';
      else if (option === '--virtual-display') launch.virtualDisplay = true;
      else if (option === '--remote-handoff' || option === '--remote-handoff-link-in-result') {
        type RemoteHandoffConfig = Exclude<BrowserMcpOptions['remoteHandoff'], boolean | undefined>;
        options.remoteHandoff = {
          ...(options.remoteHandoff as RemoteHandoffConfig | undefined),
          audit: (entry) => console.error(`[stealthcdp] handoff ${JSON.stringify(entry)}`),
          ...(option === '--remote-handoff' ? {} : { linkInResult: true }),
        };
      } else if (option === '--headful' || option === '--headless') {
        launch.headless = option === '--headless';
      } else if (option === '--read-only') options.readOnly = true;
      else if (option === '--no-download-dir') noDownloadDir = true;
      else if (option === '--expose-existing-tabs') options.exposeExistingTabs = true;
      else if (option === '--allow-network-body') options.allowNetworkBody = true;
      else if (option === '--allow-console-runtime') options.allowConsoleRuntime = true;
      else if (option === '--allow-handoff') options.humanInteraction = true;
      continue;
    }

    let value: string;
    if (hasInlineValue) {
      if (!inlineValue) throw new TypeError(`Missing value for ${option}`);
      value = inlineValue;
    } else {
      const next = args[++i];
      if (!next || next.startsWith('--')) throw new TypeError(`Missing value for ${option}`);
      value = next;
    }

    if (
      (option === '--transport' || option === '--browser-transport') &&
      ['pipe', 'websocket'].includes(value)
    ) {
      launch.transport = value as 'pipe' | 'websocket';
    } else if (Object.hasOwn(LAUNCH_STRINGS, option)) {
      launch[LAUNCH_STRINGS[option]!] = value;
    } else if (option === '--window-size' && /^\d{1,5}[x,]\d{1,5}$/.test(value)) {
      const [width, height] = value.split(/[x,]/).map(Number) as [number, number];
      if (width < 1 || width > 16384 || height < 1 || height > 16384)
        throw new RangeError('Invalid windowSize');
      launch.windowSize = { width, height };
    } else if (option === '--preset' && ['agent', 'default'].includes(value)) {
      launch.preset = value as 'agent' | 'default';
    } else if (
      option === '--proxy' &&
      URL.canParse(value) &&
      isProxyProtocol(new URL(value).protocol)
    ) {
      options.proxy = value;
    } else if (
      (option === '--input-policy' || option === '--input-mode') &&
      ['instant', 'human'].includes(value)
    ) {
      options.inputPolicy = { ...options.inputPolicy, mode: value as 'instant' | 'human' };
    } else if (option === '--input-activate-tab' && ['auto', 'never'].includes(value)) {
      options.inputPolicy = {
        ...options.inputPolicy,
        activateTab: value as 'auto' | 'never',
      };
    } else if (option === '--disable-tool') {
      const parts = value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      if (!parts.length) throw new TypeError(`Invalid --disable-tool value: ${value}`);
      disabled.push(...parts);
    } else if (option === '--toolset') {
      if (!(BROWSER_MCP_TOOLSETS as readonly string[]).includes(value)) {
        throw new TypeError(`Invalid --toolset value: ${value}; expected "agent" or "inspect"`);
      }
      options.toolset = value as BrowserMcpToolset;
    } else if (option === '--extensions') {
      extensionsConfigured = true;
      if (value.trim() === 'none') {
        if (extensionsSawNone || extensionsSawList) {
          throw new TypeError(
            'Invalid --extensions value: "none" cannot be combined with other --extensions flags',
          );
        }
        extensionsSawNone = true;
        extensions.length = 0;
      } else {
        if (extensionsSawNone) {
          throw new TypeError(
            'Invalid --extensions value: "none" cannot be combined with other --extensions flags',
          );
        }
        const parts = value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean);
        if (!parts.length || parts.some((p) => !VALID_EXTENSIONS.has(p)))
          throw new TypeError(`Invalid --extensions value: ${value}`);
        extensionsSawList = true;
        extensions.push(...(parts as BrowserMcpExtension[]));
      }
    } else if (Object.hasOwn(OPTION_STRINGS, option)) {
      options[OPTION_STRINGS[option]!] = value;
    } else if (option === '--state-key-env' && ENV_NAME_RE.test(value)) {
      const key = process.env[value];
      if (!key) throw new TypeError(`Set ${value} to the passphrase of the state directory`);
      options.stateKey = key;
    } else if (option === '--endpoint') {
      endpoint = value;
    } else if (option === '--mcp-transport' && ['stdio', 'http', 'socket'].includes(value)) {
      transport = value as ParsedServerCliOptions['transport'];
    } else if (option === '--socket-path') {
      socketPath = value;
      socketPathSet = true;
    } else if (option === '--port' && /^\d+$/.test(value) && Number(value) <= 65535) {
      port = Number(value);
      portSet = true;
    } else if (option === '--max-sessions-per-lease' && /^\d+$/.test(value)) {
      maxSessionsPerLease = positiveInt(Number(value), 'maxSessionsPerLease');
    } else if (option === '--session-idle-ms' && /^\d+$/.test(value)) {
      sessionIdleMs = positiveMs(Number(value), 'sessionIdleMs');
    } else if (option === '--token-env' && ENV_NAME_RE.test(value)) {
      tokenEnv = value;
    } else if (Object.hasOwn(INT_LIMITS, option) && /^\d+$/.test(value)) {
      const key = INT_LIMITS[option]!;
      Object.assign(limits, { [key]: positiveInt(Number(value), key) });
    } else if (Object.hasOwn(MS_LIMITS, option) && /^\d+$/.test(value)) {
      const key = MS_LIMITS[option]!;
      Object.assign(limits, { [key]: positiveMs(Number(value), key) });
    } else {
      throw new TypeError(`Unknown option or invalid value: ${option}`);
    }
  }

  if (launch.virtualDisplay && launch.headless === true)
    throw new TypeError('--virtual-display requires headful mode; do not combine with --headless');
  if (disabled.length) options.disabledTools = [...new Set(disabled)];
  if (extensionsConfigured) options.extensions = [...new Set(extensions)];
  if (endpoint) {
    if (usedLaunchOnly) throw new TypeError('--endpoint cannot be combined with launch options');
    delete options.launch;
    options.connect = { endpoint };
  }
  if (noDownloadDir && options.downloadDir !== undefined)
    throw new TypeError('--no-download-dir cannot be combined with --download-dir');
  if (
    !noDownloadDir &&
    !options.readOnly &&
    options.toolset !== 'inspect' &&
    !options.connect &&
    options.downloadDir === undefined
  )
    options.downloadDir = join(homedir(), 'Downloads', 'stealthcdp');
  if (portSet && transport !== 'http') throw new TypeError('--port requires --mcp-transport http');
  if (maxSessionsPerLease !== undefined && transport !== 'http')
    throw new TypeError('--max-sessions-per-lease requires --mcp-transport http');
  if (sessionIdleMs !== undefined && transport !== 'http')
    throw new TypeError('--session-idle-ms requires --mcp-transport http');
  if (socketPathSet && transport !== 'socket')
    throw new TypeError('--socket-path requires --mcp-transport socket');
  if (options.remoteHandoff && transport !== 'http')
    throw new TypeError('--remote-handoff requires --mcp-transport http');

  validateMcpProxyOption(options);
  resolveToolsetPolicy(options);
  const effectiveOpTimeout = limits.operationTimeout ?? DEFAULT_OPERATION_TIMEOUT_MS;
  if (transport === 'socket') {
    resolveDerivedSocketWriteTimeout(effectiveOpTimeout);
  } else if (transport === 'http') {
    resolveDerivedHttpTimeouts(effectiveOpTimeout);
  }

  return {
    browser: { ...options, ...limits },
    transport,
    socketPath,
    port,
    tokenEnv,
    ...(maxSessionsPerLease !== undefined ? { maxSessionsPerLease } : {}),
    ...(sessionIdleMs !== undefined ? { sessionIdleMs } : {}),
  };
}
