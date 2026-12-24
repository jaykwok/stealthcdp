import { positiveMs } from '../../mcp/auth.ts';
import { CONN_BOOL, CONN_VALUE } from '../flags/connection.ts';
import { isPlainObject, readJsonInput, takeBoolFlag, takeStringFlag } from '../parse.ts';
import type { ChainStepPlan, CommandDefinition } from '../types.ts';

const MAX_CHAIN_STEPS = 20;

function parseChainSteps(rawSteps: unknown): ChainStepPlan[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new TypeError('stealthcdp chain requires a non-empty array of 1-20 steps');
  }
  if (rawSteps.length > MAX_CHAIN_STEPS) {
    throw new RangeError(`stealthcdp chain supports at most ${MAX_CHAIN_STEPS} steps`);
  }
  const steps: ChainStepPlan[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const item = rawSteps[i];
    if (!isPlainObject(item)) {
      throw new TypeError(
        `Chain step ${i} must be a JSON object { "tool": "...", "args"?: {...} }`,
      );
    }
    for (const key of Object.keys(item)) {
      if (key !== 'tool' && key !== 'args') {
        throw new TypeError(`Unrecognized key "${key}" in chain step ${i}`);
      }
    }
    if (typeof item.tool !== 'string' || !item.tool.trim()) {
      throw new TypeError(`Chain step ${i} requires a non-empty string "tool"`);
    }
    const tool = item.tool.trim();
    if (tool === 'browser_handoff') {
      throw new Error(
        'Tool "browser_handoff" requires an interactive MCP client supporting elicitation (or HTTP remote handoff) and cannot be completed by the local CLI.',
      );
    }
    let args: Record<string, unknown> = {};
    if (item.args !== undefined) {
      if (!isPlainObject(item.args)) {
        throw new TypeError(`Chain step ${i} "args" must be a JSON object`);
      }
      args = item.args;
    }
    steps.push({ tool, args });
  }
  return steps;
}

export const PROTOCOL_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'tools',
      group: 'protocol',
      summary:
        'List MCP tools exposed by the connected daemon/server (compact, without full schemas)',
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
      summary: 'Show the full description and JSON input schema of one exposed MCP tool',
      usage: 'stealthcdp describe <toolName> [--json]',
      examples: [
        ['describe', 'browser_act'],
        ['describe', 'browser_admin', '--json'],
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
      summary: 'Invoke any exposed MCP tool directly with a verbatim JSON arguments object',
      usage: 'stealthcdp call <toolName> [<jsonObject> | --stdin | --file <path>] [--json]',
      options: [
        '--stdin | --file <path>       read JSON arguments object (omit input to pass {})',
        '--lease / --socket-path / --token-env / --json  connection and output options only',
      ],
      notes: [
        'Passes the JSON object verbatim as tool arguments (no CLI business flags such as --tab or --timeout).',
        'Supports all exposed tools including browser_admin sub-commands.',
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
      name: 'chain',
      group: 'protocol',
      summary:
        'Execute 1-20 MCP tool calls sequentially over a single daemon socket connection (fail-fast)',
      usage:
        'stealthcdp chain (<jsonSteps> | --stdin | --file <path>) [--timeout <ms>] [--continue-on-interrupted] [--json]',
      options: [
        '--stdin | --file <path>       read JSON array [{tool,args?}] or {steps,stepTimeout?,stopOnInterrupted?}',
        '--continue-on-interrupted     do not stop early when a step reports expectation:"interrupted", interruptedByDialog:true, stoppedEarly:true, pending steps, wait matched:false, or an unguarded dialog/tabClosed',
        '--lease / --socket-path / --token-env / --json  connection and output options',
      ],
      notes: [
        'Reuses one local socket MCP connection across steps without extending browser_act.',
        'Set either --timeout or JSON stepTimeout as the default for each tool that accepts timeout. Explicit args.timeout wins. The daemon operation limit still applies.',
        'Stops fail-fast on tool errors, dialog/tabClosed interruptions, pending act steps, unmet wait results, or stoppedEarly batches unless --continue-on-interrupted is set.',
      ],
      examples: [
        [
          'chain',
          '[{"tool":"browser_tabs"},{"tool":"browser_snapshot"}]',
          '--timeout',
          '15000',
          '--json',
        ],
      ],
      boolFlags: [...CONN_BOOL, '--stdin', '--continue-on-interrupted'],
      valueFlags: [...CONN_VALUE, '--file', '--timeout'],
    },
    async build(ctx) {
      const fromStdin = takeBoolFlag(ctx.flags, '--stdin') === true;
      const filePath = takeStringFlag(ctx.flags, '--file');
      const continueOnInterrupted = takeBoolFlag(ctx.flags, '--continue-on-interrupted');
      let stepTimeout =
        ctx.timeout === undefined ? undefined : positiveMs(ctx.timeout, '--timeout');
      ctx.assertMaxPositionals(1, 'stealthcdp chain (<jsonSteps> | --stdin | --file <path>)');
      ctx.assertNoRemainingFlags('chain');
      const parsed = await readJsonInput({
        inline: ctx.positionals[0],
        fromStdin,
        filePath,
        stdin: ctx.stdin,
        label: 'chain',
        required: true,
        signal: ctx.signal,
      });
      let rawSteps: unknown;
      let stopOnInterrupted = true;
      if (Array.isArray(parsed)) {
        rawSteps = parsed;
      } else if (isPlainObject(parsed)) {
        for (const key of Object.keys(parsed)) {
          if (key !== 'steps' && key !== 'stopOnInterrupted' && key !== 'stepTimeout') {
            throw new TypeError(`Unrecognized key "${key}" in stealthcdp chain payload`);
          }
        }
        rawSteps = parsed.steps;
        if (parsed.stepTimeout !== undefined) {
          if (stepTimeout !== undefined) {
            throw new TypeError(
              'Conflict in stealthcdp chain: --timeout cannot be combined with JSON field "stepTimeout"',
            );
          }
          if (typeof parsed.stepTimeout !== 'number') {
            throw new TypeError('stealthcdp chain "stepTimeout" must be a positive integer');
          }
          stepTimeout = positiveMs(parsed.stepTimeout, 'stepTimeout');
        }
        if (parsed.stopOnInterrupted !== undefined) {
          if (typeof parsed.stopOnInterrupted !== 'boolean') {
            throw new TypeError('stealthcdp chain "stopOnInterrupted" must be a boolean');
          }
          if (continueOnInterrupted !== undefined) {
            throw new TypeError(
              'Conflict in stealthcdp chain: --continue-on-interrupted cannot be combined with JSON field "stopOnInterrupted"',
            );
          }
          stopOnInterrupted = parsed.stopOnInterrupted;
        }
      } else {
        throw new TypeError(
          'stealthcdp chain expects a JSON array of steps or an object { "steps": [...] }',
        );
      }
      if (continueOnInterrupted !== undefined) {
        stopOnInterrupted = !continueOnInterrupted;
      }
      const steps = parseChainSteps(rawSteps);
      return {
        kind: 'chain',
        steps,
        stopOnInterrupted,
        ...(stepTimeout !== undefined ? { stepTimeout } : {}),
      };
    },
  },
  {
    spec: {
      name: 'resource',
      group: 'protocol',
      summary:
        'List MCP resources/templates or read a resource URI (e.g. non-advancing tab snapshot)',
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
      summary: 'Start, stop, or inspect the background local socket MCP daemon',
      usage: 'stealthcdp daemon start [serverFlags...] | stop | status',
      notes: [
        'Starting with explicit server flags refuses to reuse an already-running daemon; run "stealthcdp daemon stop" first or set STEALTHCDP_CLI_STATE.',
        'Set STEALTHCDP_DAEMON_MODE=existing (optionally paired with STEALTHCDP_CLI_STATE) to make subcommands fail fast instead of auto-starting a default daemon.',
        'To enable whitelisted script execution: stealthcdp daemon start --script-dir ./scripts --extensions run_script',
      ],
      examples: [
        ['daemon', 'status'],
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
