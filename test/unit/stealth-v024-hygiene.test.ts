import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { checkAudit, type AuditEvidence } from '../../benchmarks/audit-checks.ts';
import { Browser } from '../../src/browser/browser.ts';
import { ProtocolError } from '../../src/errors.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../../src/mcp/manager.ts';
import { encodePng } from '../../src/mcp/png.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { poll } from '../../src/utils.ts';
import { forbiddenAutomaticCommands } from '../fixtures/wire.ts';

const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;

const layoutMetrics: Protocol.Page.GetLayoutMetricsResponse = {
  layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
  visualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 0,
    pageY: 0,
    clientWidth: 800,
    clientHeight: 600,
    scale: 1,
    zoom: 1,
  },
  contentSize: { x: 0, y: 0, width: 800, height: 600 },
  cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
  cssVisualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 0,
    pageY: 0,
    clientWidth: 800,
    clientHeight: 600,
    scale: 1,
    zoom: 1,
  },
  cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
};

function makeAxNode(
  nodeId: string,
  role: string,
  backendDOMNodeId: number,
  name: string,
): Protocol.Accessibility.AXNode {
  return {
    nodeId,
    ignored: false,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    backendDOMNodeId,
  };
}

function makeLayoutSnapshot(
  frameIds: readonly string[],
  backendIdsByFrame: readonly (readonly number[])[],
): Protocol.DOMSnapshot.CaptureSnapshotResponse {
  return {
    strings: [...frameIds],
    documents: frameIds.map((_, docIdx) => {
      const backendIds = backendIdsByFrame[docIdx] ?? [];
      return {
        frameId: docIdx,
        nodes: { backendNodeId: [...backendIds] },
        layout: {
          nodeIndex: backendIds.map((_, i) => i),
          bounds: backendIds.map((_, i) => [10, 10 + i * 40, 120, 30]),
        },
      };
    }),
  } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
}

async function scriptedMcp(t: TestContext, options: BrowserSessionManagerOptions = {}) {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});
  chrome.handle('Log.enable', () => {});
  chrome.handle('Log.disable', () => {});
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager({ toolset: 'classic', ...options });
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client(
    { name: 'v024-hygiene', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await manager.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const session = manager.session('alice', id);
  return { chrome, browser, manager, session, client, tool };
}

test('resolveWorkerEnvironment matches Chrome non-empty defaultBrowserContextId while isolating other BrowserContexts', async (t) => {
  await using chrome = await ScriptedChrome.start();
  const defaultCtxId = 'CHROME-DEFAULT-CTX-001';
  const isolatedCtxId = 'CHROME-ISOLATED-CTX-002';
  chrome.handle('Target.getBrowserContexts', () => ({
    browserContextIds: [isolatedCtxId],
    defaultBrowserContextId: defaultCtxId,
  }));
  chrome.handle('Target.createBrowserContext', () => ({ browserContextId: isolatedCtxId }));
  chrome.handle('Target.disposeBrowserContext', () => {});
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Emulation.setTimezoneOverride', () => {});
  chrome.handle('Emulation.setLocaleOverride', () => {});
  chrome.handle('Runtime.runIfWaitingForDebugger', () => {});
  chrome.handle('Target.detachFromTarget', () => {});

  await using browser = await chrome.connect();
  const defaultTab = browser.tabs[0]!;
  t.mock.method(defaultTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await defaultTab.setEnvironment({
    userAgent: 'Default-UA/1.0',
    acceptLanguage: 'fr-FR,fr',
    timezone: 'America/New_York',
  });

  const isolatedCtx = await browser.newContext();
  const isolatedTab = await isolatedCtx.newTab();
  t.mock.method(isolatedTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await isolatedTab.setEnvironment({
    userAgent: 'Isolated-UA/2.0',
    timezone: 'Asia/Tokyo',
  });

  chrome.commands.length = 0;

  // 1. Default-context SharedWorker & ServiceWorker carry Chrome's non-empty defaultBrowserContextId.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-default',
      type: 'service_worker',
      title: 'SW',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'shared-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-shared-default',
      type: 'shared_worker',
      title: 'Shared',
      url: 'https://app.test/shared.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });

  // 2. Isolated-context ServiceWorker receives ONLY isolatedCtx overrides.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-isolated',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-isolated',
      type: 'service_worker',
      title: 'SW-Iso',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });

  // 3. Unknown foreign context must receive neither tab's overrides (only baseEnvironment).
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-foreign',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-foreign',
      type: 'service_worker',
      title: 'SW-Foreign',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'FOREIGN-CTX-999',
    },
  });

  // 4. Manual attach (waitingForDebugger: false) must remain untouched.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-manual',
    waitingForDebugger: false,
    targetInfo: {
      targetId: 't-sw-manual',
      type: 'service_worker',
      title: 'SW-Manual',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });

  // 5. Unrecognized context ID previously passed through resolveContext() must NOT alias defaultContext.
  await browser.resolveContext('UNLISTED-CTX-888', { timeout: 2000 });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-unlisted-cached',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-unlisted-cached',
      type: 'service_worker',
      title: 'SW-Unlisted',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'UNLISTED-CTX-888',
    },
  });

  // 6. Late Worker event arriving WHILE isolatedCtx.close() is in flight must NOT receive overrides,
  //    and if close() fails, the context recovers cleanly before a subsequent successful close().
  let rejectClose: ((err: Error) => void) | undefined;
  chrome.replyOnce(
    'Target.disposeBrowserContext',
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectClose = reject;
      }),
  );
  const closingPromise = isolatedCtx.close();
  await poll(async () => (rejectClose ? true : undefined), { timeout: 2000 });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-closing-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-closing-ctx',
      type: 'service_worker',
      title: 'SW-Closing',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-closing-ctx',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );
  rejectClose!(new Error('dispose rejected'));
  await assert.rejects(() => closingPromise, /dispose rejected/);

  // After a refused close(), isolatedCtx recovers and its Workers receive isolated overrides again.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-recovered-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-recovered-ctx',
      type: 'service_worker',
      title: 'SW-Recovered',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-recovered-ctx',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );

  // 7. Late Worker event arriving after isolatedCtx is closed must NOT match defaultContext or stale tab.
  await isolatedCtx.close();
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-disposed-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-disposed-ctx',
      type: 'service_worker',
      title: 'SW-Disposed',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });

  await poll(
    async () => {
      const detached = chrome.commands.filter((c) => c.method === 'Target.detachFromTarget');
      return detached.length === 8 ? true : undefined;
    },
    { timeout: 2000 },
  );

  const bySession = (sid: string) =>
    chrome.commands
      .filter((c) => c.sessionId === sid)
      .map((c) => ({ method: c.method, params: c.params }));

  assert.deepEqual(bySession('sw-default'), [
    {
      method: 'Emulation.setUserAgentOverride',
      params: { userAgent: 'Default-UA/1.0', acceptLanguage: 'fr-FR,fr' },
    },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/New_York' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('shared-default'), [
    {
      method: 'Emulation.setUserAgentOverride',
      params: { userAgent: 'Default-UA/1.0', acceptLanguage: 'fr-FR,fr' },
    },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/New_York' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-isolated'), [
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Isolated-UA/2.0' } },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-foreign'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-unlisted-cached'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-closing-ctx'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-recovered-ctx'), [
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Isolated-UA/2.0' } },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-disposed-ctx'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-manual'), []);
  assert.equal(
    chrome.commands.some(
      (c) =>
        c.method === 'Target.detachFromTarget' &&
        (c.params as { sessionId?: string })?.sessionId === 'sw-manual',
    ),
    false,
  );
});

test('unlisted foreign BrowserContext Tab never leaks overrides back into defaultContext Workers', async (t) => {
  await using chrome = await ScriptedChrome.start({
    defaultBrowserContextId: 'KNOWN-DEFAULT',
    pages: [{ browserContextId: 'KNOWN-DEFAULT' }, { browserContextId: 'UNLISTED-FOREIGN' }],
  });
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Emulation.setTimezoneOverride', () => {});
  chrome.handle('Runtime.runIfWaitingForDebugger', () => {});
  chrome.handle('Target.detachFromTarget', () => {});

  await using browser = await chrome.connect();
  const unlistedTab = browser.tabs.find(
    (tab) => browser.targetInfo.get(tab.id)?.browserContextId === 'UNLISTED-FOREIGN',
  )!;
  assert.ok(unlistedTab);
  t.mock.method(unlistedTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await unlistedTab.setEnvironment({
    userAgent: 'Unlisted-UA/9.0',
    timezone: 'Asia/Seoul',
  });

  chrome.commands.length = 0;
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-known-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-known-default',
      type: 'service_worker',
      title: 'SW-Default',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'KNOWN-DEFAULT',
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-known-default',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );

  assert.deepEqual(
    chrome.commands
      .filter((c) => c.sessionId === 'sw-known-default')
      .map((c) => ({ method: c.method, params: c.params })),
    [{ method: 'Runtime.runIfWaitingForDebugger', params: undefined }],
  );
});

test('Network.disable respects ownership across MCP capture, explicit enable, waitForResponse, headers, cache and offline', async (t) => {
  const f = await scriptedMcp(t);
  const { chrome, session, tool } = f;
  chrome.handle('Network.setExtraHTTPHeaders', () => {});
  chrome.handle('Network.setCacheDisabled', () => {});
  chrome.handle('Network.emulateNetworkConditions', () => {});

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);
  const count = (method: string) => chrome.commands.filter((c) => c.method === method).length;

  // 1. Exclusive MCP capture start -> stop sends Network.enable then Network.disable.
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  assert.equal(tab.network.networkEnabled, true);
  assert.equal(count('Network.enable'), 1);
  assert.equal(count('Network.disable'), 0);

  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(tab.network.networkEnabled, false);
  assert.equal(count('Network.disable'), 1);

  // Post-stop OOPIF attaching must NOT receive Network.enable.
  const oopifAfterStop = await f.browser.attachSession(tab.id);
  await tab.network.configure(oopifAfterStop);
  assert.equal(count('Network.enable'), 1);

  // 2. Explicit user tab.network.enable() survives MCP start -> stop even with 0 listeners.
  await tab.network.enable();
  assert.equal(tab.network.networkEnabled, true);
  const disablesBefore = count('Network.disable');
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(count('Network.disable'), disablesBefore);
  assert.equal(tab.network.networkEnabled, true);
  // Explicit user disable() releases it cleanly.
  assert.equal(await tab.network.disable(), true);
  assert.equal(count('Network.disable'), disablesBefore + 2); // main + oopifAfterStop
  assert.equal(tab.network.networkEnabled, false);

  // 3. Active waitForResponse keeps Network enabled across MCP start -> stop.
  const abortWait = new AbortController();
  const waiter = tab.network
    .waitForResponse(() => false, { signal: abortWait.signal, timeout: 5000 })
    .catch(() => {});
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  const disablesBeforeWaiterStop = count('Network.disable');
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeWaiterStop);
  assert.equal(tab.network.networkEnabled, true);
  abortWait.abort(new Error('done'));
  await waiter;
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);

  // 4. Extra HTTP headers keep Network enabled across MCP stop.
  await tab.network.setExtraHeaders({ 'x-stealth': '1' });
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  const disablesBeforeHeadersStop = count('Network.disable');
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeHeadersStop);
  assert.equal(await tab.network.disable(), false);
  await tab.network.setExtraHeaders({});
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);

  // 5. Cache disabled and offline mode each keep Network enabled across MCP stop.
  await tab.network.setCacheEnabled(false);
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  const disablesBeforeCacheStop = count('Network.disable');
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeCacheStop);
  await tab.network.setCacheEnabled(true);
  assert.equal(await tab.network.disable(), true);

  await tab.network.setOffline(true);
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  const disablesBeforeOfflineStop = count('Network.disable');
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeOfflineStop);
  await tab.network.setOffline(false);
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);
});

test('Network.disable handles rapid start/stop races, OOPIF churn and partial session failures', async (t) => {
  await using chrome = await ScriptedChrome.start();
  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});

  // 1. Rapid stop while Network.enable is still in flight waits for enable, then sends disable in order.
  let releaseEnable: (() => void) | undefined;
  chrome.replyOnce(
    'Network.enable',
    () =>
      new Promise<void>((resolve) => {
        releaseEnable = resolve;
      }),
  );
  const firstLease = tab.network.acquireCapture();
  await poll(async () => (releaseEnable ? true : undefined), { timeout: 2000 });
  const stopPromise = firstLease.release();
  releaseEnable!();
  await firstLease.ready;
  assert.equal(await stopPromise, true);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands
      .filter((c) => c.method === 'Network.enable' || c.method === 'Network.disable')
      .map((c) => c.method),
    ['Network.enable', 'Network.disable'],
  );

  // 2. Rapid start while Network.disable is still in flight queues enable strictly after disable.
  chrome.commands.length = 0;
  const lease1 = tab.network.acquireCapture();
  await lease1.ready;
  let releaseDisable: (() => void) | undefined;
  chrome.replyOnce(
    'Network.disable',
    () =>
      new Promise<void>((resolve) => {
        releaseDisable = resolve;
      }),
  );
  const disabling = lease1.release();
  await poll(async () => (releaseDisable ? true : undefined), { timeout: 2000 });
  const lease2 = tab.network.acquireCapture();
  releaseDisable!();
  const [disabledResult] = await Promise.all([disabling, lease2.ready]);
  assert.equal(disabledResult, false);
  assert.equal(tab.network.networkEnabled, true);
  assert.deepEqual(
    chrome.commands
      .filter((c) => c.method === 'Network.enable' || c.method === 'Network.disable')
      .map((c) => c.method),
    ['Network.enable', 'Network.disable', 'Network.enable'],
  );

  // 3. OOPIF attaches while enabled, then detaches mid-disable without leaving stale state.
  const oopif = await browser.attachSession(tab.id);
  await tab.network.configure(oopif);
  let releaseOopifDisable: (() => void) | undefined;
  chrome.handle('Network.disable', (_params, command) => {
    if (command.sessionId === oopif.id) {
      return new Promise<void>((resolve) => {
        releaseOopifDisable = resolve;
      });
    }
    return undefined;
  });
  const closing = lease2.release();
  await poll(async () => (releaseOopifDisable ? true : undefined), { timeout: 2000 });
  await oopif.detach();
  releaseOopifDisable!();
  assert.equal(await closing, true);
  assert.equal(tab.network.networkEnabled, false);

  // 4. Partial session failure during Network.disable keeps failed session marked active for clean retry.
  chrome.handle('Network.disable', () => {});
  const oopif2 = await browser.attachSession(tab.id);
  await tab.network.configure(oopif2);
  await tab.network.enable();
  chrome.commands.length = 0;

  let failOnce = true;
  chrome.handle('Network.disable', (_params, command) => {
    if (command.sessionId === oopif2.id && failOnce) {
      failOnce = false;
      throw new Error('transient disable error');
    }
    return undefined;
  });
  await assert.rejects(() => tab.network.disable(), ProtocolError);
  // Main session was disabled; oopif2 remains active so networkEnabled stays truthfully true.
  assert.equal(tab.network.networkEnabled, true);
  const firstAttempt = chrome.commands
    .filter((c) => c.method === 'Network.disable')
    .map((c) => c.sessionId);
  assert.deepEqual(firstAttempt, [tab.session.id, oopif2.id]);

  // Retry disables ONLY the failed session (oopif2) and succeeds.
  chrome.commands.length = 0;
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable').map((c) => c.sessionId),
    [oopif2.id],
  );
  await oopif2.detach();
});

test('MCP Network capture rolls back partial enable failures, retries failed stops and serializes in-flight config updates', async (t) => {
  const f = await scriptedMcp(t);
  const { chrome, browser, session, tool } = f;
  chrome.handle('Network.setExtraHTTPHeaders', () => {});
  chrome.handle('Network.setCacheDisabled', () => {});
  chrome.handle('Network.emulateNetworkConditions', () => {});

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);

  // 1. Partial enable failure (main succeeds, second session rejects) rolls back main session cleanly.
  const oopif = await browser.attachSession(tab.id);
  await tab.network.configure(oopif);
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif.id) throw new Error('oopif enable refused');
    return undefined;
  });
  chrome.commands.length = 0;
  const startFail = await tool('browser_devtools', {
    tabId,
    action: 'network',
    subAction: 'start',
  });
  assert.equal(startFail.isError, true);
  assert.equal(tab.network.responses.size, 0);
  assert.equal(tab.network.failures.size, 0);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable').map((c) => c.sessionId),
    [tab.session.id],
  );
  // Newly attached OOPIF after rolled-back start must NOT receive Network.enable.
  chrome.handle('Network.enable', () => {});
  chrome.commands.length = 0;
  const postRollbackOopif = await browser.attachSession(tab.id);
  await tab.network.configure(postRollbackOopif);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.enable'),
    [],
  );
  await postRollbackOopif.detach();

  // 2. Partial start failure must NOT disable a Network domain explicitly held by the user.
  await tab.network.enable();
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif.id) throw new Error('oopif enable refused');
    return undefined;
  });
  const oopif3 = await browser.attachSession(tab.id);
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif3.id) throw new Error('oopif3 enable refused');
    return undefined;
  });
  await tab.network.configure(oopif3);
  chrome.commands.length = 0;
  const startFailWithHolder = await tool('browser_devtools', {
    tabId,
    action: 'network',
    subAction: 'start',
  });
  assert.equal(startFailWithHolder.isError, true);
  assert.equal(tab.network.networkEnabled, true);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable'),
    [],
  );
  await oopif3.detach();
  await oopif.detach();
  chrome.handle('Network.enable', () => {});
  assert.equal(await tab.network.disable(), true);

  // 3. Transient Network.disable failure on MCP stop is retried on subsequent stop and recovers cleanly.
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  let failDisableOnce = true;
  chrome.handle('Network.disable', () => {
    if (failDisableOnce) {
      failDisableOnce = false;
      throw new Error('disable temporarily rejected');
    }
    return undefined;
  });
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(tab.network.networkEnabled, true);
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(tab.network.networkEnabled, false);

  // 4. In-flight setExtraHeaders / setCacheEnabled(false) / setOffline(true) vs concurrent MCP stop.
  chrome.handle('Network.disable', () => {});
  for (const scenario of [
    {
      name: 'headers',
      method: 'Network.setExtraHTTPHeaders' as const,
      apply: () => tab.network.setExtraHeaders({ 'x-race': '1' }),
      clear: () => tab.network.setExtraHeaders({}),
    },
    {
      name: 'cache',
      method: 'Network.setCacheDisabled' as const,
      apply: () => tab.network.setCacheEnabled(false),
      clear: () => tab.network.setCacheEnabled(true),
    },
    {
      name: 'offline',
      method: 'Network.emulateNetworkConditions' as const,
      apply: () => tab.network.setOffline(true),
      clear: () => tab.network.setOffline(false),
    },
  ]) {
    // 4a. Config succeeds after stop ran mid-flight -> Network MUST stay enabled and propagate to new OOPIFs.
    await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
    let releaseConfig: (() => void) | undefined;
    chrome.replyOnce(
      scenario.method,
      () =>
        new Promise<void>((resolve) => {
          releaseConfig = resolve;
        }),
    );
    const applying = scenario.apply();
    await poll(async () => (releaseConfig ? true : undefined), { timeout: 2000 });
    const disablesBefore = chrome.commands.filter((c) => c.method === 'Network.disable').length;
    await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Network.disable').length,
      disablesBefore,
      `${scenario.name}: stop must not disable Network while config is in flight`,
    );
    releaseConfig!();
    await applying;
    assert.equal(tab.network.networkEnabled, true);
    const lateOopif = await browser.attachSession(tab.id);
    chrome.commands.length = 0;
    await tab.network.configure(lateOopif);
    assert.ok(
      chrome.commands.some((c) => c.method === 'Network.enable' && c.sessionId === lateOopif.id),
      `${scenario.name}: late OOPIF must receive Network.enable`,
    );
    assert.ok(
      chrome.commands.some((c) => c.method === scenario.method && c.sessionId === lateOopif.id),
      `${scenario.name}: late OOPIF must receive persisted config`,
    );
    await lateOopif.detach();
    await scenario.clear();
    assert.equal(await tab.network.disable(), true);

    // 4b. Config fails after stop ran mid-flight -> pendingRelease tears down Network cleanly.
    await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
    let rejectConfig: ((err: Error) => void) | undefined;
    chrome.replyOnce(
      scenario.method,
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectConfig = reject;
        }),
    );
    const failingApply = scenario.apply();
    await poll(async () => (rejectConfig ? true : undefined), { timeout: 2000 });
    await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
    rejectConfig!(new Error(`${scenario.name} rejected`));
    await assert.rejects(() => failingApply);
    await poll(async () => (!tab.network.networkEnabled ? true : undefined), { timeout: 2000 });
    assert.equal(tab.network.networkEnabled, false);
  }

  // 5. Deferred teardown failure (config rejects AND subsequent async Network.disable rejects once)
  //    is recoverable via a subsequent MCP stop.
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  let rejectHeaders: ((err: Error) => void) | undefined;
  chrome.replyOnce(
    'Network.setExtraHTTPHeaders',
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectHeaders = reject;
      }),
  );
  const pendingHeaders = tab.network.setExtraHeaders({ 'x-double-fail': '1' });
  await poll(async () => (rejectHeaders ? true : undefined), { timeout: 2000 });
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });

  let failDeferredDisableOnce = true;
  chrome.handle('Network.disable', () => {
    if (failDeferredDisableOnce) {
      failDeferredDisableOnce = false;
      throw new Error('deferred disable failed');
    }
    return undefined;
  });
  chrome.commands.length = 0;
  rejectHeaders!(new Error('headers failed'));
  await assert.rejects(() => pendingHeaders, /headers failed/);
  await poll(
    async () => (chrome.commands.some((c) => c.method === 'Network.disable') ? true : undefined),
    { timeout: 2000 },
  );
  assert.equal(tab.network.networkEnabled, true);

  // Subsequent MCP stop retries the retained idempotent release hook and finishes teardown cleanly.
  await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });
  assert.equal(tab.network.networkEnabled, false);
  assert.equal(chrome.commands.filter((c) => c.method === 'Network.disable').length, 2);
});

test('MCP full workflow (open/goto/observe/click/fill/press_key/scroll/evaluate/devtools) emits zero forbidden CDP commands and disables Log + Network on stop', async (t) => {
  const f = await scriptedMcp(t);
  const { chrome, session, tool } = f;
  chrome.handleNavigation();
  const blankPng = encodePng({
    width: 200,
    height: 120,
    data: new Uint8Array(200 * 120 * 4),
  }).toString('base64');

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);
  const mainFrameId = tab.mainFrame.id;

  let buttonName = 'Save';
  let filledValue = '';
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['n1', 'n2'],
      },
      makeAxNode('n1', 'button', 101, buttonName),
      makeAxNode('n2', 'textbox', 102, 'Title'),
    ],
  }));
  chrome.handle('Accessibility.queryAXTree', () => ({
    nodes: [makeAxNode('n1', 'button', 101, buttonName)],
  }));
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([mainFrameId], [[101, 102]]),
  );
  chrome.handle('Page.captureScreenshot', () => ({ data: blankPng }));
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('DOM.resolveNode', (params) => {
    const p = params as { backendNodeId?: number; executionContextId?: number };
    const ctx = p.executionContextId ?? 2;
    return { object: { type: 'object', objectId: `100.${ctx}.${p.backendNodeId ?? 1}` } };
  });
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [10, 10, 130, 10, 130, 40, 10, 40],
      padding: [],
      border: [],
      margin: [],
      width: 120,
      height: 30,
    },
  }));
  chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 130, 10, 130, 40, 10, 40]],
  }));
  chrome.handle('DOM.getNodeForLocation', () => ({ backendNodeId: 101, frameId: mainFrameId }));
  chrome.handle('DOM.describeNode', (params) => {
    const oid = String((params as { objectId?: string }).objectId ?? '');
    const isInput = oid.endsWith('.102');
    return {
      node: {
        nodeId: isInput ? 2 : 1,
        backendNodeId: isInput ? 102 : 101,
        nodeType: 1,
        nodeName: isInput ? 'INPUT' : 'BUTTON',
        localName: isInput ? 'input' : 'button',
        nodeValue: '',
        attributes: isInput ? ['type', 'text'] : [],
      },
    };
  });
  chrome.handle('Input.insertText', (params) => {
    filledValue += String((params as { text?: string }).text ?? '');
  });
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const src = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (src.includes('rawArg'))
      return { result: { type: 'object', value: { type: 'json', json: '"OK"' } } };
    if (src.includes('closed-shadow-root-probe'))
      return { result: { type: 'object', subtype: 'null', value: null } };
    if (src.startsWith('function(hit)')) return { result: { type: 'boolean', value: true } };
    if (src.includes('w: innerWidth'))
      return { result: { type: 'object', value: { x: 40, y: 25, w: 800, h: 600 } } };
    if (src.includes('valid:'))
      return { result: { type: 'object', value: { valid: true, u: 0.5, v: 0.5 } } };
    if (src.includes('select()') || src.includes('isContentEditable')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, kind: 'input', hasValue: false, value: filledValue, tag: 'INPUT' },
        },
      };
    }
    if (
      src.includes('__scdp_control_value') ||
      src.includes('readControlValue') ||
      src.includes('proxy')
    ) {
      return { result: { type: 'object', value: { kind: 'value', value: filledValue } } };
    }
    if (src.includes('this.isConnected') && !src.includes('getBoundingClientRect'))
      return { result: { type: 'boolean', value: true } };
    if (src.includes('scrollTop') && src.includes('scrollLeft')) {
      return {
        result: {
          type: 'object',
          value: {
            scrollX: 0,
            scrollY: 0,
            maxScrollX: 0,
            maxScrollY: 500,
            width: 800,
            height: 600,
          },
        },
      };
    }
    if (src.includes('elementsFromPoint') || src.includes('elementFromPoint')) {
      return {
        result: {
          type: 'object',
          value: {
            hit: true,
            inTarget: true,
            point: { x: 40, y: 25 },
            rect: { left: 10, top: 10, right: 130, bottom: 40, width: 120, height: 30 },
            visible: true,
            enabled: true,
          },
        },
      };
    }
    if (src.includes('getBoundingClientRect') && src.includes('checkVisibility'))
      return { result: { type: 'boolean', value: true } };
    if (src.includes('aria-disabled')) return { result: { type: 'boolean', value: true } };
    if (src.includes('isConnected')) {
      return {
        result: {
          type: 'object',
          value: {
            connected: true,
            visible: true,
            enabled: true,
            editable: true,
            tag: 'INPUT',
            type: 'text',
            value: filledValue || 'hello',
            rect: { x: 10, y: 50, width: 120, height: 30 },
          },
        },
      };
    }
    return { result: { type: 'object', value: {} } };
  });
  chrome.handle('Runtime.evaluate', (params) => {
    const p = params as { expression?: string; contextId?: number };
    const expr = String(p.expression ?? '');
    if (expr === 'this.document') {
      return { result: { type: 'object', objectId: `100.${p.contextId ?? 1}.1` } };
    }
    if (expr.includes('JSON.stringify')) {
      return { result: { type: 'object', value: { type: 'json', json: '"iso-ok"' } } };
    }
    return { result: { type: 'boolean', value: true } };
  });

  const okTool = async (name: string, args: Record<string, unknown>) => {
    const res = await tool(name, args);
    assert.notEqual(res.isError, true, `${name} failed: ${JSON.stringify(res.content)}`);
    return reported(res);
  };

  // 0. Navigate via goto
  await okTool('browser_navigate', { action: 'goto', tabId, url: 'https://app.test/form' });

  // 1. Observe: snapshot -> diff -> find -> wait -> marked screenshot
  const snap1 = await okTool('browser_observe', { tabId, action: 'snapshot', mode: 'interactive' });
  assert.equal(snap1.nodes?.length, 2);
  const buttonRef = snap1.nodes[0].ref as string;
  const inputRef = snap1.nodes[1].ref as string;
  buttonName = 'Saved';
  await okTool('browser_observe', { tabId, action: 'snapshot', mode: 'diff' });
  await okTool('browser_observe', { tabId, action: 'find', role: 'button', name: 'Saved' });
  await okTool('browser_observe', { tabId, action: 'wait', ms: 1 });
  await okTool('browser_observe', { tabId, action: 'screenshot', marks: 'interactive' });

  // 2. Act: click + fill + press_key + scroll + main/isolated evaluate
  await okTool('browser_act', {
    tabId,
    steps: [
      { action: 'click', ref: buttonRef },
      { action: 'fill', ref: inputRef, text: 'stealth' },
      { action: 'press_key', key: 'Enter' },
      { action: 'scroll', deltaY: 120 },
    ],
  });
  assert.equal(filledValue, 'stealth');
  const isoEval = await okTool('browser_evaluate', {
    tabId,
    world: 'isolated',
    script: 'return "iso-ok";',
  });
  assert.equal(isoEval.value, 'iso-ok');
  const mainEval = await okTool('browser_evaluate', {
    tabId,
    world: 'main',
    ref: buttonRef,
    script: 'return "OK";',
  });
  assert.equal(mainEval.value, 'OK');

  // 3. Devtools: start -> read -> stop for both network and console (non-runtime)
  await okTool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  await okTool('browser_devtools', { tabId, action: 'network', subAction: 'read' });
  await okTool('browser_devtools', { tabId, action: 'network', subAction: 'stop' });

  await okTool('browser_devtools', { tabId, action: 'console', subAction: 'start' });
  await okTool('browser_devtools', { tabId, action: 'console', subAction: 'read' });
  await okTool('browser_devtools', { tabId, action: 'console', subAction: 'stop' });

  // 4. Restart network capture and verify session.dispose() also sends Network.disable on teardown.
  await okTool('browser_devtools', { tabId, action: 'network', subAction: 'start' });
  const disablesBeforeDispose = chrome.commands.filter(
    (c) => c.method === 'Network.disable',
  ).length;
  await session.dispose();
  assert.equal(
    chrome.commands.filter((c) => c.method === 'Network.disable').length,
    disablesBeforeDispose + 1,
  );
  assert.equal(tab.network.networkEnabled, false);

  const methods = chrome.commands.map((c) => c.method);
  const disallowed = [...forbiddenAutomaticCommands, 'DOM.getDocument'];
  const violations = methods.filter((m) => disallowed.includes(m));
  assert.deepEqual(violations, [], `Unexpected intrusive CDP commands: ${violations.join(', ')}`);
  assert.ok(methods.includes('Network.disable'), 'Network.disable must run on devtools stop');
  assert.ok(methods.includes('Log.disable'), 'Log.disable must run on console stop');
});

test('inspectEnvironment captures factual window, visibilityState and hasFocus in the same single evaluation', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  let capturedExpression = '';
  let evalCount = 0;
  chrome.handle('Runtime.evaluate', (params) => {
    evalCount++;
    capturedExpression = String((params as { expression?: string }).expression ?? '');
    return {
      result: {
        type: 'object',
        value: {
          userAgent: 'TestChrome/1.0',
          platform: 'Linux x86_64',
          language: 'en-US',
          languages: ['en-US'],
          hardwareConcurrency: 8,
          webdriver: false,
          timezone: 'UTC',
          intlLocale: 'en-US',
          screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 870, colorDepth: 24 },
          viewport: { width: 1280, height: 720, devicePixelRatio: 2 },
          window: { screenX: 20, screenY: 40, outerWidth: 1280, outerHeight: 800 },
          visibilityState: 'visible',
          hasFocus: true,
        },
      },
    };
  });

  await using browser = await chrome.connect();
  const report = await browser.tabs[0]!.inspectEnvironment();
  assert.equal(evalCount, 1);
  assert.match(capturedExpression, /outerWidth/);
  assert.match(capturedExpression, /visibilityState/);
  assert.match(capturedExpression, /hasFocus/);
  assert.deepEqual(report.document.window, {
    screenX: 20,
    screenY: 40,
    outerWidth: 1280,
    outerHeight: 800,
  });
  assert.equal(report.document.visibilityState, 'visible');
  assert.equal(report.document.hasFocus, true);
});

test('checkAudit verifies intlLocale against raw control and explicit-environment locale override', () => {
  const observed = (value: unknown) => ({ status: 'observed', value });
  const makeEvidence = (docIntlLocale: string): AuditEvidence => {
    const baseEnv = {
      userAgent: observed('HeadlessChrome/Test'),
      platform: observed('TestOS'),
      language: observed('en-US'),
      languages: observed(['en-US']),
      hardwareConcurrency: observed(8),
      timezone: observed('UTC'),
      intlLocale: observed('en-US'),
      secureContext: observed(true),
      deviceMemory: observed(8),
      clientHints: {
        status: 'observed',
        lowEntropy: { brands: [{ brand: 'Chrome', version: '1' }], mobile: false },
      },
    };
    const data: AuditEvidence = { runs: [], reports: [], requests: [] };
    for (const stage of [
      'A-native',
      'A-matched',
      'B-endpoint',
      'C-raw',
      'D-attached',
      'D-initialized/E-operations',
    ]) {
      const variant =
        stage === 'D-initialized/E-operations'
          ? {
              name: 'explicit-environment',
              maskHeadless: false,
              environment: {
                userAgent: 'Local-Audit-UA/1.0',
                locale: 'fr-FR',
                acceptLanguage: 'fr-FR,fr',
                timezone: 'America/New_York',
              },
            }
          : undefined;
      const run = variant ? 'D-E-pipe-explicit-environment-0' : `${stage}-0`;
      data.runs.push({ run, stage, variant, repeat: 0 });
      const phases = variant
        ? ['ready', 'dom', 'ax', 'fonts', 'input', 'scroll', 'background-start', 'background-tab']
        : ['ready', 'after-connect-control'];
      if (stage === 'D-attached') phases.push('after-disconnect');
      for (const [phase, lifecycle] of [
        ...phases.map((p) => [p, 'new']),
        ['ready', 'controlled'],
        ...(variant ? [['after-navigation', 'controlled']] : []),
      ]) {
        const env = structuredClone(baseEnv);
        if (variant) {
          env.userAgent.value = 'Local-Audit-UA/1.0';
          env.timezone.value = 'America/New_York';
          env.intlLocale.value = docIntlLocale;
          env.language.value = 'fr-FR';
          env.languages.value = ['fr-FR', 'fr'];
        }
        const workers = Object.fromEntries(
          ['dedicated', 'shared', 'service'].map((kind) => [
            kind,
            {
              status: 'observed',
              environment: structuredClone(env),
              ...(kind === 'service'
                ? {
                    lifecycle: {
                      active: true,
                      previousRegistration: lifecycle === 'controlled',
                      controlled: true,
                      controllerState: 'activated',
                    },
                  }
                : {}),
            },
          ]),
        );
        data.reports.push({
          run,
          phase,
          lifecycle,
          environment: env,
          workers,
          properties: {
            globals: ['window'],
            navigator: {},
            navigatorOwn: {},
            window: {},
            chrome: null,
          },
          sideEffects: { addedGlobals: [], removedGlobals: [], mutations: [] },
        });
        for (const context of ['document', 'dedicated', 'shared', 'service']) {
          data.requests.push({
            run,
            phase,
            lifecycle,
            context,
            headers: {
              'user-agent': env.userAgent.value,
              ...(variant
                ? { 'accept-language': 'fr-FR,fr;q=0.9' }
                : { 'accept-language': 'en-US,en;q=0.9' }),
            },
          });
        }
      }
      data.reports.push({
        run,
        phase: 'cleanup',
        unregistered: [true],
        remainingRegistrations: 0,
        dedicatedTerminated: true,
        sharedClosed: true,
        animationFrameCancelled: true,
      });
    }
    return data;
  };

  assert.equal(checkAudit(makeEvidence('fr-FR'), { requireIntlLocale: true }).passed, true);
  assert.deepEqual(
    checkAudit(makeEvidence('fr-FR'), { requireIntlLocale: true }).exceptionSummary,
    {},
  );
  const bad = checkAudit(makeEvidence('en-US'), { requireIntlLocale: true });
  assert.equal(bad.passed, false);
  assert.ok(bad.failures.some((f) => f.detail.includes('Intl locale')));

  // Missing intlLocale fails when requireIntlLocale:true (current reports) but remains compatible on legacy reports.
  const missingIntl = makeEvidence('fr-FR');
  for (const r of missingIntl.reports) {
    if (r.environment) delete r.environment.intlLocale;
    if (r.workers)
      for (const w of Object.values(r.workers) as Array<any>) delete w.environment?.intlLocale;
  }
  assert.equal(checkAudit(missingIntl).passed, true);
  assert.equal(checkAudit(missingIntl, { requireIntlLocale: true }).passed, false);

  // Document Accept-Language mismatch fails explicit-environment header check.
  const badAcceptLang = makeEvidence('fr-FR');
  for (const req of badAcceptLang.requests.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.context === 'document',
  )) {
    req.headers['accept-language'] = 'en-US,en;q=0.9';
  }
  assert.ok(
    checkAudit(badAcceptLang, { requireIntlLocale: true }).failures.some((f) =>
      f.detail.includes('Accept-Language'),
    ),
  );

  // When a worker stays at native control under explicit-environment, exceptionSummary groups by run variant.
  const workerNative = makeEvidence('fr-FR');
  for (const r of workerNative.reports.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.environment,
  )) {
    r.workers.service.environment.userAgent.value = 'HeadlessChrome/Test';
  }
  for (const req of workerNative.requests.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.context === 'service',
  )) {
    req.headers['user-agent'] = 'HeadlessChrome/Test';
  }
  const summaryRes = checkAudit(workerNative, { requireIntlLocale: true });
  assert.equal(summaryRes.passed, true);
  assert.equal(
    summaryRes.exceptionSummary[
      'D-E-pipe-explicit-environment | explicit-override: service.userAgent: measured difference allowed only for this opt-in configuration'
    ],
    10,
  );
});

test('maskHeadless probes chrome://version inside an ephemeral BrowserContext without touching defaultContext', async () => {
  await using chrome = await ScriptedChrome.start({
    defaultBrowserContextId: 'DEFAULT-CTX',
  });
  chrome.handle('Browser.getVersion', () => ({
    protocolVersion: '1.3',
    product: 'HeadlessChrome/158.0.0.0',
    revision: '@test',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
    jsVersion: '1.0',
  }));
  chrome.handle('Target.createBrowserContext', () => ({ browserContextId: 'EPHEMERAL-MASK-CTX' }));
  chrome.handle('Target.disposeBrowserContext', () => {});
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handleNavigation();
  chrome.handle('Runtime.evaluate', () => ({
    result: {
      type: 'object',
      value: {
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        language: 'en-US',
        languages: ['en-US'],
        hardwareConcurrency: 8,
        webdriver: false,
        timezone: 'UTC',
        intlLocale: 'en-US',
        screen: { width: 800, height: 600, availWidth: 800, availHeight: 600, colorDepth: 24 },
        viewport: { width: 800, height: 600, devicePixelRatio: 1 },
        userAgentData: {
          brands: [
            { brand: 'HeadlessChrome', version: '158' },
            { brand: 'Chromium', version: '158' },
          ],
          fullVersionList: [
            { brand: 'HeadlessChrome', version: '158.0.0.0' },
            { brand: 'Chromium', version: '158.0.0.0' },
          ],
          mobile: false,
          platform: 'Linux',
          platformVersion: '6.0.0',
          architecture: 'x86',
          bitness: '64',
          model: '',
          wow64: false,
        },
      },
    },
  }));

  await using browser = await chrome.connect();
  chrome.commands.length = 0;
  await (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless();

  const createdTargets = chrome.commands
    .filter((c) => c.method === 'Target.createTarget')
    .map((c) => c.params as { browserContextId?: string; url?: string });
  assert.equal(createdTargets.length, 1);
  assert.equal(createdTargets[0]!.browserContextId, 'EPHEMERAL-MASK-CTX');
  assert.equal(
    chrome.commands.some(
      (c) =>
        c.method === 'Target.disposeBrowserContext' &&
        (c.params as { browserContextId?: string }).browserContextId === 'EPHEMERAL-MASK-CTX',
    ),
    true,
  );
  assert.equal(browser.baseEnvironment.userAgent?.includes('HeadlessChrome'), false);
  assert.equal(
    browser.baseEnvironment.userAgentMetadata?.brands?.some((b) => b.brand === 'Google Chrome'),
    true,
  );

  // Disposal error from probeContext.close() is reported on browser.errors rather than silently dropped.
  const observedErrors: unknown[] = [];
  const offErr = browser.errors.on((err) => {
    observedErrors.push(err);
  });
  chrome.replyOnce('Target.disposeBrowserContext', () => {
    throw new Error('dispose refused');
  });
  await (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless();
  offErr();
  assert.ok(observedErrors.some((e) => String(e).includes('dispose refused')));

  // Context creation failure propagates cleanly instead of silently mutating defaultContext.
  chrome.replyOnce('Target.createBrowserContext', () => {
    throw new Error('context creation forbidden');
  });
  await assert.rejects(
    () => (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless(),
    /context creation forbidden/,
  );
});
