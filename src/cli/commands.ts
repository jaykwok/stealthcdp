import { loadStateSchema } from '../mcp/conditions.ts';
import {
  scriptArgSchema,
  scriptSourceSchema,
  waitForEnum,
  waitUntilSchema,
} from '../mcp/operations.ts';
import { expectedFormatForExtension } from '../mcp/screenshot.ts';
import { validateScriptFilePath } from '../mcp/scripts.ts';
import type { CliConnectionFlags, CliConnectionOverride } from './daemon.ts';
import {
  hasAnyFrameTarget,
  isPlainObject,
  parseArgv,
  parseEndpointArg,
  parseJsonFlag,
  parseNumberFlag,
  pickFlags,
  readJsonInput,
  takeBoolFlag,
  takeFrameFlags,
  takeLocatorFlags,
  takePostSnapshotFlags,
  takeStringFlag,
  takeTriStateBool,
  type CliStdin,
} from './parse.ts';

const WAIT_FOR_CHOICES = waitForEnum.options.join('|');
const WAIT_UNTIL_CHOICES = waitUntilSchema.unwrap().options.join('|');
const LOAD_STATE_CHOICES = loadStateSchema.options.join('|');

export type CliPlan =
  | { kind: 'daemon'; rest: readonly string[] }
  | {
      kind: 'tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      shotOutputPath?: string;
      sourceCommand: string;
    }
  | { kind: 'tools' }
  | { kind: 'describe'; toolName: string }
  | { kind: 'resource_list' }
  | { kind: 'resource_read'; uri: string };

export interface BuiltCliCommand {
  plan: CliPlan;
  connection: CliConnectionFlags;
  jsonOut: boolean;
}

export interface CommandHelpSpec {
  readonly name: string;
  readonly group:
    'navigation' | 'observation' | 'interaction' | 'scripts' | 'telemetry' | 'protocol' | 'daemon';
  readonly summary: string;
  readonly usage: string;
  readonly options?: readonly string[];
  readonly notes?: readonly string[];
  /** Executable argv examples (without leading `stealthcdp`) verified by unit tests. */
  readonly examples: readonly (readonly string[])[];
  readonly boolFlags: readonly string[];
  readonly valueFlags: readonly string[];
}

const CONN_BOOL = ['--json'] as const;
const CONN_VALUE = ['--lease', '--socket-path', '--token-env'] as const;
const TAB_TIMEOUT_VALUE = ['--tab', '--timeout'] as const;
const FRAME_VALUE = ['--frame', '--frame-name', '--frame-url'] as const;
const LOCATOR_BOOL = ['--exact'] as const;
const LOCATOR_VALUE = ['--role', '--name', '--text', '--css', '--xpath'] as const;
const POST_SNAP_BOOL = ['--snap', '--diff'] as const;
const POST_SNAP_VALUE = ['--snapshot'] as const;
const ACT_TOP_BOOL = [...CONN_BOOL, ...POST_SNAP_BOOL] as const;
const ACT_TOP_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  '--wait-for',
  '--expect',
  ...POST_SNAP_VALUE,
] as const;
const OPEN_VALUE = [
  ...CONN_VALUE,
  '--timeout',
  '--wait-until',
  '--expect',
  ...POST_SNAP_VALUE,
] as const;
const NAV_BOOL = [...CONN_BOOL, ...POST_SNAP_BOOL] as const;
const NAV_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  '--wait-until',
  '--expect',
  ...POST_SNAP_VALUE,
] as const;
const SCRIPT_BOOL = [...CONN_BOOL, '--main', '--overwrite', '--arg-stdin'] as const;
const SCRIPT_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  ...FRAME_VALUE,
  '--ref',
  '--arg',
  '--arg-file',
  '--save-as',
  '--encoding',
  '--min-bytes',
  '--expected-bytes',
] as const;

export const COMMAND_SPECS: readonly CommandHelpSpec[] = [
  // Navigation
  {
    name: 'open',
    group: 'navigation',
    summary: 'Open a tab (lazily starts local daemon and launches Chrome if needed)',
    usage:
      'stealthcdp open [url] [--background] [--wait-until <s>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    options: [
      '--background                open tab without stealing focus',
      `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
      '--expect <json>             verify destination condition after navigation',
      '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
    ],
    examples: [
      ['open', 'https://example.test', '--wait-until', 'domcontentloaded'],
      ['open', 'https://example.test', '--background', '--snap'],
    ],
    boolFlags: [...NAV_BOOL, '--background'],
    valueFlags: [...OPEN_VALUE],
  },
  {
    name: 'goto',
    group: 'navigation',
    summary: 'Navigate active or --tab <t1> tab to a URL',
    usage:
      'stealthcdp goto <url> [--reload] [--wait-until <s>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    options: [
      '--reload                    force full reload if already on same document/hash',
      `--wait-until <state>        ${WAIT_UNTIL_CHOICES}`,
      '--expect <json>             verify destination condition after navigation',
      '--snap | --diff | --snapshot <json>   attach post-navigation snapshot',
    ],
    examples: [
      [
        'goto',
        'https://example.test',
        '--wait-until',
        'domcontentloaded',
        '--expect',
        '{"target":{"css":"#ready"}}',
      ],
      ['goto', 'https://example.test/#v2', '--reload', '--diff'],
    ],
    boolFlags: [...NAV_BOOL, '--reload'],
    valueFlags: [...NAV_VALUE],
  },
  {
    name: 'back',
    group: 'navigation',
    summary: 'Navigate back in session history',
    usage: 'stealthcdp back [--wait-until <s>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['back', '--diff']],
    boolFlags: [...NAV_BOOL],
    valueFlags: [...NAV_VALUE],
  },
  {
    name: 'forward',
    group: 'navigation',
    summary: 'Navigate forward in session history',
    usage:
      'stealthcdp forward [--wait-until <s>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['forward', '--diff']],
    boolFlags: [...NAV_BOOL],
    valueFlags: [...NAV_VALUE],
  },
  {
    name: 'reload',
    group: 'navigation',
    summary: 'Reload the active or --tab <t1> tab',
    usage:
      'stealthcdp reload [--wait-until <s>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['reload', '--wait-until', 'load']],
    boolFlags: [...NAV_BOOL],
    valueFlags: [...NAV_VALUE],
  },
  {
    name: 'tabs',
    group: 'navigation',
    summary: 'List open tabs, frames, dialogs, and connection status without launching Chrome',
    usage: 'stealthcdp tabs [--filter <pat>] [--verbose]',
    options: [
      '--filter <pat>              substring or * glob matching tab URL or title',
      '--verbose                   include inputPolicy, lastInput, and readyState',
    ],
    examples: [['tabs'], ['tabs', '--filter', '*example*', '--verbose', '--json']],
    boolFlags: [...CONN_BOOL, '--verbose'],
    valueFlags: [...CONN_VALUE, '--filter'],
  },
  {
    name: 'close',
    group: 'navigation',
    summary: 'Close a specific tab (explicit tabId) or the whole browser',
    usage: 'stealthcdp close <tabId> | --tab <tabId> | browser | --all',
    options: ['--all                       close the entire browser (requires admin extension)'],
    examples: [
      ['close', 't1'],
      ['close', 'browser'],
    ],
    boolFlags: [...CONN_BOOL, '--all'],
    valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE],
  },

  // Observation
  {
    name: 'snap',
    group: 'observation',
    summary: 'Read an accessibility + layout snapshot with [e12] refs and [sN] snapshot IDs',
    usage:
      'stealthcdp snap [--full|--viewport|--diff] [--since sN] [--frame f2|--frame-name <n>|--frame-url <pat>] [--root e12] [--boxes|--no-boxes] [--exclude-disabled] [--exclude-readonly] [--include-viewport-churn] [--limit N] [--offset N]',
    options: [
      '--full | --viewport | --diff     snapshot mode (default interactive)',
      '--since <sN>                     diff against an explicit snapshot ID',
      '--frame <id>                     target frame by CDP ID or alias (f1, f2)',
      '--frame-name <name>              target child iframe by exact iframe name',
      '--frame-url <pat>                target child iframe by URL substring or * glob',
      '--root <ref>                     subtree root ref',
      '--boxes | --no-boxes             explicitly include or omit bounding boxes',
      '--exclude-disabled               omit disabled controls',
      '--exclude-readonly               omit readonly controls',
      '--include-viewport-churn         include offscreen/in-viewport flips in diffs',
      '--limit <N> / --offset <N>       paginate snapshot nodes',
    ],
    examples: [
      ['snap', '--diff', '--exclude-readonly'],
      ['snap', '--frame-name', 'checkout', '--no-boxes', '--limit', '80'],
    ],
    boolFlags: [
      ...CONN_BOOL,
      '--full',
      '--viewport',
      '--diff',
      '--boxes',
      '--no-boxes',
      '--exclude-disabled',
      '--exclude-readonly',
      '--include-viewport-churn',
    ],
    valueFlags: [
      ...CONN_VALUE,
      ...TAB_TIMEOUT_VALUE,
      ...FRAME_VALUE,
      '--since',
      '--root',
      '--limit',
      '--offset',
    ],
  },
  {
    name: 'find',
    group: 'observation',
    summary: 'Locate elements by CSS, text, ARIA role, or XPath across Shadow DOM and frames',
    usage:
      'stealthcdp find <css> | --css <sel> | --text <t> | --role <r> [--name <n>] | --xpath <x> [--exact] [--frame f2|--frame-name <n>|--frame-url <pat>|--all-frames] [--visible|--no-visible] [--enabled|--disabled] [--limit N]',
    options: [
      '--css / --text / --role / --xpath   choose one locator',
      '--name <n>                          accessible name (with --role)',
      '--exact                             exact match (with --role or --text)',
      '--frame / --frame-name / --frame-url  scope to one frame',
      '--all-frames                        search across all frames',
      '--visible | --no-visible            require visible or include hidden elements',
      '--enabled | --disabled              filter by enabled state',
      '--limit <N>                         maximum matches (1-50)',
    ],
    examples: [
      ['find', '--role', 'button', '--name', 'Submit', '--exact'],
      ['find', '--css', '.item', '--frame-name', 'checkout', '--no-visible', '--enabled'],
    ],
    boolFlags: [
      ...CONN_BOOL,
      ...LOCATOR_BOOL,
      '--all-frames',
      '--visible',
      '--no-visible',
      '--enabled',
      '--disabled',
    ],
    valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE, '--limit'],
  },
  {
    name: 'read',
    group: 'observation',
    summary: 'Batch-read live control values and states for 1-20 element refs',
    usage: 'stealthcdp read <ref...>',
    examples: [['read', 'e1', 'e2']],
    boolFlags: [...CONN_BOOL],
    valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE],
  },
  {
    name: 'wait',
    group: 'observation',
    summary: 'Wait for a fixed ms delay, a page condition, or both in sequence',
    usage:
      'stealthcdp wait [css] [--ms N] [--css <sel>|--text <t>|--role <r> [--name <n>]|--xpath <x>|--ref <e>|--text-gone <t>|--url <pat>|--load-state <s>] [--state <s>] [--frame f2|--frame-name <n>|--frame-url <pat>]',
    options: [
      '--ms <N>                      fixed wait duration in ms (may combine with one condition)',
      '--state <state>               visible (default) | attached | hidden | detached | enabled',
      '--text-gone <text>            wait until text disappears',
      '--url <pat>                   wait for URL substring or * glob',
      `--load-state <state>          ${LOAD_STATE_CHOICES}`,
      '--frame / --frame-name / --frame-url  child frame scope (requires a condition)',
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
  {
    name: 'shot',
    group: 'observation',
    summary: 'Capture a viewport, element (ref or locator), full-page, or Set-of-Marks screenshot',
    usage:
      'stealthcdp shot [local-file.png] [--save-as <name>] [--preview|--original] [--ref e12 | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>] [--frame...] [--full-page] [--marks interactive|all] [--include-frames] [--format png|jpeg|webp] [--quality N] [--scale N] [--max-width N]',
    options: [
      '[local-file.png]              save image locally (mutually exclusive with --save-as; defaults to full-res original)',
      '--save-as <name>              save inside server downloadDir (automatically sets returnImage=false)',
      '--preview                     compact visual preview preset (jpeg q80, max-width 1280)',
      '--original                    lossless full-resolution preset (png unless format/extension overrides)',
      '--ref <e12>                   capture a single element by ref',
      '--css / --role / --text / --xpath   capture a unique visible element by dynamic locator',
      '--frame / --frame-name / --frame-url  child frame scope (with dynamic locator only)',
      '--full-page                   capture full scrollable page (supports --max-width)',
      '--marks interactive|all       overlay Set-of-Marks ref labels (png only, default max-width 1280)',
      '--include-frames              include child iframe elements in Set-of-Marks',
      '--format png|jpeg|webp        image format (overrides preset/extension; marks requires png)',
      '--quality <0-100>             compression quality (jpeg/webp only)',
      '--scale <0.1-4>               explicit capture scale factor (mutually exclusive with --max-width)',
      '--max-width <32-16384>        downscale maximum width in px',
    ],
    examples: [
      ['shot', 'preview.jpg', '--preview'],
      ['shot', 'marks.png', '--marks', 'interactive', '--include-frames', '--max-width', '1280'],
      ['shot', 'invoice.png', '--css', '#invoice'],
      ['shot', '--save-as', 'report.png'],
    ],
    boolFlags: [
      ...CONN_BOOL,
      ...LOCATOR_BOOL,
      '--full-page',
      '--include-frames',
      '--preview',
      '--original',
    ],
    valueFlags: [
      ...CONN_VALUE,
      ...TAB_TIMEOUT_VALUE,
      ...LOCATOR_VALUE,
      ...FRAME_VALUE,
      '--ref',
      '--marks',
      '--format',
      '--quality',
      '--scale',
      '--max-width',
      '--save-as',
    ],
  },

  // Interaction
  {
    name: 'click',
    group: 'interaction',
    summary: 'Click an element ref, x,y coordinates, or a unique dynamic locator',
    usage:
      'stealthcdp click <ref|x,y> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x> [--frame f2|--frame-name <n>|--frame-url <pat>] [--right] [--double] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    options: [
      '--right / --double            right-click or double-click',
      '--css / --role / --text / --xpath   dynamic target locator (mutually exclusive with positional ref/x,y)',
      '--frame / --frame-name / --frame-url  child frame scope (with dynamic locator only)',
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
  {
    name: 'fill',
    group: 'interaction',
    summary:
      'Replace field text on a ref or dynamic target, using inline text or host uploadDir --text-file',
    usage:
      'stealthcdp fill (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) (<text...> | --text-file <relPath>) [--frame...] [--submit] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    options: [
      '--text-file <relPath>         read UTF-8 text from host uploadDir (never read client-side)',
      '--submit                      press Enter after filling',
      '--css / --role / --text / --xpath   dynamic target locator (replaces positional <ref>)',
      '--frame / --frame-name / --frame-url  child frame scope (with dynamic locator only)',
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
  {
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
  {
    name: 'press',
    group: 'interaction',
    summary: 'Press a keyboard key or chord (e.g. Enter, Control+a)',
    usage:
      'stealthcdp press <key> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['press', 'Enter', '--diff']],
    boolFlags: [...ACT_TOP_BOOL],
    valueFlags: [...ACT_TOP_VALUE],
  },
  {
    name: 'select',
    group: 'interaction',
    summary: 'Select one or more option values on a <select> ref or dynamic locator',
    usage:
      'stealthcdp select (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) <value...> [--frame...] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [
      ['select', 'e5', 'US'],
      ['select', '--css', '#country', '--frame-name', 'checkout', 'US'],
    ],
    boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL],
    valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE],
  },
  {
    name: 'check',
    group: 'interaction',
    summary: 'Check or uncheck a checkbox/radio ref or dynamic locator',
    usage:
      'stealthcdp check (<ref> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>) [--uncheck] [--frame...] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [
      ['check', 'e8'],
      ['check', '--role', 'checkbox', '--name', 'Accept', '--uncheck'],
    ],
    boolFlags: [...ACT_TOP_BOOL, ...LOCATOR_BOOL, '--uncheck'],
    valueFlags: [...ACT_TOP_VALUE, ...LOCATOR_VALUE, ...FRAME_VALUE],
  },
  {
    name: 'hover',
    group: 'interaction',
    summary: 'Hover an element ref or x,y coordinates',
    usage:
      'stealthcdp hover <ref|x,y> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['hover', 'e4']],
    boolFlags: [...ACT_TOP_BOOL],
    valueFlags: [...ACT_TOP_VALUE],
  },
  {
    name: 'drag',
    group: 'interaction',
    summary: 'Drag from one ref/coordinate to another',
    usage:
      'stealthcdp drag <fromRef|x,y> <toRef|x,y> [--mode pointer|html5] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['drag', 'e2', 'e9', '--mode', 'html5']],
    boolFlags: [...ACT_TOP_BOOL],
    valueFlags: [...ACT_TOP_VALUE, '--mode'],
  },
  {
    name: 'scroll',
    group: 'interaction',
    summary: 'Scroll the viewport or an element container',
    usage:
      'stealthcdp scroll [up|down|left|right|top|bottom|intoView] [--ref e12] [--amount N] [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['scroll', 'down', '--amount', '400']],
    boolFlags: [...ACT_TOP_BOOL],
    valueFlags: [...ACT_TOP_VALUE, '--ref', '--amount'],
  },
  {
    name: 'upload',
    group: 'interaction',
    summary: 'Attach one or more host uploadDir files to a file input ref',
    usage:
      'stealthcdp upload <ref> <file...> [--wait-for <m>] [--expect <json>] [--snap|--diff|--snapshot <json>]',
    examples: [['upload', 'e7', 'invoice.pdf', 'receipt.png']],
    boolFlags: [...ACT_TOP_BOOL],
    valueFlags: [...ACT_TOP_VALUE],
  },
  {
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
  {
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

  // Scripts
  {
    name: 'eval',
    group: 'scripts',
    summary: 'Run an inline JS script or --script-file via browser_evaluate',
    usage:
      'stealthcdp eval (<js> | --script-file <file>) [--frame f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--main] [--save-as <name> [--overwrite] [--encoding <e>] [--min-bytes N] [--expected-bytes N]]',
    options: [
      '--script-file <file>          run a scriptFile via browser_evaluate (use "run" for whitelisted browser_run_script)',
      '--frame / --frame-name / --frame-url  evaluate inside a child frame',
      '--ref <e12>                   bind element ref as "el"',
      '--arg <json> | --arg-file <path> | --arg-stdin  pass JSON argument (<=32768 JSON chars; --arg-file reads a local UTF-8 file)',
      '--main                        run in page main world instead of isolated world',
      '--save-as <name>              save output inside server downloadDir',
      '--overwrite / --encoding / --min-bytes / --expected-bytes  require --save-as',
    ],
    examples: [
      ['eval', 'return document.title', '--frame-name', 'checkout'],
      ['eval', '--script-file', 'extract.js', '--save-as', 'report.json', '--min-bytes', '2'],
    ],
    boolFlags: [...SCRIPT_BOOL],
    valueFlags: [...SCRIPT_VALUE, '--script-file'],
  },
  {
    name: 'run',
    group: 'scripts',
    summary:
      'Run a host-whitelisted script from --script-dir via browser_run_script (never falls back to eval)',
    usage:
      'stealthcdp run <scriptFile> [--frame f2|--frame-name <n>|--frame-url <pat>] [--ref e12] [--arg <json> | --arg-file <path> | --arg-stdin] [--main] [--save-as <name> [--overwrite] [--encoding <e>] [--min-bytes N] [--expected-bytes N]]',
    options: [
      '--frame / --frame-name / --frame-url  run inside a child frame',
      '--ref <e12>                   bind element ref as "el"',
      '--arg <json> | --arg-file <path> | --arg-stdin  pass JSON argument (<=32768 JSON chars; --arg-file reads a local UTF-8 file)',
      '--main                        run in page main world instead of isolated world',
      '--save-as <name>              save output inside server downloadDir',
      '--overwrite / --encoding / --min-bytes / --expected-bytes  require --save-as',
    ],
    notes: [
      'Requires the daemon/server to enable --script-dir <dir> --extensions run_script explicitly.',
      'Prefer --arg-file <path> (UTF-8) or --arg-stdin over inline --arg when quoting JSON in Windows PowerShell 5.1.',
    ],
    examples: [
      [
        'run',
        'extract.js',
        '--frame-name',
        'checkout',
        '--save-as',
        'result.json',
        '--min-bytes',
        '10',
      ],
    ],
    boolFlags: [...SCRIPT_BOOL],
    valueFlags: [...SCRIPT_VALUE],
  },

  // Telemetry & Downloads
  {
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
  {
    name: 'net',
    group: 'telemetry',
    summary: 'Control network capture, read entries, or fetch a captured response body',
    usage:
      'stealthcdp net [start|stop|read|clear|body] [--filter <pat>] [--errors] [--resource-types <t1,t2>] [--limit N] [--request-id <id>] [--max-bytes N]',
    options: [
      'read: --filter, --errors, --resource-types <csv>, --limit <N>',
      'body: --request-id <id> [--max-bytes <N>] (requires server --allow-network-body)',
      'start | stop | clear: control per-tab network recording',
    ],
    examples: [
      ['net', 'read', '--errors', '--resource-types', 'Fetch,XHR', '--limit', '20'],
      ['net', 'body', '--request-id', 'req-1', '--max-bytes', '4096'],
    ],
    boolFlags: [...CONN_BOOL, '--errors'],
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
  {
    name: 'console',
    group: 'telemetry',
    summary: 'Control console capture or read recorded browser log entries',
    usage:
      'stealthcdp console [start|stop|read|clear] [--filter <pat>] [--errors] [--levels <l1,l2>] [--limit N] [--runtime]',
    options: [
      'read: --filter, --errors, --levels <verbose|info|warning|error>, --limit <N>',
      'start: --runtime (requires server --allow-console-runtime)',
    ],
    examples: [
      ['console', 'read', '--levels', 'warning,error', '--limit', '20'],
      ['console', 'start'],
    ],
    boolFlags: [...CONN_BOOL, '--errors', '--runtime'],
    valueFlags: [...CONN_VALUE, ...TAB_TIMEOUT_VALUE, '--filter', '--limit', '--levels'],
  },

  // Generic MCP protocol discovery & invocation
  {
    name: 'tools',
    group: 'protocol',
    summary:
      'List MCP tools exposed by the connected daemon/server (compact, without full schemas)',
    usage: 'stealthcdp tools [--json]',
    examples: [['tools'], ['tools', '--json']],
    boolFlags: [...CONN_BOOL],
    valueFlags: [...CONN_VALUE],
  },
  {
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
  {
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
  {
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

  // Daemon lifecycle
  {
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
];

const SPEC_BY_NAME = new Map<string, CommandHelpSpec>(
  COMMAND_SPECS.map((spec) => [spec.name, spec]),
);

export const CLI_SUBCOMMANDS = new Set<string>(COMMAND_SPECS.map((spec) => spec.name));

const ALL_KNOWN_BOOL_FLAGS = new Set<string>(COMMAND_SPECS.flatMap((spec) => spec.boolFlags));
const ALL_KNOWN_VALUE_FLAGS = new Set<string>(COMMAND_SPECS.flatMap((spec) => spec.valueFlags));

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

function parseJsonObjectFlag(flag: string, raw: string): Record<string, unknown> {
  const parsed = parseJsonFlag(flag, raw);
  if (!isPlainObject(parsed)) {
    throw new TypeError(`Option ${flag} requires a JSON object`);
  }
  return parsed;
}

function applySaveAsFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
): void {
  const saveAsName = takeStringFlag(flags, '--save-as');
  const overwrite = takeBoolFlag(flags, '--overwrite');
  const encoding = takeStringFlag(flags, '--encoding');
  const minBytesRaw = takeStringFlag(flags, '--min-bytes');
  const expectedBytesRaw = takeStringFlag(flags, '--expected-bytes');
  if (
    (overwrite !== undefined ||
      encoding !== undefined ||
      minBytesRaw !== undefined ||
      expectedBytesRaw !== undefined) &&
    saveAsName === undefined
  ) {
    throw new TypeError(
      '--overwrite, --encoding, --min-bytes, and --expected-bytes require --save-as <name>',
    );
  }
  if (saveAsName !== undefined) {
    const saveAs: Record<string, unknown> = { name: saveAsName };
    if (overwrite === true) saveAs.overwrite = true;
    else if (overwrite === false) saveAs.overwrite = false;
    if (encoding !== undefined) saveAs.encoding = encoding;
    if (minBytesRaw !== undefined) saveAs.minBytes = parseNumberFlag('--min-bytes', minBytesRaw);
    if (expectedBytesRaw !== undefined) {
      saveAs.expectedBytes = parseNumberFlag('--expected-bytes', expectedBytesRaw);
    }
    toolArgs.saveAs = saveAs;
  }
}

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

function applyNavTopFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
): void {
  const waitUntil = takeStringFlag(flags, '--wait-until');
  if (waitUntil !== undefined) toolArgs.waitUntil = waitUntil;
  const expectRaw = takeStringFlag(flags, '--expect');
  if (expectRaw !== undefined) toolArgs.expect = parseJsonObjectFlag('--expect', expectRaw);
  const snapshot = takePostSnapshotFlags(flags);
  if (snapshot !== undefined) toolArgs.snapshot = snapshot;
}

async function applyScriptExecutionFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
  cmd: 'eval' | 'run',
  assertNoRemainingFlags: (label?: string) => void,
  stdin: CliStdin,
  signal?: AbortSignal,
): Promise<void> {
  Object.assign(toolArgs, takeFrameFlags(flags));
  pickFlags(flags, toolArgs, { '--ref': 'ref' });
  const inlineArg = takeStringFlag(flags, '--arg');
  const argFile = takeStringFlag(flags, '--arg-file');
  const argFromStdin = takeBoolFlag(flags, '--arg-stdin') === true;
  if (takeBoolFlag(flags, '--main')) toolArgs.world = 'main';
  applySaveAsFlags(flags, toolArgs);
  assertNoRemainingFlags(cmd);
  const parsedArg = await readJsonInput({
    inline: inlineArg,
    fromStdin: argFromStdin,
    filePath: argFile,
    stdin,
    label: cmd,
    required: false,
    signal,
    flags: { inline: '--arg', stdin: '--arg-stdin', file: '--arg-file' },
  });
  if (parsedArg !== undefined) {
    const checked = scriptArgSchema.safeParse(parsedArg);
    if (!checked.success) {
      throw new RangeError(
        checked.error.issues[0]?.message ?? `Invalid arg value for stealthcdp ${cmd}`,
      );
    }
    toolArgs.arg = checked.data;
  }
}

export async function buildCliPlan(
  rawArgs: readonly string[],
  stdin: CliStdin,
  connection?: CliConnectionOverride,
  signal?: AbortSignal,
): Promise<BuiltCliCommand> {
  const cmd = rawArgs[0]!;
  const rest = rawArgs.slice(1);
  if (cmd === 'batch') {
    throw new TypeError(
      'stealthcdp batch was removed in v0.5.0; migrate to "stealthcdp act" with a browser_act JSON object (e.g. stealthcdp act \'{"steps":[{"action":"wait","ms":50}]}\' or --stdin / --file)',
    );
  }
  const spec = SPEC_BY_NAME.get(cmd);
  if (!spec) {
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

  const { flags, positionals } = parseArgv(rest, {
    boolFlags: new Set(spec.boolFlags),
    valueFlags: new Set(spec.valueFlags),
    knownBoolFlags: ALL_KNOWN_BOOL_FLAGS,
    knownValueFlags: ALL_KNOWN_VALUE_FLAGS,
    commandLabel: cmd,
  });

  const jsonOut = takeBoolFlag(flags, '--json') === true;
  const leaseId = takeStringFlag(flags, '--lease') ?? connection?.leaseId ?? 'cli';
  const explicitSocketPath = takeStringFlag(flags, '--socket-path');
  if (explicitSocketPath !== undefined && !explicitSocketPath.trim()) {
    throw new TypeError('Option --socket-path requires a non-empty path');
  }
  const socketPath = explicitSocketPath ?? connection?.path;
  const tokenEnv = takeStringFlag(flags, '--token-env') ?? 'STEALTHCDP_MCP_TOKEN';
  const connFlags: CliConnectionFlags = { leaseId, socketPath, tokenEnv };

  const tabId = takeStringFlag(flags, '--tab');
  const timeoutRaw = takeStringFlag(flags, '--timeout');
  const timeout = timeoutRaw !== undefined ? parseNumberFlag('--timeout', timeoutRaw) : undefined;

  const assertMaxPositionals = (max: number, usage: string): void => {
    if (positionals.length > max) {
      throw new TypeError(`Unexpected extra argument(s) in stealthcdp ${cmd}; usage: ${usage}`);
    }
  };
  const assertNoRemainingFlags = (label = cmd): void => {
    if (flags.size > 0) {
      throw new TypeError(`Option ${[...flags.keys()][0]} is not supported by stealthcdp ${label}`);
    }
  };

  // Generic discovery & resource commands
  if (cmd === 'tools') {
    assertMaxPositionals(0, 'stealthcdp tools [--json]');
    assertNoRemainingFlags();
    return { plan: { kind: 'tools' }, connection: connFlags, jsonOut };
  }
  if (cmd === 'describe') {
    if (positionals.length !== 1) {
      throw new TypeError('Usage: stealthcdp describe <toolName>');
    }
    assertNoRemainingFlags();
    return {
      plan: { kind: 'describe', toolName: positionals[0]! },
      connection: connFlags,
      jsonOut,
    };
  }
  if (cmd === 'resource') {
    const sub = positionals[0] ?? 'list';
    assertNoRemainingFlags();
    if (sub === 'list') {
      if (positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp resource list');
      }
      return { plan: { kind: 'resource_list' }, connection: connFlags, jsonOut };
    }
    if (sub === 'read') {
      if (positionals.length !== 2) {
        throw new TypeError('Usage: stealthcdp resource read <uri>');
      }
      return {
        plan: { kind: 'resource_read', uri: positionals[1]! },
        connection: connFlags,
        jsonOut,
      };
    }
    throw new TypeError(`Usage: stealthcdp resource [list | read <uri>] (got: ${sub})`);
  }

  // Generic MCP call (strict 6-option whitelist, verbatim JSON arguments)
  if (cmd === 'call') {
    const fromStdin = takeBoolFlag(flags, '--stdin') === true;
    const filePath = takeStringFlag(flags, '--file');
    assertNoRemainingFlags('call');
    if (positionals.length === 0 || positionals.length > 2) {
      throw new TypeError(
        'Usage: stealthcdp call <toolName> [<jsonObject> | --stdin | --file <path>]',
      );
    }
    const toolName = positionals[0]!;
    const parsed = await readJsonInput({
      inline: positionals[1],
      fromStdin,
      filePath,
      stdin,
      label: 'call',
      required: false,
      signal,
    });
    let toolArgs: Record<string, unknown>;
    if (parsed === undefined) {
      toolArgs = {};
    } else if (!isPlainObject(parsed)) {
      throw new TypeError('stealthcdp call expects a JSON object of tool arguments');
    } else {
      toolArgs = parsed;
    }
    return {
      plan: { kind: 'tool', toolName, toolArgs, sourceCommand: 'call' },
      connection: connFlags,
      jsonOut,
    };
  }

  // Full browser_act object invocation with strict top-level conflict checks
  if (cmd === 'act') {
    const fromStdin = takeBoolFlag(flags, '--stdin') === true;
    const filePath = takeStringFlag(flags, '--file');
    const snapVal = takeBoolFlag(flags, '--snap');
    const diffVal = takeBoolFlag(flags, '--diff');
    if (snapVal !== undefined && diffVal !== undefined) {
      throw new TypeError('Conflict in stealthcdp act: specify at most one of --snap or --diff');
    }
    assertMaxPositionals(1, 'stealthcdp act (<jsonObject> | --stdin | --file <path>)');
    assertNoRemainingFlags('act');
    const parsed = await readJsonInput({
      inline: positionals[0],
      fromStdin,
      filePath,
      stdin,
      label: 'act',
      required: true,
      signal,
    });
    if (!isPlainObject(parsed)) {
      throw new TypeError('stealthcdp act expects a JSON object matching browser_act arguments');
    }
    const toolArgs: Record<string, unknown> = { ...parsed };
    if (tabId !== undefined) {
      if (Object.hasOwn(parsed, 'tabId')) {
        throw new TypeError(
          'Conflict in stealthcdp act: --tab cannot be combined with top-level JSON field "tabId"',
        );
      }
      toolArgs.tabId = tabId;
    }
    if (timeout !== undefined) {
      if (Object.hasOwn(parsed, 'timeout')) {
        throw new TypeError(
          'Conflict in stealthcdp act: --timeout cannot be combined with top-level JSON field "timeout"',
        );
      }
      toolArgs.timeout = timeout;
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
    return {
      plan: { kind: 'tool', toolName: 'browser_act', toolArgs, sourceCommand: 'act' },
      connection: connFlags,
      jsonOut,
    };
  }

  let toolName: string;
  const toolArgs: Record<string, unknown> = {};
  if (tabId !== undefined) toolArgs.tabId = tabId;
  if (timeout !== undefined) toolArgs.timeout = timeout;
  let shotOutputPath: string | undefined;

  const actStep = (step: Record<string, unknown>): string => {
    toolArgs.steps = [step];
    applyActTopFlags(flags, toolArgs);
    return 'browser_act';
  };

  switch (cmd) {
    case 'open':
      assertMaxPositionals(1, 'stealthcdp open [url] [--background]');
      toolName = 'browser_navigate';
      toolArgs.action = 'open';
      if (positionals[0]) toolArgs.url = positionals[0];
      if (takeBoolFlag(flags, '--background')) toolArgs.background = true;
      applyNavTopFlags(flags, toolArgs);
      break;
    case 'goto':
      if (!positionals[0] || positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp goto <url>');
      }
      toolName = 'browser_navigate';
      toolArgs.action = 'goto';
      toolArgs.url = positionals[0];
      if (takeBoolFlag(flags, '--reload')) toolArgs.reloadIfSameDocument = true;
      applyNavTopFlags(flags, toolArgs);
      break;
    case 'back':
    case 'forward':
    case 'reload':
      assertMaxPositionals(0, `stealthcdp ${cmd}`);
      toolName = 'browser_navigate';
      toolArgs.action = cmd;
      applyNavTopFlags(flags, toolArgs);
      break;
    case 'tabs':
      assertMaxPositionals(0, 'stealthcdp tabs [--filter <pat>] [--verbose]');
      toolName = 'browser_tabs';
      pickFlags(flags, toolArgs, { '--filter': 'filter' });
      if (takeBoolFlag(flags, '--verbose')) toolArgs.verbose = true;
      break;
    case 'close': {
      const closeAll = takeBoolFlag(flags, '--all') === true;
      assertNoRemainingFlags('close');
      if (positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp close <tabId> | --tab <tabId> | browser | --all');
      }
      if (closeAll) {
        if (positionals.length > 0 || tabId !== undefined) {
          throw new TypeError('Cannot combine --all with a tabId or browser target in close');
        }
        toolName = 'browser_admin';
        toolArgs.command = { action: 'close_browser' };
        delete toolArgs.tabId;
      } else if (positionals[0] === 'browser') {
        if (tabId !== undefined) {
          throw new TypeError('Cannot combine --tab with browser in close');
        }
        toolName = 'browser_admin';
        toolArgs.command = { action: 'close_browser' };
        delete toolArgs.tabId;
      } else if (positionals[0] || tabId !== undefined) {
        if (positionals[0] && tabId !== undefined) {
          throw new TypeError('Pass either a positional tabId or --tab <id>, not both');
        }
        const targetTab = positionals[0] ?? tabId!;
        if (targetTab === 'active') {
          throw new TypeError(
            'stealthcdp close requires an explicit tabId such as "t1", not "active"',
          );
        }
        toolName = 'browser_close_tab';
        toolArgs.tabId = targetTab;
      } else {
        throw new TypeError('Usage: stealthcdp close <tabId> | --tab <tabId> | browser | --all');
      }
      break;
    }
    case 'snap': {
      assertMaxPositionals(0, 'stealthcdp snap [--full|--viewport|--diff] [--since sN]');
      const wantDiff = takeBoolFlag(flags, '--diff') === true;
      const wantFull = takeBoolFlag(flags, '--full') === true;
      const wantViewport = takeBoolFlag(flags, '--viewport') === true;
      if ([wantDiff, wantFull, wantViewport].filter(Boolean).length > 1) {
        throw new TypeError('Specify at most one of --diff, --full, or --viewport in snap');
      }
      toolName = 'browser_snapshot';
      toolArgs.mode = wantDiff
        ? 'diff'
        : wantFull
          ? 'full'
          : wantViewport
            ? 'viewport'
            : 'interactive';
      const boxes = takeTriStateBool(flags, '--boxes', '--no-boxes');
      if (boxes !== undefined) toolArgs.includeBoxes = boxes;
      Object.assign(toolArgs, takeFrameFlags(flags));
      pickFlags(flags, toolArgs, {
        '--exclude-disabled': ['excludeDisabled', 'bool'],
        '--exclude-readonly': ['excludeReadonly', 'bool'],
        '--include-viewport-churn': ['includeViewportChurn', 'bool'],
        '--since': 'since',
        '--root': 'root',
        '--limit': ['limit', 'number'],
        '--offset': ['offset', 'number'],
      });
      break;
    }
    case 'find': {
      assertMaxPositionals(1, 'stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      if (positionals.length && flags.has('--role')) {
        throw new TypeError(
          'Positional role name was removed in v0.5.0. Pass --name <name> with --role.',
        );
      }
      toolName = 'browser_find';
      const frameOpts = takeFrameFlags(flags);
      Object.assign(toolArgs, frameOpts);
      const visible = takeTriStateBool(flags, '--visible', '--no-visible');
      if (visible !== undefined) toolArgs.visible = visible;
      const enabled = takeTriStateBool(flags, '--enabled', '--disabled');
      if (enabled !== undefined) toolArgs.enabled = enabled;
      pickFlags(flags, toolArgs, {
        '--all-frames': ['allFrames', 'bool'],
        '--limit': ['limit', 'number'],
      });
      if (toolArgs.allFrames === true && hasAnyFrameTarget(frameOpts)) {
        throw new TypeError(
          'Specify either --all-frames or --frame/--frame-name/--frame-url in stealthcdp find, not both',
        );
      }
      const loc = takeLocatorFlags(flags, 'find', {
        positionalCss: positionals[0],
      });
      if (!loc.target) {
        throw new TypeError('Usage: stealthcdp find <css> | --text <t> | --role <r> [--name <n>]');
      }
      toolArgs.target = loc.target;
      break;
    }
    case 'read':
      if (!positionals.length) throw new TypeError('Usage: stealthcdp read <ref...>');
      toolName = 'browser_read';
      toolArgs.refs = positionals;
      break;
    case 'wait': {
      assertMaxPositionals(1, 'stealthcdp wait [css] [--ms N] [--text <t>] ...');
      toolName = 'browser_wait';
      const msVal = takeStringFlag(flags, '--ms');
      if (msVal !== undefined) {
        toolArgs.ms = parseNumberFlag('--ms', msVal);
      }
      const frameOpts = takeFrameFlags(flags);
      const stateVal = takeStringFlag(flags, '--state');
      const stateOpt = stateVal !== undefined ? { state: stateVal } : {};
      const loc = takeLocatorFlags(flags, 'wait', {
        ...(positionals.length > 0 ? { positionalCss: positionals[0] } : {}),
      });
      const condCandidates: Array<Record<string, unknown>> = [];
      const refVal = takeStringFlag(flags, '--ref');
      const urlVal = takeStringFlag(flags, '--url');
      const textGoneVal = takeStringFlag(flags, '--text-gone');
      const loadStateVal = takeStringFlag(flags, '--load-state');
      const hasElementTarget = loc.target !== undefined || refVal !== undefined;
      if (stateVal !== undefined && !hasElementTarget) {
        throw new TypeError(
          'Option --state applies only with --role, --xpath, --css, --text, or --ref in stealthcdp wait',
        );
      }
      if (loc.target !== undefined) {
        condCandidates.push({ target: loc.target, ...stateOpt, ...frameOpts });
      }
      if (refVal !== undefined) {
        condCandidates.push({ ref: refVal, ...stateOpt, ...frameOpts });
      }
      if (urlVal !== undefined) {
        condCandidates.push({ url: urlVal, ...frameOpts });
      }
      if (textGoneVal !== undefined) {
        condCandidates.push({ textGone: textGoneVal, ...frameOpts });
      }
      if (loadStateVal !== undefined) {
        condCandidates.push({ loadState: loadStateVal, ...frameOpts });
      }
      if (condCandidates.length > 1) {
        throw new TypeError('Specify only one wait condition per stealthcdp wait invocation');
      }
      if (condCandidates.length === 0 && hasAnyFrameTarget(frameOpts)) {
        throw new TypeError(
          'Option --frame/--frame-name/--frame-url requires a wait condition in stealthcdp wait',
        );
      }
      if (msVal === undefined && condCandidates.length === 0) {
        throw new TypeError(
          'Usage: stealthcdp wait [css] | --ms <n> | --ref <e> | --text <t> | --text-gone <t> | --url <pat> | --load-state <s>',
        );
      }
      if (condCandidates.length === 1) {
        toolArgs.condition = condCandidates[0];
      }
      break;
    }
    case 'shot': {
      assertMaxPositionals(1, 'stealthcdp shot [file.png]');
      toolName = 'browser_screenshot';
      shotOutputPath = positionals[0];
      const serverSaveAs = takeStringFlag(flags, '--save-as');
      if (shotOutputPath !== undefined && serverSaveAs !== undefined) {
        throw new TypeError(
          'Specify either a local file path or server-side --save-as in stealthcdp shot, not both',
        );
      }
      const preview = takeBoolFlag(flags, '--preview');
      const original = takeBoolFlag(flags, '--original');
      if (preview && original) {
        throw new TypeError('Specify either --preview or --original in stealthcdp shot, not both');
      }
      if (serverSaveAs !== undefined) {
        toolArgs.saveAs = serverSaveAs;
        toolArgs.returnImage = false;
      }
      const frameOpts = takeFrameFlags(flags);
      const loc = takeLocatorFlags(flags, 'shot');
      pickFlags(flags, toolArgs, {
        '--full-page': ['fullPage', 'bool'],
        '--include-frames': ['includeFrames', 'bool'],
        '--ref': 'ref',
        '--marks': 'marks',
        '--format': 'format',
        '--quality': ['quality', 'number'],
        '--scale': ['scale', 'number'],
        '--max-width': ['maxWidth', 'number'],
      });
      if (preview) {
        toolArgs.preset = 'preview';
      } else if (original) {
        toolArgs.preset = 'original';
      } else if (toolArgs.marks === undefined) {
        // Local file and server-side archive CLI shots preserve full resolution by default unless --preview is given.
        toolArgs.preset = 'original';
      }
      if (loc.target && toolArgs.ref !== undefined) {
        throw new TypeError('Specify either --ref or locator flags in stealthcdp shot, not both');
      }
      if (hasAnyFrameTarget(frameOpts) && !loc.target) {
        throw new TypeError(
          'stealthcdp shot requires a dynamic locator (--css, --role, --text, or --xpath) with --frame/--frame-name/--frame-url',
        );
      }
      if (loc.target) {
        toolArgs.target = loc.target;
        Object.assign(toolArgs, frameOpts);
      }
      if (toolArgs.includeFrames === true && toolArgs.marks === undefined) {
        throw new TypeError('"includeFrames" applies only when "marks" is set');
      }
      if (toolArgs.maxWidth !== undefined && toolArgs.scale !== undefined) {
        throw new TypeError('"maxWidth" cannot be combined with "scale"');
      }
      const targetFileName = shotOutputPath ?? serverSaveAs;
      const extFormat = targetFileName ? expectedFormatForExtension(targetFileName) : undefined;
      if (toolArgs.marks !== undefined) {
        if (
          toolArgs.ref !== undefined ||
          toolArgs.target !== undefined ||
          toolArgs.fullPage === true
        ) {
          throw new TypeError('"marks" cannot be combined with "ref", "target", or "fullPage"');
        }
        if (toolArgs.format !== undefined && toolArgs.format !== 'png') {
          throw new TypeError('"marks" screenshots only support format: "png"');
        }
        if (extFormat !== undefined && extFormat !== 'png') {
          throw new TypeError(
            `Output file extension for "${targetFileName}" conflicts with --marks (which requires format: "png")`,
          );
        }
      } else {
        if (
          toolArgs.fullPage === true &&
          (toolArgs.ref !== undefined || toolArgs.target !== undefined)
        ) {
          throw new TypeError('Cannot combine "fullPage" with "ref" or "target"');
        }
        if (toolArgs.format !== undefined) {
          if (extFormat !== undefined && extFormat !== toolArgs.format) {
            throw new TypeError(
              `Output file extension for "${targetFileName}" conflicts with --format ${String(toolArgs.format)}`,
            );
          }
        } else if (shotOutputPath !== undefined && extFormat !== undefined) {
          // Match local output filename extension when --format is omitted.
          const defaultFmt = toolArgs.preset === 'preview' ? 'jpeg' : 'png';
          if (extFormat !== defaultFmt) toolArgs.format = extFormat;
        }
      }
      const effectiveFormat =
        toolArgs.marks !== undefined
          ? 'png'
          : ((toolArgs.format as string | undefined) ??
            extFormat ??
            (toolArgs.preset === 'preview' ? 'jpeg' : 'png'));
      if (toolArgs.quality !== undefined && effectiveFormat === 'png') {
        throw new TypeError('"quality" applies only to "jpeg" and "webp" screenshots');
      }
      break;
    }
    case 'click': {
      const frameOpts = takeFrameFlags(flags);
      const loc = takeLocatorFlags(flags, 'click');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (positionals.length > 0) {
          throw new TypeError(
            'Specify either a positional ref/coordinates or locator flags in stealthcdp click, not both',
          );
        }
        step = { action: 'click', target: loc.target, ...frameOpts };
      } else {
        if (!positionals[0] || positionals.length > 1) {
          throw new TypeError(
            'Usage: stealthcdp click <ref|x,y> | --css <sel> | --role <r> [--name <n>] | --text <t> | --xpath <x>',
          );
        }
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp click with positional ref/coordinates cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        const target = parseEndpointArg(positionals[0]);
        step =
          'ref' in target
            ? { action: 'click', ref: target.ref }
            : { action: 'click_at', x: target.x, y: target.y };
      }
      if (takeBoolFlag(flags, '--right')) step.button = 'right';
      if (takeBoolFlag(flags, '--double')) step.clickCount = 2;
      toolName = actStep(step);
      break;
    }
    case 'fill': {
      const frameOpts = takeFrameFlags(flags);
      const loc = takeLocatorFlags(flags, 'fill');
      const textFile = takeStringFlag(flags, '--text-file');
      const step: Record<string, unknown> = { action: 'fill' };
      if (loc.target) {
        step.target = loc.target;
        Object.assign(step, frameOpts);
        if (textFile !== undefined) {
          if (positionals.length > 0) {
            throw new TypeError(
              'Pass either inline text or --text-file in stealthcdp fill, not both',
            );
          }
          step.textFile = textFile;
        } else {
          if (positionals.length < 1) {
            throw new TypeError(
              'Usage: stealthcdp fill <locator> (<text...> | --text-file <file>)',
            );
          }
          step.text = positionals.join(' ');
        }
      } else {
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp fill with positional ref cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        if (textFile !== undefined) {
          if (positionals.length !== 1) {
            throw new TypeError(
              positionals.length > 1
                ? 'Pass either inline text or --text-file in stealthcdp fill, not both'
                : 'Usage: stealthcdp fill <ref> --text-file <file>',
            );
          }
          step.ref = positionals[0];
          step.textFile = textFile;
        } else {
          if (positionals.length < 2) {
            throw new TypeError('Usage: stealthcdp fill <ref> <text>');
          }
          step.ref = positionals[0];
          step.text = positionals.slice(1).join(' ');
        }
      }
      pickFlags(flags, step, { '--submit': ['submit', 'bool'] });
      toolName = actStep(step);
      break;
    }
    case 'type': {
      const textFile = takeStringFlag(flags, '--text-file');
      let step: Record<string, unknown>;
      if (textFile !== undefined) {
        if (positionals.length === 0) {
          throw new TypeError(
            'Usage: stealthcdp type <ref> --text-file <file> (requires an element ref)',
          );
        }
        if (positionals.length > 1) {
          throw new TypeError(
            'Pass either inline text or --text-file in stealthcdp type, not both',
          );
        }
        step = { action: 'type', ref: positionals[0], textFile };
      } else {
        if (!positionals.length) throw new TypeError('Usage: stealthcdp type [ref] <text>');
        step =
          positionals.length >= 2 && /^e\d+$/.test(positionals[0]!)
            ? { action: 'type', ref: positionals[0], text: positionals.slice(1).join(' ') }
            : { action: 'type', text: positionals.join(' ') };
      }
      pickFlags(flags, step, {
        '--replace': ['replace', 'bool'],
        '--submit': ['submit', 'bool'],
      });
      if (step.replace && !step.ref) {
        throw new TypeError(
          'Usage: stealthcdp type <ref> <text> --replace (requires an element ref)',
        );
      }
      toolName = actStep(step);
      break;
    }
    case 'press':
      if (!positionals[0] || positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp press <key>');
      }
      toolName = actStep({ action: 'press_key', key: positionals[0] });
      break;
    case 'select': {
      const frameOpts = takeFrameFlags(flags);
      const loc = takeLocatorFlags(flags, 'select');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (positionals.length < 1) {
          throw new TypeError('Usage: stealthcdp select <locator> <value...>');
        }
        step = { action: 'select', target: loc.target, ...frameOpts, values: positionals };
      } else {
        if (hasAnyFrameTarget(frameOpts)) {
          throw new TypeError(
            'stealthcdp select with positional ref cannot specify --frame/--frame-name/--frame-url; use a dynamic locator such as --css or --role',
          );
        }
        if (positionals.length < 2) {
          throw new TypeError('Usage: stealthcdp select <ref> <value...>');
        }
        step = { action: 'select', ref: positionals[0], values: positionals.slice(1) };
      }
      toolName = actStep(step);
      break;
    }
    case 'check': {
      const frameOpts = takeFrameFlags(flags);
      const loc = takeLocatorFlags(flags, 'check');
      const checked = !takeBoolFlag(flags, '--uncheck');
      let step: Record<string, unknown>;
      if (loc.target) {
        if (positionals.length > 0) {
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
        if (!positionals[0] || positionals.length > 1) {
          throw new TypeError('Usage: stealthcdp check <ref> [--uncheck]');
        }
        step = { action: 'check', ref: positionals[0], checked };
      }
      toolName = actStep(step);
      break;
    }
    case 'hover':
      if (!positionals[0] || positionals.length > 1) {
        throw new TypeError('Usage: stealthcdp hover <ref|x,y>');
      }
      toolName = actStep({ action: 'hover', ...parseEndpointArg(positionals[0]) });
      break;
    case 'drag': {
      if (positionals.length !== 2) {
        throw new TypeError('Usage: stealthcdp drag <fromRef|x,y> <toRef|x,y>');
      }
      const step: Record<string, unknown> = {
        action: 'drag',
        from: parseEndpointArg(positionals[0]!),
        to: parseEndpointArg(positionals[1]!),
      };
      pickFlags(flags, step, { '--mode': 'mode' });
      toolName = actStep(step);
      break;
    }
    case 'scroll': {
      assertMaxPositionals(1, 'stealthcdp scroll [up|down|left|right|top|bottom|intoView]');
      const dir = positionals[0] ?? 'down';
      const isScrollTo = ['top', 'bottom', 'intoView'].includes(dir);
      const step: Record<string, unknown> = isScrollTo
        ? { action: 'scroll', to: dir }
        : { action: 'scroll', direction: dir };
      pickFlags(flags, step, {
        '--ref': 'ref',
        ...(!isScrollTo ? { '--amount': ['amount', 'number'] as const } : {}),
      });
      toolName = actStep(step);
      assertNoRemainingFlags(isScrollTo ? `scroll ${dir}` : 'scroll');
      break;
    }
    case 'upload': {
      if (positionals.length < 2) {
        throw new TypeError('Usage: stealthcdp upload <ref> <file...>');
      }
      toolName = actStep({
        action: 'upload',
        ref: positionals[0],
        files: positionals.slice(1),
      });
      break;
    }
    case 'dialog': {
      const verb = positionals[0];
      if (verb !== 'accept' && verb !== 'dismiss') {
        throw new TypeError(
          `Usage: stealthcdp dialog <accept|dismiss> [prompt]${verb ? ` (got: ${verb})` : ''}`,
        );
      }
      if (verb === 'dismiss' && positionals.length > 1) {
        throw new TypeError('stealthcdp dialog dismiss does not accept prompt text');
      }
      assertMaxPositionals(2, 'stealthcdp dialog <accept|dismiss> [prompt]');
      toolName = 'browser_dialog';
      toolArgs.accept = verb === 'accept';
      if (positionals[1] !== undefined) toolArgs.promptText = positionals[1];
      const snapshot = takePostSnapshotFlags(flags);
      if (snapshot !== undefined) toolArgs.snapshot = snapshot;
      break;
    }
    case 'eval': {
      assertMaxPositionals(1, 'stealthcdp eval <script> | --script-file <file>');
      const scriptFile = takeStringFlag(flags, '--script-file');
      const hasInlineScript = positionals.length > 0;
      if (hasInlineScript && scriptFile !== undefined) {
        throw new TypeError('Pass either inline script or --script-file, not both');
      }
      if (!hasInlineScript && scriptFile === undefined) {
        throw new TypeError('Usage: stealthcdp eval <script> | --script-file <file>');
      }
      toolName = 'browser_evaluate';
      if (hasInlineScript) {
        const script = positionals[0]!;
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
        flags,
        toolArgs,
        'eval',
        assertNoRemainingFlags,
        stdin,
        signal,
      );
      break;
    }
    case 'run': {
      if (positionals.length !== 1) {
        throw new TypeError('Usage: stealthcdp run <scriptFile>');
      }
      const scriptFile = positionals[0]!;
      validateScriptFilePath(scriptFile);
      toolName = 'browser_run_script';
      toolArgs.scriptFile = scriptFile;
      await applyScriptExecutionFlags(
        flags,
        toolArgs,
        'run',
        assertNoRemainingFlags,
        stdin,
        signal,
      );
      break;
    }
    case 'downloads': {
      assertMaxPositionals(1, 'stealthcdp downloads [list|wait|get]');
      const sub = positionals[0] ?? 'list';
      if (sub !== 'list' && sub !== 'wait' && sub !== 'get') {
        throw new TypeError(`Usage: stealthcdp downloads [list|wait|get] (got: ${sub})`);
      }
      toolName = 'browser_downloads';
      toolArgs.action = sub;
      if (sub === 'list') {
        pickFlags(flags, toolArgs, { '--filter': 'filter' });
      } else if (sub === 'wait') {
        pickFlags(flags, toolArgs, {
          '--after': ['after', 'number'],
          '--filter': 'filter',
        });
      } else {
        if (tabId !== undefined) {
          throw new TypeError('Option --tab is not supported by stealthcdp downloads get');
        }
        pickFlags(flags, toolArgs, { '--id': 'id' });
        if (!toolArgs.id) {
          throw new TypeError('Usage: stealthcdp downloads get --id <guid|sequence>');
        }
      }
      assertNoRemainingFlags(`downloads ${sub}`);
      break;
    }
    case 'net': {
      assertMaxPositionals(1, 'stealthcdp net [start|stop|read|clear|body]');
      const sub = positionals[0] ?? 'read';
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'network';
        toolArgs.action = sub;
      } else if (sub === 'body') {
        toolName = 'browser_response_body';
        pickFlags(flags, toolArgs, {
          '--request-id': 'requestId',
          '--max-bytes': ['maxBytes', 'number'],
        });
        if (!toolArgs.requestId) {
          throw new TypeError('Usage: stealthcdp net body --request-id <id>');
        }
      } else if (sub === 'read') {
        if (timeout !== undefined) {
          throw new TypeError('Option --timeout is not supported by stealthcdp net read');
        }
        toolName = 'browser_network';
        pickFlags(flags, toolArgs, {
          '--filter': 'filter',
          '--errors': ['onlyErrors', 'bool'],
          '--resource-types': ['resourceTypes', 'csv'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp net [start|stop|read|clear|body] (got: ${sub})`);
      }
      assertNoRemainingFlags(`net ${sub}`);
      break;
    }
    case 'console': {
      assertMaxPositionals(1, 'stealthcdp console [start|stop|read|clear]');
      const sub = positionals[0] ?? 'read';
      if (sub === 'start' || sub === 'stop' || sub === 'clear') {
        toolName = 'browser_capture';
        toolArgs.channel = 'console';
        toolArgs.action = sub;
        if (sub === 'start') {
          pickFlags(flags, toolArgs, { '--runtime': ['includeRuntime', 'bool'] });
        }
      } else if (sub === 'read') {
        if (timeout !== undefined) {
          throw new TypeError('Option --timeout is not supported by stealthcdp console read');
        }
        toolName = 'browser_console';
        pickFlags(flags, toolArgs, {
          '--filter': 'filter',
          '--errors': ['onlyErrors', 'bool'],
          '--levels': ['levels', 'csv'],
          '--limit': ['limit', 'number'],
        });
      } else {
        throw new TypeError(`Usage: stealthcdp console [start|stop|read|clear] (got: ${sub})`);
      }
      assertNoRemainingFlags(`console ${sub}`);
      break;
    }
    default:
      throw new TypeError(`Unknown CLI subcommand: ${cmd}`);
  }

  assertNoRemainingFlags();

  return {
    plan: {
      kind: 'tool',
      toolName,
      toolArgs,
      ...(shotOutputPath !== undefined ? { shotOutputPath } : {}),
      sourceCommand: cmd,
    },
    connection: connFlags,
    jsonOut,
  };
}
