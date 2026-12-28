import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCliPlan } from '../../src/cli/index.ts';
import { removeTree } from '../../src/utils.ts';

test('U-1: run & eval support repeatable --arg-kv (pure string) and local UTF-8 --arg-text merged with base JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-u1-'));
  t.after(() => removeTree(dir));

  const baseFile = join(dir, 'base.json');
  await writeFile(
    baseFile,
    JSON.stringify({ action: 'old', keep: 123, nested: { a: true } }),
    'utf8',
  );

  // Include UTF-8 BOM + Chinese multiline text to verify lossless UTF-8 read + BOM strip.
  const draftFile = join(dir, 'draft.txt');
  const draftContent = '不同意。\n理由：价格高于省内基准线 12.5%，请核实附件 1=A。';
  await writeFile(
    draftFile,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(draftContent, 'utf8')]),
  );

  const built = await buildCliPlan(
    [
      'run',
      'verify.js',
      '--tab-id',
      't5',
      '--arg-file',
      baseFile,
      '--arg-kv',
      'id=000123',
      '--arg-kv',
      'action=contractAction.do',
      '--arg-kv',
      'expr=a=b=c',
      '--arg-kv',
      'flag=true',
      '--arg-kv',
      'empty=',
      '--arg-text',
      `expected=${draftFile}`,
      '--snapshot',
      'true',
    ],
    '',
  );
  assert.equal(built.plan.kind, 'tool');
  if (built.plan.kind === 'tool') {
    assert.equal(built.plan.toolName, 'browser_run_script');
    assert.equal(built.plan.toolArgs.tabId, 't5');
    assert.equal(built.plan.toolArgs.snapshot, true);
    assert.deepEqual(built.plan.toolArgs.arg, {
      action: 'contractAction.do',
      keep: 123,
      nested: { a: true },
      id: '000123', // strictly string, never coerced to number!
      expr: 'a=b=c', // split only on first '='
      flag: 'true', // strictly string, never coerced to boolean!
      empty: '',
      expected: draftContent,
    });
  }

  // Works on eval too (including --snapshot diff post-snapshot).
  const evalBuilt = await buildCliPlan(
    ['eval', 'return arg', '--arg-kv', 'pid=78967425', '--snapshot', '{"mode":"diff"}'],
    '',
  );
  assert.equal(evalBuilt.plan.kind, 'tool');
  if (evalBuilt.plan.kind === 'tool') {
    assert.equal(evalBuilt.plan.toolName, 'browser_evaluate');
    assert.deepEqual(evalBuilt.plan.toolArgs.arg, { pid: '78967425' });
    assert.deepEqual(evalBuilt.plan.toolArgs.snapshot, { mode: 'diff' });
  }

  // Static validation errors: duplicate keys, forbidden keys, missing '=', non-object base, invalid UTF-8, >32768 chars.
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-kv', 'k=1', '--arg-kv', 'k=2'], ''),
    /Duplicate script argument key "k"/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-kv', 'k=1', '--arg-text', `k=${draftFile}`], ''),
    /Duplicate script argument key "k"/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-kv', '__proto__=bad'], ''),
    /Forbidden script argument key/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-kv', 'constructor=bad'], ''),
    /Forbidden script argument key/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-kv', 'noequals'], ''),
    /expects <key=value>/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-text', 'k='], ''),
    /non-empty file path/,
  );
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg', '[1,2]', '--arg-kv', 'a=1'], ''),
    /non-object base argument/,
  );

  // Invalid UTF-8 file rejected cleanly.
  const badUtf8 = join(dir, 'bad.bin');
  await writeFile(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-text', `k=${badUtf8}`], ''),
    /not valid UTF-8/,
  );

  // Oversized merged arg fails before connecting (32,768 UTF-16 JSON char cap).
  const hugeText = join(dir, 'huge.txt');
  await writeFile(hugeText, 'a'.repeat(32_760), 'utf8');
  await assert.rejects(
    () => buildCliPlan(['run', 'a.js', '--arg-text', `expected=${hugeText}`], ''),
    (err: unknown) => err instanceof RangeError && /32768 JSON characters/.test(err.message),
  );
});

test('U-5 & U-3: CLI navigation --wait-* shorthands and snap --root-css/--roles/--exclude-roles parse and validate cleanly', async () => {
  // Navigation wait shorthands across open, goto, reload, back, forward.
  const navCases: Array<[string[], Record<string, unknown>]> = [
    [
      ['goto', 'https://example.test', '--wait-text', '客户名称', '--timeout', '15000'],
      {
        action: 'goto',
        url: 'https://example.test',
        timeout: 15000,
        expect: { target: { text: '客户名称' } },
      },
    ],
    [
      ['open', 'https://example.test', '--wait-css', '#todo', '--wait-frame-name', 'main'],
      {
        action: 'open',
        url: 'https://example.test',
        expect: { target: { css: '#todo' }, frame: { name: 'main' } },
      },
    ],
    [
      ['reload', '--wait-css', '.approval-form', '--wait-frame-url', '*detail*'],
      {
        action: 'reload',
        expect: { target: { css: '.approval-form' }, frame: { url: '*detail*' } },
      },
    ],
    [
      ['back', '--wait-text', '待办事项'],
      { action: 'back', expect: { target: { text: '待办事项' } } },
    ],
    [
      ['forward', '--wait-css', '#next'],
      { action: 'forward', expect: { target: { css: '#next' } } },
    ],
  ];

  for (const [argv, expected] of navCases) {
    const built = await buildCliPlan(argv, '');
    assert.equal(built.plan.kind, 'tool');
    if (built.plan.kind === 'tool') {
      assert.equal(built.plan.toolName, 'browser_navigate');
      assert.deepEqual(built.plan.toolArgs, expected);
    }
  }

  // Conflicts on navigation wait flags.
  await assert.rejects(
    () => buildCliPlan(['goto', 'https://a.test', '--wait-text', 'A', '--wait-css', '#a'], ''),
    /at most one of --wait-text or --wait-css/,
  );
  await assert.rejects(
    () =>
      buildCliPlan(
        ['goto', 'https://a.test', '--expect', '{"target":{"css":"#a"}}', '--wait-text', 'A'],
        '',
      ),
    /Cannot combine --expect with --wait-/,
  );
  await assert.rejects(
    () => buildCliPlan(['reload', '--wait-frame-name', 'main'], ''),
    /requires --wait-text or --wait-css/,
  );

  // Snap --root-css, --roles, --exclude-roles.
  const snapBuilt = await buildCliPlan(
    ['snap', '--root-css', '#approval-form', '--exclude-roles', 'cell, row', '--exclude-disabled'],
    '',
  );
  assert.equal(snapBuilt.plan.kind, 'tool');
  if (snapBuilt.plan.kind === 'tool') {
    assert.equal(snapBuilt.plan.toolName, 'browser_snapshot');
    assert.deepEqual(snapBuilt.plan.toolArgs, {
      mode: 'interactive',
      rootCss: '#approval-form',
      excludeRoles: ['cell', 'row'],
      excludeDisabled: true,
    });
  }

  await assert.rejects(
    () => buildCliPlan(['snap', '--roles', 'button', '--exclude-roles', 'cell'], ''),
    /Specify either --roles or --exclude-roles/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--root', 'e1', '--root-css', '#x'], ''),
    /Specify at most one of --root, --root-css, or --root-role/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--mode', 'diff', '--root-css', '#x'], ''),
    /rootCss cannot be combined with mode="diff"/,
  );
});
