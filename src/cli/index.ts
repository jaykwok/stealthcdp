import { executeCliCommand } from './client.ts';
import {
  buildCliPlan,
  CLI_SUBCOMMANDS,
  COMMAND_SPECS,
  formatCliSummaryHelp,
  formatCommandHelp,
} from './commands.ts';
import type { CliConnectionOverride, CliOutput } from './daemon.ts';
import type { CliStdin } from './parse.ts';

export {
  buildCliPlan,
  CLI_SUBCOMMANDS,
  COMMAND_SPECS,
  formatCliSummaryHelp,
  formatCommandHelp,
  type CliConnectionOverride,
  type CliOutput,
};

/**
 * Executes a thin-client CLI subcommand over the authenticated local socket MCP transport.
 * Pass `connection`, optional `stdin`, and optional `signal` in unit tests to run against
 * an in-process `startBrowserMcpSocketServer`.
 */
export async function runCliSubcommand(
  rawArgs: readonly string[],
  connection?: CliConnectionOverride,
  stdin: CliStdin = process.stdin,
  signal?: AbortSignal,
): Promise<CliOutput> {
  const built = await buildCliPlan(rawArgs, stdin, connection, signal);
  return executeCliCommand(built, connection, signal);
}
