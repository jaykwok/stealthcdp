import { normalizeRejectContentTypes } from '../../runtime/fetch.ts';
import { scriptSourceSchema } from '../../mcp/ops/index.ts';
import { validateScriptFilePath } from '../../mcp/scripts.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import { FRAME_VALUE, takeFrameFlags } from '../flags/locator.ts';
import {
  applyScriptExecutionFlags,
  SCRIPT_BOOL,
  SCRIPT_MULTI,
  SCRIPT_VALUE,
} from '../flags/script-args.ts';
import { parseNumberFlag, takeBoolFlag, takeMultiStringFlag, takeStringFlag } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

const SCRIPT_ARG_OPTIONS = [
  '--frame-id / --frame-name / --frame-url  execute inside a child frame',
  '--ref <e12>                   bind element ref as "el"',
  '--arg <json> | --arg-file <path> | --arg-stdin  pass JSON base argument (<=32768 JSON chars)',
  '--arg-kv <key=value>          repeatable string property merged into arg object (no type coercion)',
  '--arg-text <key=path>         repeatable local UTF-8 file merged into arg[key] as string',
  '--world <isolated|main>       execution world (default isolated)',
  '--save-as <name>              save output inside server downloadDir',
  '--overwrite / --encoding / --min-bytes / --expected-bytes  require --save-as',
  '--snapshot <true|false|json>  attach post-script snapshot',
] as const;

export const SCRIPT_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'eval',
      group: 'scripts',
      summary: 'Run an inline JS script or --script-file via browser_evaluate',
      usage:
        'stealthcdp eval (<js> | --script-file <file>) [--frame-id f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--arg-kv k=v]... [--arg-text k=file]... [--world isolated|main] [--save-as <name> ...] [--snapshot <true|false|json>]',
      options: [
        '--script-file <file>          run a scriptFile via browser_evaluate (use "run" for whitelisted browser_run_script)',
        ...SCRIPT_ARG_OPTIONS,
      ],
      examples: [
        ['eval', 'return document.title', '--frame-name', 'checkout'],
        ['eval', 'return arg.id', '--arg-kv', 'id=000123'],
        ['eval', '--script-file', 'extract.js', '--save-as', 'report.json', '--min-bytes', '2'],
      ],
      boolFlags: [...SCRIPT_BOOL],
      valueFlags: [...SCRIPT_VALUE, '--script-file'],
      multiValueFlags: [...SCRIPT_MULTI],
    },
    async build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp eval <script> | --script-file <file>');
      const scriptFile = takeStringFlag(ctx.flags, '--script-file');
      const hasInlineScript = ctx.positionals.length > 0;
      if (hasInlineScript && scriptFile !== undefined) {
        throw new TypeError('Pass either inline script or --script-file, not both');
      }
      if (!hasInlineScript && scriptFile === undefined) {
        throw new TypeError('Usage: stealthcdp eval <script> | --script-file <file>');
      }
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      if (hasInlineScript) {
        const script = ctx.positionals[0]!;
        if (!script.trim()) {
          throw new TypeError('stealthcdp eval requires a non-empty script');
        }
        const checkedScript = scriptSourceSchema.safeParse(script);
        if (!checkedScript.success) {
          throw new RangeError(
            checkedScript.error.issues[0]?.message ??
              'Script exceeds maximum length in stealthcdp eval',
          );
        }
        toolArgs.script = checkedScript.data;
      } else {
        const file = scriptFile!;
        validateScriptFilePath(file);
        toolArgs.scriptFile = file;
      }
      await applyScriptExecutionFlags(
        ctx.flags,
        ctx.multiFlags,
        toolArgs,
        'eval',
        ctx.assertNoRemainingFlags,
        ctx.stdin,
        ctx.signal,
      );
      return { kind: 'tool', toolName: 'browser_evaluate', toolArgs, sourceCommand: 'eval' };
    },
  },
  {
    spec: {
      name: 'run',
      group: 'scripts',
      summary:
        'Run a host-whitelisted script from --script-dir via browser_run_script (never falls back to eval)',
      usage:
        'stealthcdp run <scriptFile> [--concurrency serial|parallel] [--frame-id f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--arg-kv k=v]... [--arg-text k=file]... [--world isolated|main] [--save-as <name> ...] [--snapshot <true|false|json>]',
      options: [
        '--concurrency <serial|parallel>  serial (default) or parallel on shared per-tab read lane (parallel requires no --ref and no post-snapshot)',
        ...SCRIPT_ARG_OPTIONS,
      ],
      notes: [
        'Requires the daemon/server to enable --script-dir <dir> --extensions run_script explicitly.',
        'Prefer --arg-kv, --arg-text <key=localFile>, --arg-file <path>, or --arg-stdin over inline --arg when quoting JSON in Windows PowerShell 5.1.',
      ],
      examples: [
        [
          'run',
          'extract.js',
          '--frame-name',
          'checkout',
          '--arg-kv',
          'id=1001',
          '--save-as',
          'result.json',
          '--min-bytes',
          '10',
        ],
      ],
      boolFlags: [...SCRIPT_BOOL],
      valueFlags: [...SCRIPT_VALUE, '--concurrency'],
      multiValueFlags: [...SCRIPT_MULTI],
    },
    async build(ctx) {
      if (ctx.positionals.length !== 1) {
        throw new TypeError('Usage: stealthcdp run <scriptFile>');
      }
      const scriptFile = ctx.positionals[0]!;
      validateScriptFilePath(scriptFile);
      const toolArgs: Record<string, unknown> = { scriptFile };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      const concurrency = takeStringFlag(ctx.flags, '--concurrency');
      if (concurrency !== undefined) {
        if (concurrency !== 'serial' && concurrency !== 'parallel') {
          throw new TypeError(
            `Invalid --concurrency value ${JSON.stringify(concurrency)} in stealthcdp run (expected serial or parallel)`,
          );
        }
        toolArgs.concurrency = concurrency;
      }
      await applyScriptExecutionFlags(
        ctx.flags,
        ctx.multiFlags,
        toolArgs,
        'run',
        ctx.assertNoRemainingFlags,
        ctx.stdin,
        ctx.signal,
      );
      return { kind: 'tool', toolName: 'browser_run_script', toolArgs, sourceCommand: 'run' };
    },
  },
  {
    spec: {
      name: 'fetch',
      group: 'scripts',
      summary:
        'Execute an authenticated fetch() on the shared per-tab read lane (inline or streaming --save-as into downloadDir)',
      usage:
        'stealthcdp fetch <url> [--method GET|POST|...] [--header "Name: Value"]... [--body <text>] [--response-type text|json|base64] [--save-as <name> [--overwrite] [--min-bytes N] [--expected-bytes N]] [--require-ok|--no-require-ok] [--reject-content-types <m1,m2>] [--frame-id...]',
      options: [
        '--method <verb>               HTTP method (default GET)',
        '--header <Name: Value>        repeatable request header',
        '--body <text>                 UTF-8 request body',
        '--credentials <mode>          omit | same-origin (default) | include',
        '--response-type <type>        text (default) | json | base64 (cannot combine with --save-as)',
        '--save-as <name>              stream response bytes directly into server downloadDir',
        '--overwrite / --min-bytes / --expected-bytes  require --save-as',
        '--require-ok | --no-require-ok  fail or allow non-2xx HTTP responses (defaults to true with --save-as)',
        '--reject-content-types <csv>  reject responses matching MIME type or type/* before reading body or writing disk',
        '--max-bytes <N>               maximum response body size in bytes',
        '--frame-id / --frame-name / --frame-url  run inside a child iframe',
      ],
      examples: [
        ['fetch', '/api/orders', '--response-type', 'json', '--json'],
        [
          'fetch',
          '/api/download?id=1',
          '--save-as',
          'order.pdf',
          '--reject-content-types',
          'text/html,application/json',
          '--overwrite',
        ],
      ],
      boolFlags: [...CONN_BOOL, '--overwrite', '--require-ok'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        ...FRAME_VALUE,
        '--method',
        '--body',
        '--credentials',
        '--response-type',
        '--save-as',
        '--min-bytes',
        '--expected-bytes',
        '--max-bytes',
        '--reject-content-types',
      ],
      multiValueFlags: ['--header'],
    },
    build(ctx) {
      if (ctx.positionals.length !== 1) {
        throw new TypeError('Usage: stealthcdp fetch <url> [options]');
      }
      const toolArgs: Record<string, unknown> = { url: ctx.positionals[0]! };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      Object.assign(toolArgs, takeFrameFlags(ctx.flags));
      const method = takeStringFlag(ctx.flags, '--method');
      if (method !== undefined) toolArgs.method = method.toUpperCase();
      const body = takeStringFlag(ctx.flags, '--body');
      if (body !== undefined) toolArgs.body = body;
      const credentials = takeStringFlag(ctx.flags, '--credentials');
      if (credentials !== undefined) toolArgs.credentials = credentials;
      const responseType = takeStringFlag(ctx.flags, '--response-type');
      if (responseType !== undefined) toolArgs.responseType = responseType;
      const maxBytesRaw = takeStringFlag(ctx.flags, '--max-bytes');
      if (maxBytesRaw !== undefined)
        toolArgs.maxBytes = parseNumberFlag('--max-bytes', maxBytesRaw);
      const requireOk = takeBoolFlag(ctx.flags, '--require-ok');
      if (requireOk !== undefined) toolArgs.requireOk = requireOk;
      const rejectCtRaw = takeStringFlag(ctx.flags, '--reject-content-types');
      if (rejectCtRaw !== undefined) {
        const parts = rejectCtRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        toolArgs.rejectContentTypes = [...(normalizeRejectContentTypes(parts) ?? [])];
      }

      const rawHeaders = takeMultiStringFlag(ctx.multiFlags, '--header');
      if (rawHeaders.length > 0) {
        const headers: Record<string, string> = {};
        for (const entry of rawHeaders) {
          const sep = entry.indexOf(':');
          if (sep <= 0) {
            throw new TypeError(`Option --header expects "Name: Value", got: ${entry}`);
          }
          const name = entry.slice(0, sep).trim();
          const val = entry.slice(sep + 1).trim();
          if (!name) throw new TypeError(`Option --header requires a non-empty name: ${entry}`);
          headers[name] = val;
        }
        toolArgs.headers = headers;
      }

      const saveAsName = takeStringFlag(ctx.flags, '--save-as');
      const overwrite = takeBoolFlag(ctx.flags, '--overwrite');
      const minBytesRaw = takeStringFlag(ctx.flags, '--min-bytes');
      const expectedBytesRaw = takeStringFlag(ctx.flags, '--expected-bytes');
      if (
        (overwrite !== undefined || minBytesRaw !== undefined || expectedBytesRaw !== undefined) &&
        saveAsName === undefined
      ) {
        throw new TypeError(
          '--overwrite, --min-bytes, and --expected-bytes require --save-as <name>',
        );
      }
      if (saveAsName !== undefined) {
        const saveAs: Record<string, unknown> = { name: saveAsName };
        if (overwrite !== undefined) saveAs.overwrite = overwrite;
        if (minBytesRaw !== undefined) {
          saveAs.minBytes = parseNumberFlag('--min-bytes', minBytesRaw);
        }
        if (expectedBytesRaw !== undefined) {
          saveAs.expectedBytes = parseNumberFlag('--expected-bytes', expectedBytesRaw);
        }
        toolArgs.saveAs = saveAs;
      }
      ctx.assertNoRemainingFlags('fetch');
      return { kind: 'tool', toolName: 'browser_fetch', toolArgs, sourceCommand: 'fetch' };
    },
  },
];
