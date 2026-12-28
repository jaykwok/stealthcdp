import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import { socketAuthExchange } from '../../src/daemon/ipc.ts';
import { poll } from '../../src/utils.ts';
import {
  BrowserMcpSocketClientTransport,
  DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
  socketJsonRpcFrameBytes,
  startBrowserMcpSocketServer,
} from '../../src/mcp/socket.ts';

const token = 'a'.repeat(40);
test('socket rejects bad credentials, oversized/slow preambles and excess connections without a lease', async () => {
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'alice' },
    maxConnections: 1,
    handshakeTimeout: 400,
  });
  try {
    const bad = new BrowserMcpSocketClientTransport({ path: server.path, token: 'wrong' });
    await expect(bad.start()).rejects.toThrow();
    const raw = createConnection(server.path);
    raw.on('error', () => {});
    await once(raw, 'connect');
    const closed = once(raw, 'close');
    const excess = createConnection(server.path);
    excess.on('error', () => {});
    await once(excess, 'close');
    await closed;
    const oversized = createConnection(server.path);
    oversized.on('error', () => {});
    await once(oversized, 'connect');
    const rejected = once(oversized, 'close');
    oversized.write('x'.repeat(4097));
    await rejected;
    expect(server.manager.stats().leases).toBe(0);
    await bad.close();
  } finally {
    await server.close();
  }
});

test('socket validates credentials, limits and local paths before listening', async () => {
  await expect(startBrowserMcpSocketServer({ tokens: {} })).rejects.toThrow('credential');
  await expect(startBrowserMcpSocketServer({ tokens: { short: 'alice' } })).rejects.toThrow('32');
  await expect(
    startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, maxConnections: 0 }),
  ).rejects.toThrow('maxConnections');
  await expect(
    startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path: 'relative.sock' }),
  ).rejects.toThrow();
  if (process.platform === 'win32') {
    await expect(
      startBrowserMcpSocketServer({
        tokens: { [token]: 'alice' },
        path: '\\\\remote\\pipe\\stealthcdp-x',
      }),
    ).rejects.toThrow('local');
  } else {
    await expect(
      startBrowserMcpSocketServer({
        tokens: { [token]: 'alice' },
        path: join(tmpdir(), 'stealthcdp-insecure.sock'),
      }),
    ).rejects.toThrow('0700');
  }
});

test('socket permissions, existing endpoint preservation and cleanup', async () => {
  const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } });
  try {
    await expect(
      startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path: server.path }),
    ).rejects.toThrow();
    const client = new BrowserMcpSocketClientTransport({ path: server.path, token });
    await client.start();
    expect(client.leaseId).toEqual(expect.any(String));
    await client.close();
    if (process.platform !== 'win32') expect((await lstat(server.path)).mode & 0o777).toBe(0o600);
  } finally {
    await server.close();
  }
  const after = new BrowserMcpSocketClientTransport({ path: server.path, token });
  await expect(after.start()).rejects.toThrow();
  if (process.platform !== 'win32') {
    await expect(lstat(server.path)).rejects.toThrow();
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'stealthcdp-preserve-'));
    const path = join(dir, 'existing');
    try {
      await writeFile(path, 'preserve me');
      await expect(
        startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path }),
      ).rejects.toThrow('exists');
      expect(await readFile(path, 'utf8')).toBe('preserve me');
    } finally {
      await rm(dir, { recursive: true });
    }
  }
});

test('socket authentication tolerates fragmentation and pipelined MCP bytes', async () => {
  const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } });
  const socket = createConnection(server.path);
  const received: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => received.push(chunk));
  try {
    await once(socket, 'connect');
    const opening = Buffer.from(
      JSON.stringify({ type: 'stealthcdp-auth', token }) +
        '\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            clientInfo: { name: '中文😀', version: '1' },
            capabilities: {},
          },
        }) +
        '\n',
    );
    socket.write(opening.subarray(0, 13));
    await sleep(5);
    for (let at = 13; at < opening.length; at += 7) socket.write(opening.subarray(at, at + 7));
    for (let i = 0; i < 400 && Buffer.concat(received).toString('utf8').split('\n').length < 3; i++)
      await sleep(5);
    const messages = Buffer.concat(received)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    expect(messages[0]).toMatchObject({ type: 'stealthcdp-auth' });
    expect(messages[1]).toMatchObject({
      id: 1,
      result: { protocolVersion: '2025-11-25' },
    });
  } finally {
    socket.destroy();
    await server.close();
  }
});

test('socket endpoint collisions and repeated close survive 100 lifecycle cycles', async () => {
  for (let i = 0; i < 100; i++) {
    const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } });
    try {
      await expect(
        startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path: server.path }),
      ).rejects.toThrow();
      const client = new BrowserMcpSocketClientTransport({ path: server.path, token });
      await client.start();
      await client.close();
      await client.close();
    } finally {
      await server.close();
      await server.close();
    }
    expect(server.manager.stats().leases).toBe(0);
  }
});

test('the socket client validates its options before it connects', () => {
  const path =
    process.platform === 'win32' ? '\\\\.\\pipe\\stealthcdp-unused' : join(tmpdir(), 'unused.sock');
  for (const handshakeTimeout of [0, -1, 1.5])
    expect(() => new BrowserMcpSocketClientTransport({ path, token, handshakeTimeout })).toThrow(
      'handshakeTimeout',
    );
  expect(() => new BrowserMcpSocketClientTransport({ path: 'relative.sock', token })).toThrow();
});

test('a client handshake keeps the socket error as its cause', async (t) => {
  const directory =
    process.platform === 'win32'
      ? undefined
      : await mkdtemp(join(await realpath(tmpdir()), 'stealthcdp-silent-'));
  const path = directory ? join(directory, 's') : `\\\\.\\pipe\\stealthcdp-${randomUUID()}`;
  const sockets: Array<{ destroy(): void }> = [];
  const silent = createServer((socket) => {
    socket.on('error', () => {});
    sockets.push(socket);
  });
  silent.listen(path);
  await once(silent, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((r) => silent.close(() => r()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  const client = new BrowserMcpSocketClientTransport({ path, token, handshakeTimeout: 30 });
  const failure = await client.start().catch((error: Error) => error);
  expect((failure as Error).message).toBe('Socket authentication failed or timed out');
  expect(((failure as Error).cause as Error).message).toBe('Socket connect deadline exceeded');
});

test('the socket server reports the cause of a refused connection, never the raw input', async () => {
  const errors: Error[] = [];
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'alice' },
    handshakeTimeout: 2000,
    onError: (error) => errors.push(error),
  });
  try {
    const send = async (line: string) => {
      const before = errors.length;
      const socket = createConnection(server.path);
      socket.on('error', () => {});
      await once(socket, 'connect');
      socket.write(line + '\n');
      await poll(async () => (errors.length > before ? true : undefined), { timeout: 3000 });
      socket.destroy();
      return errors.at(-1)!;
    };
    const secret = 'hunter2'.repeat(6);
    const wrong = await send(JSON.stringify({ type: 'stealthcdp-auth', token: secret }));
    expect(wrong.message).toBe('Socket authentication failed or connection closed');
    expect((wrong.cause as Error).message).toBe('Socket authentication failed');
    const malformed = await send(`{"token":"${secret}`);
    expect((malformed.cause as Error).message).toBe('Socket authentication failed or timed out');
    expect((malformed.cause as Error).cause).toBeUndefined();
    const unknown = await send(
      JSON.stringify({ type: 'stealthcdp-auth', token, leaseId: 'bad name!' }),
    );
    expect((unknown.cause as Error).message).toBe('Invalid lease name');
    for (const error of errors)
      for (let e: unknown = error; e; e = (e as Error).cause)
        expect(String((e as Error).message)).not.toContain('hunter2');
  } finally {
    await server.close();
  }
});

test('a socket server that fails to start leaves no manager or temporary directory behind', async (t) => {
  const closes = t.mock.method(BrowserSessionManager.prototype, 'close');
  const running = await startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } });
  try {
    closes.mock.resetCalls();
    await expect(
      startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path: running.path }),
    ).rejects.toThrow();
    expect(closes.mock.callCount()).toBe(1);
    // An injected manager belongs to the caller.
    closes.mock.resetCalls();
    const manager = new BrowserSessionManager();
    t.after(() => manager.close());
    await expect(
      startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, path: running.path, manager }),
    ).rejects.toThrow();
    expect(closes.mock.callCount()).toBe(0);
    expect(manager.retired.size).toBe(0);
  } finally {
    await running.close();
  }
  await expect(
    startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, browser: { maxLeases: 0 } }),
  ).rejects.toThrow('maxLeases');
  if (process.platform === 'win32') return;
  // macOS's own temporary directory leaves too little room for the socket path below it.
  const root = await mkdtemp(join(await realpath('/tmp'), 'stealthcdp-tmp-'));
  const previous = process.env.TMPDIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.TMPDIR = root;
  await expect(
    startBrowserMcpSocketServer({ tokens: { [token]: 'alice' }, browser: { maxLeases: 0 } }),
  ).rejects.toThrow('maxLeases');
  expect(await readdir(root)).toEqual([]);
  // A default path too long for a Unix socket is refused before mkdtemp runs.
  const long = join(root, 'd'.repeat(100));
  await mkdir(long);
  process.env.TMPDIR = long;
  await expect(startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } })).rejects.toThrow(
    '100 bytes',
  );
  expect(await readdir(long)).toEqual([]);
});

test('socket client rejects oversized UTF-8 frames before sending while keeping the SDK connection healthy', async (t) => {
  const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'alice' } });
  t.after(() => server.close());

  const transport = new BrowserMcpSocketClientTransport({ path: server.path, token });
  const client = new Client({ name: 'frame-guard-test', version: '1' });
  t.after(() => client.close().catch(() => {}));
  await client.connect(transport);

  // Measure the exact serialized JSON-RPC frame envelope for a browser_act call.
  const makeActArgs = (text: string) => ({
    steps: [{ action: 'fill', ref: 'e1', text }],
  });
  // Client.callTool sends id=2 (id=0 initialize, id=1 or similar — calculate from actual envelope size).
  const probeFrame = socketJsonRpcFrameBytes({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'browser_act', arguments: makeActArgs('') },
  });
  const baseOverhead = probeFrame;

  // 1. Over-limit multibyte UTF-8 frame: character count < 256 KiB, but UTF-8 bytes > 256 KiB.
  // Each '中' is 3 UTF-8 bytes.
  const overMultiByte = '中'.repeat(
    Math.ceil((DEFAULT_SOCKET_MAX_MESSAGE_BYTES - baseOverhead + 9) / 3),
  );
  expect(overMultiByte.length).toBeLessThan(DEFAULT_SOCKET_MAX_MESSAGE_BYTES);
  const overErr = await client
    .callTool({ name: 'browser_act', arguments: makeActArgs(overMultiByte) })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(overErr).toBeInstanceOf(RangeError);
  expect((overErr as Error).message).toMatch(
    /Socket MCP request frame \(\d+ bytes\) exceeds the 262144-byte limit/,
  );
  expect((overErr as Error).message).toMatch(/textFile/);

  // 2. The exact same SDK connection must remain healthy immediately after pre-send rejection.
  const tabsReply = await client.callTool({ name: 'browser_tabs', arguments: {} });
  expect(tabsReply.isError).toBeUndefined();
  expect(tabsReply.structuredContent).toMatchObject({ connected: false, tabs: [] });

  // 3. A single frame at exactly DEFAULT_SOCKET_MAX_MESSAGE_BYTES clears the client guard
  //    (split across 3 fill steps so each step stays under the 100,000-char Zod cap).
  const exactShell = {
    jsonrpc: '2.0' as const,
    id: 3,
    method: 'tools/call',
    params: {
      name: 'browser_act',
      arguments: {
        steps: [
          { action: 'fill', ref: 'e1', text: '' },
          { action: 'fill', ref: 'e1', text: '' },
          { action: 'fill', ref: 'e1', text: '' },
        ],
      },
    },
  };
  const remaining = DEFAULT_SOCKET_MAX_MESSAGE_BYTES - socketJsonRpcFrameBytes(exactShell);
  const exactArgs = {
    steps: [
      { action: 'fill', ref: 'e1', text: 'a'.repeat(90_000) },
      { action: 'fill', ref: 'e1', text: 'b'.repeat(90_000) },
      { action: 'fill', ref: 'e1', text: 'c'.repeat(remaining - 180_000) },
    ],
  };
  expect(
    socketJsonRpcFrameBytes({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_act', arguments: exactArgs },
    }),
  ).toBe(DEFAULT_SOCKET_MAX_MESSAGE_BYTES);
  const exactReply = await client.callTool({ name: 'browser_act', arguments: exactArgs });
  // Reaches the server (fails on "No browser yet", NOT transport frame rejection or Connection closed).
  expect(exactReply.isError).toBe(true);
  expect(JSON.stringify(exactReply.content)).toMatch(/No browser yet|browser_navigate/i);
});

test('socket action="ping" authenticates without allocating a lease even under maxLeases: 1', async (t) => {
  const token = 'p'.repeat(40);
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'alice' },
    browser: { maxLeases: 1 },
  });
  const path = server.path;
  t.after(async () => {
    await server.close();
  });

  // 1. Ping before any client connects leaves leases at 0 and cleans up all temporary auth listeners.
  let pingBaseEnd = 0;
  let pingBaseClose = 0;
  const first = await socketAuthExchange(
    path,
    { type: 'stealthcdp-auth', token, action: 'ping' },
    2000,
    (s) => {
      pingBaseEnd = s.listenerCount('end');
      pingBaseClose = s.listenerCount('close');
    },
  );
  expect(first.socket.listenerCount('data')).toBe(0);
  expect(first.socket.listenerCount('end')).toBe(pingBaseEnd);
  expect(first.socket.listenerCount('close')).toBe(pingBaseClose);
  first.socket.destroy();
  expect(first.reply).toMatchObject({ type: 'stealthcdp-auth', ok: true, pid: process.pid });
  expect(server.manager.stats().leases).toBe(0);

  // Normal auth handshake also detaches all temporary auth line() listeners.
  let authBaseEnd = 0;
  let authBaseClose = 0;
  const authOnly = await socketAuthExchange(
    path,
    { type: 'stealthcdp-auth', token, leaseId: 'work' },
    2000,
    (s) => {
      authBaseEnd = s.listenerCount('end');
      authBaseClose = s.listenerCount('close');
    },
  );
  expect(authOnly.socket.listenerCount('data')).toBe(0);
  expect(authOnly.socket.listenerCount('end')).toBe(authBaseEnd);
  expect(authOnly.socket.listenerCount('close')).toBe(authBaseClose);
  authOnly.socket.destroy();
  expect(server.manager.stats().leases).toBe(1);

  // 2. First custom lease succeeds because ping did not take the single lease slot.
  const transport = new BrowserMcpSocketClientTransport({ path, token, leaseId: 'work' });
  const client = new Client({ name: 'work-client', version: '0.0.1' });
  t.after(async () => {
    await client.close();
  });
  await client.connect(transport);
  expect(server.manager.stats().leases).toBe(1);

  // 3. Ping still succeeds even while the sole lease slot is occupied.
  const whileFull = await socketAuthExchange(
    path,
    { type: 'stealthcdp-auth', token, action: 'ping' },
    2000,
  );
  whileFull.socket.destroy();
  expect(whileFull.reply).toMatchObject({ type: 'stealthcdp-auth', ok: true, pid: process.pid });
  expect(server.manager.stats().leases).toBe(1);
});

test('startBrowserMcpSocketServer rejects derived writeTimeout overflow before constructing manager or timers', async (t) => {
  const token = 'w'.repeat(40);
  const origSetInterval = globalThis.setInterval;
  let intervalCount = 0;
  t.mock.method(globalThis, 'setInterval', (...args: Parameters<typeof setInterval>) => {
    intervalCount++;
    return origSetInterval(...args);
  });

  await expect(
    startBrowserMcpSocketServer({
      tokens: { [token]: 'alice' },
      browser: { operationTimeout: 2_147_483_647 },
    }),
  ).rejects.toThrow(RangeError);
  expect(intervalCount).toBe(0);

  // Injected manager also validates derived writeTimeout, while explicit writeTimeout override succeeds.
  const manager = new BrowserSessionManager({ operationTimeout: 2_147_483_647 });
  t.after(async () => {
    await manager.close();
  });
  await expect(
    startBrowserMcpSocketServer({
      tokens: { [token]: 'alice' },
      manager,
    }),
  ).rejects.toThrow(RangeError);

  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'alice' },
    manager,
    writeTimeout: 60_000,
  });
  await server.close();
});
