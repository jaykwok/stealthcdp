import { createServer } from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Browser } from '../../src/browser/browser.ts';
import { TimeoutError } from '../../src/errors.ts';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { createBrowserMcpHttpService, startBrowserMcpHttpServer } from '../../src/mcp/http.ts';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { runCliSubcommand } from '../../src/cli/index.ts';
import { NavigationWatcher } from '../../src/page/navigation.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { fakeFrame } from '../fixtures/mcp-scripted.ts';

const token = 's'.repeat(40);
const tokens = { [token]: 'alice' };
const headers = {
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
const post = (path: string, body: BodyInit, more: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3100${path}`, {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
    ...more,
  } as RequestInit);
const initialize = (id: number, meta?: Record<string, unknown>) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
      ...(meta ? { _meta: meta } : {}),
    },
  });

test('HTTP service enforces loopback Host header matching for default and explicit ports', async (t) => {
  const service = createBrowserMcpHttpService({ tokens, browser: {} });
  t.after(() => service.close());

  const defaultPort = await service.fetch(
    new Request('http://127.0.0.1/leases', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, host: '127.0.0.1' },
    }),
  );
  expect(defaultPort.status).toBe(200);

  const explicitPort = await service.fetch(
    new Request('http://127.0.0.1:3100/leases', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, host: '127.0.0.1:3100' },
    }),
  );
  expect(explicitPort.status).toBe(200);

  const mismatchedPort = await service.fetch(
    new Request('http://127.0.0.1:3100/leases', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, host: '127.0.0.1:9999' },
    }),
  );
  expect(mismatchedPort.status).toBe(403);

  const nonLoopback = await service.fetch(
    new Request('http://evil.example:3100/leases', {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, host: 'evil.example:3100' },
    }),
  );
  expect(nonLoopback.status).toBe(403);
});

test('a failed start closes only a manager the service created', async (t) => {
  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => void occupied.close());
  const { port } = occupied.address() as { port: number };
  const closes = t.mock.method(BrowserSessionManager.prototype, 'close');

  await expect(startBrowserMcpHttpServer({ tokens, port, browser: {} })).rejects.toThrow(
    'EADDRINUSE',
  );
  expect(closes.mock.callCount()).toBe(1);

  closes.mock.resetCalls();
  const manager = new BrowserSessionManager();
  t.after(() => manager.close());
  await expect(startBrowserMcpHttpServer({ tokens, port, manager })).rejects.toThrow('EADDRINUSE');
  expect(closes.mock.callCount()).toBe(0);
  expect(manager.retired.size).toBe(0);
  expect(manager.create('alice').principal).toBe('alice');
});

test('closing continues past a failed endpoint and closes the manager and the listener', async (t) => {
  const errors: Error[] = [];
  const server = await startBrowserMcpHttpServer({
    tokens,
    port: 0,
    onError: (error) => errors.push(error),
  });
  t.after(() => server.close().catch(() => {}));
  const opened = await server.fetch(
    new Request(`${server.url}/mcp`, {
      method: 'POST',
      headers,
      body: initialize(1),
    }),
  );
  expect(opened.status).toBe(200);
  await opened.text();
  const failure = new Error('Endpoint did not close');
  t.mock.method(McpServer.prototype, 'close', async () => {
    throw failure;
  });
  await expect(server.close()).rejects.toBe(failure);
  expect(() => server.manager.create('alice')).toThrow('stopping');
  await expect(fetch(`${server.url}/leases`)).rejects.toThrow();
});

test('DELETE /leases tells an unknown lease from a failed release and keeps the cause', async (t) => {
  const errors: Error[] = [];
  const manager = new BrowserSessionManager();
  t.after(() => manager.close());
  const service = createBrowserMcpHttpService({
    tokens,
    manager,
    onError: (error) => errors.push(error),
  });
  t.after(() => service.close());
  const remove = (id: string) =>
    service.fetch(new Request(`http://127.0.0.1:3100/leases/${id}`, { method: 'DELETE', headers }));
  expect((await remove('unknown')).status).toBe(404);
  expect(errors).toEqual([]);

  const { id } = manager.create('alice');
  const failure = new Error('Browser did not close');
  t.mock.method(manager.session('alice', id), 'dispose', async () => {
    throw failure;
  });
  const failed = await remove(id);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: 'Lease release failed' });
  expect(errors).toHaveLength(1);
  expect(errors[0]!.cause).toBe(failure);
});

test('a failed body read keeps its cause, and a parse error never reaches diagnostics', async (t) => {
  const errors: Error[] = [];
  const service = createBrowserMcpHttpService({ tokens, onError: (error) => errors.push(error) });
  t.after(() => service.close());
  const malformed = await service.fetch(post('/leases', '{"raw client bytes'));
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: 'Invalid JSON body' });
  expect(errors).toEqual([]);

  const failure = new Error('Connection lost');
  const broken = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(failure);
    },
  });
  const response = await service.fetch(post('/leases', broken));
  expect(response.status).toBe(400);
  expect(errors).toHaveLength(1);
  expect(errors[0]!.message).toBe('Reading a request body failed');
  expect(errors[0]!.cause).toBe(failure);
  expect(service.manager.stats().leases).toBe(0);
});

test('a legacy initialize that fails frees its session slot on unified /mcp', async (t) => {
  const service = createBrowserMcpHttpService({
    tokens,
    maxSessionsPerLease: 1,
  });
  t.after(() => service.close());
  // An unsupported legacy protocol version fails initialize and must release its session slot.
  const badInit = (id: number) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2024-01-01',
        capabilities: {},
        clientInfo: { name: 'old', version: '1' },
      },
    });
  for (let id = 1; id <= 3; id++) {
    const refused = await service.fetch(post('/mcp', badInit(id)));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('error');
    await tick();
  }
  const accepted = await service.fetch(post('/mcp', initialize(4)));
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get('mcp-session-id')).toBeTruthy();
  expect(await accepted.text()).toContain('"protocolVersion"');
  // A negotiated session keeps its slot after the exchange.
  await tick();
  expect((await service.fetch(post('/mcp', initialize(5)))).status).toBe(429);
});

test('legacy HTTP session pool defaults to 16 per lease and sweeps expired idle sessions before returning 429', async (t) => {
  const defaultService = createBrowserMcpHttpService({ tokens });
  t.after(() => defaultService.close());
  for (let id = 1; id <= 16; id++) {
    const res = await defaultService.fetch(post('/mcp', initialize(id)));
    expect(res.status).toBe(200);
    await res.text();
  }
  expect((await defaultService.fetch(post('/mcp', initialize(17)))).status).toBe(429);

  // Advance Date.now() without firing the periodic 1000ms sweep timer so this specifically tests
  // synchronous reclamation right before rejecting with 429.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const shortIdle = createBrowserMcpHttpService({
    tokens,
    maxSessionsPerLease: 1,
    sessionIdleMs: 5_000,
  });
  t.after(() => shortIdle.close());
  const first = await shortIdle.fetch(post('/mcp', initialize(1)));
  expect(first.status).toBe(200);
  await first.text();
  expect((await shortIdle.fetch(post('/mcp', initialize(2)))).status).toBe(429);
  now += 6_000;
  const third = await shortIdle.fetch(post('/mcp', initialize(3)));
  expect(third.status).toBe(200);
  await third.text();
});

test('POST /admin/shutdown is idempotent & enforces Bearer auth; CLI subcommands & mismatch upgrade hint work', async (t) => {
  const token = 's'.repeat(40);
  let shutdownCount = 0;
  const service = createBrowserMcpHttpService({
    tokens: { [token]: 'ops' },
    onShutdown: () => {
      shutdownCount++;
    },
  });
  t.after(() => service.close());

  const noAuth = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100' },
    }),
  );
  assert.equal(noAuth.status, 401);
  assert.equal(shutdownCount, 0);

  const wrongMethod = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'GET',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(shutdownCount, 0);

  const okRes1 = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  const okRes2 = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(okRes1.status, 202);
  assert.equal(okRes2.status, 202);
  assert.deepEqual(await okRes1.json(), { ok: true, shuttingDown: true, pid: process.pid });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(shutdownCount, 1, 'repeated POST /admin/shutdown must invoke onShutdown once');

  // CLI thin-client `read` and `downloads` subcommands talk to default agent toolset.
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const sock = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { downloadDir: dlDir },
  });
  t.after(async () => {
    await sock.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const conn = { path: sock.path, token, leaseId: 'v030-cli' };
  assert.equal((await runCliSubcommand(['open', '--json'], conn)).exitCode, 0);
  const readOut = await runCliSubcommand(['read', 'e999', '--json'], conn);
  assert.equal(readOut.exitCode, 0, readOut.stderr);
  assert.equal((readOut.data as { items: Array<{ found: boolean }> }).items[0]?.found, false);
  const dlOut = await runCliSubcommand(['downloads', 'list', '--json'], conn);
  assert.equal(dlOut.exitCode, 0, dlOut.stderr);
  assert.deepEqual((dlOut.data as { downloads: unknown[] }).downloads, []);

  // CLI connected to a daemon missing the required tool surfaces an actionable restart hint.
  const restrictedSock = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { extensions: [] },
  });
  t.after(() => restrictedSock.close());
  await assert.rejects(
    () =>
      runCliSubcommand(['net', 'read'], {
        path: restrictedSock.path,
        token,
        leaseId: 'v031-cli-restricted',
      }),
    /stealthcdp daemon stop/,
  );
});

test('HTTP expired session vs auth error wording and NavigationWatcher zero-CDP networkidle timeout milestones', async (t) => {
  const token = 'a'.repeat(40);
  const service = createBrowserMcpHttpService({ tokens: { [token]: 'alice' } });
  t.after(() => service.close());

  // 401 distinguishes auth failure
  const unauth = await service.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(unauth.status, 401);
  assert.match(await unauth.text(), /missing or invalid token/i);

  // 404 expired Mcp-Session-Id points clearly to re-initializing /mcp without restarting browser
  const staleSession = await service.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-session-id': 'expired-session-after-restart',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
  );
  assert.equal(staleSession.status, 404);
  const staleText = await staleSession.text();
  assert.match(staleText, /re-initialize \/mcp/i);
  assert.match(staleText, /without restarting the browser/i);

  // NavigationWatcher reports already-reached lifecycle milestones on networkidle timeout with zero Network.enable
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  await using browser = await chrome.connect();
  const tab = await browser.newTab();
  const watcher = new NavigationWatcher(tab, { waitUntil: 'networkidle', timeout: 60 });
  watcher.expect('loader-99');
  chrome.emit(
    'Page.frameNavigated',
    {
      frame: fakeFrame(tab.mainFrame.id, 'loader-99', 'https://polling.example/'),
      type: 'Navigation',
    },
    tab.session.id,
  );
  chrome.emit(
    'Page.lifecycleEvent',
    { frameId: tab.mainFrame.id, loaderId: 'loader-99', name: 'DOMContentLoaded', timestamp: 1 },
    tab.session.id,
  );
  chrome.emit(
    'Page.lifecycleEvent',
    { frameId: tab.mainFrame.id, loaderId: 'loader-99', name: 'load', timestamp: 2 },
    tab.session.id,
  );
  await assert.rejects(watcher.promise, (err: unknown) => {
    assert.ok(err instanceof TimeoutError);
    assert.match(err.message, /reached: commit, DOMContentLoaded, load/);
    assert.match(err.message, /waitUntil="load" \+ expect/);
    return true;
  });
});

test('HTTP sessionIdleMs defaults to manager.limits.leaseIdleMs across 2025 protocols, explicit overrides, and injected managers', async (t) => {
  const token = 'h'.repeat(40);
  const authHeaders = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  // 1. Explicit invalid sessionIdleMs fails before constructing BrowserSessionManager (no timer leak).
  const setIntervalMock = t.mock.method(globalThis, 'setInterval');
  assert.throws(
    () => createBrowserMcpHttpService({ tokens: { [token]: 'alice' }, sessionIdleMs: 0 }),
    /session idle time/i,
  );
  assert.equal(setIntervalMock.mock.callCount(), 0);
  setIntervalMock.mock.restore();

  // 2. Default sessionIdleMs matches default leaseIdleMs (30 minutes).
  const defaultSvc = createBrowserMcpHttpService({ tokens: { [token]: 'alice' } });
  t.after(() => defaultSvc.close());
  assert.deepEqual(defaultSvc.limits, {
    leaseIdleMs: 1_800_000,
    sessionIdleMs: 1_800_000,
    sessionIdleSource: 'lease',
    maxSessionsPerLease: 16,
  });

  // 3. Simulated 301s idle on an 8-hour lease survives for both 2025-11-25 and 2025-06-18,
  //    both via browser options and via an injected manager, while explicit short sessionIdleMs expires.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);

  const eightHours = 8 * 60 * 60 * 1000;
  const leaseMatched = createBrowserMcpHttpService({
    tokens: { [token]: 'alice' },
    browser: { leaseIdleMs: eightHours },
  });
  t.after(() => leaseMatched.close());
  assert.equal(leaseMatched.limits.sessionIdleMs, eightHours);
  assert.equal(leaseMatched.limits.sessionIdleSource, 'lease');

  const injectedManager = new BrowserSessionManager({ leaseIdleMs: eightHours });
  t.after(() => injectedManager.close());
  const injectedSvc = createBrowserMcpHttpService({
    tokens: { [token]: 'alice' },
    manager: injectedManager,
  });
  t.after(() => injectedSvc.close());
  assert.equal(injectedSvc.limits.sessionIdleMs, eightHours);
  assert.equal(injectedSvc.limits.sessionIdleSource, 'lease');

  const shortExplicit = createBrowserMcpHttpService({
    tokens: { [token]: 'alice' },
    browser: { leaseIdleMs: eightHours },
    sessionIdleMs: 5_000,
  });
  t.after(() => shortExplicit.close());
  assert.equal(shortExplicit.limits.leaseIdleMs, eightHours);
  assert.equal(shortExplicit.limits.sessionIdleMs, 5_000);
  assert.equal(shortExplicit.limits.sessionIdleSource, 'explicit');

  const initSession = async (
    svc: ReturnType<typeof createBrowserMcpHttpService>,
    protocolVersion: '2025-11-25' | '2025-06-18',
    leaseHeader?: string,
  ): Promise<string> => {
    const reqHeaders: Record<string, string> = {
      ...authHeaders,
      ...(leaseHeader ? { 'browser-lease-id': leaseHeader } : {}),
    };
    const initRes = await svc.fetch(
      new Request('http://127.0.0.1:3100/mcp', {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        }),
      }),
    );
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid, `expected mcp-session-id for ${protocolVersion}`);
    await initRes.text();
    const initializedRes = await svc.fetch(
      new Request('http://127.0.0.1:3100/mcp', {
        method: 'POST',
        headers: { ...reqHeaders, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );
    assert.ok(initializedRes.status < 300);
    await initializedRes.text();
    return sid;
  };

  const listTools = (
    svc: ReturnType<typeof createBrowserMcpHttpService>,
    sid: string,
    leaseHeader?: string,
  ) =>
    svc.fetch(
      new Request('http://127.0.0.1:3100/mcp', {
        method: 'POST',
        headers: {
          ...authHeaders,
          'mcp-session-id': sid,
          ...(leaseHeader ? { 'browser-lease-id': leaseHeader } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      }),
    );

  const sid2025Nov = await initSession(leaseMatched, '2025-11-25', 'long-lease');
  const sid2025Jun = await initSession(leaseMatched, '2025-06-18', 'long-lease');
  const sidInjected = await initSession(injectedSvc, '2025-11-25', 'injected-lease');
  const sidShort = await initSession(shortExplicit, '2025-11-25', 'short-lease');

  // Advance simulated clock by 301s and let the 1000ms sweep interval run once.
  now += 301_000;
  await new Promise((r) => setTimeout(r, 1150));

  const resNov = await listTools(leaseMatched, sid2025Nov, 'long-lease');
  assert.equal(resNov.status, 200);
  await resNov.text();

  const resJun = await listTools(leaseMatched, sid2025Jun, 'long-lease');
  assert.equal(resJun.status, 200);
  await resJun.text();

  const resInj = await listTools(injectedSvc, sidInjected, 'injected-lease');
  assert.equal(resInj.status, 200);
  await resInj.text();

  // Explicit 5s sessionIdleMs expired after 301s, while the 8h lease remains valid for re-init.
  const resShortExpired = await listTools(shortExplicit, sidShort, 'short-lease');
  assert.equal(resShortExpired.status, 404);
  await resShortExpired.text();

  const sidReinit = await initSession(shortExplicit, '2025-11-25', 'short-lease');
  const resReinit = await listTools(shortExplicit, sidReinit, 'short-lease');
  assert.equal(resReinit.status, 200);
  await resReinit.text();

  // 4. Stateless MCP 2026-07-28 POST works without any mcp-session-id header.
  const modernRes = await leaseMatched.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'browser-lease-id': 'long-lease',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          },
        },
      }),
    }),
  );
  assert.equal(modernRes.status, 200);
  assert.equal(modernRes.headers.get('mcp-session-id'), null);
  await modernRes.text();
});

test('HTTP 2025 sessions expire lazily before sweep tick while active SSE streams stay alive', async (t) => {
  const token = 'lazy-expiry-token-12345678901234567890';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);

  const service = createBrowserMcpHttpService({
    tokens: { [token]: 'alice' },
    browser: { leaseIdleMs: 600_000 },
    sessionIdleMs: 5_000,
  });
  t.after(async () => {
    await service.close();
  });

  const authHeaders = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const init = async (lease: string): Promise<string> => {
    const res = await service.fetch(
      new Request('http://127.0.0.1:3100/mcp', {
        method: 'POST',
        headers: { ...authHeaders, 'browser-lease-id': lease },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'lazy-test', version: '1' },
          },
        }),
      }),
    );
    assert.equal(res.status, 200);
    const sid = res.headers.get('mcp-session-id');
    assert.ok(sid);
    await res.text();
    return sid;
  };
  const listTools = (sid: string, lease: string) =>
    service.fetch(
      new Request('http://127.0.0.1:3100/mcp', {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid, 'browser-lease-id': lease },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      }),
    );

  const sidIdle = await init('lease-idle');
  const sidStream = await init('lease-stream');

  // Open a live SSE stream on sidStream so record.active > 0 while idle clock advances.
  const sseAbort = new AbortController();
  const sseRes = await service.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'text/event-stream',
        'mcp-session-id': sidStream,
        'browser-lease-id': 'lease-stream',
      },
      signal: sseAbort.signal,
    }),
  );
  assert.equal(sseRes.status, 200);

  // Advance clock past sessionIdleMs WITHOUT waiting for the 1000ms sweep timer.
  now += 5_100;

  // Idle session expires immediately on access before the sweep tick runs.
  const idleRes = await listTools(sidIdle, 'lease-idle');
  assert.equal(idleRes.status, 404);
  await idleRes.text();

  // Session with an open SSE stream remains alive and serves requests.
  const liveRes = await listTools(sidStream, 'lease-stream');
  assert.equal(liveRes.status, 200);
  await liveRes.text();

  sseAbort.abort();
  await sseRes.body?.cancel().catch(() => {});
});

test('createBrowserMcpHttpService rejects derived timeout overflow before creating manager or timers', async (t) => {
  const token = 'derived-timeout-token-12345678901234567';
  const origSetInterval = globalThis.setInterval;
  let intervalCount = 0;
  t.mock.method(globalThis, 'setInterval', (...args: Parameters<typeof setInterval>) => {
    intervalCount++;
    return origSetInterval(...args);
  });

  assert.throws(
    () =>
      createBrowserMcpHttpService({
        tokens: { [token]: 'alice' },
        browser: { operationTimeout: 2_147_483_647 },
      }),
    RangeError,
  );
  assert.equal(intervalCount, 0);

  const manager = new BrowserSessionManager({ operationTimeout: 2_147_483_647 });
  t.after(async () => {
    await manager.close();
  });
  assert.throws(
    () =>
      createBrowserMcpHttpService({
        tokens: { [token]: 'alice' },
        manager,
      }),
    RangeError,
  );

  // Explicit requestTimeout & streamTimeout overrides succeed cleanly.
  const svc = createBrowserMcpHttpService({
    tokens: { [token]: 'alice' },
    manager,
    requestTimeout: 60_000,
    streamTimeout: 60_000,
  });
  await svc.close();
});

test('Modern HTTP (2026-07-28) preserves strict schema validation and rejects unknown fields like misspelled tabID', async (t) => {
  const server = await startBrowserMcpHttpServer({ tokens, port: 0, browser: {} });
  t.after(() => server.close());
  const client = new Client(
    { name: 'strict-schema-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const reply = await client.callTool({ name: 'browser_snapshot', arguments: { tabID: 't2' } });
  const text = (reply.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  assert.equal(reply.isError, true);
  assert.match(text, /Unrecognized key.*tabID/i);
});

test('HTTP JSON body reader accepts a single UTF-8 BOM and returns 413 promptly even when stream cancellation stalls', async (t) => {
  const service = createBrowserMcpHttpService({
    tokens,
    maxRequestBodySize: 8,
    requestTimeout: 40,
  });
  t.after(() => service.close());

  // 1. Leading UTF-8 BOM is stripped before JSON.parse.
  const bomRes = await service.fetch(
    new Request('http://127.0.0.1/leases', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '\uFEFF{}',
    }),
  );
  assert.equal(bomRes.status, 201);

  // 2. Oversize payloads (both declared Content-Length and streaming) return 413 without awaiting stalled cancel().
  for (const declared of [true, false]) {
    let releaseCancel!: () => void;
    const stalledCancel = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const req = new Request('http://127.0.0.1/leases', {
      method: 'POST',
      duplex: 'half',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(declared ? { 'content-length': '10' } : {}),
      },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(10));
        },
        cancel() {
          return stalledCancel;
        },
      }),
    } as RequestInit);
    const pending = service.fetch(req);
    const status = await Promise.race([pending.then((r) => r.status), delay(200, 'pending')]);
    releaseCancel();
    await pending;
    assert.equal(status, 413, `declared=${declared}`);
  }
});
