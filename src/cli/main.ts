#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS, PACKAGE } from '../version.ts';
import { parseServerArgs, SERVER_VALUE_FLAGS } from '../daemon/server-args.ts';
import {
  CLI_SUBCOMMANDS,
  COMMAND_SPECS,
  formatCliSummaryHelp,
  formatCommandHelp,
  runCliSubcommand,
} from './index.ts';

export const SERVER_HELP = `stealthcdp ${PACKAGE.version} — MCP browser server (${MCP_SUPPORTED_VERSIONS.join(', ')}) & CLI

Server mode (when invoked without a subcommand, or via "mcp" / "serve"):
  --mcp-transport stdio|http|socket   stdio (default), http (/mcp), or socket (local IPC)
  --http                              shorthand for --mcp-transport http
  --port N                            HTTP port (default 3100)
  --max-sessions-per-lease N          max 2025-era HTTP MCP sessions per lease (default 16)
  --session-idle-ms MS                idle timeout for 2025-era HTTP MCP sessions (default: leaseIdleMs, 1800000)
  --socket-path PATH                  socket path (default: per-user location)
  --token-env NAME                    env var holding a >=32 character token (http/socket)
  --headful | --headless              default headful
  --virtual-display                   run headful Chrome on its own Xvfb server (Linux)
  --browser-transport pipe|websocket  CDP transport (default pipe; alias: --transport)
  --executable PATH                   Chrome/Chromium/Edge binary
  --user-data-dir PATH                persistent profile
  --endpoint URL                      connect to a running browser instead of launching
  --expose-existing-tabs              with --endpoint, also expose pre-existing tabs
  --proxy URL                         upstream proxy
  --user-agent UA | --lang LOCALE | --window-size WxH | --preset agent|default
  --input-policy instant|human        default per-tab input policy (alias: --input-mode)
  --input-activate-tab auto|never     bring tab to front before managed input (default auto; use never for silent background interaction)
  --toolset agent|inspect             MCP toolset (default agent; read-only defaults to inspect)
  --extensions NAME[,NAME]|none       agent extensions (default: downloads,evaluate,handoff; opt-in: fetch,run_script,network,console,admin; use "none" for core 10 only)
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

const HELP_FLAGS = new Set(['--help', '-h']);
const VERSION_FLAGS = new Set(['--version', '-v']);
const SUBCOMMAND_VALUE_FLAGS = new Map<string, ReadonlySet<string>>(
  COMMAND_SPECS.map((spec) => [
    spec.name,
    spec.name === 'daemon'
      ? SERVER_VALUE_FLAGS
      : new Set([...spec.valueFlags, ...(spec.multiValueFlags ?? [])]),
  ]),
);

function hasTopLevelFlag(
  args: readonly string[],
  names: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (names.has(arg)) return true;
    // Skip values of known `--flag value` pairs so e.g. `--user-agent -v` does not trigger --version.
    if (
      arg.startsWith('--') &&
      !arg.includes('=') &&
      valueFlags.has(arg) &&
      args[i + 1] !== undefined &&
      !args[i + 1]!.startsWith('--')
    ) {
      const next = args[i + 1]!;
      if (next === '-h' || next === '-v') i++;
    }
  }
  return false;
}

export async function main(args: string[]): Promise<void> {
  const first = args[0];
  const isSubcommand = first !== undefined && CLI_SUBCOMMANDS.has(first);
  if (!isSubcommand && hasTopLevelFlag(args, HELP_FLAGS, SERVER_VALUE_FLAGS)) {
    console.log(SERVER_HELP);
    return;
  }
  if (
    isSubcommand &&
    hasTopLevelFlag(args.slice(1), HELP_FLAGS, SUBCOMMAND_VALUE_FLAGS.get(first)!)
  ) {
    console.log(formatCommandHelp(first));
    return;
  }
  if (!isSubcommand && hasTopLevelFlag(args, VERSION_FLAGS, SERVER_VALUE_FLAGS)) {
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
  let shutdownRequested = false;
  const close = () => {
    if (closing) return;
    if (!handle) {
      shutdownRequested = true;
      return;
    }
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
    const { startBrowserMcpSocketServer } = await import('../mcp/socket.ts');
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
    const { startBrowserMcpHttpServer } = await import('../mcp/http.ts');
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
    const { serveBrowserMcpStdio } = await import('../mcp/server.ts');
    handle = serveBrowserMcpStdio(options.browser, undefined, onError);
  }
  if (shutdownRequested) {
    close();
    return;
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
