import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser } from '../../src/index.ts';
import { BrowserSessionManager } from '../../src/mcp/manager.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { poll, removeTree } from '../../src/utils.ts';
import { serve } from '../fixtures/serve.ts';
import { fixtureServer } from '../fixtures/server.ts';
import { forbiddenAutomaticCommands } from '../fixtures/wire.ts';

const disallowed = [...forbiddenAutomaticCommands, 'DOM.getDocument'];

function okStructured(reply: CallToolResult): Record<string, any> {
  assert.notEqual(reply.isError, true, `MCP tool failed: ${JSON.stringify(reply.content)}`);
  return reply.structuredContent as Record<string, any>;
}

test('persistent profile preserves exit cleanliness, storage and Service Worker restart/update while maskHeadless avoids History pollution', async (t) => {
  let swVersion = 1;
  let servedV2 = false;
  const t0 = performance.now();
  const swRequests: Array<{ at: number; version: number; swHeader: string | null }> = [];
  const server = await serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      if (url.pathname === '/sw.js') {
        const version = swVersion;
        if (version === 2) servedV2 = true;
        swRequests.push({
          at: Math.round(performance.now() - t0),
          version,
          swHeader: request.headers.get('service-worker'),
        });
        return new Response(
          `const SW_VERSION = ${version};
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (port) {
    port.postMessage({ version: SW_VERSION, ua: navigator.userAgent });
    port.close();
  }
});`,
          {
            headers: {
              'content-type': 'application/javascript; charset=utf-8',
              'cache-control': 'no-store',
            },
          },
        );
      }
      return new Response('<!doctype html><meta charset="utf-8"><p>persistent-stealth</p>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${server.port}`;

  const profile = await mkdtemp(join(tmpdir(), 'stealthcdp-persist-stealth-'));
  t.after(() => removeTree(profile));

  const pingServiceWorker = (
    tab: Awaited<ReturnType<Browser['newTab']>>,
    options: { timeout?: number } = {},
  ) =>
    tab.evaluate<{ version: number; ua: string }>(
      `new Promise((resolve, reject) => {
        const ctrl = navigator.serviceWorker.controller;
        if (!ctrl) return reject(new Error('no active service worker controller'));
        const ch = new MessageChannel();
        const timer = setTimeout(() => {
          ch.port1.close();
          reject(new Error('service worker ping timed out'));
        }, 2000);
        ch.port1.onmessage = (e) => {
          clearTimeout(timer);
          ch.port1.close();
          resolve(e.data);
        };
        ctrl.postMessage('ping', [ch.port2]);
      })`,
      undefined,
      options,
    );

  // --- Launch 1: maskHeadless: true on persistent profile + write storage + register SW ---
  const launch1Methods: string[] = [];
  const browser1 = await Browser.launch({
    headless: true,
    maskHeadless: true,
    userDataDir: profile,
    observe: { onSend: (e) => launch1Methods.push(e.method) },
  });
  try {
    const tab = await browser1.newTab(`${base}/`);
    const env = await tab.inspectEnvironment();
    assert.equal(env.document.userAgent.includes('HeadlessChrome'), false);
    assert.ok(env.document.window && env.document.window.outerWidth > 0);
    assert.equal(typeof env.document.visibilityState, 'string');
    assert.equal(typeof env.document.hasFocus, 'boolean');

    await tab.evaluate(`(async () => {
      document.cookie = 'persist_ck=v1; path=/; max-age=3600';
      localStorage.setItem('persist_ls', 'v1');
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('stealth_persist_db', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('items', { keyPath: 'id' });
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('items', 'readwrite');
          tx.objectStore('items').put({ id: 'k1', value: 'v1' });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      });
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    })()`);
    await tab.reload();
    const sw1 = await pingServiceWorker(tab);
    assert.equal(sw1.version, 1);
  } finally {
    await browser1.close();
  }

  assert.deepEqual(
    launch1Methods.filter((m) => disallowed.includes(m)),
    [],
  );

  // Verify clean lock release, normal exit preferences, and zero chrome://version History leakage.
  await assert.rejects(access(join(profile, '.stealthcdp.lock')), { code: 'ENOENT' });
  const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8')) as {
    profile?: { exit_type?: string; exited_cleanly?: boolean };
  };
  assert.notEqual(prefs.profile?.exit_type, 'Crashed');
  assert.ok(
    prefs.profile?.exit_type === 'Normal' || prefs.profile?.exited_cleanly === true,
    `Unexpected profile exit state: ${JSON.stringify(prefs.profile)}`,
  );
  // Launch 1 visited a real HTTP page and closed cleanly, so Default/History must be readable.
  // Verify the ephemeral maskHeadless BrowserContext did not write the chrome://version URL string
  // into the persistent profile's History database file.
  const historyBytes = await readFile(join(profile, 'Default', 'History'));
  assert.equal(
    historyBytes.toString('latin1').includes('chrome://version'),
    false,
    'maskHeadless probe must run in an ephemeral BrowserContext without recording chrome://version in Default/History',
  );

  // --- Launch 2: verify persisted storage + Service Worker cold restart + live SW update ---
  const launch2Methods: string[] = [];
  const swEvents: Array<Record<string, unknown>> = [];
  const launch2Errors: string[] = [];
  const browser2 = await Browser.launch({
    headless: true,
    maskHeadless: false,
    userDataDir: profile,
    onError: (err) => launch2Errors.push(String(err)),
    observe: { onSend: (e) => launch2Methods.push(e.method) },
  });
  browser2.cdp.on('Target.attachedToTarget', (e) => {
    if (e.targetInfo.type === 'service_worker') {
      swEvents.push({
        event: 'attached',
        at: Math.round(performance.now() - t0),
        sessionId: e.sessionId,
        targetId: e.targetInfo.targetId,
        waitingForDebugger: e.waitingForDebugger,
        url: e.targetInfo.url,
      });
    }
  });
  browser2.cdp.on('Target.detachedFromTarget', (e) => {
    if (swEvents.some((ev) => ev.sessionId === e.sessionId)) {
      swEvents.push({
        event: 'detached',
        at: Math.round(performance.now() - t0),
        sessionId: e.sessionId,
      });
    }
  });
  try {
    const tab = await browser2.newTab();
    await tab.setEnvironment({ timezone: 'America/New_York' });
    await tab.goto(`${base}/`);

    const persisted = await tab.evaluate<{ cookie: string; ls: string | null; idb: string }>(
      `(async () => {
        const idb = await new Promise((resolve, reject) => {
          const req = indexedDB.open('stealth_persist_db', 1);
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('items', 'readonly');
            const get = tx.objectStore('items').get('k1');
            get.onsuccess = () => { db.close(); resolve(get.result?.value ?? ''); };
            get.onerror = () => reject(get.error);
          };
        });
        return { cookie: document.cookie, ls: localStorage.getItem('persist_ls'), idb };
      })()`,
    );
    assert.match(persisted.cookie, /persist_ck=v1/);
    assert.equal(persisted.ls, 'v1');
    assert.equal(persisted.idb, 'v1');

    const swRestarted = await pingServiceWorker(tab);
    assert.equal(swRestarted.version, 1);

    // Trigger Service Worker update to v2 and verify live activation under auto-attach.
    // Wait passively for controllerchange without pinging the outgoing v1 controller during the
    // transition: sending postMessage to a lame-duck v1 worker can restart it and keep its idle
    // timer alive, stalling v2 activation in the waiting ("installed") state.
    swVersion = 2;
    await tab.evaluate(`(() => {
      globalThis.__swUpdate = {
        oldController: navigator.serviceWorker.controller,
        controllerChanged: false,
      };
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => {
          globalThis.__swUpdate.controllerChanged = true;
        },
        { once: true },
      );
    })()`);
    let updateCalls = 0;
    let lastDiag: Record<string, unknown> = {};
    try {
      await poll(
        async (step) => {
          const evalOpts = { timeout: Math.min(3000, step.timeout ?? 3000) };
          if (!servedV2) {
            updateCalls++;
            await tab.evaluate(
              `(async () => {
                const reg = await navigator.serviceWorker.getRegistration('/');
                if (!reg) throw new Error('missing registration');
                await reg.update();
              })()`,
              undefined,
              evalOpts,
            );
          }
          const state = await tab.evaluate<{
            changed: boolean;
            installing: string | null;
            waiting: string | null;
            active: string | null;
          }>(
            `(async () => {
              const reg = await navigator.serviceWorker.getRegistration('/');
              const ctrl = navigator.serviceWorker.controller;
              const u = globalThis.__swUpdate;
              const changed = Boolean(u?.controllerChanged || (ctrl && ctrl !== u?.oldController));
              return {
                changed,
                installing: reg?.installing?.state ?? null,
                waiting: reg?.waiting?.state ?? null,
                active: reg?.active?.state ?? null,
              };
            })()`,
            undefined,
            evalOpts,
          );
          lastDiag = { servedV2, updateCalls, ...state };
          return state.changed ? true : undefined;
        },
        { timeout: 15_000 },
        'Service Worker update to v2',
        200,
      );
    } catch (error) {
      const regState = await tab
        .evaluate(
          `(async () => {
            const reg = await navigator.serviceWorker.getRegistration('/');
            return {
              hasReg: !!reg,
              installing: reg?.installing?.state ?? null,
              waiting: reg?.waiting?.state ?? null,
              active: reg?.active?.state ?? null,
              controller: navigator.serviceWorker.controller?.state ?? null,
            };
          })()`,
          undefined,
          { timeout: 3000 },
        )
        .catch((err: unknown) => ({ error: String(err) }));
      const targets = await browser2.cdp
        .sendWith('Target.getTargets', { timeout: 3000 })
        .then((r) => r.targetInfos.filter((t) => t.type === 'service_worker'))
        .catch(() => []);
      throw new Error(
        `${String(error)}\nSW diagnostics: ${JSON.stringify({ lastDiag, regState, swRequests, swEvents, targets, launch2Errors })}`,
        { cause: error },
      );
    }
    const swUpdated = await pingServiceWorker(tab);
    assert.equal(swUpdated.version, 2);
  } finally {
    await browser2.close();
  }

  assert.deepEqual(
    launch2Methods.filter((m) => disallowed.includes(m)),
    [],
  );
  await assert.rejects(access(join(profile, '.stealthcdp.lock')), { code: 'ENOENT' });
});

test('connecting with attach:"created" and MCP leaves existing external tabs and raw sessions completely untouched', async (t) => {
  const fixture = await fixtureServer();
  t.after(() => fixture.server.stop());

  const owner = await Browser.launch({
    headless: true,
    maskHeadless: false,
    detached: true,
    transport: 'websocket',
  });
  const profile = owner.process!.profile;
  let endpoint: string | undefined;
  let rawObserver: Browser | undefined;

  try {
    const userTabA = await owner.newTab(`${fixture.base}/empty?user=a`);
    const userTabB = await owner.newTab(`${fixture.base}/empty?user=b`);
    const userTabAId = userTabA.id;
    const userTabBId = userTabB.id;

    // Install page-side integrity observers on userTabA before releasing the browser.
    // Pre-declare __initialGlobals before snapshotting own property names so it is in the baseline.
    await userTabA.evaluate(`(() => {
      globalThis.__mutations = [];
      globalThis.__initialGlobals = [];
      globalThis.__initialGlobals = Object.getOwnPropertyNames(globalThis).sort();
      const obs = new MutationObserver((records) => {
        for (const r of records) globalThis.__mutations.push(r.type);
      });
      obs.observe(document.documentElement, { childList: true, attributes: true, subtree: true });
    })()`);

    endpoint = await owner.release();

    // Independent external raw CDP observer attached to userTabA must stay undisturbed.
    rawObserver = await Browser.connect({ endpoint, attach: 'none' });
    const rawSessionA = await rawObserver.attachSession(userTabAId);

    const sent: Array<{ method: string; sessionId?: string; params?: unknown }> = [];
    const manager = new BrowserSessionManager({
      toolset: 'classic',
      connect: {
        endpoint,
        attach: 'created',
        beforeSend: (method, params, sessionId) => {
          sent.push({ method, sessionId, params });
        },
      },
    });
    const { id } = manager.create('alice');
    const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
    const client = new Client(
      { name: 'external-attach-stealth', version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);

    try {
      const tool = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args }) as Promise<CallToolResult>;

      const opened = okStructured(
        await tool('browser_navigate', {
          action: 'open',
          url: `${fixture.base}/mcp`,
          snapshot: true,
        }),
      );
      const tabId = opened.tabId as string;

      // Connected MCP session must see only its created tab, never existing user tabs.
      const tabs = okStructured(await tool('browser_navigate', { action: 'tabs' }));
      assert.equal(tabs.tabs.length, 1);

      okStructured(await tool('browser_observe', { tabId, action: 'snapshot', mode: 'diff' }));
      okStructured(
        await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' }),
      );
      okStructured(await tool('browser_devtools', { tabId, action: 'network', subAction: 'stop' }));
      okStructured(
        await tool('browser_devtools', { tabId, action: 'console', subAction: 'start' }),
      );
      okStructured(await tool('browser_devtools', { tabId, action: 'console', subAction: 'stop' }));
      // Restart network capture to verify manager.close() also sends Network.disable on disconnect.
      okStructured(
        await tool('browser_devtools', { tabId, action: 'network', subAction: 'start' }),
      );
    } finally {
      await client.close();
      await manager.close();
    }

    const methods = sent.map((c) => c.method);
    assert.deepEqual(
      methods.filter((m) => disallowed.includes(m)),
      [],
    );
    assert.equal(
      methods.includes('Browser.close'),
      false,
      'disconnecting from an external browser must never send Browser.close',
    );
    assert.ok(methods.includes('Log.disable'), 'console stop must send Log.disable');
    assert.ok(
      methods.filter((m) => m === 'Network.disable').length >= 2,
      'both explicit stop and session teardown must send Network.disable',
    );

    // Existing user tabs must never have been attached by the attach:"created" client.
    const attachedTargets = sent
      .filter((c) => c.method === 'Target.attachToTarget')
      .map((c) => (c.params as { targetId?: string } | undefined)?.targetId);
    assert.equal(attachedTargets.includes(userTabAId), false);
    assert.equal(attachedTargets.includes(userTabBId), false);

    // External browser + independent raw session on userTabA must remain alive and completely clean.
    const auditA = await rawSessionA.send('Runtime.evaluate', {
      expression: `JSON.stringify({
        url: location.href,
        mutations: globalThis.__mutations,
        addedGlobals: Object.getOwnPropertyNames(globalThis).filter((k) => !globalThis.__initialGlobals.includes(k)),
      })`,
      returnByValue: true,
    });
    const parsedA = JSON.parse(String(auditA.result.value)) as {
      url: string;
      mutations: string[];
      addedGlobals: string[];
    };
    assert.match(parsedA.url, /\/empty\?user=a$/);
    assert.deepEqual(parsedA.mutations, []);
    assert.deepEqual(parsedA.addedGlobals, []);

    await rawSessionA.detach();
  } finally {
    if (endpoint) {
      rawObserver =
        rawObserver && !rawObserver.closed
          ? rawObserver
          : await Browser.connect({ endpoint, attach: 'none' }).catch(() => undefined);
      await rawObserver?.cdp.send('Browser.close').catch(() => {});
      await rawObserver?.disconnect().catch(() => {});
      await owner.process!.waitForExit(10_000).catch(() => {});
    } else {
      await owner.close().catch(() => {});
    }
    await removeTree(profile);
  }
});
