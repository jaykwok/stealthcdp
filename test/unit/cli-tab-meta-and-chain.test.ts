import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { buildCliPlan, runCliSubcommand } from '../../src/cli/index.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { MAX_TIMEOUT, removeTree } from '../../src/utils.ts';
import { layoutMetrics, makeAxButton, makeLayoutSnapshot } from '../fixtures/mcp-scripted.ts';

test('chain validates the per-step default before connecting', async () => {
  const steps = [{ tool: 'browser_tabs' }];
  const payload = (stepTimeout: unknown) => JSON.stringify({ steps, stepTimeout });
  await assert.rejects(
    buildCliPlan(['chain', payload(5000), '--timeout', '5000'], ''),
    /Conflict.*--timeout.*stepTimeout/,
  );
  for (const value of [0, -1, 1.5, MAX_TIMEOUT + 1]) {
    await assert.rejects(
      buildCliPlan(['chain', JSON.stringify(steps), '--timeout', String(value)], ''),
      /--timeout/,
    );
    await assert.rejects(buildCliPlan(['chain', payload(value)], ''), /stepTimeout/);
  }
  for (const value of [null, '5000', true]) {
    await assert.rejects(buildCliPlan(['chain', payload(value)], ''), /stepTimeout/);
  }
});

test('chain discovers timeout support once and the CLI allows time for each tool reply', async (t) => {
  const conn = {
    path:
      process.platform === 'win32'
        ? '\\\\.\\pipe\\stealthcdp-unused'
        : '/tmp/stealthcdp-unused.sock',
    token: randomBytes(24).toString('hex'),
  };
  const { signal } = new AbortController();
  t.mock.method(Client.prototype, 'connect', async () => {});
  t.mock.method(Client.prototype, 'close', async () => {});
  const list = t.mock.method(Client.prototype, 'listTools', async () => ({
    tools: [
      { name: 'browser_tabs', inputSchema: { type: 'object', properties: {} } },
      {
        name: 'custom',
        inputSchema: { type: 'object', properties: { timeout: { type: 'integer' } } },
      },
    ],
  }));
  const call = t.mock.method(Client.prototype, 'callTool', async () => ({ content: [] }));
  const steps = [
    { tool: 'browser_tabs' },
    { tool: 'custom', args: { key: 'value' } },
    { tool: 'custom', args: { timeout: 5000 } },
    { tool: 'custom', args: { timeout: 120000 } },
  ];
  const result = await runCliSubcommand(
    ['chain', '--stdin'],
    conn,
    JSON.stringify({ steps, stepTimeout: 60000 }),
    signal,
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(list.mock.calls[0]!.arguments[1]?.signal, signal);
  assert.deepEqual(
    call.mock.calls.map(({ arguments: [params] }) => params),
    [
      { name: 'browser_tabs', arguments: {} },
      { name: 'custom', arguments: { key: 'value', timeout: 60000 } },
      { name: 'custom', arguments: { timeout: 5000 } },
      { name: 'custom', arguments: { timeout: 120000 } },
    ],
  );
  assert.deepEqual(
    call.mock.calls.map(({ arguments: [, opts] }) => opts?.timeout),
    [undefined, 75000, 60000, 135000],
  );
  assert.ok(call.mock.calls.every(({ arguments: [, opts] }) => opts?.signal === signal));

  await runCliSubcommand(['chain', JSON.stringify(steps.slice(0, 2))], conn);
  assert.deepEqual(call.mock.calls.at(-1)!.arguments[0]?.arguments, { key: 'value' });
  await runCliSubcommand(['chain', JSON.stringify(steps.slice(2)), '--timeout', '60000'], conn);
  await runCliSubcommand(['call', 'custom', JSON.stringify({ timeout: MAX_TIMEOUT })], conn);
  assert.equal(call.mock.calls.at(-1)!.arguments[1]?.timeout, MAX_TIMEOUT);
  assert.equal(list.mock.callCount(), 1);
});

test('U-4 & U-2: CLI tab-meta, close --tag/--force, and single-connection chain (including dialog-interrupted stop) work end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-e2e-'));
  t.after(() => removeTree(dir));
  const scriptDir = join(dir, 'scripts');
  await mkdir(scriptDir);
  await writeFile(join(scriptDir, 'echo.js'), 'return { echoed: arg };', 'utf8');

  const chrome = await ScriptedChrome.start({
    pages: [{ url: 'https://home.example.test', title: 'Home' }],
  });
  t.after(() => chrome.close().catch(() => {}));
  chrome.handle('Page.navigate', (params, command) =>
    chrome.commitNavigation(
      command.sessionId!,
      String((params as { url?: string } | undefined)?.url ?? ''),
    ),
  );
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 9 }));
  chrome.handle('Runtime.releaseObject', () => undefined);
  chrome.handle('Runtime.releaseObjectGroup', () => undefined);

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: {
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
      scriptDir,
      extensions: ['run_script', 'evaluate'],
    },
  });
  t.after(() => server.close());

  const conn = { path: server.path, token, leaseId: 'v070' };

  // 1. Open two tagged tabs (one protected) and protect the pre-existing Home tab via tab-meta.
  const openA = await runCliSubcommand(
    ['open', 'https://a.example.test', '--background', '--tag', 'batch1', '--json'],
    conn,
  );
  assert.equal(openA.exitCode, 0, openA.stderr);
  const tabA = (JSON.parse(openA.stdout) as { tabId: string }).tabId;

  const openB = await runCliSubcommand(
    ['open', 'https://b.example.test', '--background', '--tag', 'batch1', '--protect', '--json'],
    conn,
  );
  assert.equal(openB.exitCode, 0, openB.stderr);
  const tabB = (JSON.parse(openB.stdout) as { tabId: string }).tabId;

  const listed = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    sessionId: string;
    tabs: Array<{ tabId: string; url: string; owned: boolean; protected: boolean; tag?: string }>;
  };
  assert.ok(listed.sessionId);
  const homeTab = listed.tabs.find((x) => x.url.includes('home.example.test'))!;
  assert.ok(homeTab);
  assert.equal(homeTab.owned, false);

  const metaRes = await runCliSubcommand(
    ['tab-meta', homeTab.tabId, '--tag', 'home', '--protect', '--json'],
    conn,
  );
  assert.equal(metaRes.exitCode, 0, metaRes.stderr);
  const metaData = JSON.parse(metaRes.stdout) as {
    tag: string;
    protected: boolean;
    owned: boolean;
  };
  assert.equal(metaData.tag, 'home');
  assert.equal(metaData.protected, true);
  assert.equal(metaData.owned, false);

  // 2. close --tag batch1 closes unprotected tabA, skips protected tabB, and leaves home untouched!
  const closeBatch = await runCliSubcommand(['close', '--tag', 'batch1', '--json'], conn);
  assert.equal(closeBatch.exitCode, 0, closeBatch.stderr);
  const closeSummary = JSON.parse(closeBatch.stdout) as {
    closed: string[];
    skippedProtected: Array<{ tabId: string }>;
    failed: unknown[];
  };
  assert.deepEqual(closeSummary.closed, [tabA]);
  assert.deepEqual(
    closeSummary.skippedProtected.map((x) => x.tabId),
    [tabB],
  );
  assert.deepEqual(closeSummary.failed, []);

  // Direct close on protected tabB refuses without --force.
  const refused = await runCliSubcommand(['close', tabB, '--json'], conn);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr ?? '', /tab-protected/);

  // close --tag batch1 --force closes protected tabB while keeping home intact.
  const forceBatch = await runCliSubcommand(
    ['close', '--tag', 'batch1', '--force', '--json'],
    conn,
  );
  assert.equal(forceBatch.exitCode, 0, forceBatch.stderr);
  assert.deepEqual((JSON.parse(forceBatch.stdout) as { closed: string[] }).closed, [tabB]);

  const remaining = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    tabs: Array<{ tabId: string }>;
  };
  assert.deepEqual(
    remaining.tabs.map((x) => x.tabId),
    [homeTab.tabId],
  );

  // 3. stealthcdp chain executes multiple tools over a single connection.
  let homeSessionId: string | undefined;
  chrome.handle('Runtime.evaluate', (_params, cmd) => {
    homeSessionId = cmd.sessionId;
    return {
      result: {
        type: 'object',
        value: { type: 'json', json: JSON.stringify({ echoed: { k: 'v' } }) },
      },
    };
  });
  chrome.handle('Page.getLayoutMetrics', (_params, cmd) => {
    homeSessionId ??= cmd.sessionId;
    return layoutMetrics(1280, 720, 800);
  });
  chrome.handle('DOMSnapshot.captureSnapshot', () => makeLayoutSnapshot(['page-1'], [[10]]));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'r',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['b'],
      },
      { ...makeAxButton('b', 10, 'Go'), parentId: 'r' },
    ],
  }));

  const chainOk = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        { tool: 'browser_tabs', args: { tag: 'home' } },
        {
          tool: 'browser_run_script',
          args: { tabId: homeTab.tabId, scriptFile: 'echo.js', arg: { k: 'v' } },
        },
        { tool: 'browser_snapshot', args: { tabId: homeTab.tabId, roles: ['button'] } },
      ]),
      '--timeout',
      '15000',
      '--json',
    ],
    conn,
  );
  assert.equal(chainOk.exitCode, 0, chainOk.stderr);
  const chainOkData = JSON.parse(chainOk.stdout) as {
    ok: boolean;
    completedSteps: number;
    totalSteps: number;
    stepResults: Array<{
      index: number;
      tool: string;
      ok: boolean;
      result?: Record<string, unknown>;
    }>;
  };
  assert.equal(chainOkData.ok, true);
  assert.equal(chainOkData.completedSteps, 3);
  assert.equal(chainOkData.stepResults[1]!.result?.type, 'json');
  assert.equal(
    ((chainOkData.stepResults[2]!.result?.nodes as Array<{ name: string }>) ?? [])[0]?.name,
    'Go',
  );

  // 4. chain fails fast on error and never executes subsequent steps.
  const chainFail = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        { tool: 'browser_close_tab', args: { tabId: homeTab.tabId } }, // protected -> isError
        { tool: 'browser_tabs', args: {} },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(chainFail.exitCode, 1);
  const failData = JSON.parse(chainFail.stderr ?? '{}') as {
    ok: boolean;
    failedStepIndex: number;
    stopReason: string;
    completedSteps: number;
    stepResults: unknown[];
  };
  assert.equal(failData.ok, false);
  assert.equal(failData.failedStepIndex, 0);
  assert.equal(failData.stopReason, 'error');
  assert.equal(failData.completedSteps, 0);
  assert.equal(failData.stepResults.length, 1);

  // 5. chain stops fail-fast when a step returns expectation:"interrupted" (native dialog),
  //    and --continue-on-interrupted lets subsequent steps run!
  assert.ok(homeSessionId);
  chrome.emit(
    'Page.javascriptDialogOpening',
    {
      url: 'https://home.example.test',
      frameId: 'page-1',
      message: 'Confirm?',
      type: 'confirm',
      hasBrowserHandler: true,
    },
    homeSessionId,
  );
  const chainInterrupted = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_navigate',
          args: {
            action: 'goto',
            tabId: homeTab.tabId,
            url: 'https://home.example.test/#2',
            expect: { target: { text: 'Never' } },
          },
        },
        { tool: 'browser_tabs', args: {} },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(chainInterrupted.exitCode, 1);
  const intData = JSON.parse(chainInterrupted.stderr ?? '{}') as {
    stopReason: string;
    failedStepIndex: number;
    stepResults: unknown[];
  };
  assert.equal(intData.stopReason, 'interrupted');
  assert.equal(intData.failedStepIndex, 0);
  assert.equal(intData.stepResults.length, 1);

  const chainContinue = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_navigate',
          args: {
            action: 'goto',
            tabId: homeTab.tabId,
            url: 'https://home.example.test/#3',
            expect: { target: { text: 'Never' } },
          },
        },
        { tool: 'browser_tabs', args: {} },
      ]),
      '--continue-on-interrupted',
      '--json',
    ],
    conn,
  );
  assert.equal(chainContinue.exitCode, 0);
  const contData = JSON.parse(chainContinue.stdout) as {
    completedSteps: number;
    executedSteps: number;
    interruptedSteps?: number;
    stepResults: Array<{ ok: boolean; interrupted?: boolean; interruptReason?: string }>;
  };
  assert.equal(contData.completedSteps, 1);
  assert.equal(contData.executedSteps, 2);
  assert.equal(contData.interruptedSteps, 1);
  assert.equal(contData.stepResults[0]!.ok, false);
  assert.equal(contData.stepResults[0]!.interrupted, true);
  assert.equal(contData.stepResults[1]!.ok, true);

  // 6. chain static validation before connecting.
  await assert.rejects(() => buildCliPlan(['chain', '[]'], ''), /non-empty array/);
  await assert.rejects(
    () => buildCliPlan(['chain', JSON.stringify([{ tool: 'browser_handoff', args: {} }])], ''),
    /elicitation/,
  );
  await assert.rejects(
    () =>
      buildCliPlan(
        [
          'chain',
          JSON.stringify({ steps: [{ tool: 'browser_tabs' }], stopOnInterrupted: true }),
          '--continue-on-interrupted',
        ],
        '',
      ),
    /Conflict in stealthcdp chain/,
  );
});

test('Audit regressions (P1-01, P1-02, P1-03, P2-01): exact/owned close --tag, concurrent retag guard, wait-dialog chain stop, and exception step preservation', async (t) => {
  const chrome = await ScriptedChrome.start({
    pages: [
      { url: 'https://ext-other.example.test', title: 'Ext Other' },
      { url: 'https://ext-exact.example.test', title: 'Ext Exact' },
    ],
  });
  t.after(() => chrome.close().catch(() => {}));
  chrome.handle('Page.navigate', (params, command) =>
    chrome.commitNavigation(
      command.sessionId!,
      String((params as { url?: string } | undefined)?.url ?? ''),
    ),
  );
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  let waitTabSessionId: string | undefined;
  chrome.handle('Page.getLayoutMetrics', (_params, cmd) => {
    waitTabSessionId ??= cmd.sessionId;
    return layoutMetrics(1280, 720, 800);
  });
  chrome.handle('DOMSnapshot.captureSnapshot', () => makeLayoutSnapshot(['page-1'], [[10]]));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'r',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['b'],
      },
      { ...makeAxButton('b', 10, 'Ready'), parentId: 'r' },
    ],
  }));

  // Hook for P1-02 concurrent TOCTOU test: pauses the first close_tab of raceFirstTab until
  // a second client retags raceSecondTab from "race-batch" -> "batch2".
  let raceFirstTabId: string | undefined;
  let onFirstCloseEntered: (() => void) | undefined;
  let releaseFirstClose: (() => void) | undefined;
  const firstCloseEntered = new Promise<void>((resolve) => {
    onFirstCloseEntered = resolve;
  });
  const allowFirstClose = new Promise<void>((resolve) => {
    releaseFirstClose = resolve;
  });

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'audit-user' },
    browser: {
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
      beforeAction: async (ctx) => {
        if (ctx.action === 'close_tab' && raceFirstTabId && ctx.tabId === raceFirstTabId) {
          onFirstCloseEntered?.();
          await allowFirstClose;
        }
      },
    },
  });
  t.after(() => server.close());
  const conn = { path: server.path, token, leaseId: 'audit' };

  // --- P1-01: close --tag uses exact match and skips external (owned:false) tabs ---
  const ownedBatch1 = (
    JSON.parse(
      (
        await runCliSubcommand(
          ['open', 'https://owned-b1.example.test', '--background', '--tag', 'batch1', '--json'],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  const ownedBatch10 = (
    JSON.parse(
      (
        await runCliSubcommand(
          ['open', 'https://owned-b10.example.test', '--background', '--tag', 'batch10', '--json'],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;

  const initTabs = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    tabs: Array<{ tabId: string; url: string; owned: boolean }>;
  };
  const extOther = initTabs.tabs.find((x) => x.url.includes('ext-other'))!;
  const extExact = initTabs.tabs.find((x) => x.url.includes('ext-exact'))!;
  assert.ok(extOther);
  assert.ok(extExact);
  assert.equal(extOther.owned, false);
  assert.equal(extExact.owned, false);
  await runCliSubcommand(['tab-meta', extOther.tabId, '--tag', 'other-batch1', '--json'], conn);
  await runCliSubcommand(['tab-meta', extExact.tabId, '--tag', 'batch1', '--json'], conn);

  const p101Res = await runCliSubcommand(['close', '--tag', 'batch1', '--json'], conn);
  assert.equal(p101Res.exitCode, 0, p101Res.stderr);
  const p101 = JSON.parse(p101Res.stdout) as {
    matched: number;
    closed: string[];
    skippedUnowned: Array<{ tabId: string }>;
    skippedProtected: unknown[];
    skippedChanged: unknown[];
    failed: unknown[];
  };
  assert.equal(p101.matched, 2, 'only exact tag="batch1" tabs should match');
  assert.deepEqual(p101.closed, [ownedBatch1]);
  assert.deepEqual(
    p101.skippedUnowned.map((x) => x.tabId),
    [extExact.tabId],
  );
  assert.deepEqual(p101.failed, []);

  // Even with --force, close --tag must NOT close unowned external tabs or widen to batch10/other-batch1.
  const p101Force = JSON.parse(
    (await runCliSubcommand(['close', '--tag', 'batch1', '--force', '--json'], conn)).stdout,
  ) as { closed: string[]; skippedUnowned: Array<{ tabId: string }> };
  assert.deepEqual(p101Force.closed, []);
  assert.deepEqual(
    p101Force.skippedUnowned.map((x) => x.tabId),
    [extExact.tabId],
  );
  const afterP101 = (
    JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
      tabs: Array<{ tabId: string }>;
    }
  ).tabs.map((x) => x.tabId);
  assert.ok(afterP101.includes(extOther.tabId));
  assert.ok(afterP101.includes(extExact.tabId));
  assert.ok(afterP101.includes(ownedBatch10));

  // --- P1-02: concurrent retag while close --tag is mid-flight skips the retagged tab ---
  const r1 = (
    JSON.parse(
      (
        await runCliSubcommand(
          ['open', 'https://r1.example.test', '--background', '--tag', 'race-batch', '--json'],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  const r2 = (
    JSON.parse(
      (
        await runCliSubcommand(
          ['open', 'https://r2.example.test', '--background', '--tag', 'race-batch', '--json'],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  raceFirstTabId = r1;

  const raceClosePromise = runCliSubcommand(['close', '--tag', 'race-batch', '--json'], conn);
  await firstCloseEntered;
  // Client B concurrently transfers r2 to batch2 before Client A reaches r2!
  const retagRes = await runCliSubcommand(['tab-meta', r2, '--tag', 'batch2', '--json'], conn);
  assert.equal(retagRes.exitCode, 0, retagRes.stderr);
  releaseFirstClose!();

  const raceClose = await raceClosePromise;
  assert.equal(raceClose.exitCode, 0, raceClose.stderr);
  const raceSummary = JSON.parse(raceClose.stdout) as {
    closed: string[];
    skippedChanged: Array<{ tabId: string; reason: string; error?: string }>;
    failed: unknown[];
  };
  assert.deepEqual(raceSummary.closed, [r1]);
  assert.equal(raceSummary.skippedChanged.length, 1);
  assert.equal(raceSummary.skippedChanged[0]!.tabId, r2);
  assert.equal(raceSummary.skippedChanged[0]!.reason, 'tab-tag-mismatch');
  assert.match(raceSummary.skippedChanged[0]!.error ?? '', /tag changed/);
  assert.deepEqual(raceSummary.failed, []);
  const afterRace = (
    JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
      tabs: Array<{ tabId: string; tag?: string }>;
    }
  ).tabs;
  assert.equal(afterRace.find((x) => x.tabId === r2)?.tag, 'batch2');

  // --- P1-03: chain stops when browser_wait returns { matched: false, interruptedByDialog: true } ---
  // Prime sessionId for extOther via snapshot.
  await runCliSubcommand(['snap', '--tab', extOther.tabId, '--json'], conn);
  assert.ok(waitTabSessionId);
  chrome.emit(
    'Page.javascriptDialogOpening',
    {
      url: 'https://ext-other.example.test',
      frameId: 'page-1',
      message: 'Approval warning',
      type: 'alert',
      hasBrowserHandler: true,
    },
    waitTabSessionId,
  );
  const p103Stop = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_wait',
          args: { tabId: extOther.tabId, condition: { target: { text: 'Never' } }, timeout: 5000 },
        },
        {
          tool: 'browser_navigate',
          args: { action: 'tab_meta', tabId: extOther.tabId, tag: 'must-not-run' },
        },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(p103Stop.exitCode, 1);
  const p103Data = JSON.parse(p103Stop.stderr ?? '{}') as {
    ok: boolean;
    stopReason: string;
    failedStepIndex: number;
    completedSteps: number;
    stepResults: Array<{ tool: string; ok: boolean; interrupted?: boolean }>;
  };
  assert.equal(p103Data.ok, false);
  assert.equal(p103Data.stopReason, 'dialog');
  assert.equal(p103Data.failedStepIndex, 0);
  assert.equal(p103Data.completedSteps, 0);
  assert.equal(p103Data.stepResults.length, 1);
  assert.equal(p103Data.stepResults[0]!.ok, false);
  assert.equal(p103Data.stepResults[0]!.interrupted, true);
  // Confirm second write step NEVER ran!
  const tabsAfterP103 = (
    JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
      tabs: Array<{ tabId: string; tag?: string }>;
    }
  ).tabs;
  assert.equal(tabsAfterP103.find((x) => x.tabId === extOther.tabId)?.tag, 'other-batch1');

  // With --continue-on-interrupted, step 1 runs, while step 0 stays marked ok:false / interrupted:true.
  const p103Cont = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_wait',
          args: { tabId: extOther.tabId, condition: { target: { text: 'Never' } }, timeout: 5000 },
        },
        {
          tool: 'browser_navigate',
          args: { action: 'tab_meta', tabId: extOther.tabId, tag: 'ran-after-continue' },
        },
      ]),
      '--continue-on-interrupted',
      '--json',
    ],
    conn,
  );
  assert.equal(p103Cont.exitCode, 0, p103Cont.stderr);
  const p103ContData = JSON.parse(p103Cont.stdout) as {
    completedSteps: number;
    executedSteps: number;
    interruptedSteps?: number;
    stepResults: Array<{ ok: boolean; interrupted?: boolean; interruptReason?: string }>;
  };
  assert.equal(p103ContData.completedSteps, 1);
  assert.equal(p103ContData.executedSteps, 2);
  assert.equal(p103ContData.interruptedSteps, 1);
  assert.equal(p103ContData.stepResults[0]!.ok, false);
  assert.equal(p103ContData.stepResults[0]!.interruptReason, 'dialog');
  assert.equal(p103ContData.stepResults[1]!.ok, true);

  // --- P2-01: mid-chain protocol/missing-tool exception preserves prior completed steps ---
  const p201 = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        { tool: 'browser_tabs', args: {} },
        { tool: 'unregistered_tool', args: {} },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(p201.exitCode, 1);
  const p201Data = JSON.parse(p201.stderr ?? '{}') as {
    ok: boolean;
    completedSteps: number;
    executedSteps: number;
    failedStepIndex: number;
    stopReason: string;
    stepResults: Array<{
      index: number;
      tool: string;
      ok: boolean;
      isError?: boolean;
      uncertain?: boolean;
      error?: string;
    }>;
  };
  assert.equal(p201Data.ok, false);
  assert.equal(p201Data.completedSteps, 1);
  assert.equal(p201Data.executedSteps, 2);
  assert.equal(p201Data.failedStepIndex, 1);
  assert.equal(p201Data.stopReason, 'call_error');
  assert.equal(p201Data.stepResults[0]!.ok, true);
  assert.equal(p201Data.stepResults[1]!.ok, false);
  assert.equal(p201Data.stepResults[1]!.isError, true);
  assert.equal(p201Data.stepResults[1]!.uncertain, false);
  assert.match(p201Data.stepResults[1]!.error ?? '', /unregistered_tool/);
});

test('Round-2 audit regressions (P1-04, P2-04, P3-01): act pending stops chain, close --tag preserves timeout uncertainty, and tag trimming matches', async (t) => {
  // --- P3-01 static normalization ---
  const trimmedPlan = await buildCliPlan(['close', '--tag', '  batch1  '], '');
  assert.equal(trimmedPlan.plan.kind, 'close_by_tag');
  if (trimmedPlan.plan.kind === 'close_by_tag') {
    assert.equal(trimmedPlan.plan.tag, 'batch1');
  }
  await assert.rejects(
    () => buildCliPlan(['close', '--tag', 'bad\u0007tag'], ''),
    /control characters/,
  );

  const chrome = await ScriptedChrome.start({
    pages: [{ url: 'https://base.example.test', title: 'Base' }],
  });
  t.after(() => chrome.close().catch(() => {}));
  chrome.handle('Page.navigate', (params, command) =>
    chrome.commitNavigation(
      command.sessionId!,
      String((params as { url?: string } | undefined)?.url ?? ''),
    ),
  );
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);

  let slowBatchCloseIndex = 0;
  let delaySecondClose = false;
  let releaseSlowClose: (() => void) | undefined;
  chrome.handle('Target.closeTarget', async (params) => {
    const tid = (params as { targetId?: string } | undefined)?.targetId;
    if (delaySecondClose && ++slowBatchCloseIndex === 2) {
      await new Promise<void>((resolve) => {
        releaseSlowClose = resolve;
        setTimeout(resolve, 350);
      });
    }
    if (tid) chrome.destroyTarget(tid);
    return { success: true };
  });

  let activeSessionId: string | undefined;
  chrome.handle('Page.getLayoutMetrics', (_params, cmd) => {
    activeSessionId = cmd.sessionId;
    return layoutMetrics(1280, 720, 800);
  });
  chrome.handle('DOMSnapshot.captureSnapshot', () => makeLayoutSnapshot(['page-1'], [[10]]));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'r',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['b'],
      },
      { ...makeAxButton('b', 10, 'OK'), parentId: 'r' },
    ],
  }));
  chrome.handle('Page.handleJavaScriptDialog', (_params, cmd) => {
    chrome.emit(
      'Page.javascriptDialogClosed',
      { frameId: 'page-1', result: true, userInput: '' },
      cmd.sessionId,
    );
    return undefined;
  });

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'round2-user' },
    browser: {
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
    },
  });
  t.after(() => {
    releaseSlowClose?.();
    return server.close();
  });
  const conn = { path: server.path, token, leaseId: 'r2' };

  // --- P3-01 end-to-end: open --tag "  trim-me  " and close --tag "  trim-me  " match cleanly ---
  const trimOpen = JSON.parse(
    (
      await runCliSubcommand(
        ['open', 'https://trim.example.test', '--background', '--tag', '  trim-me  ', '--json'],
        conn,
      )
    ).stdout,
  ) as { tabId: string };
  const trimClose = await runCliSubcommand(['close', '--tag', '  trim-me  ', '--json'], conn);
  assert.equal(trimClose.exitCode, 0, trimClose.stderr);
  const trimSummary = JSON.parse(trimClose.stdout) as {
    tag: string;
    matched: number;
    closed: string[];
  };
  assert.equal(trimSummary.tag, 'trim-me');
  assert.equal(trimSummary.matched, 1);
  assert.deepEqual(trimSummary.closed, [trimOpen.tabId]);

  // --- P1-04: browser_act suspended on its final step by native dialog (pending:true / pendingSteps:1)
  //     must stop chain fail-fast (single-step + expect, multi-step last-step, and --continue-on-interrupted) ---
  const actTab = (
    JSON.parse(
      (
        await runCliSubcommand(
          ['open', 'https://act.example.test', '--tag', 'act-orig', '--json'],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  await runCliSubcommand(['snap', '--tab', actTab, '--json'], conn);
  assert.ok(activeSessionId);

  const emitDialogSoon = (delayMs: number) =>
    setTimeout(() => {
      chrome.emit(
        'Page.javascriptDialogOpening',
        {
          url: 'https://act.example.test',
          frameId: 'page-1',
          message: 'Confirm action?',
          type: 'confirm',
          hasBrowserHandler: true,
        },
        activeSessionId!,
      );
    }, delayMs);

  // 1) Single-step browser_act with expect suspended by dialog -> chain stops with stopReason:"pending".
  emitDialogSoon(60);
  const singlePending = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_act',
          args: {
            tabId: actTab,
            steps: [{ action: 'wait', ms: 600 }],
            expect: { target: { text: 'Never' } },
          },
        },
        {
          tool: 'browser_navigate',
          args: { action: 'tab_meta', tabId: actTab, tag: 'must-not-run' },
        },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(singlePending.exitCode, 1);
  const singlePendingData = JSON.parse(singlePending.stderr ?? '{}') as {
    ok: boolean;
    stopReason: string;
    failedStepIndex: number;
    completedSteps: number;
    stepResults: Array<{
      ok: boolean;
      interrupted?: boolean;
      interruptReason?: string;
      result?: { pending?: boolean; pendingSteps?: number };
    }>;
  };
  assert.equal(singlePendingData.ok, false);
  assert.equal(singlePendingData.stopReason, 'pending');
  assert.equal(singlePendingData.failedStepIndex, 0);
  assert.equal(singlePendingData.completedSteps, 0);
  assert.equal(singlePendingData.stepResults.length, 1);
  assert.equal(singlePendingData.stepResults[0]!.ok, false);
  assert.equal(singlePendingData.stepResults[0]!.interrupted, true);
  assert.equal(singlePendingData.stepResults[0]!.interruptReason, 'pending');
  assert.equal(singlePendingData.stepResults[0]!.result?.pending, true);
  assert.equal(singlePendingData.stepResults[0]!.result?.pendingSteps, 1);
  const tagAfterSingle = (
    JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
      tabs: Array<{ tabId: string; tag?: string }>;
    }
  ).tabs.find((x) => x.tabId === actTab)?.tag;
  assert.equal(tagAfterSingle, 'act-orig', 'second write step must not have executed');

  // Dismiss dialog before next scenario.
  await runCliSubcommand(['dialog', 'accept', '--tab', actTab, '--json'], conn);

  // 2) Multi-step browser_act whose final step is suspended -> chain stops with stopReason:"pending".
  emitDialogSoon(80);
  const multiPending = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_act',
          args: {
            tabId: actTab,
            steps: [
              { action: 'wait', ms: 10 },
              { action: 'wait', ms: 600 },
            ],
          },
        },
        {
          tool: 'browser_navigate',
          args: { action: 'tab_meta', tabId: actTab, tag: 'must-not-run-2' },
        },
      ]),
      '--json',
    ],
    conn,
  );
  assert.equal(multiPending.exitCode, 1);
  const multiPendingData = JSON.parse(multiPending.stderr ?? '{}') as {
    stopReason: string;
    stepResults: Array<{
      ok: boolean;
      result?: { completedSteps?: number; pendingSteps?: number };
    }>;
  };
  assert.equal(multiPendingData.stopReason, 'pending');
  assert.equal(multiPendingData.stepResults.length, 1);
  assert.equal(multiPendingData.stepResults[0]!.ok, false);
  assert.equal(multiPendingData.stepResults[0]!.result?.completedSteps, 1);
  assert.equal(multiPendingData.stepResults[0]!.result?.pendingSteps, 1);

  await runCliSubcommand(['dialog', 'accept', '--tab', actTab, '--json'], conn);

  // 3) --continue-on-interrupted proceeds past pending step while keeping it ok:false / interrupted:true.
  emitDialogSoon(60);
  const contPending = await runCliSubcommand(
    [
      'chain',
      JSON.stringify([
        {
          tool: 'browser_act',
          args: { tabId: actTab, steps: [{ action: 'wait', ms: 600 }] },
        },
        {
          tool: 'browser_navigate',
          args: { action: 'tab_meta', tabId: actTab, tag: 'ran-after-pending' },
        },
      ]),
      '--continue-on-interrupted',
      '--json',
    ],
    conn,
  );
  assert.equal(contPending.exitCode, 0, contPending.stderr);
  const contPendingData = JSON.parse(contPending.stdout) as {
    completedSteps: number;
    executedSteps: number;
    interruptedSteps?: number;
    stepResults: Array<{ ok: boolean; interrupted?: boolean; interruptReason?: string }>;
  };
  assert.equal(contPendingData.completedSteps, 1);
  assert.equal(contPendingData.executedSteps, 2);
  assert.equal(contPendingData.interruptedSteps, 1);
  assert.equal(contPendingData.stepResults[0]!.ok, false);
  assert.equal(contPendingData.stepResults[0]!.interrupted, true);
  assert.equal(contPendingData.stepResults[0]!.interruptReason, 'pending');
  assert.equal(contPendingData.stepResults[1]!.ok, true);

  await runCliSubcommand(['dialog', 'accept', '--tab', actTab, '--json'], conn);

  // --- P2-04: close --tag preserves retryable:false, uncertain:true, and hint on close timeout ---
  const fastTab = (
    JSON.parse(
      (
        await runCliSubcommand(
          [
            'open',
            'https://fast-close.example.test',
            '--background',
            '--tag',
            'slow-batch',
            '--json',
          ],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  const slowTab = (
    JSON.parse(
      (
        await runCliSubcommand(
          [
            'open',
            'https://slow-close.example.test',
            '--background',
            '--tag',
            'slow-batch',
            '--json',
          ],
          conn,
        )
      ).stdout,
    ) as { tabId: string }
  ).tabId;
  // Delay the 2nd Target.closeTarget call (slowTab) past the 120ms close timeout.
  delaySecondClose = true;
  slowBatchCloseIndex = 0;

  const timeoutBatch = await runCliSubcommand(
    ['close', '--tag', 'slow-batch', '--timeout', '120', '--json'],
    conn,
  );
  assert.equal(timeoutBatch.exitCode, 1);
  const timeoutSummary = JSON.parse(timeoutBatch.stderr ?? '{}') as {
    closed: string[];
    failed: Array<{
      tabId: string;
      error: string;
      retryable?: boolean;
      uncertain?: boolean;
      hint?: string;
    }>;
  };
  assert.deepEqual(timeoutSummary.closed, [fastTab]);
  assert.equal(timeoutSummary.failed.length, 1);
  assert.equal(timeoutSummary.failed[0]!.tabId, slowTab);
  assert.equal(timeoutSummary.failed[0]!.retryable, false);
  assert.equal(timeoutSummary.failed[0]!.uncertain, true);
  assert.match(timeoutSummary.failed[0]!.hint ?? '', /already dispatched/);
  releaseSlowClose?.();
});
