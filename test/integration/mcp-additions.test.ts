import { serve } from '../fixtures/serve.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import type { Snapshot } from '../../src/runtime/snapshot/index.ts';
import { poll, removeTree } from '../../src/utils.ts';
import { fixtureServer } from '../fixtures/server.ts';

for (const transport of ['pipe', 'websocket'] as const)
  test(`${transport}: MCP snapshots, action waits, response capture and named storage state`, async () => {
    const fixture = await fixtureServer();
    const directory = await mkdtemp(join(tmpdir(), 'stealthcdp-mcp-additions-'));
    const server = createBrowserMcpServer({
      extensions: ['evaluate', 'network', 'admin'],
      launch: { transport, headless: process.env.STEALTHCDP_HEADFUL !== '1' },
      stateDir: directory,
    });
    const client = new Client(
      { name: 'additions', version: '1' },
      {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const tool = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await tool(name, args);
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return result.structuredContent as any;
    };
    try {
      await server.connect(b);
      await client.connect(a);
      const { tabId } = await call('browser_navigate', {
        action: 'open',
        url: fixture.base + '/mcp',
      });
      const evaluate = (script: string, world: 'isolated' | 'main' = 'main') =>
        call('browser_evaluate', { tabId, script, world });
      await evaluate(
        `document.body.insertAdjacentHTML('beforeend', '<input type="password" value="private-secret"><a id="hash" href="#next">Next</a><button id="once" onclick="globalThis.clicks=(globalThis.clicks||0)+1">Once</button>');`,
      );
      const { elements } = await call('browser_find', {
        tabId,
        target: { css: '#name' },
      });
      expect(elements[0]).toMatchObject({ role: 'textbox', tag: 'input', visible: true });
      await call('browser_act', {
        tabId,
        steps: [{ action: 'fill', ref: elements[0].ref, text: 'Ada' }],
      });
      const snapshot = await tool('browser_snapshot', {
        tabId,
        mode: 'interactive',
      });
      expect(JSON.stringify(snapshot)).not.toContain('private-secret');
      expect((snapshot.content[0] as { text: string }).text).toContain('value="Ada"');
      const subtree = await call('browser_snapshot', {
        tabId,
        root: elements[0].ref,
        mode: 'interactive',
      });
      expect(subtree.nodes).toHaveLength(1);
      expect(subtree.nodes[0].ref).toBe(elements[0].ref);
      const first = await call('browser_snapshot', {
        tabId,
        mode: 'interactive',
        limit: 1,
      });
      expect(first.nextOffset).toBe(1);
      const second = await call('browser_snapshot', {
        tabId,
        mode: 'interactive',
        offset: 1,
        limit: 1,
      });
      expect(second.nodes[0].ref).not.toBe(first.nodes[0].ref);
      const find = async (css: string) =>
        (await call('browser_find', { tabId, target: { css } })).elements[0].ref;
      // The timeout covers the click as well as the wait for a navigation that never starts,
      // which uses all of it.
      const failed = await tool('browser_act', {
        tabId,
        steps: [{ action: 'click', ref: await find('#once') }],
        waitFor: 'load',
        timeout: 3000,
      });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed.content)).toContain('navigation did not start');
      const hash = await call('browser_act', {
        tabId,
        steps: [{ action: 'click', ref: await find('#hash') }],
        waitFor: 'load',
        snapshot: true,
        timeout: 1500,
      });
      expect(hash.navigated).toBe(true);
      expect(hash.url).toMatch(/#next$/);
      expect(hash.snapshot.nodes.length).toBeGreaterThan(0);
      await evaluate('if (globalThis.clicks !== 1) throw new Error("action replayed");');
      await call('browser_capture', { channel: 'network', action: 'start', tabId });
      await evaluate('await fetch("/signals/ip");');
      const network = await poll(
        async () => {
          const result = await call('browser_network', {
            tabId,
            filter: '/signals/ip',
          });
          return result.entries.length >= 1 ? result : undefined;
        },
        { timeout: 5000 },
      );
      expect(network.entries).toHaveLength(1);
      expect(network.entries[0].status).toBe(200);
      const image = await tool('browser_screenshot', {
        tabId,
        format: 'jpeg',
        quality: 50,
        scale: 0.5,
      });
      expect(image.content[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
      await evaluate('localStorage.setItem("review", "saved");');
      const saved = await call('browser_admin', {
        command: {
          action: 'storage_save',
          name: 'login',
        },
      });
      expect(saved.origins).toBe(1);
      // A server without an authenticated principal keeps its names under "private".
      await access(join(directory, 'private', 'login.json'));
      await evaluate('localStorage.clear();');
      await call('browser_admin', {
        command: {
          action: 'storage_restore',
          name: 'login',
        },
      });
      await evaluate(
        'if (localStorage.getItem("review") !== "saved") throw new Error("state not restored");',
      );
    } finally {
      await client.close();
      await server.close();
      await fixture.server.stop();
      await removeTree(directory);
    }
  });

test('MCP form snapshots mask passwords and distinguish readonly fields from picker triggers', async () => {
  const site = await serve({
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        `<!doctype html><title>Forms</title>
<input aria-label="secret" name="type" type="password" value="hunter2">
<input aria-label="reversed" type="password" name="type" value="swordfish">
<input aria-label="visible" name="type" value="plain-value">
<input readonly aria-label="Plain">
<label>Labelled<input readonly></label>
<div style="display:inline-block" onmousedown="this.firstElementChild.focus()"><input readonly aria-label="Focus forwarding"></div>
<div style="cursor:pointer;width:400px" onclick="this.dataset.open='true'">
  <div><div><div><input readonly aria-label="City" style="cursor:inherit;width:40px"></div></div></div>
</div>
<input readonly aria-label="Date" style="cursor:pointer">`,
        { headers: { 'content-type': 'text/html' } },
      ),
  });
  const server = createBrowserMcpServer({
    launch: { headless: process.env.STEALTHCDP_HEADFUL !== '1', transport: 'pipe' },
  });
  const client = new Client(
    { name: 'masks', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const opened = (await client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open', url: `http://127.0.0.1:${site.port}/` },
    })) as CallToolResult;
    const { tabId } = opened.structuredContent as { tabId: string };
    const snapshot = (await client.callTool({
      name: 'browser_snapshot',
      arguments: { tabId, mode: 'interactive' },
    })) as CallToolResult;
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('swordfish');
    expect(text).toContain('plain-value');
    const { nodes } = snapshot.structuredContent as Snapshot;
    expect(nodes.find((node) => node.name === 'secret')?.value).toBe('••••');
    expect(nodes.find((node) => node.name === 'reversed')?.value).toBe('••••');

    // Compare the same controls before and after filtering in a real Blink snapshot.
    const filtered = await client.callTool({
      name: 'browser_snapshot',
      arguments: { tabId, excludeReadonly: true },
    });
    expect(filtered.isError).not.toBe(true);
    const kept = (filtered.structuredContent as Snapshot).nodes;
    for (const name of ['Plain', 'Labelled', 'Focus forwarding']) {
      expect(nodes.some((node) => node.role === 'textbox' && node.name === name)).toBe(true);
      expect(kept.some((node) => node.role === 'textbox' && node.name === name)).toBe(false);
    }
    for (const name of ['City', 'Date']) {
      const picker = kept.find((node) => node.name === name);
      expect(picker?.ref).toBeTruthy();
      expect(picker?.states.readonly).toBe(true);
    }
  } finally {
    await client.close();
    await server.close();
    await site.stop();
  }
});

test('MCP storage state names belong to the authenticated principal', async () => {
  const fixture = await fixtureServer();
  const directory = await mkdtemp(join(tmpdir(), 'stealthcdp-mcp-principals-'));
  const manager = new BrowserSessionManager({
    extensions: ['evaluate', 'admin'],
    launch: { headless: process.env.STEALTHCDP_HEADFUL !== '1', transport: 'pipe' },
    stateDir: directory,
  });
  const clients: Client[] = [];
  const connect = async (principal: string) => {
    const { id } = manager.create(principal);
    const server = createBrowserMcpServer({}, { manager, principal, leaseId: id });
    const client = new Client(
      { name: principal, version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    clients.push(client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const tool = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
    const { tabId } = (
      await tool('browser_navigate', { action: 'open', url: fixture.base + '/mcp' })
    ).structuredContent as { tabId: string };
    const evaluate = async (script: string) =>
      ((await tool('browser_evaluate', { tabId, script })).structuredContent as { value: unknown })
        .value;
    return { tool, evaluate };
  };
  try {
    const alice = await connect('alice'),
      bob = await connect('bob');
    await alice.evaluate('localStorage.setItem("owner", "alice");');
    expect(
      (
        await alice.tool('browser_admin', {
          command: {
            action: 'storage_save',
            name: 'login',
          },
        })
      ).isError,
    ).toBeFalsy();
    await access(join(directory, 'alice', 'login.json'));
    const refused = await bob.tool('browser_admin', {
      command: {
        action: 'storage_restore',
        name: 'login',
      },
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ message: 'No saved state named login' });
    expect(await bob.evaluate('return localStorage.getItem("owner");')).toBeNull();

    // Both may use the same name without touching each other's state.
    await bob.evaluate('localStorage.setItem("owner", "bob");');
    await bob.tool('browser_admin', {
      command: {
        action: 'storage_save',
        name: 'login',
      },
    });
    await alice.evaluate('localStorage.clear();');
    await alice.tool('browser_admin', {
      command: {
        action: 'storage_restore',
        name: 'login',
      },
    });
    expect(await alice.evaluate('return localStorage.getItem("owner");')).toBe('alice');
    await bob.evaluate('localStorage.clear();');
    await bob.tool('browser_admin', {
      command: {
        action: 'storage_restore',
        name: 'login',
      },
    });
    expect(await bob.evaluate('return localStorage.getItem("owner");')).toBe('bob');
  } finally {
    for (const client of clients) await client.close();
    await manager.close();
    await fixture.server.stop();
    await removeTree(directory);
  }
});

test('MCP download wait runs beside the triggering click, before or after it', async () => {
  const attachment = { 'content-disposition': 'attachment; filename=f.txt' };
  let slowArrived!: () => void;
  const slowStarted = new Promise<void>((resolve) => {
    slowArrived = resolve;
  });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const files = await serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/file') return new Response('fixture', { headers: attachment });
      if (path === '/slow')
        return new Response(
          new ReadableStream({
            async start(controller) {
              slowArrived();
              controller.enqueue(new Uint8Array(1024));
              await slowGate;
              controller.enqueue(new Uint8Array(1024));
              controller.close();
            },
          }),
          { headers: attachment },
        );
      return new Response('<a id="file" href="/file">File</a> <a id="slow" href="/slow">Slow</a>', {
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  const directory = await mkdtemp(join(tmpdir(), 'stealthcdp-mcp-downloads-'));
  const server = createBrowserMcpServer({
    launch: { headless: process.env.STEALTHCDP_HEADFUL !== '1' },
    downloadDir: directory,
  });
  const client = new Client(
    { name: 'downloads', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const tool = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    client.callTool({ name, arguments: args }, { signal }) as Promise<CallToolResult>;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tool(name, args);
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent as any;
  };
  try {
    await server.connect(b);
    await client.connect(a);
    const { tabId } = await call('browser_navigate', {
      action: 'open',
      url: `http://127.0.0.1:${files.port}/`,
    });
    const ref = async (css: string) =>
      (await call('browser_find', { tabId, target: { css } })).elements[0].ref;
    const click = (css: string) =>
      ref(css).then((r) =>
        call('browser_act', { tabId, steps: [{ action: 'click', ref: r }], waitFor: 'none' }),
      );

    // Wait first: the click must not queue behind it.
    const started = performance.now();
    const waiting = call('browser_downloads', {
      action: 'wait',
      tabId,
      timeout: 10_000,
    });
    await sleep(50);
    await click('#file');
    expect(performance.now() - started).toBeLessThan(5_000);
    expect((await waiting).download).toMatchObject({ sequence: 1, state: 'completed' });

    // Click first: a download that began before the wait is still returned.
    await click('#file');
    await sleep(300);
    expect(
      (
        await call('browser_downloads', {
          action: 'wait',
          tabId,
          timeout: 5_000,
        })
      ).download,
    ).toMatchObject({ sequence: 2, state: 'completed' });

    // A slow download reports a timeout, and the next wait resumes the same download.
    await click('#slow');
    await slowStarted;
    const early = await tool('browser_downloads', {
      action: 'wait',
      tabId,
      timeout: 300,
    });
    expect(early.isError).toBe(true);
    expect(JSON.stringify(early.content)).toContain('still in progress');
    releaseSlow();
    expect(
      (
        await call('browser_downloads', {
          action: 'wait',
          tabId,
          timeout: 10_000,
        })
      ).download,
    ).toMatchObject({ sequence: 3, state: 'completed' });
    const list = await call('browser_downloads', { action: 'list' });
    expect(list.latestSequence).toBe(3);
    expect(list.downloads).toHaveLength(3);
    expect(
      (
        await call('browser_downloads', {
          action: 'wait',
          tabId,
          after: 1,
          timeout: 1000,
        })
      ).download.sequence,
    ).toBe(2);

    // Cancellation ends the wait promptly and leaves the tools usable.
    const controller = new AbortController();
    const cancelled = tool(
      'browser_downloads',
      { action: 'wait', tabId, timeout: 10_000 },
      controller.signal,
    ).then(
      () => false,
      () => true,
    );
    await sleep(100);
    const abortAt = performance.now();
    controller.abort(new Error('caller cancelled'));
    expect(await cancelled).toBe(true);
    expect(performance.now() - abortAt).toBeLessThan(1_000);
    expect((await call('browser_downloads', { action: 'list' })).latestSequence).toBe(3);
  } finally {
    releaseSlow();
    await client.close();
    await server.close();
    await files.stop();
    await removeTree(directory);
  }
});

test('MCP 1.2 ergonomics: short aliases, snapshot feedback, role find, wait states, container scroll, ref evaluate and obscuredBy', async () => {
  const site = await serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/missing-endpoint') return new Response('Missing', { status: 404 });
      if (path === '/scroll-child')
        return new Response(
          '<!doctype html><body style="margin:0"><div id="inner-scroll" style="width:100%;height:100px;overflow:auto"><div style="height:900px">Scroll here</div></div>',
          { headers: { 'content-type': 'text/html' } },
        );
      if (path === '/child') {
        return new Response(
          `<!doctype html><title>Child</title><body>
            <button id="child-btn">Child Action</button>
          </body>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response(
        `<!doctype html><title>Ergonomics Demo</title><body style="margin:0">
          <div role="alert"><p id="err">Invalid password</p></div>
          <div style="display:none"><button class="item">Hidden Item</button></div>
          <button class="item" disabled>Disabled Item</button>
          <button class="item" id="visible-btn">Visible Item</button>
          <input id="pw" type="password" value="top-secret-password" />
          <input id="search" type="text" value="old" />
          <div id="spinner">Loading...</div>
          <div id="panel" style="width:260px;height:140px;overflow-y:auto;border:1px solid #888">
            <div style="height:600px;padding:12px">Panel content</div>
          </div>
          <div style="position:relative;width:160px;height:44px;margin-top:8px">
            <button id="blocked" style="position:absolute;inset:0">Blocked Target</button>
            <button id="overlay" style="position:absolute;inset:0;z-index:10" onclick="this.remove()">Dismiss Banner</button>
          </div>
          <iframe src="/child" style="width:200px;height:60px"></iframe>
          <script>
            document.getElementById('search').addEventListener('keydown', (e) => {
              if (e.key === 'Enter') {
                document.getElementById('spinner')?.remove();
                const done = document.createElement('div');
                done.id = 'submitted';
                done.textContent = 'Search ready: ' + e.target.value;
                document.body.appendChild(done);
              }
            });
          </script>
        </body>`,
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    },
  });
  const server = createBrowserMcpServer({
    extensions: ['evaluate', 'network', 'console'],
    launch: {
      headless: process.env.STEALTHCDP_HEADFUL !== '1',
      transport: 'pipe',
      args: ['--site-per-process'],
    },
  });
  const client = new Client(
    { name: 'ergonomics-int', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await tool(name, args);
    if (res.isError) throw new Error(JSON.stringify(res.content));
    return res.structuredContent as any;
  };
  try {
    await server.connect(b);
    await client.connect(a);
    // 1. browser_navigate(open) with snapshot:true returns short alias t1, title, feedback alert text, masked password.
    const opened = await tool('browser_navigate', {
      action: 'open',
      url: `http://127.0.0.1:${site.port}/`,
      snapshot: { mode: 'interactive' },
    });
    expect(opened.isError).toBeFalsy();
    const openData = opened.structuredContent as any;
    expect(openData.tabId).toBe('t1');
    expect(openData.inputPolicy).toBeUndefined();
    const openText = (opened.content[0] as { text: string }).text;
    expect(openText).toContain('Invalid password');
    expect(openText).not.toContain('top-secret-password');
    const tabId = openData.tabId as string;

    // 2. browser_find with {role, name}, pre-limit visible+enabled filtering, and allFrames.
    const visibleItems = await call('browser_find', {
      tabId,
      target: { css: '.item' },
      visible: true,
      enabled: true,
      limit: 1,
    });
    expect(visibleItems.elements).toHaveLength(1);
    expect(visibleItems.elements[0].name).toBe('Visible Item');

    const childBtns = await call('browser_find', {
      tabId,
      target: { role: 'button', name: 'Child Action' },
      allFrames: true,
    });
    expect(childBtns.elements).toHaveLength(1);
    expect(childBtns.elements[0].frameId).not.toBe('f1');

    // 3. browser_evaluate with ref bound as el.
    const evalRes = await call('browser_evaluate', {
      tabId,
      ref: visibleItems.elements[0].ref,
      arg: { prefix: 'tag:' },
      world: 'isolated',
      script: 'return arg.prefix + el.id;',
    });
    expect(evalRes).toEqual({ type: 'json', value: 'tag:visible-btn' });
    const boundedRef = { tabId, ref: visibleItems.elements[0].ref, world: 'isolated' };
    const expired = await tool('browser_evaluate', {
      ...boundedRef,
      timeout: 700,
      script: `
      el.dataset.syncProbe = 'started';
      const until = performance.now() + 1800;
      while (performance.now() < until) {}
      el.dataset.syncProbe = 'overran';
    `,
    });
    expect(expired.isError).toBe(true);
    const probe = await call('browser_evaluate', {
      ...boundedRef,
      script: 'return el.dataset.syncProbe',
    });
    expect(probe.value).toBe('started');

    // 4. browser_act(fill)(submit:true) + browser_wait(ref detached + text).
    const spinnerRef = (await call('browser_find', { tabId, target: { css: '#spinner' } }))
      .elements[0].ref;
    const searchRef = (await call('browser_find', { tabId, target: { css: '#search' } }))
      .elements[0].ref;
    await call('browser_act', {
      tabId,
      steps: [{ action: 'type', ref: searchRef, text: 'stealthcdp', replace: true, submit: true }],
      waitFor: 'none',
    });
    const gone = await call('browser_wait', {
      tabId,
      condition: { ref: spinnerRef, state: 'detached' },
    });
    expect(gone.matched).toBe(true);
    const appeared = await call('browser_wait', {
      tabId,
      condition: { target: { text: 'Search ready: stealthcdp' } },
    });
    expect(appeared.matched).toBe(true);

    // 5. browser_act(scroll) container with direction + boundary receipt.
    const panelRef = (await call('browser_find', { tabId, target: { css: '#panel' } })).elements[0]
      .ref;
    const scrolled = (
      await call('browser_act', {
        tabId,
        steps: [{ action: 'scroll', ref: panelRef, direction: 'down', pages: 1 }],
      })
    ).stepResults[0];
    expect(scrolled.moved).toBe(true);
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    expect(scrolled.atTop).toBe(false);

    // 6. browser_act(click) obstruction returns obscuredBy with clickable overlay ref.
    const blockedRef = (await call('browser_find', { tabId, target: { css: '#blocked' } }))
      .elements[0].ref;
    const blocked = await tool('browser_act', {
      tabId,
      steps: [{ action: 'click', ref: blockedRef }],
      timeout: 600,
    });
    expect(blocked.isError).toBe(true);
    const blockedErr = blocked.structuredContent as any;
    expect(blockedErr.retryable).toBe(true);
    expect(blockedErr.obscuredBy).toMatchObject({
      tag: 'button',
      text: 'Dismiss Banner',
    });
    await call('browser_act', {
      tabId,
      steps: [{ action: 'click', ref: blockedErr.obscuredBy.ref }],
      waitFor: 'none',
    });
    const unblocked = await call('browser_act', {
      tabId,
      steps: [{ action: 'click', ref: blockedRef }],
      waitFor: 'none',
    });
    expect(unblocked.stepResults[0].clicked).toBe(blockedRef);

    for (const host of ['127.0.0.1', 'localhost']) {
      const childUrl = `http://${host}:${site.port}/scroll-child`;
      await call('browser_evaluate', {
        tabId,
        arg: childUrl,
        script: `
        document.querySelector('#frame-host')?.remove();
        const host = document.createElement('div');
        host.id = 'frame-host';
        host.style.cssText = 'position:fixed;left:240px;top:80px;width:160px;height:100px;z-index:9999';
        host.innerHTML = '<iframe style="width:100%;height:100%;border:0"></iframe><div class="cover" style="position:absolute;inset:0;background:white"></div>';
        document.body.append(host);
        const frame = host.querySelector('iframe');
        await new Promise(resolve => { frame.onload = resolve; frame.src = arg; });
      `,
      });
      const inner = await poll(
        async () =>
          (
            await call('browser_find', {
              tabId,
              allFrames: true,
              target: { css: '#inner-scroll' },
            })
          ).elements[0],
        { timeout: 5000 },
        `scroll child ${host}`,
      );
      expect(inner).toBeDefined();
      const blockedWheel = await tool('browser_act', {
        tabId,
        steps: [{ action: 'scroll', ref: inner.ref, direction: 'down' }],
      });
      expect(blockedWheel.isError).toBe(true);
      await call('browser_evaluate', {
        tabId,
        script:
          "document.querySelector('#frame-host .cover').remove(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));",
      });
      const moved = await call('browser_act', {
        tabId,
        steps: [{ action: 'scroll', ref: inner.ref, direction: 'down' }],
      });
      expect(moved.stepResults[0].scrollTop).toBeGreaterThan(0);
    }

    // 7. browser_capture + browser_network capture method/requestId/onlyErrors/resourceTypes and omit response body by default.
    await call('browser_capture', { channel: 'network', action: 'start', tabId });
    await call('browser_capture', { channel: 'console', action: 'start', tabId });
    await call('browser_evaluate', {
      tabId,
      script: 'await fetch("/missing-endpoint").catch(() => {});',
    });
    const errs = await poll(
      async () => {
        const result = await call('browser_network', {
          tabId,
          onlyErrors: true,
          resourceTypes: ['Fetch'],
        });
        return result.entries.length >= 1 ? result : undefined;
      },
      { timeout: 5000 },
    );
    expect(errs.entries.length).toBeGreaterThanOrEqual(1);
    expect(errs.entries[0].requestId).toEqual(expect.any(String));
    expect((await client.listTools()).tools.some((t) => t.name === 'browser_response_body')).toBe(
      false,
    );
    await expect(
      tool('browser_response_body', {
        tabId,
        requestId: errs.entries[0].requestId,
      }),
    ).rejects.toThrow();
    // browser_capture(console) stays log-only unless host opts in to Runtime.enable.
    const runtimeDenied = await tool('browser_capture', {
      channel: 'console',
      action: 'start',
      tabId,
      includeRuntime: true,
    });
    expect(runtimeDenied.isError).toBe(true);
    const logs = await call('browser_console', { tabId });
    expect(logs.runtimeEnabled).toBe(false);
  } finally {
    await client.close();
    await server.close();
    await site.stop();
  }
});
