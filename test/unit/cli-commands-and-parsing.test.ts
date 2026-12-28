import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser } from '../../src/browser/browser.ts';
import {
  buildCliPlan,
  COMMAND_SPECS,
  formatCommandHelp,
  runCliSubcommand,
} from '../../src/cli/index.ts';
import {
  parseServerArgs,
  resolveDaemonExtensionFlags,
  SERVER_BOOL_FLAGS,
  SERVER_VALUE_FLAGS,
  validateDaemonStartFlags,
} from '../../src/daemon/server-args.ts';
import { main, SERVER_HELP } from '../../src/cli/main.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { removeTree } from '../../src/utils.ts';

test('business CLI commands preserve canonical tool routing and arguments', async () => {
  const cases: Array<[readonly string[], string, Record<string, unknown>, string?]> = [
    [
      ['open', 'https://example.test', '--background', '--snapshot', 'true'],
      'browser_navigate',
      { action: 'open', url: 'https://example.test', background: true, snapshot: true },
    ],
    [
      [
        'goto',
        'https://example.test',
        '--reload-if-same-document',
        '--snapshot',
        '{"mode":"diff"}',
      ],
      'browser_navigate',
      {
        action: 'goto',
        url: 'https://example.test',
        reloadIfSameDocument: true,
        snapshot: { mode: 'diff' },
      },
    ],
    [['back', '--tab-id', 't1'], 'browser_navigate', { tabId: 't1', action: 'back' }],
    [['forward'], 'browser_navigate', { action: 'forward' }],
    [['reload'], 'browser_navigate', { action: 'reload' }],
    [
      ['tabs', '--filter', '*example*', '--verbose'],
      'browser_tabs',
      { filter: '*example*', verbose: true },
    ],
    [
      ['close', 't1', '--expected-tag', 'batch1', '--expected-session-id', 'sid-1', '--only-owned'],
      'browser_close_tab',
      { tabId: 't1', expectedTag: 'batch1', expectedSessionId: 'sid-1', onlyOwned: true },
    ],
    [['close', 'browser'], 'browser_admin', { command: { action: 'close_browser' } }],
    [
      [
        'snap',
        '--mode',
        'full',
        '--root',
        'e3',
        '--frame-id',
        'f2',
        '--include-boxes',
        '--no-include-frame-list',
        '--exclude-disabled',
        '--exclude-readonly',
        '--exclude-offscreen',
        '--max-value-length',
        '100',
        '--limit',
        '50',
        '--offset',
        '10',
      ],
      'browser_snapshot',
      {
        mode: 'full',
        root: 'e3',
        frameId: 'f2',
        includeBoxes: true,
        includeFrameList: false,
        excludeDisabled: true,
        excludeReadonly: true,
        excludeOffscreen: true,
        maxValueLength: 100,
        limit: 50,
        offset: 10,
      },
    ],
    [
      ['snap', '--root-role', 'form', '--root-name', 'Order', '--root-exact'],
      'browser_snapshot',
      {
        mode: 'interactive',
        root: { role: 'form', name: 'Order', exact: true },
      },
    ],
    [
      [
        'find',
        '--role',
        'button',
        '--name',
        'Save',
        '--exact',
        '--all-frames',
        '--visible',
        '--no-enabled',
        '--limit',
        '5',
      ],
      'browser_find',
      {
        target: { role: 'button', name: 'Save', exact: true },
        allFrames: true,
        visible: true,
        enabled: false,
        limit: 5,
      },
    ],
    [['read', 'e1', 'e2'], 'browser_read', { refs: ['e1', 'e2'] }],
    [
      ['wait', '#ready', '--state', 'attached', '--frame-id', 'f2'],
      'browser_wait',
      { condition: { target: { css: '#ready' }, state: 'attached', frameId: 'f2' } },
    ],
    [['shot', 'preview.jpg'], 'browser_screenshot', {}, 'preview.jpg'],
    [['shot', 'report.png'], 'browser_screenshot', { format: 'png' }, 'report.png'],
    [
      ['shot', 'report.png', '--preset', 'original'],
      'browser_screenshot',
      { preset: 'original' },
      'report.png',
    ],
    [
      ['shot', 'preview.jpg', '--preset', 'preview'],
      'browser_screenshot',
      { preset: 'preview' },
      'preview.jpg',
    ],
    [
      [
        'shot',
        'out.jpg',
        '--full-page',
        '--format',
        'jpeg',
        '--quality',
        '80',
        '--max-width',
        '1280',
      ],
      'browser_screenshot',
      { fullPage: true, format: 'jpeg', quality: 80, maxWidth: 1280 },
      'out.jpg',
    ],
    [
      ['shot', 'marks.png', '--marks', 'interactive', '--include-frames', '--format', 'png'],
      'browser_screenshot',
      { marks: 'interactive', includeFrames: true, format: 'png' },
      'marks.png',
    ],
    [
      ['shot', 'card.png', '--css', '#invoice', '--frame-name', 'billing'],
      'browser_screenshot',
      { format: 'png', target: { css: '#invoice' }, frame: { name: 'billing' } },
      'card.png',
    ],
    [
      ['shot', '--save-as', 'report.png'],
      'browser_screenshot',
      { saveAs: 'report.png', returnImage: false },
    ],
    [
      ['shot', '--save-as', 'report.png', '--preset', 'original'],
      'browser_screenshot',
      { preset: 'original', saveAs: 'report.png', returnImage: false },
    ],
    [
      ['click', 'e1', '--button', 'right', '--click-count', '2'],
      'browser_act',
      { steps: [{ action: 'click', ref: 'e1', button: 'right', clickCount: 2 }] },
    ],
    [
      ['click', '--role', 'button', '--name', 'Got it', '--optional'],
      'browser_act',
      { steps: [{ action: 'click', target: { role: 'button', name: 'Got it' }, optional: true }] },
    ],
    [['click', '10,20'], 'browser_act', { steps: [{ action: 'click_at', x: 10, y: 20 }] }],
    [
      ['fill', 'e2', 'hello', 'world', '--submit'],
      'browser_act',
      { steps: [{ action: 'fill', ref: 'e2', text: 'hello world', submit: true }] },
    ],
    [
      ['fill', '--css', '#promo', 'SAVE10', '--optional'],
      'browser_act',
      { steps: [{ action: 'fill', target: { css: '#promo' }, text: 'SAVE10', optional: true }] },
    ],
    [['press', 'Enter'], 'browser_act', { steps: [{ action: 'press_key', key: 'Enter' }] }],
    [['dialog', 'accept', 'yes'], 'browser_dialog', { accept: true, promptText: 'yes' }],
    [
      ['run', 'extract.js', '--concurrency', 'parallel', '--arg-kv', 'id=42'],
      'browser_run_script',
      { scriptFile: 'extract.js', concurrency: 'parallel', arg: { id: '42' } },
    ],
    [
      [
        'fetch',
        '/api/items',
        '--method',
        'post',
        '--header',
        'Accept: application/json',
        '--response-type',
        'json',
        '--no-require-ok',
      ],
      'browser_fetch',
      {
        url: '/api/items',
        method: 'POST',
        headers: { Accept: 'application/json' },
        responseType: 'json',
        requireOk: false,
      },
    ],
    [
      [
        'eval',
        'return 1',
        '--ref',
        'e1',
        '--arg',
        '{"a":1}',
        '--world',
        'main',
        '--save-as',
        'x.json',
        '--overwrite',
        '--encoding',
        'utf8',
      ],
      'browser_evaluate',
      {
        script: 'return 1',
        ref: 'e1',
        arg: { a: 1 },
        world: 'main',
        saveAs: { name: 'x.json', overwrite: true, encoding: 'utf8' },
      },
    ],
    [
      ['downloads', 'wait', '--after', '2', '--filter', '*.csv'],
      'browser_downloads',
      { action: 'wait', after: 2, filter: '*.csv' },
    ],
    [
      ['net', 'read', '--only-errors', '--limit', '5'],
      'browser_network',
      { onlyErrors: true, limit: 5 },
    ],
    [['net', 'body', '--request-id', 'r1'], 'browser_response_body', { requestId: 'r1' }],
    [
      ['console', 'start', '--include-runtime'],
      'browser_capture',
      { channel: 'console', action: 'start', includeRuntime: true },
    ],
  ];

  for (const [argv, expectedTool, expectedArgs, expectedShotPath] of cases) {
    const built = await buildCliPlan(argv, '');
    assert.equal(built.plan.kind, 'tool', `expected tool plan for ${argv.join(' ')}`);
    assert.equal(built.plan.toolName, expectedTool, `tool mismatch for ${argv.join(' ')}`);
    assert.deepEqual(built.plan.toolArgs, expectedArgs, `args mismatch for ${argv.join(' ')}`);
    if (expectedShotPath !== undefined) {
      assert.equal(built.plan.shotOutputPath, expectedShotPath);
    }
  }
});

test('parser handles --, --key=value, missing-value guards, duplicate/conflict checks, and per-command help without connecting', async (t) => {
  // 1. `--` end-of-options allows values starting with `--`, including `--help` as literal text.
  const litFill = await buildCliPlan(['fill', 'e1', '--', '--literal'], '');
  assert.equal(litFill.plan.kind, 'tool');
  assert.deepEqual(litFill.plan.toolArgs, {
    steps: [{ action: 'fill', ref: 'e1', text: '--literal' }],
  });

  // 2. `--key=value` allows values starting with `--`, while space-separated `--text --json` fails fast.
  const eqFind = await buildCliPlan(
    ['find', '--text=--json', '--visible=false', '--enabled=false'],
    '',
  );
  assert.equal(eqFind.plan.kind, 'tool');
  assert.deepEqual(eqFind.plan.toolArgs, {
    target: { text: '--json' },
    visible: false,
    enabled: false,
  });
  await assert.rejects(
    () => buildCliPlan(['find', '--text', '--json'], ''),
    /Missing value for --text/,
  );

  // 3. Duplicate, uniform --no-* negation, and conflict rejections.
  await assert.rejects(
    () => buildCliPlan(['tabs', '--json', '--json'], ''),
    /Duplicate option: --json/,
  );
  await assert.rejects(
    () => buildCliPlan(['open', '--snapshot', 'true', '--snapshot', 'false'], ''),
    /Duplicate option: --snapshot/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--include-boxes', '--no-include-boxes'], ''),
    /Specify either --include-boxes or --no-include-boxes, not both/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--no-include-boxes', '--include-boxes'], ''),
    /Specify either --include-boxes or --no-include-boxes, not both/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--no-include-boxes', '--no-include-boxes'], ''),
    /Duplicate option: --no-include-boxes/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--no-include-boxes=false'], ''),
    /Option --no-include-boxes does not accept a value/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--include-frame-list', 'false'], ''),
    /does not accept a space-separated value/,
  );
  await assert.rejects(
    () => buildCliPlan(['tabs', '--no-include-frame-list'], ''),
    /Option --no-include-frame-list is not supported by stealthcdp tabs/,
  );
  for (const nonNeg of [
    ['tabs', '--no-json'],
    ['act', '--no-stdin'],
    ['run', 'a.js', '--no-arg-stdin'],
    ['tab-meta', 't1', '--no-clear-tag'],
  ]) {
    await assert.rejects(() => buildCliPlan(nonNeg, ''), /Unknown option:/);
  }
  await assert.rejects(
    () => buildCliPlan(['find', '.a', '--visible', '--no-visible'], ''),
    /not both/,
  );
  await assert.rejects(
    () => buildCliPlan(['find', '.a', '--enabled', '--no-enabled'], ''),
    /not both/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--frame-id', 'f1', '--frame-name', 'checkout'], ''),
    /Specify either --frame-id/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--root-name', 'Order'], ''),
    /Option --root-name requires --root-role/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--root-exact'], ''),
    /Option --root-exact requires --root-role/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--root-role', 'form', '--root-css', '#f'], ''),
    /Specify at most one of --root, --root-css, or --root-role/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--root-role', 'form', '--mode', 'diff'], ''),
    /root cannot be combined with mode="diff"/,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', 'local.png', '--save-as', 'remote.png'], ''),
    /not both/,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--preset', 'hd'], ''),
    /Invalid --preset value/,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--ref', 'e1', '--css', '#a'], ''),
    /either --ref or locator flags/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--frame-name', 'billing'], ''),
    /requires a dynamic locator/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--save-as', 'a.png', '--return-image'], ''),
    /Unknown option: --return-image/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--marks', 'interactive', '--full-page'], ''),
    /"marks" cannot be combined/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--scale', '0.5', '--max-width', '800'], ''),
    /"maxWidth" cannot be combined/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', 'report.png', '--format', 'jpeg'], ''),
    /Output file extension for "report\.png" conflicts with format "jpeg"/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', '--save-as', 'report.png', '--format', 'jpeg'], ''),
    /"saveAs" extension for "report\.png" conflicts with format "jpeg"/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', 'marks.jpg', '--marks', 'interactive'], ''),
    /Output file extension for "marks\.jpg" conflicts with "marks"/i,
  );
  await assert.rejects(
    () => buildCliPlan(['shot', 'report.png', '--quality', '80'], ''),
    /"quality" applies only/i,
  );
  await assert.rejects(
    () => buildCliPlan(['click', 'e1', '--optional'], ''),
    /Option --optional requires a dynamic locator/,
  );
  await assert.rejects(
    () => buildCliPlan(['click', '10,20', '--no-optional'], ''),
    /Option --optional requires a dynamic locator/,
  );
  await assert.rejects(
    () => buildCliPlan(['fill', 'e1', 'hello', '--optional'], ''),
    /Option --optional requires a dynamic locator/,
  );
  await assert.rejects(
    () => buildCliPlan(['click', 'e1', '--button', 'back'], ''),
    /Invalid --button value/,
  );
  await assert.rejects(
    () => buildCliPlan(['click', 'e1', '--click-count', '4'], ''),
    /between 1 and 3/,
  );
  await assert.rejects(
    () => buildCliPlan(['eval', 'return 1', '--world', 'other'], ''),
    /Invalid --world value/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--concurrency', 'fast'], ''),
    /Invalid --concurrency value/,
  );
  await assert.rejects(
    () => buildCliPlan(['close', '--tag', 'batch', '--expected-tag', 'batch'], ''),
    /Cannot combine --tag with/,
  );
  await assert.rejects(
    () => buildCliPlan(['close', 'browser', '--only-owned'], ''),
    /Cannot combine.*with browser/,
  );

  // Non-negatable boolean flags reject inline `=true`/`=false` assignments cleanly.
  for (const badBoolArgv of [
    ['tabs', '--json=false'],
    ['tabs', '--json=true'],
    ['tab-meta', 't1', '--clear-tag=false'],
    ['eval', 'return 1', '--arg-stdin=true'],
  ]) {
    await assert.rejects(
      () => buildCliPlan(badBoolArgv, ''),
      /does not accept a value/,
      `Inline value should be rejected: ${badBoolArgv.join(' ')}`,
    );
  }

  // Space-separated `true`/`false` right after boolean flags is rejected to prevent positional ambiguity;
  // `--` explicitly separates literal positional `true`/`false` arguments.
  for (const ambiguousArgv of [
    ['fill', 'e1', 'hello', '--submit', 'false'],
    ['fill', 'e1', 'hello', '--no-submit', 'false'],
    ['shot', '--full-page', 'false'],
    ['shot', '--full-page', 'true'],
    ['tabs', '--json', 'false'],
  ]) {
    await assert.rejects(
      () => buildCliPlan(ambiguousArgv, ''),
      /does not accept a (?:space-separated )?value/,
      `Space-separated boolean value should be rejected: ${ambiguousArgv.join(' ')}`,
    );
  }
  const explicitPositional = await buildCliPlan(
    ['fill', 'e1', 'hello', '--submit', '--', 'false'],
    '',
  );
  assert.equal(explicitPositional.plan.kind, 'tool');
  if (explicitPositional.plan.kind === 'tool') {
    assert.deepEqual(explicitPositional.plan.toolArgs, {
      steps: [{ action: 'fill', ref: 'e1', text: 'hello false', submit: true }],
    });
  }

  // Removed v0.8.x legacy flags are strictly rejected (no hidden alias drift).
  for (const legacyArgv of [
    ['snap', '--tab', 't1'],
    ['tabs', '--lease', 'work'],
    ['snap', '--frame', 'f1'],
    ['snap', '--full'],
    ['snap', '--viewport'],
    ['snap', '--diff'],
    ['snap', '--boxes'],
    ['snap', '--no-boxes'],
    ['snap', '--frame-list'],
    ['snap', '--no-frame-list'],
    ['open', '--snap'],
    ['open', '--unique', '--tag', 'x'],
    ['open', '--protect'],
    ['open', '--tag', 'x', '--unique-tag', '--expected-previous-tab', 't1'],
    ['open', 'https://a.test', '--clone-session-storage-from', 't1'],
    ['tab-meta', 't1', '--unprotect'],
    ['goto', 'https://a.test', '--reload'],
    ['close', '--all'],
    ['shot', '--preview'],
    ['shot', '--original'],
    ['find', '.a', '--disabled'],
    ['click', 'e1', '--right'],
    ['click', 'e1', '--double'],
    ['eval', 'return 1', '--main'],
    ['run', 'a.js', '--parallel'],
    ['fetch', '/a', '--allow-error'],
    ['net', 'read', '--errors'],
    ['console', 'start', '--runtime'],
  ]) {
    await assert.rejects(
      () => buildCliPlan(legacyArgv, ''),
      /Unknown option:/,
      `Legacy flag should be rejected: ${legacyArgv.join(' ')}`,
    );
  }

  // 4. Per-command help via main() prints targeted help to stdout (never global wall or stderr) and never connects.
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  t.mock.method(console, 'log', (msg?: unknown) => {
    stdoutLines.push(String(msg ?? ''));
  });
  t.mock.method(console, 'error', (msg?: unknown) => {
    stderrLines.push(String(msg ?? ''));
  });
  await main(['act', '--help']);
  assert.equal(stderrLines.length, 0);
  assert.equal(stdoutLines.length, 1);
  assert.match(stdoutLines[0]!, /^stealthcdp act —/);
  assert.match(stdoutLines[0]!, /modalGone/);
  assert.match(stdoutLines[0]!, /\.mask/);
  assert.doesNotMatch(stdoutLines[0]!, /Server mode \(when invoked without a subcommand\)/);

  // `-h` after CLI subcommand boolean flags (and unknown server flags) prints help instead of being
  // swallowed as a flag value or executed as a positional argument.
  for (const [argv, pattern] of [
    [['snap', '--exclude-offscreen', '-h'], /^stealthcdp snap —/],
    [['tabs', '--json', '-h'], /^stealthcdp tabs —/],
    [['fill', '--submit', '-h'], /^stealthcdp fill —/],
    [['open', '--background', '-h'], /^stealthcdp open —/],
    [['daemon', 'start', '--headful', '-h'], /^stealthcdp daemon —/],
    [['--unknown-flag', '-h'], /Server mode \(when invoked without a subcommand/],
  ] as const) {
    stdoutLines.length = 0;
    stderrLines.length = 0;
    await main([...argv]);
    assert.equal(stderrLines.length, 0, argv.join(' '));
    assert.equal(stdoutLines.length, 1, argv.join(' '));
    assert.match(stdoutLines[0]!, pattern, argv.join(' '));
  }

  // `--help` on `wait` also includes CSS overlay note; `formatCommandHelp` works for every subcommand
  // and documents every declared flag across COMMAND_SPECS and server-args.ts.
  assert.match(formatCommandHelp('wait'), /\.mask/);
  for (const spec of COMMAND_SPECS) {
    const help = formatCommandHelp(spec.name);
    assert.match(help, new RegExp(`^stealthcdp ${spec.name} —`));
    for (const flag of [...spec.boolFlags, ...spec.valueFlags, ...(spec.multiValueFlags ?? [])]) {
      assert.ok(help.includes(flag), `Missing flag ${flag} in formatCommandHelp('${spec.name}')`);
    }
  }
  for (const flag of [...SERVER_BOOL_FLAGS, ...SERVER_VALUE_FLAGS]) {
    assert.ok(SERVER_HELP.includes(flag), `Missing server flag ${flag} in SERVER_HELP`);
  }
});

test('call and act enforce strict option whitelists and top-level conflict checks before connecting (zero tool calls)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-act-call-'));
  t.after(() => removeTree(dir));
  const deadConn = { path: join(dir, 'nonexistent.sock'), token: 'x'.repeat(40) };

  // 1. call rejects all business options BEFORE connecting.
  await assert.rejects(
    () => runCliSubcommand(['call', 'browser_tabs', '--tab-id', 't1'], deadConn),
    /Option --tab-id is not supported by stealthcdp call/,
  );
  await assert.rejects(
    () => runCliSubcommand(['call', 'browser_admin', '--timeout', '5000'], deadConn),
    /Option --timeout is not supported by stealthcdp call/,
  );
  await assert.rejects(
    () => runCliSubcommand(['call', 'browser_act', '--snapshot', 'true'], deadConn),
    /Option --snapshot is not supported by stealthcdp call/,
  );
  await assert.rejects(
    () => runCliSubcommand(['call', 'browser_handoff', '{}'], deadConn),
    /elicitation/i,
  );

  // 2. call omits input -> {}; inline object preserves nested command.tabId and top-level timeout verbatim.
  const emptyCall = await buildCliPlan(['call', 'browser_tabs', '--json'], '');
  assert.equal(emptyCall.plan.kind, 'tool');
  assert.equal(emptyCall.plan.toolName, 'browser_tabs');
  assert.deepEqual(emptyCall.plan.toolArgs, {});

  const adminCall = await buildCliPlan(
    [
      'call',
      'browser_admin',
      '{"command":{"action":"input_policy_get","tabId":"t1"},"timeout":5000}',
    ],
    '',
  );
  assert.equal(adminCall.plan.kind, 'tool');
  assert.equal(adminCall.plan.toolName, 'browser_admin');
  assert.deepEqual(adminCall.plan.toolArgs, {
    command: { action: 'input_policy_get', tabId: 't1' },
    timeout: 5000,
  });

  // 3. act merges non-conflicting shorthands into one browser_act request.
  const mergedAct = await buildCliPlan(
    [
      'act',
      '{"steps":[{"action":"click","ref":"e1"}]}',
      '--tab-id',
      't1',
      '--timeout',
      '5000',
      '--snapshot',
      '{"mode":"diff"}',
    ],
    '',
  );
  assert.equal(mergedAct.plan.kind, 'tool');
  assert.equal(mergedAct.plan.toolName, 'browser_act');
  assert.deepEqual(mergedAct.plan.toolArgs, {
    steps: [{ action: 'click', ref: 'e1' }],
    tabId: 't1',
    timeout: 5000,
    snapshot: { mode: 'diff' },
  });

  // 4. All conflict cases across all 3 input sources (inline, --stdin, --file) fail BEFORE connecting and never echo secrets.
  const secretValue = 'SECRET-ACT-TOKEN-SHOULD-NOT-ECHO';
  const conflictPayloads: Array<{
    name: string;
    json: Record<string, unknown>;
    extraFlags: string[];
    expectedPattern: RegExp;
  }> = [
    {
      name: 'duplicate tabId (same value)',
      json: { tabId: 't1', steps: [{ action: 'fill', ref: 'e1', text: secretValue }] },
      extraFlags: ['--tab-id', 't1'],
      expectedPattern: /--tab-id.*tabId/,
    },
    {
      name: 'duplicate timeout (same value)',
      json: { timeout: 5000, steps: [{ action: 'fill', ref: 'e1', text: secretValue }] },
      extraFlags: ['--timeout', '5000'],
      expectedPattern: /--timeout.*timeout/,
    },
    {
      name: 'snapshot:false + --snapshot true',
      json: { snapshot: false, steps: [{ action: 'fill', ref: 'e1', text: secretValue }] },
      extraFlags: ['--snapshot', 'true'],
      expectedPattern: /--snapshot.*snapshot/,
    },
    {
      name: 'snapshot object + --snapshot diff',
      json: {
        snapshot: { mode: 'interactive' },
        steps: [{ action: 'fill', ref: 'e1', text: secretValue }],
      },
      extraFlags: ['--snapshot', '{"mode":"diff"}'],
      expectedPattern: /--snapshot.*snapshot/,
    },
  ];

  for (const [idx, c] of conflictPayloads.entries()) {
    const raw = JSON.stringify(c.json);
    const filePath = join(dir, `conflict-${idx}.json`);
    await writeFile(filePath, raw, 'utf8');

    const modes: Array<{ label: string; argv: string[]; stdin: string }> = [
      { label: 'inline', argv: ['act', raw, ...c.extraFlags], stdin: '' },
      { label: 'stdin', argv: ['act', '--stdin', ...c.extraFlags], stdin: raw },
      { label: 'file', argv: ['act', '--file', filePath, ...c.extraFlags], stdin: '' },
    ];
    for (const mode of modes) {
      await assert.rejects(
        () => runCliSubcommand(mode.argv, deadConn, mode.stdin),
        (err: unknown) => {
          assert.ok(err instanceof TypeError, `${c.name} (${mode.label})`);
          assert.match(err.message, c.expectedPattern, `${c.name} (${mode.label})`);
          assert.doesNotMatch(err.message, new RegExp(secretValue), 'must not echo input payload');
          return true;
        },
      );
    }
  }

  // Multiple input sources rejected before connecting.
  const okFile = join(dir, 'ok.json');
  await writeFile(okFile, '{"steps":[{"action":"wait","ms":1}]}', 'utf8');
  await assert.rejects(
    () => runCliSubcommand(['act', '{"steps":[]}', '--stdin'], deadConn, '{}'),
    /at most one JSON input source/,
  );
  await assert.rejects(
    () => runCliSubcommand(['act', '--stdin', '--file', okFile], deadConn, '{}'),
    /at most one JSON input source/,
  );
  await assert.rejects(
    () => runCliSubcommand(['call', 'browser_tabs', '{}', '--file', okFile], deadConn),
    /at most one JSON input source/,
  );
});

test('server-args parser supports --key=value, alias conflict & duplicate checks, proxy/profile preflight, and derived timeout bounds', () => {
  // 1. --key=value on value flags & repeatable list flags.
  const parsed = parseServerArgs([
    '--mcp-transport=http',
    '--port=3200',
    '--browser-transport=websocket',
    '--input-mode=human',
    '--extensions=network',
    '--extensions=console',
    '--disable-tool=browser_evaluate',
    '--disable-tool=browser_dialog',
    '--operation-timeout=5000',
  ]);
  assert.equal(parsed.transport, 'http');
  assert.equal(parsed.port, 3200);
  assert.equal(parsed.browser.launch?.transport, 'websocket');
  assert.equal(parsed.browser.inputPolicy?.mode, 'human');
  assert.deepEqual(parsed.browser.extensions, ['network', 'console']);
  assert.deepEqual(parsed.browser.disabledTools, ['browser_evaluate', 'browser_dialog']);
  assert.equal(parsed.browser.operationTimeout, 5000);

  // resolveDaemonExtensionFlags also recognizes --key=value forms.
  assert.deepEqual(resolveDaemonExtensionFlags(['--extensions=network']), []);
  assert.deepEqual(resolveDaemonExtensionFlags(['--toolset=inspect']), []);

  // 2. Boolean server flags reject inline values.
  assert.throws(() => parseServerArgs(['--http=true']), /does not accept a value/);
  assert.throws(() => parseServerArgs(['--read-only=false']), /does not accept a value/);

  // 3. Alias conflicts and duplicate scalar options are rejected.
  for (const bad of [
    ['--mcp-transport', 'socket', '--http'],
    ['--http', '--mcp-transport', 'http'],
    ['--transport', 'pipe', '--browser-transport', 'websocket'],
    ['--input-mode', 'human', '--input-policy', 'instant'],
    ['--http', '--port', '3100', '--port', '3200'],
    ['--read-only', '--read-only'],
    ['--extensions', 'none', '--extensions', 'network'],
    ['--extensions', 'network', '--extensions', 'none'],
  ]) {
    assert.throws(() => parseServerArgs(bad), TypeError, `expected rejection for ${bad.join(' ')}`);
  }

  // 4. Proxy + persistent userDataDir and derived socket/HTTP timeout overflows are caught at preflight.
  assert.throws(
    () =>
      validateDaemonStartFlags([
        '--proxy',
        'http://user:pass@127.0.0.1:8080',
        '--user-data-dir',
        '/tmp/prof',
      ]),
    /Authenticated proxies need per-lease contexts/,
  );
  assert.throws(
    () => parseServerArgs(['--proxy=http://127.0.0.1:8080', '--endpoint=http://127.0.0.1:9222']),
    /--endpoint cannot be combined with launch options/,
  );
  assert.throws(() => validateDaemonStartFlags(['--operation-timeout', '2147483647']), RangeError);
  assert.throws(() => parseServerArgs(['--http', '--operation-timeout', '2147483647']), RangeError);
});

test('CLI and MCP reject previously ignored option combinations and empty positional wait conflict', async (t) => {
  // 1. CLI pre-connection rejections (zero tool call / zero daemon).
  for (const [argv, pattern] of [
    [['open', 'https://example.test', '--tab-id', 't1'], /not supported by stealthcdp open/],
    [
      ['downloads', 'get', '--id', '1', '--tab-id', 't1'],
      /not supported by stealthcdp downloads get/,
    ],
    [['console', 'stop', '--include-runtime'], /not supported by stealthcdp console stop/],
    [['console', 'clear', '--include-runtime'], /not supported by stealthcdp console clear/],
    [['fetch', '/a', '--overwrite'], /require --save-as/],
    [['wait', '', '--css', 'div'], /Specify only one locator/],
    [
      ['shot', '--marks', 'interactive', '--format', 'jpeg'],
      /"marks" screenshots only support format: "png"/,
    ],
  ] as const) {
    await assert.rejects(() => buildCliPlan(argv, ''), pattern);
  }
  assert.match(formatCommandHelp('shot'), /png only.*marks requires png/s);

  // 2. MCP execution layer rejections via in-memory server (and open+tabId must never start browser).
  let launchCalls = 0;
  const launchSpy = t.mock.method(Browser, 'launch', async () => {
    launchCalls++;
    throw new Error('Browser.launch must not be called for invalid open+tabId');
  });
  const [launchClientT, launchServerT] = InMemoryTransport.createLinkedPair();
  const launchServer = createBrowserMcpServer({});
  const launchClient = new Client({ name: 'open-no-launch', version: '1.0.0' });
  t.after(async () => {
    await launchClient.close();
    await launchServer.close();
  });
  await launchServer.connect(launchServerT);
  await launchClient.connect(launchClientT);
  const textOf = (res: { content: unknown }): string =>
    (res.content as Array<{ text?: string }>)[0]?.text ?? '';

  const openNoLaunch = await launchClient.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', tabId: 't1' },
  });
  launchSpy.mock.restore();
  assert.equal(openNoLaunch.isError, true);
  assert.match(textOf(openNoLaunch), /action=\\"open\\" does not accept tabId/);
  assert.equal(launchCalls, 0, 'invalid open+tabId must reject before launching Chrome');
  const tabsAfterInvalidOpen = await launchClient.callTool({
    name: 'browser_tabs',
    arguments: {},
  });
  assert.equal(
    (tabsAfterInvalidOpen.structuredContent as { connected?: boolean })?.connected,
    false,
  );

  await using chrome = await ScriptedChrome.start();
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-strict-ops-'));
  t.after(() => removeTree(dir));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createBrowserMcpServer({
    connect: { endpoint: chrome.endpoint },
    downloadDir: dir,
    allowConsoleRuntime: true,
    extensions: ['downloads', 'network', 'console', 'admin'],
  });
  const client = new Client({ name: 'strict-ops', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const openBad = await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', tabId: 't1' },
  });
  assert.equal(openBad.isError, true);
  assert.match(textOf(openBad), /action=\\"open\\" does not accept tabId/);

  const dlGetBad = await client.callTool({
    name: 'browser_downloads',
    arguments: { action: 'get', id: '1', tabId: 't1' },
  });
  assert.equal(dlGetBad.isError, true);
  assert.match(textOf(dlGetBad), /action=\\"get\\" does not accept tabId/);

  for (const badCap of [
    { channel: 'console', action: 'stop', includeRuntime: true },
    { channel: 'console', action: 'clear', includeRuntime: true },
    { channel: 'network', action: 'start', includeRuntime: true },
  ]) {
    const capRes = await client.callTool({ name: 'browser_capture', arguments: badCap });
    assert.equal(capRes.isError, true);
    assert.match(
      textOf(capRes),
      /includeRuntime is only supported for channel=\\"console\\" action=\\"start\\"/,
    );
  }

  const scrollAmountBad = await client.callTool({
    name: 'browser_act',
    arguments: { steps: [{ action: 'scroll', to: 'top', amount: 100 }] },
  });
  assert.equal(scrollAmountBad.isError, true);
  assert.match(textOf(scrollAmountBad), /\\"amount\\" cannot be combined with \\"to\\"/);

  const scrollDirBad = await client.callTool({
    name: 'browser_act',
    arguments: { steps: [{ action: 'scroll', to: 'bottom', direction: 'down' }] },
  });
  assert.equal(scrollDirBad.isError, true);
  assert.match(textOf(scrollDirBad), /Give either \\"to\\" or \\"direction\\", not both/);
});

test('CLI JSON inputs enforce strict single-BOM and RFC 8259 whitespace across inline, stdin (string/bytes), and --file, plus bounded --file growth/abort', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-json-bom-'));
  t.after(() => removeTree(dir));

  const modes = ['inline', 'stdin-string', 'stdin-bytes', 'file'] as const;
  const cases: Array<{
    name: string;
    input: string;
    expectOk?: Record<string, unknown>;
    expectEmpty?: boolean;
    expectInvalid?: boolean;
  }> = [
    { name: 'single leading BOM', input: '\uFEFF{"a":1}', expectOk: { a: 1 } },
    { name: 'BOM + ASCII spaces (empty)', input: '\uFEFF   ', expectEmpty: true },
    { name: 'RFC 8259 whitespace', input: ' \t{}\r\n', expectOk: {} },
    { name: 'double leading BOM', input: '\uFEFF\uFEFF{}', expectInvalid: true },
    { name: 'space then BOM', input: ' \uFEFF{}', expectInvalid: true },
    { name: 'trailing BOM', input: '{}\uFEFF', expectInvalid: true },
    { name: 'NBSP before JSON', input: '\u00A0{}', expectInvalid: true },
    { name: 'BOM inside JSON string', input: '{"a":"\uFEFF"}', expectOk: { a: '\uFEFF' } },
  ];

  const chunkedBytes = (text: string): AsyncIterable<Uint8Array> => ({
    async *[Symbol.asyncIterator]() {
      const raw = Buffer.from(text, 'utf8');
      for (let i = 0; i < raw.length; i += 2) {
        yield raw.subarray(i, i + 2);
      }
    },
  });

  for (const mode of modes) {
    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx]!;
      let argv: string[];
      let stdin: string | AsyncIterable<Uint8Array> = '';
      if (mode === 'inline') {
        argv = ['call', 'browser_tabs', c.input];
      } else if (mode === 'stdin-string') {
        argv = ['call', 'browser_tabs', '--stdin'];
        stdin = c.input;
      } else if (mode === 'stdin-bytes') {
        argv = ['call', 'browser_tabs', '--stdin'];
        stdin = chunkedBytes(c.input);
      } else {
        const f = join(dir, `case-${idx}.json`);
        await writeFile(f, Buffer.from(c.input, 'utf8'));
        argv = ['call', 'browser_tabs', '--file', f];
      }

      if (c.expectOk !== undefined) {
        const built = await buildCliPlan(argv, stdin);
        assert.equal(built.plan.kind, 'tool', `${mode} / ${c.name}`);
        if (built.plan.kind === 'tool') {
          assert.deepEqual(built.plan.toolArgs, c.expectOk, `${mode} / ${c.name}`);
        }
      } else if (c.expectEmpty) {
        const pattern =
          mode === 'inline'
            ? /Empty JSON argument/
            : mode === 'file'
              ? /Empty JSON file/
              : /No JSON received on stdin/;
        await assert.rejects(() => buildCliPlan(argv, stdin), pattern, `${mode} / ${c.name}`);
      } else {
        await assert.rejects(
          () => buildCliPlan(argv, stdin),
          /Invalid JSON input for stealthcdp call/,
          `${mode} / ${c.name}`,
        );
      }
    }
  }

  // String-chunked AsyncIterable splitting a UTF-16 surrogate pair (even with empty string/byte chunks in between) preserves 😀.
  const splitSurrogateStdin: AsyncIterable<Uint8Array | string> = {
    async *[Symbol.asyncIterator]() {
      yield '{"emoji":"\uD83D';
      yield '';
      yield new Uint8Array(0);
      yield Buffer.alloc(0);
      yield '\uDE00"}';
    },
  };
  const surrogateBuilt = await buildCliPlan(
    ['call', 'browser_tabs', '--stdin'],
    splitSurrogateStdin,
  );
  assert.equal(surrogateBuilt.plan.kind, 'tool');
  if (surrogateBuilt.plan.kind === 'tool') {
    assert.deepEqual(surrogateBuilt.plan.toolArgs, { emoji: '😀' });
  }

  // CLI --file concurrent growth caps reading at 1 MiB + 1 byte and stops mid-read on AbortSignal.
  const exactFile = join(dir, 'exact-1mib.json');
  const exactPrefix = '{"k":"';
  const exactSuffix = '"}';
  const exactPad = 'x'.repeat(1_048_576 - exactPrefix.length - exactSuffix.length);
  await writeFile(exactFile, `${exactPrefix}${exactPad}${exactSuffix}`, 'utf8');
  const exactBuilt = await buildCliPlan(['call', 'browser_tabs', '--file', exactFile], '');
  assert.equal(exactBuilt.plan.kind, 'tool');

  const growingJsonFile = join(dir, 'growing-json.json');
  await writeFile(growingJsonFile, '{}', 'utf8');
  const origOpen = fsPromises.open;
  let totalRead = 0;
  let calls = 0;
  let closed = false;
  let midAbort: AbortController | undefined;
  const openSpy = t.mock.method(
    fsPromises,
    'open',
    async (...args: Parameters<typeof fsPromises.open>) => {
      const realHandle = await origOpen(...args);
      const huge = Buffer.alloc(1_200_000, 0x20);
      totalRead = 0;
      calls = 0;
      closed = false;
      return {
        stat: async () => ({ isFile: () => true, size: 2 }),
        read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
          calls++;
          if (midAbort && calls === 1) midAbort.abort(new Error('cli-file-abort'));
          const pos = position ?? totalRead;
          const count = Math.min(length, Math.max(0, huge.length - pos));
          huge.copy(buf, offset, pos, pos + count);
          totalRead += count;
          return { bytesRead: count, buffer: buf };
        },
        close: async () => {
          closed = true;
          await realHandle.close();
        },
      } as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => buildCliPlan(['call', 'browser_tabs', '--file', growingJsonFile], ''),
      /call --file input exceeds 1048576 bytes/,
    );
    assert.equal(totalRead, 1_048_577, 'CLI --file must stop reading at 1 MiB + 1 byte');
    assert.equal(closed, true);

    midAbort = new AbortController();
    await assert.rejects(
      () =>
        buildCliPlan(
          ['call', 'browser_tabs', '--file', growingJsonFile],
          '',
          undefined,
          midAbort!.signal,
        ),
      /CLI input cancelled while reading stealthcdp call/,
    );
    assert.equal(calls, 1);
    assert.equal(closed, true);
  } finally {
    midAbort = undefined;
    openSpy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('run and eval support --arg, --arg-file, and --arg-stdin with mutual exclusion, falsy values, BOM/whitespace, and 32768-char pre-connection limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-script-args-'));
  t.after(() => removeTree(dir));
  const deadConn = { path: join(dir, 'nonexistent.sock'), token: 'x'.repeat(40) };

  const chunkedBytes = (text: string): AsyncIterable<Uint8Array> => ({
    async *[Symbol.asyncIterator]() {
      const raw = Buffer.from(text, 'utf8');
      for (let i = 0; i < raw.length; i += 3) {
        yield raw.subarray(i, i + 3);
      }
    },
  });

  // 1. All JSON value types (including falsy values false, 0, "", null) survive across all sources on both run & eval.
  const values: Array<{ name: string; raw: string; expected: unknown }> = [
    {
      name: 'object with Unicode',
      raw: '\uFEFF{"pid":"123","title":"测试"}',
      expected: { pid: '123', title: '测试' },
    },
    { name: 'array', raw: ' [1, "😀", true]\r\n', expected: [1, '😀', true] },
    { name: 'false', raw: 'false', expected: false },
    { name: 'zero', raw: '0', expected: 0 },
    { name: 'empty string', raw: '""', expected: '' },
    { name: 'null', raw: 'null', expected: null },
  ];

  for (const cmd of ['run', 'eval'] as const) {
    const baseArgs = cmd === 'run' ? ['run', 'extract.js'] : ['eval', 'return arg'];
    const expectedTool = cmd === 'run' ? 'browser_run_script' : 'browser_evaluate';
    for (let idx = 0; idx < values.length; idx++) {
      const v = values[idx]!;
      const filePath = join(dir, `${cmd}-${idx}.json`);
      await writeFile(filePath, Buffer.from(v.raw, 'utf8'));

      const sources: Array<{
        label: string;
        argv: string[];
        stdin: string | AsyncIterable<Uint8Array>;
      }> = [
        { label: '--arg', argv: [...baseArgs, '--arg', v.raw], stdin: '' },
        { label: '--arg-file', argv: [...baseArgs, '--arg-file', filePath], stdin: '' },
        { label: '--arg-stdin(string)', argv: [...baseArgs, '--arg-stdin'], stdin: v.raw },
        {
          label: '--arg-stdin(bytes)',
          argv: [...baseArgs, '--arg-stdin'],
          stdin: chunkedBytes(v.raw),
        },
      ];
      for (const s of sources) {
        const built = await buildCliPlan(s.argv, s.stdin);
        assert.equal(built.plan.kind, 'tool', `${cmd} ${s.label} ${v.name}`);
        if (built.plan.kind === 'tool') {
          assert.equal(built.plan.toolName, expectedTool);
          assert.equal(
            Object.hasOwn(built.plan.toolArgs, 'arg'),
            true,
            `${cmd} ${s.label} ${v.name} must preserve arg key`,
          );
          assert.deepEqual(built.plan.toolArgs.arg, v.expected, `${cmd} ${s.label} ${v.name}`);
        }
      }
    }

    // Omitting all arg flags leaves `arg` unset.
    const omitted = await buildCliPlan(baseArgs, '');
    assert.equal(omitted.plan.kind, 'tool');
    if (omitted.plan.kind === 'tool') {
      assert.equal(Object.hasOwn(omitted.plan.toolArgs, 'arg'), false);
    }

    // 2. All mutual-exclusion pairs reject with accurate flag names BEFORE reading stdin/files or connecting.
    const sampleFile = join(dir, `${cmd}-sample.json`);
    await writeFile(sampleFile, '{"ok":true}', 'utf8');
    let stdinReadAttempted = false;
    const poisonedStdin: AsyncIterable<string> = {
      async *[Symbol.asyncIterator]() {
        stdinReadAttempted = true;
        yield '{}';
      },
    };
    for (const conflictArgv of [
      [...baseArgs, '--arg', '{}', '--arg-file', sampleFile],
      [...baseArgs, '--arg', '{}', '--arg-stdin'],
      [...baseArgs, '--arg-file', sampleFile, '--arg-stdin'],
      [...baseArgs, '--arg', '{}', '--arg-file', sampleFile, '--arg-stdin'],
    ]) {
      await assert.rejects(
        () => runCliSubcommand(conflictArgv, deadConn, poisonedStdin),
        /--arg, --arg-stdin, or --arg-file/,
      );
    }
    assert.equal(stdinReadAttempted, false, `${cmd} conflict must fail before reading stdin`);

    // Missing, empty, or overlong script/scriptFile and unknown flags all fail BEFORE reading stdin.
    const missingScriptArgv = cmd === 'run' ? ['run', '--arg-stdin'] : ['eval', '--arg-stdin'];
    await assert.rejects(() => buildCliPlan(missingScriptArgv, poisonedStdin), /Usage:/);
    await assert.rejects(
      () => buildCliPlan([...baseArgs, '--arg-stdin', '--include-boxes'], poisonedStdin),
      /not supported/,
    );
    if (cmd === 'run') {
      await assert.rejects(
        () => buildCliPlan(['run', '', '--arg-stdin'], poisonedStdin),
        /relative \.js or \.mjs path/,
      );
      await assert.rejects(
        () => buildCliPlan(['run', '   ', '--arg-stdin'], poisonedStdin),
        /end with \.js or \.mjs/,
      );
      await assert.rejects(
        () => buildCliPlan(['run', 'file.txt', '--arg-stdin'], poisonedStdin),
        /end with \.js or \.mjs/,
      );
      await assert.rejects(
        () => buildCliPlan(['run', './extract.js', '--arg-stdin'], poisonedStdin),
        /must not contain empty, "\.", or "\.\."/,
      );
      await assert.rejects(
        () => buildCliPlan(['run', '../extract.js', '--arg-stdin'], poisonedStdin),
        /must not contain empty, "\.", or "\.\."/,
      );
      await assert.rejects(
        () => buildCliPlan(['run', `${'a'.repeat(498)}.js`, '--arg-stdin'], poisonedStdin),
        /relative \.js or \.mjs path/,
      );
    } else {
      await assert.rejects(
        () => buildCliPlan(['eval', '', '--arg-stdin'], poisonedStdin),
        /non-empty/,
      );
      await assert.rejects(
        () => buildCliPlan(['eval', '   ', '--arg-stdin'], poisonedStdin),
        /non-empty/,
      );
      await assert.rejects(
        () =>
          buildCliPlan(['eval', '', '--script-file', 'extract.js', '--arg-stdin'], poisonedStdin),
        /not both/,
      );
      await assert.rejects(
        () => buildCliPlan(['eval', '--script-file=', '--arg-stdin'], poisonedStdin),
        /relative \.js or \.mjs path/,
      );
      await assert.rejects(
        () => buildCliPlan(['eval', '--script-file', 'foo.txt', '--arg-stdin'], poisonedStdin),
        /end with \.js or \.mjs/,
      );
      await assert.rejects(
        () => buildCliPlan(['eval', '--script-file', './extract.js', '--arg-stdin'], poisonedStdin),
        /must not contain empty, "\.", or "\.\."/,
      );
      await assert.rejects(
        () =>
          buildCliPlan(
            ['eval', `--script-file=${'a'.repeat(498)}.js`, '--arg-stdin'],
            poisonedStdin,
          ),
        /relative \.js or \.mjs path/,
      );
      await assert.rejects(
        () => buildCliPlan(['eval', 'a'.repeat(32_769), '--arg-stdin'], poisonedStdin),
        RangeError,
      );
    }
    assert.equal(stdinReadAttempted, false, `${cmd} invalid script must fail before reading stdin`);

    // Empty --arg-file= and zero-echo invalid JSON fail cleanly.
    await assert.rejects(
      () => buildCliPlan([...baseArgs, '--arg-file='], ''),
      /--arg-file requires a non-empty path/,
    );
    const secret = 'SECRET-SCRIPT-ARG-NEVER-ECHO';
    await assert.rejects(
      () => buildCliPlan([...baseArgs, '--arg', `{"token":${secret}}`], ''),
      (err: unknown) => {
        assert.ok(err instanceof TypeError);
        assert.match(err.message, new RegExp(`Invalid JSON input for stealthcdp ${cmd}`));
        assert.doesNotMatch(err.message, new RegExp(secret));
        return true;
      },
    );

    // 3. Exact 32,768 UTF-16 JSON-char limit passes; 32,769 fails BEFORE connecting (zero tool calls).
    const exactArg = JSON.stringify('a'.repeat(32_766)); // 2 quotes + 32766 = 32768 chars
    assert.equal(exactArg.length, 32_768);
    const exactBuilt = await buildCliPlan([...baseArgs, '--arg', exactArg], '');
    assert.equal(exactBuilt.plan.kind, 'tool');
    if (exactBuilt.plan.kind === 'tool') {
      assert.equal((exactBuilt.plan.toolArgs.arg as string).length, 32_766);
    }

    // Whitespace-padded file > 32,768 raw bytes whose compact JSON is <= 32,768 chars succeeds.
    const paddedFile = join(dir, `${cmd}-padded.json`);
    await writeFile(paddedFile, `${' '.repeat(40_000)}{"ok":true}`, 'utf8');
    const paddedBuilt = await buildCliPlan([...baseArgs, '--arg-file', paddedFile], '');
    assert.equal(paddedBuilt.plan.kind, 'tool');
    if (paddedBuilt.plan.kind === 'tool') {
      assert.deepEqual(paddedBuilt.plan.toolArgs.arg, { ok: true });
    }

    const tooLongArg = JSON.stringify('a'.repeat(32_767)); // 32769 chars
    assert.equal(tooLongArg.length, 32_769);
    const tooLongFile = join(dir, `${cmd}-too-long.json`);
    await writeFile(tooLongFile, tooLongArg, 'utf8');
    for (const overArgv of [
      [...baseArgs, '--arg', tooLongArg],
      [...baseArgs, '--arg-file', tooLongFile],
      [...baseArgs, '--arg-stdin'],
    ]) {
      await assert.rejects(
        () => runCliSubcommand(overArgv, deadConn, tooLongArg),
        (err: unknown) => {
          assert.ok(err instanceof RangeError, `${cmd} over-limit should throw RangeError`);
          assert.match(err.message, /32768 JSON characters/);
          return true;
        },
      );
    }
  }
});
