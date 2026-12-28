import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsPromises, { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Element } from '../../src/dom/element.ts';
import { TimeoutError } from '../../src/errors.ts';
import { writeFileAtomic } from '../../src/fs-utils.ts';
import { DispatchLedger, ToolExecution } from '../../src/runtime/execution.ts';
import { McpRegistry } from '../../src/runtime/registry.ts';
import { saveEvaluateArtifact } from '../../src/runtime/scripts.ts';
import { readState, writeState } from '../../src/runtime/state.ts';
import {
  createAgentFixture,
  makeAxButton,
  mkFrame,
  mockLayoutMetrics,
  mockSnapshotSurface,
  reported,
  tick,
} from '../fixtures/mcp-scripted.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('ToolExecution enforces single timeline, limitTotal vs cap, external abort precedence, and decoupled cleanup', async () => {
  // 1. cap() constrains only local slice; limitTotal() tightens total deadline from original startedAt.
  const ac = new AbortController();
  const exec = new ToolExecution({ timeout: 500, signal: ac.signal, label: 'Test op' });
  try {
    const capped = exec.cap(60);
    assert.ok(capped.timeout !== undefined && capped.timeout <= 60);
    // Remaining budget stays near 500ms after cap(60).
    assert.ok((exec.remainingMs() ?? 0) > 200);
    await tick(70);
    // Tightening total deadline to 40ms from original startedAt expires immediately.
    assert.throws(() => exec.limitTotal(40), TimeoutError);
    assert.equal(exec.signal.aborted, true);
    assert.equal(exec.signal.reason instanceof TimeoutError, true);

    // runBounded never starts the task once expired.
    let started = false;
    await assert.rejects(
      exec.runBounded(async () => {
        started = true;
        return 1;
      }, 'Late work'),
      TimeoutError,
    );
    assert.equal(started, false);

    // cleanup() stays decoupled from the expired deadline signal so teardown can still run.
    const clean = exec.cleanup(250);
    assert.equal(clean.timeout, 250);
    assert.equal(clean.signal?.aborted, false);
  } finally {
    exec.dispose();
  }

  // 2. External abort reason always wins over local deadline TimeoutError.
  const ext = new AbortController();
  const exec2 = new ToolExecution({ timeout: 500, signal: ext.signal, label: 'Test abort' });
  try {
    ext.abort(new Error('caller-stopped'));
    assert.throws(() => exec2.remaining(), /caller-stopped/);
    assert.equal(exec2.cleanup(100).signal, undefined);
  } finally {
    exec2.dispose();
  }
});

test('DispatchLedger tracks step dispatch, unrecovered resources, and zero-side-effect completions', () => {
  const ledger = new DispatchLedger();
  ledger.beginStep();
  assert.equal(ledger.dispatched, false);
  assert.equal(ledger.stepDispatched, false);
  assert.deepEqual(ledger.errorFields(), {});

  ledger.markDispatched();
  assert.equal(ledger.dispatched, true);
  assert.equal(ledger.stepDispatched, true);
  assert.equal(ledger.retryForbidden, true);
  assert.deepEqual(ledger.errorFields(), { dispatch: 'sent', retryable: false });

  // Starting a subsequent step clears stepDispatched while preserving cumulative dispatched risk.
  ledger.beginStep();
  assert.equal(ledger.dispatched, true);
  assert.equal(ledger.stepDispatched, false);
  assert.equal(ledger.retryForbidden, true);
  assert.deepEqual(ledger.errorFields(), { dispatch: 'sent', retryable: false });

  // Unrecovered created resource forbids auto-retry without falsely claiming target navigation dispatched.
  const openLedger = new DispatchLedger();
  openLedger.markUnrecoveredResource();
  assert.equal(openLedger.dispatched, false);
  assert.equal(openLedger.retryForbidden, true);
  assert.deepEqual(openLedger.errorFields(), { retryable: false });

  // Zero-side-effect completed action keeps retryForbidden=false so expect TimeoutError stays retryable.
  const noopLedger = new DispatchLedger();
  noopLedger.phase = 'expect';
  noopLedger.markActionCompleted(false);
  assert.equal(noopLedger.dispatched, false);
  assert.equal(noopLedger.retryForbidden, false);
  assert.deepEqual(noopLedger.errorFields({ includePhase: true, includeCompleted: true }), {
    actionCompleted: true,
    failedPhase: 'expect',
  });
});

test('Contract C1: relative navigation (reload/back/forward) pins document identity & URL across approval and history reads', async (t) => {
  const origin = 'https://contract.test/form';
  const original = `${origin}#a`;
  const other = `${origin}#other`;

  for (const edge of ['approval', 'history'] as const) {
    const actions =
      edge === 'approval'
        ? (['reload', 'back', 'forward'] as const)
        : (['back', 'forward'] as const);
    for (const action of actions) {
      for (const drift of ['unchanged', 'hash', 'differentDocument', 'sameURLCommit'] as const) {
        let tabRef: ReturnType<typeof f.session.tab> | undefined;
        let sentCount = 0;
        const applyDrift = async () => {
          if (!tabRef || drift === 'unchanged') return;
          const before = tabRef.mainFrame.documentCommit;
          const nextUrl =
            drift === 'hash' ? other : drift === 'sameURLCommit' ? original : `${origin}/next`;
          f.chrome.commitNavigation(tabRef.session.id!, nextUrl, {
            sameDocument: drift === 'hash',
          });
          for (let i = 0; i < 80; i++) {
            if (
              tabRef.url === nextUrl &&
              (drift === 'hash' || tabRef.mainFrame.documentCommit > before)
            ) {
              return;
            }
            await tick(5);
          }
        };
        const f = await createAgentFixture(t, {
          beforeAction: async (ctx) => {
            if (edge === 'approval' && ctx.action === action) await applyDrift();
          },
        });
        const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
        const tab = f.session.tab(tabId);
        tabRef = tab;
        f.chrome.commitNavigation(tab.session.id!, original);
        for (let i = 0; i < 80 && tab.url !== original; i++) await tick(5);

        f.chrome.handle('Page.getNavigationHistory', async () => {
          const history = {
            currentIndex: 1,
            entries: [
              {
                id: 11,
                url: `${origin}/before`,
                userTypedURL: '',
                title: 'B',
                transitionType: 'link' as const,
              },
              {
                id: 12,
                url: tab.url,
                userTypedURL: '',
                title: 'C',
                transitionType: 'link' as const,
              },
              {
                id: 13,
                url: `${origin}/after`,
                userTypedURL: '',
                title: 'A',
                transitionType: 'link' as const,
              },
            ],
          };
          if (edge === 'history') await applyDrift();
          return history;
        });
        f.chrome.handle('Page.reload', (_p, cmd) => {
          sentCount++;
          setImmediate(() => f.chrome.commitNavigation(cmd.sessionId!, tab.url));
        });
        f.chrome.handle('Page.navigateToHistoryEntry', (p, cmd) => {
          sentCount++;
          const url = p.entryId === 11 ? `${origin}/before` : `${origin}/after`;
          setImmediate(() => f.chrome.commitNavigation(cmd.sessionId!, url));
        });

        const res = await f.tool('browser_navigate', {
          tabId,
          action,
          waitUntil: 'load',
          timeout: 600,
        });
        const r = reported(res);
        const ev = `${edge} ${action} ${drift}: ${JSON.stringify({ sentCount, r })}`;
        if (drift === 'unchanged') {
          assert.equal(res.isError, undefined, ev);
          assert.equal(sentCount, 1, ev);
          assert.equal(r.moved, true, ev);
        } else {
          assert.equal(res.isError, true, ev);
          assert.equal(r.error, 'StaleElementError', ev);
          assert.equal(sentCount, 0, ev);
          assert.equal(r.dispatch, undefined, ev);
        }
      }
    }
  }
});

test('Contract C2: reloadIfSameDocument compares canonical full URL including hash before forcing reload', async (t) => {
  const origin = 'https://contract.test/form';
  const target = `${origin}#b`;
  const other = `${origin}#other`;

  for (const mode of [
    'exact',
    'canonical',
    'intermediateOnly',
    'targetThenReplaced',
    'fullDocument',
  ] as const) {
    let reloads = 0;
    const f = await createAgentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.commitNavigation(tab.session.id!, `${origin}#a`);
    for (let i = 0; i < 80 && tab.url !== `${origin}#a`; i++) await tick(5);

    const commit = async (url: string, sameDocument = false) => {
      const before = tab.mainFrame.documentCommit;
      f.chrome.commitNavigation(tab.session.id!, url, { sameDocument });
      for (let i = 0; i < 80; i++) {
        if (tab.url === url && (sameDocument || tab.mainFrame.documentCommit > before)) return;
        await tick(3);
      }
    };
    f.chrome.handle('Page.navigate', async (_p, cmd) => {
      if (mode === 'fullDocument') {
        const res = f.chrome.commitNavigation(cmd.sessionId!, target);
        return { frameId: res.frameId, loaderId: res.loaderId };
      }
      if (mode !== 'intermediateOnly') await commit(target, true);
      if (mode === 'intermediateOnly' || mode === 'targetThenReplaced') await commit(other, true);
      return { frameId: tab.mainFrame.id };
    });
    f.chrome.handle('Page.reload', (_p, cmd) => {
      reloads++;
      setImmediate(() => f.chrome.commitNavigation(cmd.sessionId!, tab.url));
    });

    const res = await f.tool('browser_navigate', {
      tabId,
      action: 'goto',
      url: mode === 'canonical' ? 'https://CONTRACT.test:443/form#b' : target,
      reloadIfSameDocument: true,
      waitUntil: 'load',
      timeout: 500,
    });
    const r = reported(res);
    const ev = `${mode}: ${JSON.stringify({ reloads, r })}`;
    if (mode === 'intermediateOnly' || mode === 'targetThenReplaced') {
      assert.equal(res.isError, true, ev);
      assert.equal(reloads, 0, ev);
      assert.equal(r.dispatch, 'sent', ev);
      assert.equal(r.retryable, false, ev);
    } else {
      assert.equal(res.isError, undefined, ev);
      assert.equal(reloads, mode === 'fullDocument' ? 0 : 1, ev);
      assert.equal(r.url, target, ev);
    }
  }
});

test('Contract C3 & C5: post-expect metadata refreshes after settlement and zero-dispatch batches stay retryable', async (t) => {
  const origin = 'https://contract.test/form';
  const original = `${origin}#a`;
  const other = `${origin}#other`;

  // C3: browser_navigate & browser_act refresh top-level url/frames/dialog/navigated after expect settles.
  for (const tool of ['navigate', 'act'] as const) {
    for (const mode of [
      'steady',
      'hash',
      'commit',
      'sameURLCommit',
      'timeoutAfterChange',
      'dialog',
    ] as const) {
      const f = await createAgentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      f.chrome.handleNavigation();
      f.chrome.commitNavigation(tab.session.id!, original);
      for (let i = 0; i < 80 && tab.url !== original; i++) await tick(5);

      let probes = 0;
      f.chrome.handle('Runtime.callFunctionOn', async (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (!fn.includes('document.readyState'))
          return { result: { type: 'boolean', value: true } };
        if (++probes === 1) {
          if (mode === 'dialog') {
            f.chrome.emit(
              'Page.javascriptDialogOpening',
              {
                frameId: tab.mainFrame.id,
                type: 'confirm',
                message: 'Continue?',
                url: tab.url,
                hasBrowserHandler: true,
                defaultPrompt: '',
              },
              tab.session.id,
            );
          } else if (mode !== 'steady') {
            const nextUrl =
              mode === 'hash' ? other : mode === 'sameURLCommit' ? original : `${origin}/final`;
            const before = tab.mainFrame.documentCommit;
            f.chrome.commitNavigation(tab.session.id!, nextUrl, { sameDocument: mode === 'hash' });
            for (let i = 0; i < 80; i++) {
              if (tab.url === nextUrl && (mode === 'hash' || tab.mainFrame.documentCommit > before))
                break;
              await tick(3);
            }
          }
        }
        return {
          result: { type: 'boolean', value: mode !== 'timeoutAfterChange' && mode !== 'dialog' },
        };
      });

      const res =
        tool === 'navigate'
          ? await f.tool('browser_navigate', {
              tabId,
              action: 'goto',
              url: original,
              waitUntil: 'load',
              expect: { loadState: 'complete' },
              timeout: mode === 'timeoutAfterChange' ? 200 : 700,
            })
          : await f.tool('browser_act', {
              tabId,
              steps: [{ action: 'wait', ms: 1 }],
              waitFor: 'none',
              expect: { loadState: 'complete' },
              timeout: mode === 'timeoutAfterChange' ? 200 : 700,
            });
      const r = reported(res);
      const live = f.session.tabInfo(tab, 'compact');
      const ev = `${tool} ${mode}: ${JSON.stringify({ r, live })}`;
      assert.equal(r.url, live.url, ev);
      if (mode === 'dialog') {
        assert.equal(r.expectation, 'interrupted', ev);
        assert.deepEqual(r.dialog, live.dialog, ev);
      } else if (mode === 'timeoutAfterChange') {
        assert.equal(res.isError, true, ev);
        assert.equal(r.error, 'TimeoutError', ev);
        assert.equal(r.failedPhase, 'expect', ev);
        assert.equal(r.actionCompleted, true, ev);
      } else {
        assert.equal(r.expectation, 'met', ev);
      }
      if (tool === 'navigate') assert.deepEqual(r.frames, live.frames, ev);
      else assert.equal(r.navigated, !['steady', 'dialog'].includes(mode), ev);
    }
  }

  // C5: expect timeout after zero-dispatch steps stays retryable: true with no dispatch='sent'.
  for (const sent of [false, true]) {
    const f = await createAgentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    f.chrome.handle('Input.dispatchKeyEvent', () => {});
    const res = await f.tool('browser_act', {
      tabId,
      steps: sent
        ? [{ action: 'press_key', key: 'Tab' }]
        : [
            { action: 'wait', ms: 2 },
            { action: 'type', text: '' },
          ],
      waitFor: 'none',
      expect: { url: 'https://never.match/*' },
      timeout: 160,
    });
    const r = reported(res);
    const ev = `sent=${sent}: ${JSON.stringify(r)}`;
    assert.equal(res.isError, true, ev);
    assert.equal(r.error, 'TimeoutError', ev);
    assert.equal(r.failedPhase, 'expect', ev);
    assert.equal(r.dispatch, sent ? 'sent' : undefined, ev);
    assert.equal(r.retryable, !sent, ev);
  }
});

test('Contract C4 & C6: queue/connect/context timeouts return promptly, allow retry, and preserve queue isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-contract-c4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = 'https://contract.test/open';

  for (const mode of ['queuedExpired', 'connecting', 'contextRetry', 'inFlight'] as const) {
    const gate = deferred();
    const entered = deferred();
    let blocked = false;
    const block = async () => {
      if (blocked) return;
      blocked = true;
      entered.resolve();
      await gate.promise;
    };
    const f = await createAgentFixture(
      t,
      { exposeExistingTabs: true, downloadDir: dir },
      { preRegisterDefaults: false },
    );
    const held =
      mode === 'queuedExpired' ? f.session.run(new AbortController().signal, block) : undefined;
    if (held) await entered.promise;
    f.chrome.handle('Target.getBrowserContexts', async () => {
      if (mode === 'connecting') await block();
      return { browserContextIds: [] };
    });
    f.chrome.handle('Browser.setDownloadBehavior', async () => {
      if (mode === 'contextRetry') await block();
    });
    f.chrome.handleNavigation({
      onNavigate: async () => {
        if (mode === 'inFlight') await block();
      },
    });

    const start = performance.now();
    let settledBeforeRelease = false;
    const pending = f
      .tool('browser_navigate', {
        action: 'open',
        url: target,
        waitUntil: 'commit',
        timeout: 150,
      })
      .then((res) => {
        if (!blocked || performance.now() - start < 350) settledBeforeRelease = true;
        return res;
      });

    try {
      const waitUntil = start + 800;
      while (!blocked && performance.now() < waitUntil) await tick(4);
      assert.equal(blocked, true, `${mode}: never entered gate`);
      await tick(340);
    } finally {
      gate.resolve();
    }
    await held;
    const res = await pending;
    const r = reported(res);
    const ev = `${mode}: ${JSON.stringify({ settledBeforeRelease, r })}`;
    assert.equal(res.isError, true, ev);
    assert.equal(r.error, 'TimeoutError', ev);
    assert.equal(settledBeforeRelease, true, ev);
    if (mode === 'inFlight') {
      assert.equal(r.dispatch, 'sent', ev);
      assert.equal(r.retryable, false, ev);
    } else {
      assert.equal(r.dispatch, undefined, ev);
      assert.equal(r.retryable, true, ev);
    }
    if (mode === 'contextRetry') {
      const retryRes = await f.tool('browser_navigate', {
        action: 'open',
        url: target,
        waitUntil: 'commit',
        timeout: 1000,
      });
      assert.equal(retryRes.isError, undefined, JSON.stringify(reported(retryRes)));
      assert.equal(reported(retryRes).url, target);
    }
  }

  // C5/C6: Open resource rollback matrix using TimeoutError so ledger retryability is proven.
  for (const mode of [
    'refusedCreate',
    'deniedClean',
    'deniedFailed',
    'lateFailed',
    'lateClean',
  ] as const) {
    let enabled = false;
    const f = await createAgentFixture(
      t,
      {
        connect: {
          beforeSend: (method) => {
            if (
              enabled &&
              ((mode === 'refusedCreate' && method === 'Target.createTarget') ||
                (mode.startsWith('denied') && method === 'Page.navigate'))
            ) {
              throw new TimeoutError('Refused before send');
            }
          },
        },
      },
      { preRegisterDefaults: false },
    );
    await f.tool('browser_navigate', { action: 'open' });
    enabled = true;
    const releaseCreate = deferred();
    if (mode.startsWith('late')) {
      f.chrome.handle('Target.createTarget', async (p) => {
        const lateId = f.chrome.addPage({ url: p.url });
        await releaseCreate.promise;
        return { targetId: lateId };
      });
    }
    if (mode.endsWith('Failed')) {
      f.chrome.handle('Target.closeTarget', () => {
        throw new Error('Close target failed');
      });
    }
    let res;
    try {
      res = await f.tool('browser_navigate', {
        action: 'open',
        url: target,
        timeout: 140,
      });
    } finally {
      releaseCreate.resolve();
    }
    const r = reported(res);
    const ev = `${mode}: ${JSON.stringify(r)}`;
    assert.equal(res.isError, true, ev);
    assert.equal(r.error, 'TimeoutError', ev);
    assert.equal(r.dispatch, undefined, ev);
    assert.equal(r.retryable, mode === 'refusedCreate' || mode === 'deniedClean', ev);
    assert.doesNotMatch(String(r.hint ?? ''), /navigation was already dispatched/i, ev);
  }

  // C6: Held cleanup blocks queued browser_wait while interrupt-lane browser_tabs still completes.
  {
    const f = await createAgentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const releaseHold = deferred();
    await f.session.run(
      new AbortController().signal,
      async () => {
        f.session.holdCurrent(releaseHold.promise);
      },
      { mode: 'tab', tabId },
    );
    const done: string[] = [];
    const readTabs = f.tool('browser_tabs', {}).then((res) => {
      done.push('tabs');
      return res;
    });
    const queuedWait = f.tool('browser_wait', { tabId, ms: 1, timeout: 1400 }).then((res) => {
      done.push('wait');
      return res;
    });
    try {
      for (
        let i = 0;
        i < 80 && (!done.includes('tabs') || f.session.status().queuedOperations < 2);
        i++
      ) {
        await tick(5);
      }
      assert.deepEqual(done, ['tabs']);
      assert.equal(f.session.status().queuedOperations, 2);
    } finally {
      releaseHold.resolve();
    }
    const [tabsRes, waitRes] = await Promise.all([readTabs, queuedWait]);
    assert.equal(tabsRes.isError, undefined);
    assert.equal(waitRes.isError, undefined);
    assert.equal(reported(tabsRes).tabs[0]?.tabId, tabId);
    assert.deepEqual(done, ['tabs', 'wait']);
  }
});

test('Contract C3/C4/C5: admin deadlines/dispatch, script queue preflight, and act transient dialog/hash round-trip', async (t) => {
  // C4/C5: browser_admin environment_set enforces queue, approval, and post-dispatch retryability.
  for (const mode of ['queue', 'approval', 'sent'] as const) {
    let approvals = 0;
    const f = await createAgentFixture(t, {
      extensions: ['admin'],
      beforeAction: async (ctx) => {
        if (ctx.action !== 'environment') return;
        approvals++;
        if (mode === 'approval') await tick(320);
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const baseOffset = f.chrome.commands.length;
    f.chrome.handle('Runtime.evaluate', () => ({ result: { type: 'object', value: {} } }));
    f.chrome.handle('Emulation.setLocaleOverride', async () => {
      if (mode === 'sent') await tick(320);
    });
    const gate = deferred();
    const held =
      mode === 'queue'
        ? f.session.run(new AbortController().signal, () => gate.promise)
        : undefined;
    let res;
    try {
      res = await f.tool('browser_admin', {
        command: { action: 'environment_set', tabId, environment: { locale: 'en-US' } },
        timeout: 140,
      });
    } finally {
      gate.resolve();
      await held;
    }
    const r = reported(res);
    const sentCount = f.chrome.commands
      .slice(baseOffset)
      .filter((c) => c.method === 'Emulation.setLocaleOverride').length;
    const ev = `${mode}: ${JSON.stringify({ approvals, sentCount, r })}`;
    assert.equal(res.isError, true, ev);
    assert.equal(r.error, 'TimeoutError', ev);
    if (mode === 'sent') {
      assert.equal(sentCount, 1, ev);
      assert.equal(r.dispatch, 'sent', ev);
      assert.equal(r.retryable, false, ev);
    } else {
      assert.equal(sentCount, 0, ev);
      assert.equal(approvals, mode === 'queue' ? 0 : 1, ev);
      assert.equal(r.retryable, true, ev);
    }
  }

  // C4: browser_evaluate and browser_run_script queue timeouts preserve preflight classification.
  {
    const scriptDir = await mkdtemp(join(tmpdir(), 'stealthcdp-contract-script-'));
    t.after(() => rm(scriptDir, { recursive: true, force: true }));
    await writeFile(join(scriptDir, 'ok.js'), 'return 1;');
    const f = await createAgentFixture(t, {
      extensions: ['evaluate', 'run_script'],
      scriptDir,
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    for (const toolName of ['browser_evaluate', 'browser_run_script'] as const) {
      const gate = deferred();
      const held = f.session.run(new AbortController().signal, () => gate.promise);
      let res;
      try {
        res = await f.tool(toolName, {
          tabId,
          timeout: 140,
          ...(toolName === 'browser_evaluate' ? { script: 'return 1;' } : { scriptFile: 'ok.js' }),
        });
      } finally {
        gate.resolve();
        await held;
      }
      const r = reported(res);
      assert.equal(res.isError, true, JSON.stringify(r));
      assert.equal(r.error, 'TimeoutError', JSON.stringify(r));
      assert.equal(r.failedPhase, 'preflight', JSON.stringify(r));
      assert.equal(r.scriptCompleted, false, JSON.stringify(r));
      assert.equal(r.retryable, true, JSON.stringify(r));
    }
  }

  // C3: browser_act reports live null dialog after open+close and cumulative navigated on hash round-trip.
  for (const mode of ['hashBack', 'openClose'] as const) {
    const f = await createAgentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const sid = tab.session.id!;
    const url = 'https://contract.test/form#a';
    f.chrome.commitNavigation(sid, url, { sameDocument: false });
    for (let i = 0; i < 80 && tab.url !== url; i++) await tick(5);
    let probed = false;
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      if (p.functionDeclaration.includes('document.readyState') && !probed) {
        probed = true;
        if (mode === 'hashBack') {
          f.chrome.commitNavigation(sid, `${url}2`, { sameDocument: true });
          for (let i = 0; i < 80 && tab.url !== `${url}2`; i++) await tick(3);
          f.chrome.commitNavigation(sid, url, { sameDocument: true });
          for (let i = 0; i < 80 && tab.url !== url; i++) await tick(3);
        } else {
          f.chrome.emit(
            'Page.javascriptDialogOpening',
            {
              type: 'confirm',
              message: 'Continue?',
              url,
              frameId: tab.mainFrame.id,
              hasBrowserHandler: true,
            },
            sid,
          );
          f.chrome.emit(
            'Page.javascriptDialogClosed',
            { frameId: tab.mainFrame.id, result: false, userInput: '' },
            sid,
          );
        }
      }
      return { result: { type: 'boolean', value: true } };
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      waitFor: 'none',
      expect: { loadState: 'complete' },
      timeout: 1000,
    });
    const r = reported(res);
    assert.equal(res.isError, undefined, JSON.stringify(r));
    if (mode === 'hashBack') {
      assert.equal(r.url, url);
      assert.equal(r.navigated, true);
    } else {
      assert.equal(r.expectation, 'interrupted');
      assert.equal(r.verification.dialog.message, 'Continue?');
      assert.equal(r.dialog, null);
    }
  }
});

test('Contract C4 & C6: storage_restore never dispatches late localStorage writes after deadline expiry', async (t) => {
  const origin = 'https://ui.invalid';
  for (const edge of ['normal', 'before-world', 'during-world'] as const) {
    const stateDir = await mkdtemp(join(tmpdir(), 'stealthcdp-contract-restore-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const f = await createAgentFixture(t, {
      extensions: ['admin'],
      stateDir,
    });
    await writeState(stateDir, f.principal, 'prefs', {
      version: 2,
      cookies: [],
      origins: [{ origin, localStorage: { theme: 'light' } }],
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.commitNavigation(tab.session.id!, `${origin}/`);
    for (let i = 0; i < 80 && tab.url !== `${origin}/`; i++) await tick(5);

    const gate = deferred();
    let blocked = false;
    let writes = 0;
    const pause = async (name: string) => {
      if (name !== edge) return;
      blocked = true;
      await gate.promise;
    };
    f.chrome.handle('Storage.setCookies', async () => {
      await pause('before-world');
    });
    f.chrome.handle('Page.createIsolatedWorld', async () => {
      await pause('during-world');
      return { executionContextId: 1 };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const arg = p.arguments?.[0]?.value as
        { kind?: string; origin?: string; values?: { theme?: string } } | undefined;
      if (arg?.kind === 'local' && arg.origin === origin && arg.values?.theme === 'light') {
        writes++;
      }
      return { result: { type: 'undefined' } };
    });

    const tempCreatesBefore = f.chrome.commands.filter(
      (c) => c.method === 'Target.createTarget',
    ).length;
    let res;
    let nextWait;
    try {
      res = await f.tool('browser_admin', {
        command: { action: 'storage_restore', tabId, name: 'prefs' },
        timeout: edge === 'normal' ? 900 : 160,
      });
      nextWait = f.tool('browser_wait', { tabId, ms: 2, timeout: 1800 });
      await Promise.race([nextWait, tick(80)]);
    } finally {
      gate.resolve();
    }
    const waitedRes = await nextWait!;
    await tick(100);
    const r = reported(res);
    const waited = reported(waitedRes);
    const tempCreates =
      f.chrome.commands.filter((c) => c.method === 'Target.createTarget').length -
      tempCreatesBefore;
    const ev = `${edge}: ${JSON.stringify({ blocked, writes, tempCreates, r, waited })}`;
    assert.equal(waitedRes.isError, undefined, ev);
    assert.equal(waited.matched, true, ev);
    assert.equal(tempCreates, 0, ev);
    if (edge === 'normal') {
      assert.equal(res.isError, undefined, ev);
      assert.equal(r.restored, 'prefs', ev);
      assert.equal(writes, 1, ev);
    } else {
      assert.equal(blocked, true, ev);
      assert.equal(res.isError, true, ev);
      assert.equal(r.error, 'TimeoutError', ev);
      assert.equal(r.dispatch, 'sent', ev);
      assert.equal(r.retryable, false, ev);
      assert.equal(writes, 0, ev);
    }
  }
});

test('Contract C4 & C6: atomic state file write aborts before rename and notifies commit start', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-contract-save-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const targetPath = join(dir, 'prefs.json');
  await writeFile(targetPath, '{"theme":"initial"}', 'utf8');

  // Pre-aborted writeFileAtomic leaves existing file intact and removes no-op temp files.
  const aborted = new AbortController();
  aborted.abort(new TimeoutError('Writing storage state timed out'));
  let commitStarted = false;
  await assert.rejects(
    writeFileAtomic(targetPath, '{"theme":"stale"}', 0o600, {
      signal: aborted.signal,
      onCommitStart: () => {
        commitStarted = true;
      },
    }),
    TimeoutError,
  );
  assert.equal(commitStarted, false);
  assert.equal(await readFile(targetPath, 'utf8'), '{"theme":"initial"}');
  assert.deepEqual(await readdir(dir), ['prefs.json']);

  // Non-aborted writeState invokes onCommitStart right as rename begins and commits cleanly.
  const stateDir = await mkdtemp(join(tmpdir(), 'stealthcdp-contract-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let commitPromise: Promise<void> | undefined;
  await writeState(
    stateDir,
    'alice',
    'prefs',
    {
      version: 2,
      cookies: [],
      origins: [{ origin: 'https://ui.invalid', localStorage: { theme: 'v1' } }],
    },
    undefined,
    {
      onCommitStart: (commit) => {
        commitPromise = commit;
      },
    },
  );
  assert.ok(commitPromise !== undefined);
  await commitPromise;
  await assert.rejects(
    writeState(
      stateDir,
      'alice',
      'prefs',
      {
        version: 2,
        cookies: [],
        origins: [{ origin: 'https://ui.invalid', localStorage: { theme: 'stale' } }],
      },
      undefined,
      { signal: aborted.signal },
    ),
    TimeoutError,
  );
  const loaded = await readState(stateDir, 'alice', 'prefs');
  assert.equal(loaded.origins[0]?.localStorage.theme, 'v1');
  assert.deepEqual(await readdir(join(stateDir, 'alice')), ['prefs.json']);
});

test('writeFileAtomic retries on EEXIST and preserves foreign staging files; saveAs & screenshot honor abort before commit', async (t) => {
  const dir = await fsPromises.realpath(
    await mkdtemp(join(tmpdir(), 'stealthcdp-contract-atomic-')),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Full-UUID EEXIST collision retries 3 times and never deletes a preexisting foreign staging file.
  const target = join(dir, 'data.json');
  const fixedUuid = crypto.randomUUID();
  const foreignStaging = join(dir, `.stealthcdp-${process.pid}-${fixedUuid}.tmp`);
  await writeFile(foreignStaging, 'other-writer', 'utf8');
  const origUuid = crypto.randomUUID;
  try {
    crypto.randomUUID = () => fixedUuid;
    syncBuiltinESMExports();
    await assert.rejects(writeFileAtomic(target, 'self'), { code: 'EEXIST' });
  } finally {
    crypto.randomUUID = origUuid;
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(foreignStaging, 'utf8'), 'other-writer');
  await rm(foreignStaging, { force: true });

  // 1b. Accepted 219-byte filename succeeds under both overwrite=false and overwrite=true staging.
  const longName = `${'a'.repeat(215)}.txt`;
  for (const overwrite of [false, true]) {
    const savedLong = await saveEvaluateArtifact(
      dir,
      false,
      { type: 'json', value: 'OK' },
      { name: longName, overwrite },
    );
    assert.equal(savedLong.file, longName);
    await rm(savedLong.path, { force: true });
  }

  // 2. Inline saveEvaluateArtifact (both overwrite and non-overwrite) respects abort before commit.
  const existing = join(dir, 'artifact.txt');
  await writeFile(existing, 'ORIGINAL', 'utf8');
  const aborted = new AbortController();
  aborted.abort(new TimeoutError('Save timed out'));
  for (const overwrite of [true, false]) {
    await assert.rejects(
      saveEvaluateArtifact(
        dir,
        false,
        { type: 'json', value: 'NEW' },
        { name: 'artifact.txt', overwrite },
        { signal: aborted.signal },
      ),
      TimeoutError,
    );
  }
  assert.equal(await readFile(existing, 'utf8'), 'ORIGINAL');
  assert.deepEqual(await readdir(dir), ['artifact.txt']);

  // 3. Screenshot saveAs honors ToolExecution deadline: pre-commit timeout stays retryable:true,
  //    while post-commit-start timeout reports retryable:false and holds the queue.
  const f = await createAgentFixture(t, { downloadDir: dir });
  mockLayoutMetrics(f.chrome);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const shotPath = join(dir, 'shot.png');
  await writeFile(shotPath, 'OLD-PNG', 'utf8');
  f.chrome.handle('Page.captureScreenshot', async () => {
    await tick(120);
    return { data: Buffer.from('NEW-PNG').toString('base64') };
  });
  const shotRes = await f.tool('browser_screenshot', {
    tabId,
    saveAs: 'shot.png',
    timeout: 60,
  });
  assert.equal(shotRes.isError, true);
  assert.equal(reported(shotRes).error, 'TimeoutError');
  assert.equal(reported(shotRes).retryable, true);
  await tick(100);
  assert.equal(await readFile(shotPath, 'utf8'), 'OLD-PNG');

  // Post-commit-start rename delay marks retryable:false.
  f.chrome.handle('Page.captureScreenshot', () => ({
    data: Buffer.from('COMMITTED-PNG').toString('base64'),
  }));
  const origRename = fsPromises.rename;
  let delayedCommit: Promise<void> | undefined;
  let releaseDelayedCommit!: () => void;
  const delayedCommitGate = new Promise<void>((resolve) => {
    releaseDelayedCommit = resolve;
  });
  try {
    fsPromises.rename = ((
      from: Parameters<typeof origRename>[0],
      to: Parameters<typeof origRename>[1],
    ) => {
      if (to === shotPath) {
        delayedCommit = delayedCommitGate.then(() => origRename(from, to));
        return delayedCommit;
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    const postCommitRes = await f.tool('browser_screenshot', {
      tabId,
      saveAs: 'shot.png',
      timeout: 300,
    });
    assert.equal(postCommitRes.isError, true);
    assert.equal(reported(postCommitRes).error, 'TimeoutError');
    assert.equal(reported(postCommitRes).retryable, false);
    assert.ok(delayedCommit !== undefined);
    releaseDelayedCommit();
    await delayedCommit;
    assert.equal(await readFile(shotPath, 'utf8'), 'COMMITTED-PNG');
  } finally {
    releaseDelayedCommit();
    fsPromises.rename = origRename;
    syncBuiltinESMExports();
    await delayedCommit;
  }

  // 4. Streamed saveAs bounds rename commit by ToolExecution deadline, releases remote object once,
  //    and reports failedPhase:'save', scriptCompleted:true, retryable:false.
  const ef = await createAgentFixture(t, { downloadDir: dir, extensions: ['evaluate'] });
  const { tabId: evalTabId } = reported(await ef.tool('browser_navigate', { action: 'open' }));
  const streamSize = 12 * 1024 * 1024 + 1;
  let releasedStreamObjects = 0;
  ef.chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'stream-obj-1' },
  }));
  ef.chrome.handle('Runtime.releaseObject', (p) => {
    if (p?.objectId === 'stream-obj-1') releasedStreamObjects++;
  });
  ef.chrome.handle('Runtime.callFunctionOn', (p) => {
    if (String(p.functionDeclaration).includes("this.type === 'stream'")) {
      return {
        result: { type: 'object', value: { type: 'stream', kind: 'blob', size: streamSize } },
      };
    }
    const [start, end] = (p.arguments ?? []).map((a) => Number(a.value));
    return { result: { type: 'string', value: Buffer.alloc(end! - start!, 7).toString('base64') } };
  });
  const streamPath = join(dir, 'stream.bin');
  let streamRename: Promise<void> | undefined;
  let releaseStreamRename!: () => void;
  const streamRenameGate = new Promise<void>((resolve) => {
    releaseStreamRename = resolve;
  });
  try {
    fsPromises.rename = ((
      from: Parameters<typeof origRename>[0],
      to: Parameters<typeof origRename>[1],
    ) => {
      if (to === streamPath) {
        streamRename = streamRenameGate.then(() => origRename(from, to));
        return streamRename;
      }
      return origRename(from, to);
    }) as typeof origRename;
    syncBuiltinESMExports();
    const streamRes = reported(
      await ef.tool('browser_evaluate', {
        tabId: evalTabId,
        script: 'return new Blob([new Uint8Array(12582913)])',
        timeout: 1500,
        saveAs: { name: 'stream.bin', overwrite: true },
      }),
    );
    assert.ok(streamRename !== undefined);
    assert.equal(streamRes.error, 'TimeoutError');
    assert.equal(streamRes.failedPhase, 'save');
    assert.equal(streamRes.scriptCompleted, true);
    assert.equal(streamRes.retryable, false);
    releaseStreamRename();
    await streamRename;
    await tick(20);
    assert.equal(releasedStreamObjects, 1);
  } finally {
    releaseStreamRename();
    fsPromises.rename = origRename;
    syncBuiltinESMExports();
    await streamRename;
  }
});

test('browser_find visible=false includes visible matches uniformly across role and CSS', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  mockSnapshotSurface(f.chrome, () => [makeAxButton('b1', 101, 'Visible')]);
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'el-101' } }));
  f.chrome.handle('DOM.describeNode', (p) => ({
    node: p?.pierce
      ? {
          nodeId: 1,
          backendNodeId: 1,
          nodeType: 9,
          nodeName: '#document',
          localName: '',
          nodeValue: '',
          children: [],
        }
      : {
          nodeId: 101,
          backendNodeId: 101,
          nodeType: 1,
          nodeName: 'BUTTON',
          localName: 'button',
          nodeValue: '',
        },
  }));
  f.chrome.handle('Accessibility.getPartialAXTree', () => ({
    nodes: [makeAxButton('b1', 101, 'Visible')],
  }));
  f.chrome.handle('Runtime.getProperties', () => ({
    result: [
      {
        name: '0',
        value: { type: 'object', objectId: 'el-101' },
        configurable: true,
        enumerable: true,
      },
    ],
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn.includes('document.documentElement||document')) {
      return { result: { type: 'object', objectId: 'doc-1' } };
    }
    if (fn.includes('queryDeepCss')) {
      return { result: { type: 'object', objectId: 'matches-1' } };
    }
    return {
      result: {
        type: 'object',
        value: [
          {
            ok: true,
            value: {
              visible: true,
              enabled: true,
              tag: 'button',
              text: 'Visible',
              inViewport: true,
            },
          },
        ],
      },
    };
  });

  const roleFind = reported(
    await f.tool('browser_find', {
      tabId,
      target: { role: 'button' },
      visible: false,
      enabled: true,
    }),
  );
  const cssFind = reported(
    await f.tool('browser_find', {
      tabId,
      target: { css: 'button' },
      visible: false,
      enabled: true,
    }),
  );
  assert.equal((roleFind.elements as unknown[]).length, 1);
  assert.equal((cssFind.elements as unknown[]).length, 1);
});

test('Whitespace-only role is rejected in batch preflight across click/wait/expect/anyOf with zero input', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  let keysSent = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keysSent++;
  });

  const cases: Array<Record<string, unknown>> = [
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'click', target: { role: '   ' } },
      ],
    },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'wait', target: { role: '\t ' } },
      ],
    },
    {
      steps: [{ action: 'press_key', key: 'Enter' }],
      expect: { target: { role: '  ' } },
    },
    {
      steps: [{ action: 'press_key', key: 'Enter' }],
      expect: { anyOf: [{ url: '*ok*' }, { target: { role: '  ' } }] },
    },
  ];
  for (const args of cases) {
    const res = await f.tool('browser_act', { tabId, waitFor: 'none', ...args });
    const data = reported(res);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.equal(data.error, 'TypeError', JSON.stringify(data));
    assert.equal(data.completedSteps, 0, JSON.stringify(data));
    assert.equal(data.dispatch, undefined, JSON.stringify(data));
  }
  assert.equal(keysSent, 0);
});

test('Snapshot clip timeout, repeated BFCache ref identity, lastSnapshots cap, unknown frameId wait hint, and pure-wait retry parity', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);

  // 1. Viewport clip timeout propagates TimeoutError without polluting lastSnapshots.
  const clipChildId = 'clip-child';
  f.chrome.commitNavigation(tab.session.id!, 'https://fixture.test/clip', {
    frameId: clipChildId,
    parentId: tab.mainFrame.id,
  });
  await tab.session.send('Page.getFrameTree');
  mockSnapshotSurface(f.chrome, () => []);
  const quad = [0, 0, 600, 0, 600, 400, 0, 400];
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: { content: quad, padding: quad, border: quad, margin: quad, width: 600, height: 400 },
  }));
  let ownerCalls = 0;
  f.chrome.handle('DOM.getFrameOwner', async () => {
    if (++ownerCalls === 2) await tick(300);
    return { backendNodeId: 99 };
  });
  const snapRes = await f.tool('browser_snapshot', {
    tabId,
    frameId: clipChildId,
    mode: 'viewport',
    timeout: 120,
  });
  assert.equal(snapRes.isError, true);
  assert.equal(reported(snapRes).error, 'TimeoutError');
  assert.equal(f.session.lastSnapshots.size, 0);

  // 2. Repeated BFCache restoration allocates a fresh live ref instead of aliasing the retired Frame.
  const mainFrameInfo = mkFrame({
    id: tab.mainFrame.id,
    loaderId: 'bf-main',
    url: 'https://fixture.test/',
  });
  const childFrameInfo = mkFrame({
    id: 'bf-child',
    parentId: mainFrameInfo.id,
    loaderId: 'bf-child',
    url: 'https://fixture.test/child',
  });
  f.chrome.handle('Page.getFrameTree', () => ({
    frameTree: { frame: mainFrameInfo, childFrames: [{ frame: childFrameInfo }] },
  }));
  const restoreOnce = async () => {
    f.chrome.emit(
      'Page.frameNavigated',
      { frame: { ...mainFrameInfo, loaderId: 'away' }, type: 'Navigation' },
      tab.session.id,
    );
    f.chrome.emit(
      'Page.frameNavigated',
      { frame: mainFrameInfo, type: 'BackForwardCacheRestore' },
      tab.session.id,
    );
    await tab.session.send('Page.getFrameTree');
    for (let i = 0; i < 60 && !tab.frames.some((fr) => fr.id === childFrameInfo.id); i++) {
      await tick(5);
    }
    const frame = tab.frames.find((fr) => fr.id === childFrameInfo.id)!;
    return {
      frame,
      ref: f.session.addRef(new Element(frame, 445, frame.generation, frame.session)),
    };
  };
  const first = await restoreOnce();
  const second = await restoreOnce();
  assert.notEqual(first.frame, second.frame);
  assert.notEqual(first.ref, second.ref);
  assert.equal(first.frame.detached, true);
  f.session.lookupRef(tabId, second.ref).element.assertValid();

  // 3. McpRegistry bounds snapshotHistory at 32 and lastSnapshots at 64 entries.
  const reg = new McpRegistry();
  for (let limit = 1; limit <= 80; limit++) {
    reg.recordSnapshot(reg.snapshotCacheKey('t', 'f', { limit }), {} as never);
  }
  assert.equal(reg.lookupSnapshot('s1', reg.snapshotCacheKey('t', 'f', { limit: 1 })), undefined);
  assert.equal(reg.lookupSnapshot('s48', reg.snapshotCacheKey('t', 'f', { limit: 48 })), undefined);
  assert.notEqual(
    reg.lookupSnapshot('s49', reg.snapshotCacheKey('t', 'f', { limit: 49 })),
    undefined,
  );
  assert.equal(reg.lastSnapshots.size, 64);

  // 4. Unknown frameId in browser_wait times out with frame: { name } migration hint,
  //    while modalGone still does not falsely succeed for a never-seen frameId.
  const waitHint = reported(
    await f.tool('browser_wait', {
      tabId,
      condition: { frameId: 'legacy_iframe_name', url: '*' },
      timeout: 100,
    }),
  );
  assert.equal(waitHint.error, 'TimeoutError');
  assert.match(String(waitHint.message), /frame: \{ name \}/);
  const modalGoneUnseen = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 5 }],
      waitFor: 'none',
      expect: { frameId: 'legacy_iframe_name', modalGone: true },
      timeout: 100,
    }),
  );
  assert.equal(modalGoneUnseen.error, 'TimeoutError');
  assert.match(String(modalGoneUnseen.message), /frame: \{ name \}/);

  // 5. Pure-wait batch timeout retry classification agrees between waitFor:"load" and expect.
  const postLoad = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 5 }],
      waitFor: 'load',
      timeout: 100,
    }),
  );
  const expectMiss = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 5 }],
      waitFor: 'none',
      expect: { url: '*never-here*' },
      timeout: 100,
    }),
  );
  assert.equal(postLoad.error, 'TimeoutError');
  assert.equal(expectMiss.error, 'TimeoutError');
  assert.equal(postLoad.dispatch, undefined);
  assert.equal(expectMiss.dispatch, undefined);
  assert.equal(postLoad.retryable, true);
  assert.equal(expectMiss.retryable, true);
});

test('browser_act preserves prior navigationBaseline across skipped optional step and degrades deferred opener snapshot timeout to snapshotError', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);

  // 1. Step 0 commits a navigation on press_key; Step 1 is an optional dynamic click whose target
  //    is absent (skipped); Step 2 waits for newDocument:true and must still see Step 0's baseline.
  f.chrome.handle('Page.bringToFront', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.releaseObjectGroup', () => undefined);
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn.includes('document.documentElement||document')) {
      return { result: { type: 'object', objectId: 'doc-1' } };
    }
    if (fn.includes('queryDeepCss')) {
      return { result: { type: 'object', objectId: 'empty-matches' } };
    }
    return { result: { type: 'object', value: [] } };
  });
  f.chrome.handle('Runtime.getProperties', () => ({ result: [] }));
  let navCommitted = false;
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (!navCommitted && p?.type === 'keyUp') {
      navCommitted = true;
      setTimeout(() => {
        f.chrome.commitNavigation(tab.session.id!, 'https://fixture.test/after-enter');
      }, 25).unref();
    }
  });

  const optNavRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'click', target: { css: '#never-exists' }, optional: true },
      { action: 'wait', newDocument: true },
    ],
    waitFor: 'none',
    timeout: 1500,
  });
  const optNavData = reported(optNavRes);
  assert.equal(optNavRes.isError, undefined, JSON.stringify(optNavData));
  assert.equal(optNavData.completedSteps, 2);
  assert.equal(optNavData.skippedSteps, 1);
  assert.equal(
    (optNavData.stepResults as Array<{ skipped?: boolean; reason?: string }>)[1]?.skipped,
    true,
  );

  // 2. When a popup tab closes during browser_act and deadline expires before scheduling the
  //    deferred opener snapshot, opActSteps returns completed payload + non-fatal snapshotError.
  const openerTab = tab;
  const { tabId: popupAlias } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const popupTab = f.session.tab(popupAlias);
  f.chrome.emit('Target.targetInfoChanged', {
    targetInfo: {
      targetId: popupTab.id,
      type: 'page',
      title: 'Popup',
      url: 'about:blank',
      attached: true,
      canAccessOpener: false,
      openerId: openerTab.id,
    },
  });
  await tick(10);
  assert.equal(f.session.openerTab(popupTab), openerTab);

  const { opActSteps, prepareBatch } = await import('../../src/runtime/ops/index.ts');
  const prepared = prepareBatch([{ action: 'press_key', key: 'Escape' }], { snapshot: true });
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;

  const ac = new AbortController();
  const exec = new ToolExecution({ timeout: 2000, signal: ac.signal, label: 'Popup act' });
  t.after(() => exec.dispose());
  let popupClosed = false;
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p?.type === 'keyUp') {
      setTimeout(() => {
        popupClosed = true;
        f.chrome.emit('Target.detachedFromTarget', {
          sessionId: popupTab.session.id!,
          targetId: popupTab.id,
        });
      }, 15).unref();
    }
  });
  // Force remainingMs() to report deadline expiry right after popup closes (when budgeting opener snapshot).
  const origRemainingMs = exec.remainingMs.bind(exec);
  exec.remainingMs = (sig?: AbortSignal) => {
    if (popupClosed) throw new TimeoutError('Popup act timed out');
    return origRemainingMs(sig);
  };
  let deferredCalled = false;
  const opsCtx = {
    session: f.session,
    principal: 'test',
    guardAction: async () => undefined,
    canCapture: false,
    defaultIncludeBoxes: false,
    limit: 30_000,
    defaultToolTimeout: 5_000,
    chunkedToolTimeout: 10_000,
    effectiveReadOnly: false,
  };
  const closeActRes = await opActSteps(
    opsCtx,
    {
      tabId: popupAlias,
      steps: [{ action: 'press_key', key: 'Escape' }],
      waitFor: 'auto',
      prepared: prepared.batch,
      timeout: 2000,
      onDeferredOpenerSnapshot: () => {
        deferredCalled = true;
      },
    },
    ac.signal,
    exec,
  );
  assert.equal(closeActRes.isError, false, JSON.stringify(closeActRes));
  assert.equal(deferredCalled, false);
  assert.equal(closeActRes.data?.completedSteps, 1);
  assert.equal(closeActRes.data?.tabClosed, true);
  assert.match(String(closeActRes.data?.snapshotError ?? ''), /timed out/i);
});
