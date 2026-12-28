import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { parseServerArgs } from '../../src/daemon/server-args.ts';
import { Browser } from '../../src/browser/browser.ts';
import { DisconnectedError, TimeoutError } from '../../src/errors.ts';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import { BrowserPool } from '../../src/runtime/pool.ts';
import {
  BrowserScheduler,
  DEFAULT_MAX_CONCURRENT_TABS,
  LifecycleBarrier,
  WaitBudget,
} from '../../src/runtime/scheduler.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { TabLifecycleTracker } from '../../src/runtime/tab-lifecycle.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  createAgentFixture,
  layoutMetrics,
  makeAxButton,
  makeLayoutSnapshot,
  reported,
} from '../fixtures/mcp-scripted.ts';

const free = new AbortController().signal;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('LifecycleBarrier is writer-preferring, lets interrupts bypass waiting writers, and blocks interrupts during active destruction', async () => {
  const barrier = new LifecycleBarrier();
  const events: string[] = [];

  // Reader 1 holds the barrier (e.g. tab action blocked on JS dialog).
  const releaseReader1 = await barrier.acquireRead(free);

  // Destructive writer requests write lock (must wait for reader 1).
  const writerPromise = barrier.acquireWrite(free, { blockInterrupts: true }).then((release) => {
    events.push('writer-acquired');
    return release;
  });

  // Incoming normal readers must queue behind the waiting writer (no writer starvation!).
  const reader2Promise = barrier.acquireRead(free).then((release) => {
    events.push('reader2-acquired');
    return release;
  });

  await tick();
  assert.equal(events.length, 0);

  // Interrupt MUST bypass the waiting destructive writer to unblock reader 1!
  const releaseInterrupt = await barrier.acquireInterrupt(free);
  events.push('interrupt-acquired');
  assert.deepEqual(events, ['interrupt-acquired']);

  // Releasing reader 1 alone must NOT start the destructive writer while interrupt is still active.
  releaseReader1();
  await tick();
  assert.deepEqual(events, ['interrupt-acquired']);

  // Once interrupt finishes, destructive writer acquires BEFORE reader 2!
  releaseInterrupt();
  const releaseWriter = await writerPromise;
  assert.deepEqual(events, ['interrupt-acquired', 'writer-acquired']);

  // While destructive writer is actively destroying resources, a new interrupt MUST wait.
  let lateInterruptEntered = false;
  const lateInterruptPromise = barrier.acquireInterrupt(free).then((release) => {
    lateInterruptEntered = true;
    events.push('late-interrupt-acquired');
    return release;
  });
  await tick();
  assert.equal(lateInterruptEntered, false);

  // Once destructive writer finishes, both waiting interrupt and reader 2 proceed.
  releaseWriter();
  const [releaseLateInt, releaseReader2] = await Promise.all([
    lateInterruptPromise,
    reader2Promise,
  ]);
  releaseLateInt();
  releaseReader2();
  assert.equal(events.indexOf('writer-acquired') < events.indexOf('reader2-acquired'), true);
  assert.equal(events.indexOf('writer-acquired') < events.indexOf('late-interrupt-acquired'), true);
});

test('BrowserScheduler enforces FIFO per tab, concurrency cap without queued-tab starvation, retirement, cancellation, and operation-scoped hold', async () => {
  const scheduler = new BrowserScheduler({ maxConcurrentTabs: 2, queueLimit: 8 });
  const order: string[] = [];

  // 1. Same-tab ops run strictly FIFO and queued same-tab ops do NOT consume extra concurrency permits.
  const gateA1 = deferred<void>();
  const gateB1 = deferred<void>();
  let b1Started = false;

  const a1 = scheduler.runOnTab('tabA', free, async () => {
    order.push('A1-start');
    await gateA1.promise;
    order.push('A1-end');
    return 'A1';
  });
  const a2 = scheduler.runOnTab('tabA', free, async () => {
    order.push('A2');
    return 'A2';
  });
  const a3 = scheduler.runOnTab('tabA', free, async () => {
    order.push('A3');
    return 'A3';
  });
  const b1 = scheduler.runOnTab('tabB', free, async () => {
    b1Started = true;
    order.push('B1-start');
    await gateB1.promise;
    order.push('B1-end');
    return 'B1';
  });

  await tick();
  assert.equal(b1Started, true, 'queued ops on tabA must not consume permits needed by tabB');
  assert.equal(scheduler.activeTabs, 2);

  // 2. When concurrency permits are exhausted (2/2), tabC waits and can cancel cleanly, then tabD succeeds.
  const cancelC = new AbortController();
  const c1 = scheduler.runOnTab('tabC', cancelC.signal, async () => 'C1');
  await tick();
  cancelC.abort(new Error('cancelled-C'));
  await assert.rejects(() => c1, /cancelled-C/);

  gateB1.resolve();
  await b1;
  const d1 = await scheduler.runOnTab('tabD', free, async () => 'D1');
  assert.equal(d1, 'D1');

  // 3. Retiring tabA immediately rejects waiting a2 & a3 without waiting for a1.
  scheduler.retireTab('tabA', new DisconnectedError('Tab A closed'));
  await assert.rejects(() => a2, /Tab A closed/);
  await assert.rejects(() => a3, /Tab A closed/);
  gateA1.resolve();
  assert.equal(await a1, 'A1');
  assert.equal(scheduler.trackedTabQueues, 0);

  // 4. Operation-scoped hold keeps only tabX locked while tabY runs freely, and blocks exclusive barrier until hold finishes.
  const cleanupGate = deferred<void>();
  const holdEvents: string[] = [];
  await scheduler.runOnTab('tabX', free, async (op) => {
    op.hold(cleanupGate.promise);
    holdEvents.push('X1-returned');
  });
  assert.deepEqual(holdEvents, ['X1-returned']);

  const x2 = scheduler.runOnTab('tabX', free, async () => {
    holdEvents.push('X2-ran');
  });
  const y1 = scheduler.runOnTab('tabY', free, async () => {
    holdEvents.push('Y1-ran');
  });
  await y1;
  assert.deepEqual(holdEvents, ['X1-returned', 'Y1-ran']);

  const exclusiveOp = scheduler.runExclusive(free, async () => {
    holdEvents.push('exclusive-ran');
  });
  await tick();
  assert.deepEqual(holdEvents, ['X1-returned', 'Y1-ran']);

  cleanupGate.resolve();
  await Promise.all([x2, exclusiveOp]);
  assert.ok(holdEvents.includes('X2-ran'));
  assert.ok(holdEvents.includes('exclusive-ran'));

  // 5. Global WaitBudget bounds aggregate waiting across multiple tabs.
  const small = new BrowserScheduler({ maxConcurrentTabs: 1, queueLimit: 2 });
  const hold1 = deferred<void>();
  const r1 = small.runOnTab('t1', free, () => hold1.promise);
  const r2 = small.runOnTab('t2', free, async () => 't2');
  const r3 = small.runOnTab('t3', free, async () => 't3');
  await tick();
  await assert.rejects(
    () => small.runOnTab('t4', free, async () => 't4'),
    /Operation queue limit reached/,
  );
  hold1.resolve();
  await Promise.all([r1, r2, r3]);

  // 6. WaitBudget sanity check on invalid limits.
  assert.throws(() => new WaitBudget(0), RangeError);
  assert.equal(DEFAULT_MAX_CONCURRENT_TABS, 4);
});

test('MCP executes distinct tabs concurrently, serializes same-tab FIFO & browser_act batches, and enforces maxConcurrentTabs=1', async (t) => {
  // 1. Overlapping slow navigations on distinct tabs (default maxConcurrentTabs=4).
  const f = await createAgentFixture(t);
  const { tabId: tabA } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: tabB } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const navEvents: string[] = [];
  const navGates = new Map<string, ReturnType<typeof deferred<void>>>();
  let inFlightNavs = 0;
  let maxParallelNavs = 0;

  f.chrome.handle('Page.navigate', async (params, command) => {
    const url = String((params as { url?: string } | undefined)?.url ?? '');
    inFlightNavs++;
    maxParallelNavs = Math.max(maxParallelNavs, inFlightNavs);
    navEvents.push(`start:${url}`);
    const gate = deferred<void>();
    navGates.set(url, gate);
    try {
      await gate.promise;
    } finally {
      inFlightNavs--;
    }
    navEvents.push(`end:${url}`);
    return f.chrome.commitNavigation(command.sessionId!, url);
  });

  const navA = f.tool('browser_navigate', {
    action: 'goto',
    tabId: tabA,
    url: 'https://example.test/a',
  });
  const navB = f.tool('browser_navigate', {
    action: 'goto',
    tabId: tabB,
    url: 'https://example.test/b',
  });

  // Wait until BOTH navigations are simultaneously in flight (proving true cross-tab overlap!).
  for (let i = 0; i < 60 && navGates.size < 2; i++) await sleep(5);
  assert.equal(maxParallelNavs, 2, `expected concurrent navigations, saw ${navEvents.join(', ')}`);
  navGates.get('https://example.test/b')!.resolve();
  navGates.get('https://example.test/a')!.resolve();
  const [resA, resB] = await Promise.all([navA, navB]);
  assert.equal(resA.isError, undefined, JSON.stringify(resA.content));
  assert.equal(resB.isError, undefined, JSON.stringify(resB.content));

  // 2. Same-tab sequential FIFO and atomic browser_act batch (no interleaving between steps).
  const batchTrace: string[] = [];
  f.chrome.handle('Page.navigate', (params, command) => {
    const url = String((params as { url?: string } | undefined)?.url ?? '');
    batchTrace.push(`nav:${url}`);
    return f.chrome.commitNavigation(command.sessionId!, url);
  });
  f.chrome.handle('Input.dispatchKeyEvent', (params) => {
    const p = params as { type?: string; key?: string };
    if (p.type === 'keyDown' || p.type === 'rawKeyDown') batchTrace.push(`key:${p.key}`);
  });

  const actPromise = f.tool('browser_act', {
    tabId: tabA,
    steps: [
      { action: 'press_key', key: 'a' },
      { action: 'wait', ms: 40 },
      { action: 'press_key', key: 'b' },
    ],
    waitFor: 'none',
  });
  const queuedNavA = f.tool('browser_navigate', {
    action: 'goto',
    tabId: tabA,
    url: 'https://example.test/after-batch',
  });
  const [actRes, afterBatchRes] = await Promise.all([actPromise, queuedNavA]);
  assert.equal(actRes.isError, undefined, JSON.stringify(actRes.content));
  assert.equal(afterBatchRes.isError, undefined, JSON.stringify(afterBatchRes.content));
  assert.deepEqual(batchTrace, ['key:a', 'key:b', 'nav:https://example.test/after-batch']);

  // 3. maxConcurrentTabs: 1 restores single-tab serial execution across distinct tabs.
  const serial = await createAgentFixture(t, { maxConcurrentTabs: 1 });
  const { tabId: sTab1 } = reported(await serial.tool('browser_navigate', { action: 'open' }));
  const { tabId: sTab2 } = reported(await serial.tool('browser_navigate', { action: 'open' }));
  let serialActive = 0;
  let serialMax = 0;
  serial.chrome.handle('Page.navigate', async (params, command) => {
    serialActive++;
    serialMax = Math.max(serialMax, serialActive);
    await sleep(35);
    serialActive--;
    const url = String((params as { url?: string } | undefined)?.url ?? '');
    return serial.chrome.commitNavigation(command.sessionId!, url);
  });
  await Promise.all([
    serial.tool('browser_navigate', {
      action: 'goto',
      tabId: sTab1,
      url: 'https://example.test/1',
    }),
    serial.tool('browser_navigate', {
      action: 'goto',
      tabId: sTab2,
      url: 'https://example.test/2',
    }),
  ]);
  assert.equal(serialMax, 1, 'maxConcurrentTabs=1 must serialize distinct tab operations');
});

test('Tab A input runs concurrently with Tab B navigation, while Tab A and Tab B inputs serialize via InputCoordinator, and foreground open respects input lock', async (t) => {
  const f = await createAgentFixture(t, { inputPolicy: { mode: 'instant' } });
  const { tabId: tabA } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: tabB } = reported(await f.tool('browser_navigate', { action: 'open' }));
  f.chrome.handleNavigation();

  const inputGate = deferred<void>();
  let navFinishedWhileInputBlocked = false;
  let bgOpenFinishedWhileInputBlocked = false;
  let fgCreateAttemptedWhileInputBlocked = false;
  let inputInFlight = false;
  const inputOrder: string[] = [];

  f.chrome.handle('Input.dispatchKeyEvent', async (params) => {
    const p = params as { type?: string; key?: string };
    if ((p.type === 'keyDown' || p.type === 'rawKeyDown') && p.key === 'x') {
      inputInFlight = true;
      inputOrder.push('start:x');
      await inputGate.promise;
      inputOrder.push('end:x');
      inputInFlight = false;
    } else if (p.type === 'keyDown' || p.type === 'rawKeyDown') {
      inputOrder.push(`key:${p.key}`);
    }
  });

  const origCreateTarget = f.chrome.handle('Target.createTarget', (params) => {
    const p = params as { background?: boolean };
    if (!p.background && inputInFlight) fgCreateAttemptedWhileInputBlocked = true;
    const targetId = f.chrome.addPage({ url: 'about:blank' });
    return { targetId };
  });
  void origCreateTarget;

  // Start slow input on Tab A.
  const actA = f.tool('browser_act', {
    tabId: tabA,
    steps: [{ action: 'press_key', key: 'x' }],
    waitFor: 'none',
  });
  for (let i = 0; i < 60 && !inputInFlight; i++) await sleep(5);
  assert.equal(inputInFlight, true);

  // 1. Tab B navigation completes IN PARALLEL while Tab A holds InputCoordinator.
  const navBRes = await f.tool('browser_navigate', {
    action: 'goto',
    tabId: tabB,
    url: 'https://example.test/parallel-nav',
  });
  assert.equal(navBRes.isError, undefined, JSON.stringify(navBRes.content));
  navFinishedWhileInputBlocked = inputInFlight;
  assert.equal(navFinishedWhileInputBlocked, true);

  // 2. Background open completes IN PARALLEL without waiting on InputCoordinator.
  const bgOpenRes = await f.tool('browser_navigate', {
    action: 'open',
    background: true,
    url: 'https://example.test/bg',
  });
  assert.equal(bgOpenRes.isError, undefined, JSON.stringify(bgOpenRes.content));
  bgOpenFinishedWhileInputBlocked = inputInFlight;
  assert.equal(bgOpenFinishedWhileInputBlocked, true);

  // 3. Tab B input AND foreground open wait for Tab A's input to complete before executing.
  const actB = f.tool('browser_act', {
    tabId: tabB,
    steps: [{ action: 'press_key', key: 'y' }],
    waitFor: 'none',
  });
  const fgOpen = f.tool('browser_navigate', {
    action: 'open',
    url: 'https://example.test/fg',
  });
  await sleep(25);
  assert.deepEqual(inputOrder, ['start:x']);
  assert.equal(fgCreateAttemptedWhileInputBlocked, false);

  inputGate.resolve();
  const [actARes, actBRes, fgOpenRes] = await Promise.all([actA, actB, fgOpen]);
  assert.equal(actARes.isError, undefined);
  assert.equal(actBRes.isError, undefined);
  assert.equal(fgOpenRes.isError, undefined);
  assert.deepEqual(inputOrder, ['start:x', 'end:x', 'key:y']);
  assert.equal(fgCreateAttemptedWhileInputBlocked, false);
});

test('many concurrent open calls obey maxConcurrentTabs, claim new tabs synchronously, and enforce global queueLimit', async (t) => {
  const f = await createAgentFixture(t, { maxConcurrentTabs: 3, queueLimit: 8 });
  let inFlightOpens = 0;
  let maxConcurrentOpens = 0;
  const openNavGates: Array<ReturnType<typeof deferred<void>>> = [];

  f.chrome.handle('Page.navigate', async (params, command) => {
    const url = String((params as { url?: string } | undefined)?.url ?? '');
    inFlightOpens++;
    maxConcurrentOpens = Math.max(maxConcurrentOpens, inFlightOpens);
    const gate = deferred<void>();
    openNavGates.push(gate);
    try {
      await gate.promise;
    } finally {
      inFlightOpens--;
    }
    return f.chrome.commitNavigation(command.sessionId!, url);
  });

  // Launch 6 concurrent background opens under maxConcurrentTabs=3.
  const opens = Array.from({ length: 6 }, (_, i) =>
    f.tool('browser_navigate', {
      action: 'open',
      background: true,
      url: `https://example.test/page-${i}`,
    }),
  );

  // Wait for first wave of 3 opens to hit Page.navigate.
  for (let i = 0; i < 60 && openNavGates.length < 3; i++) await sleep(5);
  await sleep(25);
  assert.equal(maxConcurrentOpens, 3, 'concurrent opens must not exceed maxConcurrentTabs');

  // While open #0 is still navigating its newly created tab, verify a request targeting that
  // newly discovered tab queues BEHIND open #0 instead of racing mid-navigation!
  const tabsNow = reported(await f.tool('browser_tabs', {})).tabs as Array<{ tabId: string }>;
  const claimedTabId = tabsNow[0]!.tabId;
  let waitFinishedBeforeOpen = false;
  let open0Done = false;
  const waitOnNewTab = f.tool('browser_wait', { tabId: claimedTabId, ms: 1 }).then((r) => {
    if (!open0Done) waitFinishedBeforeOpen = true;
    return r;
  });
  await sleep(20);
  assert.equal(waitFinishedBeforeOpen, false, 'new tab must remain claimed while open is running');

  // Release wave 1, then wave 2.
  const wave1 = openNavGates.splice(0, 3);
  void opens[0]!.then(() => {
    open0Done = true;
  });
  for (const g of wave1) g.resolve();
  for (let i = 0; i < 60 && openNavGates.length < 3; i++) await sleep(5);
  assert.equal(maxConcurrentOpens, 3);
  for (const g of openNavGates.splice(0)) g.resolve();

  const results = await Promise.all([...opens, waitOnNewTab]);
  for (const r of results) assert.equal(r.isError, undefined, JSON.stringify(r.content));
});

test('newTabs and expect.newTab isolate openerId under concurrency and refuse ambiguous no-opener tabs even after a competing op finishes early', async (t) => {
  const f = await createAgentFixture(t, { exposeExistingTabs: true });
  const { tabId: tabA } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: tabB } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTabA = f.session.resolveTabId(tabA);
  const rawTabB = f.session.resolveTabId(tabB);

  const gateA = deferred<void>();
  const gateB = deferred<void>();
  let mode: 'withOpener' | 'competingNoOpener' | 'soloNoOpener' = 'withOpener';

  const targetIdForSession = (sessionId?: string) =>
    f.session.tabs().find((tab) => tab.session.id === sessionId)?.id;

  f.chrome.handle('Input.dispatchKeyEvent', async (params, command) => {
    const p = params as { type?: string; key?: string };
    if (p.type !== 'keyDown' && p.type !== 'rawKeyDown') return;
    const tid = targetIdForSession(command.sessionId);
    if (mode === 'withOpener') {
      if (tid === rawTabA) {
        f.chrome.addPage({ url: 'https://example.test/from-A', openerId: rawTabA });
        await gateA.promise;
      } else if (tid === rawTabB) {
        f.chrome.addPage({ url: 'https://example.test/from-B', openerId: rawTabB });
        await gateB.promise;
      }
    } else if (mode === 'competingNoOpener') {
      if (tid === rawTabA) {
        await gateA.promise;
      } else if (tid === rawTabB) {
        // Tab B opens a rel="noopener" tab (no openerId) and finishes BEFORE Tab A checks newTabs!
        f.chrome.addPage({ url: 'https://example.test/noopener-from-B' });
      }
    } else if (mode === 'soloNoOpener' && tid === rawTabA) {
      f.chrome.addPage({ url: 'https://example.test/solo-noopener' });
    }
  });

  // 1. Concurrent Tab A & Tab B each open a tab WITH openerId -> exact attribution, zero cross-talk.
  // Use instant key triggers staggered slightly so InputCoordinator executes both while both batches overlap.
  const batchA = f.tool('browser_act', {
    tabId: tabA,
    steps: [
      { action: 'press_key', key: 'a' },
      { action: 'wait', ms: 30 },
    ],
    expect: { newTab: true },
    waitFor: 'none',
  });
  const batchB = f.tool('browser_act', {
    tabId: tabB,
    steps: [
      { action: 'press_key', key: 'b' },
      { action: 'wait', ms: 30 },
    ],
    expect: { newTab: true },
    waitFor: 'none',
  });
  await sleep(15);
  gateA.resolve();
  gateB.resolve();
  const [resA, resB] = await Promise.all([batchA, batchB]);
  assert.equal(resA.isError, undefined, JSON.stringify(resA.content));
  assert.equal(resB.isError, undefined, JSON.stringify(resB.content));
  const repA = reported(resA);
  const repB = reported(resB);
  assert.equal((repA.newTab as { url: string }).url, 'https://example.test/from-A');
  assert.equal((repB.newTab as { url: string }).url, 'https://example.test/from-B');
  assert.deepEqual(
    (repA.newTabs as Array<{ url: string }>).map((x) => x.url),
    ['https://example.test/from-A'],
  );
  assert.deepEqual(
    (repB.newTabs as Array<{ url: string }>).map((x) => x.url),
    ['https://example.test/from-B'],
  );

  // 2. Competing op (Tab B) opens a no-opener tab and finishes EARLY before Tab A checks newTabs / expect.newTab.
  // Tab A MUST NOT falsely claim Tab B's no-opener tab!
  mode = 'competingNoOpener';
  const waitA = deferred<void>();
  f.chrome.handle('Input.dispatchKeyEvent', async (params, command) => {
    const p = params as { type?: string; key?: string };
    if (p.type !== 'keyDown' && p.type !== 'rawKeyDown') return;
    const tid = targetIdForSession(command.sessionId);
    if (tid === rawTabB) {
      f.chrome.addPage({ url: 'https://example.test/noopener-from-B' });
    }
  });
  // Start Tab A batch (holds observation window via wait step), run & finish Tab B during Tab A's window.
  const tabACompeting = f.tool('browser_act', {
    tabId: tabA,
    steps: [{ action: 'wait', ms: 80 }],
    expect: { newTab: true },
    timeout: 180,
    waitFor: 'none',
  });
  await sleep(15);
  const tabBRes = await f.tool('browser_act', {
    tabId: tabB,
    steps: [{ action: 'press_key', key: 'b' }],
    waitFor: 'none',
  });
  assert.equal(tabBRes.isError, undefined);
  // Confirm the no-opener tab IS genuinely attached in session.tabs() (non-vacuous competition test!).
  for (
    let i = 0;
    i < 40 && !f.session.tabs().some((tab) => tab.url === 'https://example.test/noopener-from-B');
    i++
  ) {
    await sleep(5);
  }
  assert.ok(
    f.session.tabs().some((tab) => tab.url === 'https://example.test/noopener-from-B'),
    'no-opener tab must be attached in session.tabs() to prove competition filtering',
  );
  // Tab B is ALREADY finished while Tab A is still running!
  const tabARes = await tabACompeting;
  assert.equal(tabARes.isError, true, 'Tab A must not match Tab B no-opener tab after competition');
  assert.equal(reported(tabARes).expectation, 'timeout');
  assert.deepEqual(reported(tabARes).newTabs ?? [], []);
  waitA.resolve();

  // 3. Control: solo non-competing operation on Tab A still matches a no-opener tab cleanly.
  mode = 'soloNoOpener';
  f.chrome.handle('Input.dispatchKeyEvent', (params, command) => {
    const p = params as { type?: string; key?: string };
    if (
      (p.type === 'keyDown' || p.type === 'rawKeyDown') &&
      targetIdForSession(command.sessionId) === rawTabA
    ) {
      f.chrome.addPage({ url: 'https://example.test/solo-noopener' });
    }
  });
  const soloRes = await f.tool('browser_act', {
    tabId: tabA,
    steps: [{ action: 'press_key', key: 'a' }],
    expect: { newTab: true },
    waitFor: 'none',
  });
  assert.equal(soloRes.isError, undefined, JSON.stringify(soloRes.content));
  assert.equal(
    (reported(soloRes).newTab as { url: string }).url,
    'https://example.test/solo-noopener',
  );
});

test('active binds targetId once at scheduling time without drifting on focus change, and rejects if target closes while queued', async (t) => {
  const f = await createAgentFixture(t, { extensions: ['evaluate'] });
  const { tabId: tab1 } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: tab2 } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const raw1 = f.session.resolveTabId(tab1);
  const raw2 = f.session.resolveTabId(tab2);
  let activeFocus = raw1;

  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1000, 800, 1200));
  f.chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [makeAxButton('1', 1, 'Go')] }));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([raw1, raw2], [[1], [1]]),
  );
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.evaluate', (params, command) => {
    const expr = String((params as { expression?: string } | undefined)?.expression ?? '');
    const tid = f.session.tabs().find((tab) => tab.session.id === command.sessionId)?.id;
    if (expr.includes('hasFocus')) {
      return {
        result: {
          type: 'object',
          value: {
            visible: tid === activeFocus,
            focused: tid === activeFocus,
            readyState: 'complete',
          },
        },
      };
    }
    return { result: { type: 'string', value: tid } };
  });

  // Occupy tab1 with a 100ms wait.
  const blocker = f.tool('browser_wait', { tabId: tab1, ms: 100 });
  await sleep(10);

  // Enqueue a snapshot targeting "active" (which resolves to tab1 right now).
  const activeSnap = f.tool('browser_snapshot', { tabId: 'active' });
  await sleep(15);

  // Switch focus to tab2 WHILE activeSnap is still queued behind blocker on tab1!
  activeFocus = raw2;

  const [, snapRes] = await Promise.all([blocker, activeSnap]);
  assert.equal(snapRes.isError, undefined, JSON.stringify(snapRes.content));
  assert.equal(
    reported(snapRes).tabId,
    tab1,
    'active request must stay bound to original tab1 despite focus moving to tab2',
  );

  // Now queue a wait on tab2 behind a blocker, then close tab2 -> queued op must fail cleanly without drifting to tab1!
  const holdTab2 = deferred<void>();
  f.chrome.handle('Page.navigate', async () => {
    await holdTab2.promise;
    return { frameId: raw2, loaderId: 'l2' };
  });
  const blockTab2 = f.tool('browser_navigate', {
    action: 'goto',
    tabId: tab2,
    url: 'https://example.test/hang',
  });
  await sleep(15);
  const queuedOnTab2 = f.tool('browser_snapshot', { tabId: tab2 });
  await sleep(15);
  f.chrome.destroyTarget(raw2);
  holdTab2.resolve();
  const [, closedQueuedRes] = await Promise.all([blockTab2, queuedOnTab2]);
  assert.equal(closedQueuedRes.isError, true);
  assert.equal(reported(closedQueuedRes).error, 'DisconnectedError');
});

test('shared browser multi-lease concurrency isolates identical t1 aliases and single-lease release does not block healthy sibling leases', async (t) => {
  await using chrome = await ScriptedChrome.start();
  chrome.handleNavigation();
  t.mock.method(Browser, 'launch', async () => Browser.connect({ endpoint: chrome.endpoint }));

  const manager = new BrowserSessionManager({
    maxBrowsers: 1,
    contextsPerBrowser: 4,
    maxConcurrentTabs: 4,
  });
  t.after(() => manager.close());

  const leaseA = manager.create('alice', 'leaseA');
  const leaseB = manager.create('bob', 'leaseB');

  const connectClient = async (leaseId: string, principal: string) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createBrowserMcpServer({}, { manager, principal, leaseId });
    const client = new Client({ name: `client-${principal}`, version: '1.0.0' });
    t.after(async () => {
      await client.close();
      await server.close();
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  };

  const clientA = await connectClient(leaseA.id, 'alice');
  const clientB = await connectClient(leaseB.id, 'bob');

  const openA = (await clientA.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/a' },
  })) as CallToolResult;
  const openB = (await clientB.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/b' },
  })) as CallToolResult;
  assert.equal(reported(openA).tabId, 't1');
  assert.equal(reported(openB).tabId, 't1');
  assert.equal(manager.stats().browsers, 1, 'both leases share one browser instance');

  // Both leases use alias "t1" concurrently -> mapped to distinct CDP targetIds and run in parallel!
  let parallelCount = 0;
  let maxParallel = 0;
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  chrome.handle('Page.navigate', async (params, command) => {
    parallelCount++;
    maxParallel = Math.max(maxParallel, parallelCount);
    const gate = deferred<void>();
    gates.push(gate);
    try {
      await gate.promise;
    } finally {
      parallelCount--;
    }
    const url = String((params as { url?: string } | undefined)?.url ?? '');
    return chrome.commitNavigation(command.sessionId!, url);
  });

  const navA = clientA.callTool({
    name: 'browser_navigate',
    arguments: { action: 'goto', tabId: 't1', url: 'https://example.test/a2' },
  });
  const navB = clientB.callTool({
    name: 'browser_navigate',
    arguments: { action: 'goto', tabId: 't1', url: 'https://example.test/b2' },
  });
  for (let i = 0; i < 60 && gates.length < 2; i++) await sleep(5);
  assert.equal(maxParallel, 2, 'shared-browser leases with same alias t1 must run in parallel');
  for (const g of gates) g.resolve();
  await Promise.all([navA, navB]);

  // Lease A releasing its session while Lease B runs a slow wait must NOT block Lease B!
  chrome.handleNavigation();
  const slowB = clientB.callTool({
    name: 'browser_wait',
    arguments: { tabId: 't1', ms: 120 },
  });
  await sleep(10);
  const releaseStart = performance.now();
  await manager.release('alice', leaseA.id);
  const releaseMs = performance.now() - releaseStart;
  assert.ok(releaseMs < 90, `Lease A release must not wait on healthy Lease B, got ${releaseMs}ms`);
  const slowBRes = (await slowB) as CallToolResult;
  assert.equal(slowBRes.isError, undefined, JSON.stringify(slowBRes.content));
  await manager.close();
});

test('interrupt browser_dialog unblocks a dialog-stuck tab even while session.release() waits for write lock, and cross-layer waits share one deadline', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);

  // 1. Tab A blocked on JS confirm() while session.release() waits for destructive write lock.
  const holdInput = deferred<void>();
  let dialogHandled = false;
  f.chrome.handle('Input.dispatchKeyEvent', async (params) => {
    const p = params as { type?: string };
    if (p.type === 'keyDown' || p.type === 'rawKeyDown') {
      queueMicrotask(() => {
        f.chrome.emit(
          'Page.javascriptDialogOpening',
          {
            frameId: tab.mainFrame.id,
            url: 'about:blank',
            message: 'Are you sure?',
            type: 'confirm',
            hasBrowserHandler: true,
          },
          tab.session.id,
        );
      });
      await holdInput.promise;
    }
  });
  f.chrome.handle('Page.handleJavaScriptDialog', () => {
    dialogHandled = true;
    f.chrome.emit(
      'Page.javascriptDialogClosed',
      { frameId: tab.mainFrame.id, result: true, userInput: '' },
      tab.session.id,
    );
    holdInput.resolve();
  });

  // Trigger dialog-blocked action (returns pending:true while holding Tab A queue & Session read lock).
  const actRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Enter' }],
    waitFor: 'none',
  });
  assert.equal(reported(actRes).pending, true);

  // Now start session.release() (waits on destructive Session write barrier for Tab A's held cleanup!).
  let releaseDone = false;
  const releasing = f.session.release().then(() => {
    releaseDone = true;
  });
  await sleep(15);
  assert.equal(releaseDone, false);

  // browser_dialog MUST bypass the waiting destructive writer to dismiss the dialog and unblock both!
  const dialogRes = await f.tool('browser_dialog', {
    tabId,
    accept: true,
    snapshot: false,
  });
  assert.equal(dialogRes.isError, undefined, JSON.stringify(dialogRes.content));
  assert.equal(dialogHandled, true);
  await releasing;
  assert.equal(releaseDone, true);

  // 2. Single deadline across Level 1/2/3/4 waits + execution (never reset between layers).
  const f2 = await createAgentFixture(t, { maxConcurrentTabs: 1 });
  const { tabId: t1 } = reported(await f2.tool('browser_navigate', { action: 'open' }));
  const { tabId: t2 } = reported(await f2.tool('browser_navigate', { action: 'open' }));
  const block1 = f2.tool('browser_wait', { tabId: t1, ms: 90 });
  await sleep(10);
  const start = performance.now();
  // t2 must wait ~80ms for the concurrency permit (maxConcurrentTabs=1), then run a 200ms wait,
  // all under ONE 120ms timeout!
  const timedOut = await f2.tool('browser_wait', { tabId: t2, ms: 200, timeout: 120 });
  const elapsed = performance.now() - start;
  await block1;
  assert.equal(timedOut.isError, true);
  assert.equal(reported(timedOut).error, 'TimeoutError');
  assert.ok(elapsed < 220, `single deadline must span queue wait + execution, took ${elapsed}ms`);

  // 3. Operation-scoped holdCurrent after timeout keeps only Tab A and session.release() waiting,
  //    while Tab B runs concurrently without waiting on Tab A's background cleanup.
  const f3 = await createAgentFixture(t);
  const { tabId: hTabA } = reported(await f3.tool('browser_navigate', { action: 'open' }));
  const { tabId: hTabB } = reported(await f3.tool('browser_navigate', { action: 'open' }));
  const bgCleanup = deferred<void>();
  await assert.rejects(
    () =>
      f3.session.run(
        free,
        async () => {
          f3.session.holdCurrent(bgCleanup.promise);
          throw new TimeoutError('Simulated op timeout with active cleanup');
        },
        { mode: 'tab', tabId: hTabA },
      ),
    TimeoutError,
  );
  // Tab B executes immediately in parallel while Tab A's background cleanup is still running!
  const bWhileACleaning = await f3.tool('browser_wait', { tabId: hTabB, ms: 1 });
  assert.equal(bWhileACleaning.isError, undefined, JSON.stringify(bWhileACleaning.content));
  // Meanwhile, another op on Tab A AND session.release() BOTH wait until bgCleanup settles!
  let a2Finished = false;
  let releaseFinished = false;
  const a2 = f3.tool('browser_wait', { tabId: hTabA, ms: 1 }).then((r) => {
    a2Finished = true;
    return r;
  });
  const rel = f3.session.release().then(() => {
    releaseFinished = true;
  });
  await sleep(20);
  assert.equal(a2Finished, false);
  assert.equal(releaseFinished, false);
  bgCleanup.resolve();
  await Promise.all([a2, rel]);
  assert.equal(releaseFinished, true);

  // 4. CLI --max-concurrent-tabs parsing & validation.
  assert.equal(parseServerArgs(['--max-concurrent-tabs', '8']).browser.maxConcurrentTabs, 8);
  assert.equal(parseServerArgs(['--max-concurrent-tabs=1']).browser.maxConcurrentTabs, 1);
  assert.throws(() => parseServerArgs(['--max-concurrent-tabs', '0']), /positive integer/i);
  assert.throws(() => parseServerArgs(['--max-concurrent-tabs', '-2']), /invalid value/i);
  assert.throws(() => parseServerArgs(['--max-concurrent-tabs', 'abc']), /invalid value/i);
});

test('late createTarget replies are closed for foreground and background open, and early targetCreated stays unrunnable until reply', async (t) => {
  const until = async (check: () => boolean, ms = 500) => {
    const end = performance.now() + ms;
    while (!check() && performance.now() < end) await sleep(5);
    return check();
  };

  // 1. Both foreground and background late Target.createTarget replies are closed after open timeout.
  for (const background of [false, true]) {
    const f = await createAgentFixture(t, {
      exposeExistingTabs: true,
      inputPolicy: { mode: 'instant' },
    });
    assert.equal((await f.tool('browser_navigate', { action: 'open' })).isError, undefined);
    const gate = deferred<void>();
    let late: string | undefined;
    f.chrome.handle('Target.createTarget', async () => {
      late = f.chrome.addPage({ url: 'about:blank' });
      await gate.promise;
      return { targetId: late };
    });
    const result = await f.tool('browser_navigate', {
      action: 'open',
      timeout: 120,
      background,
    });
    gate.resolve();
    assert.equal(result.isError, true);
    assert.equal(reported(result).error, 'TimeoutError');
    assert.ok(late, `expected late targetId for background=${background}`);
    assert.ok(
      await until(() =>
        f.chrome.commands.some(
          (c) =>
            c.method === 'Target.closeTarget' &&
            (c.params as { targetId?: string } | undefined)?.targetId === late,
        ),
      ),
      `late target must be closed for background=${background}`,
    );
  }

  // 2. Early Target.targetCreated cannot expose a runnable tab before Target.createTarget replies.
  const f2 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  await f2.tool('browser_navigate', { action: 'open' });
  const gate2 = deferred<void>();
  let earlyId: string | undefined;
  f2.chrome.handle('Target.createTarget', async () => {
    earlyId = f2.chrome.addPage({ url: 'about:blank' });
    await gate2.promise;
    return { targetId: earlyId };
  });
  const opening = f2.tool('browser_navigate', { action: 'open', background: true });
  let ranEarly = false;
  try {
    if (
      await until(() => Boolean(earlyId) && f2.session.tabs().some((x) => x.id === earlyId), 120)
    ) {
      const waitRes = await f2.tool('browser_wait', {
        tabId: f2.session.tabAlias(earlyId!),
        ms: 1,
        timeout: 80,
      });
      ranEarly = !waitRes.isError;
    }
    assert.ok(earlyId);
    // Direct targeting by raw targetId must also fail while Target.createTarget is pending.
    const rawWait = await f2.tool('browser_wait', { tabId: earlyId!, ms: 1, timeout: 80 });
    assert.equal(rawWait.isError, true);
  } finally {
    gate2.resolve();
  }
  const openedRes = await opening;
  assert.equal(openedRes.isError, undefined, JSON.stringify(openedRes.content));
  assert.equal(ranEarly, false);
});

test('cross-tab keyboard/pointer activation serializes through InputCoordinator without mid-keydown focus stealing', async (t) => {
  const f = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: a } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: b } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const gate = deferred<void>();
  let busy = false;
  let stole = false;
  f.chrome.handle('Page.bringToFront', () => {
    if (busy) stole = true;
  });
  f.chrome.handle('Input.dispatchMouseEvent', () => {});
  f.chrome.handle('Input.dispatchKeyEvent', async (params) => {
    const p = params as { key?: string; type?: string };
    if (p.key === 'x' && p.type !== 'keyUp') {
      busy = true;
      await gate.promise;
      busy = false;
    }
  });
  const first = f.tool('browser_act', {
    tabId: a,
    steps: [{ action: 'press_key', key: 'x' }],
    waitFor: 'none',
  });
  for (let i = 0; i < 60 && !busy; i++) await sleep(5);
  assert.equal(busy, true);
  const second = f.tool('browser_act', {
    tabId: b,
    steps: [{ action: 'press_key', key: 'y' }],
    waitFor: 'none',
  });
  const third = f.tool('browser_act', {
    tabId: b,
    steps: [{ action: 'click_at', x: 10, y: 10 }],
    waitFor: 'none',
  });
  await sleep(60);
  gate.resolve();
  const results = await Promise.all([first, second, third]);
  assert.ok(
    results.every((r) => !r.isError),
    JSON.stringify(results.map((r) => r.content)),
  );
  assert.equal(stole, false, 'Page.bringToFront must not run while another tab holds keydown');
});

test('already-pending explicit open and concurrent browser_evaluate cannot cross-contaminate expect.newTab', async (t) => {
  const f = await createAgentFixture(t, {
    exposeExistingTabs: true,
    extensions: ['evaluate'],
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: a } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: b } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // 1. Explicit open started BEFORE browser_act must never satisfy Tab A's expect.newTab.
  const openGate = deferred<void>();
  let openSent = false;
  f.chrome.handle('Target.createTarget', async () => {
    openSent = true;
    await openGate.promise;
    return { targetId: f.chrome.addPage({ url: 'about:blank' }) };
  });
  const opening = f.tool('browser_navigate', { action: 'open', background: true });
  for (let i = 0; i < 60 && !openSent; i++) await sleep(5);
  assert.equal(openSent, true);
  const act = f.tool('browser_act', {
    tabId: a,
    steps: [{ action: 'wait', ms: 60 }],
    expect: { newTab: true },
    timeout: 220,
    waitFor: 'none',
  });
  await sleep(20);
  openGate.resolve();
  const [created, actReply] = await Promise.all([opening, act]);
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  assert.equal(actReply.isError, true);
  assert.equal(reported(actReply).expectation, 'timeout');
  assert.deepEqual(reported(actReply).newTabs ?? [], []);

  // 2. Concurrent browser_evaluate on Tab B opening a no-opener tab marks competition.
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.evaluate', async () => {
    f.chrome.addPage({ url: 'https://example.test/from-eval-noopener' });
    return { result: { type: 'object', value: { type: 'json', json: '"ok"' } } };
  });
  const act2 = f.tool('browser_act', {
    tabId: a,
    steps: [{ action: 'wait', ms: 60 }],
    expect: { newTab: true },
    timeout: 220,
    waitFor: 'none',
  });
  await sleep(15);
  const evalRes = await f.tool('browser_evaluate', {
    tabId: b,
    script: 'return "ok"',
  });
  assert.equal(evalRes.isError, undefined, JSON.stringify(evalRes.content));
  const act2Reply = await act2;
  assert.equal(act2Reply.isError, true);
  assert.equal(reported(act2Reply).expectation, 'timeout');
  assert.deepEqual(reported(act2Reply).newTabs ?? [], []);
});

test('close_tab timeout holds target queue until close settles, interrupt lanes respect tool deadlines, and destructive writers resist interrupt starvation', async (t) => {
  // 1. close_tab timeout retains target ownership until Target.closeTarget finishes.
  const f = await createAgentFixture(t, { extensions: ['downloads'] });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const closeGate = deferred<void>();
  let closing = false;
  f.chrome.handle('Target.closeTarget', async () => {
    closing = true;
    await closeGate.promise;
    closing = false;
    return { success: true };
  });
  try {
    const closeRes = await f.tool('browser_close_tab', { tabId, timeout: 80 });
    assert.equal(closeRes.isError, true);
    assert.equal(closing, true);
    const waitRes = await f.tool('browser_wait', { tabId, ms: 2, timeout: 90 });
    assert.equal(waitRes.isError, true, 'wait must not run while Target.closeTarget is in flight');
  } finally {
    closeGate.resolve();
  }

  // 2. Both browser_dialog and browser_downloads respect tool timeout behind an active destructive writer.
  const downloadDir = await mkdtemp(join(tmpdir(), 'stealthcdp-concurrency-dl-'));
  t.after(() => rm(downloadDir, { recursive: true, force: true }));
  const f2 = await createAgentFixture(t, { downloadDir, extensions: ['downloads'] });
  const { tabId: dTab } = reported(await f2.tool('browser_navigate', { action: 'open' }));
  const writerGate = deferred<void>();
  const writerEntered = deferred<void>();
  const writer = f2.session.run(
    free,
    async () => {
      writerEntered.resolve();
      await writerGate.promise;
    },
    { mode: 'exclusive', blockInterrupts: true },
  );
  let dialogCall!: Promise<CallToolResult>;
  let downloadsCall!: Promise<CallToolResult>;
  let prompt = false;
  try {
    await writerEntered.promise;
    dialogCall = f2.tool('browser_dialog', { tabId: dTab, accept: true, timeout: 50 });
    downloadsCall = f2.tool('browser_downloads', { action: 'list', timeout: 50 });
    prompt = await Promise.race([
      Promise.all([dialogCall, downloadsCall]).then(() => true),
      sleep(220, false),
    ]);
  } finally {
    writerGate.resolve();
    await writer;
  }
  assert.equal(
    prompt,
    true,
    '50ms interrupt calls must time out promptly behind destructive writer',
  );
  assert.equal(reported(await dialogCall).error, 'TimeoutError');
  assert.equal(reported(await downloadsCall).error, 'TimeoutError');

  // 3. LifecycleBarrier: waiting destructive writer with zero active readers cannot be starved by new interrupts.
  const barrier = new LifecycleBarrier();
  const relInt1 = await barrier.acquireInterrupt(free);
  let writerGranted = false;
  let int2Granted = false;
  const waitingDestructive = barrier.acquireWrite(free, { blockInterrupts: true }).then((rel) => {
    writerGranted = true;
    return rel;
  });
  const int2 = barrier.acquireInterrupt(free).then((rel) => {
    int2Granted = true;
    return rel;
  });
  await sleep(10);
  assert.equal(writerGranted, false);
  assert.equal(
    int2Granted,
    false,
    'new interrupt must queue behind waiting destructive writer when activeReaders === 0',
  );
  relInt1();
  const relWriter = await waitingDestructive;
  assert.equal(writerGranted, true);
  assert.equal(int2Granted, false);
  relWriter();
  const relInt2 = await int2;
  assert.equal(int2Granted, true);
  relInt2();

  // 4. BrowserPool.closeEntry drains active Level-2 browser readers before calling browser.close().
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  const pool = new BrowserPool(
    { connect: { endpoint: chrome.endpoint }, exposeExistingTabs: true },
    1,
    1,
    16,
  );
  const alloc = await pool.acquire(free);
  const readerEntered = deferred<void>();
  const readerGate = deferred<void>();
  let browserClosedWhileReading = false;
  const origClose = alloc.browser.close.bind(alloc.browser);
  let readerDone = false;
  alloc.browser.close = async () => {
    if (!readerDone) browserClosedWhileReading = true;
    return origClose();
  };
  const activeReader = alloc.scheduler.runRead(free, async () => {
    readerEntered.resolve();
    await readerGate.promise;
    readerDone = true;
  });
  try {
    await readerEntered.promise;
    const releasing = alloc.release();
    await sleep(25);
    assert.equal(browserClosedWhileReading, false);
    readerGate.resolve();
    await Promise.all([activeReader, releasing]);
    assert.equal(
      browserClosedWhileReading,
      false,
      'closeEntry must wait for active Level-2 reader',
    );
  } finally {
    readerGate.resolve();
    await pool.close();
  }

  // 5. Closed-tab post-action opener snapshot schedules through opener's Level-3 FIFO queue.
  const f3 = await createAgentFixture(t, { exposeExistingTabs: true });
  const { tabId: openerAlias } = reported(await f3.tool('browser_navigate', { action: 'open' }));
  const openerRaw = f3.session.resolveTabId(openerAlias);
  const popupRaw = f3.chrome.addPage({ url: 'https://example.test/popup', openerId: openerRaw });
  for (let i = 0; i < 60 && !f3.session.tabs().some((tab) => tab.id === popupRaw); i++) {
    await sleep(5);
  }
  const popupAlias = f3.session.tabAlias(popupRaw);
  const openerHold = deferred<void>();
  let openerBusy = false;
  let snapBypassedOpener = false;
  f3.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1000, 800, 1200));
  f3.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([openerRaw, popupRaw], [[1], [1]]),
  );
  f3.chrome.handle('Accessibility.getFullAXTree', (_params, command) => {
    if (command.sessionId === f3.session.tab(openerAlias).session.id && openerBusy) {
      snapBypassedOpener = true;
    }
    return { nodes: [makeAxButton('1', 1, 'OpenerBtn')] };
  });
  f3.chrome.handle('Input.dispatchKeyEvent', (params, command) => {
    const p = params as { type?: string };
    if (p.type === 'keyUp' && command.sessionId === f3.session.tab(popupAlias).session.id) {
      setTimeout(() => {
        f3.chrome.emit('Target.targetDestroyed', { targetId: popupRaw });
      }, 5);
    }
  });
  // Hold opener tab's Level-3 FIFO queue with a running task.
  const openerEntered = deferred<void>();
  const openerTask = f3.session.run(
    free,
    async () => {
      openerBusy = true;
      openerEntered.resolve();
      await openerHold.promise;
      openerBusy = false;
    },
    { mode: 'tab', tabId: openerAlias },
  );
  let popupReply!: CallToolResult;
  try {
    await openerEntered.promise;
    // Trigger popup self-close with snapshot:true -> deferred opener snapshot MUST wait behind openerTask!
    const popupAct = f3.tool('browser_act', {
      tabId: popupAlias,
      steps: [{ action: 'press_key', key: 'Escape' }],
      waitFor: 'auto',
      snapshot: true,
    });
    await sleep(40);
    assert.equal(snapBypassedOpener, false, 'opener snapshot must not bypass opener FIFO queue');
    openerHold.resolve();
    [, popupReply] = await Promise.all([openerTask, popupAct]);
  } finally {
    openerHold.resolve();
  }
  assert.equal(popupReply.isError, undefined, JSON.stringify(popupReply.content));
  assert.equal(snapBypassedOpener, false);
  assert.equal(reported(popupReply).tabClosed, true);
  assert.ok(
    reported(popupReply).snapshot,
    'deferred opener snapshot should still succeed after opener frees',
  );
});

test('late activation cannot corrupt frontTab, stalled creates stay bounded without blocking input or unrelated pages, failed cleanup remains discoverable, and no-ref type+submit is atomic', async (t) => {
  // 1. Late Page.bringToFront reply must not overwrite a newer activation in Browser.frontTab.
  const f1 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: tabA } = reported(await f1.tool('browser_navigate', { action: 'open' }));
  const { tabId: tabB } = reported(await f1.tool('browser_navigate', { action: 'open' }));
  f1.chrome.handle('Input.dispatchKeyEvent', () => {});
  const actGate = deferred<void>();
  let lastFrontSession: string | undefined;
  let frontCount = 0;
  f1.chrome.handle('Page.bringToFront', async (_params, cmd) => {
    lastFrontSession = cmd.sessionId;
    if (++frontCount === 1) await actGate.promise;
  });
  try {
    const first = await f1.tool('browser_act', {
      tabId: tabA,
      steps: [{ action: 'press_key', key: 'x' }],
      timeout: 100,
      waitFor: 'none',
    });
    assert.equal(first.isError, true);
    assert.equal(reported(first).error, 'TimeoutError');
    const second = await f1.tool('browser_act', {
      tabId: tabB,
      steps: [{ action: 'press_key', key: 'y' }],
      timeout: 150,
      waitFor: 'none',
    });
    assert.equal(second.isError, undefined, JSON.stringify(second.content));
  } finally {
    actGate.resolve();
  }
  await sleep(40);
  const third = await f1.tool('browser_act', {
    tabId: tabA,
    steps: [{ action: 'press_key', key: 'z' }],
    timeout: 150,
    waitFor: 'none',
  });
  assert.equal(third.isError, undefined, JSON.stringify(third.content));
  assert.equal(
    lastFrontSession,
    f1.session.tab(tabA).session.id,
    'Tab A must re-send Page.bringToFront after stale activation reply arrived',
  );

  // 2. maxConcurrentTabs=1 bounds unfinished background creates across consecutive caller timeouts,
  //    while non-blank unrelated pages remain immediately visible.
  const f2 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    maxConcurrentTabs: 1,
    inputPolicy: { mode: 'instant' },
  });
  await f2.tool('browser_navigate', { action: 'open' });
  const bgGate = deferred<void>();
  let activeBgCreates = 0;
  let peakBgCreates = 0;
  f2.chrome.handle('Target.createTarget', async () => {
    peakBgCreates = Math.max(peakBgCreates, ++activeBgCreates);
    await bgGate.promise;
    activeBgCreates--;
    return { targetId: f2.chrome.addPage({ url: 'about:blank' }) };
  });
  try {
    for (let i = 0; i < 3; i++) {
      const r = await f2.tool('browser_navigate', {
        action: 'open',
        timeout: 80,
        background: true,
      });
      assert.equal(r.isError, true);
      assert.equal(reported(r).error, 'TimeoutError');
    }
    assert.equal(
      peakBgCreates,
      1,
      'unfinished background creates must not exceed maxConcurrentTabs',
    );
    const unrelatedId = f2.chrome.addPage({ url: 'https://example.test/unrelated' });
    for (let i = 0; i < 40 && !f2.session.tabs().some((tab) => tab.id === unrelatedId); i++) {
      await sleep(5);
    }
    assert.ok(
      f2.session.tabs().some((tab) => tab.id === unrelatedId),
      'unrelated non-blank page must stay visible while explicit about:blank create is stalled',
    );
  } finally {
    bgGate.resolve();
    await sleep(50);
  }

  // 3. Stalled foreground open releases browser.input on caller timeout so sibling input succeeds
  //    while still closing the late-replied orphan target.
  const f3 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: fgSibling } = reported(await f3.tool('browser_navigate', { action: 'open' }));
  f3.chrome.handle('Input.dispatchKeyEvent', () => {});
  const fgGate = deferred<void>();
  let fgLateId: string | undefined;
  f3.chrome.handle('Target.createTarget', async () => {
    await fgGate.promise;
    fgLateId = f3.chrome.addPage({ url: 'about:blank' });
    return { targetId: fgLateId };
  });
  try {
    const timedOut = await f3.tool('browser_navigate', {
      action: 'open',
      timeout: 80,
      background: false,
    });
    assert.equal(timedOut.isError, true);
    assert.equal(reported(timedOut).error, 'TimeoutError');
    const pressRes = await f3.tool('browser_act', {
      tabId: fgSibling,
      steps: [{ action: 'press_key', key: 'x' }],
      timeout: 150,
      waitFor: 'none',
    });
    assert.equal(pressRes.isError, undefined, JSON.stringify(pressRes.content));
  } finally {
    fgGate.resolve();
  }
  for (
    let i = 0;
    i < 60 &&
    !f3.chrome.commands.some(
      (c) =>
        c.method === 'Target.closeTarget' &&
        (c.params as { targetId?: string } | undefined)?.targetId === fgLateId,
    );
    i++
  ) {
    await sleep(5);
  }
  assert.ok(
    fgLateId &&
      f3.chrome.commands.some(
        (c) =>
          c.method === 'Target.closeTarget' &&
          (c.params as { targetId?: string } | undefined)?.targetId === fgLateId,
      ),
    'late foreground create target must still be closed after browser.input was released',
  );

  // 4. Failed openPage + refused Target.closeTarget unhides live orphan so browser_tabs discovers it.
  const f4 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: baseTab } = reported(await f4.tool('browser_navigate', { action: 'open' }));
  const browser4 = f4.session.tab(baseTab).browser;
  const before4 = new Set(browser4.tabs.map((tab) => tab.id));
  f4.chrome.handle('Page.navigate', async () => {
    throw new Error('navigation failed');
  });
  f4.chrome.handle('Target.closeTarget', async () => {
    throw new Error('close refused');
  });
  const failedOpen = await f4.tool('browser_navigate', {
    action: 'open',
    url: 'https://example.test/failed',
  });
  assert.equal(failedOpen.isError, true);
  await sleep(40);
  const liveOrphan = browser4.tabs.find((tab) => !before4.has(tab.id));
  assert.ok(liveOrphan, 'expected live orphan after refused close');
  const listed = reported(await f4.tool('browser_tabs', {})).tabs as Array<{ tabId: string }>;
  assert.ok(
    listed.some((entry) => f4.session.resolveTabId(entry.tabId) === liveOrphan.id),
    'live orphan after failed close must be discoverable in browser_tabs',
  );

  // 5. No-ref type({ submit: true }) keeps text entry and Enter submit atomic inside InputCoordinator.
  const f5 = await createAgentFixture(t, {
    exposeExistingTabs: true,
    inputPolicy: { mode: 'instant' },
  });
  const { tabId: t5a } = reported(await f5.tool('browser_navigate', { action: 'open' }));
  const { tabId: t5b } = reported(await f5.tool('browser_navigate', { action: 'open' }));
  const order: string[] = [];
  const typeGate = deferred<void>();
  f5.chrome.handle('Input.insertText', async (params) => {
    order.push(String((params as { text?: string }).text ?? ''));
    await typeGate.promise;
  });
  f5.chrome.handle('Input.dispatchKeyEvent', (params) => {
    const p = params as { type?: string; key?: string };
    if (p.type === 'rawKeyDown' || p.type === 'keyDown') order.push(String(p.key ?? ''));
  });
  const firstType = f5.tool('browser_act', {
    tabId: t5a,
    steps: [{ action: 'type', text: 'test', submit: true }],
    timeout: 500,
    waitFor: 'none',
  });
  for (let i = 0; i < 40 && !order.length; i++) await sleep(5);
  const secondPress = f5.tool('browser_act', {
    tabId: t5b,
    steps: [{ action: 'press_key', key: 'y' }],
    timeout: 500,
    waitFor: 'none',
  });
  await sleep(25);
  typeGate.resolve();
  const [typeReply, pressReply] = await Promise.all([firstType, secondPress]);
  assert.equal(typeReply.isError, undefined, JSON.stringify(typeReply.content));
  assert.equal(pressReply.isError, undefined, JSON.stringify(pressReply.content));
  const enterIdx = order.indexOf('Enter');
  const yIdx = order.indexOf('y');
  assert.ok(enterIdx >= 0 && yIdx > enterIdx, `expected Enter before y, got ${order.join(' -> ')}`);
});

test('TabLifecycleTracker isolates generations across reset() and guards claimNewTab() failure', async () => {
  const revealed: string[] = [];
  const tracker = new TabLifecycleTracker((id) => revealed.push(id));

  // 1. reset() invalidates late callbacks from an earlier browser generation without underflow.
  const createGate = deferred<string>();
  const fakeTab = (id: string, url = 'about:blank', closed = false) =>
    ({ id, url, closed }) as unknown as import('../../src/page/tab.ts').Tab;
  const liveTabs = [fakeTab('p-late')];
  const fakeBrowser = {
    input: { blocked: false },
    tabs: liveTabs,
    createAndOpenTab: async (
      _ctx: unknown,
      _url: string,
      _opts: unknown,
      hooks: {
        aroundCreate: (fn: () => Promise<string>) => Promise<string>;
        onClosing: (id: string, closing: Promise<void>) => void;
      },
    ) => {
      const id = await hooks.aroundCreate(() => createGate.promise);
      return fakeTab(id);
    },
  } as unknown as Browser;
  const creating = tracker.createTab(
    {} as import('../../src/browser/context.ts').BrowserContext,
    'about:blank',
    {},
    {
      browser: fakeBrowser,
      background: true,
      holdTab: () => {},
    },
  );
  // While create is pending, an unattributed about:blank tab is hidden; non-blank stays visible.
  assert.equal(tracker.onTabAttached(fakeTab('p-late', 'about:blank'), undefined), false);
  assert.equal(tracker.isVisible('p-late'), false);
  assert.equal(tracker.onTabAttached(fakeTab('p-ext', 'https://example.test'), undefined), true);
  // Simulate session release/reset before the stalled create resolves.
  tracker.reset();
  assert.equal(tracker.isVisible('p-late'), true);
  createGate.resolve('p-late');
  await creating;
  // Stale generation settlement must neither emit phantom visibility events nor underflow pending creates.
  assert.deepEqual(revealed, []);
  assert.equal(tracker.onTabAttached(fakeTab('p-fresh', 'about:blank'), undefined), true);

  // 2. claimNewTab() returning false rejects the create AND keeps the unclaimed target hidden.
  const revealedOnConflict: string[] = [];
  const tracker2 = new TabLifecycleTracker((id) => revealedOnConflict.push(id));
  let closeCalls = 0;
  const fakeBrowserClaim = {
    input: { blocked: false },
    tabs: [fakeTab('p-conflict')],
    createAndOpenTab: async (
      _ctx: unknown,
      _url: string,
      _opts: unknown,
      hooks: { aroundCreate: (fn: () => Promise<string>) => Promise<string> },
    ) => {
      const id = await hooks.aroundCreate(async () => {
        assert.equal(
          tracker2.onTabAttached(fakeTab('p-conflict', 'about:blank'), undefined),
          false,
        );
        return 'p-conflict';
      });
      return fakeTab(id);
    },
    closeCreated: async () => {
      closeCalls++;
    },
  } as unknown as Browser;
  await assert.rejects(
    () =>
      tracker2.createTab(
        {} as import('../../src/browser/context.ts').BrowserContext,
        'about:blank',
        {},
        {
          browser: fakeBrowserClaim,
          background: true,
          claimNewTab: () => false,
          holdTab: () => {},
        },
      ),
    DisconnectedError,
  );
  assert.equal(tracker2.isVisible('p-conflict'), false);
  assert.deepEqual(revealedOnConflict, []);
  assert.equal(closeCalls, 0);
});

test('late create cleanup leaves zero idle queues across attach policies, recovers unattached refused-close orphans, and isolates replacement schedulers', async (t) => {
  const until = async (predicate: () => boolean, ms = 800) => {
    const end = performance.now() + ms;
    while (!predicate() && performance.now() < end) await sleep(5);
    assert.ok(predicate(), 'fixture did not reach expected state');
  };

  // 1. Both attach='created' and attach='all' clean up idle tab queues after late close
  //    (success AND refused) and expose surviving explicitly created targets on refused close.
  for (const exposeExistingTabs of [false, true]) {
    for (const refuseClose of [false, true]) {
      const f = await createAgentFixture(t, { maxConcurrentTabs: 2, exposeExistingTabs });
      const { tabId: base } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const browser = f.session.tab(base).browser;
      assert.equal(browser.attachPolicy, exposeExistingTabs ? 'all' : 'created');
      const scheduler = (
        f.session as unknown as { browserScheduler(): BrowserScheduler }
      ).browserScheduler();
      await until(() => scheduler.trackedTabQueues === 0);

      let gate!: ReturnType<typeof deferred<void>>;
      const targets: string[] = [];
      f.chrome.handle('Target.createTarget', async () => {
        await gate.promise;
        const targetId = f.chrome.addPage({ url: 'about:blank' });
        targets.push(targetId);
        if (exposeExistingTabs) await until(() => browser.tabs.some((x) => x.id === targetId));
        return { targetId };
      });
      if (refuseClose) {
        f.chrome.handle('Target.closeTarget', async () => {
          throw new Error('close refused');
        });
      }
      for (let i = 0; i < 3; i++) {
        gate = deferred<void>();
        const r = await f.tool('browser_navigate', {
          action: 'open',
          background: true,
          timeout: 90,
        });
        gate.resolve();
        assert.equal(reported(r).error, 'TimeoutError');
        await until(
          () =>
            targets.length === i + 1 &&
            f.chrome.commands.some(
              (c) =>
                c.method === 'Target.closeTarget' &&
                (c.params as { targetId?: string } | undefined)?.targetId === targets[i],
            ),
        );
        await until(() => scheduler.activeTabs === 0);
        if (!refuseClose) {
          await until(() => !browser.pageTargets.some((x) => x.targetId === targets[i]));
        }
        await until(() => scheduler.trackedTabQueues === 0);
      }
      const live = browser.pageTargets
        .filter((x) => targets.includes(x.targetId))
        .map((x) => x.targetId);
      const visible = (reported(await f.tool('browser_tabs', {})).tabs as Array<{ tabId: string }>)
        .map((x) => f.session.resolveTabId(x.tabId))
        .filter((id) => targets.includes(id));
      assert.equal(live.length, refuseClose ? 3 : 0);
      assert.deepEqual(visible.sort(), live.sort());
      assert.equal(scheduler.trackedTabQueues, 0);
    }
  }

  // 2. Stale allocation late close after session.release() never contaminates replacement scheduler.
  const gate = deferred<void>();
  const closingGate = deferred<void>();
  const chromeA = await ScriptedChrome.start();
  const chromeB = await ScriptedChrome.start();
  const browserA = await chromeA.connect();
  const browserB = await chromeB.connect();
  const oldSched = new BrowserScheduler();
  const freshSched = new BrowserScheduler();
  const allocations = [
    { browser: browserA, scheduler: oldSched },
    { browser: browserB, scheduler: freshSched },
  ];
  const session = new BrowserMcpSession({
    acquire: async () => {
      const next = allocations.shift()!;
      return { ...next, release: async () => {} };
    },
  });
  t.after(async () => {
    gate.resolve();
    closingGate.resolve();
    await sleep(25);
    await session.dispose();
    await browserA.close();
    await browserB.close();
    await chromeA.close();
    await chromeB.close();
  });
  chromeA.handle('Target.createTarget', async () => {
    await gate.promise;
    return { targetId: chromeA.addPage({ url: 'about:blank' }) };
  });
  chromeA.handle('Target.closeTarget', async () => {
    await closingGate.promise;
    return { success: true };
  });
  await assert.rejects(
    session.run(
      free,
      (s) => session.newTab(s, 'about:blank', { timeout: 90, background: true }),
      true,
    ),
    /timed out/,
  );
  await session.release();
  await session.run(free, async () => {}, true);
  assert.equal(freshSched.trackedTabQueues, 0);
  gate.resolve();
  await until(() => chromeA.commands.some((x) => x.method === 'Target.closeTarget'));
  assert.equal(freshSched.trackedTabQueues, 0);
  assert.equal(oldSched.trackedTabQueues, 0);

  // 3. Cross-context refused orphan recovery adopts only its explicit target, not siblings.
  const ctxChrome = await ScriptedChrome.start();
  const ctxBrowser = await ctxChrome.connect({ attach: 'created' });
  const ctxSched = new BrowserScheduler({ maxConcurrentTabs: 1 });
  const ctxA = await ctxBrowser.newContext();
  const ctxB = await ctxBrowser.newContext();
  const ctxSession = new BrowserMcpSession({
    acquire: async () => ({
      browser: ctxBrowser,
      context: ctxA,
      scheduler: ctxSched,
      release: async () => {},
    }),
  });
  const ctxGate = deferred<void>();
  t.after(async () => {
    ctxGate.resolve();
    await ctxSession.dispose();
    await ctxBrowser.close();
    await ctxChrome.close();
  });
  const foreignPage = ctxChrome.addPage({ browserContextId: ctxB.id, url: 'about:blank' });
  const siblingPage = ctxChrome.addPage({ browserContextId: ctxA.id, url: 'about:blank' });
  let ctxOrphan: string | undefined;
  const offCreate = ctxChrome.handle('Target.createTarget', async (params) => {
    await ctxGate.promise;
    ctxOrphan = ctxChrome.addPage({
      browserContextId: (params as { browserContextId?: string }).browserContextId,
      url: 'about:blank',
    });
    return { targetId: ctxOrphan };
  });
  const offClose = ctxChrome.handle('Target.closeTarget', async () => {
    throw new Error('temporary refusal');
  });
  await assert.rejects(
    ctxSession.run(
      free,
      (sig) => ctxSession.newTab(sig, 'about:blank', { timeout: 90, background: true }),
      true,
    ),
    /timed out/,
  );
  ctxGate.resolve();
  await until(() => ctxSession.tabs().length > 0 && ctxSched.trackedTabQueues === 0);
  assert.ok(ctxOrphan);
  assert.deepEqual(
    ctxChrome.commands
      .filter((x) => x.method === 'Target.attachToTarget')
      .map((x) => (x.params as { targetId?: string }).targetId),
    [ctxOrphan],
  );
  assert.deepEqual(
    ctxSession.tabs().map((x) => x.id),
    [ctxOrphan],
  );
  assert.equal(ctxSession.tabs()[0]!.context, ctxA);
  assert.equal(ctxSched.activeTabs, 0);
  offCreate();
  offClose();
  await ctxSession.tabs()[0]!.close();
  const nextTab = await ctxSession.run(
    free,
    (sig) => ctxSession.newTab(sig, 'about:blank', { timeout: 500 }),
    true,
  );
  assert.equal(nextTab.context, ctxA);
  assert.ok(!ctxSession.tabs().some((x) => [ctxOrphan, foreignPage, siblingPage].includes(x.id)));

  // 4. Stale download progress after session.release() stays on original alias and cannot leak
  //    into events, downloadList({ tabId }), or waitForDownload() across both same and distinct Browsers.
  for (const sameBrowser of [true, false]) {
    const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-dl-gen-'));
    const dlChromeA = await ScriptedChrome.start();
    const dlChromeB = sameBrowser ? dlChromeA : await ScriptedChrome.start();
    for (const ch of new Set([dlChromeA, dlChromeB]))
      ch.handle('Browser.setDownloadBehavior', () => {});
    const dlBrowserA = await dlChromeA.connect();
    const dlBrowserB = sameBrowser ? dlBrowserA : await dlChromeB.connect();
    const dlBrowsers = [dlBrowserA, dlBrowserB];
    const dlSession = new BrowserMcpSession({
      downloadDir: dlDir,
      acquire: async () => ({
        browser: dlBrowsers.shift()!,
        scheduler: new BrowserScheduler(),
        release: async () => {},
      }),
    });
    t.after(async () => {
      await dlSession.dispose();
      for (const b of new Set([dlBrowserA, dlBrowserB])) await b.close();
      for (const ch of new Set([dlChromeA, dlChromeB])) await ch.close();
      await rm(dlDir, { recursive: true, force: true });
    });
    await dlSession.run(free, async () => {}, true);
    const guid = `stale-download-gen-${sameBrowser ? 'same' : 'diff'}`;
    dlChromeA.emit('Browser.downloadWillBegin', {
      guid,
      frameId: dlBrowserA.tabs[0]!.mainFrame.id,
      url: 'https://example.test/file',
      suggestedFilename: 'file.txt',
    });
    await until(() => dlSession.latestDownload === 1);
    const oldAlias = dlSession.tabAlias(dlBrowserA.tabs[0]!.id);
    await dlSession.release();
    await dlSession.run(free, async () => {}, true);
    const currentAlias = dlSession.tabAlias(dlBrowserB.tabs[0]!.id);
    assert.notEqual(oldAlias, currentAlias);
    const seqBefore = dlSession.eventLog().latestSequence;
    dlChromeA.emit('Browser.downloadProgress', {
      guid,
      state: 'canceled',
      totalBytes: 1,
      receivedBytes: 0,
    });
    await until(() => dlSession.getDownload(guid)?.state === 'canceled');
    const newDownloadEvents = dlSession
      .eventLog()
      .events.filter((e) => e.sequence > seqBefore && e.type === 'download');
    assert.deepEqual(newDownloadEvents, []);
    assert.equal(dlSession.getDownload(guid)?.tabId, oldAlias);
    assert.deepEqual(dlSession.downloadList({ tabId: currentAlias }), []);
    assert.equal(dlSession.downloadList().find((d) => d.guid === guid)?.tabId, oldAlias);
    await assert.rejects(
      () => dlSession.waitForDownload(currentAlias, undefined, { timeout: 60, signal: free }),
      /timed out/i,
    );
  }
});
