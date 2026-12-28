import { WAIT_FOR_VALUES } from '../../runtime/validation.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import {
  FRAME_HELP_OPTIONS,
  FRAME_VALUE,
  hasAnyFrameTarget,
  LOCATOR_BOOL,
  LOCATOR_HELP_OPTIONS,
  LOCATOR_VALUE,
  takeFrameFlags,
  takeLocatorFlags,
} from '../flags/locator.ts';
import { POST_SNAP_VALUE, takePostSnapshotFlags } from '../flags/snapshot.ts';
import {
  isPlainObject,
  parseEndpointArg,
  parseJsonObjectFlag,
  parseNumberFlag,
  pickFlags,
  readJsonInput,
  takeBoolFlag,
  takeStringFlag,
} from '../parse.ts';
import type { CliPlan, CommandContext, CommandDefinition } from '../types.ts';

const WAIT_FOR_CHOICES = WAIT_FOR_VALUES.join('|');
const VALID_MOUSE_BUTTONS = new Set<string>(['left', 'middle', 'right']);
const ACT_TOP_BOOL = [...CONN_BOOL] as const;
const ACT_TOP_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  '--wait-for',
  '--expect',
  ...POST_SNAP_VALUE,
] as const;

function applyActTopFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
): void {
  const waitFor = takeStringFlag(flags, '--wait-for');
  if (waitFor !== undefined) toolArgs.waitFor = waitFor;
  const expectRaw = takeStringFlag(flags, '--expect');
  if (expectRaw !== undefined) toolArgs.expect = parseJsonObjectFlag('--expect', expectRaw);
  const snapshot = takePostSnapshotFlags(flags);
  if (snapshot !== undefined) toolArgs.snapshot = snapshot;
}

function buildActSingleStepPlan(
  ctx: CommandContext,
  step: Record<string, unknown>,
  remainingLabel?: string,
): CliPlan {
  const toolArgs: Record<string, unknown> = { steps: [step] };
  if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
  if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
  applyActTopFlags(ctx.flags, toolArgs);
  ctx.assertNoRemainingFlags(remainingLabel);
  return { kind: 'tool', toolName: 'browser_act', toolArgs, sourceCommand: ctx.cmd };
}

export const INTERACTION_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'click',
      group: 'interaction',
      summary: 'Click an element ref, x,y coordinates, or a unique dynamic locator',
      usage:
        'stealthcdp click <ref|x,y> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x> [--frame-id f2|--frame-name <n>|--frame-url <pat>] [--optional] [--button left|middle|right] [--click-count 1|2|3] [--wait-for <m>] [--expect <json>] [--snapshot <true|false|json>]',
      options: [
        '--button <left|middle|right>  mouse button (default left)',
        '--click-count <1|2|3>         click count (default 1; 2 for double-click)',
        '--optional                    skip cleanly if dynamic target is missing or hidden (requires dynamic locator)',
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
        `--wait-for <${WAIT_FOR_CHOICES}>`,
        '--expect <json>               post-action expectation object',
        '--snapshot <true|false|json>  attach post-action snapshot',
      ],
      examples: [
        ['click', 'e12', '--snapshot', '{"mode":"diff"}'],
        ['click', '--role', 'button', '--name', 'Dismiss', '--optional'],
        [
          'click',
          '--role',
          'button',
          '--name',
          'Submit',
          '--frame-name',
          'checkout',
          '--expect',
          '{"modal":true}',
        ],
      ],
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--optional'],
      valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE, '--button', '--click-count'],
    },
    build(ctx) {
      const frameOpts = takeFrameFlags(ctx.flags);
      const loc = takeLocatorFlags(ctx.flags, 'click');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (ctx.positionals.length > 0) {
          throw new TypeError(
            'Specify either a positional ref/coordinates or locator flags in stealthcdp click, not both',
          );
        }
        step = { action: 'click', target: loc.target, ...frameOpts };
      } else {
        if (!ctx.positionals[0] || ctx.positionals.length > 1) {
          throw new TypeError(
            'Usage: stealthcdp click <ref|x,y> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>',
          );
        }
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp click with positional ref/coordinates cannot specify --frame-id/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        const target = parseEndpointArg(ctx.positionals[0]);
        step =
          'ref' in target
            ? { action: 'click', ref: target.ref }
            : { action: 'click_at', x: target.x, y: target.y };
      }
      const optional = takeBoolFlag(ctx.flags, '--optional');
      if (optional !== undefined) {
        if (step.action === 'click_at' || (optional === true && !loc.target)) {
          throw new TypeError(
            'Option --optional requires a dynamic locator (--css, --role, --text, or --xpath) in stealthcdp click',
          );
        }
        step.optional = optional;
      }
      const button = takeStringFlag(ctx.flags, '--button');
      if (button !== undefined) {
        if (!VALID_MOUSE_BUTTONS.has(button)) {
          throw new TypeError(
            `Invalid --button value ${JSON.stringify(button)} in stealthcdp click (expected left, middle, or right)`,
          );
        }
        step.button = button;
      }
      const clickCountRaw = takeStringFlag(ctx.flags, '--click-count');
      if (clickCountRaw !== undefined) {
        const count = parseNumberFlag('--click-count', clickCountRaw);
        if (!Number.isSafeInteger(count) || count < 1 || count > 3) {
          throw new RangeError(
            'Option --click-count must be an integer between 1 and 3 in stealthcdp click',
          );
        }
        step.clickCount = count;
      }
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'fill',
      group: 'interaction',
      summary:
        'Replace field text on a ref or dynamic target, using inline text or host uploadDir --text-file',
      usage:
        'stealthcdp fill (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) (<text...> | --text-file <relPath>) [--frame-id...] [--optional] [--submit] [--wait-for <m>] [--expect <json>] [--snapshot <true|false|json>]',
      options: [
        '--text-file <relPath>         read UTF-8 text from host uploadDir (never read client-side)',
        '--optional                    skip cleanly if dynamic target is missing or hidden (requires dynamic locator)',
        '--submit                      press Enter after filling',
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
      ],
      examples: [
        ['fill', 'e12', 'hello world', '--submit'],
        [
          'fill',
          '--role',
          'textbox',
          '--name',
          'Notes',
          '--frame-name',
          'checkout',
          '--text-file',
          'body.txt',
        ],
      ],
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--submit', '--optional'],
      valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE, '--text-file'],
    },
    build(ctx) {
      const frameOpts = takeFrameFlags(ctx.flags);
      const loc = takeLocatorFlags(ctx.flags, 'fill');
      const textFile = takeStringFlag(ctx.flags, '--text-file');
      const step: Record<string, unknown> = { action: 'fill' };
      if (loc.target) {
        step.target = loc.target;
        Object.assign(step, frameOpts);
        if (textFile !== undefined) {
          if (ctx.positionals.length > 0) {
            throw new TypeError(
              'Pass either inline text or --text-file in stealthcdp fill, not both',
            );
          }
          step.textFile = textFile;
        } else {
          if (ctx.positionals.length < 1) {
            throw new TypeError(
              'Usage: stealthcdp fill <locator> (<text...> | --text-file <file>)',
            );
          }
          step.text = ctx.positionals.join(' ');
        }
      } else {
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp fill with positional ref cannot specify --frame-id/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        if (textFile !== undefined) {
          if (ctx.positionals.length !== 1) {
            throw new TypeError(
              ctx.positionals.length > 1
                ? 'Pass either inline text or --text-file in stealthcdp fill, not both'
                : 'Usage: stealthcdp fill <ref> --text-file <file>',
            );
          }
          step.ref = ctx.positionals[0];
          step.textFile = textFile;
        } else {
          if (ctx.positionals.length < 2) {
            throw new TypeError('Usage: stealthcdp fill <ref> <text>');
          }
          step.ref = ctx.positionals[0];
          step.text = ctx.positionals.slice(1).join(' ');
        }
      }
      const optional = takeBoolFlag(ctx.flags, '--optional');
      if (optional !== undefined) {
        if (optional === true && !loc.target) {
          throw new TypeError(
            'Option --optional requires a dynamic locator (--css, --role, --text, or --xpath) in stealthcdp fill',
          );
        }
        step.optional = optional;
      }
      pickFlags(ctx.flags, step, { '--submit': ['submit', 'bool'] });
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'press',
      group: 'interaction',
      summary: 'Press a keyboard key or chord (e.g. Enter, Control+a)',
      usage:
        'stealthcdp press <key> [--wait-for <m>] [--expect <json>] [--snapshot <true|false|json>]',
      examples: [['press', 'Enter', '--snapshot', '{"mode":"diff"}']],
      boolFlags: [...ACT_TOP_BOOL],
      valueFlags: [...ACT_TOP_VALUE],
    },
    build(ctx) {
      if (!ctx.positionals[0] || ctx.positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp press <key>');
      }
      return buildActSingleStepPlan(ctx, { action: 'press_key', key: ctx.positionals[0] });
    },
  },
  {
    spec: {
      name: 'dialog',
      group: 'interaction',
      summary: 'Accept or dismiss an open JavaScript alert/confirm/prompt dialog',
      usage: 'stealthcdp dialog <accept|dismiss> [prompt] [--snapshot <true|false|json>]',
      examples: [
        ['dialog', 'accept', 'ok', '--snapshot', '{"mode":"interactive","root":"activeDialog"}'],
        ['dialog', 'dismiss'],
      ],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, ...POST_SNAP_VALUE],
    },
    build(ctx) {
      const verb = ctx.positionals[0];
      if (verb !== 'accept' && verb !== 'dismiss') {
        throw new TypeError(
          `Usage: stealthcdp dialog <accept|dismiss> [prompt]${verb ? ` (got: ${verb})` : ''}`,
        );
      }
      if (verb === 'dismiss' && ctx.positionals.length > 1) {
        throw new TypeError('stealthcdp dialog dismiss does not accept prompt text');
      }
      ctx.assertMaxPositionals(2, 'stealthcdp dialog <accept|dismiss> [prompt]');
      const toolArgs: Record<string, unknown> = { accept: verb === 'accept' };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      if (ctx.positionals[1] !== undefined) toolArgs.promptText = ctx.positionals[1];
      const snapshot = takePostSnapshotFlags(ctx.flags);
      if (snapshot !== undefined) toolArgs.snapshot = snapshot;
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_dialog', toolArgs, sourceCommand: 'dialog' };
    },
  },
  {
    spec: {
      name: 'act',
      group: 'interaction',
      summary:
        'Send a complete browser_act JSON request (supports all 12 step actions: click, click_at, hover, fill, type, press_key, select, check, drag, scroll, upload, wait)',
      usage:
        'stealthcdp act (<jsonObject> | --stdin | --file <path>) [--tab-id t1] [--timeout MS] [--snapshot <true|false|json>]',
      options: [
        '--stdin | --file <path>       read full browser_act JSON object (mutually exclusive with inline JSON)',
        '--tab-id <t1>                 shorthand for top-level tabId (conflicts with JSON tabId)',
        '--timeout <ms>                shorthand for top-level timeout (conflicts with JSON timeout)',
        '--snapshot <true|false|json>  shorthand for top-level snapshot (conflicts with JSON snapshot)',
      ],
      notes: [
        'Use "act" for batch steps and actions such as select, check, scroll, hover, drag, type, and upload.',
        'expect.modalGone matches native JS dialogs and ARIA modal dialogs; for plain CSS overlays use {"target":{"css":".mask"},"state":"hidden"}.',
        'Pass large texts via uploadDir "textFile" rather than inline JSON strings (>256 KiB socket frame limit).',
      ],
      examples: [
        [
          'act',
          '{"steps":[{"action":"fill","target":{"css":"#title"},"textFile":"title.txt"},{"action":"wait","matchStepIndex":0,"stableMs":300},{"action":"click","target":{"role":"button","name":"Submit"}}],"expect":{"anyOf":[{"modal":true},{"newTab":true}]},"snapshot":{"mode":"diff"}}',
        ],
        [
          'act',
          '{"steps":[{"action":"click","ref":"e1"}],"expect":{"target":{"css":".mask"},"state":"hidden"}}',
          '--tab-id',
          't1',
        ],
      ],
      boolFlags: [...CONN_BOOL, '--stdin'],
      valueFlags: [...CONN_VALUE, '--file', ...TAB_TIMEOUT_VALUE, ...POST_SNAP_VALUE],
    },
    async build(ctx) {
      const fromStdin = takeBoolFlag(ctx.flags, '--stdin') === true;
      const filePath = takeStringFlag(ctx.flags, '--file');
      const snapshotVal = takePostSnapshotFlags(ctx.flags);
      ctx.assertMaxPositionals(1, 'stealthcdp act (<jsonObject> | --stdin | --file <path>)');
      ctx.assertNoRemainingFlags('act');
      const parsed = await readJsonInput({
        inline: ctx.positionals[0],
        fromStdin,
        filePath,
        stdin: ctx.stdin,
        label: 'act',
        required: true,
        signal: ctx.signal,
      });
      if (!isPlainObject(parsed)) {
        throw new TypeError('stealthcdp act expects a JSON object matching browser_act arguments');
      }
      const toolArgs: Record<string, unknown> = { ...parsed };
      if (ctx.tabId !== undefined) {
        if (Object.hasOwn(parsed, 'tabId')) {
          throw new TypeError(
            'Conflict in stealthcdp act: --tab-id cannot be combined with top-level JSON field "tabId"',
          );
        }
        toolArgs.tabId = ctx.tabId;
      }
      if (ctx.timeout !== undefined) {
        if (Object.hasOwn(parsed, 'timeout')) {
          throw new TypeError(
            'Conflict in stealthcdp act: --timeout cannot be combined with top-level JSON field "timeout"',
          );
        }
        toolArgs.timeout = ctx.timeout;
      }
      if (snapshotVal !== undefined) {
        if (Object.hasOwn(parsed, 'snapshot')) {
          throw new TypeError(
            'Conflict in stealthcdp act: --snapshot cannot be combined with top-level JSON field "snapshot"',
          );
        }
        toolArgs.snapshot = snapshotVal;
      }
      return { kind: 'tool', toolName: 'browser_act', toolArgs, sourceCommand: 'act' };
    },
  },
];
