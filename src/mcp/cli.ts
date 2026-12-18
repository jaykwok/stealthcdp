#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RemoteHandoffOptions } from './handoff.ts';
import {
  BROWSER_MCP_TOOLSETS,
  serveBrowserMcpStdio,
  type BrowserMcpExtension,
  type BrowserMcpOptions,
  type BrowserMcpToolset,
} from './server.ts';
import { resolveToolsetPolicy } from './session.ts';
import { startBrowserMcpHttpServer } from './http.ts';
import { startBrowserMcpSocketServer } from './socket.ts';
import type { BrowserSessionManagerOptions } from './manager.ts';
import type { LaunchOptions } from '../browser/launcher.ts';
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS } from './protocol.ts';
import { PACKAGE } from '../version.ts';
import { defaultMcpLaunchOptions, ENV_NAME_RE } from './auth.ts';
import { isProxyProtocol } from '../optional/proxy.ts';
import { CLI_SUBCOMMANDS, runCliSubcommand } from './cli-client.ts';

export interface ParsedServerCliOptions {
  browser: BrowserSessionManagerOptions;
  transport: 'stdio' | 'http' | 'socket';
  socketPath?: string;
  port: number;
  tokenEnv: string;
  maxSessionsPerLease?: number;
  sessionIdleMs?: number;
}

const LAUNCH_ONLY = [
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
];

const LIMITS: Record<string, keyof BrowserSessionManagerOptions> = {
  '--max-browsers': 'maxBrowsers',
  '--contexts-per-browser': 'contextsPerBrowser',
  '--max-leases': 'maxLeases',
  '--lease-idle-ms': 'leaseIdleMs',
  '--queue-limit': 'queueLimit',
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
  'run_script',
  'network',
  'console',
  'handoff',
  'admin',
]);

const FLAGS = [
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
];

export function parseServerArgs(args: string[]): ParsedServerCliOptions {
  const launch: LaunchOptions = defaultMcpLaunchOptions();
  const options: BrowserMcpOptions = { launch };
  const disabled: string[] = [];
  const extensions: BrowserMcpExtension[] = [];
  let extensionsConfigured = false;
  let endpoint: string | undefined;
  let transport: ParsedServerCliOptions['transport'] = 'stdio',
    port = 3100,
    tokenEnv = 'STEALTHCDP_MCP_TOKEN';
  let socketPath: string | undefined;
  let noDownloadDir = false;
  let maxSessionsPerLease: number | undefined;
  let sessionIdleMs: number | undefined;
  const limits: Partial<BrowserSessionManagerOptions> = {};
  for (let i = 0; i < args.length; i++) {
    const option = args[i]!;
    if (FLAGS.includes(option)) {
      if (option === '--http') transport = 'http';
      else if (option === '--virtual-display') launch.virtualDisplay = true;
      else if (option === '--remote-handoff' || option === '--remote-handoff-link-in-result') {
        options.remoteHandoff = {
          ...(options.remoteHandoff as RemoteHandoffOptions | undefined),
          audit: (entry) => console.error(`[stealthcdp] handoff ${JSON.stringify(entry)}`),
          ...(option === '--remote-handoff' ? {} : { linkInResult: true }),
        };
      } else if (option === '--headful' || option === '--headless') {
        const headless = option === '--headless';
        if (launch.headless !== undefined && launch.headless !== headless)
          throw new TypeError('Choose --headful or --headless, not both');
        launch.headless = headless;
      } else if (option === '--read-only') options.readOnly = true;
      else if (option === '--no-download-dir') noDownloadDir = true;
      else if (option === '--expose-existing-tabs') options.exposeExistingTabs = true;
      else if (option === '--allow-network-body') options.allowNetworkBody = true;
      else if (option === '--allow-console-runtime') options.allowConsoleRuntime = true;
      else if (option === '--allow-handoff') options.humanInteraction = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new TypeError(`Missing value for ${option}`);
    if (
      (option === '--transport' || option === '--browser-transport') &&
      ['pipe', 'websocket'].includes(value)
    )
      launch.transport = value as 'pipe' | 'websocket';
    else if (Object.hasOwn(LAUNCH_STRINGS, option)) launch[LAUNCH_STRINGS[option]!] = value;
    else if (option === '--window-size' && /^\d{1,5}[x,]\d{1,5}$/.test(value)) {
      const [width, height] = value.split(/[x,]/).map(Number) as [number, number];
      if (width < 1 || width > 16384 || height < 1 || height > 16384)
        throw new RangeError('Invalid windowSize');
      launch.windowSize = { width, height };
    } else if (option === '--preset' && ['agent', 'default'].includes(value))
      launch.preset = value as 'agent' | 'default';
    else if (
      option === '--proxy' &&
      URL.canParse(value) &&
      isProxyProtocol(new URL(value).protocol)
    )
      options.proxy = value;
    else if (
      (option === '--input-policy' || option === '--input-mode') &&
      ['instant', 'human'].includes(value)
    )
      options.inputPolicy = { ...options.inputPolicy, mode: value as 'instant' | 'human' };
    else if (option === '--input-activate-tab' && ['auto', 'never'].includes(value))
      options.inputPolicy = {
        ...options.inputPolicy,
        activateTab: value as 'auto' | 'never',
      };
    else if (option === '--disable-tool')
      disabled.push(
        ...value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      );
    else if (option === '--toolset') {
      if (value === 'classic') {
        throw new TypeError(
          'toolset: "classic" was removed in v0.3.1; migrate to --toolset agent (default) or --toolset inspect (read-only), or pin stealthcdp@0.2.5',
        );
      }
      if (!(BROWSER_MCP_TOOLSETS as readonly string[]).includes(value)) {
        throw new TypeError(`Invalid --toolset value: ${value}; expected "agent" or "inspect"`);
      }
      options.toolset = value as BrowserMcpToolset;
    } else if (option === '--extensions') {
      extensionsConfigured = true;
      if (value.trim() === 'none') {
        extensions.length = 0;
      } else {
        const parts = value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean);
        if (!parts.length || parts.some((p) => !VALID_EXTENSIONS.has(p)))
          throw new TypeError(`Invalid --extensions value: ${value}`);
        extensions.push(...(parts as BrowserMcpExtension[]));
      }
    } else if (Object.hasOwn(OPTION_STRINGS, option)) options[OPTION_STRINGS[option]!] = value;
    else if (option === '--state-key-env' && ENV_NAME_RE.test(value)) {
      const key = process.env[value];
      if (!key) throw new TypeError(`Set ${value} to the passphrase of the state directory`);
      options.stateKey = key;
    } else if (option === '--endpoint') endpoint = value;
    else if (option === '--mcp-transport' && ['stdio', 'http', 'socket'].includes(value))
      transport = value as ParsedServerCliOptions['transport'];
    else if (option === '--socket-path') socketPath = value;
    else if (option === '--port' && /^\d+$/.test(value) && Number(value) <= 65535)
      port = Number(value);
    else if (option === '--max-sessions-per-lease' && /^[1-9]\d*$/.test(value))
      maxSessionsPerLease = Number(value);
    else if (option === '--session-idle-ms' && /^[1-9]\d*$/.test(value))
      sessionIdleMs = Number(value);
    else if (option === '--token-env' && ENV_NAME_RE.test(value)) tokenEnv = value;
    else if (Object.hasOwn(LIMITS, option) && /^\d+$/.test(value))
      Object.assign(limits, { [LIMITS[option]!]: Number(value) });
    else throw new TypeError(`Unknown option or invalid value: ${option}`);
  }
  if (launch.virtualDisplay && launch.headless === true)
    throw new TypeError('--virtual-display requires headful mode; do not combine with --headless');
  if (disabled.length) options.disabledTools = disabled;
  if (extensionsConfigured) options.extensions = [...new Set(extensions)];
  if (endpoint) {
    if (args.some((v) => LAUNCH_ONLY.includes(v)))
      throw new TypeError('--endpoint cannot be combined with launch options');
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
  if (args.includes('--port') && transport !== 'http')
    throw new TypeError('--port requires --mcp-transport http');
  if (maxSessionsPerLease !== undefined && transport !== 'http')
    throw new TypeError('--max-sessions-per-lease requires --mcp-transport http');
  if (sessionIdleMs !== undefined && transport !== 'http')
    throw new TypeError('--session-idle-ms requires --mcp-transport http');
  if (args.includes('--socket-path') && transport !== 'socket')
    throw new TypeError('--socket-path requires --mcp-transport socket');
  if (options.remoteHandoff && transport !== 'http')
    throw new TypeError('--remote-handoff requires --mcp-transport http');
  resolveToolsetPolicy(options);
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

const HELP = `stealthcdp ${PACKAGE.version} — MCP browser server (${MCP_SUPPORTED_VERSIONS.join(', ')}) & CLI

Server mode (when invoked without a subcommand):
  --mcp-transport stdio|http|socket   stdio (default), http (/mcp), or socket (local IPC)
  --port N                            HTTP port (default 3100)
  --max-sessions-per-lease N          max 2025-era HTTP MCP sessions per lease (default 16)
  --session-idle-ms MS                idle timeout for 2025-era HTTP MCP sessions (default 300000)
  --socket-path PATH                  socket path (default: per-user location)
  --token-env NAME                    env var holding a >=32 character token (http/socket)
  --headful | --headless              default headful
  --virtual-display                   run headful Chrome on its own Xvfb server (Linux)
  --browser-transport pipe|websocket  CDP transport (default pipe)
  --executable PATH                   Chrome/Chromium/Edge binary
  --user-data-dir PATH                persistent profile
  --endpoint URL                      connect to a running browser instead of launching
  --expose-existing-tabs              with --endpoint, also expose pre-existing tabs
  --proxy URL                         upstream proxy
  --user-agent UA | --lang LOCALE | --window-size WxH | --preset agent|default
  --input-policy instant|human        default per-tab input policy
  --input-activate-tab auto|never     bring tab to front before managed input (default auto; use never for silent background interaction)
  --toolset agent|inspect             MCP toolset (default agent; read-only defaults to inspect)
  --extensions NAME[,NAME]|none       agent extensions (default: downloads,evaluate,handoff; opt-in: run_script,network,console,admin; use "none" for core 10 only)
  --read-only                         strictly read-only (defaults to inspect toolset)
  --disable-tool NAME[,NAME]          omit specific tools
  --upload-dir DIR | --download-dir DIR (default ~/Downloads/stealthcdp for launched browsers) | --no-download-dir
  --script-dir DIR                    sandboxed directory for whitelisted .js/.mjs scripts
  --state-dir DIR | --state-key-env NAME
  --remote-handoff | --remote-handoff-link-in-result | --allow-handoff
  --allow-network-body | --allow-console-runtime
  --max-browsers N --contexts-per-browser N --max-leases N --lease-idle-ms N
  --queue-limit N --operation-timeout MS

CLI thin-client subcommands (talks to local socket daemon, zero tool-schema tokens):
  stealthcdp open [url] [--background] [--snap|--diff]  open a tab (auto-starts local daemon if needed)
  stealthcdp goto <url> [--reload] [--snap|--diff]  navigate active or --tab <t1> tab
  stealthcdp back | forward | reload | tabs [--filter <pat>] [--verbose] | close <tabId>|--tab <id>|browser|--all
  stealthcdp snap [--full|--viewport|--diff] [--since sN] [--exclude-disabled] [--exclude-readonly] [--root e12] [--frame f2] [--limit N] [--offset N]
  stealthcdp find <css> | --text <t> | --role <r> [--name <n>] [--frame f2|--all-frames] [--limit N]
  stealthcdp read <ref...>               batch-read live values/states of 1-20 refs
  stealthcdp wait [css] [--ms N] [--frame f2] [--ref e12] [--text <t>] [--text-gone <t>] [--url <pat>] [--load-state <s>] [--state <s>]
  stealthcdp shot [file.png] [--ref e12] [--full-page] [--marks interactive|all]
  stealthcdp click <ref|x,y> | fill <ref> <text> [--submit] | type [ref] <text>
  stealthcdp press <key> | select <ref> <val...> | check <ref> [--uncheck]
  stealthcdp hover <ref|x,y> | drag <from> <to> | scroll [up|down|top|bottom]
  stealthcdp dialog <accept|dismiss> [prompt] | batch '<jsonSteps>'|--stdin [--snap|--diff]
  stealthcdp eval ['<js>'] [--script-file <f> (requires --script-dir)] [--save-as <name>] [--overwrite] [--arg <json>] [--main]
  stealthcdp downloads [list|wait|get] [--after N] [--filter <pat>] [--id <id>]
  stealthcdp net [start|stop|read|clear|body] [--filter <pat>] [--errors] [--limit N] [--request-id <id>]
  stealthcdp console [start|stop|read|clear] [--filter <pat>] [--errors] [--limit N] [--runtime]
  stealthcdp daemon start|stop|status`;

export async function main(args: string[]): Promise<void> {
  const first = args[0];
  const isSubcommand = first !== undefined && CLI_SUBCOMMANDS.has(first);
  const nestedHelpCommands = new Set(['daemon', 'downloads', 'net', 'console']);
  if (
    (!isSubcommand && (args.includes('--help') || args.includes('-h'))) ||
    (isSubcommand && args.length === 2 && (args[1] === '--help' || args[1] === '-h')) ||
    (isSubcommand &&
      nestedHelpCommands.has(first) &&
      args.length === 3 &&
      (args[2] === '--help' || args[2] === '-h'))
  ) {
    console.error(HELP);
    return;
  }
  if (!isSubcommand && (args.includes('--version') || args.includes('-v'))) {
    console.log(PACKAGE.version);
    return;
  }

  if (isSubcommand) {
    const out = await runCliSubcommand(args);
    if (out.stdout) console.log(out.stdout);
    if (out.stderr) console.error(out.stderr);
    if (out.exitCode !== 0) process.exitCode = out.exitCode;
    return;
  }

  const serverArgs = args[0] === 'mcp' || args[0] === 'serve' ? args.slice(1) : args;
  const options = parseServerArgs(serverArgs);
  const token = process.env[options.tokenEnv];
  if (options.transport !== 'stdio' && (!token || token.length < 32))
    throw new TypeError(
      `Set ${options.tokenEnv} to a local bearer secret of at least 32 characters`,
    );
  const onError = (error: Error) => console.error('[stealthcdp]', error.message);
  let handle: { close(): Promise<void> } | undefined;
  let closing = false;
  const close = () => {
    if (closing || !handle) return;
    closing = true;
    void handle.close().catch((error: unknown) => {
      console.error('[stealthcdp]', error);
      process.exitCode = 1;
    });
  };
  const logListening = (label: string, target: string) => {
    const downloadNote = options.browser.downloadDir
      ? `; downloads -> ${options.browser.downloadDir}`
      : '';
    console.error(
      `[stealthcdp] Local ${label} listening at ${target} (MCP ${MCP_PROTOCOL_VERSION} + 2025-*); token read from ${options.tokenEnv}${downloadNote}`,
    );
  };
  if (options.transport === 'socket') {
    const server = await startBrowserMcpSocketServer({
      tokens: { [token!]: 'local-operator' },
      browser: options.browser,
      path: options.socketPath,
      onError,
      onShutdown: close,
    });
    logListening('socket', server.path);
    handle = server;
  } else if (options.transport === 'http') {
    const server = await startBrowserMcpHttpServer({
      tokens: { [token!]: 'local-operator' },
      browser: options.browser,
      port: options.port,
      ...(options.maxSessionsPerLease !== undefined
        ? { maxSessionsPerLease: options.maxSessionsPerLease }
        : {}),
      ...(options.sessionIdleMs !== undefined ? { sessionIdleMs: options.sessionIdleMs } : {}),
      onError,
      onShutdown: close,
    });
    logListening('HTTP', `${server.url}/mcp`);
    handle = server;
  } else {
    handle = serveBrowserMcpStdio(options.browser, undefined, onError);
  }
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

function isInvokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  let resolvedSelf = selfPath;
  let resolvedEntry = resolve(entry);
  try {
    resolvedSelf = realpathSync(selfPath);
  } catch {}
  try {
    resolvedEntry = realpathSync(entry);
  } catch {}
  return process.platform === 'win32'
    ? resolvedSelf.toLowerCase() === resolvedEntry.toLowerCase()
    : resolvedSelf === resolvedEntry;
}

if (isInvokedDirectly()) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
