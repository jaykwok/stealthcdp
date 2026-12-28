import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { buildCliPlan } from '../../src/cli/index.ts';
import { McpRegistry } from '../../src/runtime/registry.ts';
import type { Snapshot } from '../../src/runtime/snapshot/index.ts';
import { removeTree } from '../../src/utils.ts';
import {
  createAgentFixture,
  layoutMetrics,
  makeAxButton,
  makeLayoutSnapshot,
  reported,
  textOf,
} from '../fixtures/mcp-scripted.ts';

test('U-4: sessionId, owned, tag, protected, tab_meta, tabs(tag), and close_tab(force) enforce protection cleanly', async (t) => {
  const f = await createAgentFixture(t, { exposeExistingTabs: true });
  f.chrome.handle('Page.navigate', (params, command) =>
    f.chrome.commitNavigation(
      command.sessionId!,
      String((params as { url?: string } | undefined)?.url ?? ''),
    ),
  );
  const beforeActionLog: string[] = [];
  const origSession = f.session;

  // Verify registry regenerates sessionId on clear().
  const reg = new McpRegistry();
  const s1 = reg.sessionId;
  reg.clear();
  assert.notEqual(reg.sessionId, s1);

  const open1Res = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://a.example.test',
    tag: 'batch-1',
    protected: true,
  });
  assert.notEqual(open1Res.isError, true, `open1 failed: ${JSON.stringify(reported(open1Res))}`);
  const open1 = reported(open1Res);
  assert.equal(open1.tag, 'batch-1');
  assert.equal(open1.protected, true);
  assert.equal(open1.owned, true);
  assert.equal(open1.sessionId, origSession.sessionId);
  const t1 = String(open1.tabId);

  // Open a second tab without protection.
  const open2 = reported(
    await f.tool('browser_navigate', {
      action: 'open',
      url: 'https://b.example.test',
      tag: 'batch-2',
    }),
  );
  assert.equal(open2.tag, 'batch-2');
  assert.equal(open2.protected, false);
  assert.equal(open2.owned, true);
  const t2 = String(open2.tabId);

  // Pre-existing tab from ScriptedChrome default initial page (exposeExistingTabs: true -> owned: false).
  const initialTabs = reported(await f.tool('browser_tabs', {})) as {
    tabs: Array<{ tabId: string; owned: boolean; tag?: string; protected: boolean }>;
  };
  const preExisting = initialTabs.tabs.find((x) => x.tabId !== t1 && x.tabId !== t2);
  assert.ok(preExisting, 'expected pre-existing tab exposed by exposeExistingTabs: true');
  const tExt = preExisting.tabId;

  // browser_tabs exposes sessionId, tag, protected, owned and filters by tag glob.
  const allTabs = reported(await f.tool('browser_tabs', {})) as {
    sessionId: string;
    tabs: Array<{ tabId: string; tag?: string; protected: boolean; owned: boolean }>;
  };
  assert.equal(allTabs.sessionId, origSession.sessionId);
  const extInfo = allTabs.tabs.find((x) => x.tabId === tExt);
  assert.ok(extInfo);
  assert.equal(extInfo.owned, false);
  assert.equal(extInfo.protected, false);
  assert.equal(extInfo.tag, undefined);

  const batchTabs = reported(await f.tool('browser_tabs', { tag: 'batch-*' })) as {
    totalTabs: number;
    tabs: Array<{ tabId: string; tag?: string }>;
  };
  assert.equal(batchTabs.totalTabs, allTabs.tabs.length);
  assert.deepEqual(batchTabs.tabs.map((x) => x.tabId).sort(), [t1, t2].sort());

  // Update external tab metadata via tab_meta -> keeps owned: false!
  const metaRes = reported(
    await f.tool('browser_navigate', {
      action: 'tab_meta',
      tabId: tExt,
      tag: 'home',
      protected: true,
    }),
  );
  assert.equal(metaRes.tag, 'home');
  assert.equal(metaRes.protected, true);
  assert.equal(metaRes.owned, false);

  // P1-01 / P1-02 server-side close preconditions: session mismatch, owned-only, and tag mismatch.
  const wrongSession = await f.tool('browser_close_tab', {
    tabId: t1,
    force: true,
    expectedSessionId: 'wrong-session-id',
  });
  assert.equal(wrongSession.isError, true);
  assert.equal(reported(wrongSession).reason, 'session-mismatch');

  const unownedClose = await f.tool('browser_close_tab', {
    tabId: tExt,
    force: true,
    onlyOwned: true,
  });
  assert.equal(unownedClose.isError, true);
  assert.equal(reported(unownedClose).reason, 'tab-unowned');

  const wrongTag = await f.tool('browser_close_tab', {
    tabId: t1,
    force: true,
    expectedTag: 'other-batch',
  });
  assert.equal(wrongTag.isError, true);
  assert.equal(reported(wrongTag).reason, 'tab-tag-mismatch');

  // Protected tab refuses close without force:true.
  const refused = await f.tool('browser_close_tab', { tabId: t1 });
  assert.equal(refused.isError, true);
  assert.equal(reported(refused).reason, 'tab-protected');
  assert.equal(reported(refused).retryable, false);

  // force:true closes protected tab cleanly.
  const forced = await f.tool('browser_close_tab', { tabId: t1, force: true });
  assert.notEqual(forced.isError, true);
  assert.equal(reported(forced).closed, t1);

  // Clear tag and unprotect via tab_meta, then close normally without force.
  const cleared = reported(
    await f.tool('browser_navigate', {
      action: 'tab_meta',
      tabId: tExt,
      tag: null,
      protected: false,
    }),
  );
  assert.equal(cleared.tag, undefined);
  assert.equal(cleared.protected, false);
  const normalClose = await f.tool('browser_close_tab', { tabId: tExt });
  assert.notEqual(normalClose.isError, true);

  // Validation guards on tab_meta & open.
  assert.equal(
    (await f.tool('browser_navigate', { action: 'tab_meta', tabId: 'active', protected: true }))
      .isError,
    true,
  );
  assert.equal((await f.tool('browser_navigate', { action: 'tab_meta', tabId: t2 })).isError, true);
  assert.equal(
    (
      await f.tool('browser_navigate', {
        action: 'tab_meta',
        tabId: t2,
        tag: 'x',
        url: 'https://a.test',
      })
    ).isError,
    true,
  );
  assert.equal((await f.tool('browser_navigate', { action: 'open', tag: null })).isError, true);
  assert.equal(
    (await f.tool('browser_navigate', { action: 'reload', tabId: t2, protected: true })).isError,
    true,
  );
  void beforeActionLog;
});

test('P2-05 regression: browser_close_tab re-verifies tag and protected state after async beforeAction returns', async (t) => {
  let mutateInHook: 'retag' | 'protect' | null = null;
  let sessionRef: Awaited<ReturnType<typeof createAgentFixture>>['session'] | undefined;
  const f = await createAgentFixture(t, {
    beforeAction: async (ctx) => {
      if (ctx.action !== 'close_tab' || !ctx.tab || !sessionRef) return;
      if (mutateInHook === 'retag') {
        sessionRef.setTabMeta(ctx.tab.id, { tag: 'new-owner' });
      } else if (mutateInHook === 'protect') {
        sessionRef.setTabMeta(ctx.tab.id, { protected: true });
      }
    },
  });
  sessionRef = f.session;

  const { tabId } = reported(
    await f.tool('browser_navigate', { action: 'open', tag: 'old-owner' }),
  );
  // 1. Host mutates tag inside beforeAction -> close refused with tab-tag-mismatch and tab stays open.
  mutateInHook = 'retag';
  const retagged = await f.tool('browser_close_tab', {
    tabId,
    expectedTag: 'old-owner',
  });
  assert.equal(retagged.isError, true);
  assert.equal(reported(retagged).reason, 'tab-tag-mismatch');
  assert.equal(f.session.tab(tabId).closed, false);

  // 2. Host protects tab inside beforeAction -> close without force refused with tab-protected and tab stays open.
  mutateInHook = 'protect';
  const protectedInHook = await f.tool('browser_close_tab', { tabId });
  assert.equal(protectedInHook.isError, true);
  assert.equal(reported(protectedInHook).reason, 'tab-protected');
  assert.equal(f.session.tab(tabId).closed, false);
});

test('browser_run_script supports post-run snapshot (with preflight validation and snapshotError isolation)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-run-snap-'));
  t.after(() => removeTree(dir));
  const scriptDir = join(dir, 'scripts');
  const downloadDir = join(dir, 'downloads');
  await Promise.all([mkdir(scriptDir), mkdir(downloadDir)]);
  await writeFile(join(scriptDir, 'ok.js'), 'return { ok: true, id: arg?.id ?? null };', 'utf8');

  const f = await createAgentFixture(t, {
    scriptDir,
    downloadDir,
    extensions: ['run_script'],
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);

  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
  f.chrome.handle('Runtime.evaluate', () => ({
    result: {
      type: 'object',
      value: { type: 'json', json: JSON.stringify({ ok: true, id: '42' }) },
    },
  }));
  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 1200));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([rawTab.mainFrame.id], [[10]]),
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'r',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        backendDOMNodeId: 1,
        childIds: ['b1'],
      } as Protocol.Accessibility.AXNode,
      { ...makeAxButton('b1', 10, 'Done'), parentId: 'r' },
    ],
  }));

  // 1. Invalid snapshot option fails in preflight (scriptCompleted: false) BEFORE evaluating.
  const badPreflight = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'ok.js',
    snapshot: { mode: 'diff', rootCss: '#x' },
  });
  assert.equal(badPreflight.isError, true);
  assert.equal(reported(badPreflight).failedPhase, 'preflight');
  assert.equal(reported(badPreflight).scriptCompleted, false);

  // 2. Valid snapshot:true attaches follow-up snapshot to script result AND text output.
  const okSnap = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'ok.js',
    arg: { id: '42' },
    snapshot: true,
  });
  assert.notEqual(okSnap.isError, true);
  const data = reported(okSnap) as {
    type: string;
    value: { ok: boolean; id: string };
    snapshot?: Snapshot;
  };
  assert.deepEqual(data.value, { ok: true, id: '42' });
  assert.equal(data.snapshot?.nodes[0]?.name, 'Done');
  assert.match(textOf(okSnap), /button "Done"/);

  // 3. saveAs + snapshot work together cleanly.
  const savedSnap = reported(
    await f.tool('browser_run_script', {
      tabId,
      scriptFile: 'ok.js',
      saveAs: { name: 'res.json', overwrite: true },
      snapshot: { mode: 'interactive', roles: ['button'] },
    }),
  ) as { saved?: boolean; file?: string; snapshot?: Snapshot };
  assert.equal(savedSnap.saved, true);
  assert.equal(savedSnap.file, 'res.json');
  assert.equal(savedSnap.snapshot?.nodes[0]?.name, 'Done');

  // 4. P2-03 regression: if a native dialog opens during script execution, snapshot:true must NOT
  //    silently vanish — it preserves the script result and surfaces dialog + snapshotSkipped:"dialog".
  f.chrome.handle('Runtime.evaluate', (_params, cmd) => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        url: 'https://example.test/',
        frameId: rawTab.mainFrame.id,
        message: 'Saved!',
        type: 'alert',
        hasBrowserHandler: true,
      },
      cmd.sessionId,
    );
    return {
      result: {
        type: 'object',
        value: { type: 'json', json: JSON.stringify({ ok: true, id: '99' }) },
      },
    };
  });
  const dialogSnap = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'ok.js',
    arg: { id: '99' },
    snapshot: true,
  });
  assert.notEqual(dialogSnap.isError, true);
  const dialogPayload = reported(dialogSnap) as {
    type: string;
    value: { ok: boolean; id: string };
    dialog?: { type: string; message: string };
    snapshot?: Snapshot;
    snapshotSkipped?: string;
  };
  assert.deepEqual(dialogPayload.value, { ok: true, id: '99' });
  assert.equal(dialogPayload.snapshot, undefined);
  assert.equal(dialogPayload.snapshotSkipped, 'dialog');
  assert.equal(dialogPayload.dialog?.message, 'Saved!');
});

test('strict CAS uniqueTag covers all 7 conflict/migration cases on tab_meta and open including concurrent open rollback', async (t) => {
  // Static CLI flag checks for --unique-tag / --expected-previous-tab-id / --expected-session-id / --only-owned
  const openUniquePlan = await buildCliPlan(
    [
      'open',
      'https://a.test',
      '--tag',
      'portal',
      '--unique-tag',
      '--expected-previous-tab-id',
      't1',
      '--expected-session-id',
      'sid-1',
    ],
    '',
  );
  assert.equal(openUniquePlan.plan.kind, 'tool');
  if (openUniquePlan.plan.kind === 'tool') {
    assert.equal(openUniquePlan.plan.toolArgs.uniqueTag, true);
    assert.equal(openUniquePlan.plan.toolArgs.expectedPreviousTabId, 't1');
    assert.equal(openUniquePlan.plan.toolArgs.expectedSessionId, 'sid-1');
  }
  const metaUniquePlan = await buildCliPlan(
    ['tab-meta', 't2', '--tag', 'portal', '--unique-tag', '--expected-previous-tab-id', 't1'],
    '',
  );
  assert.equal(metaUniquePlan.plan.kind, 'tool');
  const tabsOwnedPlan = await buildCliPlan(['tabs', '--only-owned'], '');
  if (tabsOwnedPlan.plan.kind === 'tool') {
    assert.equal(tabsOwnedPlan.plan.toolArgs.onlyOwned, true);
  }
  await assert.rejects(
    () => buildCliPlan(['tab-meta', 't2', '--unique-tag'], ''),
    /requires --tag/,
  );
  await assert.rejects(
    () => buildCliPlan(['tab-meta', 't2', '--tag', 'x', '--expected-previous-tab-id', 't1'], ''),
    /require --unique-tag/,
  );
  await assert.rejects(
    () =>
      buildCliPlan(
        ['tab-meta', 't2', '--tag', 'x', '--unique-tag', '--expected-previous-tab-id', 'active'],
        '',
      ),
    /not "active"/,
  );

  let mutateDuringOpen: (() => void) | undefined;
  const f = await createAgentFixture(t);
  f.chrome.handle('Page.navigate', (params, cmd) =>
    f.chrome.commitNavigation(cmd.sessionId!, String((params as { url?: string }).url ?? '')),
  );
  const origCreateTarget = f.chrome.handle.bind(f.chrome);
  void origCreateTarget;

  // 1. Open t1 with uniqueTag:true (no existing holder -> succeeds).
  const open1 = reported(
    await f.tool('browser_navigate', {
      action: 'open',
      url: 'https://one.example.test',
      tag: 'report',
      uniqueTag: true,
    }),
  ) as { tabId: string; sessionId: string; tag: string; clearedTagFrom?: string[] };
  const t1 = open1.tabId;
  const sid = open1.sessionId;
  assert.equal(open1.tag, 'report');
  assert.equal(open1.clearedTagFrom, undefined);

  // 2. Idempotent re-tag on same tab t1 without conflicts -> succeeds.
  const idem = reported(
    await f.tool('browser_navigate', {
      action: 'tab_meta',
      tabId: t1,
      tag: 'report',
      uniqueTag: true,
    }),
  ) as { tag: string; clearedTagFrom?: string[] };
  assert.equal(idem.tag, 'report');
  assert.equal(idem.clearedTagFrom, undefined);

  // Open t2 without tag.
  const t2 = String(
    reported(await f.tool('browser_navigate', { action: 'open', url: 'https://two.example.test' }))
      .tabId,
  );

  // 3. Conflict without expectedPreviousTabId -> refused with conflictTabIds:[t1].
  const conflictNoExp = await f.tool('browser_navigate', {
    action: 'tab_meta',
    tabId: t2,
    tag: 'report',
    uniqueTag: true,
  });
  assert.equal(conflictNoExp.isError, true);
  assert.equal(reported(conflictNoExp).reason, 'tag-conflict');
  assert.deepEqual(reported(conflictNoExp).conflictTabIds, [t1]);

  // 4. expectedSessionId mismatch -> refused with session-mismatch.
  const wrongSid = await f.tool('browser_navigate', {
    action: 'tab_meta',
    tabId: t2,
    tag: 'report',
    uniqueTag: true,
    expectedPreviousTabId: t1,
    expectedSessionId: 'wrong-sid',
  });
  assert.equal(wrongSid.isError, true);
  assert.equal(reported(wrongSid).reason, 'session-mismatch');

  // 5. Protected holder refuses migration even with matching expectedPreviousTabId.
  await f.tool('browser_navigate', { action: 'tab_meta', tabId: t1, protected: true });
  const protConflict = await f.tool('browser_navigate', {
    action: 'tab_meta',
    tabId: t2,
    tag: 'report',
    uniqueTag: true,
    expectedPreviousTabId: t1,
  });
  assert.equal(protConflict.isError, true);
  assert.equal(reported(protConflict).reason, 'tab-protected');
  assert.deepEqual(reported(protConflict).conflictTabIds, [t1]);
  await f.tool('browser_navigate', { action: 'tab_meta', tabId: t1, protected: false });

  // 6. Matching unprotected sole holder -> migrates atomically, clears old tag, preserves owned, returns clearedTagFrom.
  const migrated = reported(
    await f.tool('browser_navigate', {
      action: 'tab_meta',
      tabId: t2,
      tag: 'report',
      uniqueTag: true,
      expectedPreviousTabId: t1,
      expectedSessionId: sid,
    }),
  ) as { tag: string; clearedTagFrom?: string[] };
  assert.equal(migrated.tag, 'report');
  assert.deepEqual(migrated.clearedTagFrom, [t1]);
  assert.equal(f.session.getTabMeta(t1).tag, undefined);
  assert.equal(f.session.getTabMeta(t1).owned, true);

  // 7. Old holder changed (expectedPreviousTabId=t1 while t2 now holds it) -> refused!
  const stalePrev = await f.tool('browser_navigate', {
    action: 'tab_meta',
    tabId: t1,
    tag: 'report',
    uniqueTag: true,
    expectedPreviousTabId: t1,
  });
  assert.equal(stalePrev.isError, true);
  assert.equal(reported(stalePrev).reason, 'tag-conflict');
  assert.deepEqual(reported(stalePrev).conflictTabIds, [t2]);

  // 8. Multiple tabs holding same tag -> refused even when expectedPreviousTabId is passed.
  await f.tool('browser_navigate', { action: 'tab_meta', tabId: t1, tag: 'dup' });
  await f.tool('browser_navigate', { action: 'tab_meta', tabId: t2, tag: 'dup' });
  const multiConflict = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://three.example.test',
    tag: 'dup',
    uniqueTag: true,
    expectedPreviousTabId: t1,
  });
  assert.equal(multiConflict.isError, true);
  assert.equal(reported(multiConflict).reason, 'tag-conflict');
  assert.equal((reported(multiConflict).conflictTabIds as string[]).length, 2);

  // 9. open with uniqueTag:true migrates cleanly from sole unprotected holder t2 -> t3.
  await f.tool('browser_navigate', { action: 'tab_meta', tabId: t2, tag: 'report' });
  const openMigrated = reported(
    await f.tool('browser_navigate', {
      action: 'open',
      url: 'https://three.example.test',
      tag: 'report',
      uniqueTag: true,
      expectedPreviousTabId: t2,
      expectedSessionId: sid,
    }),
  ) as { tabId: string; tag: string; clearedTagFrom?: string[] };
  const t3 = openMigrated.tabId;
  assert.equal(openMigrated.tag, 'report');
  assert.deepEqual(openMigrated.clearedTagFrom, [t2]);
  assert.equal(f.session.getTabMeta(t2).tag, undefined);

  // 10. Concurrent tag change DURING open creation -> closes newly opened tab and keeps existing tag intact!
  const beforeCount = f.session.tabs().length;
  mutateDuringOpen = () => {
    // Concurrent actor moves 'report' onto t1 while open is still creating its new tab!
    f.session.setTabMeta(t1, { tag: 'report' });
  };
  const origNewTab = f.session.newTab.bind(f.session);
  f.session.newTab = async (...args) => {
    const created = await origNewTab(...args);
    mutateDuringOpen?.();
    mutateDuringOpen = undefined;
    return created;
  };
  const raceOpen = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://race.example.test',
    tag: 'report',
    uniqueTag: true,
    expectedPreviousTabId: t3,
  });
  assert.equal(raceOpen.isError, true);
  assert.equal(reported(raceOpen).reason, 'tag-conflict');
  assert.equal(
    f.session.tabs().length,
    beforeCount,
    'uncommitted open tab must be closed on commit conflict',
  );
  assert.equal(f.session.getTabMeta(t3).tag, 'report', 'old holder tag must stay untouched');

  // 11. Target tab closed BEFORE commitUniqueTag -> rejects with DisconnectedError and preserves old holder tag!
  f.session.setTabMeta(t1, { tag: null });
  f.session.newTab = async (...args) => {
    const created = await origNewTab(...args);
    await created.close();
    return created;
  };
  const closedDest = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://closed-dest.example.test',
    tag: 'report',
    uniqueTag: true,
    expectedPreviousTabId: t3,
  });
  assert.equal(closedDest.isError, true);
  assert.equal(reported(closedDest).error, 'DisconnectedError');
  assert.equal(
    f.session.getTabMeta(t3).tag,
    'report',
    'closing the destination tab must never strip the existing holder tag',
  );
  f.session.newTab = origNewTab;
});

test('cloneSessionStorageFromTabId derives same-origin sessionStorage in memory via visitOrigins, works at maxConcurrentTabs=1, forbids cross-browser recovery, and never leaks secrets', async (t) => {
  // Static CLI parsing checks
  const cliClone = await buildCliPlan(
    ['open', 'https://erp.example.test/orders', '--clone-session-storage-from-tab-id', 't1'],
    '',
  );
  assert.equal(cliClone.plan.kind, 'tool');
  if (cliClone.plan.kind === 'tool') {
    assert.equal(cliClone.plan.toolArgs.cloneSessionStorageFromTabId, 't1');
  }
  await assert.rejects(
    () => buildCliPlan(['open', '--clone-session-storage-from-tab-id', 't1'], ''),
    /requires an explicit same-origin HTTP\(S\) URL/,
  );
  await assert.rejects(
    () =>
      buildCliPlan(
        ['open', 'https://erp.example.test/a', '--clone-session-storage-from-tab-id', 'active'],
        '',
      ),
    /not "active"/,
  );

  // Run with maxConcurrentTabs: 1 to prove two-phase scheduling NEVER self-deadlocks!
  const secretToken = 'JWT-SUPER-SECRET-TOKEN-9911';
  let allowOpen = true;
  let guardCalls = 0;
  let sourceStorage: Record<string, string> = { auth_token: secretToken, tenant: 'acme' };
  const writtenPerSession = new Map<string, Record<string, string>>();
  let swapBrowserAfterRead = false;
  let failSeedError = false;
  let failCloseTarget = false;
  let onBeforeOpenHook: (() => Promise<void>) | undefined;
  let onTempOriginNavHook: ((url: string) => Promise<void>) | undefined;
  let onDestWorldHook: ((sessionId: string) => Promise<void>) | undefined;
  let storageReads = 0;

  let fixtureRef: Awaited<ReturnType<typeof createAgentFixture>> | undefined;
  const f = await createAgentFixture(t, {
    maxConcurrentTabs: 1,
    beforeAction: async (ctx) => {
      if (ctx.action === 'open') {
        guardCalls++;
        if (onBeforeOpenHook) {
          const hook = onBeforeOpenHook;
          onBeforeOpenHook = undefined;
          await hook();
        }
        if (!allowOpen) throw new Error('open denied by policy');
      }
    },
  });
  fixtureRef = f;

  f.chrome.handle('Page.createIsolatedWorld', async (_params, cmd) => {
    if (onDestWorldHook && cmd.sessionId) {
      await onDestWorldHook(cmd.sessionId);
    }
    return { executionContextId: 55 };
  });
  f.chrome.handle('Network.setBypassServiceWorker', () => undefined);
  f.chrome.handle('Fetch.enable', () => undefined);
  f.chrome.handle('Fetch.disable', () => undefined);
  f.chrome.handle('Fetch.fulfillRequest', () => undefined);
  f.chrome.handle('Fetch.failRequest', () => undefined);
  f.chrome.handle('Page.navigate', async (params, cmd) => {
    const url = String((params as { url?: string }).url ?? '');
    if (onTempOriginNavHook && url === 'https://erp.example.test/') {
      const hook = onTempOriginNavHook;
      onTempOriginNavHook = undefined;
      await hook(url);
    }
    return f.chrome.commitNavigation(cmd.sessionId!, url);
  });
  f.chrome.handle('Runtime.callFunctionOn', (params, cmd) => {
    const p = params as {
      functionDeclaration?: string;
      arguments?: Array<{
        value?: { kind?: string; origin?: string; values?: Record<string, string> };
      }>;
    };
    const arg = p.arguments?.[0]?.value;
    if (arg?.kind === 'session' && arg.values === undefined) {
      storageReads++;
      if (swapBrowserAfterRead && fixtureRef) {
        swapBrowserAfterRead = false;
        // Simulate session reset / browser identity change between Phase 1 and Phase 2!
        const origIdentity = fixtureRef.session.liveBrowserIdentity.bind(fixtureRef.session);
        let calls = 0;
        fixtureRef.session.liveBrowserIdentity = () => {
          calls++;
          const base = origIdentity();
          if (calls >= 2 && base) {
            return { ...base, sessionId: 'restarted-session-id' };
          }
          return base;
        };
      }
      return { result: { type: 'object', value: { ...sourceStorage } } };
    }
    if (arg?.kind === 'session' && arg.values !== undefined) {
      if (failSeedError) {
        throw new Error('simulated seed failure');
      }
      writtenPerSession.set(cmd.sessionId!, { ...arg.values });
      return { result: { type: 'undefined' } };
    }
    return { result: { type: 'undefined' } };
  });

  // Open source tab t1 on https://erp.example.test/dashboard
  const t1 = String(
    reported(
      await f.tool('browser_navigate', {
        action: 'open',
        url: 'https://erp.example.test/dashboard',
      }),
    ).tabId,
  );

  // 1. Happy path at maxConcurrentTabs=1: clones sessionStorage BEFORE real navigation, zero addScriptToEvaluateOnNewDocument!
  const beforeCmdCount = f.chrome.commands.length;
  guardCalls = 0;
  const derivedRes = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/orders/42',
    cloneSessionStorageFromTabId: t1,
  });
  assert.notEqual(derivedRes.isError, true, JSON.stringify(reported(derivedRes)));
  const derived = reported(derivedRes) as { tabId: string; url: string };
  assert.equal(derived.url, 'https://erp.example.test/orders/42');
  assert.equal(guardCalls, 1, 'beforeAction should run exactly once');
  const derivedSessionId = f.session.tab(derived.tabId).session.id!;
  assert.deepEqual(writtenPerSession.get(derivedSessionId), {
    auth_token: secretToken,
    tenant: 'acme',
  });
  // Verify NO Page.addScriptToEvaluateOnNewDocument was ever sent and NO secret leaked in response or event log!
  const sentMethods = f.chrome.commands.slice(beforeCmdCount).map((c) => c.method);
  assert.equal(sentMethods.includes('Page.addScriptToEvaluateOnNewDocument'), false);
  assert.ok(!JSON.stringify(derivedRes).includes(secretToken));
  assert.ok(!JSON.stringify(f.session.eventLog()).includes(secretToken));

  // Verify seeding navigation happened BEFORE final target URL navigation on the new tab!
  const navUrls = f.chrome.commands
    .slice(beforeCmdCount)
    .filter((c) => c.method === 'Page.navigate' && c.sessionId === derivedSessionId)
    .map((c) => String((c.params as { url?: string }).url));
  assert.deepEqual(navUrls, [
    'https://erp.example.test/',
    'about:blank',
    'https://erp.example.test/orders/42',
  ]);

  // 2. Empty sessionStorage skips visitOrigins completely (direct navigation only).
  sourceStorage = {};
  const beforeEmpty = f.chrome.commands.length;
  const emptyRes = reported(
    await f.tool('browser_navigate', {
      action: 'open',
      url: 'https://erp.example.test/empty',
      cloneSessionStorageFromTabId: t1,
    }),
  ) as { tabId: string };
  const emptySid = f.session.tab(emptyRes.tabId).session.id!;
  const emptyNavs = f.chrome.commands
    .slice(beforeEmpty)
    .filter((c) => c.method === 'Page.navigate' && c.sessionId === emptySid)
    .map((c) => String((c.params as { url?: string }).url));
  assert.deepEqual(emptyNavs, ['https://erp.example.test/empty']);
  sourceStorage = { auth_token: secretToken };

  // 3. Cross-origin target rejected cleanly before creating any tab.
  const tabsBeforeCross = f.session.tabs().length;
  const crossOrigin = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://other-origin.example.test/orders',
    cloneSessionStorageFromTabId: t1,
  });
  assert.equal(crossOrigin.isError, true);
  assert.match(String(reported(crossOrigin).message), /across origins/);
  assert.equal(f.session.tabs().length, tabsBeforeCross);

  // 4. beforeAction denial blocks BEFORE reading sessionStorage.
  allowOpen = false;
  const denied = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/denied',
    cloneSessionStorageFromTabId: t1,
  });
  assert.equal(denied.isError, true);
  assert.match(String(reported(denied).message), /open denied by policy/);
  allowOpen = true;

  // 5. >2 MiB sessionStorage rejected without echoing secret values.
  sourceStorage = { huge: 'X'.repeat(2 * 1024 * 1024 + 10) };
  const oversize = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/big',
    cloneSessionStorageFromTabId: t1,
  });
  assert.equal(oversize.isError, true);
  assert.match(String(reported(oversize).message), /clone limit/);
  assert.ok(!JSON.stringify(oversize).includes('XXXX'));
  sourceStorage = { auth_token: secretToken };

  // 6. Seed failure + close failure reports retryable:false (unrecovered resource) and never leaks secret!
  failSeedError = true;
  failCloseTarget = true;
  f.chrome.handle('Target.closeTarget', (params) => {
    if (failCloseTarget) throw new Error('close refused');
    const tid = (params as { targetId?: string })?.targetId;
    if (tid) f.chrome.destroyTarget(tid);
    return { success: true };
  });
  const seedFailed = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/fail-seed',
    cloneSessionStorageFromTabId: t1,
  });
  assert.equal(seedFailed.isError, true);
  assert.equal(reported(seedFailed).retryable, false);
  assert.ok(!JSON.stringify(seedFailed).includes(secretToken));
  failSeedError = false;
  failCloseTarget = false;

  // 7. Browser/session identity change between Phase 1 and Phase 2 aborts Phase 2 without injecting!
  swapBrowserAfterRead = true;
  const swapped = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/after-swap',
    cloneSessionStorageFromTabId: t1,
  });
  assert.equal(swapped.isError, true);
  assert.match(String(reported(swapped).message), /Browser session or context changed/);

  // 8. Source tab navigating or closing while queued between Phase 1 and Phase 2 aborts open with zero seeding!
  const tSrc = reported(
    await f.tool('browser_navigate', { action: 'open', url: 'https://erp.example.test/src-live' }),
  ).tabId as string;
  const srcTab = f.session.tab(tSrc);
  const origRunWithDeadline = f.session.runWithDeadline.bind(f.session);
  let phase2Action: 'navigate' | 'close' | undefined = 'navigate';
  f.session.runWithDeadline = async (...args) => {
    const opts = args[3];
    if (
      opts &&
      typeof opts === 'object' &&
      'mode' in opts &&
      opts.mode === 'open' &&
      phase2Action
    ) {
      const action = phase2Action;
      phase2Action = undefined;
      if (action === 'navigate') {
        f.chrome.commitNavigation(srcTab.session.id!, 'https://other.example.test/away');
        for (let i = 0; i < 100 && srcTab.url !== 'https://other.example.test/away'; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
      } else {
        await srcTab.close();
      }
    }
    return origRunWithDeadline(...args);
  };
  const seedsBeforeNavRace = writtenPerSession.size;
  const navRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-nav-race',
    cloneSessionStorageFromTabId: tSrc,
  });
  assert.equal(navRace.isError, true);
  assert.match(String(reported(navRace).message), /navigated while cloning/);
  assert.equal(writtenPerSession.size, seedsBeforeNavRace);

  // Navigate source back to same origin, then close it right before Phase 2 open.
  f.chrome.commitNavigation(srcTab.session.id!, 'https://erp.example.test/src-live');
  for (let i = 0; i < 100 && srcTab.url !== 'https://erp.example.test/src-live'; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  phase2Action = 'close';
  const seedsBeforeCloseRace = writtenPerSession.size;
  const closeRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-close-race',
    cloneSessionStorageFromTabId: tSrc,
  });
  assert.equal(closeRace.isError, true);
  assert.match(String(reported(closeRace).message), /closed while cloning/);
  assert.equal(writtenPerSession.size, seedsBeforeCloseRace);
  f.session.runWithDeadline = origRunWithDeadline;

  // 9. Same-origin cross-document navigation during beforeAction approval aborts BEFORE reading storage!
  const tApprovalSrc = reported(
    await f.tool('browser_navigate', { action: 'open', url: 'https://erp.example.test/approval' }),
  ).tabId as string;
  const approvalSrcTab = f.session.tab(tApprovalSrc);
  const readsBeforeApproval = storageReads;
  const writesBeforeApproval = writtenPerSession.size;
  onBeforeOpenHook = async () => {
    const prevCommit = approvalSrcTab.mainFrame.documentCommit;
    f.chrome.commitNavigation(approvalSrcTab.session.id!, 'https://erp.example.test/replaced');
    for (let i = 0; i < 100 && approvalSrcTab.mainFrame.documentCommit === prevCommit; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const approvalNavRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-approval',
    cloneSessionStorageFromTabId: tApprovalSrc,
  });
  assert.equal(approvalNavRace.isError, true);
  assert.match(String(reported(approvalNavRace).message), /navigated while awaiting approval/);
  assert.equal(storageReads, readsBeforeApproval, 'must not read storage after approval-time nav');
  assert.equal(writtenPerSession.size, writesBeforeApproval);

  // 10. Source tab closing during visitOrigins temp-document load aborts before setStorage and closes new tab!
  const tabsBeforeSetupRace = f.session.tabs().length;
  const writesBeforeSetupRace = writtenPerSession.size;
  onTempOriginNavHook = async () => {
    await approvalSrcTab.close();
  };
  const setupCloseRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-setup',
    cloneSessionStorageFromTabId: tApprovalSrc,
  });
  assert.equal(setupCloseRace.isError, true);
  assert.match(String(reported(setupCloseRace).message), /closed while cloning/);
  assert.equal(writtenPerSession.size, writesBeforeSetupRace, 'must abort before writing storage');
  assert.equal(
    f.session.tabs().length,
    tabsBeforeSetupRace - 1,
    'both closed source and rolled-back destination must be gone',
  );

  // 11. Source tab navigating or closing during target's Page.createIsolatedWorld aborts in beforeDispatch with zero writes!
  const tWorldSrc = reported(
    await f.tool('browser_navigate', { action: 'open', url: 'https://erp.example.test/world-src' }),
  ).tabId as string;
  const worldSrcTab = f.session.tab(tWorldSrc);

  // 11a. Same-origin cross-document navigation during target isolated-world creation
  const tabsBeforeWorldNav = f.session.tabs().length;
  const writesBeforeWorldNav = writtenPerSession.size;
  onDestWorldHook = async (sessionId) => {
    if (sessionId === worldSrcTab.session.id) return;
    onDestWorldHook = undefined;
    const prevCommit = worldSrcTab.mainFrame.documentCommit;
    f.chrome.commitNavigation(worldSrcTab.session.id!, 'https://erp.example.test/world-other');
    for (let i = 0; i < 100 && worldSrcTab.mainFrame.documentCommit === prevCommit; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const worldNavRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-world-nav',
    cloneSessionStorageFromTabId: tWorldSrc,
  });
  assert.equal(worldNavRace.isError, true);
  assert.match(String(reported(worldNavRace).message), /navigated while cloning/);
  assert.equal(writtenPerSession.size, writesBeforeWorldNav);
  assert.equal(f.session.tabs().length, tabsBeforeWorldNav);

  // 11b. Source tab closing during target isolated-world creation
  const tabsBeforeWorldClose = f.session.tabs().length;
  const writesBeforeWorldClose = writtenPerSession.size;
  onDestWorldHook = async (sessionId) => {
    if (sessionId === worldSrcTab.session.id) return;
    onDestWorldHook = undefined;
    await worldSrcTab.close();
  };
  const worldCloseRace = await f.tool('browser_navigate', {
    action: 'open',
    url: 'https://erp.example.test/dest-world-close',
    cloneSessionStorageFromTabId: tWorldSrc,
  });
  assert.equal(worldCloseRace.isError, true);
  assert.match(String(reported(worldCloseRace).message), /closed while cloning/);
  assert.equal(writtenPerSession.size, writesBeforeWorldClose);
  assert.equal(f.session.tabs().length, tabsBeforeWorldClose - 1);
});
