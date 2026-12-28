import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { runCliSubcommand } from '../../src/cli/index.ts';
import { DisconnectedError } from '../../src/errors.ts';
import { OperationQueue } from '../../src/runtime/queue.ts';
import { BrowserScheduler } from '../../src/runtime/scheduler.ts';
import {
  BrowserMcpSocketClientTransport,
  startBrowserMcpSocketServer,
} from '../../src/mcp/socket.ts';
import { createBrowserMcpHttpService } from '../../src/mcp/http.ts';
import { diffEffectiveConfigs, summarizeEffectiveConfig } from '../../src/runtime/config.ts';
import { ClientScopeTracker } from '../../src/runtime/scope.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { poll, removeTree } from '../../src/utils.ts';
import { createAgentFixture, reported } from '../fixtures/mcp-scripted.ts';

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

test('RuntimeConfig summarizes, redacts secrets, normalizes extensions/paths, and computes precise diffs', () => {
  const a = summarizeEffectiveConfig({
    maxConcurrentTabs: 8,
    queueLimit: 64,
    extensions: ['run_script', 'downloads', 'run_script'],
    scriptDir: './scripts',
    downloadDir: './downloads',
    stateDir: './state',
    stateKey: 'super-secret-passphrase-1234',
    proxy: 'http://alice:hunter2@proxy.local:8080',
    inputPolicy: { mode: 'human', activateTab: 'never' },
  });

  // Never leaks raw secrets into serialized config summary.
  const serialized = JSON.stringify(a);
  assert.ok(!serialized.includes('super-secret-passphrase-1234'));
  assert.ok(!serialized.includes('hunter2'));
  assert.ok(!serialized.includes('alice'));
  assert.equal(a.proxy?.origin, 'http://proxy.local:8080');
  assert.equal(typeof a.proxy?.authFingerprint, 'string');
  assert.equal(typeof a.stateKeyFingerprint, 'string');
  assert.deepEqual(a.extensions, ['downloads', 'run_script']);
  assert.equal(a.inputPolicy.mode, 'human');
  assert.equal(a.inputPolicy.activateTab, 'never');

  // Reordered extensions / equivalent config produces empty diff.
  const b = summarizeEffectiveConfig({
    maxConcurrentTabs: 8,
    queueLimit: 64,
    extensions: ['downloads', 'run_script'],
    scriptDir: './scripts',
    downloadDir: './downloads',
    stateDir: './state',
    stateKey: 'super-secret-passphrase-1234',
    proxy: 'http://alice:hunter2@proxy.local:8080',
    inputPolicy: { mode: 'human', activateTab: 'never' },
  });
  assert.deepEqual(diffEffectiveConfigs(a, b), {});

  // Changing concurrency or secret yields exact diff without leaking raw secret.
  const c = summarizeEffectiveConfig({
    maxConcurrentTabs: 6,
    queueLimit: 64,
    extensions: ['downloads', 'run_script'],
    scriptDir: './scripts',
    downloadDir: './downloads',
    stateDir: './state',
    stateKey: 'different-passphrase-9999',
    proxy: 'http://alice:hunter2@proxy.local:8080',
    inputPolicy: { mode: 'human', activateTab: 'never' },
  });
  const diff = diffEffectiveConfigs(a, c);
  assert.deepEqual(Object.keys(diff).sort(), ['maxConcurrentTabs', 'stateKeyFingerprint']);
  assert.deepEqual(diff.maxConcurrentTabs, { current: 8, desired: 6 });
  assert.ok(!JSON.stringify(diff).includes('different-passphrase-9999'));
});

test('OperationQueue and BrowserScheduler shared lane run same-tab shared tasks concurrently without starving exclusive writers', async () => {
  const queue = new OperationQueue(16);
  const events: string[] = [];
  const g1 = deferred<void>();
  const g2 = deferred<void>();
  const gWrite = deferred<void>();

  // 1. Two shared ops enter concurrently.
  const s1 = queue.runShared(free, async () => {
    events.push('s1-start');
    await g1.promise;
    events.push('s1-end');
    return 1;
  });
  const s2 = queue.runShared(free, async () => {
    events.push('s2-start');
    await g2.promise;
    events.push('s2-end');
    return 2;
  });
  await tick();
  assert.deepEqual(events, ['s1-start', 's2-start']);

  // 2. Exclusive writer waits for s1+s2, and blocks s3 behind it (writer-preferring).
  const w1 = queue.run(free, async () => {
    events.push('w1-start');
    await gWrite.promise;
    events.push('w1-end');
    return 'W';
  });
  const s3 = queue.runShared(free, async () => {
    events.push('s3-start');
    return 3;
  });
  const s4 = queue.runShared(free, async () => {
    events.push('s4-start');
    return 4;
  });
  await tick();
  assert.deepEqual(events, ['s1-start', 's2-start']);

  // 3. Releasing both shared ops wakes w1 BEFORE s3/s4.
  g1.resolve();
  g2.resolve();
  await tick();
  await tick();
  assert.equal(events.includes('w1-start'), true);
  assert.equal(events.includes('s3-start'), false);

  // 4. Releasing w1 wakes BOTH s3 and s4 concurrently.
  gWrite.resolve();
  assert.deepEqual(await Promise.all([s1, s2, w1, s3, s4]), [1, 2, 'W', 3, 4]);
  assert.ok(events.indexOf('w1-end') < events.indexOf('s3-start'));
  assert.ok(events.indexOf('w1-end') < events.indexOf('s4-start'));
  assert.equal(queue.size, 0);

  // 5. Aborting a queued exclusive writer immediately unblocks shared waiters behind it.
  const holdS = deferred<void>();
  const activeS = queue.runShared(free, () => holdS.promise);
  const cancelW = new AbortController();
  const blockedW = queue.run(cancelW.signal, async () => 'never');
  let wokeS = false;
  const waitingS = queue.runShared(free, async () => {
    wokeS = true;
    return 'woke';
  });
  await tick();
  assert.equal(wokeS, false);
  cancelW.abort(new Error('writer-cancelled'));
  await assert.rejects(() => blockedW, /writer-cancelled/);
  assert.equal(await waitingS, 'woke');
  holdS.resolve();
  await activeS;

  // 6. BrowserScheduler.runOnTabShared enforces maxConcurrentTabs permit cap & retireTab.
  const scheduler = new BrowserScheduler({ maxConcurrentTabs: 2, queueLimit: 8 });
  let inFlight = 0;
  let peak = 0;
  const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
  const tasks = gates.map((g, i) =>
    scheduler.runOnTabShared('tab1', free, async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await g.promise;
      inFlight--;
      return i;
    }),
  );
  await tick();
  assert.equal(peak, 2, 'shared ops must still respect maxConcurrentTabs');
  scheduler.retireTab('tab1', new DisconnectedError('closed'));
  await assert.rejects(() => tasks[2]!, /closed/);
  gates[0]!.resolve();
  gates[1]!.resolve();
  assert.deepEqual(await Promise.all([tasks[0], tasks[1]]), [0, 1]);
  assert.equal(scheduler.trackedTabQueues, 0);
});

test('browser_run_script concurrency="parallel" executes concurrently on same tab and validates ref/snapshot guards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-parallel-script-'));
  t.after(() => removeTree(dir));
  await writeFile(join(dir, 'fetch.js'), 'return { ok: true, id: arg.id };\n', 'utf8');

  const f = await createAgentFixture(t, {
    scriptDir: dir,
    extensions: ['run_script'],
    maxConcurrentTabs: 4,
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // Preflight validation rejects ref or snapshot with concurrency="parallel".
  const badSnap = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'fetch.js',
    concurrency: 'parallel',
    snapshot: true,
  });
  assert.equal(badSnap.isError, true);
  assert.match(JSON.stringify(badSnap.structuredContent), /cannot be combined with snapshot/);

  const badRef = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'fetch.js',
    concurrency: 'parallel',
    ref: 'e1',
  });
  assert.equal(badRef.isError, true);
  assert.match(JSON.stringify(badRef.structuredContent), /cannot be combined with ref/);

  // Intercept Runtime.evaluate to prove two parallel run_script calls overlap on the same tab.
  const evalGates: Array<ReturnType<typeof deferred<void>>> = [];
  let activeEvals = 0;
  let peakEvals = 0;
  f.chrome.handle('Runtime.evaluate', async (params) => {
    const expr = String((params as { expression?: string } | undefined)?.expression ?? '');
    if (expr.includes('arg.id')) {
      activeEvals++;
      peakEvals = Math.max(peakEvals, activeEvals);
      const gate = deferred<void>();
      evalGates.push(gate);
      try {
        await gate.promise;
      } finally {
        activeEvals--;
      }
      const match = expr.match(/"id\\":\\"([^\\"]+)\\"/);
      return {
        result: {
          type: 'object',
          value: { type: 'json', json: JSON.stringify({ ok: true, id: match?.[1] ?? 'x' }) },
        },
      };
    }
    return { result: { type: 'undefined' } };
  });

  const p1 = f.tool('browser_run_script', {
    tabId,
    scriptFile: 'fetch.js',
    arg: { id: 'a' },
    concurrency: 'parallel',
  });
  const p2 = f.tool('browser_run_script', {
    tabId,
    scriptFile: 'fetch.js',
    arg: { id: 'b' },
    concurrency: 'parallel',
  });

  for (let i = 0; i < 60 && evalGates.length < 2; i++) await sleep(5);
  assert.equal(peakEvals, 2, 'two parallel browser_run_script calls must overlap on the same tab');
  for (const g of evalGates) g.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.isError, undefined, JSON.stringify(r1.content));
  assert.equal(r2.isError, undefined, JSON.stringify(r2.content));
});

test('ClientScope ephemeral="connection" auto-reaps tabs on socket disconnect and rejects protected/stateless HTTP', async (t) => {
  // Unit check for tracker
  const tracker = new ClientScopeTracker();
  tracker.bind('c1', 'raw-1');
  tracker.bind('c1', 'raw-2');
  assert.equal(tracker.scopeOf('raw-1'), 'c1');
  assert.deepEqual(tracker.takeScopeTabs('c1').sort(), ['raw-1', 'raw-2']);
  assert.equal(tracker.size, 0);

  // Socket integration with ScriptedChrome
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: { connect: { endpoint: chrome.endpoint, attach: 'all' } },
  });
  t.after(() => server.close());

  const transport1 = new BrowserMcpSocketClientTransport({
    path: server.path,
    token,
    leaseId: 'shared-lease',
  });
  const client1 = new Client({ name: 'test-1', version: '1.0.0' });
  await client1.connect(transport1);

  // Persistent tab opened by client1
  const persistentRes = await client1.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open' },
  });
  const persistentTabId = (persistentRes.structuredContent as { tabId: string }).tabId;

  // Protected + ephemeral rejected statically
  const badProtected = await client1.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', protected: true, ephemeral: 'connection' },
  });
  assert.equal(badProtected.isError, true);
  assert.match(JSON.stringify(badProtected.structuredContent), /cannot be combined with protected/);

  // Ephemeral tab opened by client1
  const ephRes = await client1.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', ephemeral: 'connection' },
  });
  assert.equal(ephRes.isError, undefined, JSON.stringify(ephRes.content));
  const ephData = ephRes.structuredContent as { tabId: string; ephemeral?: string };
  assert.equal(ephData.ephemeral, 'connection');

  // Second connection on the SAME lease sees both tabs while client1 is alive
  const transport2 = new BrowserMcpSocketClientTransport({
    path: server.path,
    token,
    leaseId: 'shared-lease',
  });
  const client2 = new Client({ name: 'test-2', version: '1.0.0' });
  await client2.connect(transport2);
  t.after(() => client2.close().catch(() => {}));

  const tabsBefore = (
    (await client2.callTool({ name: 'browser_tabs', arguments: {} })).structuredContent as {
      tabs: Array<{ tabId: string; ephemeral?: string }>;
    }
  ).tabs;
  assert.ok(
    tabsBefore.some((tab) => tab.tabId === ephData.tabId && tab.ephemeral === 'connection'),
  );
  assert.ok(tabsBefore.some((tab) => tab.tabId === persistentTabId));

  // Disconnect client1 -> ephemeral tab is automatically reaped, persistent tab survives!
  await client1.close();
  await poll(
    async () => {
      const tabsNow = (
        (await client2.callTool({ name: 'browser_tabs', arguments: {} })).structuredContent as {
          tabs: Array<{ tabId: string }>;
        }
      ).tabs;
      return tabsNow.every((tab) => tab.tabId !== ephData.tabId) ? tabsNow : undefined;
    },
    { timeout: 3000 },
  );
  const tabsAfter = (
    (await client2.callTool({ name: 'browser_tabs', arguments: {} })).structuredContent as {
      tabs: Array<{ tabId: string }>;
    }
  ).tabs;
  assert.ok(tabsAfter.some((tab) => tab.tabId === persistentTabId));
  assert.ok(!tabsAfter.some((tab) => tab.tabId === ephData.tabId));

  // Stateless HTTP service rejects ephemeral="connection" cleanly
  const httpService = createBrowserMcpHttpService({
    tokens: { [token]: 'cli' },
    responseMode: 'json',
    browser: { connect: { endpoint: chrome.endpoint, attach: 'all' } },
  });
  t.after(() => httpService.close());
  const httpResp = await httpService.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'browser_navigate',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'browser_navigate',
          arguments: { action: 'open', ephemeral: 'connection' },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
  );
  const httpBody = await httpResp.text();
  assert.equal(httpResp.status, 200, httpBody);
  const httpJson = JSON.parse(httpBody) as {
    result?: { isError?: boolean; structuredContent?: { message?: string } };
  };
  assert.equal(httpJson.result?.isError, true);
  assert.match(
    httpJson.result?.structuredContent?.message ?? '',
    /requires a persistent socket or stdio connection/,
  );
});

test('daemon ensure starts, reuses idempotently, reports exact config diff on mismatch, and restarts cleanly with --restart-on-mismatch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-daemon-ensure-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const statePath = join(dir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = statePath;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(dir);
  });

  // 1. Cold ensure starts daemon
  const started = await runCliSubcommand([
    'daemon',
    'ensure',
    '--max-concurrent-tabs',
    '6',
    '--queue-limit',
    '48',
  ]);
  assert.equal(started.exitCode, 0, started.stderr);
  const startedData = JSON.parse(started.stdout) as {
    action: string;
    pid: number;
    config: { maxConcurrentTabs: number; queueLimit: number };
  };
  assert.equal(startedData.action, 'started');
  assert.equal(startedData.config.maxConcurrentTabs, 6);
  assert.equal(startedData.config.queueLimit, 48);

  // 2. Identical ensure reuses with zero interruption (same PID)
  const reused = await runCliSubcommand([
    'daemon',
    'ensure',
    '--queue-limit',
    '48',
    '--max-concurrent-tabs',
    '6',
    '--json',
  ]);
  assert.equal(reused.exitCode, 0, reused.stderr);
  const reusedData = JSON.parse(reused.stdout) as { action: string; pid: number };
  assert.equal(reusedData.action, 'reused');
  assert.equal(reusedData.pid, startedData.pid);

  // 3. Mismatched ensure without --restart-on-mismatch fails cleanly with exact diff & preserves PID
  const mismatch = await runCliSubcommand([
    'daemon',
    'ensure',
    '--max-concurrent-tabs',
    '8',
    '--queue-limit',
    '64',
  ]);
  assert.equal(mismatch.exitCode, 1);
  const mismatchData = JSON.parse(mismatch.stderr ?? '') as {
    action: string;
    pid: number;
    diff: Record<string, { current: unknown; desired: unknown }>;
  };
  assert.equal(mismatchData.action, 'mismatch');
  assert.equal(mismatchData.pid, startedData.pid);
  assert.deepEqual(mismatchData.diff.maxConcurrentTabs, { current: 6, desired: 8 });
  assert.deepEqual(mismatchData.diff.queueLimit, { current: 48, desired: 64 });

  // 4. Mismatched ensure with --restart-on-mismatch restarts cleanly to new PID & config
  const restarted = await runCliSubcommand([
    'daemon',
    'ensure',
    '--max-concurrent-tabs',
    '8',
    '--queue-limit',
    '64',
    '--restart-on-mismatch',
  ]);
  assert.equal(restarted.exitCode, 0, restarted.stderr);
  const restartedData = JSON.parse(restarted.stdout) as {
    action: string;
    previousPid: number;
    pid: number;
    config: { maxConcurrentTabs: number; queueLimit: number };
  };
  assert.equal(restartedData.action, 'restarted');
  assert.equal(restartedData.previousPid, startedData.pid);
  assert.notEqual(restartedData.pid, startedData.pid);
  assert.equal(restartedData.config.maxConcurrentTabs, 8);
  assert.equal(restartedData.config.queueLimit, 64);

  // 5. daemon status --json reflects updated effective config
  const status = await runCliSubcommand(['daemon', 'status', '--json']);
  assert.equal(status.exitCode, 0);
  const statusData = JSON.parse(status.stdout) as {
    running: boolean;
    pid: number;
    config: { maxConcurrentTabs: number; queueLimit: number };
  };
  assert.equal(statusData.running, true);
  assert.equal(statusData.pid, restartedData.pid);
  assert.equal(statusData.config.maxConcurrentTabs, 8);
  assert.equal(statusData.config.queueLimit, 64);
});

test('RuntimeConfig redacts connect.endpoint credentials/query/path, detects credential diffs, and hides invalid URLs', () => {
  const c1 = summarizeEffectiveConfig({
    connect: {
      endpoint: 'wss://alice:pass-1@remote.cdp.test:9222/devtools/browser/id1?token=secret-q#frag',
    },
  });
  const c2 = summarizeEffectiveConfig({
    connect: {
      endpoint: 'wss://alice:pass-2@remote.cdp.test:9222/devtools/browser/id1?token=secret-q#frag',
    },
  });
  assert.equal(c1.browser.mode, 'connect');
  assert.equal(c1.browser.endpoint, 'wss://remote.cdp.test:9222');
  const raw1 = JSON.stringify(c1);
  assert.ok(!raw1.includes('alice'));
  assert.ok(!raw1.includes('pass-1'));
  assert.ok(!raw1.includes('secret-q'));
  assert.ok(!raw1.includes('/devtools/browser/id1'));
  assert.ok(!raw1.includes('#frag'));
  assert.equal(typeof c1.browser.endpointFingerprint, 'string');

  const diff = diffEffectiveConfigs(c1, c2);
  assert.deepEqual(Object.keys(diff), ['browser']);
  assert.ok(!JSON.stringify(diff).includes('pass-1'));
  assert.ok(!JSON.stringify(diff).includes('pass-2'));

  // Invalid URLs never echo raw credentials/tokens.
  const bad = summarizeEffectiveConfig({
    connect: { endpoint: 'not a valid endpoint ?token=raw-secret-ep' },
    proxy: 'not a valid proxy ?pass=raw-secret-proxy',
  });
  assert.equal(bad.browser.mode, 'connect');
  assert.equal(bad.browser.endpoint, '<invalid>');
  assert.equal(bad.proxy?.origin, '<invalid>');
  assert.ok(!JSON.stringify(bad).includes('raw-secret-ep'));
  assert.ok(!JSON.stringify(bad).includes('raw-secret-proxy'));
});

test('ephemeral tabs reject protected:true in tab_meta and retain binding + diagnostic event when Target.closeTarget fails', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.bringToFront', () => undefined);

  const token = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: { connect: { endpoint: chrome.endpoint, attach: 'all' } },
  });
  t.after(() => server.close());

  const { connectDaemon } = await import('../../src/client/index.ts');

  const owner = await connectDaemon({ socketPath: server.path, token, leaseId: 'eph-meta-lease' });
  const peer = await connectDaemon({ socketPath: server.path, token, leaseId: 'eph-meta-lease' });
  t.after(async () => {
    await owner.close().catch(() => {});
    await peer.close().catch(() => {});
  });

  const opened = await owner.open(undefined, { ephemeral: 'connection', tag: 'worker' });
  const ephId = opened.tabId;

  // Reject protected: true on ephemeral tab from BOTH the owning client and a sibling client on the same lease.
  await assert.rejects(
    () => owner.call('browser_navigate', { action: 'tab_meta', tabId: ephId, protected: true }),
    /ephemeral.*protected/i,
  );
  await assert.rejects(
    () => peer.call('browser_navigate', { action: 'tab_meta', tabId: ephId, protected: true }),
    /ephemeral.*protected/i,
  );

  // Updating tag or protected: false remains allowed.
  const updated = await peer.call<{ tag?: string; ephemeral?: string }>('browser_navigate', {
    action: 'tab_meta',
    tabId: ephId,
    tag: 'worker-renamed',
    protected: false,
  });
  assert.equal(updated.tag, 'worker-renamed');
  assert.equal(updated.ephemeral, 'connection');

  // Force Target.closeTarget failure on disconnect and verify tab retains ephemeral binding + logs diagnostic.
  let closeAttempts = 0;
  chrome.handle('Target.closeTarget', () => {
    closeAttempts++;
    throw new Error('simulated closeTarget failure');
  });

  await owner.close();
  await poll(async () => (closeAttempts >= 1 ? true : undefined), { timeout: 3000 });
  await sleep(30);

  const tabsResult = (await peer.tabs()) as {
    tabs: Array<{ tabId: string; ephemeral?: string }>;
  };
  const surviving = tabsResult.tabs.find((tab) => tab.tabId === ephId);
  assert.ok(surviving, 'tab should still be visible when Target.closeTarget failed');
  assert.equal(
    surviving.ephemeral,
    'connection',
    'ephemeral binding must be retained when close fails',
  );

  const eventsRes = await peer.readResource('browser://events');
  const eventsPayload = JSON.parse(
    String((eventsRes.contents[0] as { text?: string }).text ?? '{}'),
  ) as {
    events?: Array<{ type: string; tabId?: string; error?: string }>;
  };
  assert.ok(
    eventsPayload.events?.some((ev) => ev.type === 'ephemeral-reap-failed' && ev.tabId === ephId),
    'expected ephemeral-reap-failed diagnostic event',
  );
});

test('socket auth handshake allows >4 KiB config replies while preserving 4 KiB inbound auth cap', async (t) => {
  const token = randomBytes(24).toString('hex');
  const longUa = 'StealthAgent/1.0 ' + 'x'.repeat(4200);
  const server = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli' },
    browser: { launch: { userAgent: longUa } },
  });
  t.after(() => server.close());

  const { socketAuthExchange } = await import('../../src/daemon/ipc.ts');
  const { connectDaemon } = await import('../../src/client/index.ts');

  // 1. Ping reply (>4 KiB) succeeds.
  const ping = await socketAuthExchange(
    server.path,
    { type: 'stealthcdp-auth', token, action: 'ping' },
    5000,
  );
  ping.socket.destroy();
  assert.equal(ping.reply?.ok, true);
  assert.equal(
    (
      (ping.reply?.config as { browser?: { userAgent?: string } } | undefined)?.browser
        ?.userAgent ?? ''
    ).length,
    longUa.length,
  );

  // 2. Direct RPC connect (>4 KiB auth reply) succeeds.
  await using client = await connectDaemon({ socketPath: server.path, token, leaseId: 'big-cfg' });
  assert.equal(client.config?.browser.mode, 'launch');
  if (client.config?.browser.mode === 'launch') {
    assert.equal(client.config.browser.userAgent, longUa);
  }

  // 3. Oversized inbound auth request (>4 KiB) is still rejected by the server.
  await assert.rejects(
    () =>
      socketAuthExchange(
        server.path,
        { type: 'stealthcdp-auth', token, action: 'rpc', leaseId: 'a'.repeat(5000) },
        2000,
      ),
    /Socket authentication failed/,
  );
});

test('readRuntimeResource rejects malformed percent-encoded tab URIs cleanly without leaking URIError', async (t) => {
  const { BrowserMcpSession } = await import('../../src/runtime/session.ts');
  const { readRuntimeResource } = await import('../../src/runtime/resources.ts');
  const session = new BrowserMcpSession();
  t.after(() => session.dispose());
  await assert.rejects(
    () =>
      readRuntimeResource(session, 'browser://tabs/%E0%A4%A/snapshot', {
        defaultToolTimeout: 1000,
        canCapture: false,
      }),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof URIError) &&
      /Invalid browser resource URI/.test(err.message),
  );
});
