#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveBrowserMcpStdio } from './server.ts';
import { startBrowserMcpHttpServer } from './http.ts';
import { startBrowserMcpSocketServer } from './socket.ts';
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS } from './protocol.ts';
import { PACKAGE } from '../version.ts';
import { parseServerArgs } from '../cli/server-args.ts';
import {
  CLI_SUBCOMMANDS,
  formatCliSummaryHelp,
  formatCommandHelp,
  runCliSubcommand,
} from '../cli/index.ts';

const HELP = `stealthcdp ${PACKAGE.version} — MCP browser server (${MCP_SUPPORTED_VERSIONS.join(', ')}) & CLI

Server mode (when invoked without a subcommand):
  --mcp-transport stdio|http|socket   stdio (default), http (/mcp), or socket (local IPC)
  --port N                            HTTP port (default 3100)
  --max-sessions-per-lease N          max 2025-era HTTP MCP sessions per lease (default 16)
  --session-idle-ms MS                idle timeout for 2025-era HTTP MCP sessions (default: leaseIdleMs, 1800000)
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
  --max-concurrent-tabs N (default 4; 1 for single-tab serial) --queue-limit N --operation-timeout MS

${formatCliSummaryHelp()}`;

function hasHelpFlagBeforeDashDash(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

export async function main(args: string[]): Promise<void> {
  const first = args[0];
  const isRemovedSubcommand = first === 'batch';
  const isSubcommand = first !== undefined && CLI_SUBCOMMANDS.has(first);
  if (isRemovedSubcommand) {
    await runCliSubcommand(args);
    return;
  }
  if (!isSubcommand && hasHelpFlagBeforeDashDash(args)) {
    console.log(HELP);
    return;
  }
  if (isSubcommand && hasHelpFlagBeforeDashDash(args.slice(1))) {
    console.log(formatCommandHelp(first));
    return;
  }
  if (!isSubcommand && (args.includes('--version') || args.includes('-v'))) {
    console.log(PACKAGE.version);
    return;
  }

  if (isSubcommand) {
    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error('Interrupted (SIGINT)'));
    process.once('SIGINT', onSigint);
    try {
      const out = await runCliSubcommand(args, undefined, process.stdin, controller.signal);
      if (out.stdout) console.log(out.stdout);
      if (out.stderr) console.error(out.stderr);
      if (out.exitCode !== 0) process.exitCode = out.exitCode;
      return;
    } finally {
      process.off('SIGINT', onSigint);
    }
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
  const logListening = (label: string, target: string, extra = '') => {
    const downloadNote = options.browser.downloadDir
      ? `; downloads -> ${options.browser.downloadDir}`
      : '';
    console.error(
      `[stealthcdp] Local ${label} listening at ${target} (MCP ${MCP_PROTOCOL_VERSION} + 2025-*); token read from ${options.tokenEnv}${extra}${downloadNote}`,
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
    const { leaseIdleMs, sessionIdleMs, sessionIdleSource, maxSessionsPerLease } = server.limits;
    logListening(
      'HTTP',
      `${server.url}/mcp`,
      `; leaseIdleMs=${leaseIdleMs}ms, sessionIdleMs=${sessionIdleMs}ms (${sessionIdleSource}), maxSessionsPerLease=${maxSessionsPerLease}`,
    );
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
