import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { McpRegistry } from '../../src/mcp/registry.ts';
import type { Snapshot } from '../../src/mcp/snapshot/index.ts';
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
