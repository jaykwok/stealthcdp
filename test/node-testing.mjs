// Exercise the published subpath exports, rather than source-relative imports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ScriptedChrome, createInputReport } from 'stealthcdp/testing';
import { InputActionError } from 'stealthcdp';
import { createInputScope, InputScope, Composition, PresentationLease } from 'stealthcdp/raw';

// Verify `stealthcdp/client` loads cleanly in an isolated process without loading MCP server/client packages.
const clientProbeOut = execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    [
      "import { registerHooks } from 'node:module';",
      'const loaded = [];',
      'registerHooks({ load(url, ctx, next) { loaded.push(url); return next(url, ctx); } });',
      "const mod = await import('stealthcdp/client');",
      'const forbidden = loaded.filter((u) => /modelcontextprotocol|node_modules\\/(?:ws|zod|proxy-chain)\\/|\\/(?:mcp|browser|page|dom|input|protocol)\\/|\\/runtime\\/session\\.js/.test(u));',
      'console.log(JSON.stringify({ exports: Object.keys(mod).sort(), forbidden }));',
    ].join(' '),
  ],
  { encoding: 'utf8' },
);
const clientProbe = JSON.parse(clientProbeOut.trim());
assert.deepEqual(clientProbe.exports, [
  'DaemonClient',
  'ToolCallError',
  'connectDaemon',
  'daemonStatus',
  'ensureDaemon',
]);
assert.deepEqual(
  clientProbe.forbidden,
  [],
  `stealthcdp/client unexpectedly loaded MCP modules: ${clientProbe.forbidden.join(', ')}`,
);

// Verify CLI entrypoint static load also avoids loading MCP server/client packages until server mode is entered.
const cliProbeOut = execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    [
      "import { registerHooks } from 'node:module';",
      'const loaded = [];',
      'registerHooks({ load(url, ctx, next) { loaded.push(url); return next(url, ctx); } });',
      "await import('./dist/cli/main.js');",
      'const forbidden = loaded.filter((u) => /modelcontextprotocol|node_modules\\/(?:ws|zod|proxy-chain)\\/|\\/(?:mcp|browser|page|dom|input|protocol)\\/|\\/runtime\\/session\\.js/.test(u));',
      'console.log(JSON.stringify({ forbidden }));',
    ].join(' '),
  ],
  { encoding: 'utf8' },
);
const cliProbe = JSON.parse(cliProbeOut.trim());
assert.deepEqual(
  cliProbe.forbidden,
  [],
  `dist/cli/main.js unexpectedly loaded MCP modules on client path: ${cliProbe.forbidden.join(', ')}`,
);

const chrome = await ScriptedChrome.start();
try {
  const responses = [];
  const browser = await chrome.connect({ observe: { onResponse: (e) => responses.push(e) } });
  try {
    chrome.replyOnce('Runtime.evaluate', { result: { type: 'number', value: 42 } });
    assert.equal(
      (await browser.tabs[0].cdp.send('Runtime.evaluate', { expression: 'answer' })).result.value,
      42,
    );
    const reply = responses.findLast((e) => e.method === 'Runtime.evaluate');
    assert.ok(reply);
    assert.equal(reply.late, false);
    assert.equal(reply.seq, chrome.commands.findLast((c) => c.method === 'Runtime.evaluate').id);
    assert.equal(browser.connection.unansweredCount, 0);
    const session = await browser.attachSession(browser.tabs[0].id);
    chrome.handle('Input.dispatchKeyEvent', () => {});
    chrome.handle('Input.insertText', () => {});
    const scope = createInputScope(session);
    assert.ok(scope instanceof InputScope);
    const inputReport = await scope.run(async (input) => {
      assert.ok(input.composition instanceof Composition);
      await input.keyboard.down('Shift');
      await input.keyboard.insertText('scoped');
    });
    assert.equal(inputReport.phase, 'done');
    assert.equal(inputReport.cleanup, 'completed');
    assert.equal(inputReport.completedSegments, 1);
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Input.dispatchKeyEvent').at(-1).params.type,
      'keyUp',
    );
    await browser.inputScope(session).run(async (input) => {
      await input.keyboard.insertText('factory');
    });
    chrome.handle('Page.startScreencast', () => {});
    chrome.handle('Page.stopScreencast', () => {});
    const presentation = new PresentationLease(session);
    assert.ok(presentation instanceof PresentationLease);
    assert.equal((await presentation.start()).state, 'active');
    assert.equal((await presentation.close()).cleanup, 'completed');
    chrome.assertDone();
    const syntheticReport = createInputReport({
      action: 'click',
      status: 'interrupted',
      dispatched: 1,
      sent: { presses: 1 },
    });
    const syntheticError = new InputActionError(syntheticReport, new Error('detached'));
    assert.equal(syntheticError.report.sent.presses, 1);
    assert.equal(syntheticError.report.sent.moves, 0);
    console.log('testing subpath smoke ok');
  } finally {
    await browser.close();
  }
} finally {
  await chrome.close();
}
