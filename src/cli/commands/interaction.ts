import { waitForEnum } from '../../mcp/ops/index.ts';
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
import { POST_SNAP_BOOL, POST_SNAP_VALUE, takePostSnapshotFlags } from '../flags/snapshot.ts';
import {
  isPlainObject,
  parseEndpointArg,
  parseJsonObjectFlag,
  pickFlags,
  readJsonInput,
  takeBoolFlag,
  takeStringFlag,
} from '../parse.ts';
import type { CliPlan, CommandContext, CommandDefinition } from '../types.ts';

const WAIT_FOR_CHOICES = waitForEnum.options.join('|');
const ACT_TOP_BOOL = [...CONN_BOOL, ...POST_SNAP_BOOL] as const;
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
        'stealthcdp click <ref|x,y> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x> [--frame f2|--frame-name <n>|--frame-url <pat>] [--right] [--double] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--right / --double            right-click or double-click',
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
        `--wait-for <${WAIT_FOR_CHOICES}>`,
        '--expect <json>               post-action expectation object',
        '--snap | --diff | --snapshot <json>',
      ],
      examples: [
        ['click', 'e12', '--diff'],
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
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--right', '--double'],
      valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE],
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
            'stealthcdp click with positional ref/coordinates cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        const target = parseEndpointArg(ctx.positionals[0]);
        step =
          'ref' in target
            ? { action: 'click', ref: target.ref }
            : { action: 'click_at', x: target.x, y: target.y };
      }
      if (takeBoolFlag(ctx.flags, '--right')) step.button = 'right';
      if (takeBoolFlag(ctx.flags, '--double')) step.clickCount = 2;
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
        'stealthcdp fill (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) (<text...> | --text-file <relPath>) [--frame...] [--submit] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--text-file <relPath>         read UTF-8 text from host uploadDir (never read client-side)',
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
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--submit'],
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
            'stealthcdp fill with positional ref cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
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
      pickFlags(ctx.flags, step, { '--submit': ['submit', 'bool'] });
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'type',
      group: 'interaction',
      summary: 'Type text (or host uploadDir --text-file with ref) into focused element or ref',
      usage:
        'stealthcdp type [ref] (<text...> | --text-file <relPath>) [--replace] [--submit] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--text-file <relPath>         read UTF-8 text from host uploadDir (requires <ref>)',
        '--replace                     select-all before typing (requires <ref>)',
        '--submit                      press Enter after typing',
      ],
      examples: [
        ['type', 'e12', 'draft', '--replace'],
        ['type', 'e12', '--text-file', 'body.txt', '--submit'],
      ],
      boolFlags: [...ACT_TOP_BOOL, '--replace', '--submit'],
      valueFlags: [...ACT_TOP_VALUE, '--text-file'],
    },
    build(ctx) {
      const textFile = takeStringFlag(ctx.flags, '--text-file');
      let step: Record<string, unknown>;
      if (textFile !== undefined) {
        if (ctx.positionals.length === 0) {
          throw new TypeError(
            'Usage: stealthcdp type <ref> --text-file <file> (requires an element ref)',
          );
        }
        if (ctx.positionals.length > 1) {
          throw new TypeError(
            'Pass either inline text or --text-file in stealthcdp type, not both',
          );
        }
        step = { action: 'type', ref: ctx.positionals[0], textFile };
      } else {
        if (!ctx.positionals.length) throw new TypeError('Usage: stealthcdp type [ref] <text>');
        step =
          ctx.positionals.length >= 2 && /^e\d+$/.test(ctx.positionals[0]!)
            ? { action: 'type', ref: ctx.positionals[0], text: ctx.positionals.slice(1).join(' ') }
            : { action: 'type', text: ctx.positionals.join(' ') };
      }
      pickFlags(ctx.flags, step, {
        '--replace': ['replace', 'bool'],
        '--submit': ['submit', 'bool'],
      });
      if (step.replace && !step.ref) {
        throw new TypeError(
          'Usage: stealthcdp type <ref> <text> --replace (requires an element ref)',
        );
      }
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'press',
      group: 'interaction',
      summary: 'Press a keyboard key or chord (e.g. Enter, Control+a)',
      usage:
        'stealthcdp press <key> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      examples: [['press', 'Enter', '--diff']],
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
      name: 'select',
      group: 'interaction',
      summary: 'Select one or more option values on a <select> ref or dynamic locator',
      usage:
        'stealthcdp select (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) <value...> [--frame...] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [...LOCATOR_HELP_OPTIONS, ...FRAME_HELP_OPTIONS],
      examples: [
        ['select', 'e5', 'US'],
        ['select', '--css', '#country', '--frame-name', 'checkout', 'US'],
      ],
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL],
      valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE],
    },
    build(ctx) {
      const frameOpts = takeFrameFlags(ctx.flags);
      const loc = takeLocatorFlags(ctx.flags, 'select');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (ctx.positionals.length < 1) {
          throw new TypeError('Usage: stealthcdp select <locator> <value...>');
        }
        step = { action: 'select', target: loc.target, ...frameOpts, values: [...ctx.positionals] };
      } else {
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp select with positional ref cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        if (ctx.positionals.length < 2) {
          throw new TypeError('Usage: stealthcdp select <ref> <value...>');
        }
        step = { action: 'select', ref: ctx.positionals[0], values: ctx.positionals.slice(1) };
      }
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'check',
      group: 'interaction',
      summary: 'Check or uncheck a checkbox/radio ref or dynamic locator',
      usage:
        'stealthcdp check (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) [--uncheck] [--frame...] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      options: [
        '--uncheck                     uncheck instead of check',
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
      ],
      examples: [
        ['check', 'e8'],
        ['check', '--role', 'checkbox', '--name', 'Accept', '--uncheck'],
      ],
      boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--uncheck'],
      valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE],
    },
    build(ctx) {
      const frameOpts = takeFrameFlags(ctx.flags);
      const loc = takeLocatorFlags(ctx.flags, 'check');
      const checked = !takeBoolFlag(ctx.flags, '--uncheck');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (ctx.positionals.length > 0) {
          throw new TypeError(
            'Specify either a positional ref or locator flags in stealthcdp check, not both',
          );
        }
        step = { action: 'check', target: loc.target, ...frameOpts, checked };
      } else {
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp check with positional ref cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        if (!ctx.positionals[0] || ctx.positionals.length > 1) {
          throw new TypeError('Usage: stealthcdp check <ref> [--uncheck]');
        }
        step = { action: 'check', ref: ctx.positionals[0], checked };
      }
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'hover',
      group: 'interaction',
      summary: 'Hover an element ref or x,y coordinates',
      usage:
        'stealthcdp hover <ref|x,y> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      examples: [['hover', 'e4']],
      boolFlags: [...ACT_TOP_BOOL],
      valueFlags: [...ACT_TOP_VALUE],
    },
    build(ctx) {
      if (!ctx.positionals[0] || ctx.positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp hover <ref|x,y>');
      }
      return buildActSingleStepPlan(ctx, {
        action: 'hover',
        ...parseEndpointArg(ctx.positionals[0]),
      });
    },
  },
  {
    spec: {
      name: 'drag',
      group: 'interaction',
      summary: 'Drag from one ref/coordinate to another',
      usage:
        'stealthcdp drag <fromRef|x,y> <toRef|x,y> [--mode pointer|html5] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      examples: [['drag', 'e2', 'e9', '--mode', 'html5']],
      boolFlags: [...ACT_TOP_BOOL],
      valueFlags: [...ACT_TOP_VALUE, '--mode'],
    },
    build(ctx) {
      if (ctx.positionals.length !== 2) {
        throw new TypeError('Usage: stealthcdp drag <fromRef|x,y> <toRef|x,y>');
      }
      const step: Record<string, unknown> = {
        action: 'drag',
        from: parseEndpointArg(ctx.positionals[0]!),
        to: parseEndpointArg(ctx.positionals[1]!),
      };
      pickFlags(ctx.flags, step, { '--mode': 'mode' });
      return buildActSingleStepPlan(ctx, step);
    },
  },
  {
    spec: {
      name: 'scroll',
      group: 'interaction',
      summary: 'Scroll the viewport or an element container',
      usage:
        'stealthcdp scroll [up|down|left|right|top|bottom|intoView] [--ref e12] [--amount N] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      examples: [['scroll', 'down', '--amount', '400']],
      boolFlags: [...ACT_TOP_BOOL],
      valueFlags: [...ACT_TOP_VALUE, '--ref', '--amount'],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp scroll [up|down|left|right|top|bottom|intoView]');
      const dir = ctx.positionals[0] ?? 'down';
      const isScrollTo = ['top', 'bottom', 'intoView'].includes(dir);
      const step: Record<string, unknown> = isScrollTo
        ? { action: 'scroll', to: dir }
        : { action: 'scroll', direction: dir };
      pickFlags(ctx.flags, step, {
        '--ref': 'ref',
        ...(!isScrollTo ? { '--amount': ['amount', 'number'] as const } : {}),
      });
      return buildActSingleStepPlan(ctx, step, isScrollTo ? `scroll ${dir}` : 'scroll');
    },
  },
  {
    spec: {
      name: 'upload',
      group: 'interaction',
      summary: 'Attach one or more host uploadDir files to a file input ref',
      usage:
        'stealthcdp upload <ref> <file...> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
      examples: [['upload', 'e7', 'invoice.pdf', 'receipt.png']],
      boolFlags: [...ACT_TOP_BOOL],
      valueFlags: [...ACT_TOP_VALUE],
    },
    build(ctx) {
      if (ctx.positionals.length < 2) {
        throw new TypeError('Usage: stealthcdp upload <ref> <file...>');
      }
      return buildActSingleStepPlan(ctx, {
        action: 'upload',
        ref: ctx.positionals[0],
        files: ctx.positionals.slice(1),
      });
    },
  },
  {
    spec: {
      name: 'dialog',
      group: 'interaction',
      summary: 'Accept or dismiss an open JavaScript alert/confirm/prompt dialog',
      usage: 'stealthcdp dialog <accept|dismiss> [prompt] [--snap|--diff|--snapshot <json>]',
      examples: [
        ['dialog', 'accept', 'ok', '--snapshot', '{"mode":"interactive","root":"activeDialog"}'],
        ['dialog', 'dismiss'],
      ],
      boolFlags: [...CONN_BOOL, ...POST_SNAP_BOOL],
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
      summary: 'Send a complete browser_act JSON request object in a single MCP call',
      usage:
        'stealthcdp act (<jsonObject> | --stdin | --file <path>) [--tab t1] [--timeout MS] [--snap|--diff]',
      options: [
        '--stdin | --file <path>       read full browser_act JSON object (mutually exclusive with inline JSON)',
        '--tab <t1>                    shorthand for top-level tabId (conflicts with JSON tabId)',
        '--timeout <ms>                shorthand for top-level timeout (conflicts with JSON timeout)',
        '--snap | --diff               shorthand for top-level snapshot (conflicts with JSON snapshot)',
      ],
      notes: [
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
          '--tab',
          't1',
        ],
      ],
      boolFlags: [...CONN_BOOL, '--stdin', '--snap', '--diff'],
      valueFlags: [...CONN_VALUE, '--file', '--tab', '--timeout'],
    },
    async build(ctx) {
      const fromStdin = takeBoolFlag(ctx.flags, '--stdin') === true;
      const filePath = takeStringFlag(ctx.flags, '--file');
      const snapVal = takeBoolFlag(ctx.flags, '--snap');
      const diffVal = takeBoolFlag(ctx.flags, '--diff');
      if (snapVal !== undefined && diffVal !== undefined) {
        throw new TypeError('Conflict in stealthcdp act: specify at most one of --snap or --diff');
      }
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
            'Conflict in stealthcdp act: --tab cannot be combined with top-level JSON field "tabId"',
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
      if (snapVal !== undefined) {
        if (Object.hasOwn(parsed, 'snapshot')) {
          throw new TypeError(
            'Conflict in stealthcdp act: --snap cannot be combined with top-level JSON field "snapshot"',
          );
        }
        toolArgs.snapshot = snapVal;
      }
      if (diffVal !== undefined) {
        if (Object.hasOwn(parsed, 'snapshot')) {
          throw new TypeError(
            'Conflict in stealthcdp act: --diff cannot be combined with top-level JSON field "snapshot"',
          );
        }
        toolArgs.snapshot = diffVal ? { mode: 'diff' } : false;
      }
      return { kind: 'tool', toolName: 'browser_act', toolArgs, sourceCommand: 'act' };
    },
  },
];
