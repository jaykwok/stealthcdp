import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import { pickFlags } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

export const TELEMETRY_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'downloads',
      group: 'telemetry',
      summary: 'List, wait for, or inspect downloads inside server downloadDir',
      usage: 'stealthcdp downloads [list|wait|get] [--after N] [--filter <pat>] [--id <guid|seq>]',
      examples: [
        ['downloads', 'list', '--filter', '*.csv'],
        ['downloads', 'wait', '--after', '0', '--filter', '*.pdf'],
        ['downloads', 'get', '--id', '1'],
      ],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, '--filter', '--after', '--id'],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp downloads [list|wait|get]');
      const sub = ctx.positionals[0] ?? 'list';
      if (sub !== 'list' && sub !== 'wait' && sub !== 'get') {
        throw new TypeError(`Usage: stealthcdp downloads [list|wait|get] (got: ${sub})`);
      }
      const toolArgs: Record<string, unknown> = { action: sub };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      if (sub === 'list') {
        pickFlags(ctx.flags, toolArgs, { '--filter': 'filter' });
      } else if (sub === 'wait') {
        pickFlags(ctx.flags, toolArgs, {
          '--after': ['after', 'number'],
          '--filter': 'filter',
        });
      } else {
        if (ctx.tabId !== undefined) {
          throw new TypeError('Option --tab-id is not supported by stealthcdp downloads get');
        }
        pickFlags(ctx.flags, toolArgs, { '--id': 'id' });
        if (!toolArgs.id) {
          throw new TypeError('Usage: stealthcdp downloads get --id <guid|sequence>');
        }
      }
      ctx.assertNoRemainingFlags(`downloads ${sub}`);
      return { kind: 'tool', toolName: 'browser_downloads', toolArgs, sourceCommand: 'downloads' };
    },
  },
  {
    spec: {
      name: 'net',
      group: 'telemetry',
      summary: 'Control network capture, read entries, or fetch a captured response body',
      usage:
        'stealthcdp net [start|stop|read|clear|body] [--filter <pat>] [--only-errors] [--resource-types <t1,t2>] [--limit N] [--request-id <id>] [--max-bytes N]',
      options: [
        'read: --filter, --only-errors, --resource-types <csv>, --limit <N>',
        'body: --request-id <id> [--max-bytes <N>] (requires server --allow-network-body)',
        'start | stop | clear: control per-tab network recording',
      ],
      examples: [
        ['net', 'read', '--only-errors', '--resource-types', 'Fetch,XHR', '--limit', '20'],
        ['net', 'body', '--request-id', 'req-1', '--max-bytes', '4096'],
      ],
      boolFlags: [...CONN_BOOL, '--only-errors'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        '--filter',
        '--limit',
        '--resource-types',
        '--request-id',
        '--max-bytes',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp net [start|stop|read|clear|body]');
      const sub = ctx.positionals[0] ?? 'read';
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      let toolName: string;
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'network';
        toolArgs.action = sub;
      } else if (sub === 'body') {
        toolName = 'browser_response_body';
        pickFlags(ctx.flags, toolArgs, {
          '--request-id': 'requestId',
          '--max-bytes': ['maxBytes', 'number'],
        });
        if (!toolArgs.requestId) {
          throw new TypeError('Usage: stealthcdp net body --request-id <id>');
        }
      } else if (sub === 'read') {
        if (ctx.timeout !== undefined) {
          throw new TypeError('Option --timeout is not supported by stealthcdp net read');
        }
        toolName = 'browser_network';
        pickFlags(ctx.flags, toolArgs, {
          '--filter': 'filter',
          '--only-errors': ['onlyErrors', 'bool'],
          '--resource-types': ['resourceTypes', 'csv'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp net [start|stop|read|clear|body] (got: ${sub})`);
      }
      ctx.assertNoRemainingFlags(`net ${sub}`);
      return { kind: 'tool', toolName, toolArgs, sourceCommand: 'net' };
    },
  },
  {
    spec: {
      name: 'console',
      group: 'telemetry',
      summary: 'Control console capture or read recorded browser log entries',
      usage:
        'stealthcdp console [start|stop|read|clear] [--filter <pat>] [--only-errors] [--levels <l1,l2>] [--limit N] [--include-runtime]',
      options: [
        'read: --filter, --only-errors, --levels <verbose|info|warning|error>, --limit <N>',
        'start: --include-runtime (requires server --allow-console-runtime)',
      ],
      examples: [
        ['console', 'read', '--levels', 'warning,error', '--limit', '20'],
        ['console', 'start'],
      ],
      boolFlags: [...CONN_BOOL, '--only-errors', '--include-runtime'],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, '--filter', '--limit', '--levels'],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp console [start|stop|read|clear]');
      const sub = ctx.positionals[0] ?? 'read';
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      let toolName: string;
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'console';
        toolArgs.action = sub;
        if (sub === 'start') {
          pickFlags(ctx.flags, toolArgs, { '--include-runtime': ['includeRuntime', 'bool'] });
        }
      } else if (sub === 'read') {
        if (ctx.timeout !== undefined) {
          throw new TypeError('Option --timeout is not supported by stealthcdp console read');
        }
        toolName = 'browser_console';
        pickFlags(ctx.flags, toolArgs, {
          '--filter': 'filter',
          '--only-errors': ['onlyErrors', 'bool'],
          '--levels': ['levels', 'csv'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp console [start|stop|read|clear] (got: ${sub})`);
      }
      ctx.assertNoRemainingFlags(`console ${sub}`);
      return { kind: 'tool', toolName, toolArgs, sourceCommand: 'console' };
    },
  },
];
