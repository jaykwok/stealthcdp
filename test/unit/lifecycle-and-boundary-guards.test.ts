import assert from 'node:assert/strict';
import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { WebSocketServer } from 'ws';
import type { Protocol } from 'devtools-protocol';
import {
  ActionabilityError,
  Browser,
  Element,
  FetchCancelledError,
  InputActionError,
  ProtocolError,
  StaleElementError,
  TimeoutError,
} from '../../src/index.ts';
import { IsolatedWorld, WebSocketTransport } from '../../src/raw/index.ts';
import { existingTargetRegistry } from '../../src/page/world-registry.ts';
import { inspectSelectElement } from '../../src/dom/browser-runtime.ts';
import { buildCliPlan } from '../../src/cli/index.ts';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import { BrowserPool } from '../../src/runtime/pool.ts';
import { startBrowserMcpHttpServer } from '../../src/mcp/http.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { validateScriptDirIsolation } from '../../src/runtime/scripts.ts';
import { opSnapshot } from '../../src/runtime/ops/snapshot.ts';
import { selectNodes } from '../../src/runtime/snapshot/index.ts';
import { BrowserScheduler } from '../../src/runtime/scheduler.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { ProxyForwarder } from '../../src/optional/proxy.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { removeTree } from '../../src/utils.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('validateScriptDirIsolation detects overlap through symlinked ancestor even when child leaf does not exist yet', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'scdp-scriptdir-iso-'));
  t.after(() => removeTree(root));
  const realBase = join(root, 'real');
  const linkBase = join(root, 'link');
  await mkdir(realBase, { recursive: true });
  await symlink(realBase, linkBase, process.platform === 'win32' ? 'junction' : 'dir');

  // Neither nested leaf exists yet, but their existing ancestor resolves to the same real directory.
  assert.throws(
    () =>
      validateScriptDirIsolation({
        scriptDir: join(realBase, 'shared', 'nested'),
        downloadDir: join(linkBase, 'shared'),
      }),
    /scriptDir must not overlap writable downloadDir/i,
  );
  assert.throws(
    () =>
      validateScriptDirIsolation({
        scriptDir: join(linkBase, 'shared'),
        stateDir: join(realBase, 'shared', 'sub'),
      }),
    /scriptDir must not overlap writable stateDir/i,
  );
  assert.doesNotThrow(() =>
    validateScriptDirIsolation({
      scriptDir: join(realBase, 'scripts'),
      downloadDir: join(linkBase, 'downloads'),
      stateDir: join(linkBase, 'state'),
    }),
  );
});

test('selectNodes applies excludeDisabled and excludeReadonly in non-interactive (full/viewport) mode', () => {
  const nodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      ignored: false,
      role: { type: 'role', value: 'RootWebArea' },
      childIds: ['btn-ok', 'btn-dis', 'input-ro'],
    },
    {
      nodeId: 'btn-ok',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Save' },
      backendDOMNodeId: 10,
    },
    {
      nodeId: 'btn-dis',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Disabled' },
      properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
      backendDOMNodeId: 11,
    },
    {
      nodeId: 'input-ro',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Readonly' },
      properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
      backendDOMNodeId: 12,
    },
  ];

  const fullFiltered = selectNodes(nodes, {
    interactiveOnly: false,
    excludeDisabled: true,
    excludeReadonly: true,
  });
  assert.deepEqual(
    fullFiltered.selected.map((s) => s.node.nodeId),
    ['root', 'btn-ok'],
  );
});

test('InputAction retries a normal-phase release blocked pre-wire and ignores post-completion navigation', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  let keyUpAttempts = 0;
  let blockFirstKeyUp = true;
  chrome.handle('Input.dispatchKeyEvent', () => {});

  await using browser = await chrome.connect({
    beforeSend: (method, params) => {
      if (
        method === 'Input.dispatchKeyEvent' &&
        (params as Protocol.Input.DispatchKeyEventRequest | undefined)?.type === 'keyUp'
      ) {
        keyUpAttempts++;
        if (blockFirstKeyUp) {
          blockFirstKeyUp = false;
          throw new Error('pre-wire release blocked');
        }
      }
    },
  });
  const tab = browser.tabs[0]!;

  // 1. Pre-wire failure on normal keyUp is retried during cleanup so the key is actually released.
  const err = await tab.keyboard
    .press('a')
    .then(() => undefined)
    .catch((e: unknown) => e);
  assert.ok(err instanceof InputActionError);
  const cleanup = await err.cleanup;
  assert.equal(cleanup.status, 'completed');
  assert.equal(keyUpAttempts, 2);

  // 2. A Page.frameNavigated arriving while cleanup is paused on Runtime.releaseObjectGroup
  //    does not flip a completed action to interrupted.
  const cleanupEntered = deferred();
  const releaseCleanup = deferred();
  chrome.handle('Runtime.releaseObjectGroup', async () => {
    cleanupEntered.resolve();
    await releaseCleanup.promise;
  });
  let actionPhase: (() => string) | undefined;
  const running = tab.inputBehavior.action('cleanup-nav', {}, async (action) => {
    actionPhase = () => action.report.phase;
    action.watch(tab.session, tab.mainFrame.id);
    action.setResource('paused-group', {}, async (wait) => {
      await action.releaseObjects(tab.session, { objectGroup: 'g-cleanup' }, false, wait);
    });
  });
  try {
    await cleanupEntered.promise;
    assert.equal(actionPhase?.(), 'cleaning');
    chrome.emit(
      'Page.frameNavigated',
      {
        frame: {
          id: tab.mainFrame.id,
          loaderId: 'post-nav',
          url: 'https://example.test/next',
          domainAndRegistry: 'example.test',
          securityOrigin: 'https://example.test',
          mimeType: 'text/html',
          secureContextType: 'Secure',
          crossOriginIsolatedContextType: 'NotIsolated',
          gatedAPIFeatures: [],
        },
        type: 'Navigation',
      },
      tab.session.id,
    );
    for (let i = 0; i < 80 && tab.mainFrame.loaderId !== 'post-nav'; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(tab.mainFrame.loaderId, 'post-nav');
  } finally {
    releaseCleanup.resolve();
  }
  const report = await running;
  assert.equal(report.status, 'completed');
  assert.equal(tab.inputBehavior.lastReport?.status, 'completed');
});

test('WebSocketTransport detaches socket listeners when closed', async (t) => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  const transport = await WebSocketTransport.connect(`ws://127.0.0.1:${addr.port}`);
  const socket = (transport as unknown as { socket: import('ws').WebSocket }).socket;
  assert.ok(socket.listenerCount('message') > 0);
  assert.ok(socket.listenerCount('close') > 0);
  assert.ok(socket.listenerCount('error') > 0);
  await transport.close();
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(socket.listenerCount('error'), 0);
});

test('concurrent BrowserMcpSession cold-launch aborts only the cancelled waiter without cancelling sibling waiters', async (t) => {
  await using chrome = await ScriptedChrome.start();
  let releaseLaunch!: () => void;
  const launchGate = new Promise<void>((resolve) => {
    releaseLaunch = resolve;
  });
  let launchSignalAborted = false;
  let browser: Browser | undefined;
  const session = new BrowserMcpSession({
    acquire: async (signal) => {
      signal.addEventListener('abort', () => {
        launchSignalAborted = true;
      });
      await launchGate;
      browser = await chrome.connect();
      return {
        browser,
        scheduler: new BrowserScheduler(),
        release: async () => {
          await browser?.close();
        },
      };
    },
  });
  t.after(async () => {
    await session.dispose().catch(() => {});
  });

  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const waiterA = session.run(ctrlA.signal, async () => 'a', true);
  const waiterB = session.run(ctrlB.signal, async () => 'b', true);
  await new Promise((r) => setTimeout(r, 15));
  ctrlA.abort(new TimeoutError('waiter A timed out'));
  await assert.rejects(waiterA, /waiter A timed out/);
  assert.equal(launchSignalAborted, false);
  releaseLaunch();
  assert.equal(await waiterB, 'b');
});

test('HTTP and socket MCP servers preserve caller-owned BrowserSessionManager on close()', async (t) => {
  const token = 't'.repeat(40);
  const manager = new BrowserSessionManager({});
  t.after(async () => {
    await manager.close().catch(() => {});
  });

  const httpServer = await startBrowserMcpHttpServer({
    manager,
    tokens: { [token]: 'tester' },
    port: 0,
  });
  t.after(() => httpServer.close().catch(() => {}));
  const socketServer = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'tester' },
  });
  t.after(() => socketServer.close().catch(() => {}));

  await httpServer.close();
  await socketServer.close();
  // Caller-owned manager remains open and usable after both servers shut down.
  assert.doesNotThrow(() => manager.create('tester', 'still-open'));
});

test('frameFetch reports FetchCancelledError(aborted=true) when aborted after document navigation', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  let started!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params.functionDeclaration ?? '');
    if (fn.includes('__scdpFetches') && fn.includes('fetch(')) {
      started();
      return new Promise(() => {});
    }
    return { result: { type: 'boolean', value: false } };
  });

  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  const ctrl = new AbortController();
  const fetching = tab.mainFrame.fetch('https://example.test/slow', {
    signal: ctrl.signal,
    timeout: 5000,
  });
  await fetchStarted;
  // Navigate the frame away before caller aborts.
  chrome.emit(
    'Page.frameNavigated',
    {
      frame: {
        id: tab.mainFrame.id,
        loaderId: 'nav-2',
        url: 'https://example.test/other',
        domainAndRegistry: 'example.test',
        securityOrigin: 'https://example.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
      type: 'Navigation',
    },
    tab.session.id,
  );
  await new Promise((r) => setTimeout(r, 15));
  ctrl.abort(new Error('caller cancelled'));
  const err = await fetching.catch((e: unknown) => e);
  assert.ok(err instanceof FetchCancelledError);
  assert.equal(err.aborted, true);
});

test('BrowserPool shared release never blocks healthy leases and closes late cancelled contexts once', async (t) => {
  const signal = new AbortController().signal;
  const makeFakeBrowser = () => ({
    input: {},
    closed: false,
    needsClose: false,
    close: async () => {},
    newContext: async () => ({ close: async () => {} }),
  });

  // 1. Dead shared browser with an active sibling reader does not block healthy pool acquisitions.
  let current = makeFakeBrowser();
  t.mock.method(Browser, 'launch', async () => current as never);
  const pool = new BrowserPool({}, 2, 2, 32);
  const a = await pool.acquire(signal);
  const b = await pool.acquire(signal);
  current = makeFakeBrowser();
  const healthy = await pool.acquire(signal);
  const readGate = deferred();
  const readReady = deferred();
  const reading = b.scheduler.runRead(signal, async () => {
    readReady.resolve();
    await readGate.promise;
  });
  await readReady.promise;
  (a.browser as unknown as { closed: boolean }).closed = true;
  const releaseA = a.release();
  await tick();
  let acquiredBeforeGate = false;
  const secondHealthy = pool.acquire(signal).then((alloc) => {
    acquiredBeforeGate = true;
    return alloc;
  });
  await tick();
  assert.equal(acquiredBeforeGate, true);
  readGate.resolve();
  await Promise.all([releaseA, reading]);
  const h2 = await secondHealthy;
  assert.equal(h2.browser, healthy.browser);
  await Promise.all([b.release(), healthy.release(), h2.release()]);
  await pool.close();

  // 2. Cancelled acquire() closes a late-resolving BrowserContext exactly once.
  const lateContext = deferred<{ close(): Promise<void> }>();
  const entered = deferred();
  const slowBrowser = makeFakeBrowser();
  slowBrowser.newContext = () => {
    entered.resolve();
    return lateContext.promise;
  };
  current = slowBrowser;
  const pool2 = new BrowserPool({}, 2, 2, 32);
  const ctrl = new AbortController();
  const pending = assert.rejects(pool2.acquire(ctrl.signal), { name: 'AbortError' });
  await entered.promise;
  ctrl.abort();
  await tick();
  let contextCloses = 0;
  lateContext.resolve({
    close: async () => {
      contextCloses++;
    },
  });
  await pending;
  await tick();
  assert.equal(pool2.stats().allocations, 0);
  await pool2.close();
  assert.equal(contextCloses, 1);

  // 3. Shared reap() detaches slow-closing / draining browsers outside the global gate so healthy
  //    leases remain immediately acquirable, and pool.close() joins in-flight draining once.
  const closeGate = deferred();
  const closeEntered = deferred();
  let slowCloseCalls = 0;
  const slowReapBrowser = makeFakeBrowser();
  slowReapBrowser.close = async () => {
    slowCloseCalls++;
    closeEntered.resolve();
    await closeGate.promise;
  };
  current = slowReapBrowser;
  const pool3 = new BrowserPool({}, 2, 2, 32);
  const idleLease1 = await pool3.acquire(signal);
  const idleLease2 = await pool3.acquire(signal);
  current = makeFakeBrowser();
  const healthyLease = await pool3.acquire(signal);
  await Promise.all([idleLease1.release(), idleLease2.release()]);

  const reaping = pool3.reap(0);
  await closeEntered.promise;
  let acquiredDuringReap = false;
  const concurrentHealthy = pool3.acquire(signal).then((alloc) => {
    acquiredDuringReap = true;
    return alloc;
  });
  await tick();
  assert.equal(acquiredDuringReap, true);
  closeGate.resolve();
  await reaping;
  assert.equal(slowCloseCalls, 1);
  const healthyLease2 = await concurrentHealthy;
  assert.equal(healthyLease2.browser, healthyLease.browser);
  await Promise.all([healthyLease.release(), healthyLease2.release()]);
  await pool3.close();

  // 4. pool.close() joins an already-draining entry instead of closing before its reader exits.
  let drainingCloses = 0;
  let closedBeforeReaderDone = false;
  let readerFinished = false;
  const drainingBrowser = makeFakeBrowser();
  drainingBrowser.close = async () => {
    drainingCloses++;
    if (!readerFinished) closedBeforeReaderDone = true;
  };
  current = drainingBrowser;
  const pool4 = new BrowserPool({}, 2, 2, 32);
  const lease4 = await pool4.acquire(signal);
  const drainReadReady = deferred();
  const drainReadGate = deferred();
  const drainRead = lease4.scheduler.runRead(signal, async () => {
    drainReadReady.resolve();
    await drainReadGate.promise;
    readerFinished = true;
  });
  await drainReadReady.promise;
  (lease4.browser as unknown as { closed: boolean }).closed = true;
  const release4 = lease4.release();
  await tick();
  const closingPool = pool4.close();
  await tick();
  assert.equal(drainingCloses, 0);
  drainReadGate.resolve();
  await Promise.all([drainRead, release4, closingPool]);
  assert.equal(closedBeforeReaderDone, false);
  assert.equal(drainingCloses, 1);

  // 5. Full shared pool: cancelling an acquire waiting on a slow-closing browser never holds the
  //    global gate, so healthy browsers still release and serve new allocations immediately.
  const slowAGate = deferred();
  const slowAEntered = deferred();
  const slowA = makeFakeBrowser();
  slowA.close = async () => {
    slowAEntered.resolve();
    await slowAGate.promise;
  };
  current = slowA;
  const pool5 = new BrowserPool({}, 2, 2, 32);
  const aLease1 = await pool5.acquire(signal);
  const aLease2 = await pool5.acquire(signal);
  current = makeFakeBrowser();
  const bLease1 = await pool5.acquire(signal);
  const bLease2 = await pool5.acquire(signal);
  (slowA as unknown as { closed: boolean }).closed = true;
  await aLease1.release();
  const slowReleaseA2 = aLease2.release();
  await slowAEntered.promise;

  // Browser B is full (2/2) and Browser A is slowly closing: new acquire waits on A then cancels.
  const waitCtrl = new AbortController();
  const cancelledAcquire = pool5.acquire(waitCtrl.signal);
  await tick();
  waitCtrl.abort();
  await assert.rejects(cancelledAcquire, { name: 'AbortError' });

  // Healthy Browser B releases a lease and a fresh acquire reuses B immediately while A still closes!
  let releasedB1 = false;
  const relB1 = bLease1.release().then(() => {
    releasedB1 = true;
  });
  await tick();
  assert.equal(releasedB1, true);
  let reusedB = false;
  const freshAcquire = pool5.acquire(signal).then((alloc) => {
    reusedB = true;
    return alloc;
  });
  await tick();
  assert.equal(reusedB, true);
  const bLease3 = await freshAcquire;
  assert.equal(bLease3.browser, bLease2.browser);

  slowAGate.resolve();
  await Promise.all([relB1, slowReleaseA2, bLease2.release(), bLease3.release()]);
  await pool5.close();
});

test('BrowserMcpSession closes late cancelled ProxyForwarder and isolates fresh callers from abandoned startup', async (t) => {
  const signal = new AbortController().signal;

  // 1. Cancelled standalone startup closes late-resolving ProxyForwarder exactly once.
  const lateProxy = deferred<{ url: string; close(): Promise<void> }>();
  const proxyEntered = deferred();
  t.mock.method(Browser, 'launch', async () => {
    throw new Error('launch should not be called');
  });
  t.mock.method(ProxyForwarder, 'create', () => {
    proxyEntered.resolve();
    return lateProxy.promise as never;
  });
  const proxySession = new BrowserMcpSession({ proxy: 'http://user:pass@localhost:8000' });
  const ctrl = new AbortController();
  const pending = proxySession.getBrowser(ctrl.signal);
  await proxyEntered.promise;
  ctrl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await tick();
  let proxyCloses = 0;
  lateProxy.resolve({
    url: 'http://127.0.0.1:12121',
    close: async () => {
      proxyCloses++;
    },
  });
  await tick();
  await proxySession.dispose();
  assert.equal(proxyCloses, 1);

  // 2. A fresh caller arriving while an abandoned cold launch cleans up does not inherit the abort.
  await using chrome = await ScriptedChrome.start();
  const gate = deferred();
  const entered = deferred();
  let calls = 0;
  const session = new BrowserMcpSession({
    acquire: async (s) => {
      if (++calls === 1) {
        entered.resolve();
        await gate.promise;
        s.throwIfAborted();
      }
      const browser = await chrome.connect();
      return {
        browser,
        scheduler: new BrowserScheduler(),
        release: () => browser.close(),
      };
    },
  });
  t.after(async () => {
    gate.resolve();
    await session.dispose();
  });
  const abortA = new AbortController();
  const first = session.run(abortA.signal, async () => 1, true);
  await entered.promise;
  abortA.abort(new Error('only request A cancelled'));
  await assert.rejects(first, /only request A/);
  const second = session.run(signal, async () => 2, true);
  await tick();
  gate.resolve();
  assert.equal(await second, 2);
  assert.equal(calls, 2);

  // 3. Interrupt-lane queries (such as browser_tabs) do not count themselves in queuedOperations.
  const idleQueued = await session.interrupt(signal, async () => session.status().queuedOperations);
  assert.equal(idleQueued, 0);
  const opEntered = deferred();
  const opGate = deferred();
  const activeOp = session.run(
    signal,
    async () => {
      opEntered.resolve();
      await opGate.promise;
    },
    { mode: 'read' },
  );
  await opEntered.promise;
  const busyQueued = await session.interrupt(signal, async () => session.status().queuedOperations);
  assert.equal(busyQueued, 1);
  opGate.resolve();
  await activeOp;
});

test('CLI snap --since omits mode to preserve MCP baseline full/viewport scope and filters', async () => {
  const signal = new AbortController().signal;
  const built = await buildCliPlan(['snap', '--since', 's1'], '');
  assert.equal(built.plan.kind, 'tool');
  assert.equal('mode' in built.plan.toolArgs, false);
  const exec = {
    boundedSignal: <T>(fn: (s: AbortSignal) => Promise<T>) => fn(signal),
    remaining: () => ({}),
  };
  for (const viewportOnly of [true, false]) {
    const capture = async (args: Record<string, unknown>) => {
      let capturedQuery: unknown;
      const stop = new Error('stop after planning');
      const session = {
        resolveTab: async () => ({ id: 't1' }),
        tabAlias: (x: string) => x,
        snapshotScopeById: () => ({
          interactiveOnly: false,
          viewportOnly,
          includeBoxes: true,
          limit: 10,
          roles: ['button'],
        }),
        snapshotDiffQuery: async (_tab: unknown, query: unknown) => {
          capturedQuery = query;
          throw stop;
        },
      };
      await assert.rejects(
        opSnapshot({ session } as never, { offset: 0, ...args } as never, signal, exec as never),
        (err) => err === stop,
      );
      return capturedQuery;
    };
    assert.deepEqual(await capture(built.plan.toolArgs), await capture({ since: 's1' }));
  }
});

test('Element.dragTo fails before press when source becomes unhittable, watches target child frame, and fires HTML5 onFirstDispatch once', async () => {
  await using chrome = await ScriptedChrome.start();
  const packets: string[] = [];
  for (const method of [
    'Page.bringToFront',
    'Input.setInterceptDrags',
    'Input.dispatchMouseEvent',
    'Input.dispatchDragEvent',
  ] as const) {
    chrome.handle(method, (params) => {
      packets.push(String((params as { type?: string } | undefined)?.type ?? method));
    });
  }
  await using browser = await chrome.connect({ timeout: 2000 });
  const tab = browser.tabs[0]!;
  chrome.emit(
    'Page.frameNavigated',
    {
      frame: {
        id: 'drag-child',
        parentId: tab.mainFrame.id,
        loaderId: 'child-1',
        url: 'https://example.test/child',
        domainAndRegistry: 'example.test',
        securityOrigin: 'https://example.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
      type: 'Navigation',
    },
    tab.session.id,
  );
  for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'drag-child'); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const child = tab.frames.find((fr) => fr.id === 'drag-child')!;

  const makeEl = (frame: typeof tab.mainFrame, id: number) =>
    new Element(frame, id, frame.generation, frame.session);

  // 1. Source unhittable after target scroll fails with ActionabilityError and emits no mousePressed.
  const src1 = makeEl(tab.mainFrame, 1);
  const dst1 = makeEl(tab.mainFrame, 2);
  src1.clickablePoint = async () => ({ x: 5, y: 5 });
  dst1.clickablePoint = async () => ({ x: 20, y: 20 });
  (src1 as unknown as { localPoint: () => Promise<undefined> }).localPoint = async () => undefined;
  packets.length = 0;
  await assert.rejects(
    src1.dragTo(dst1, { mode: 'pointer', timeout: 500 }),
    (err: unknown) => err instanceof InputActionError && err.cause instanceof ActionabilityError,
  );
  assert.equal(packets.includes('mousePressed'), false);

  // 2. HTML5 drag fires onFirstDispatch exactly once.
  const src2 = makeEl(tab.mainFrame, 3);
  const dst2 = makeEl(tab.mainFrame, 4);
  src2.clickablePoint = async () => ({ x: 5, y: 5 });
  dst2.clickablePoint = async () => ({ x: 20, y: 20 });
  (src2 as unknown as { localPoint: () => Promise<{ x: number; y: number }> }).localPoint =
    async () => ({ x: 5, y: 5 });
  packets.length = 0;
  let firstDispatches = 0;
  await src2.dragTo(dst2, { mode: 'html5', onFirstDispatch: () => firstDispatches++ });
  assert.ok(packets.includes('drop'));
  assert.equal(firstDispatches, 1);

  // 3. Target child-frame navigation interrupts drag before drop.
  const src3 = makeEl(tab.mainFrame, 5);
  const dst3 = makeEl(child, 6);
  src3.clickablePoint = async () => ({ x: 5, y: 5 });
  dst3.clickablePoint = async () => {
    chrome.emit(
      'Page.frameNavigated',
      {
        frame: {
          id: 'drag-child',
          parentId: tab.mainFrame.id,
          loaderId: 'child-2',
          url: 'https://example.test/child-nav',
          domainAndRegistry: 'example.test',
          securityOrigin: 'https://example.test',
          mimeType: 'text/html',
          secureContextType: 'Secure',
          crossOriginIsolatedContextType: 'NotIsolated',
          gatedAPIFeatures: [],
        },
        type: 'Navigation',
      },
      tab.session.id,
    );
    for (let i = 0; i < 80 && child.loaderId !== 'child-2'; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    return { x: 30, y: 30 };
  };
  (src3 as unknown as { localPoint: () => Promise<{ x: number; y: number }> }).localPoint =
    async () => ({ x: 5, y: 5 });
  packets.length = 0;
  await assert.rejects(src3.dragTo(dst3, { mode: 'pointer', timeout: 500 }), InputActionError);
  assert.equal(packets.includes('mousePressed'), false);

  // 4. Locator.dragTo fails fast when the caller-supplied target Element is already stale or goes
  // stale mid-attempt instead of spinning retrying the source locator until timeout.
  const staleTarget = new Element(tab.mainFrame, 777, tab.mainFrame.generation - 1, tab.session);
  let queryCalls = 0;
  const origQueryAll = tab.mainFrame.queryAll.bind(tab.mainFrame);
  tab.mainFrame.queryAll = async (...args) => {
    queryCalls++;
    return origQueryAll(...args);
  };
  const t0 = performance.now();
  await assert.rejects(
    tab.mainFrame.locator('#src').dragTo(staleTarget, { timeout: 2_000 }),
    StaleElementError,
  );
  assert.equal(queryCalls, 0);
  assert.ok(performance.now() - t0 < 500);

  const liveSource = new Element(tab.mainFrame, 501, tab.mainFrame.generation, tab.session);
  const liveChildTarget = new Element(child, 502, child.generation, child.session);
  liveSource.dragTo = async (dst) => {
    chrome.emit(
      'Page.frameNavigated',
      {
        frame: {
          id: 'drag-child',
          parentId: tab.mainFrame.id,
          loaderId: 'child-3',
          url: 'https://example.test/child-nav-3',
          domainAndRegistry: 'example.test',
          securityOrigin: 'https://example.test',
          mimeType: 'text/html',
          secureContextType: 'Secure',
          crossOriginIsolatedContextType: 'NotIsolated',
          gatedAPIFeatures: [],
        },
        type: 'Navigation',
      },
      tab.session.id,
    );
    for (let i = 0; i < 80 && child.loaderId !== 'child-3'; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    if ('frame' in dst) dst.assertValid();
    return { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, html5: false };
  };
  tab.mainFrame.queryAll = async () => {
    queryCalls++;
    return [liveSource];
  };
  const t1 = performance.now();
  await assert.rejects(
    tab.mainFrame.locator('#src').dragTo(liveChildTarget, { timeout: 2_000 }),
    StaleElementError,
  );
  assert.equal(queryCalls, 1);
  assert.ok(performance.now() - t1 < 500);
});

test('Tab.setEnvironment surfaces worker auto-attach failures and rolls back rejected protocol overrides', async (t) => {
  await using chrome = await ScriptedChrome.start();
  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  t.mock.method(tab, 'inspectEnvironment', async () => ({}));

  // 1. Target.setAutoAttach failure propagates and resets memoized promise so retries succeed.
  let failAutoAttach = true;
  chrome.handle('Target.setAutoAttach', () => {
    if (failAutoAttach) throw new Error('worker setup denied');
  });
  chrome.handle('Emulation.setTimezoneOverride', ({ timezoneId }) => {
    if (timezoneId === 'Europe/Paris') throw new Error('cannot set Paris');
  });
  chrome.handle('Emulation.setUserAgentOverride', () => {});

  await assert.rejects(tab.setEnvironment({ timezone: 'Asia/Tokyo' }), /worker setup denied/);
  failAutoAttach = false;
  await tab.setEnvironment({ timezone: 'Asia/Tokyo' });
  assert.equal(tab.environmentState().requested.timezone, 'Asia/Tokyo');

  // 2. Protocol error on timezone rolls back requested config so subsequent language update works.
  await assert.rejects(tab.setEnvironment({ timezone: 'Europe/Paris' }), /cannot set Paris/);
  await tab.setEnvironment({ acceptLanguage: 'fr-FR' });
  assert.equal(tab.environmentState().requested.timezone, 'Asia/Tokyo');
  assert.equal(tab.environmentState().requested.acceptLanguage, 'fr-FR');
});

test('TargetWorldRegistry prunes cold-failure bursts within cap and Frame.evaluate preserves networkIdle on context loss', async () => {
  await using chrome = await ScriptedChrome.start();
  await using browser = await chrome.connect({ timeout: 4000 });
  const tab = browser.tabs[0]!;

  // 1. Burst of 280 concurrent cold failures leaves zero stale slots in TargetWorldRegistry.
  const gate = deferred();
  chrome.handle('Page.createIsolatedWorld', async () => {
    await gate.promise;
    throw new Error('cold failure');
  });
  const makeWorld = (suffix: string | number) =>
    new IsolatedWorld(tab.session, {
      scope: 'target',
      targetId: tab.id,
      frameId: tab.mainFrame.id,
      worldName: `w-${suffix}`,
      verification: 'none',
    });
  const worlds = Array.from({ length: 280 }, (_, i) => makeWorld(i));
  const pending = worlds.map((w) => w.context({ timeout: 3000 }));
  await tick();
  gate.resolve();
  const settled = await Promise.allSettled(pending);
  assert.ok(settled.every((r) => r.status === 'rejected'));
  for (const w of worlds) w.dispose();
  assert.equal(existingTargetRegistry(tab.session.connection)?.slots.size ?? 0, 0);

  // 2. Same-document execution context loss in Frame.evaluate preserves networkIdleLoader.
  const loader = tab.mainFrame.loaderId;
  assert.ok(loader);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 777 }));
  chrome.handle('Runtime.evaluate', () => {
    throw new Error('Cannot find context with specified id');
  });
  chrome.emit(
    'Page.lifecycleEvent',
    { name: 'networkIdle', loaderId: loader, frameId: tab.mainFrame.id, timestamp: 1 },
    tab.session.id,
  );
  await tab.mainFrame.context('isolated');
  assert.equal(tab.mainFrame.networkIdleLoader, loader);
  await assert.rejects(
    tab.mainFrame.evaluate('1', undefined, { world: 'isolated' }),
    /Cannot find context/,
  );
  assert.equal(tab.mainFrame.networkIdleLoader, loader);
});

test('human-mode select keeps inspection pure, guards before focus, falls back only on false focus, and preserves dispatch semantics', async () => {
  // 1. Pure read-only inspectSelectElement never calls focus() in human mode.
  let vmFocusCalls = 0;
  class VmSelect {
    options = ['a', 'b'].map((value) => ({ value, matches: () => false }));
    selectedIndex = 0;
    multiple = false;
    getAttribute() {
      return null;
    }
    matches() {
      return false;
    }
    focus() {
      vmFocusCalls++;
    }
    getRootNode() {
      return { activeElement: this };
    }
  }
  const inspect = runInNewContext(`(${inspectSelectElement.toString()})`, {
    HTMLSelectElement: VmSelect,
  }) as (
    el: unknown,
    opts: { requested: string[]; human: boolean },
  ) => { ok: boolean; mode: string };
  const outcome = inspect(new VmSelect(), { requested: ['b'], human: true });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.mode, 'keyboard');
  assert.equal(vmFocusCalls, 0);

  // 2. Guard rejection after inspect prevents focus; clean false focus falls back to DOM;
  //    protocol error during focus propagates without DOM fallback; focus never triggers onFirstDispatch.
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 11 }));
  chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: '11.1.1' } }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  tab.setInputPolicy({ mode: 'human', pressDelay: [0, 0], pause: [0, 0] });
  const el = new Element(tab.mainFrame, 42, tab.mainFrame.generation, tab.session);

  let focusRpcCalls = 0;
  let domApplyCalls = 0;
  let focusBehavior: 'false' | 'throw' = 'false';
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params.functionDeclaration ?? '');
    if (fn.includes('inspectSelectElement')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'keyboard', delta: 1, targetIndex: 1, targetValue: 'b' },
        },
      };
    }
    if (fn.includes('focusSelectElement')) {
      focusRpcCalls++;
      if (focusBehavior === 'throw') {
        throw new ProtocolError(
          'Runtime.callFunctionOn',
          -32000,
          'Execution context was destroyed',
        );
      }
      return { result: { type: 'boolean', value: false } };
    }
    if (fn.includes('matchedIndices')) {
      domApplyCalls++;
      return { result: { type: 'object', value: { ok: true, values: ['b'] } } };
    }
    return { result: { type: 'boolean', value: true } };
  });

  // 2a. Post-inspect guard rejects right before focus -> zero focus RPC, zero dispatch.
  let dispatches = 0;
  let beforeChecks = 0;
  await assert.rejects(
    el.select(['b'], {
      onFirstDispatch: () => dispatches++,
      guard: (cp) => {
        if (cp.type === 'step' && cp.phase === 'before' && ++beforeChecks === 2) {
          throw new ActionabilityError('target drifted before focus');
        }
      },
    }),
    (err: unknown) =>
      err instanceof InputActionError &&
      err.cause instanceof ActionabilityError &&
      /drifted before focus/.test(err.cause.message),
  );
  assert.equal(focusRpcCalls, 0);
  assert.equal(domApplyCalls, 0);
  assert.equal(dispatches, 0);

  // 2b. Clean focus() returning false falls back to applyDomSelect and fires onFirstDispatch once (on DOM apply).
  focusBehavior = 'false';
  const values = await el.select(['b'], { onFirstDispatch: () => dispatches++ });
  assert.deepEqual(values, ['b']);
  assert.equal(focusRpcCalls, 1);
  assert.equal(domApplyCalls, 1);
  assert.equal(dispatches, 1);

  // 2c. Context loss during focus propagates directly without falling back to applyDomSelect.
  focusBehavior = 'throw';
  await assert.rejects(
    el.select(['b'], { onFirstDispatch: () => dispatches++ }),
    (err: unknown) => err instanceof InputActionError,
  );
  assert.equal(focusRpcCalls, 2);
  assert.equal(domApplyCalls, 1);
  assert.equal(dispatches, 1);
});
