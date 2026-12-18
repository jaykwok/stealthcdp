import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Browser, Download, ProtocolError } from '../../src/index.ts';
import { BrowserProcess } from '../../src/browser/launcher.ts';
import { WebSocketTransport } from '../../src/transport/websocket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { poll } from '../../src/utils.ts';
import { expect } from '../fixtures/expect.ts';

test('unattached downloads use a known context or a single unambiguous download directory', async (t) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'stealthcdp-download-'));
  await using chrome = await ScriptedChrome.start({ defaultBrowserContextId: 'default-id' });
  chrome.handle('Browser.setDownloadBehavior', () => {});
  await using browser = await chrome.connect({ attach: 'created' });
  const isolated = await browser.newContext();
  const unconfigured = await browser.newContext();
  const otherDir = join(dir.path, 'other');
  await isolated.setDownloadDirectory(otherDir);
  const received: Download[] = [];
  const progress = Download.prototype.progress;
  t.mock.method(
    Download.prototype,
    'progress',
    function (this: Download, state: Download['status']) {
      received.push(this);
      progress.call(this, state);
    },
  );
  const complete = async (
    frameId: string,
    guid: string,
    state: 'completed' | 'canceled' = 'completed',
  ) => {
    chrome.emit('Browser.downloadWillBegin', {
      frameId,
      guid,
      url: 'https://example.test/file',
      suggestedFilename: '附件.pdf',
    });
    chrome.emit('Browser.downloadProgress', { guid, state, totalBytes: 1, receivedBytes: 1 });
    await browser.cdp.send('Browser.getVersion');
  };

  // A known but unconfigured or foreign context must never borrow the only directory.
  await complete(chrome.addPage({ browserContextId: unconfigured.id }), 'disabled');
  await complete(chrome.addPage({ browserContextId: 'unknown' }), 'foreign');
  await complete('unmapped-child', 'single', 'canceled');
  assert.deepEqual(
    received.map((d) => d.guid),
    ['single'],
  );
  assert.equal(received[0]!.status, 'canceled');
  assert.equal(received[0]!.directory, otherDir);

  await browser.defaultContext.setDownloadDirectory(dir.path);
  await complete('gone', 'ambiguous');
  await writeFile(join(otherDir, 'isolated'), 'a');
  await writeFile(join(dir.path, 'manual'), 'b');
  await complete(chrome.addPage({ browserContextId: isolated.id }), 'isolated');
  await complete(chrome.addPage({ browserContextId: 'default-id' }), 'manual');
  assert.deepEqual(
    received.map((d) => d.guid),
    ['single', 'isolated', 'manual'],
  );
  assert.equal(await received[1]!.path(), join(otherDir, '附件.pdf'));
  assert.equal(await received[2]!.path(), join(dir.path, '附件.pdf'));
  assert.equal(await readFile(join(dir.path, '附件.pdf'), 'utf8'), 'b');

  await isolated.setDownloadDirectory(dir.path);
  await complete('gone', 'shared', 'canceled');
  assert.equal(received.at(-1)!.guid, 'shared');
  assert.equal(browser.tabs.length, 0);
});

test('a page that closes during the initial attachment does not fail connect()', async () => {
  await using chrome = await ScriptedChrome.start();
  const page = {
    type: 'page',
    title: '',
    url: 'about:blank',
    attached: false,
    canAccessOpener: false,
  };
  // The popup is listed, then closes before the library attaches to it.
  chrome.handle('Target.getTargets', () => ({
    targetInfos: [
      { ...page, targetId: 'page-1' },
      { ...page, targetId: 'popup' },
    ],
  }));
  const errors: unknown[] = [];
  await using browser = await chrome.connect({ onError: (error) => errors.push(error) });
  assert.deepEqual(
    browser.tabs.map((tab) => tab.id),
    ['page-1'],
  );
  assert.deepEqual(errors, []);
});

test('reattaching a detached page replaces its closed Tab and shares concurrent attaches', async () => {
  await using chrome = await ScriptedChrome.start({ pages: [{ url: 'https://app.test/' }] });
  await using browser = await chrome.connect();
  const first = browser.tabs[0]!;
  const frame = first.mainFrame;
  assert.equal(await browser.attachTarget(first.id), first);
  await browser.cdp.send('Target.detachFromTarget', { sessionId: first.session.id! });
  assert.equal(first.closed, true);
  assert.ok(browser.pageTargets.some((info) => info.targetId === first.id));
  const before = chrome.commands.filter((c) => c.method === 'Target.attachToTarget').length;
  chrome.attachReplyDelayMs = 30;

  const [adopted, concurrent] = await Promise.all([
    browser.attachTarget(first.id),
    browser.attachTarget(first.id),
  ]);
  assert.equal(adopted.closed, false);
  assert.notEqual(adopted, first);
  assert.notEqual(adopted.session.id, first.session.id);
  assert.equal(concurrent, adopted);
  assert.equal(await browser.attachTarget(first.id), adopted);
  assert.equal(adopted.context, first.context);
  assert.equal(adopted.url, 'https://app.test/');
  assert.deepEqual(browser.tabs, [adopted]);
  assert.equal(frame.detached, true);
  assert.deepEqual(first.frames, []);
  assert.equal(
    chrome.commands.filter((c) => c.method === 'Target.attachToTarget').length,
    before + 1,
  );
  assert.ok(!chrome.commands.some((c) => c.method === 'Target.closeTarget'));
  chrome.assertDone();
});

test('a failed reattach leaves the page available for another attempt', async () => {
  await using chrome = await ScriptedChrome.start();
  await using browser = await chrome.connect();
  const first = browser.tabs[0]!;
  await browser.cdp.send('Target.detachFromTarget', { sessionId: first.session.id! });
  chrome.replyOnce('Target.attachToTarget', () => {
    throw new ProtocolError('Target.attachToTarget', -32000, 'Injected reattach failure');
  });
  await assert.rejects(browser.attachTarget(first.id), /Injected reattach failure/);
  assert.deepEqual(browser.tabs, []);
  assert.deepEqual(first.frames, []);
  assert.ok(browser.pageTargets.some((info) => info.targetId === first.id));

  const adopted = await browser.attachTarget(first.id);
  assert.equal(adopted.closed, false);
  assert.notEqual(adopted, first);
  assert.equal(adopted.id, first.id);
  assert.notEqual(adopted.session.id, first.session.id);
  assert.deepEqual(browser.tabs, [adopted]);
  chrome.assertDone();
});

test('a failed close() can be retried, and release() stays refused once closing began', async (t) => {
  await using chrome = await ScriptedChrome.start();
  let attempts = 0;
  t.mock.method(BrowserProcess, 'start', async () => ({
    endpoint: chrome.endpoint,
    transport: await WebSocketTransport.connect(chrome.endpoint),
    process: {
      released: false,
      detached: true,
      diagnostics: { exited: false },
      captureDiagnostics: async () => {},
      waitForExit: async () => true,
      close: async () => {
        if (++attempts === 1) throw new Error('Chrome is still running');
      },
    },
  }));
  chrome.handle('Browser.close', () => {});
  const browser = await Browser.launch({ attach: 'none', headless: true, timeout: 1000 });
  await assert.rejects(browser.close(), /still running/);
  await assert.rejects(browser.release(), /already closing/);
  await browser.close();
  assert.equal(attempts, 2);
});

test('release() refuses a browser on a virtual display before giving anything up', async (t) => {
  await using chrome = await ScriptedChrome.start();
  let released = 0;
  t.mock.method(BrowserProcess, 'start', async () => ({
    endpoint: chrome.endpoint,
    transport: await WebSocketTransport.connect(chrome.endpoint),
    process: {
      released: false,
      detached: true,
      virtualDisplay: true,
      diagnostics: { exited: false },
      captureDiagnostics: async () => {},
      waitForExit: async () => true,
      release: async () => {
        released++;
      },
      close: async () => {},
    },
  }));
  chrome.handle('Browser.close', () => {});
  const browser = await Browser.launch({ attach: 'none', headless: true, timeout: 1000 });
  await assert.rejects(browser.release(), /virtual display/);
  assert.equal(released, 0);
  assert.equal(browser.owned, true);
  assert.equal(browser.closed, false);
  await browser.close();
});

test('a lost connection stops the forwarders of the contexts Chrome disposes with it', async () => {
  await using chrome = await ScriptedChrome.start();
  const browser = await chrome.connect();
  const context = await browser.newContext({ proxy: 'http://user:secret@127.0.0.1:9' });
  const port = Number(new URL(context.proxy!.url).port);
  const reachable = () =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
  assert.equal(await reachable(), true);
  await browser.disconnect();
  await poll(async () => !(await reachable()) || undefined, { timeout: 2000 }, 'forwarder close');
});

test('a failed BrowserContext.close() keeps the context registered and can be retried', async () => {
  await using chrome = await ScriptedChrome.start();
  let disposeCalls = 0;
  chrome.replyOnce('Target.disposeBrowserContext', () => {
    disposeCalls++;
    throw new ProtocolError('Target.disposeBrowserContext', -32000, 'Transient dispose failure');
  });
  chrome.handle('Target.disposeBrowserContext', () => {
    disposeCalls++;
  });
  await using browser = await chrome.connect();
  const context = await browser.newContext();
  await assert.rejects(context.close(), /Transient dispose failure/);
  assert.equal(disposeCalls, 1);
  assert.equal(context.closed, false);
  assert.equal(browser.contexts.includes(context), true);

  await context.close();
  assert.equal(disposeCalls, 2);
  assert.equal(context.closed, true);
  assert.equal(browser.contexts.includes(context), false);

  // Subsequent close is idempotent and sends no extra CDP command.
  await context.close();
  assert.equal(disposeCalls, 2);
});

test('browser-root worker auto-attach ignores waitingForDebugger:false so manual attachSession is not detached', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Runtime.runIfWaitingForDebugger', () => {});
  const detachedSessions: string[] = [];
  chrome.handle('Target.detachFromTarget', (params) => {
    detachedSessions.push(String(params?.sessionId ?? ''));
  });

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  await browser.ensureWorkerAutoAttach();
  detachedSessions.length = 0;

  // 1. Manual attach emits Target.attachedToTarget with waitingForDebugger: false -> must NOT be detached!
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'manual-worker-1',
    waitingForDebugger: false,
    targetInfo: {
      targetId: 'worker-1',
      type: 'service_worker',
      title: 'SW',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
    },
  });
  await browser.cdp.send('Browser.getVersion');
  expect(detachedSessions).toEqual([]);

  // 2. Auto-attached worker paused at startup (waitingForDebugger: true) gets UA override + resume + detach.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'auto-worker-2',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 'worker-2',
      type: 'shared_worker',
      title: 'SharedWorker',
      url: 'https://app.test/shared.js',
      attached: true,
      canAccessOpener: false,
    },
  });
  await poll(async () => (detachedSessions.length === 1 ? true : undefined), { timeout: 2000 });
  expect(detachedSessions).toEqual(['auto-worker-2']);
});
