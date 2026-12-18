import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fsPromises, { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { Browser } from '../../src/browser/browser.ts';
import {
  buildCliPlan,
  COMMAND_SPECS,
  formatCliSummaryHelp,
  formatCommandHelp,
  runCliSubcommand,
} from '../../src/cli/index.ts';
import { validateDaemonStartFlags } from '../../src/cli/server-args.ts';
import { main } from '../../src/mcp/cli.ts';
import { BrowserSessionManager } from '../../src/mcp/manager.ts';
import { encodePng } from '../../src/mcp/png.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { removeTree } from '../../src/utils.ts';
import { PACKAGE } from '../../src/version.ts';
import { layoutMetrics, makeAxButton, makeLayoutSnapshot } from '../fixtures/mcp-scripted.ts';

const PNG_RGBA_BASE64 = encodePng({
  width: 16,
  height: 16,
  data: new Uint8Array(16 * 16 * 4),
}).toString('base64');

test('tools, describe, resource, run, and call align dynamically across inspect, core, daemon, run_script-only, full, and disabled configs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-matrix-'));
  t.after(() => removeTree(dir));
  const uploadDir = join(dir, 'uploads');
  const downloadDir = join(dir, 'downloads');
  const scriptDir = join(dir, 'scripts');
  const stateDir = join(dir, 'state');
  const { mkdir } = await import('node:fs/promises');
  await Promise.all([mkdir(uploadDir), mkdir(downloadDir), mkdir(scriptDir), mkdir(stateDir)]);
  await writeFile(join(scriptDir, 'hello.js'), 'return { ok: true, arg };', 'utf8');

  const configs: Array<{
    name: string;
    browser: ConstructorParameters<typeof BrowserSessionManager>[0];
    expectedCount: number;
    mustHave: string[];
    mustLack: string[];
  }> = [
    {
      name: 'inspect',
      browser: { readOnly: true },
      expectedCount: 6,
      mustHave: [
        'browser_tabs',
        'browser_snapshot',
        'browser_find',
        'browser_read',
        'browser_wait',
        'browser_screenshot',
      ],
      mustLack: [
        'browser_act',
        'browser_navigate',
        'browser_evaluate',
        'browser_run_script',
        'browser_admin',
      ],
    },
    {
      name: 'agent-core',
      browser: { extensions: [] },
      expectedCount: 10,
      mustHave: [
        'browser_tabs',
        'browser_act',
        'browser_navigate',
        'browser_dialog',
        'browser_close_tab',
      ],
      mustLack: ['browser_downloads', 'browser_evaluate', 'browser_admin'],
    },
    {
      name: 'default-daemon',
      browser: {
        downloadDir,
        extensions: ['downloads', 'evaluate', 'network', 'console', 'admin'],
      },
      expectedCount: 16,
      mustHave: [
        'browser_downloads',
        'browser_evaluate',
        'browser_network',
        'browser_console',
        'browser_capture',
        'browser_admin',
      ],
      mustLack: ['browser_run_script', 'browser_response_body', 'browser_handoff'],
    },
    {
      name: 'run-script-only',
      browser: { scriptDir, extensions: ['run_script'] },
      expectedCount: 11,
      mustHave: ['browser_run_script', 'browser_act'],
      mustLack: ['browser_evaluate', 'browser_admin'],
    },
    {
      name: 'full-extensions',
      browser: {
        uploadDir,
        downloadDir,
        scriptDir,
        stateDir,
        allowNetworkBody: true,
        allowConsoleRuntime: true,
        humanInteraction: true,
        extensions: [
          'downloads',
          'evaluate',
          'run_script',
          'network',
          'console',
          'handoff',
          'admin',
        ],
      },
      expectedCount: 19,
      mustHave: ['browser_run_script', 'browser_response_body', 'browser_handoff', 'browser_admin'],
      mustLack: [],
    },
    {
      name: 'disabled-tool',
      browser: { extensions: [], disabledTools: ['browser_screenshot'] },
      expectedCount: 9,
      mustHave: ['browser_tabs', 'browser_act'],
      mustLack: ['browser_screenshot'],
    },
  ];

  const token = randomBytes(24).toString('hex');
  for (const cfg of configs) {
    const server = await startBrowserMcpSocketServer({
      tokens: { [token]: `user-${cfg.name}` },
      browser: cfg.browser,
    });
    const conn = { path: server.path, token, leaseId: `lease-${cfg.name}` };
    try {
      const listed = await runCliSubcommand(['tools', '--json'], conn);
      assert.equal(listed.exitCode, 0, cfg.name);
      const parsed = JSON.parse(listed.stdout) as {
        tools: Array<{ name: string; description: string; inputSchema?: unknown }>;
      };
      assert.equal(parsed.tools.length, cfg.expectedCount, `${cfg.name} tool count`);
      // `tools` stays compact and never dumps full schemas by default.
      for (const tool of parsed.tools) {
        assert.equal(tool.inputSchema, undefined, `${cfg.name} tools must omit inputSchema`);
      }
      const names = new Set(parsed.tools.map((x) => x.name));
      for (const h of cfg.mustHave) assert.ok(names.has(h), `${cfg.name} should expose ${h}`);
      for (const l of cfg.mustLack) assert.ok(!names.has(l), `${cfg.name} should omit ${l}`);

      // `describe` exposes full inputSchema for listed tools and rejects absent ones.
      const described = await runCliSubcommand(['describe', cfg.mustHave[0]!, '--json'], conn);
      assert.equal(described.exitCode, 0);
      const detail = JSON.parse(described.stdout) as {
        name: string;
        inputSchema: { type: string };
      };
      assert.equal(detail.name, cfg.mustHave[0]);
      assert.equal(detail.inputSchema.type, 'object');

      if (cfg.mustLack.length > 0) {
        await assert.rejects(
          () => runCliSubcommand(['describe', cfg.mustLack[0]!], conn),
          /not exposed by the connected daemon/,
        );
      }

      // `call browser_tabs` works cleanly on every config.
      const tabsRes = await runCliSubcommand(['call', 'browser_tabs', '--json'], conn);
      assert.equal(tabsRes.exitCode, 0);
      assert.equal((tabsRes.data as { connected: boolean }).connected, false);

      // `resource list` enumerates both fixed resources and templates.
      const resList = await runCliSubcommand(['resource', 'list', '--json'], conn);
      assert.equal(resList.exitCode, 0);
      const resData = JSON.parse(resList.stdout) as {
        resources: Array<{ uri: string }>;
        resourceTemplates: Array<{ uriTemplate: string }>;
      };
      assert.deepEqual(resData.resources.map((r) => r.uri).sort(), [
        'browser://events',
        'browser://state',
      ]);
      assert.deepEqual(resData.resourceTemplates.map((r) => r.uriTemplate).sort(), [
        'browser://tabs/{tabId}/console',
        'browser://tabs/{tabId}/network',
        'browser://tabs/{tabId}/snapshot',
      ]);

      // `resource read browser://state` succeeds.
      const stateRes = await runCliSubcommand(['resource', 'read', 'browser://state'], conn);
      assert.equal(stateRes.exitCode, 0);
      assert.equal((JSON.parse(stateRes.stdout) as { connected: boolean }).connected, false);

      // Specific checks on run_script-only & full-extensions.
      if (cfg.name === 'run-script-only') {
        await assert.rejects(
          () => runCliSubcommand(['eval', '--script-file', 'hello.js'], conn),
          /stealthcdp run <scriptFile>/,
        );
      }
      if (cfg.name === 'full-extensions') {
        const handoffDesc = await runCliSubcommand(['describe', 'browser_handoff', '--json'], conn);
        assert.equal(handoffDesc.exitCode, 0);
        assert.equal((handoffDesc.data as { name: string }).name, 'browser_handoff');
        await assert.rejects(
          () => runCliSubcommand(['call', 'browser_handoff', '{}'], conn),
          /elicitation/i,
        );
      }
    } finally {
      await server.close();
    }
  }
});

test('CLI shortcuts, help examples, shot atomic save, resource peek, and AbortSignal cancellation pass against real MCP server + ScriptedChrome', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-e2e-'));
  t.after(() => removeTree(dir));
  const uploadDir = join(dir, 'uploads');
  const downloadDir = join(dir, 'downloads');
  const scriptDir = join(dir, 'scripts');
  const { mkdir } = await import('node:fs/promises');
  await Promise.all([mkdir(uploadDir), mkdir(downloadDir), mkdir(scriptDir)]);
  await writeFile(join(uploadDir, 'note.txt'), 'upload-secret-body', 'utf8');
  await writeFile(join(uploadDir, 'doc.pdf'), '%PDF-1.4', 'utf8');
  await writeFile(join(scriptDir, 'extract.js'), 'return { ok: true, count: 3 };', 'utf8');

  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());

  let inputDispatches = 0;
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Network.enable', () => undefined);
  chrome.handle('Network.disable', () => undefined);
  chrome.handle('Log.enable', () => undefined);
  chrome.handle('Log.disable', () => undefined);
  chrome.handle('Input.dispatchKeyEvent', () => {
    inputDispatches++;
  });
  chrome.handle('Input.dispatchMouseEvent', () => {
    inputDispatches++;
  });
  chrome.handle('Input.insertText', () => {
    inputDispatches++;
  });
  chrome.handle('Page.captureScreenshot', () => ({ data: PNG_RGBA_BASE64 }));
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(800, 600, 600));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['b1'],
      },
      makeAxButton('b1', 101, 'Submit'),
    ],
  }));
  chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `obj-${(params as { backendNodeId?: number }).backendNodeId ?? 1}`,
    },
  }));
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('isConnected')) return { result: { type: 'boolean', value: true } };
    if (fn.includes('extract') || fn.includes('count: 3')) {
      return { result: { type: 'object', value: { ok: true, count: 3 } } };
    }
    return {
      result: {
        type: 'object',
        value: [
          {
            ok: true,
            value: {
              tag: 'button',
              text: 'Submit',
              visible: true,
              enabled: true,
              box: { x: 10, y: 10, width: 80, height: 30 },
            },
          },
        ],
      },
    };
  });
  chrome.handle('Runtime.evaluate', (params) => {
    const expr = String((params as { expression?: string }).expression ?? '');
    if (expr.includes('count: 3')) {
      return {
        result: {
          type: 'object',
          value: {
            type: 'json',
            json: JSON.stringify({ ok: true, count: 3 }),
          },
        },
      };
    }
    return { result: { type: 'object', value: { visible: true, focused: true } } };
  });

  const browser = await chrome.connect();
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([browser.tabs[0]!.mainFrame.id], [[101]]),
  );
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-e2e-user' },
    browser: {
      uploadDir,
      downloadDir,
      scriptDir,
      allowNetworkBody: true,
      allowConsoleRuntime: true,
      extensions: ['downloads', 'evaluate', 'run_script', 'network', 'console', 'admin'],
    },
  });
  t.after(() => server.close());
  const conn = { path: server.path, token, leaseId: 'cli-e2e-lease' };

  // 1. Open tab and test `resource read` peek does NOT overwrite `snap --diff` baseline.
  const openRes = await runCliSubcommand(['open', 'about:blank', '--json'], conn);
  assert.equal(openRes.exitCode, 0, openRes.stderr);
  const { tabId } = JSON.parse(openRes.stdout) as { tabId: string };

  const snap1 = await runCliSubcommand(
    ['snap', '--tab', tabId, '--no-boxes', '--include-viewport-churn', '--json'],
    conn,
  );
  assert.equal(snap1.exitCode, 0, snap1.stderr);
  const snap1Id = (snap1.data as { snapshotId?: string }).snapshotId;
  assert.ok(snap1Id);
  const peek = await runCliSubcommand(
    ['resource', 'read', `browser://tabs/${tabId}/snapshot`],
    conn,
  );
  assert.equal(peek.exitCode, 0);
  assert.match(peek.stdout, /Submit/);
  const diffAfterPeek = await runCliSubcommand(['snap', '--tab', tabId, '--diff', '--json'], conn);
  assert.equal(diffAfterPeek.exitCode, 0);
  const diffObj = (
    diffAfterPeek.data as {
      diff?: {
        baselineSnapshotId?: string;
        added: unknown[];
        changed: unknown[];
        removed: unknown[];
      };
    }
  ).diff;
  assert.ok(diffObj);
  assert.equal(diffObj.baselineSnapshotId, snap1Id);
  assert.equal(diffObj.added.length, 0);
  assert.equal(diffObj.changed.length, 0);
  assert.equal(diffObj.removed.length, 0);

  // 2. `call browser_admin` executes input_policy_get & input_policy_set verbatim.
  const policyGet = await runCliSubcommand(
    [
      'call',
      'browser_admin',
      JSON.stringify({ command: { action: 'input_policy_get', tabId } }),
      '--json',
    ],
    conn,
  );
  assert.equal(policyGet.exitCode, 0, policyGet.stderr);
  assert.ok((policyGet.data as { policy?: unknown }).policy);

  // 3. `shot` atomic local save returns actual mimeType, bytes, and path; `--save-as` saves inside downloadDir.
  const localShot = join(dir, 'nested', 'preview.png');
  const shotLocal = await runCliSubcommand(
    ['shot', localShot, '--max-width', '1280', '--json'],
    conn,
  );
  assert.equal(shotLocal.exitCode, 0, shotLocal.stderr);
  const savedInfo = (
    shotLocal.data as { saved?: { path: string; bytes: number; mimeType: string } }
  ).saved;
  assert.ok(savedInfo);
  assert.equal(savedInfo.path, localShot);
  assert.equal(savedInfo.mimeType, 'image/png');
  assert.equal(savedInfo.bytes, Buffer.from(PNG_RGBA_BASE64, 'base64').length);
  assert.deepEqual(await readFile(localShot), Buffer.from(PNG_RGBA_BASE64, 'base64'));

  // Marked shot with `--include-frames` forwards cleanly.
  const shotMarked = await runCliSubcommand(
    ['shot', '--marks', 'interactive', '--include-frames', '--json'],
    conn,
  );
  assert.equal(shotMarked.exitCode, 0, shotMarked.stderr);

  // Local write failure clearly reports remote completion.
  await assert.rejects(
    () => runCliSubcommand(['shot', dir, '--json'], conn),
    /Remote screenshot succeeded \(image\/png, \d+ bytes\), but failed to write local file/,
  );

  // Server-side `--save-as` commits inside downloadDir.
  const shotServer = await runCliSubcommand(
    [
      'shot',
      '--save-as',
      'server-shot.jpg',
      '--format',
      'jpeg',
      '--quality',
      '90',
      '--scale',
      '1',
      '--json',
    ],
    conn,
  );
  assert.equal(shotServer.exitCode, 0, shotServer.stderr);
  assert.ok((await stat(join(downloadDir, 'server-shot.jpg'))).size > 0);

  // 4. `wait` combines `--ms` + condition cleanly.
  const waitCombo = await runCliSubcommand(
    ['wait', '--ms', '5', '--url', 'about:blank', '--json'],
    conn,
  );
  assert.equal(waitCombo.exitCode, 0, waitCombo.stderr);
  assert.equal((waitCombo.data as { matched: boolean }).matched, true);

  // 5. `net read --resource-types` and `console read --levels` forward cleanly.
  assert.equal(
    (await runCliSubcommand(['net', 'start', '--tab', tabId, '--json'], conn)).exitCode,
    0,
  );
  const netRead = await runCliSubcommand(
    ['net', 'read', '--tab', tabId, '--resource-types', 'Fetch,XHR', '--limit', '10', '--json'],
    conn,
  );
  assert.equal(netRead.exitCode, 0, netRead.stderr);
  assert.equal(
    (await runCliSubcommand(['console', 'start', '--tab', tabId, '--json'], conn)).exitCode,
    0,
  );
  const consoleRead = await runCliSubcommand(
    ['console', 'read', '--tab', tabId, '--levels', 'warning,error', '--limit', '10', '--json'],
    conn,
  );
  assert.equal(consoleRead.exitCode, 0, consoleRead.stderr);

  // 6. `run` calls browser_run_script with `--save-as` and `--min-bytes` / `--expected-bytes`.
  const runPlan = await buildCliPlan(
    [
      'run',
      'extract.js',
      '--frame-name',
      'checkout',
      '--save-as',
      'out.json',
      '--min-bytes',
      '2',
      '--expected-bytes',
      '24',
    ],
    '',
  );
  assert.equal(runPlan.plan.kind, 'tool');
  assert.equal(runPlan.plan.toolName, 'browser_run_script');
  assert.deepEqual(runPlan.plan.toolArgs, {
    scriptFile: 'extract.js',
    frame: { name: 'checkout' },
    saveAs: { name: 'out.json', minBytes: 2, expectedBytes: 24 },
  });
  const runOk = await runCliSubcommand(
    ['run', 'extract.js', '--tab', tabId, '--save-as', 'result.json', '--min-bytes', '2', '--json'],
    conn,
  );
  assert.equal(runOk.exitCode, 0, runOk.stderr);
  assert.ok((await stat(join(downloadDir, 'result.json'))).size >= 2);

  // `run --arg-file` and `run --arg-stdin` execute end-to-end against real MCP server.
  const argJsonFile = join(dir, 'run-arg.json');
  await writeFile(argJsonFile, '\uFEFF{"pid":"123"}', 'utf8');
  const runArgFile = await runCliSubcommand(
    ['run', 'extract.js', '--tab', tabId, '--arg-file', argJsonFile, '--json'],
    conn,
  );
  assert.equal(runArgFile.exitCode, 0, runArgFile.stderr);
  const runArgStdin = await runCliSubcommand(
    ['run', 'extract.js', '--tab', tabId, '--arg-stdin', '--json'],
    conn,
    '{"pid":"456"}',
  );
  assert.equal(runArgStdin.exitCode, 0, runArgStdin.stderr);

  const runTooSmall = await runCliSubcommand(
    [
      'run',
      'extract.js',
      '--tab',
      tabId,
      '--save-as',
      'too-small.json',
      '--min-bytes',
      '999',
      '--json',
    ],
    conn,
  );
  assert.equal(runTooSmall.exitCode, 1);
  assert.match(String((runTooSmall.data as { message?: string }).message), /below minBytes/);
  await assert.rejects(() => stat(join(downloadDir, 'too-small.json')));

  // Navigation --wait-until/--expect/--snapshot and dialog --snapshot build canonical payloads.
  const navPlan = await buildCliPlan(
    [
      'goto',
      'https://example.test',
      '--wait-until',
      'domcontentloaded',
      '--expect',
      '{"target":{"css":"#ok"}}',
      '--snapshot',
      '{"mode":"diff","excludeReadonly":true}',
    ],
    '',
  );
  assert.equal(navPlan.plan.kind, 'tool');
  assert.deepEqual(navPlan.plan.toolArgs, {
    action: 'goto',
    url: 'https://example.test',
    waitUntil: 'domcontentloaded',
    expect: { target: { css: '#ok' } },
    snapshot: { mode: 'diff', excludeReadonly: true },
  });
  const dialogPlan = await buildCliPlan(
    ['dialog', 'accept', 'yes', '--snapshot', '{"mode":"interactive","root":"activeDialog"}'],
    '',
  );
  assert.equal(dialogPlan.plan.kind, 'tool');
  assert.deepEqual(dialogPlan.plan.toolArgs, {
    accept: true,
    promptText: 'yes',
    snapshot: { mode: 'interactive', root: 'activeDialog' },
  });
  const selectDyn = await buildCliPlan(
    ['select', '--css', '#country', '--frame-url', '*checkout*', 'US', 'CA', '--wait-for', 'none'],
    '',
  );
  assert.equal(selectDyn.plan.kind, 'tool');
  assert.deepEqual(selectDyn.plan.toolArgs, {
    steps: [
      {
        action: 'select',
        target: { css: '#country' },
        frame: { url: '*checkout*' },
        values: ['US', 'CA'],
      },
    ],
    waitFor: 'none',
  });
  const checkDyn = await buildCliPlan(
    ['check', '--role', 'checkbox', '--name', 'Agree', '--frame-name', 'checkout', '--uncheck'],
    '',
  );
  assert.equal(checkDyn.plan.kind, 'tool');
  assert.deepEqual(checkDyn.plan.toolArgs, {
    steps: [
      {
        action: 'check',
        target: { role: 'checkbox', name: 'Agree' },
        frame: { name: 'checkout' },
        checked: false,
      },
    ],
  });

  // 7. Schema-valid but business-invalid `act` payload fails server preflight with ZERO input dispatched.
  const beforeDispatches = inputDispatches;
  const badAct = await runCliSubcommand(
    [
      'act',
      JSON.stringify({
        tabId,
        steps: [
          { action: 'press_key', key: 'Enter' },
          { action: 'type', textFile: 'note.txt' },
        ],
      }),
      '--json',
    ],
    conn,
  );
  assert.equal(badAct.exitCode, 1);
  assert.match(String((badAct.data as { message?: string }).message), /requires "ref"/);
  assert.equal(inputDispatches, beforeDispatches, 'preflight failure must dispatch zero input');

  // 8. `fill --text-file`, `type --text-file`, `upload`, dynamic `click`/`select`/`check` build canonical MCP payloads.
  const fillTextFile = await buildCliPlan(
    [
      'fill',
      '--role',
      'textbox',
      '--name',
      'Notes',
      '--frame-name',
      'checkout',
      '--text-file',
      'note.txt',
    ],
    '',
  );
  assert.equal(fillTextFile.plan.kind, 'tool');
  assert.deepEqual(fillTextFile.plan.toolArgs, {
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Notes' },
        frame: { name: 'checkout' },
        textFile: 'note.txt',
      },
    ],
  });
  // Verify CLI never expanded file content into `text`.
  assert.doesNotMatch(JSON.stringify(fillTextFile.plan.toolArgs), /upload-secret-body/);

  const uploadPlan = await buildCliPlan(['upload', 'e7', 'doc.pdf', 'note.txt', '--diff'], '');
  assert.equal(uploadPlan.plan.kind, 'tool');
  assert.deepEqual(uploadPlan.plan.toolArgs, {
    steps: [{ action: 'upload', ref: 'e7', files: ['doc.pdf', 'note.txt'] }],
    snapshot: { mode: 'diff' },
  });

  // 9. AbortSignal (SIGINT) cancels an in-flight wait cleanly without claiming safe retry.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('SIGINT')), 40);
  t.after(() => clearTimeout(timer));
  await assert.rejects(
    () => runCliSubcommand(['wait', '--ms', '5000', '--tab', tabId], conn, '', controller.signal),
    /Request cancelled while executing "browser_wait".*inspect page state before retrying/,
  );

  // 10. Every executable help example in COMMAND_SPECS parses cleanly and passes MCP server Zod schema validation.
  for (const spec of COMMAND_SPECS) {
    if (spec.name === 'daemon') continue;
    for (const example of spec.examples) {
      const built = await buildCliPlan(example, '');
      if (built.plan.kind !== 'tool') continue;
      // Avoid writing real files to cwd for `shot preview.png ...` example by checking plan directly & redirecting shot path.
      const testArgs =
        spec.name === 'shot' && built.plan.shotOutputPath
          ? [spec.name, join(dir, 'example-shot.png'), ...example.slice(2)]
          : example;
      let res: Awaited<ReturnType<typeof runCliSubcommand>>;
      try {
        res = await runCliSubcommand(testArgs, conn);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        assert.fail(`Help example threw transport/schema error (${example.join(' ')}): ${msg}`);
      }
      // If the tool returned isError, it may only be due to page/tab/ref/script precondition,
      // NEVER an MCP Zod schema validation failure ("Invalid arguments" / "Unrecognized key").
      if (res.exitCode !== 0) {
        assert.doesNotMatch(
          res.stderr ?? '',
          /Invalid arguments for tool|Unrecognized key|invalid_type|invalid_union/i,
          `Help example failed MCP Zod validation (${example.join(' ')}): ${res.stderr}`,
        );
      }
    }
  }
});

test('CLI hardening: empty socket-path, shot & stdin abort, schema-derived help enums, snap explicit false, daemon limit preflight, and find conflicts', async (t) => {
  // 1. Explicit empty or whitespace --socket-path rejects before touching stored daemon or spawning.
  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'audit-user' },
    browser: { extensions: [] },
  });
  t.after(() => server.close());

  const stateDir = await mkdtemp(join(tmpdir(), 'stealthcdp-empty-sock-'));
  t.after(() => removeTree(stateDir));
  const statePath = join(stateDir, 'daemon.json');
  await writeFile(
    statePath,
    JSON.stringify({ path: server.path, token, pid: process.pid, startedAt: Date.now() }),
    { mode: 0o600 },
  );
  const prevState = process.env.STEALTHCDP_CLI_STATE;
  const spawnMock = t.mock.method(childProcess, 'spawn', () => {
    throw new Error('Unexpected daemon spawn');
  });
  syncBuiltinESMExports();
  try {
    process.env.STEALTHCDP_CLI_STATE = statePath;
    for (const emptyArgv of [
      ['call', 'browser_tabs', '--socket-path=', '--json'],
      ['call', 'browser_tabs', '--socket-path', '   ', '--json'],
    ]) {
      await assert.rejects(
        () => runCliSubcommand(emptyArgv),
        (err: unknown) => {
          assert.ok(err instanceof TypeError);
          assert.match(err.message, /--socket-path requires a non-empty path/);
          return true;
        },
      );
    }
    assert.equal(spawnMock.mock.callCount(), 0);
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    if (prevState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = prevState;
  }

  // 2. Aborting AbortSignal while a local screenshot is staged preserves existing file & removes temp file.
  const shotDir = await mkdtemp(join(tmpdir(), 'stealthcdp-shot-abort-'));
  t.after(() => removeTree(shotDir));
  for (const hasExisting of [true, false]) {
    const target = join(shotDir, hasExisting ? 'existing.png' : 'fresh.png');
    if (hasExisting) await writeFile(target, 'original');
    const ac = new AbortController();
    const connectMock = t.mock.method(Client.prototype, 'connect', async () => {});
    const closeMock = t.mock.method(Client.prototype, 'close', async () => {});
    const callMock = t.mock.method(Client.prototype, 'callTool', async () => ({
      content: [
        {
          type: 'image' as const,
          data: Buffer.from('replacement').toString('base64'),
          mimeType: 'image/png',
        },
      ],
    }));
    const origOpen = fsPromises.open;
    const openMock = t.mock.method(fsPromises, 'open', async (p: unknown, ...args: unknown[]) => {
      const handle = await (origOpen as (...a: unknown[]) => Promise<unknown>)(p, ...args);
      if (args[0] === 'wx' && String(p).endsWith('.tmp')) {
        ac.abort(new Error('Interrupted (SIGINT)'));
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const unusedPath =
        process.platform === 'win32'
          ? '\\\\.\\pipe\\stealthcdp-unused'
          : '/tmp/stealthcdp-unused.sock';
      await assert.rejects(
        () => runCliSubcommand(['shot', target], { path: unusedPath, token }, '', ac.signal),
        /cancelled before committing/,
      );
      if (hasExisting) {
        assert.equal(await readFile(target, 'utf8'), 'original');
      } else {
        await assert.rejects(() => stat(target));
      }
      const leftovers = (await readdir(shotDir)).filter((f) => f.endsWith('.tmp'));
      assert.deepEqual(leftovers, []);
    } finally {
      openMock.mock.restore();
      callMock.mock.restore();
      closeMock.mock.restore();
      connectMock.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // 3. Aborting AbortSignal interrupts pending `act --stdin` immediately without waiting for EOF.
  {
    const ac = new AbortController();
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    let markReading!: () => void;
    const reading = new Promise<void>((r) => {
      markReading = r;
    });
    let cleanedUp = false;
    const input = (async function* () {
      try {
        markReading();
        await gate;
        yield '{}';
      } finally {
        cleanedUp = true;
      }
    })();
    const pending = runCliSubcommand(['act', '--stdin'], undefined, input, ac.signal).then(
      () => 'unexpected-success',
      (e: Error) => e.message,
    );
    await reading;
    ac.abort(new Error('Interrupted (SIGINT)'));
    const early = await Promise.race([pending, sleep(150, 'still pending')]);
    releaseGate();
    const end = await pending;
    await sleep(0);
    assert.notEqual(early, 'still pending');
    assert.match(end, /CLI input cancelled/);
    assert.equal(cleanedUp, true);

    // Also verify a live Node Readable stream (like process.stdin without EOF) aborts immediately and detaches.
    const { PassThrough } = await import('node:stream');
    const stream = new PassThrough();
    const acStream = new AbortController();
    const streamPending = runCliSubcommand(
      ['act', '--stdin'],
      undefined,
      stream,
      acStream.signal,
    ).then(
      () => 'unexpected-success',
      (e: Error) => e.message,
    );
    await sleep(10);
    acStream.abort(new Error('Interrupted (SIGINT)'));
    const streamEarly = await Promise.race([streamPending, sleep(150, 'still pending')]);
    assert.notEqual(streamEarly, 'still pending');
    assert.match(streamEarly, /CLI input cancelled/);
    assert.equal(stream.destroyed, false);
    stream.destroy();

    const oversized = new PassThrough();
    oversized.write(Buffer.alloc(1_048_577));
    await assert.rejects(runCliSubcommand(['act', '--stdin'], undefined, oversized), /1048576/);
    await sleep(0);
    assert.equal(oversized.destroyed, false);
    oversized.destroy();
  }

  // 4. Help enums for `--wait-for` and `--load-state` stay in lockstep with live MCP Zod inputSchemas.
  const conn = { path: server.path, token, leaseId: 'enum-audit' };
  const actSchema = (await runCliSubcommand(['describe', 'browser_act', '--json'], conn)).data as {
    inputSchema: { properties: { waitFor: { enum: string[] } } };
  };
  const waitForInHelp = formatCommandHelp('click')
    .match(/--wait-for <([^>]+)>\s*\n/)?.[1]
    ?.split('|');
  assert.deepEqual(
    waitForInHelp?.sort(),
    [...actSchema.inputSchema.properties.waitFor.enum].sort(),
  );

  const waitSchema = (await runCliSubcommand(['describe', 'browser_wait', '--json'], conn))
    .data as {
    inputSchema: {
      properties: { condition: { properties: { loadState: { enum: string[] } } } };
    };
  };
  const loadStateInHelp = formatCommandHelp('wait')
    .match(/--load-state <state>\s+([^\r\n]+)/)?.[1]
    ?.trim()
    .split('|');
  assert.deepEqual(
    loadStateInHelp?.sort(),
    [...waitSchema.inputSchema.properties.condition.properties.loadState.enum].sort(),
  );

  // 5. `snap` preserves explicit `=false` booleans to override inherited diff exclusions.
  const snapFalse = await buildCliPlan(
    ['snap', '--since', 's1', '--exclude-disabled=false', '--exclude-readonly=false'],
    '',
  );
  assert.equal(snapFalse.plan.kind, 'tool');
  assert.equal(snapFalse.plan.toolArgs.excludeDisabled, false);
  assert.equal(snapFalse.plan.toolArgs.excludeReadonly, false);

  // 6. Daemon preflight rejects invalid numeric limits (0 and >2^31-1) matching BrowserSessionManager.
  for (const [flag, val] of [
    ['--lease-idle-ms', '0'],
    ['--operation-timeout', '2147483648'],
    ['--queue-limit', '0'],
    ['--max-leases', '0'],
    ['--max-browsers', '0'],
    ['--contexts-per-browser', '0'],
  ]) {
    assert.throws(() => validateDaemonStartFlags([flag!, val!]), RangeError);
  }

  // 7. `act` inline and stdin malformed JSON never echo body text and enforce 1 MiB raw limit.
  const secretMarker = 'SENSITIVE-MARKER-NEVER-ECHO';
  await assert.rejects(
    () =>
      buildCliPlan(
        ['act', '--stdin'],
        `{"steps":[{"action":"fill","ref":"e1","text":${secretMarker}}]}`,
      ),
    (err: unknown) => {
      assert.ok(err instanceof TypeError);
      assert.doesNotMatch(err.message, new RegExp(secretMarker));
      return true;
    },
  );
  await assert.rejects(
    () => buildCliPlan(['act', ' '.repeat(1_048_576) + '{"steps":[]}'], ''),
    /1048576/,
  );

  // 8. `find` rejects `--all-frames` combined with `--frame*` before connecting, allows `--all-frames=false`,
  //    and rejects removed positional role name in favor of `--name`.
  await assert.rejects(
    () => buildCliPlan(['find', '--css', 'a', '--all-frames', '--frame-name', 'checkout'], ''),
    /Specify either --all-frames or --frame/,
  );
  const findAllFalse = await buildCliPlan(
    ['find', '--css', 'a', '--all-frames=false', '--frame-name', 'checkout'],
    '',
  );
  assert.equal(findAllFalse.plan.kind, 'tool');
  assert.equal(findAllFalse.plan.toolArgs.allFrames, false);
  assert.deepEqual(findAllFalse.plan.toolArgs.frame, { name: 'checkout' });
  await assert.rejects(
    () => buildCliPlan(['find', '--role', 'button', 'Save'], ''),
    /Positional role name was removed in v0\.5\.0.*--name <name> with --role/,
  );

  // 9. `batch` fails fast with migration error via both runCliSubcommand and main();
  //    `formatCliSummaryHelp()` dynamically includes every command in COMMAND_SPECS.
  await assert.rejects(
    () => main(['batch', '[{"action":"wait","ms":1}]']),
    /stealthcdp batch was removed in v0\.5\.0.*stealthcdp act '\{"steps":\[\{"action":"wait","ms":50\}\]\}'/,
  );
  const summary = formatCliSummaryHelp();
  for (const spec of COMMAND_SPECS) {
    assert.ok(summary.includes(spec.name), `summary help missing ${spec.name}`);
  }
});

test('CLI exits on SIGINT and oversized stdin while the producer keeps the pipe open', async () => {
  const entry = new URL('../../src/mcp/cli.ts', import.meta.url).href;
  for (const args of [
    ['act', '--stdin'],
    ['call', 'browser_tabs', '--stdin'],
    ['run', 'extract.js', '--arg-stdin'],
    ['eval', 'return arg', '--arg-stdin'],
  ]) {
    for (const interrupt of [true, false]) {
      const code = `
        import { main } from ${JSON.stringify(entry)};
        const pending = main(${JSON.stringify(args)});
        if (${interrupt}) setImmediate(() => process.emit('SIGINT'));
        await pending.catch(error => {
          console.error(error.message);
          process.exitCode = 1;
        });
      `;
      const child = childProcess.spawn(process.execPath, ['--input-type=module', '-e', code], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      const exited = once(child, 'close');
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      // Deliberately leave stdin open until after exit. A rejected main() alone is insufficient.
      const watchdog = setTimeout(() => child.kill(), 10_000);
      try {
        if (!interrupt) child.stdin.write(Buffer.alloc(1_048_577, 32));
        const [status, signal] = await exited;
        assert.equal(child.killed, false, 'CLI waited for EOF until the watchdog fired');
        assert.equal(signal, null, stderr);
        assert.equal(status, 1, stderr);
        assert.match(stderr, interrupt ? /CLI input cancelled/ : /input exceeds 1048576 bytes/);
      } finally {
        clearTimeout(watchdog);
        child.stdin.destroy();
      }
    }
  }
});

test('tool names and screenshot I/O errors cannot masquerade as cancellation', async (t) => {
  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'errors' } });
  t.after(() => server.close());
  const conn = { path: server.path, token };
  await assert.rejects(
    runCliSubcommand(['call', 'browser_cancelled'], conn),
    /does not expose "browser_cancelled"/,
  );

  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-shot-errors-'));
  t.after(() => removeTree(dir));
  t.mock.method(Client.prototype, 'callTool', async () => ({
    content: [{ type: 'image', data: PNG_RGBA_BASE64, mimeType: 'image/png' }],
  }));
  for (const lateAbort of [false, true]) {
    const target = join(dir, lateAbort ? 'image.png' : 'cancelled.png');
    const ac = new AbortController();
    const failure = new Error(`EBUSY: rename failed for ${target}`);
    const rename = t.mock.method(fsPromises, 'rename', async () => {
      if (lateAbort) ac.abort(failure);
      throw failure;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        runCliSubcommand(['shot', target], conn, '', ac.signal),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.cause, failure);
          assert.match(error.message, /failed to write local file.*EBUSY/);
          return true;
        },
      );
      assert.deepEqual(await readdir(dir), []);
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('CLI subprocess output stream contract: --help and --version write to stdout (exit 0), errors write to stderr (exit 1)', async () => {
  const cliPath = fileURLToPath(new URL('../../src/mcp/cli.ts', import.meta.url));
  const runChild = async (args: string[]) => {
    const child = childProcess.spawn(process.execPath, [cliPath, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const [status] = await once(child, 'close');
    return { status, stdout, stderr };
  };

  const globalHelp = await runChild(['--help']);
  assert.equal(globalHelp.status, 0);
  assert.match(globalHelp.stdout, /CLI thin-client subcommands/);
  assert.match(globalHelp.stdout, /STEALTHCDP_DAEMON_MODE=auto\|existing/);
  assert.equal(globalHelp.stderr, '');

  const runHelp = await runChild(['run', '--help']);
  assert.equal(runHelp.status, 0);
  assert.match(runHelp.stdout, /^stealthcdp run —/);
  assert.match(runHelp.stdout, /--arg-file/);
  assert.match(runHelp.stdout, /--arg-stdin/);
  assert.equal(runHelp.stderr, '');

  const ver = await runChild(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), PACKAGE.version);
  assert.equal(ver.stderr, '');

  const badArg = await runChild(['run', 'extract.js', '--arg', '{bad}']);
  assert.equal(badArg.status, 1);
  assert.equal(badArg.stdout, '');
  assert.match(badArg.stderr, /Invalid JSON input for stealthcdp run/);

  // Empty, malformed, or overlong script arguments with --arg-stdin exit immediately even while stdin stays open.
  for (const invalidArgv of [
    ['run', '', '--arg-stdin'],
    ['run', 'file.txt', '--arg-stdin'],
    ['run', './extract.js', '--arg-stdin'],
    ['run', `${'a'.repeat(498)}.js`, '--arg-stdin'],
    ['eval', '--script-file=', '--arg-stdin'],
    ['eval', '--script-file', 'foo.txt', '--arg-stdin'],
  ]) {
    const child = childProcess.spawn(process.execPath, [cliPath, ...invalidArgv], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const watchdog = setTimeout(() => child.kill(), 5_000);
    try {
      const [status] = await once(child, 'close');
      assert.equal(child.killed, false, `${invalidArgv.join(' ')} blocked waiting for stdin`);
      assert.equal(status, 1, stderr);
      assert.equal(stdout, '');
      assert.ok(stderr.length > 0);
    } finally {
      clearTimeout(watchdog);
      child.stdin.destroy();
    }
  }
});
