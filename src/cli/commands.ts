import type { CliConnectionOverride } from './daemon.ts';
import { INTERACTION_COMMANDS } from './commands/interaction.ts';
import { NAVIGATION_COMMANDS } from './commands/navigation.ts';
import { OBSERVATION_COMMANDS } from './commands/observation.ts';
import { PROTOCOL_COMMANDS } from './commands/protocol.ts';
import { SCRIPT_COMMANDS } from './commands/scripts.ts';
import { TELEMETRY_COMMANDS } from './commands/telemetry.ts';
import { takeConnectionFlags } from './flags/connection.ts';
import { parseArgv, type CliStdin } from './parse.ts';
import type {
  BuiltCliCommand,
  ChainStepPlan,
  CliPlan,
  CommandContext,
  CommandDefinition,
  CommandHelpSpec,
} from './types.ts';

export type { BuiltCliCommand, ChainStepPlan, CliPlan, CommandHelpSpec };

const ALL_COMMANDS: readonly CommandDefinition[] = [
  ...NAVIGATION_COMMANDS,
  ...OBSERVATION_COMMANDS,
  ...INTERACTION_COMMANDS,
  ...SCRIPT_COMMANDS,
  ...TELEMETRY_COMMANDS,
  ...PROTOCOL_COMMANDS,
];

export const COMMAND_SPECS: readonly CommandHelpSpec[] = ALL_COMMANDS.map((def) => def.spec);

const DEF_BY_NAME = new Map<string, CommandDefinition>(
  ALL_COMMANDS.map((def) => [def.spec.name, def]),
);
const SPEC_BY_NAME = new Map<string, CommandHelpSpec>(
  COMMAND_SPECS.map((spec) => [spec.name, spec]),
);

export const CLI_SUBCOMMANDS = new Set<string>(COMMAND_SPECS.map((spec) => spec.name));

const ALL_KNOWN_BOOL_FLAGS = new Set<string>(COMMAND_SPECS.flatMap((spec) => spec.boolFlags));
const ALL_KNOWN_VALUE_FLAGS = new Set<string>(COMMAND_SPECS.flatMap((spec) => spec.valueFlags));
const ALL_KNOWN_MULTI_FLAGS = new Set<string>(
  COMMAND_SPECS.flatMap((spec) => spec.multiValueFlags ?? []),
);

function quoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function formatCommandHelp(cmd: string): string {
  const spec = SPEC_BY_NAME.get(cmd);
  if (!spec) return formatCliSummaryHelp();
  const lines: string[] = [
    `stealthcdp ${spec.name} — ${spec.summary}`,
    '',
    `Usage:`,
    `  ${spec.usage}`,
  ];
  if (spec.options?.length) {
    lines.push('', 'Options:');
    for (const opt of spec.options) lines.push(`  ${opt}`);
  }
  if (spec.name !== 'daemon') {
    lines.push('', 'Global CLI options:');
    if (spec.valueFlags.includes('--tab')) {
      lines.push('  --tab <tabId>               target tab alias (e.g. t1)');
    }
    if (spec.valueFlags.includes('--timeout')) {
      lines.push('  --timeout <ms>              per-call timeout in milliseconds');
    }
    lines.push(
      '  --lease <id>                browser lease name/id (default cli)',
      '  --socket-path <path>        connect to an explicit local socket instead of auto-daemon',
      '  --token-env <NAME>          env var holding socket bearer token (default STEALTHCDP_MCP_TOKEN)',
      '  --json                      output structured JSON result',
    );
  }
  if (spec.notes?.length) {
    lines.push('', 'Notes:');
    for (const note of spec.notes) lines.push(`  ${note}`);
  }
  if (spec.examples.length) {
    lines.push('', 'Examples:');
    for (const example of spec.examples) {
      lines.push(`  stealthcdp ${example.map(quoteArg).join(' ')}`);
    }
  }
  return lines.join('\n');
}

const GROUP_LABELS: ReadonlyArray<readonly [CommandHelpSpec['group'], string]> = [
  ['navigation', 'Navigation: '],
  ['observation', 'Observe:    '],
  ['interaction', 'Interact:   '],
  ['scripts', 'Scripts:    '],
  ['telemetry', 'Telemetry:  '],
  ['protocol', 'MCP Direct: '],
  ['daemon', 'Daemon:     '],
];

export function formatCliSummaryHelp(): string {
  const lines = [
    'CLI thin-client subcommands (talks to local socket daemon, zero tool-schema tokens):',
    '  Run "stealthcdp <command> --help" for detailed options and examples.',
  ];
  for (const [group, label] of GROUP_LABELS) {
    const names = COMMAND_SPECS.filter((spec) => spec.group === group).map((spec) => spec.name);
    if (names.length) lines.push(`  ${label} ${names.join(' | ')}`);
  }
  lines.push('  Env:         STEALTHCDP_DAEMON_MODE=auto|existing, STEALTHCDP_CLI_STATE=<path>');
  return lines.join('\n');
}

export async function buildCliPlan(
  rawArgs: readonly string[],
  stdin: CliStdin,
  connection?: CliConnectionOverride,
  signal?: AbortSignal,
): Promise<BuiltCliCommand> {
  const cmd = rawArgs[0]!;
  const rest = rawArgs.slice(1);
  const def = DEF_BY_NAME.get(cmd);
  if (!def) {
    throw new TypeError(`Unknown CLI subcommand: ${cmd}`);
  }

  if (cmd === 'daemon') {
    return {
      plan: { kind: 'daemon', rest },
      connection: {
        leaseId: connection?.leaseId ?? 'cli',
        socketPath: connection?.path,
        tokenEnv: 'STEALTHCDP_MCP_TOKEN',
      },
      jsonOut: false,
    };
  }

  const { flags, multiFlags, positionals } = parseArgv(rest, {
    boolFlags: new Set(def.spec.boolFlags),
    valueFlags: new Set(def.spec.valueFlags),
    ...(def.spec.multiValueFlags?.length
      ? { multiValueFlags: new Set(def.spec.multiValueFlags) }
      : {}),
    knownBoolFlags: ALL_KNOWN_BOOL_FLAGS,
    knownValueFlags: ALL_KNOWN_VALUE_FLAGS,
    knownMultiValueFlags: ALL_KNOWN_MULTI_FLAGS,
    commandLabel: cmd,
  });

  const { connection: connFlags, jsonOut, tabId, timeout } = takeConnectionFlags(flags, connection);

  const ctx: CommandContext = {
    cmd,
    flags,
    multiFlags,
    positionals,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    stdin,
    ...(signal !== undefined ? { signal } : {}),
    assertMaxPositionals(max: number, usage: string): void {
      if (positionals.length > max) {
        throw new TypeError(`Unexpected extra argument(s) in stealthcdp ${cmd}; usage: ${usage}`);
      }
    },
    assertNoRemainingFlags(label = cmd): void {
      if (flags.size > 0) {
        throw new TypeError(
          `Option ${[...flags.keys()][0]} is not supported by stealthcdp ${label}`,
        );
      }
      if (multiFlags.size > 0) {
        throw new TypeError(
          `Option ${[...multiFlags.keys()][0]} is not supported by stealthcdp ${label}`,
        );
      }
    },
  };

  const plan = await def.build(ctx);
  return { plan, connection: connFlags, jsonOut };
}
