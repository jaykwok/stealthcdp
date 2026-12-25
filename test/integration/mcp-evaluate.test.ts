import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  createBrowserMcpServer,
  BrowserSessionManager,
  MCP_PROTOCOL_VERSION,
} from '../../src/mcp/server.ts';
import { fixtureServer } from '../fixtures/server.ts';
import { recordWire, forbiddenAutomaticCommands } from '../fixtures/wire.ts';
import { poll } from '../../src/utils.ts';

function data(reply: CallToolResult): Record<string, any> {
  if (reply.isError) throw new Error(JSON.stringify(reply.structuredContent ?? reply.content));
  expect(reply.isError).not.toBe(true);
  return reply.structuredContent as Record<string, any>;
}
for (const transport of ['pipe', 'websocket'] as const) {
  test(`MCP evaluate ${transport}: JSON, failures, deadlines, cancellation and lease boundaries without Runtime.enable`, async (t) => {
    const fixture = await fixtureServer();
    t.after(() => fixture.server.stop());
    const wire = recordWire(transport);
    t.after(() => wire.restore());
    const manager = new BrowserSessionManager({
      launch: { transport, headless: process.env.STEALTHCDP_HEADFUL !== '1' },
    });
    const first = manager.create('first'),
      second = manager.create('second');
    const server = createBrowserMcpServer({}, { manager, principal: 'first', leaseId: first.id });
    const otherServer = createBrowserMcpServer(
      {},
      { manager, principal: 'second', leaseId: second.id },
    );
    const client = new Client(
      { name: 'script-test', version: '1' },
      { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
    );
    const other = new Client(
      { name: 'other-script-test', version: '1' },
      { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
    );
    const [a, b] = InMemoryTransport.createLinkedPair(),
      [c, d] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      await otherServer.connect(d);
      await other.connect(c);
      const { tabId } = data(
        await client.callTool({
          name: 'browser_navigate',
          arguments: { action: 'open', url: fixture.base + '/mcp' },
        }),
      );
      const run = (script: string, extra: Record<string, unknown> = {}) =>
        client.callTool({ name: 'browser_evaluate', arguments: { tabId, script, ...extra } });
      const arg = JSON.parse(
        '{"__proto__":{"kept":true},"quote":"\\\" ); globalThis.injected = true; //", "text":"中文😀"}',
      );
      expect(data(await run('return arg;', { arg }))).toEqual({ type: 'json', value: arg });
      expect(
        data(
          await run(
            'return { injected: typeof injected, bun: typeof Bun, process: typeof process, require: typeof require };',
          ),
        ).value,
      ).toEqual({
        injected: 'undefined',
        bun: 'undefined',
        process: 'undefined',
        require: 'undefined',
      });
      expect(data(await run('return;'))).toEqual({ type: 'undefined' });
      expect(data(await run('return null;'))).toEqual({ type: 'json', value: null });
      expect(data(await run('return [1, true, { x: "ok" }];')).value).toEqual([
        1,
        true,
        { x: 'ok' },
      ]);
      expect(data(await run('return await Promise.resolve(arg + 1);', { arg: 41 })).value).toBe(42);
      for (const script of [
        'return 1n;',
        'const x = {}; x.self = x; return x;',
        'return () => 1;',
        'return "x".repeat(262145);',
        'return (;',
        'globalThis.scriptOnce = (globalThis.scriptOnce || 0) + 1; throw new Error("intentional");',
      ])
        expect((await run(script, { world: 'main' })).isError).toBe(true);
      expect(data(await run('return scriptOnce;', { world: 'main' })).value).toBe(1);
      for (const extra of [
        { frameId: 'unknown' },
        { world: 'invalid' },
        { timeout: 0 },
        { script: 'x'.repeat(32769) },
        { arg: 'x'.repeat(32769) },
        { unexpected: true },
      ])
        expect((await run('globalThis.invalidRan = true;', extra)).isError).toBe(true);
      expect(data(await run('return typeof invalidRan;')).value).toBe('undefined');
      expect(
        (
          await other.callTool({
            name: 'browser_evaluate',
            arguments: { tabId, script: 'globalThis.wrongLease = true;' },
          })
        ).isError,
      ).toBe(true);
      expect(data(await run('return typeof wrongLease;')).value).toBe('undefined');
      // CDP's execution deadline stops this synchronous loop. A host timeout
      // alone would leave the renderer hung and the next evaluation would fail.
      expect((await run('while (true) {}', { timeout: 150 })).isError).toBe(true);
      expect(data(await run('return 7;', { timeout: 2000 })).value).toBe(7);
      expect((await run('await new Promise(() => {});', { timeout: 100 })).isError).toBe(true);
      const controller = new AbortController();
      const script = '/* cancel-script-probe */ await new Promise(() => {});';
      const pending = client.callTool(
        { name: 'browser_evaluate', arguments: { tabId, script, timeout: 15000 } },
        { signal: controller.signal },
      );
      const cancelled = pending.then(
        () => false,
        () => true,
      );
      await poll(
        async () =>
          wire.messages.some(
            (m) =>
              m.method === 'Runtime.evaluate' &&
              String(m.params?.expression).includes('cancel-script-probe'),
          ) || undefined,
        { timeout: 5000 },
      );
      controller.abort(new Error('script caller cancelled'));
      expect(await cancelled).toBe(true);
      expect(data(await run('return 9;')).value).toBe(9);
      expect(wire.messages.filter((m) => forbiddenAutomaticCommands.includes(m.method))).toEqual(
        [],
      );
      expect(
        wire.messages.some(
          (m) =>
            m.method === 'Runtime.evaluate' &&
            typeof m.params?.timeout === 'number' &&
            m.params.timeout > 0 &&
            m.params.timeout <= 150,
        ),
      ).toBe(true);
    } finally {
      await client.close();
      await other.close();
      await server.close();
      await otherServer.close();
      await manager.close();
    }
  });
}

test('MCP evaluate saveAs streams >12 MiB Blob and Uint8Array in chunks with single execution, exact SHA-256, and background tab open', async (t) => {
  const fixture = await fixtureServer();
  t.after(() => fixture.server.stop());
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-eval-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));
  const wire = recordWire('pipe');
  t.after(() => wire.restore());

  const manager = new BrowserSessionManager({
    launch: { transport: 'pipe', headless: process.env.STEALTHCDP_HEADFUL !== '1' },
    downloadDir: dlDir,
  });
  const lease = manager.create('stream');
  const server = createBrowserMcpServer({}, { manager, principal: 'stream', leaseId: lease.id });
  const client = new Client(
    { name: 'stream-save-test', version: '1' },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    const { tabId } = data(
      (await client.callTool({
        name: 'browser_navigate',
        arguments: { action: 'open', url: fixture.base },
      })) as CallToolResult,
    );

    // 1. Background tab open keeps the foreground tab active and succeeds cleanly.
    const bgOpen = data(
      (await client.callTool({
        name: 'browser_navigate',
        arguments: { action: 'open', url: `${fixture.base}/?bg=1`, background: true },
      })) as CallToolResult,
    );
    expect(bgOpen.tabId).not.toBe(tabId);
    const tabsAfterBg = data(
      (await client.callTool({
        name: 'browser_tabs',
        arguments: {},
      })) as CallToolResult,
    );
    expect(tabsAfterBg.activeTabId).toBe(tabId);

    // 2. >12 MiB Blob (13 MiB) executes once, streams in chunks, writes exact bytes + SHA-256.
    const size = 13 * 1024 * 1024;
    const expected = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i++) expected[i] = (i * 31 + 7) & 0xff;
    const expectedSha = createHash('sha256').update(expected).digest('hex');

    const blobSaved = data(
      (await client.callTool({
        name: 'browser_evaluate',
        arguments: {
          tabId,
          world: 'main',
          script: `
            globalThis.__streamExecCount = (globalThis.__streamExecCount || 0) + 1;
            const n = arg.size;
            const u8 = new Uint8Array(n);
            for (let i = 0; i < n; i++) u8[i] = (i * 31 + 7) & 0xff;
            return new Blob([u8], { type: 'application/pdf' });
          `,
          arg: { size },
          saveAs: { name: 'contract.pdf' },
          timeout: 30_000,
        },
      })) as CallToolResult,
    );
    expect(blobSaved).toMatchObject({
      saved: true,
      file: 'contract.pdf',
      sizeBytes: size,
      sha256: expectedSha,
      mediaType: 'application/pdf',
    });
    expect(
      data(
        (await client.callTool({
          name: 'browser_evaluate',
          arguments: { tabId, world: 'main', script: 'return globalThis.__streamExecCount;' },
        })) as CallToolResult,
      ).value,
    ).toBe(1);
    const onDisk = await readFile(join(dlDir, 'contract.pdf'));
    expect(onDisk.byteLength).toBe(size);
    expect(createHash('sha256').update(onDisk).digest('hex')).toBe(expectedSha);

    // 3. >12 MiB Uint8Array without overwrite deduplicates cleanly to "contract (1).pdf".
    const arrSaved = data(
      (await client.callTool({
        name: 'browser_evaluate',
        arguments: {
          tabId,
          script: `
            const n = arg.size;
            const u8 = new Uint8Array(n);
            for (let i = 0; i < n; i++) u8[i] = (i * 31 + 7) & 0xff;
            return u8;
          `,
          arg: { size },
          saveAs: { name: 'contract.pdf' },
          timeout: 30_000,
        },
      })) as CallToolResult,
    );
    expect(arrSaved).toMatchObject({
      saved: true,
      file: 'contract (1).pdf',
      sizeBytes: size,
      sha256: expectedSha,
    });

    // Zero leftover temp files and zero Runtime.enable traffic.
    const entries = (await readdir(dlDir)).sort();
    expect(entries).toEqual(['contract (1).pdf', 'contract.pdf']);
    expect(wire.messages.filter((m) => forbiddenAutomaticCommands.includes(m.method))).toEqual([]);
  } finally {
    await client.close();
    await server.close();
    await manager.close();
  }
});
