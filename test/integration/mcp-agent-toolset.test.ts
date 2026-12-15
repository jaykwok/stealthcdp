import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serve } from '../fixtures/serve.ts';
import { AGENT_MCP_TOOLS, createBrowserMcpServer } from '../../src/mcp/server.ts';
import { startBrowserMcpHttpServer } from '../../src/mcp/http.ts';

const PAGE_HTML = `<!doctype html>
<html>
  <head><title>Agent Toolset Verification</title></head>
  <body>
    <h1 id="title">Order #42</h1>
    <input id="amount" aria-label="Amount" value="500" />
    <input id="secret" aria-label="Secret" type="password" value="top-secret" />
    <input id="locked" aria-label="Locked" disabled value="readonly-val" />
    <button id="open-modal" type="button">Approve</button>
    <a id="dl-link" href="/report.csv" download="report.csv">Export CSV</a>
    <div id="modal" role="dialog" aria-modal="true" style="display:none; position:fixed; inset:40px; background:#fff; border:1px solid #333; padding:16px;">
      <p>Confirm approval of order #42?</p>
      <button id="confirm-ok" type="button">Confirm</button>
    </div>
    <script>
      document.getElementById('open-modal').addEventListener('click', () => {
        document.getElementById('modal').style.display = 'block';
      });
      document.getElementById('confirm-ok').addEventListener('click', () => {
        document.getElementById('modal').style.display = 'none';
        document.getElementById('title').textContent = 'Order #42 Approved';
      });
      globalThis.__bootCount = (globalThis.__bootCount || 0) + 1;
    </script>
  </body>
</html>`;

test('default agent 10-toolset end-to-end: snapshot/since, ARIA modal text, read, expect(modal/value/download), scriptFile+saveAs, and HTTP shutdown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-agent-int-'));
  const scriptDir = join(dir, 'scripts');
  const dlDir = join(dir, 'downloads');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(scriptDir, { recursive: true });
  await mkdir(dlDir, { recursive: true });
  await writeFile(
    join(scriptDir, 'fetch-blob.js'),
    'const res = await fetch(arg.url); return await res.blob();',
  );
  t.after(() => rm(dir, { recursive: true, force: true }));

  const csvBody = Buffer.from('id,status\n42,approved\n', 'utf8');
  const csvSha = createHash('sha256').update(csvBody).digest('hex');

  const site = await serve({
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/report.csv') {
        return new Response(csvBody, {
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="report.csv"',
          },
        });
      }
      return new Response(PAGE_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });
  t.after(() => site.stop());

  const server = createBrowserMcpServer({
    launch: { headless: process.env.STEALTHCDP_HEADFUL !== '1', transport: 'pipe' },
    downloadDir: dlDir,
    scriptDir,
  });
  const client = new Client(
    { name: 'agent-int', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    assert.ok(!res.isError, `${name} failed: ${JSON.stringify(res.content)}`);
    return {
      data: (res.structuredContent ?? {}) as Record<string, any>,
      text: res.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('\n'),
    };
  };

  // 1. Default toolset exposes all 10 core agent tools + host-gated extensions.
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of AGENT_MCP_TOOLS) {
    assert.ok(toolNames.includes(name), `missing core agent tool ${name}`);
  }
  assert.ok(toolNames.includes('browser_downloads'));
  assert.ok(toolNames.includes('browser_evaluate'));

  // 2. Open page + snapshot defaults to interactive + excludeDisabled omits locked field.
  const baseUrl = `http://127.0.0.1:${site.port}/`;
  const { data: opened } = await call('browser_navigate', {
    action: 'open',
    url: `${baseUrl}#/order/42`,
    expect: { target: { text: 'Order #42' } },
  });
  const tabId = opened.tabId as string;
  assert.equal(opened.expectation, 'met');

  const { data: snap1 } = await call('browser_snapshot', {
    tabId,
    excludeDisabled: true,
  });
  assert.equal(snap1.snapshotId, 's1');
  assert.equal(
    (snap1.nodes as Array<{ name: string }>).some((n) => n.name === 'Locked'),
    false,
  );

  // 3. browser_find + browser_read batch reads values with password masked.
  const amountRef = (await call('browser_find', { tabId, target: { css: '#amount' } })).data
    .elements[0].ref as string;
  const secretRef = (await call('browser_find', { tabId, target: { css: '#secret' } })).data
    .elements[0].ref as string;
  const { data: readData } = await call('browser_read', {
    tabId,
    refs: [amountRef, secretRef],
  });
  assert.equal(readData.items[0].value, '500');
  assert.equal(readData.items[1].value, '••••');

  // 4. browser_act fill + expect stable value.
  const { data: filled } = await call('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref: amountRef, text: '1200' }],
    expect: { ref: amountRef, value: '1200', stableMs: 120 },
  });
  assert.equal(filled.expectation, 'met');

  // 5. Click opens ARIA modal -> observedChange:'dialog', expect.modal matches, and diff since s1 shows modal body text!
  const approveRef = (
    await call('browser_find', { tabId, target: { role: 'button', name: 'Approve' } })
  ).data.elements[0].ref as string;
  const { data: modalAct, text: modalDiffText } = await call('browser_act', {
    tabId,
    steps: [{ action: 'click', ref: approveRef }],
    expect: { modal: { name: 'Confirm approval' } },
    snapshot: true,
    snapshotMode: 'diff',
  });
  assert.equal(modalAct.expectation, 'met');
  assert.equal(modalAct.stepResults[0].observedChange, 'dialog');
  assert.match(modalDiffText, /Confirm approval of order #42\?/);

  // Explicit `since: 's1'` compares directly against the named s1 baseline even after intermediate snapshots.
  const { data: explicitSince } = await call('browser_snapshot', {
    tabId,
    since: 's1',
    excludeDisabled: true,
  });
  assert.equal(explicitSince.diff.baselineSnapshotId, 's1');
  assert.ok(
    (explicitSince.diff.added as Array<{ name: string }>).some((n) =>
      n.name.includes('Confirm approval of order #42?'),
    ),
    'explicit since:s1 diff must include modal body text',
  );

  const confirmRef = (
    await call('browser_find', { tabId, target: { role: 'button', name: 'Confirm' } })
  ).data.elements[0].ref as string;
  await call('browser_act', {
    tabId,
    steps: [{ action: 'click', ref: confirmRef }],
    expect: { target: { text: 'Order #42 Approved' } },
  });

  // 6. Click export link + expect.download returns path/sizeBytes/sha256.
  const exportRef = (await call('browser_find', { tabId, target: { css: '#dl-link' } })).data
    .elements[0].ref as string;
  const { data: dlAct } = await call('browser_act', {
    tabId,
    steps: [{ action: 'click', ref: exportRef }],
    expect: { download: { filter: '*.csv' } },
  });
  assert.equal(dlAct.expectation, 'met');
  assert.equal(dlAct.download.sha256, csvSha);
  assert.equal(dlAct.download.sizeBytes, csvBody.byteLength);

  // 7. browser_evaluate with whitelisted scriptFile + Blob binary saveAs directly to downloadDir.
  const { data: savedBlob } = await call('browser_evaluate', {
    tabId,
    scriptFile: 'fetch-blob.js',
    arg: { url: `${baseUrl}report.csv` },
    saveAs: { name: 'fetched.csv' },
  });
  assert.equal(savedBlob.saved, true);
  assert.equal(savedBlob.sha256, csvSha);
  assert.deepEqual(await readFile(savedBlob.path), csvBody);

  // 8. browser_navigate reloadIfSameDocument reloads hash route cleanly.
  await call('browser_navigate', {
    action: 'goto',
    tabId,
    url: `${baseUrl}#/order/42`,
    reloadIfSameDocument: true,
    expect: { target: { text: 'Order #42' } },
  });
  const { data: reloadedRead } = await call('browser_read', {
    tabId,
    refs: [
      (await call('browser_find', { tabId, target: { css: '#amount' } })).data.elements[0].ref,
    ],
  });
  assert.equal(reloadedRead.items[0].value, '500');

  // 9. browser_close_tab rejects 'active', browser_tabs filters by URL.
  const activeClose = (await client.callTool({
    name: 'browser_close_tab',
    arguments: { tabId: 'active' },
  })) as CallToolResult;
  assert.equal(activeClose.isError, true);
  const { data: filteredTabs } = await call('browser_tabs', { filter: '*order/42*' });
  assert.equal(filteredTabs.tabs.length, 1);

  // 10. Authenticated HTTP POST /admin/shutdown triggers graceful shutdown callback.
  const token = 'h'.repeat(40);
  let shutdownCalled = false;
  const httpServer = await startBrowserMcpHttpServer({
    tokens: { [token]: 'ops' },
    port: 0,
    onShutdown: () => {
      shutdownCalled = true;
    },
  });
  t.after(() => httpServer.close());
  const shutRes = await fetch(`${httpServer.url}/admin/shutdown`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(shutRes.status, 202);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(shutdownCalled, true);
});
