import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { buildCliPlan, runCliSubcommand } from '../../src/cli/index.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

test('CLI tab-meta and close --tag/--force enforce protection and ownership end-to-end', async (t) => {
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

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: {
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
    },
  });
  t.after(() => server.close());

  const conn = { path: server.path, token, leaseId: 'tab-meta' };

  // 1. Open two tagged tabs (one protected) and protect the pre-existing Home tab via tab-meta.
  const openA = await runCliSubcommand(
    ['open', 'https://a.example.test', '--background', '--tag', 'batch1', '--json'],
    conn,
  );
  assert.equal(openA.exitCode, 0, openA.stderr);
  const tabA = (JSON.parse(openA.stdout) as { tabId: string }).tabId;

  const openB = await runCliSubcommand(
    ['open', 'https://b.example.test', '--background', '--tag', 'batch1', '--protected', '--json'],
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
    ['tab-meta', homeTab.tabId, '--tag', 'home', '--protected', '--json'],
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

  // 2. close --tag batch1 closes unprotected tabA, skips protected tabB, and leaves home untouched.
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
});

test('Audit regressions: exact/owned close --tag, concurrent retag guard, timeout uncertainty, and tag trimming', async (t) => {
  // Static tag normalization & control-char rejection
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

  // Hook for concurrent TOCTOU test: pauses first close_tab until second client retags r2.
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

  // 1. close --tag uses exact match and skips external (owned:false) tabs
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
  assert.ok(extOther && extExact);
  await runCliSubcommand(['tab-meta', extOther.tabId, '--tag', 'other-batch1', '--json'], conn);
  await runCliSubcommand(['tab-meta', extExact.tabId, '--tag', 'batch1', '--json'], conn);

  const p101Res = await runCliSubcommand(['close', '--tag', 'batch1', '--json'], conn);
  assert.equal(p101Res.exitCode, 0, p101Res.stderr);
  const p101 = JSON.parse(p101Res.stdout) as {
    matched: number;
    closed: string[];
    skippedUnowned: Array<{ tabId: string }>;
    failed: unknown[];
  };
  assert.equal(p101.matched, 2);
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

  // 2. Concurrent retag while close --tag is mid-flight skips the retagged tab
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
  assert.deepEqual(raceSummary.failed, []);

  // 3. close --tag preserves retryable:false, uncertain:true, and hint on close timeout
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
