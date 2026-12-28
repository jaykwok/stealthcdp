import { CONN_BOOL, CONN_VALUE } from '../flags/connection.ts';
import { isPlainObject, readJsonInput, takeBoolFlag, takeStringFlag } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

export const PROTOCOL_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'tools',
      group: 'protocol',
      summary:
        'List operations/tools exposed by the connected daemon (compact, without full schemas)',
      usage: 'stealthcdp tools [--json]',
      examples: [['tools'], ['tools', '--json']],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(0, 'stealthcdp tools [--json]');
      ctx.assertNoRemainingFlags();
      return { kind: 'tools' };
    },
  },
  {
    spec: {
      name: 'describe',
      group: 'protocol',
      summary: 'Show the full description and JSON input schema of one exposed operation/tool',
      usage: 'stealthcdp describe <toolName> [--json]',
      examples: [
        ['describe', 'browser_act'],
        ['describe', 'browser_fetch', '--json'],
      ],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE],
    },
    build(ctx) {
      if (ctx.positionals.length !== 1) {
        throw new TypeError('Usage: stealthcdp describe <toolName>');
      }
      ctx.assertNoRemainingFlags();
      return { kind: 'describe', toolName: ctx.positionals[0]! };
    },
  },
  {
    spec: {
      name: 'call',
      group: 'protocol',
      summary: 'Invoke any exposed daemon operation directly with a verbatim JSON arguments object',
      usage: 'stealthcdp call <toolName> [<jsonObject> | --stdin | --file <path>] [--json]',
      options: [
        '--stdin | --file <path>       read JSON arguments object (omit input to pass {})',
        '--lease-id / --socket-path / --token-env / --json  connection and output options only',
      ],
      notes: [
        'Passes the JSON object verbatim as operation arguments (no CLI business flags such as --tab-id or --timeout).',
        'Supports all exposed tools including browser_admin sub-commands and browser_fetch.',
        'For multi-step or concurrent orchestration, use the typed long-lived client API ("stealthcdp/client").',
      ],
      examples: [
        ['call', 'browser_tabs', '--json'],
        [
          'call',
          'browser_admin',
          '{"command":{"action":"input_policy_get","tabId":"t1"},"timeout":5000}',
        ],
      ],
      boolFlags: [...CONN_BOOL, '--stdin'],
      valueFlags: [...CONN_VALUE, '--file'],
    },
    async build(ctx) {
      const fromStdin = takeBoolFlag(ctx.flags, '--stdin') === true;
      const filePath = takeStringFlag(ctx.flags, '--file');
      ctx.assertNoRemainingFlags('call');
      if (ctx.positionals.length === 0 || ctx.positionals.length > 2) {
        throw new TypeError(
          'Usage: stealthcdp call <toolName> [<jsonObject> | --stdin | --file <path>]',
        );
      }
      const toolName = ctx.positionals[0]!;
      const parsed = await readJsonInput({
        inline: ctx.positionals[1],
        fromStdin,
        filePath,
        stdin: ctx.stdin,
        label: 'call',
        required: false,
        signal: ctx.signal,
      });
      let toolArgs: Record<string, unknown>;
      if (parsed === undefined) {
        toolArgs = {};
      } else if (!isPlainObject(parsed)) {
        throw new TypeError('stealthcdp call expects a JSON object of tool arguments');
      } else {
        toolArgs = parsed;
      }
      return { kind: 'tool', toolName, toolArgs, sourceCommand: 'call' };
    },
  },
  {
    spec: {
      name: 'resource',
      group: 'protocol',
      summary:
        'List browser resources/templates or read a resource URI (e.g. non-advancing tab snapshot)',
      usage: 'stealthcdp resource [list | read <uri>] [--json]',
      examples: [
        ['resource', 'list'],
        ['resource', 'read', 'browser://state'],
        ['resource', 'read', 'browser://tabs/t1/snapshot'],
      ],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE],
    },
    build(ctx) {
      const sub = ctx.positionals[0] ?? 'list';
      ctx.assertNoRemainingFlags();
      if (sub === 'list') {
        if (ctx.positionals.length > 1) {
          throw new TypeError('Usage: stealthcdp resource list');
        }
        return { kind: 'resource_list' };
      }
      if (sub === 'read') {
        if (ctx.positionals.length !== 2) {
          throw new TypeError('Usage: stealthcdp resource read <uri>');
        }
        return { kind: 'resource_read', uri: ctx.positionals[1]! };
      }
      throw new TypeError(`Usage: stealthcdp resource [list | read <uri>] (got: ${sub})`);
    },
  },
  {
    spec: {
      name: 'daemon',
      group: 'daemon',
      summary: 'Start, idempotently ensure, stop, or inspect the local socket daemon',
      usage:
        'stealthcdp daemon start [serverFlags...] | ensure [serverFlags...] [--restart-on-mismatch] | stop | status [--json]',
      notes: [
        'status reports running state, pid, socket path, statePath, version, and effective redacted runtime config.',
        'ensure reuses an existing daemon when effective config matches, reports exact diff (exit 1) on mismatch, or restarts cleanly with --restart-on-mismatch.',
        'Starting with explicit server flags via "start" refuses to reuse an already-running daemon; use "daemon ensure" for idempotent startup.',
        'Set STEALTHCDP_DAEMON_MODE=existing (optionally paired with STEALTHCDP_CLI_STATE) to make subcommands fail fast instead of auto-starting a default daemon.',
      ],
      examples: [
        ['daemon', 'status'],
        ['daemon', 'ensure', '--max-concurrent-tabs', '8'],
        ['daemon', 'start'],
        ['daemon', 'stop'],
      ],
      boolFlags: [],
      valueFlags: [],
    },
    build() {
      // Handled directly before argv parsing in buildCliPlan.
      return { kind: 'daemon', rest: [] };
    },
  },
];
