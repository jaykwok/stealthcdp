import {
  expectedFormatForExtension,
  resolveScreenshotOptions,
  type ScreenshotArgs,
} from '../../runtime/screenshot-options.ts';
import { LOAD_STATE_VALUES } from '../../runtime/validation.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from '../flags/connection.ts';
import { applyWaitCommandFlags } from '../flags/condition.ts';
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
import { applySnapFlags, SNAP_BOOL, SNAP_VALUE } from '../flags/snapshot.ts';
import { pickFlags, takeStringFlag } from '../parse.ts';
import type { CommandDefinition } from '../types.ts';

const LOAD_STATE_CHOICES = LOAD_STATE_VALUES.join('|');

export const OBSERVATION_COMMANDS: readonly CommandDefinition[] = [
  {
    spec: {
      name: 'snap',
      group: 'observation',
      summary: 'Read an accessibility + layout snapshot with [e12] refs and [sN] snapshot IDs',
      usage:
        'stealthcdp snap [--mode interactive|viewport|full|diff] [--since sN] [--frame-id f2|--frame-name <n>|--frame-url <pat>] [--root e12|--root-css <sel>|--root-role <r> [--root-name <n>] [--root-exact]] [--roles <csv>|--exclude-roles <csv>] [--include-boxes|--no-include-boxes] [--include-frame-list|--no-include-frame-list] [--exclude-disabled] [--exclude-readonly] [--exclude-offscreen] [--max-value-length N] [--include-viewport-churn] [--limit N] [--offset N]',
      options: [
        '--mode <interactive|viewport|full|diff>   snapshot mode (default interactive)',
        '--since <sN>                              diff against an explicit snapshot ID',
        '--frame-id <id>                           target frame by CDP ID or alias (f1, f2)',
        '--frame-name <name>                       target child iframe by exact iframe name',
        '--frame-url <pat>                         target child iframe by URL substring or * glob',
        '--root <ref>                              subtree root ref',
        '--root-css <selector>                     subtree root CSS selector (unique match, supports >>>)',
        '--root-role <role>                        subtree root ARIA role (unique match in AX tree)',
        '--root-name <name>                        accessible name for --root-role',
        '--root-exact                              exact accessible name match for --root-role',
        '--roles <r1,r2>                           include only matching ARIA roles (mutually exclusive with --exclude-roles)',
        '--exclude-roles <r1,r2>                   omit matching ARIA roles (mutually exclusive with --roles)',
        '--include-boxes | --no-include-boxes      explicitly include or omit bounding boxes',
        '--include-frame-list | --no-include-frame-list  include or omit tab frames list metadata (default true)',
        '--exclude-disabled                        omit disabled controls',
        '--exclude-readonly                        omit readonly controls except likely enabled picker triggers',
        '--exclude-offscreen                       omit nodes confirmed outside the viewport (independent of mode)',
        '--max-value-length <0-10000>              max characters retained in node value previews (default 500)',
        '--include-viewport-churn                  include offscreen/in-viewport flips in diffs',
        '--limit <N> / --offset <N>                paginate snapshot nodes',
      ],
      examples: [
        ['snap', '--mode', 'diff', '--exclude-readonly'],
        [
          'snap',
          '--mode',
          'interactive',
          '--exclude-offscreen',
          '--no-include-frame-list',
          '--max-value-length',
          '100',
        ],
        ['snap', '--root-role', 'form', '--root-name', 'Order'],
        ['snap', '--frame-name', 'checkout', '--no-include-boxes', '--limit', '80'],
      ],
      boolFlags: [...CONN_BOOL, ...SNAP_BOOL],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, ...FRAME_VALUE, ...SNAP_VALUE],
    },
    build(ctx) {
      ctx.assertMaxPositionals(
        0,
        'stealthcdp snap [--mode interactive|viewport|full|diff] [--since sN]',
      );
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      applySnapFlags(ctx.flags, toolArgs);
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_snapshot', toolArgs, sourceCommand: 'snap' };
    },
  },
  {
    spec: {
      name: 'find',
      group: 'observation',
      summary: 'Locate elements by CSS, text, ARIA role, or XPath across Shadow DOM and frames',
      usage:
        'stealthcdp find <css> | --css <sel> | --text <t> | --role <r> [--name <n>] | --xpath <x> [--exact] [--frame-id f2|--frame-name <n>|--frame-url <pat>|--all-frames] [--visible|--no-visible] [--enabled|--no-enabled] [--limit N]',
      options: [
        '--css / --text / --role / --xpath   choose one locator',
        '--name <n>                          accessible name (with --role)',
        '--exact                             exact match (with --role or --text)',
        '--frame-id / --frame-name / --frame-url  scope to one frame',
        '--all-frames                        search across all frames',
        '--visible | --no-visible            require visible or include hidden elements',
        '--enabled | --no-enabled            filter by enabled state',
        '--limit <N>                         maximum matches (1-50)',
      ],
      examples: [
        ['find', '--role', 'button', '--name', 'Submit', '--exact'],
        ['find', '--css', '.item', '--frame-name', 'checkout', '--no-visible', '--enabled'],
      ],
      boolFlags: [...CONN_BOOL, ...LOCATOR_BOOL, '--all-frames', '--visible', '--enabled'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        ...LOCATOR_VALUE,
        ...FRAME_VALUE,
        '--limit',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      const frameOpts = takeFrameFlags(ctx.flags);
      Object.assign(toolArgs, frameOpts);
      pickFlags(ctx.flags, toolArgs, {
        '--visible': ['visible', 'bool'],
        '--enabled': ['enabled', 'bool'],
        '--all-frames': ['allFrames', 'bool'],
        '--limit': ['limit', 'number'],
      });
      if (toolArgs.allFrames === true && hasAnyFrameTarget(frameOpts)) {
        throw new TypeError(
          'Specify either --all-frames or --frame-id/--frame-name/--frame-url in stealthcdp find, not both',
        );
      }
      const loc = takeLocatorFlags(ctx.flags, 'find', {
        positionalCss: ctx.positionals[0],
      });
      if (!loc.target) {
        throw new TypeError('Usage: stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      }
      toolArgs.target = loc.target;
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_find', toolArgs, sourceCommand: 'find' };
    },
  },
  {
    spec: {
      name: 'read',
      group: 'observation',
      summary: 'Batch-read live control values and states for 1-20 element refs',
      usage: 'stealthcdp read <ref...>',
      examples: [['read', 'e1', 'e2']],
      boolFlags: [...CONN_BOOL],
      valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE],
    },
    build(ctx) {
      if (!ctx.positionals.length) throw new TypeError('Usage: stealthcdp read <ref...>');
      const toolArgs: Record<string, unknown> = { refs: [...ctx.positionals] };
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_read', toolArgs, sourceCommand: 'read' };
    },
  },
  {
    spec: {
      name: 'wait',
      group: 'observation',
      summary: 'Wait for a fixed ms delay, a page condition, or both in sequence',
      usage:
        'stealthcdp wait [css] [--ms N] [--css <sel>|--text <t>|--role <r> [--name <n>]|--xpath <x>|--ref <e>|--text-gone <t>|--url <pat>|--load-state <s>] [--state <s>] [--frame-id f2|--frame-name <n>|--frame-url <pat>]',
      options: [
        '--ms <N>                      fixed wait duration in ms (may combine with one condition)',
        '--state <state>               visible (default) | attached | hidden | detached | enabled',
        '--text-gone <text>            wait until text disappears',
        '--url <pat>                   wait for URL substring or * glob',
        `--load-state <state>          ${LOAD_STATE_CHOICES}`,
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
      ],
      notes: [
        'For plain CSS overlays/masks, use --css ".mask" --state hidden (expect.modalGone only covers native JS and ARIA dialogs).',
      ],
      examples: [
        ['wait', '--ms', '200', '--css', '#ready', '--frame-name', 'checkout'],
        ['wait', '--css', '.mask', '--state', 'hidden'],
      ],
      boolFlags: [...CONN_BOOL, ...LOCATOR_BOOL],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        ...LOCATOR_VALUE,
        ...FRAME_VALUE,
        '--ms',
        '--ref',
        '--text-gone',
        '--url',
        '--load-state',
        '--state',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp wait [css] [--ms N] [--text <t>] ...');
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      applyWaitCommandFlags(ctx.flags, ctx.positionals, toolArgs);
      ctx.assertNoRemainingFlags();
      return { kind: 'tool', toolName: 'browser_wait', toolArgs, sourceCommand: 'wait' };
    },
  },
  {
    spec: {
      name: 'shot',
      group: 'observation',
      summary:
        'Capture a viewport, element (ref or locator), full-page, or Set-of-Marks screenshot',
      usage:
        'stealthcdp shot [local-file.jpg] [--save-as <name>] [--preset preview|original] [--ref e12 | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>] [--frame-id...] [--full-page] [--marks interactive|all] [--include-frames] [--format png|jpeg|webp] [--quality N] [--scale N] [--max-width N]',
      options: [
        '[local-file.jpg]              save image locally (mutually exclusive with --save-as; defaults to preview preset)',
        '--save-as <name>              save inside server downloadDir (automatically sets returnImage=false)',
        '--preset <preview|original>   preview (default: jpeg q80, max-width 1280) or original (lossless full-res png)',
        '--ref <e12>                   capture a single element by ref',
        ...LOCATOR_HELP_OPTIONS,
        ...FRAME_HELP_OPTIONS,
        '--full-page                   capture full scrollable page (supports --max-width)',
        '--marks interactive|all       overlay Set-of-Marks ref labels (png only, default max-width 1280)',
        '--include-frames              include child iframe elements in Set-of-Marks',
        '--format png|jpeg|webp        image format (overrides preset/extension; marks requires png)',
        '--quality <0-100>             compression quality (jpeg/webp only)',
        '--scale <0.1-4>               explicit capture scale factor (mutually exclusive with --max-width)',
        '--max-width <32-16384>        downscale maximum width in px',
      ],
      examples: [
        ['shot', 'preview.jpg'],
        ['shot', 'full.png', '--preset', 'original'],
        ['shot', 'marks.png', '--marks', 'interactive', '--include-frames', '--max-width', '1280'],
        ['shot', 'invoice.png', '--css', '#invoice'],
        ['shot', '--save-as', 'report.png'],
      ],
      boolFlags: [...CONN_BOOL, ...LOCATOR_BOOL, '--full-page', '--include-frames'],
      valueFlags: [
        ...CONN_VALUE,
        ...TAB_TIMEOUT_VALUE,
        ...LOCATOR_VALUE,
        ...FRAME_VALUE,
        '--preset',
        '--ref',
        '--marks',
        '--format',
        '--quality',
        '--scale',
        '--max-width',
        '--save-as',
      ],
    },
    build(ctx) {
      ctx.assertMaxPositionals(1, 'stealthcdp shot [file.jpg]');
      const toolArgs: Record<string, unknown> = {};
      if (ctx.tabId !== undefined) toolArgs.tabId = ctx.tabId;
      if (ctx.timeout !== undefined) toolArgs.timeout = ctx.timeout;
      const shotOutputPath = ctx.positionals[0];
      const serverSaveAs = takeStringFlag(ctx.flags, '--save-as');
      if (shotOutputPath !== undefined && serverSaveAs !== undefined) {
        throw new TypeError(
          'Specify either a local file path or server-side --save-as in stealthcdp shot, not both',
        );
      }
      const preset = takeStringFlag(ctx.flags, '--preset');
      if (preset !== undefined) {
        if (preset !== 'preview' && preset !== 'original') {
          throw new TypeError(
            `Invalid --preset value ${JSON.stringify(preset)} in stealthcdp shot (expected preview or original)`,
          );
        }
        toolArgs.preset = preset;
      }
      if (serverSaveAs !== undefined) {
        toolArgs.saveAs = serverSaveAs;
        toolArgs.returnImage = false;
      }
      const frameOpts = takeFrameFlags(ctx.flags);
      const loc = takeLocatorFlags(ctx.flags, 'shot');
      pickFlags(ctx.flags, toolArgs, {
        '--full-page': ['fullPage', 'bool'],
        '--include-frames': ['includeFrames', 'bool'],
        '--ref': 'ref',
        '--marks': 'marks',
        '--format': 'format',
        '--quality': ['quality', 'number'],
        '--scale': ['scale', 'number'],
        '--max-width': ['maxWidth', 'number'],
      });
      if (loc.target && toolArgs.ref !== undefined) {
        throw new TypeError('Specify either --ref or locator flags in stealthcdp shot, not both');
      }
      if (hasAnyFrameTarget(frameOpts) && !loc.target) {
        throw new TypeError(
          'stealthcdp shot requires a dynamic locator (--css, --role, --text, or --xpath) with --frame-id/--frame-name/--frame-url',
        );
      }
      if (loc.target) {
        toolArgs.target = loc.target;
        Object.assign(toolArgs, frameOpts);
      }
      const targetFileName = shotOutputPath ?? serverSaveAs;
      const extFormat = targetFileName ? expectedFormatForExtension(targetFileName) : undefined;
      if (
        toolArgs.marks === undefined &&
        toolArgs.format === undefined &&
        shotOutputPath !== undefined &&
        extFormat !== undefined
      ) {
        const effectivePreset = (toolArgs.preset as ScreenshotArgs['preset']) ?? 'preview';
        const defaultFmt = effectivePreset === 'preview' ? 'jpeg' : 'png';
        if (extFormat !== defaultFmt) toolArgs.format = extFormat;
      }
      // Delegate all shared option conflict checks (marks/fullPage/format/quality/scale/maxWidth/ext)
      // to `resolveScreenshotOptions`, passing local file path as synthetic `saveAs` for extension checks.
      resolveScreenshotOptions(
        {
          preset: toolArgs.preset as ScreenshotArgs['preset'],
          ref: toolArgs.ref as string | undefined,
          target: toolArgs.target as ScreenshotArgs['target'],
          frameId: toolArgs.frameId as string | undefined,
          frame: toolArgs.frame as ScreenshotArgs['frame'],
          fullPage: toolArgs.fullPage === true,
          marks: toolArgs.marks as ScreenshotArgs['marks'],
          includeFrames: toolArgs.includeFrames === true,
          format: toolArgs.format as ScreenshotArgs['format'],
          quality: toolArgs.quality as number | undefined,
          scale: toolArgs.scale as number | undefined,
          maxWidth: toolArgs.maxWidth as number | undefined,
          saveAs: targetFileName,
          returnImage: serverSaveAs === undefined,
        },
        { fileLabel: shotOutputPath !== undefined ? 'Output file' : '"saveAs"' },
      );
      ctx.assertNoRemainingFlags();
      return {
        kind: 'tool',
        toolName: 'browser_screenshot',
        toolArgs,
        ...(shotOutputPath !== undefined ? { shotOutputPath } : {}),
        sourceCommand: 'shot',
      };
    },
  },
];
