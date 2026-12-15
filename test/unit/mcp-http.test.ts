import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { createBrowserMcpHttpService, startBrowserMcpHttpServer } from '../../src/mcp/http.ts';
import { BrowserSessionManager } from '../../src/mcp/manager.ts';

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
