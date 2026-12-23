import { scriptSourceSchema } from '../../mcp/ops/index.ts';
import { validateScriptFilePath } from '../../mcp/scripts.ts';
import {
  applyScriptExecutionFlags,
  SCRIPT_BOOL,
  SCRIPT_MULTI,
  SCRIPT_VALUE,
} from '../flags/script-args.ts';
import { takeStringFlag } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

const SCRIPT_ARG_OPTIONS = [
  '--frame / --frame-name / --frame-url  execute inside a child frame',
  '--ref <e12>                   bind element ref as "el"',
  '--arg <json> | --arg-file <path> | --arg-stdin  pass JSON base argument (<=32768 JSON chars)',
  '--arg-kv <key=value>          repeatable string property merged into arg object (no type coercion)',
  '--arg-text <key=path>         repeatable local UTF-8 file merged into arg[key] as string',
  '--main                        run in page main world instead of isolated world',
  '--save-as <name>              save output inside server downloadDir',
  '--overwrite / --encoding / --min-bytes / --expected-bytes  require --save-as',
  '--snap | --diff | --snapshot <json>   attach post-script snapshot',
] as const;

export const SCRIPT_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'eval',
      group: 'scripts',
      summary: 'Run an inline JS script or --script-file via browser_evaluate',
      usage:
        'stealthcdp eval (<js> | --script-file <file>) [--frame f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--arg-kv k=v]... [--arg-text k=file]... [--main] [--save-as <name> ...] [--snap|--diff|--snapshot <json>]',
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
        'stealthcdp run <scriptFile> [--frame f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--arg-kv k=v]... [--arg-text k=file]... [--main] [--save-as <name> ...] [--snap|--diff|--snapshot <json>]',
      options: [...SCRIPT_ARG_OPTIONS],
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
      valueFlags: [...SCRIPT_VALUE],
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
];
