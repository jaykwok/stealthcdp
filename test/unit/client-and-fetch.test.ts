import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  connectDaemon,
  DaemonClient,
  daemonStatus,
  ensureDaemon,
  ToolCallError,
  type ClientSnapshotOptions,
} from '../../src/client/index.ts';
import { runCliSubcommand } from '../../src/cli/index.ts';
import { createBrowserMcpHttpService } from '../../src/mcp/http.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { poll, removeTree } from '../../src/utils.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('stealthcdp/client multiplexes >20 concurrent requests over one socket, preserves special URLs/中文, handles ToolCallError, and reaps ephemeral tabs on dispose', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObject', () => undefined);

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      extensions: ['downloads', 'evaluate', 'fetch'],
      maxConcurrentTabs: 8,
      queueLimit: 64,
    },
  });
  t.after(() => server.close());

  let ephemeralTabId = '';
  let keepTabId = '';

  {
    await using client = await connectDaemon({
      socketPath: server.path,
      token,
      leaseId: 'client-test',
    });
    assert.equal(client.serverPid, process.pid);
    assert.equal(client.config?.maxConcurrentTabs, 8);
    assert.equal(client.config?.queueLimit, 64);

    // 1. Multiplex 24 concurrent calls on ONE socket (previously broke at 16!)
    const statuses = await Promise.all(Array.from({ length: 24 }, () => client.status()));
    assert.equal(statuses.length, 24);
    assert.ok(statuses.every((s) => s.pid === process.pid && s.config.maxConcurrentTabs === 8));

    // 2. Open one persistent tab and one connection-ephemeral tab
    const kept = await client.open();
    keepTabId = kept.tabId;
    const eph = await client.open(undefined, { ephemeral: 'connection', tag: 'worker-1' });
    ephemeralTabId = eph.tabId;
    assert.equal(eph.ephemeral, 'connection');

    // 3. Special URL characters (&, (), %, Chinese) travel verbatim over RPC (zero cmd.exe mangling)
    const trickyUrl =
      'https://erp.example.test/contractAction.do?value(act)=modify&value(id)=123&name=测试%20合同';
    let seenUrl = '';
    chrome.handle('Page.navigate', (params, cmd) => {
      seenUrl = String((params as { url?: string } | undefined)?.url ?? '');
      return chrome.commitNavigation(cmd.sessionId!, seenUrl);
    });
    await client.goto(keepTabId, trickyUrl, { waitUntil: 'commit' });
    assert.equal(seenUrl, trickyUrl);

    // 4. ToolCallError exposes structured error details cleanly
    await assert.rejects(
      () => client.call('browser_close_tab', { tabId: 'active' }),
      (err: unknown) => {
        assert.ok(err instanceof ToolCallError);
        assert.equal(err.tool, 'browser_close_tab');
        assert.match(err.message, /explicit tabId/);
        return true;
      },
    );

    // 5. listTools & readResource work over the same direct RPC socket
    const tools = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'browser_fetch'));
    const res = await client.readResource('browser://state');
    assert.equal(res.contents.length, 1);
  }
  // `await using` disposed client -> ephemeral tab must be automatically reaped while keepTab survives!

  await using observer = await connectDaemon({
    socketPath: server.path,
    token,
    leaseId: 'client-test',
  });
  await poll(
    async () => {
      const { tabs } = (await observer.tabs()) as { tabs: Array<{ tabId: string }> };
      return tabs.every((tab) => tab.tabId !== ephemeralTabId) ? tabs : undefined;
    },
    { timeout: 3000 },
  );
  const { tabs } = (await observer.tabs()) as { tabs: Array<{ tabId: string }> };
  assert.ok(tabs.some((tab) => tab.tabId === keepTabId));
  assert.ok(!tabs.some((tab) => tab.tabId === ephemeralTabId));
});

test('browser_fetch and client.fetchToFile run concurrently on the SAME tab, stream binary to downloadDir with sha256, and enforce requireOk / URL guards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-fetch-to-file-'));
  t.after(() => removeTree(dir));

  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObject', () => undefined);

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      downloadDir: dir,
      extensions: ['downloads', 'fetch'],
      maxConcurrentTabs: 8,
      queueLimit: 32,
    },
  });
  t.after(() => server.close());

  await using client = await connectDaemon({
    socketPath: server.path,
    token,
    leaseId: 'fetch-test',
  });
  const { tabId } = await client.open();

  // 1. Preflight URL / option guards reject unsafe schemes & path traversal before hitting Chrome
  await assert.rejects(
    () => client.fetch('file:///etc/passwd', { tabId }),
    (err: unknown) => err instanceof Error && /HTTP\(S\) URL|relative path/i.test(err.message),
  );
  await assert.rejects(
    () => client.fetch('javascript:alert(1)', { tabId }),
    (err: unknown) => err instanceof Error && /HTTP\(S\) URL|relative path/i.test(err.message),
  );
  await assert.rejects(
    () => client.fetchToFile('/api/doc', { name: '../escape.pdf' }, { tabId }),
    (err: unknown) => err instanceof ToolCallError && /plain file name/i.test(err.message),
  );

  // 2. Concurrent streaming fetchToFile on the SAME tabId (proves true shared-lane overlap + multi-chunk >3 MiB streaming!)
  const chunkSize = 3 * 1024 * 1024;
  const multiChunkBuf = Buffer.alloc(chunkSize + 1, 0x41);
  multiChunkBuf[0] = 0x25; // '%'
  multiChunkBuf[chunkSize] = 0x5a; // 'Z'
  const payloads = new Map<string, Buffer>([
    ['obj-a', multiChunkBuf],
    ['obj-b', Buffer.from('PDF-CONTENT-ATTACHMENT-B-'.repeat(500), 'utf8')],
    ['obj-c', Buffer.from('PDF-CONTENT-ATTACHMENT-C-'.repeat(300), 'utf8')],
  ]);
  const chunkRanges = new Map<string, Array<[number, number]>>();
  const releasedIds: string[] = [];
  chrome.handle('Runtime.releaseObject', (params) => {
    const id = (params as { objectId?: string } | undefined)?.objectId;
    if (id) releasedIds.push(id);
    return undefined;
  });
  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  let activeFetches = 0;
  let peakFetches = 0;

  chrome.handle('Runtime.callFunctionOn', async (params) => {
    const p = params as {
      functionDeclaration?: string;
      arguments?: Array<{ value?: unknown }>;
      objectId?: string;
    };
    const decl = p.functionDeclaration ?? '';
    // Initial pageFetchBlob call via evaluateHandle -> Runtime.callFunctionOn
    if (decl.includes('pageFetchBlob') || decl.includes('__scdpFetches')) {
      const arg = (p.arguments?.[0]?.value ?? {}) as { url?: string; requireOk?: boolean };
      const url = String(arg.url ?? '');
      if (url.includes('404')) {
        return { result: { type: 'object', objectId: 'obj-404' } };
      }
      const key = url.endsWith('/a') ? 'obj-a' : url.endsWith('/b') ? 'obj-b' : 'obj-c';
      activeFetches++;
      peakFetches = Math.max(peakFetches, activeFetches);
      const gate = deferred<void>();
      gates.set(key, gate);
      try {
        await gate.promise;
      } finally {
        activeFetches--;
      }
      return { result: { type: 'object', objectId: key } };
    }
    // Metadata unwrap call on RemoteObject
    if (p.objectId && decl.includes('this.statusText')) {
      if (p.objectId === 'obj-404') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/missing/404',
              status: 404,
              statusText: 'Not Found',
              ok: false,
              redirected: false,
              type: 'basic',
              headers: { 'content-type': 'text/html' },
              mediaType: 'text/html',
              size: 0,
              kind: 'none',
            },
          },
        };
      }
      const buf = payloads.get(p.objectId)!;
      return {
        result: {
          type: 'object',
          value: {
            url: `https://erp.test/files/${p.objectId}`,
            status: 200,
            statusText: 'OK',
            ok: true,
            redirected: false,
            type: 'basic',
            headers: { 'content-type': 'application/pdf' },
            mediaType: 'application/pdf',
            size: buf.byteLength,
            kind: 'blob',
          },
        },
      };
    }
    // Binary chunk read call on RemoteObject
    if (p.objectId && decl.includes('arrayBuffer')) {
      const buf = payloads.get(p.objectId)!;
      const start = Number(p.arguments?.[0]?.value ?? 0);
      const end = Number(p.arguments?.[1]?.value ?? buf.byteLength);
      const list = chunkRanges.get(p.objectId) ?? [];
      list.push([start, end]);
      chunkRanges.set(p.objectId, list);
      return {
        result: {
          type: 'string',
          value: buf.subarray(start, end).toString('base64'),
        },
      };
    }
    // Inline pageFetch
    if (decl.includes('responseType')) {
      return {
        result: {
          type: 'object',
          value: {
            url: 'https://erp.test/api/detail',
            status: 200,
            statusText: 'OK',
            ok: true,
            redirected: false,
            type: 'basic',
            headers: { 'content-type': 'application/json' },
            body: { id: 42, title: '采购合同' },
          },
        },
      };
    }
    return { result: { type: 'undefined' } };
  });

  // Launch 3 downloads simultaneously on the SAME tabId over ONE persistent socket!
  const dA = client.fetchToFile('/files/a', { name: 'att-a.pdf', overwrite: true }, { tabId });
  const dB = client.fetchToFile('/files/b', { name: 'att-b.pdf', overwrite: true }, { tabId });
  const dC = client.fetchToFile('/files/c', { name: 'att-c.pdf', overwrite: true }, { tabId });

  for (let i = 0; i < 60 && gates.size < 3; i++) await sleep(5);
  assert.equal(peakFetches, 3, 'all 3 fetchToFile calls on the SAME tab must execute concurrently');
  for (const g of gates.values()) g.resolve();

  const [rA, rB, rC] = await Promise.all([dA, dB, dC]);
  for (const [key, res, expectedFile] of [
    ['obj-a', rA, 'att-a.pdf'],
    ['obj-b', rB, 'att-b.pdf'],
    ['obj-c', rC, 'att-c.pdf'],
  ] as const) {
    const expectedBuf = payloads.get(key)!;
    const expectedSha = createHash('sha256').update(expectedBuf).digest('hex');
    assert.equal(res.saved, true);
    assert.equal(res.status, 200);
    assert.equal(res.file, expectedFile);
    assert.equal(res.sizeBytes, expectedBuf.byteLength);
    assert.equal(res.sha256, expectedSha);
    assert.deepEqual(await readFile(res.path), expectedBuf);
  }
  // Verify exact two-chunk streaming (3 MiB + 1 byte) and single RemoteObject release.
  assert.deepEqual(chunkRanges.get('obj-a'), [
    [0, chunkSize],
    [chunkSize, chunkSize + 1],
  ]);
  assert.deepEqual(
    releasedIds.filter((id) => id === 'obj-a'),
    ['obj-a'],
  );

  // 3. requireOk (default true for fetchToFile) rejects 404 without writing any file to disk!
  await assert.rejects(
    () => client.fetchToFile('/missing/404', { name: 'should-not-exist.pdf' }, { tabId }),
    (err: unknown) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.structured?.failedPhase, 'http');
      assert.equal(err.structured?.status, 404);
      return true;
    },
  );
  const filesOnDisk = (await readdir(dir)).sort();
  assert.deepEqual(filesOnDisk, ['att-a.pdf', 'att-b.pdf', 'att-c.pdf']);
});

test('ensureDaemon and daemonStatus manage real background daemon lifecycle cleanly via stealthcdp/client', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-client-ensure-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const statePath = join(dir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = statePath;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(dir);
  });

  const before = await daemonStatus();
  assert.equal(before.running, false);
  assert.equal(before.statePath, statePath);

  // Start & connect via ensureDaemon
  const first = await ensureDaemon({
    flags: ['--max-concurrent-tabs', '8', '--queue-limit', '64'],
    leaseId: 'orchestrator',
  });
  try {
    assert.equal(first.daemon.action, 'started');
    assert.equal(first.client.config?.maxConcurrentTabs, 8);
    assert.ok(first.client.config?.extensions.includes('fetch'));
    const liveStatus = await first.client.status();
    assert.equal(liveStatus.config.queueLimit, 64);
    assert.ok(first.client instanceof DaemonClient);
  } finally {
    await first.client.close();
  }

  // Re-ensure with same flags reuses seamlessly
  const second = await ensureDaemon({
    flags: ['--queue-limit', '64', '--max-concurrent-tabs', '8'],
    leaseId: 'orchestrator',
  });
  try {
    assert.equal(second.daemon.action, 'reused');
    assert.equal(second.daemon.pid, first.daemon.pid);
  } finally {
    await second.client.close();
  }

  // Mismatch without restartOnMismatch throws with diff attached
  await assert.rejects(
    () => ensureDaemon({ flags: ['--max-concurrent-tabs', '4'] }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /config mismatch.*maxConcurrentTabs/);
      assert.deepEqual((err as { diff?: Record<string, unknown> }).diff?.maxConcurrentTabs, {
        current: 8,
        desired: 4,
      });
      return true;
    },
  );
});

test('ensureDaemon rejects explicit endpoint options and respects pre-aborted signals without spawning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-ensure-guards-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const statePath = join(dir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = statePath;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(dir);
  });

  // 1. Rejects explicit socketPath/token/tokenEnv at runtime BEFORE touching local state.
  await assert.rejects(
    () =>
      ensureDaemon({
        socketPath: '\\\\.\\pipe\\stealthcdp-fake-ignored',
        token: 'fake-token',
      } as unknown as Parameters<typeof ensureDaemon>[0]),
    (err: unknown) => err instanceof TypeError && /connectDaemon/i.test(err.message),
  );
  assert.equal((await daemonStatus()).running, false);

  // 2. Pre-aborted signal rejects cleanly and never spawns a background daemon process.
  const preAborted = new AbortController();
  preAborted.abort(new Error('already cancelled'));
  await assert.rejects(() => ensureDaemon({ signal: preAborted.signal }), /already cancelled/);
  assert.equal((await daemonStatus()).running, false);
});

test('inline browser_fetch tracks dispatch ledger on navigation (post-dispatch non-retryable vs pre-dispatch retryable) and releases late fetchToFile Blob handles', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-fetch-edge-'));
  t.after(() => removeTree(dir));

  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);

  const releasedObjectIds: string[] = [];
  chrome.handle('Runtime.releaseObject', (params) => {
    const id = (params as { objectId?: string } | undefined)?.objectId;
    if (id) releasedObjectIds.push(id);
    return undefined;
  });

  let isolatedWorldMode: 'ok' | 'navigate-before-dispatch' = 'ok';
  chrome.handle('Page.createIsolatedWorld', (_params, cmd) => {
    if (isolatedWorldMode === 'navigate-before-dispatch') {
      chrome.commitNavigation(cmd.sessionId!, 'https://erp.test/pre-dispatch-nav');
    }
    return { executionContextId: 1 };
  });

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      downloadDir: dir,
      extensions: ['downloads', 'fetch'],
    },
  });
  t.after(() => server.close());

  await using client = await connectDaemon({
    socketPath: server.path,
    token,
    leaseId: 'fetch-edge-lease',
  });
  const { tabId } = await client.open();

  // 1. Inline POST dispatched, then frame navigates before reply -> dispatch: "sent", retryable: false.
  chrome.handle('Runtime.callFunctionOn', async (params, cmd) => {
    const decl = String(
      (params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '',
    );
    if (decl.includes('responseType')) {
      chrome.commitNavigation(cmd.sessionId!, 'https://erp.test/after-post');
      return { result: { type: 'object', value: { status: 200, ok: true, body: 'ok' } } };
    }
    return { result: { type: 'undefined' } };
  });
  await assert.rejects(
    () => client.fetch('/api/submit', { tabId, method: 'POST', body: '{"x":1}' }),
    (err: unknown) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.structured?.error, 'StaleElementError');
      assert.equal(err.structured?.dispatch, 'sent');
      assert.equal(err.retryable, false);
      assert.equal(err.structured?.failedPhase, 'fetch');
      return true;
    },
  );

  // 2. Context loss BEFORE Runtime.callFunctionOn is dispatched -> retryable: true, no dispatch: "sent".
  isolatedWorldMode = 'navigate-before-dispatch';
  await assert.rejects(
    () => client.fetch('/api/submit', { tabId, method: 'POST', body: '{"x":2}' }),
    (err: unknown) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.structured?.error, 'StaleElementError');
      assert.equal(err.structured?.dispatch, undefined);
      assert.equal(err.retryable, true);
      assert.equal(err.structured?.failedPhase, 'preflight');
      return true;
    },
  );
  isolatedWorldMode = 'ok';

  // 3. fetchToFile timeout where abortPageFetch returns false and original handle resolves late -> late handle released!
  const lateGate = deferred<void>();
  chrome.handle('Runtime.callFunctionOn', async (params) => {
    const decl = String(
      (params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '',
    );
    if (
      decl.includes('abortPageFetch') ||
      (decl.includes('__scdpFetches') && decl.includes('.abort()') && !decl.includes('fetch('))
    ) {
      return { result: { type: 'boolean', value: false } };
    }
    if (decl.includes('__scdpFetches')) {
      await lateGate.promise;
      return { result: { type: 'object', objectId: 'late-blob-handle' } };
    }
    return { result: { type: 'undefined' } };
  });

  await assert.rejects(
    () => client.fetchToFile('/api/slow.bin', { name: 'slow.bin' }, { tabId, timeout: 150 }),
    (err: unknown) => err instanceof ToolCallError && /cancelled/i.test(err.message),
  );
  lateGate.resolve();
  await poll(async () => (releasedObjectIds.includes('late-blob-handle') ? true : undefined), {
    timeout: 2000,
  });
  assert.deepEqual(
    releasedObjectIds.filter((id) => id === 'late-blob-handle'),
    ['late-blob-handle'],
    'late RemoteObject handle must be released exactly once',
  );
});

test('RPC handles 4 MiB inline responses, isolates single-frame oversize errors without dropping connection, exposes input JSON schemas, and decouples client RPC timeout from tool args', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      extensions: ['fetch', 'evaluate'],
    },
  });
  t.after(() => server.close());

  await using client = await connectDaemon({
    socketPath: server.path,
    token,
    leaseId: 'rpc-contract-lease',
  });
  const { tabId } = await client.open(undefined, { ephemeral: 'connection' });

  // 1. listTools() uses input JSON schema (defaulted optional fields are NOT required).
  const tools = await client.listTools();
  const fetchTool = tools.find((item) => item.name === 'browser_fetch');
  assert.deepEqual(fetchTool?.inputSchema.required, ['url']);
  const navTool = tools.find((item) => item.name === 'browser_navigate');
  assert.equal(navTool?.inputSchema.required, undefined);

  // 2. client.tabs({}, { timeout: 500 }) does NOT inject timeout into strict browser_tabs args.
  const tabsRes = await client.tabs({}, { timeout: 500 });
  assert.ok(Array.isArray((tabsRes as { tabs?: unknown[] }).tabs));

  // Invalid options.timeout fails fast with RangeError.
  await assert.rejects(
    () => client.tabs({}, { timeout: 0 }),
    (err: unknown) => err instanceof RangeError,
  );

  // Explicit options.timeout bounds RPC wait directly (does not wait 60s).
  const hangGate = deferred<void>();
  chrome.handle('Runtime.callFunctionOn', async (params) => {
    const decl = String(
      (params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '',
    );
    if (decl.includes('responseType')) {
      const arg = (params as { arguments?: Array<{ value?: { url?: string } }> }).arguments?.[0]
        ?.value;
      if (arg?.url === '/hang') {
        await hangGate.promise;
      }
      if (arg?.url === '/big-4m') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/big-4m',
              status: 200,
              statusText: 'OK',
              ok: true,
              redirected: false,
              type: 'basic',
              headers: { 'content-type': 'text/plain' },
              body: 'A'.repeat(4 * 1024 * 1024),
            },
          },
        };
      }
      if (arg?.url === '/oversize-9m') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/oversize-9m',
              status: 200,
              statusText: 'OK',
              ok: true,
              redirected: false,
              type: 'basic',
              headers: { 'content-type': 'text/plain' },
              body: 'B'.repeat(9 * 1024 * 1024),
            },
          },
        };
      }
    }
    return { result: { type: 'undefined' } };
  });

  const startedAt = Date.now();
  await assert.rejects(
    () => client.fetch('/hang', { tabId, timeout: 10_000 }, { timeout: 120 }),
    /timed out after 120ms/,
  );
  assert.ok(
    Date.now() - startedAt < 2500,
    'explicit options.timeout should bound RPC wait directly',
  );
  hangGate.resolve();
  await sleep(20);

  // 3. 4 MiB inline response succeeds (redundant JSON text stripped, well inside 8 MiB output cap).
  const fourMeg = await client.fetch<{ body: string }>('/big-4m', {
    tabId,
    maxBytes: 5 * 1024 * 1024,
  });
  assert.equal(fourMeg.body.length, 4 * 1024 * 1024);

  // 4. Single frame exceeding 8 MiB output limit rejects ONLY that request with RangeError
  //    without closing the shared connection or reaping ephemeral tabs!
  await assert.rejects(
    () => client.fetch('/oversize-9m', { tabId, maxBytes: 10 * 1024 * 1024 }),
    (err: unknown) =>
      err instanceof Error && err.name === 'RangeError' && /output limit/i.test(err.message),
  );
  assert.equal(client.isClosed, false);
  const afterStatus = await client.status();
  assert.equal(afterStatus.pid, process.pid);
  const afterTabs = (await client.tabs()) as { tabs: Array<{ tabId: string }> };
  assert.ok(
    afterTabs.tabs.some((tab) => tab.tabId === tabId),
    'ephemeral tab must survive isolated oversize error',
  );

  // 5. Tiny maxOutputBufferSize (smaller than error frame itself) fails cleanly without recursion.
  const tinyToken = randomBytes(24).toString('hex');
  const tinyServer = await startBrowserMcpSocketServer({
    tokens: { [tinyToken]: 'cli' },
    maxOutputBufferSize: 32,
    browser: { connect: { endpoint: chrome.endpoint, attach: 'all' } },
  });
  t.after(() => tinyServer.close());
  const tinyClient = await connectDaemon({ socketPath: tinyServer.path, token: tinyToken });
  await assert.rejects(() => tinyClient.status(), /closed/i);
  await tinyClient.close();
});

test('serveDaemonRpcConnection enforces single per-connection drain write deadline when socket backpressures', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { BrowserSessionManager } = await import('../../src/runtime/manager.ts');
  const { serveDaemonRpcConnection } = await import('../../src/daemon/rpc.ts');

  const manager = new BrowserSessionManager();
  t.after(() => manager.close());
  const lease = manager.create('cli');

  // Minimal mock Socket whose write() returns false (backpressured) without emitting 'drain'.
  class StalledSocket extends EventEmitter {
    destroyed = false;
    writable = true;
    writableLength = 0;
    resume() {
      return this;
    }
    write() {
      return false;
    }
    destroy() {
      if (this.destroyed) return this;
      this.destroyed = true;
      this.writable = false;
      this.emit('close');
      return this;
    }
  }

  const sock = new StalledSocket();
  const errors: Error[] = [];
  const handle = await serveDaemonRpcConnection(sock as never, {
    manager,
    principal: 'cli',
    leaseId: lease.id,
    connectionId: 'drain-test-conn',
    limits: { messages: 65_536, output: 1024 * 1024, requests: 16, write: 80 },
    onError: (err) => errors.push(err),
  });
  t.after(() => handle.close());

  // Send two concurrent status requests while socket never drains; only ONE drain timer should fire.
  sock.emit('data', Buffer.from('{"id":1,"method":"status"}\n{"id":2,"method":"status"}\n'));
  await poll(async () => (sock.destroyed ? true : undefined), { timeout: 2000 });
  assert.equal(sock.listenerCount('drain'), 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /write deadline exceeded/i);
});

test('connectDaemon enforces localPath before connecting and honors cancellation across discovery and handshake', async (t) => {
  const { createServer } = await import('node:net');

  // 1. P2-01: Invalid local pipe/socket path throws TypeError with ZERO connection attempt.
  let unexpectedConnections = 0;
  const badPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\not-stealthcdp-${randomBytes(6).toString('hex')}`
      : `relative-socket-${randomBytes(6).toString('hex')}.sock`;
  const badServer = createServer((sock) => {
    unexpectedConnections++;
    sock.destroy();
  });
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      badServer.once('error', reject);
      badServer.listen(badPath, () => resolve());
    });
    t.after(() => new Promise<void>((resolve) => badServer.close(() => resolve())));
  }
  await assert.rejects(
    () =>
      connectDaemon({
        socketPath: badPath,
        token: randomBytes(24).toString('hex'),
      }),
    (err: unknown) => err instanceof TypeError,
  );
  assert.equal(unexpectedConnections, 0, 'localPath guard must reject before dialing socket');

  // 2. P2-02a: Pre-aborted connectDaemon() in auto-discovery mode never spawns a daemon.
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-connect-cancel-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const statePath = join(dir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = statePath;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(dir);
  });

  const preAborted = new AbortController();
  preAborted.abort(new Error('connect pre-aborted'));
  await assert.rejects(() => connectDaemon({ signal: preAborted.signal }), /connect pre-aborted/);
  assert.equal((await daemonStatus()).running, false);

  // 3. P2-02b: Aborting mid-handshake destroys the socket immediately with the original abort reason.
  const slowPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-slow-${randomBytes(6).toString('hex')}`
      : join(dir, 'slow.sock');
  const gotAuth = deferred<void>();
  let peerClosed = false;
  const slowServer = createServer((sock) => {
    sock.once('data', () => gotAuth.resolve());
    sock.once('close', () => {
      peerClosed = true;
    });
  });
  await new Promise<void>((resolve, reject) => {
    slowServer.once('error', reject);
    slowServer.listen(slowPath, () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => slowServer.close(() => resolve())));

  const midAbort = new AbortController();
  const startedAt = Date.now();
  const connecting = connectDaemon({
    socketPath: slowPath,
    token: randomBytes(24).toString('hex'),
    handshakeTimeout: 5000,
    signal: midAbort.signal,
  });
  await gotAuth.promise;
  midAbort.abort(new Error('handshake cancelled by caller'));
  await assert.rejects(() => connecting, /handshake cancelled by caller/);
  assert.ok(
    Date.now() - startedAt < 2000,
    'mid-handshake abort must not wait for handshakeTimeout',
  );
  await poll(async () => (peerClosed ? true : undefined), { timeout: 2000 });

  // 4. Aborting during state-file auto-discovery probe cancels immediately (not 1500ms unresponsive)
  //    for BOTH connectDaemon() and ensureDaemon() while preserving the original abort reason.
  const { writeFile } = await import('node:fs/promises');
  let probeAuthGate = deferred<void>();
  const discoveryPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-probe-${randomBytes(6).toString('hex')}`
      : join(dir, 'probe.sock');
  const probeServer = createServer((sock) => {
    sock.once('data', () => probeAuthGate.resolve());
  });
  await new Promise<void>((resolve, reject) => {
    probeServer.once('error', reject);
    probeServer.listen(discoveryPath, () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => probeServer.close(() => resolve())));

  await writeFile(
    statePath,
    JSON.stringify({
      pid: process.pid,
      path: discoveryPath,
      token: randomBytes(24).toString('hex'),
      startedAt: Date.now(),
    }),
    'utf8',
  );

  // 4a. connectDaemon() auto-discovery probe cancellation
  const discAbort1 = new AbortController();
  const discStart1 = Date.now();
  const discConn = connectDaemon({ signal: discAbort1.signal });
  await probeAuthGate.promise;
  discAbort1.abort(new Error('discovery connect aborted'));
  await assert.rejects(() => discConn, /discovery connect aborted/);
  assert.ok(Date.now() - discStart1 < 750, 'connectDaemon discovery probe must cancel immediately');

  // 4b. ensureDaemon() existing-instance probe cancellation
  probeAuthGate = deferred<void>();
  const discAbort2 = new AbortController();
  const discStart2 = Date.now();
  const discEnsure = ensureDaemon({ signal: discAbort2.signal });
  await probeAuthGate.promise;
  discAbort2.abort(new Error('discovery ensure aborted'));
  await assert.rejects(() => discEnsure, /discovery ensure aborted/);
  assert.ok(Date.now() - discStart2 < 750, 'ensureDaemon discovery probe must cancel immediately');
});

test('fetchToFile and browser_fetch enforce rejectContentTypes before disk write, expose sanitized contentDispositionFilename, and support CLI --reject-content-types', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  const sessionFrameIds = new Map<string, string>();
  chrome.handle('Page.navigate', (params, cmd) => {
    const res = chrome.commitNavigation(
      cmd.sessionId!,
      String((params as { url?: string }).url ?? ''),
    );
    sessionFrameIds.set(cmd.sessionId!, res.frameId);
    return res;
  });
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObject', () => undefined);

  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-fetch-mime-'));
  t.after(() => removeTree(dir));
  const existingPath = join(dir, 'report.xlsx');
  await writeFile(existingPath, Buffer.from('original-report-bytes'));

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      downloadDir: dir,
      extensions: ['downloads', 'fetch'],
    },
  });
  t.after(() => server.close());

  const client = await connectDaemon({ socketPath: server.path, token });
  t.after(() => client.close());
  const { tabId } = await client.open('https://erp.test/reports');

  const pdfBytes = Buffer.from('%PDF-1.7\nreport-content');
  const seenRejectArgs: Array<string[] | undefined> = [];
  let blobChunkReadCalled = 0;

  chrome.handle('Runtime.callFunctionOn', (params) => {
    const p = params as {
      functionDeclaration?: string;
      arguments?: Array<{ value?: unknown }>;
      objectId?: string;
    };
    const decl = p.functionDeclaration ?? '';
    if (decl.includes('responseType')) {
      const arg = (p.arguments?.[0]?.value ?? {}) as {
        url?: string;
        rejectContentTypes?: string[];
      };
      seenRejectArgs.push(arg.rejectContentTypes);
      return {
        result: {
          type: 'object',
          value: {
            url: 'https://erp.test/inline-html',
            status: 200,
            statusText: 'OK',
            ok: true,
            redirected: false,
            type: 'basic',
            headers: { 'content-type': 'text/html; charset=utf-8' },
            mediaType: 'text/html',
            rejectedContentType: 'text/html',
            body: null,
          },
        },
      };
    }
    if (decl.includes('pageFetchBlob') || decl.includes('__scdpFetches')) {
      const arg = (p.arguments?.[0]?.value ?? {}) as {
        url?: string;
        rejectContentTypes?: string[];
      };
      seenRejectArgs.push(arg.rejectContentTypes);
      const url = String(arg.url ?? '');
      if (url.includes('/login-redirect'))
        return { result: { type: 'object', objectId: 'obj-html' } };
      if (url.includes('/error-500')) return { result: { type: 'object', objectId: 'obj-500' } };
      if (url.includes('/utf8-name')) return { result: { type: 'object', objectId: 'obj-utf8' } };
      return { result: { type: 'object', objectId: 'obj-ascii' } };
    }
    if (p.objectId && decl.includes('this.statusText')) {
      if (p.objectId === 'obj-html') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/login',
              status: 200,
              statusText: 'OK',
              ok: true,
              redirected: true,
              type: 'basic',
              headers: { 'content-type': 'Text/HTML; charset=utf-8' },
              mediaType: 'text/html',
              size: 0,
              kind: 'none',
              rejectedContentType: 'text/html',
            },
          },
        };
      }
      if (p.objectId === 'obj-500') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/error-500',
              status: 500,
              statusText: 'Internal Server Error',
              ok: false,
              redirected: false,
              type: 'basic',
              headers: { 'content-type': 'text/html' },
              mediaType: 'text/html',
              size: 0,
              kind: 'none',
            },
          },
        };
      }
      if (p.objectId === 'obj-utf8') {
        return {
          result: {
            type: 'object',
            value: {
              url: 'https://erp.test/utf8-name',
              status: 200,
              statusText: 'OK',
              ok: true,
              redirected: false,
              type: 'basic',
              headers: {
                'content-type': 'application/pdf',
                'content-disposition':
                  'attachment; filename="fallback.pdf"; filename*=UTF-8\'\'..%2F..%2F%E6%9C%88%E5%BA%A6%E6%8A%A5%E8%A1%A8.pdf',
              },
              mediaType: 'application/pdf',
              size: pdfBytes.byteLength,
              kind: 'blob',
            },
          },
        };
      }
      return {
        result: {
          type: 'object',
          value: {
            url: 'https://erp.test/ascii-name',
            status: 200,
            statusText: 'OK',
            ok: true,
            redirected: false,
            type: 'basic',
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': 'attachment; filename="..\\secret\\Q4:report.pdf"',
            },
            mediaType: 'application/pdf',
            size: pdfBytes.byteLength,
            kind: 'blob',
          },
        },
      };
    }
    if (p.objectId && decl.includes('arrayBuffer')) {
      blobChunkReadCalled++;
      const start = Number(p.arguments?.[0]?.value ?? 0);
      const end = Number(p.arguments?.[1]?.value ?? pdfBytes.byteLength);
      return {
        result: { type: 'string', value: pdfBytes.subarray(start, end).toString('base64') },
      };
    }
    return { result: { type: 'undefined' } };
  });

  // 1. HTTP 200 text/html; charset=utf-8 rejected before reading body or touching existing report.xlsx
  await assert.rejects(
    () =>
      client.fetchToFile(
        '/login-redirect',
        { name: 'report.xlsx', overwrite: true },
        { tabId, rejectContentTypes: ['Text/HTML', 'application/json'] },
      ),
    (err: unknown) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.structured?.failedPhase, 'content_type');
      assert.equal(err.structured?.retryable, false);
      assert.equal(err.structured?.status, 200);
      assert.equal(err.structured?.url, 'https://erp.test/login');
      assert.equal(err.structured?.mediaType, 'text/html');
      return true;
    },
  );
  assert.equal(blobChunkReadCalled, 0, 'rejected response must never stream chunks');
  assert.deepEqual(await readFile(existingPath, 'utf8'), 'original-report-bytes');
  assert.deepEqual(seenRejectArgs[0], ['text/html', 'application/json']);

  // 2. HTTP 500 with requireOk: true reports failedPhase: 'http' (precedence over rejectContentTypes)
  await assert.rejects(
    () =>
      client.fetchToFile(
        '/error-500',
        { name: 'never-created.pdf' },
        { tabId, rejectContentTypes: ['text/html'] },
      ),
    (err: unknown) => {
      assert.ok(err instanceof ToolCallError);
      assert.equal(err.structured?.failedPhase, 'http');
      assert.equal(err.structured?.status, 500);
      return true;
    },
  );
  assert.deepEqual(await readdir(dir), ['report.xlsx']);

  // 3. RFC 5987 filename* takes precedence over filename and is sanitized against traversal
  const utf8Res = await client.fetchToFile('/utf8-name', { name: 'saved-utf8.pdf' }, { tabId });
  assert.equal(utf8Res.saved, true);
  assert.equal(utf8Res.contentDispositionFilename, '月度报表.pdf');
  assert.equal(utf8Res.sha256, createHash('sha256').update(pdfBytes).digest('hex'));

  // 4. Fallback RFC 6266 filename is also sanitized against Windows path separators & reserved chars
  const asciiRes = await client.fetchToFile('/ascii-name', { name: 'saved-ascii.pdf' }, { tabId });
  assert.equal(asciiRes.saved, true);
  assert.equal(asciiRes.contentDispositionFilename, 'Q4_report.pdf');

  // 5. CLI fetch --reject-content-types forwards normalized patterns to browser_fetch
  const cliRes = await runCliSubcommand(
    [
      'fetch',
      '/inline-html',
      '--tab-id',
      tabId,
      '--reject-content-types',
      'text/*,application/json',
      '--json',
    ],
    { path: server.path, token, leaseId: 'cli' },
  );
  assert.equal(cliRes.exitCode, 1);
  assert.equal((cliRes.data as { failedPhase?: string })?.failedPhase, 'content_type');
  assert.deepEqual(seenRejectArgs.at(-1), ['text/*', 'application/json']);

  // 6. Invalid MIME pattern (or parameter suffix) is rejected eagerly
  await assert.rejects(
    () =>
      client.fetchToFile(
        '/utf8-name',
        { name: 'bad.pdf' },
        { tabId, rejectContentTypes: ['not-a-mime'] },
      ),
    ToolCallError,
  );
  await assert.rejects(
    () =>
      client.fetchToFile(
        '/utf8-name',
        { name: 'bad.pdf' },
        { tabId, rejectContentTypes: ['text/html; charset=utf-8'] },
      ),
    ToolCallError,
  );
});

test('DaemonClient multi-agent onlyCurrentConnection/onlyOwned filtering, live concurrency slots, and typed ClientSnapshotOptions', async (t) => {
  // Pre-existing external tab (owned: false, creatorConnectionId: undefined)
  const chrome = await ScriptedChrome.start({
    pages: [{ url: 'https://external.test/', title: 'External Page' }],
  });
  t.after(() => chrome.close());
  const sessionFrameIds = new Map<string, string>();
  chrome.handle('Page.navigate', (params, cmd) => {
    const res = chrome.commitNavigation(
      cmd.sessionId!,
      String((params as { url?: string }).url ?? ''),
    );
    sessionFrameIds.set(cmd.sessionId!, res.frameId);
    return res;
  });
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObject', () => undefined);
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        name: { type: 'computedString', value: 'Multi' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        ignored: false,
        backendDOMNodeId: 10,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Bio' },
        value: { type: 'string', value: '0123456789abcdef' },
        childIds: [],
      },
    ],
  }));
  chrome.handle('Page.getLayoutMetrics', () => ({
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
    visualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 720,
      scale: 1,
      zoom: 1,
    },
    contentSize: { x: 0, y: 0, width: 1280, height: 720 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
    cssVisualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 720,
      scale: 1,
      zoom: 1,
    },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 720 },
  }));
  chrome.handle('DOMSnapshot.captureSnapshot', (_params, cmd) => ({
    documents: [
      {
        documentURL: 0,
        title: 1,
        baseURL: 0,
        contentLanguage: 2,
        encodingName: 3,
        publicId: 2,
        systemId: 2,
        frameId: 4,
        nodes: {
          parentIndex: [-1],
          nodeType: [1],
          nodeName: [5],
          nodeValue: [2],
          backendNodeId: [10],
          attributes: [[6, 7]],
          inputValue: { index: [0], value: [8] },
        },
        layout: {
          nodeIndex: [0],
          styles: [],
          bounds: [[10, 10, 100, 30]],
          text: [2],
          stackingContexts: { index: [] },
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        contentWidth: 1280,
        contentHeight: 720,
      },
    ],
    strings: [
      'https://multi.test/b1',
      'Multi',
      '',
      'UTF-8',
      cmd.sessionId ? (sessionFrameIds.get(cmd.sessionId) ?? '') : '',
      'INPUT',
      'type',
      'text',
      '0123456789abcdef',
    ],
  }));
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [10, 10, 110, 10, 110, 40, 10, 40],
      padding: [10, 10, 110, 10, 110, 40, 10, 40],
      border: [10, 10, 110, 10, 110, 40, 10, 40],
      margin: [10, 10, 110, 10, 110, 40, 10, 40],
      width: 100,
      height: 30,
    },
  }));
  chrome.handle('Runtime.evaluate', (params) => {
    const expr = String((params as { expression?: string }).expression ?? '');
    if (expr.includes('innerWidth')) {
      return { result: { type: 'object', value: { width: 1280, height: 720 } } };
    }
    return { result: { type: 'string', value: 'ok' } };
  });

  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  let fetchCount = 0;
  chrome.handle('Runtime.callFunctionOn', async (params) => {
    const p = params as { functionDeclaration?: string; arguments?: Array<{ value?: unknown }> };
    if ((p.functionDeclaration ?? '').includes('responseType')) {
      const url = String((p.arguments?.[0]?.value as { url?: string } | undefined)?.url ?? '');
      const key = `f-${++fetchCount}-${url}`;
      const gate = deferred<void>();
      gates.set(key, gate);
      await gate.promise;
      return {
        result: {
          type: 'object',
          value: {
            url: `https://multi.test${url}`,
            status: 200,
            statusText: 'OK',
            ok: true,
            redirected: false,
            type: 'basic',
            headers: { 'content-type': 'application/json' },
            body: { ok: true },
          },
        },
      };
    }
    return { result: { type: 'object', value: { ok: true } } };
  });

  const stateDir = await mkdtemp(join(tmpdir(), 'stealthcdp-multi-status-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const statePath = join(stateDir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = statePath;
  t.after(async () => {
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(stateDir);
  });

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: {
      connect: { endpoint: chrome.endpoint, attach: 'all' },
      extensions: ['fetch'],
      maxConcurrentTabs: 2,
      queueLimit: 16,
    },
  });
  t.after(() => server.close());

  await writeFile(
    statePath,
    JSON.stringify({ pid: process.pid, path: server.path, token, startedAt: Date.now() }),
    'utf8',
  );

  // Two persistent connections on the SAME lease 'cli'
  const clientA = await connectDaemon({ socketPath: server.path, token, leaseId: 'cli' });
  const clientB = await connectDaemon({ socketPath: server.path, token, leaseId: 'cli' });
  t.after(async () => {
    await clientA.close().catch(() => {});
    await clientB.close().catch(() => {});
  });

  // Cold start concurrency stats (browser not yet launched -> activeBrowsers: 0, capacitySlots: 0)
  const coldStatus = await clientA.status();
  assert.equal(coldStatus.concurrency?.maxConcurrentTabs, 2);
  assert.equal(coldStatus.concurrency?.activeBrowsers, 0);
  assert.equal(coldStatus.concurrency?.capacitySlots, 0);
  assert.equal(
    coldStatus.concurrency?.maxCapacitySlots,
    2 * (coldStatus.concurrency?.maxBrowsers ?? 0),
  );
  assert.equal(coldStatus.concurrency?.activeSlots, 0);
  assert.equal(coldStatus.concurrency?.availableSlots, 0);
  assert.equal(coldStatus.concurrency?.waitingOperations, 0);

  // Open persistent & ephemeral tabs on A and persistent tab on B
  const tabAPersist = await clientA.open('https://multi.test/a1', { tag: 'agent-a:main' });
  const tabAEphemeral = await clientA.open('https://multi.test/a2', {
    tag: 'agent-a:temp',
    ephemeral: 'connection',
  });
  const tabBPersist = await clientB.open('https://multi.test/b1', { tag: 'agent-b:main' });

  // Mutating tab meta via client.tabMeta must preserve creatorConnectionId!
  await clientA.tabMeta(tabAPersist.tabId, { tag: 'agent-a:renamed', protected: true });

  // All tabs includes external + A's 2 tabs + B's 1 tab
  const allTabs = (await clientA.tabs()) as {
    tabs: Array<{ tabId: string; owned: boolean; tag?: string }>;
    activeTabId: string | null;
  };
  assert.equal(allTabs.tabs.length, 4);

  // onlyOwned excludes the pre-existing external tab
  const ownedTabs = (await clientA.tabs({ onlyOwned: true })) as {
    tabs: Array<{ tabId: string; owned: boolean }>;
    totalTabs: number;
  };
  assert.equal(ownedTabs.totalTabs, 4);
  assert.equal(ownedTabs.tabs.length, 3);
  assert.ok(ownedTabs.tabs.every((tab) => tab.owned === true));

  // onlyCurrentConnection on A returns only A's 2 tabs (including renamed tabAPersist);
  // activeTabId is tabBPersist (last opened), which is filtered out -> activeTabId must be null!
  const aMine = (await clientA.tabs({ onlyCurrentConnection: true })) as {
    tabs: Array<{ tabId: string; tag?: string }>;
    activeTabId: string | null;
    totalTabs: number;
  };
  assert.equal(aMine.totalTabs, 4);
  assert.deepEqual(
    aMine.tabs.map((tab) => tab.tabId).sort(),
    [tabAPersist.tabId, tabAEphemeral.tabId].sort(),
  );
  assert.equal(aMine.activeTabId, null, 'activeTabId outside filtered list must become null');

  // onlyCurrentConnection on B returns only B's tab, and activeTabId stays tabBPersist
  const bMine = (await clientB.tabs({ onlyCurrentConnection: true })) as {
    tabs: Array<{ tabId: string }>;
    activeTabId: string | null;
  };
  assert.deepEqual(
    bMine.tabs.map((tab) => tab.tabId),
    [tabBPersist.tabId],
  );
  assert.equal(bMine.activeTabId, tabBPersist.tabId);

  // Disconnecting clientA reaps ONLY tabAEphemeral; tabAPersist survives and does NOT become clientB's
  await clientA.close();
  await poll(
    async () => {
      const cur = (await clientB.tabs()) as { tabs: Array<{ tabId: string }> };
      return cur.tabs.some((tab) => tab.tabId === tabAEphemeral.tabId) ? undefined : true;
    },
    { timeout: 3000 },
  );
  const afterCloseAll = (await clientB.tabs()) as { tabs: Array<{ tabId: string }> };
  assert.ok(
    afterCloseAll.tabs.some((tab) => tab.tabId === tabAPersist.tabId),
    'persistent tab must survive creator disconnect',
  );
  const bMineAfter = (await clientB.tabs({ onlyCurrentConnection: true })) as {
    tabs: Array<{ tabId: string }>;
  };
  assert.deepEqual(
    bMineAfter.tabs.map((tab) => tab.tabId),
    [tabBPersist.tabId],
  );

  // Live concurrency slot observation under contention: maxConcurrentTabs=2 with 3 concurrent fetches
  const f1 = clientB.fetch('/1', { tabId: tabBPersist.tabId });
  const f2 = clientB.fetch('/2', { tabId: tabBPersist.tabId });
  const f3 = clientB.fetch('/3', { tabId: tabBPersist.tabId });
  await poll(
    async () => {
      const st = await clientB.status();
      return st.concurrency?.activeSlots === 2 && st.concurrency?.waitingOperations === 1
        ? st
        : undefined;
    },
    { timeout: 3000 },
  );
  const busyStatus = await clientB.status();
  assert.equal(busyStatus.concurrency?.activeBrowsers, 1);
  assert.equal(busyStatus.concurrency?.capacitySlots, 2);
  assert.equal(busyStatus.concurrency?.activeSlots, 2);
  assert.equal(busyStatus.concurrency?.availableSlots, 0);
  assert.equal(busyStatus.concurrency?.waitingOperations, 1);
  assert.equal(busyStatus.concurrency?.queueLimit, 16);

  const liveDaemon = await daemonStatus();
  assert.equal(liveDaemon.running, true);
  assert.equal(liveDaemon.concurrency?.activeSlots, 2);
  assert.equal(liveDaemon.concurrency?.availableSlots, 0);
  assert.equal(liveDaemon.concurrency?.waitingOperations, 1);

  // Release all fetches (wait for 3rd gate once one of the first two finishes)
  for (const g of gates.values()) g.resolve();
  await poll(
    async () => {
      for (const g of gates.values()) g.resolve();
      return gates.size >= 3 ? true : undefined;
    },
    { timeout: 3000 },
  );
  for (const g of gates.values()) g.resolve();
  await Promise.all([f1, f2, f3]);

  const idleStatus = await clientB.status();
  assert.equal(idleStatus.concurrency?.activeSlots, 0);
  assert.equal(idleStatus.concurrency?.availableSlots, 2);
  assert.equal(idleStatus.concurrency?.waitingOperations, 0);

  // Typed ClientSnapshotOptions works end-to-end
  const snapOpts: ClientSnapshotOptions = {
    mode: 'interactive',
    excludeOffscreen: true,
    includeFrameList: false,
    maxValueLength: 5,
  };
  const snap = (await clientB.snapshot(tabBPersist.tabId, snapOpts)) as {
    frames?: unknown;
    nodes?: Array<{ value?: string; valueTruncated?: boolean; valueLength?: number }>;
  };
  assert.equal(snap.frames, undefined);
  assert.equal(snap.nodes?.[0]?.value, '01234');
  assert.equal(snap.nodes?.[0]?.valueTruncated, true);
  assert.equal(snap.nodes?.[0]?.valueLength, 16);

  // Stateless HTTP rejects browser_tabs({ onlyCurrentConnection: true })
  const httpToken = randomBytes(24).toString('hex');
  const httpSvc = createBrowserMcpHttpService({
    tokens: { [httpToken]: 'http-user' },
    browser: { connect: { endpoint: chrome.endpoint, attach: 'all' } },
  });
  t.after(() => httpSvc.close());
  const initRes = await httpSvc.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3100',
        authorization: `Bearer ${httpToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        },
      }),
    }),
  );
  assert.equal(initRes.status, 200);
  const sid = initRes.headers.get('mcp-session-id')!;
  await initRes.text();
  const notifRes = await httpSvc.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3100',
        authorization: `Bearer ${httpToken}`,
        'mcp-session-id': sid,
        'mcp-protocol-version': '2025-11-25',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
  );
  assert.equal(notifRes.status, 202);
  const callRes = await httpSvc.fetch(
    new Request('http://127.0.0.1:3100/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3100',
        authorization: `Bearer ${httpToken}`,
        'mcp-session-id': sid,
        'mcp-protocol-version': '2025-11-25',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'browser_tabs', arguments: { onlyCurrentConnection: true } },
      }),
    }),
  );
  assert.equal(callRes.status, 200);
  const callText = await callRes.text();
  assert.match(callText, /onlyCurrentConnection requires a persistent socket or stdio connection/i);
});

test('DaemonClient typed convenience methods (back, forward, reload, find, read, wait, screenshot, dialog, downloads, role-root snapshot) route canonically', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-client-parity-'));
  t.after(() => removeTree(dir));

  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  const sessionFrames = new Map<string, string>();
  let historyIndex = 1;
  const historyUrls = ['https://parity.test/p1', 'https://parity.test/p2'];
  chrome.handle('Page.navigate', (params, cmd) => {
    const res = chrome.commitNavigation(
      cmd.sessionId!,
      String((params as { url?: string }).url ?? ''),
    );
    sessionFrames.set(cmd.sessionId!, res.frameId);
    return res;
  });
  chrome.handle('Page.getNavigationHistory', () => ({
    currentIndex: historyIndex,
    entries: historyUrls.map((url, idx) => ({
      id: idx + 1,
      url,
      userTypedURL: url,
      title: `P${idx + 1}`,
      transitionType: 'typed' as const,
    })),
  }));
  chrome.handle('Page.navigateToHistoryEntry', (params, cmd) => {
    const entryId = Number((params as { entryId?: number }).entryId ?? 1);
    historyIndex = entryId - 1;
    chrome.commitNavigation(cmd.sessionId!, historyUrls[historyIndex]!);
    return undefined;
  });
  chrome.handle('Page.reload', (_params, cmd) => {
    chrome.commitNavigation(cmd.sessionId!, historyUrls[historyIndex]!);
    return undefined;
  });
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObject', () => undefined);
  chrome.handle('Runtime.releaseObjectGroup', () => undefined);
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.handleJavaScriptDialog', () => undefined);
  chrome.handle('Page.captureScreenshot', () => ({
    data: Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]).toString('base64'),
  }));
  chrome.handle('Page.getLayoutMetrics', () => ({
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
    visualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 720,
      scale: 1,
      zoom: 1,
    },
    contentSize: { x: 0, y: 0, width: 1280, height: 720 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
    cssVisualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 720,
      scale: 1,
      zoom: 1,
    },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 720 },
  }));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['form1', 'otherBtn'],
      },
      {
        nodeId: 'form1',
        ignored: false,
        parentId: 'root',
        backendDOMNodeId: 50,
        role: { type: 'role', value: 'form' },
        name: { type: 'computedString', value: 'Checkout' },
        childIds: ['payBtn'],
      },
      {
        nodeId: 'payBtn',
        ignored: false,
        parentId: 'form1',
        backendDOMNodeId: 51,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Pay Now' },
      },
      {
        nodeId: 'otherBtn',
        ignored: false,
        parentId: 'root',
        backendDOMNodeId: 52,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Help' },
      },
    ],
  }));
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    (_params, cmd) =>
      ({
        documents: [
          {
            frameId: 0,
            nodes: { backendNodeId: [51, 52] },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [10, 10, 120, 32],
                [10, 60, 120, 32],
              ],
            },
          },
        ],
        strings: [cmd.sessionId ? (sessionFrames.get(cmd.sessionId) ?? '') : ''],
      }) as never,
  );
  chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `obj-${(params as { backendNodeId?: number }).backendNodeId ?? 0}`,
    },
  }));
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}') {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('readControlValue') || fn.includes('valueTruncated')) {
      return {
        result: {
          type: 'object',
          value: { tag: 'button', visible: true, enabled: true, text: 'Pay Now' },
        },
      };
    }
    return {
      result: {
        type: 'object',
        value: [
          {
            ok: true,
            value: {
              tag: 'button',
              text: 'Pay Now',
              visible: true,
              enabled: true,
              box: { x: 10, y: 10, width: 120, height: 32 },
            },
          },
        ],
      },
    };
  });

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'parity-user' },
    browser: {
      connect: { endpoint: chrome.endpoint },
      downloadDir: dir,
      extensions: ['downloads'],
    },
  });
  t.after(() => server.close());

  const client = await connectDaemon({ socketPath: server.path, token, leaseId: 'parity' });
  t.after(() => client.close().catch(() => {}));

  const { tabId } = await client.open('https://parity.test/p2');

  // back / forward / reload (both omitted tabId and explicit tabId)
  const backRes = (await client.back(tabId)) as { url: string };
  assert.equal(backRes.url, 'https://parity.test/p1');
  const fwdRes = (await client.forward()) as { url: string };
  assert.equal(fwdRes.url, 'https://parity.test/p2');
  const reloadActive = (await client.reload()) as { url: string };
  assert.equal(reloadActive.url, 'https://parity.test/p2');
  const reloadExplicit = (await client.reload(tabId, { waitUntil: 'load' })) as { url: string };
  assert.equal(reloadExplicit.url, 'https://parity.test/p2');

  // snapshot with root: { role, name, exact }
  const roleSnap = (await client.snapshot(tabId, {
    root: { role: 'form', name: 'Checkout', exact: true },
    includeFrameList: false,
  })) as { nodes: Array<{ ref: string; name: string }> };
  assert.deepEqual(
    roleSnap.nodes.map((n) => n.name),
    ['Pay Now'],
  );
  const payRef = roleSnap.nodes[0]!.ref;

  // find
  const found = (await client.find({ role: 'button', name: 'Pay Now' }, { tabId, limit: 5 })) as {
    elements: Array<{ ref: string }>;
  };
  assert.equal(found.elements.length, 1);

  // read
  const readRes = (await client.read([payRef], { tabId })) as {
    items: Array<{ ref: string; found: boolean }>;
  };
  assert.equal(readRes.items[0]?.found, true);

  // wait
  const waitRes = (await client.wait({ tabId, ms: 5 })) as { matched: boolean };
  assert.equal(waitRes.matched, true);

  // screenshot (default preview returns jpeg mimeType; preset original returns png)
  const previewShot = await client.screenshot({ tabId });
  assert.equal(previewShot.image?.mimeType, 'image/jpeg');
  const origShot = await client.screenshot({ tabId, preset: 'original' });
  assert.equal(origShot.image?.mimeType, 'image/png');

  // downloads
  const dlList = (await client.downloads({ action: 'list', tabId })) as { downloads: unknown[] };
  assert.deepEqual(dlList.downloads, []);

  // dialog
  const lease = server.manager.resolve('parity-user', 'parity', false);
  const tab = server.manager.session('parity-user', lease.id).tab(tabId);
  chrome.emit(
    'Page.javascriptDialogOpening',
    {
      url: 'https://parity.test/p2',
      frameId: tab.mainFrame.id,
      message: 'Proceed?',
      type: 'confirm',
      hasBrowserHandler: true,
    },
    tab.session.id,
  );
  await client.wait({ tabId, ms: 5 });
  const dlgRes = (await client.dialog(true, { tabId })) as { handled?: boolean };
  assert.equal(dlgRes.handled, true);
});

test('connectDaemon validates token/socketPath combinations and DaemonClient tolerates malformed JSON frames', async (t) => {
  const { createServer } = await import('node:net');

  // 1. Providing token without socketPath or combining token + tokenEnv rejects with TypeError.
  await assert.rejects(
    () => connectDaemon({ token: randomBytes(24).toString('hex') }),
    (err: unknown) => err instanceof TypeError && /socketPath/i.test(err.message),
  );
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-client-frames-'));
  t.after(() => removeTree(dir));
  const sockPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-frame-guard-${randomBytes(6).toString('hex')}`
      : join(dir, 'frame-guard.sock');
  await assert.rejects(
    () =>
      connectDaemon({
        socketPath: sockPath,
        token: randomBytes(24).toString('hex'),
        tokenEnv: 'STEALTHCDP_UNUSED_TOKEN',
      }),
    (err: unknown) => err instanceof TypeError && /token.*tokenEnv/i.test(err.message),
  );

  // 2. Malformed NDJSON response shapes (`null`, `[]`, non-numeric `id`) reject pending requests
  //    with a clean protocol error rather than throwing raw TypeError or hanging.
  const token = randomBytes(24).toString('hex');
  const server = createServer((sock) => {
    sock.on('error', () => {});
    let authed = false;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        JSON.parse(line);
        if (!authed) {
          authed = true;
          sock.write(
            `${JSON.stringify({
              type: 'stealthcdp-auth',
              ok: true,
              mode: 'rpc',
              pid: process.pid,
              leaseId: 'frame-test',
            })}\n`,
          );
          continue;
        }
        sock.write('null\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  await using client = await connectDaemon({ socketPath: sockPath, token });
  await assert.rejects(() => client.status(), /Invalid RPC frame shape/);
  assert.equal(client.isClosed, true);
});
