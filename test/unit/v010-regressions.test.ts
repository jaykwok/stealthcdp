import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { Browser } from '../../src/browser/browser.ts';
import { acquireProfileLock } from '../../src/browser/launcher.ts';
import { StealthCdpError } from '../../src/errors.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';
import { BrowserSessionManager } from '../../src/mcp/manager.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { poll } from '../../src/utils.ts';

test('acquireProfileLock reclaims stale .stealthcdp.lock.reclaim from dead local PIDs while rejecting live ones', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-reclaim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const deadPid = 999_999_991;
  await writeFile(join(dir, '.stealthcdp.lock'), `${deadPid}\n${hostname()}\n1000\n`);
  await writeFile(join(dir, '.stealthcdp.lock.reclaim'), `${deadPid}\n${hostname()}\n1001\n`);

  const handle = await acquireProfileLock(dir);
  await handle.close();
  await rm(join(dir, '.stealthcdp.lock'), { force: true });

  // Live local reclaim file (same PID + same instance) must still block concurrent recovery
  await writeFile(join(dir, '.stealthcdp.lock'), `${deadPid}\n${hostname()}\n1000\n`);
  await writeFile(
    join(dir, '.stealthcdp.lock.reclaim'),
    `${process.pid}\n${hostname()}\n${String(performance.timeOrigin)}\n`,
  );
  await expect(acquireProfileLock(dir)).rejects.toThrow(StealthCdpError);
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

test('browser_observe wait pierces closed Shadow DOM via IsolatedWorldPool without Runtime.enable', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const manager = new BrowserSessionManager({ toolset: 'classic' });
  t.after(() => manager.close());
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client({ name: 'wait-shadow', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());

  const openRes = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open' },
  })) as CallToolResult;
  const tabId = (openRes.structuredContent as { tabId: string }).tabId;
  const session = manager.session('alice', id);
  const tab = session.tab(tabId);
  const world = session.worldPoolFor(tab.session).world(tab.mainFrame.id);

  // Light DOM evaluation returns false; closed Shadow DOM lookup finds the secret status text.
  chrome.handle('Runtime.evaluate', () => ({ result: { type: 'boolean', value: false } }));
  let closedTextVisible = true;
  t.mock.method(world, 'withClosedShadowRoots', async (_fn: unknown, needle: unknown) => {
    return closedTextVisible && String(needle) === 'Closed Turnstile Ready';
  });

  const found = (await client.callTool({
    name: 'browser_observe',
    arguments: { action: 'wait', tabId, text: 'Closed Turnstile Ready', timeout: 1000 },
  })) as CallToolResult;
  expect(found.isError).toBeFalsy();
  expect(found.structuredContent).toMatchObject({
    matched: true,
    tabId: 't1',
    text: 'Closed Turnstile Ready',
  });

  closedTextVisible = false;
  const gone = (await client.callTool({
    name: 'browser_observe',
    arguments: { action: 'wait', tabId, textGone: 'Closed Turnstile Ready', timeout: 1000 },
  })) as CallToolResult;
  expect(gone.isError).toBeFalsy();
  expect(gone.structuredContent).toMatchObject({
    matched: true,
    tabId: 't1',
    textGone: 'Closed Turnstile Ready',
  });
  expect(chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);
});

test('stealthcdp zero-token CLI subcommands communicate over local socket daemon', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Continue' },
        backendDOMNodeId: 10,
      },
    ],
  }));
  chrome.handle('Runtime.evaluate', () => ({
    result: {
      type: 'object',
      value: { visible: true, focused: true },
    },
  }));

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = 'c'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { extensions: ['admin'] },
  });
  t.after(() => socketServer.close());

  const conn = { path: socketServer.path, token, leaseId: 'cli-test' };
  const openOut = await runCliSubcommand(['open', '--json'], conn);
  expect(openOut.exitCode).toBe(0);
  expect(JSON.parse(openOut.stdout)).toMatchObject({ tabId: 't1' });

  const tabsOut = await runCliSubcommand(['tabs', '--json'], conn);
  expect(tabsOut.exitCode).toBe(0);
  expect(JSON.parse(tabsOut.stdout)).toMatchObject({ connected: true, activeTabId: 't1' });

  const snapOut = await runCliSubcommand(['snap', '--tab', 't1'], conn);
  expect(snapOut.exitCode).toBe(0);
  expect(snapOut.stdout).toContain('button "Continue" [e1]');

  const closeOut = await runCliSubcommand(['close', '--all', '--json'], conn);
  expect(closeOut.exitCode).toBe(0);
  expect(JSON.parse(closeOut.stdout)).toEqual({ connected: false });
});
