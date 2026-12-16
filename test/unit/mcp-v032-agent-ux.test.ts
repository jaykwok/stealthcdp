import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  MCP_PROTOCOL_VERSION,
} from '../../src/mcp/server.ts';
import { createBrowserMcpHttpService } from '../../src/mcp/http.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { parseServerArgs } from '../../src/mcp/cli.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';
import { renderSnapshot, type Snapshot } from '../../src/mcp/snapshot.ts';
import {
  MAX_ARTIFACT_BYTES,
  MAX_STREAM_ARTIFACT_BYTES,
  saveArtifactStream,
  STREAM_BINARY_CHUNK_BYTES,
} from '../../src/mcp/scripts.ts';
import { NavigationWatcher } from '../../src/page/navigation.ts';
import { Element } from '../../src/dom/element.ts';
import { TimeoutError } from '../../src/errors.ts';

function reported(res: CallToolResult): Record<string, any> {
  return (res.structuredContent ?? {}) as Record<string, any>;
}

function textOf(res: CallToolResult): string {
  return res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

async function agentFixture(
  t: test.TestContext,
  options: ConstructorParameters<typeof BrowserSessionManager>[0] = {},
) {
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({
    connect: { endpoint: chrome.endpoint },
    ...options,
  });
  const { id } = manager.create('v032');
  const server = createBrowserMcpServer({}, { manager, principal: 'v032', leaseId: id });
  const client = new Client(
    { name: 'v032-test', version: '1' },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await manager.close().catch(() => {});
    await chrome.close().catch(() => {});
  });
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    chrome,
    manager,
    session: manager.session('v032', id),
    client,
    tool: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>,
  };
}

function mockSnapshotSurface(
  chrome: ScriptedChrome,
  getNodes: (frameId?: string) => Protocol.Accessibility.AXNode[],
) {
  chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
  chrome.handle('Page.getLayoutMetrics', () => ({
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
    visualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 800,
      scale: 1,
      zoom: 1,
    },
    contentSize: { x: 0, y: 0, width: 1280, height: 1200 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
    cssVisualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: 1280,
      clientHeight: 800,
      scale: 1,
      zoom: 1,
    },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 1200 },
  }));
  chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes: getNodes(typeof params?.frameId === 'string' ? params.frameId : undefined),
  }));
}

function fakeFrame(
  id: string,
  loaderId: string,
  url: string,
  parentId?: string,
): Protocol.Page.Frame {
  return {
    id,
    ...(parentId ? { parentId } : {}),
    loaderId,
    url,
    domainAndRegistry: 'example',
    securityOrigin: url.startsWith('http') ? new URL(url).origin : 'null',
    mimeType: 'text/html',
    secureContextType: 'Secure',
    crossOriginIsolatedContextType: 'NotIsolated',
    gatedAPIFeatures: [],
  };
}

test('v0.3.2 chunked binary saveAs: single execution, multi-chunk streaming, dedup/overwrite, and clean failure/nav/release handling', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await agentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // Build a 7 MiB deterministic binary buffer (3 chunks at 3 MiB each) simulated as a streamed Blob >12 MiB.
  const payload = Buffer.allocUnsafe(7 * 1024 * 1024 + 17);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 19 + 5) & 0xff;
  const expectedSha = createHash('sha256').update(payload).digest('hex');

  let evalCalls = 0;
  let chunkReads = 0;
  let releasedIds: string[] = [];
  let mode: 'ok' | 'mismatch' | 'timeout-chunk2' | 'navigate-chunk2' | 'oversized' = 'ok';
  let lastExpr = '';

  f.chrome.handle('Runtime.evaluate', (params) => {
    evalCalls++;
    lastExpr = String(params?.expression ?? '');
    if (mode === 'oversized') {
      return {
        result: { type: 'object', subtype: 'error' },
        exceptionDetails: {
          exceptionId: 1,
          text: 'Uncaught',
          lineNumber: 0,
          columnNumber: 0,
          exception: {
            type: 'object',
            subtype: 'error',
            description: `RangeError: Binary result exceeds ${MAX_STREAM_ARTIFACT_BYTES} bytes saveAs streaming limit; use browser_downloads for larger files`,
          },
        },
      };
    }
    assert.equal(params?.returnByValue, false, 'saveAs must request RemoteObject handle');
    return {
      result: { type: 'object', objectId: `stream-obj-${evalCalls}` },
    };
  });

  f.chrome.handle('Runtime.releaseObject', (params) => {
    if (typeof params?.objectId === 'string') releasedIds.push(params.objectId);
    return undefined;
  });

  f.chrome.handle('Runtime.callFunctionOn', async (params) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (fn.includes("this.type === 'stream'")) {
      return {
        result: {
          type: 'object',
          value: {
            type: 'stream',
            kind: 'blob',
            size: payload.byteLength,
            mediaType: 'application/pdf',
          },
        },
      };
    }
    chunkReads++;
    const start = Number((params?.arguments as Array<{ value: number }>)[0]?.value ?? 0);
    const end = Number((params?.arguments as Array<{ value: number }>)[1]?.value ?? 0);
    assert.ok(end - start <= STREAM_BINARY_CHUNK_BYTES);
    if (mode === 'mismatch' && chunkReads === 1) {
      return { result: { type: 'string', value: Buffer.from('short').toString('base64') } };
    }
    if (mode === 'timeout-chunk2' && chunkReads === 2) {
      await new Promise((r) => setTimeout(r, 350));
    }
    if (mode === 'navigate-chunk2' && chunkReads === 2) {
      f.session.tab(tabId).mainFrame.invalidate();
    }
    return {
      result: { type: 'string', value: payload.subarray(start, end).toString('base64') },
    };
  });

  // 1. Happy path: 1 Runtime.evaluate call, 3 chunk reads, exact bytes & SHA-256, remote handle released.
  const saved1 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf' },
  });
  assert.equal(saved1.isError, undefined, JSON.stringify(saved1.content));
  assert.equal(evalCalls, 1, 'script must execute exactly once');
  assert.equal(chunkReads, 3);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.deepEqual(releasedIds, ['stream-obj-1']);
  assert.ok(
    lastExpr.includes(`blobSize > ${MAX_STREAM_ARTIFACT_BYTES}`),
    'Blob.size streaming limit check must be present before arrayBuffer()',
  );
  const info1 = reported(saved1);
  assert.equal(info1.saved, true);
  assert.equal(info1.file, 'report.pdf');
  assert.equal(info1.sizeBytes, payload.byteLength);
  assert.equal(info1.sha256, expectedSha);
  assert.equal(info1.mediaType, 'application/pdf');
  assert.equal(
    createHash('sha256')
      .update(await readFile(join(dlDir, 'report.pdf')))
      .digest('hex'),
    expectedSha,
  );

  // 2. Non-overwrite deduplicates cleanly to "report (1).pdf" and overwrite replaces atomically.
  const saved2 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf' },
  });
  assert.equal(saved2.isError, undefined);
  assert.equal(reported(saved2).file, 'report (1).pdf');

  const saved3 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf', overwrite: true },
  });
  assert.equal(saved3.isError, undefined);
  assert.equal(reported(saved3).file, 'report.pdf');

  // 3. Mid-stream chunk size mismatch rejects honestly as save-phase error & leaves zero .tmp files.
  mode = 'mismatch';
  chunkReads = 0;
  releasedIds = [];
  const badChunk = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'corrupt.pdf' },
  });
  assert.equal(badChunk.isError, true);
  assert.equal(reported(badChunk).failedPhase, 'save');
  assert.equal(reported(badChunk).scriptCompleted, true);
  assert.equal(reported(badChunk).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 4. Mid-stream timeout cleans up temp file, releases RemoteObject, and reports failedPhase="save".
  mode = 'timeout-chunk2';
  chunkReads = 0;
  releasedIds = [];
  const timedOut = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'slow.pdf' },
    timeout: 120,
  });
  assert.equal(timedOut.isError, true);
  assert.equal(reported(timedOut).error, 'TimeoutError');
  assert.equal(reported(timedOut).failedPhase, 'save');
  assert.equal(reported(timedOut).scriptCompleted, true);
  assert.equal(reported(timedOut).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 5. Mid-stream frame navigation fails cleanly with zero temp files left behind.
  mode = 'navigate-chunk2';
  chunkReads = 0;
  releasedIds = [];
  const navigated = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'nav.pdf' },
  });
  assert.equal(navigated.isError, true);
  assert.equal(reported(navigated).error, 'StaleElementError');
  assert.equal(reported(navigated).failedPhase, 'save');
  assert.equal(reported(navigated).scriptCompleted, true);
  assert.equal(reported(navigated).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 6. Oversized (>100 MiB) error points callers to browser_downloads.
  mode = 'oversized';
  const tooBig = await f.tool('browser_evaluate', {
    tabId,
    script: 'return hugeBlob;',
    saveAs: { name: 'huge.bin' },
  });
  assert.equal(tooBig.isError, true);
  assert.match(textOf(tooBig), /browser_downloads/);

  // Verify zero leftover .tmp or failed output files on disk.
  const files = (await readdir(dlDir)).sort();
  assert.deepEqual(files, ['report (1).pdf', 'report.pdf']);
});

test('v0.3.2 diff scope inheritance: inherits excludeDisabled/limit/includeBoxes from latest compatible baseline (s1->s2->s3)', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let showModal = false;
  mockSnapshotSurface(f.chrome, () => {
    const disabledIds = Array.from({ length: 70 }, (_, i) => `d${i}`);
    const nodes: Protocol.Accessibility.AXNode[] = [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: [...disabledIds, 'ro', 'btn', ...(showModal ? ['dlg'] : [])],
      },
      ...disabledIds.map((id, i): Protocol.Accessibility.AXNode => ({
        nodeId: id,
        parentId: 'root',
        role: { type: 'role', value: 'textbox' },
        ignored: false,
        name: { type: 'computedString', value: `Disabled ${i}` },
        backendDOMNodeId: 100 + i,
        properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
        childIds: [],
      })),
      {
        nodeId: 'ro',
        parentId: 'root',
        role: { type: 'role', value: 'textbox' },
        ignored: false,
        name: { type: 'computedString', value: 'Readonly Field' },
        backendDOMNodeId: 200,
        properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
        childIds: [],
      },
      {
        nodeId: 'btn',
        parentId: 'root',
        role: { type: 'role', value: 'button' },
        ignored: false,
        name: { type: 'computedString', value: 'Reject' },
        backendDOMNodeId: 201,
        childIds: [],
      },
    ];
    if (showModal) {
      nodes.push(
        {
          nodeId: 'dlg',
          parentId: 'root',
          role: { type: 'role', value: 'dialog' },
          ignored: false,
          name: { type: 'computedString', value: 'Confirm Reject' },
          backendDOMNodeId: 300,
          childIds: ['dlg-txt', 'dlg-ok'],
        },
        {
          nodeId: 'dlg-txt',
          parentId: 'dlg',
          role: { type: 'role', value: 'StaticText' },
          ignored: false,
          name: { type: 'computedString', value: 'Are you sure?' },
          childIds: [],
        },
        {
          nodeId: 'dlg-ok',
          parentId: 'dlg',
          role: { type: 'role', value: 'button' },
          ignored: false,
          name: { type: 'computedString', value: 'Confirm' },
          backendDOMNodeId: 301,
          childIds: [],
        },
      );
    }
    return nodes;
  });

  // s1: excludeDisabled=true (keeps readonly textbox + button = 2 nodes)
  const s1 = reported(
    await f.tool('browser_snapshot', { tabId, mode: 'interactive', excludeDisabled: true }),
  );
  assert.equal(s1.nodes.length, 2);
  assert.equal(s1.nodes[0].name, 'Readonly Field');

  // s2: excludeDisabled=false (all 72 nodes)
  const s2 = reported(
    await f.tool('browser_snapshot', { tabId, mode: 'interactive', excludeDisabled: false }),
  );
  assert.equal(s2.nodes.length, 72);

  // s3: excludeDisabled=true again -> MUST become the latest scope, NOT stale s2!
  const s3 = reported(
    await f.tool('browser_snapshot', {
      tabId,
      mode: 'interactive',
      excludeDisabled: true,
      limit: 50,
    }),
  );
  assert.equal(s3.nodes.length, 2);

  // Act with snapshotMode:"diff" -> inherits excludeDisabled:true + limit:50 from s3!
  showModal = true;
  const actRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    snapshot: true,
    snapshotMode: 'diff',
  });
  assert.equal(actRes.isError, undefined);
  const actData = reported(actRes);
  assert.ok(
    actData.snapshotDiff,
    'must produce incremental snapshotDiff against s3, not full snapshot',
  );
  assert.equal(actData.snapshot, undefined);
  assert.equal(actData.snapshotDiff.added.length, 3);
  assert.equal(actData.snapshotDiff.baselineSnapshotId, s3.snapshotId);
  assert.ok(!textOf(actRes).includes('Disabled 0'), 'disabled controls must stay excluded');

  // Direct browser_snapshot({ mode: 'diff' }) without repeating excludeDisabled also inherits scope!
  const directDiff = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' }));
  assert.ok(directDiff.diff);
  assert.equal(directDiff.diff.added.length, 0);

  // Explicit since against mismatched s2 stays strict (sinceExpired:true).
  const explicitMismatch = reported(
    await f.tool('browser_snapshot', {
      tabId,
      mode: 'interactive',
      excludeDisabled: true,
      since: s2.snapshotId,
    }),
  );
  assert.equal(explicitMismatch.sinceExpired, true);

  // After navigation (generation advances), stale scope is NOT borrowed across generations.
  f.session.tab(tabId).mainFrame.invalidate();
  const afterNav = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      snapshot: true,
      snapshotMode: 'diff',
    }),
  );
  assert.ok(afterNav.snapshot, 'new generation starts fresh snapshot without cross-nav scope leak');
  assert.equal(afterNav.snapshot.nodes.length, 75);
});

test('v0.3.2 snapshotRoot:"activeDialog" scopes strictly to modal without expanding on missing/stale dialog or polluting diff baseline', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let modalPresent = true;
  mockSnapshotSurface(f.chrome, () => [
    {
      nodeId: 'root',
      role: { type: 'role', value: 'RootWebArea' },
      ignored: false,
      childIds: ['bg-btn', ...(modalPresent ? ['dlg'] : [])],
    },
    {
      nodeId: 'bg-btn',
      parentId: 'root',
      role: { type: 'role', value: 'button' },
      ignored: false,
      name: { type: 'computedString', value: 'Background Action' },
      backendDOMNodeId: 10,
      childIds: [],
    },
    ...(modalPresent
      ? ([
          {
            nodeId: 'dlg',
            parentId: 'root',
            role: { type: 'role', value: 'dialog' },
            ignored: false,
            name: { type: 'computedString', value: 'Approval Confirm' },
            backendDOMNodeId: 20,
            childIds: ['dlg-msg', 'dlg-ok'],
          },
          {
            nodeId: 'dlg-msg',
            parentId: 'dlg',
            role: { type: 'role', value: 'StaticText' },
            ignored: false,
            name: { type: 'computedString', value: 'Confirm rejection?' },
            childIds: [],
          },
          {
            nodeId: 'dlg-ok',
            parentId: 'dlg',
            role: { type: 'role', value: 'button' },
            ignored: false,
            name: { type: 'computedString', value: 'Confirm' },
            backendDOMNodeId: 21,
            childIds: [],
          },
        ] satisfies Protocol.Accessibility.AXNode[])
      : []),
  ]);

  // Establish a full-page interactive baseline first.
  const baseline = reported(await f.tool('browser_snapshot', { tabId, mode: 'interactive' }));

  // 1. With expect:{modal:true} + snapshotRoot:"activeDialog": returns ONLY modal subtree.
  const withModal = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: true },
    snapshot: true,
    snapshotRoot: 'activeDialog',
  });
  assert.equal(withModal.isError, undefined);
  const withModalData = reported(withModal);
  assert.equal(withModalData.expectation, 'met');
  assert.ok(withModalData.snapshot);
  const names = withModalData.snapshot.nodes.map((n: any) => n.name);
  assert.ok(names.includes('Confirm'));
  assert.ok(
    !names.includes('Background Action'),
    'modal snapshot must exclude background controls',
  );

  // Verify scoped modal snapshot did NOT overwrite the full-page diff baseline.
  const diffCheck = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' }));
  assert.ok(diffCheck.diff);
  assert.equal(diffCheck.diff.baselineSnapshotId, baseline.snapshotId);

  // 2. When modal is absent, snapshotRoot:"activeDialog" MUST return snapshotError & NEVER dump full page!
  modalPresent = false;
  const noModal = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    snapshot: true,
    snapshotRoot: 'activeDialog',
  });
  assert.equal(noModal.isError, undefined);
  const noModalData = reported(noModal);
  assert.equal(noModalData.completedSteps, 1);
  assert.equal(noModalData.snapshot, undefined, 'must NOT silently fall back to full page');
  assert.match(String(noModalData.snapshotError ?? ''), /No active modal dialog found/);

  // 3. Native JS confirm dialog keeps native dialog receipt without spurious snapshotError.
  const rawTab = f.session.tab(tabId);
  f.chrome.emit(
    'Page.javascriptDialogOpening',
    {
      url: 'about:blank',
      frameId: rawTab.mainFrame.id,
      message: 'Proceed?',
      type: 'confirm',
      hasBrowserHandler: false,
    },
    rawTab.session.id,
  );
  const withNative = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      snapshot: true,
      snapshotRoot: 'activeDialog',
    }),
  );
  assert.equal(withNative.dialog?.type, 'confirm');
  assert.equal(withNative.snapshotError, undefined);
});

test('v0.3.2 browser_act preferred-frame propagation and browser_wait subframe description', async (t) => {
  const f = await agentFixture(t);
  const tools = (await f.client.listTools()).tools;
  const waitTool = tools.find((item) => item.name === 'browser_wait');
  assert.match(String(waitTool?.description ?? ''), /condition\.frameId/);

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mainFrameId = tab.mainFrame.id;
  const childFrameId = 'child-frame-2';
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childFrameId, parentFrameId: mainFrameId },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    {
      frame: fakeFrame(childFrameId, 'l2', 'https://child.example/', mainFrameId),
      type: 'Navigation',
    },
    tab.session.id,
  );
  // Flush frame events through the CDP WebSocket before aliasing/snapshotting the child frame.
  await tab.cdp.send('Browser.getVersion');

  const mainAlias = f.session.frameAlias(mainFrameId);
  const childAlias = f.session.frameAlias(childFrameId);

  mockSnapshotSurface(f.chrome, (frameId) =>
    frameId === childFrameId
      ? [
          {
            nodeId: 'c-root',
            role: { type: 'role', value: 'RootWebArea' },
            ignored: false,
            childIds: ['c-btn'],
          },
          {
            nodeId: 'c-btn',
            parentId: 'c-root',
            role: { type: 'role', value: 'button' },
            ignored: false,
            name: { type: 'computedString', value: 'Child Button' },
            backendDOMNodeId: 501,
            childIds: [],
          },
        ]
      : [
          {
            nodeId: 'm-root',
            role: { type: 'role', value: 'RootWebArea' },
            ignored: false,
            childIds: ['m-btn'],
          },
          {
            nodeId: 'm-btn',
            parentId: 'm-root',
            role: { type: 'role', value: 'button' },
            ignored: false,
            name: { type: 'computedString', value: 'Main Button' },
            backendDOMNodeId: 401,
            childIds: [],
          },
        ],
  );
  f.chrome.handle('Page.bringToFront', () => undefined);
  f.chrome.handle('Input.dispatchMouseEvent', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String(params?.expression ?? '');
    if (expr.includes('readyState')) return { result: { type: 'string', value: 'complete' } };
    return { result: { type: 'object', value: { visible: true, focused: true } } };
  });
  f.chrome.handle('DOM.scrollIntoViewIfNeeded', () => undefined);
  f.chrome.handle('DOM.getNodeForLocation', () => ({ backendNodeId: 501, frameId: childFrameId }));
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [10, 10, 110, 10, 110, 40, 10, 40],
      padding: [10, 10, 110, 10, 110, 40, 10, 40],
      border: [10, 10, 110, 10, 110, 40, 10, 40],
      margin: [10, 10, 110, 10, 110, 40, 10, 40],
      width: 100,
      height: 30,
    },
  }));
  f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 99 }));
  f.chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 110, 10, 110, 40, 10, 40]],
  }));
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'elem-obj-1' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (fn.includes('scrollContainer') || fn.includes('viewportClip')) {
      return {
        result: {
          type: 'object',
          value: {
            inViewport: true,
            viewportClip: { x: 0, y: 0, width: 600, height: 400 },
            containerViewportClip: { x: 0, y: 0, width: 600, height: 400 },
            projectedAncestors: 0,
            scrollContainer: { isDocument: true, canScrollX: false, canScrollY: false },
          },
        },
      };
    }
    return {
      result: {
        type: 'object',
        value: { ok: true, x: 50, y: 25, width: 100, height: 30, visible: true },
      },
    };
  });

  const childSnapRes = await f.tool('browser_snapshot', {
    tabId,
    frameId: childAlias,
    mode: 'interactive',
  });
  assert.equal(childSnapRes.isError, undefined, JSON.stringify(childSnapRes.content));
  const childSnap = reported(childSnapRes);
  const childBtnRef = childSnap.nodes[0].ref as string;
  t.mock.method(Element.prototype, 'hover', async () => ({ x: 50, y: 25 }));

  // 1. Subframe hover + trailing wait(ms) MUST retain childAlias!
  const hoverPlusWaitRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'hover', ref: childBtnRef },
      { action: 'wait', ms: 1 },
    ],
    snapshot: true,
    snapshotMode: 'interactive',
  });
  assert.equal(hoverPlusWaitRes.isError, undefined, JSON.stringify(hoverPlusWaitRes.content));
  const hoverPlusWait = reported(hoverPlusWaitRes);
  assert.equal(hoverPlusWait.snapshot?.frameId, childAlias);

  // 2. Subframe hover + click_at(coords) MUST explicitly reset to main frame!
  const hoverPlusClickAtRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'hover', ref: childBtnRef },
      { action: 'click_at', x: 20, y: 20 },
    ],
    snapshot: true,
    snapshotMode: 'interactive',
  });
  assert.equal(hoverPlusClickAtRes.isError, undefined, JSON.stringify(hoverPlusClickAtRes.content));
  const hoverPlusClickAt = reported(hoverPlusClickAtRes);
  assert.equal(hoverPlusClickAt.snapshot?.frameId, mainAlias);

  // 3. Conditional wait targeting childFrame sets preferredFrame to childAlias!
  const waitInChildRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', frameId: childAlias, loadState: 'complete' }],
    snapshot: true,
    snapshotMode: 'interactive',
  });
  assert.equal(waitInChildRes.isError, undefined, JSON.stringify(waitInChildRes.content));
  const waitInChild = reported(waitInChildRes);
  assert.equal(waitInChild.snapshot?.frameId, childAlias);
});

test('v0.3.2 background:true tab open preserves frontTab & lastActiveTabId, rejects non-open, and CLI flags merge order-independently', async (t) => {
  const f = await agentFixture(t);
  f.chrome.handle('Page.bringToFront', () => undefined);

  // Open foreground tab t1 and bring it to front.
  const t1 = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawT1 = f.session.tab(t1.tabId);
  await rawT1.bringToFront();
  assert.equal(rawT1.browser.frontTab, rawT1);

  // Open background tab t2 -> sends background:true, keeps frontTab === rawT1, keeps lastActiveTabId === t1!
  const t2 = reported(await f.tool('browser_navigate', { action: 'open', background: true }));
  assert.notEqual(t2.tabId, t1.tabId);
  const createCalls = f.chrome.commands.filter((m) => m.method === 'Target.createTarget');
  assert.equal(
    (createCalls.at(-1)?.params as Record<string, unknown> | undefined)?.background,
    true,
  );
  assert.equal(rawT1.browser.frontTab, rawT1, 'background tab open must not clear frontTab');

  // Verify omitted tabId still resolves to foreground t1 (not background t2).
  const resolved = await f.session.resolveTab(undefined);
  assert.equal(f.session.tabAlias(resolved.id), t1.tabId);

  // background on goto is rejected cleanly.
  const badBg = await f.tool('browser_navigate', {
    action: 'goto',
    tabId: t1.tabId,
    url: 'https://example.com',
    background: true,
  });
  assert.equal(badBg.isError, true);
  assert.match(String(reported(badBg).message ?? ''), /only supported with action="open"/);

  // browser_tabs compact vs verbose.
  const compactTabs = reported(await f.tool('browser_tabs'));
  assert.equal(compactTabs.tabs[0].inputPolicy, undefined);
  assert.equal(compactTabs.tabs[0].lastInput, undefined);
  const verboseTabs = reported(await f.tool('browser_tabs', { verbose: true }));
  assert.ok(verboseTabs.tabs[0].inputPolicy);

  // CLI flag merge order independence (--input-mode + --input-activate-tab).
  const orderA = parseServerArgs(['--input-mode', 'human', '--input-activate-tab', 'never']);
  const orderB = parseServerArgs(['--input-activate-tab', 'never', '--input-mode', 'human']);
  assert.deepEqual(orderA.browser.inputPolicy, { mode: 'human', activateTab: 'never' });
  assert.deepEqual(orderB.browser.inputPolicy, { mode: 'human', activateTab: 'never' });
  assert.throws(() => parseServerArgs(['--input-activate-tab', 'always']), TypeError);

  // CLI thin-client end-to-end dispatch over real local socket server for open --background and tabs --verbose.
  const cliToken = 'c'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [cliToken]: 'v032' },
    manager: f.manager,
  });
  t.after(() => socketServer.close());
  const existingLeaseId = f.manager.list('v032')[0]!.id;
  const conn = { path: socketServer.path, token: cliToken, leaseId: existingLeaseId };
  const cliOpen = await runCliSubcommand(['open', '--background', '--json'], conn);
  assert.equal(cliOpen.exitCode, 0, cliOpen.stderr);
  assert.equal(
    (
      f.chrome.commands.filter((m) => m.method === 'Target.createTarget').at(-1)?.params as
        Record<string, unknown> | undefined
    )?.background,
    true,
  );
  const cliTabsDefault = await runCliSubcommand(['tabs', '--json'], conn);
  assert.equal(cliTabsDefault.exitCode, 0, cliTabsDefault.stderr);
  assert.equal((cliTabsDefault.data as any).tabs[0].inputPolicy, undefined);
  const cliTabsVerbose = await runCliSubcommand(['tabs', '--verbose', '--json'], conn);
  assert.equal(cliTabsVerbose.exitCode, 0, cliTabsVerbose.stderr);
  assert.ok((cliTabsVerbose.data as any).tabs[0].inputPolicy);
});

test('v0.3.2 snapshot folds multiple about:blank frames with compact short IDs while keeping single blank frame and structured frames intact', () => {
  const base: Snapshot = {
    tabId: 't1',
    url: 'https://app.example/',
    frameId: 'f1',
    generation: 1,
    dialog: null,
    viewport: { width: 1280, height: 800 },
    frames: [
      { frameId: 'f1', parentId: null, url: 'https://app.example/', generation: 1 },
      { frameId: 'f2', parentId: 'f1', url: 'https://app.example/form', generation: 1 },
      { frameId: 'f3', parentId: 'f1', url: 'about:blank', generation: 1 },
      { frameId: 'f4', parentId: 'f1', url: 'about:blank', generation: 1 },
      { frameId: 'f5', parentId: 'f1', url: 'https://app.example/robot', generation: 1 },
      ...Array.from({ length: 12 }, (_, i) => ({
        frameId: `f${6 + i}`,
        parentId: 'f1',
        url: 'about:blank',
        generation: 1,
      })),
    ],
    nodes: [],
    offset: 0,
    truncated: false,
    nextOffset: null,
    totalNodes: 0,
    capped: false,
  };

  const rendered = renderSnapshot(base);
  assert.ok(
    rendered.includes(
      'Other frames (snapshot with frameId): f2 https://app.example/form; f5 https://app.example/robot; about:blank × 14 [f3,f4,f6-f17]',
    ),
    rendered,
  );
  // Single about:blank frame stays concise without "× 1".
  const singleBlank = renderSnapshot({
    ...base,
    frames: [
      { frameId: 'f1', parentId: null, url: 'https://app.example/', generation: 1 },
      { frameId: 'f3', parentId: 'f1', url: 'about:blank', generation: 1 },
    ],
  });
  assert.ok(
    singleBlank.includes('Other frames (snapshot with frameId): f3 about:blank'),
    singleBlank,
  );
});

test('v0.3.2 HTTP expired session vs auth error wording and NavigationWatcher zero-CDP networkidle timeout milestones', async (t) => {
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

test('v0.3.2 saveAs streaming works with world="main" + element ref (zero globalThis writes) and inline small binary skips chunk loop', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-main-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await agentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String(params?.expression ?? '');
    if (expr.includes('document')) {
      return { result: { type: 'object', objectId: '1.1.1' } };
    }
    return { result: { type: 'object', objectId: 'small-bin-obj' } };
  });
  f.chrome.handle('DOM.describeNode', () => ({
    node: {
      nodeId: 77,
      backendNodeId: 77,
      nodeType: 1,
      nodeName: 'DIV',
      localName: 'div',
      nodeValue: '',
    },
  }));
  f.chrome.handle('DOM.requestNode', () => ({ nodeId: 77 }));
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: '1.2.3' },
  }));
  f.chrome.handle('Runtime.releaseObject', () => undefined);
  f.chrome.handle('Runtime.releaseObjectGroup', () => undefined);

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 77, tab.mainFrame.generation, tab.session),
    { role: 'generic', name: 'host' },
  );

  const chunkData = Buffer.from('hello-streamed-main-world-bytes-1234567890');
  const expectedSha = createHash('sha256').update(chunkData).digest('hex');
  let mainCalls = 0;
  let chunkCalls = 0;
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (fn.includes('rawArg')) {
      mainCalls++;
      assert.equal(params?.returnByValue, false, 'main+ref saveAs must return RemoteObject');
      assert.ok(!fn.includes('globalThis['), 'main world must not write to globalThis');
      return { result: { type: 'object', objectId: 'main-stream-res' } };
    }
    if (fn.includes("this.type === 'stream'")) {
      if (params?.objectId === 'small-bin-obj') {
        return {
          result: {
            type: 'object',
            value: {
              type: 'binary',
              base64: Buffer.from('tiny-inline').toString('base64'),
              mediaType: 'text/plain',
            },
          },
        };
      }
      return {
        result: {
          type: 'object',
          value: { type: 'stream', kind: 'buffer', size: chunkData.byteLength, mediaType: '' },
        },
      };
    }
    if (fn.includes('this.data.slice')) {
      chunkCalls++;
      const start = Number((params?.arguments as Array<{ value: number }>)[0]?.value ?? 0);
      const end = Number((params?.arguments as Array<{ value: number }>)[1]?.value ?? 0);
      return {
        result: { type: 'string', value: chunkData.subarray(start, end).toString('base64') },
      };
    }
    if (fn.includes('isConnected')) {
      return { result: { type: 'boolean', value: true } };
    }
    return { result: { type: 'object', objectId: '1.2.9' } };
  });

  // 1. world="main" + ref + saveAs streams via objectGroup without touching globalThis.
  const mainSaved = await f.tool('browser_evaluate', {
    tabId,
    ref: elRef,
    world: 'main',
    script: 'return new Uint8Array([1,2,3]);',
    saveAs: { name: 'main-bin.bin' },
  });
  assert.equal(mainSaved.isError, undefined, JSON.stringify(mainSaved.content));
  assert.equal(mainCalls, 1);
  assert.equal(chunkCalls, 1);
  assert.equal(reported(mainSaved).sha256, expectedSha);
  assert.equal(reported(mainSaved).sizeBytes, chunkData.byteLength);

  // 2. Small inline binary returned inside RemoteObject skips chunk loop completely (0 new chunkCalls).
  const smallSaved = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob(["tiny-inline"]);',
    saveAs: { name: 'tiny.txt' },
  });
  assert.equal(smallSaved.isError, undefined, JSON.stringify(smallSaved.content));
  assert.equal(chunkCalls, 1, 'small inline binary must not enter chunk loop');
  assert.equal(await readFile(join(dlDir, 'tiny.txt'), 'utf8'), 'tiny-inline');
});

test('v0.3.2 audit P1-1/P1-2/P1-3/P2-1: metadata timeout, pre-commit abort/nav, 12 MiB threshold, mutable ArrayBuffer snapshot, and temp-file ownership', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-audit-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await agentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  const released: string[] = [];
  f.chrome.handle('Runtime.releaseObject', (params) => {
    if (typeof params?.objectId === 'string') released.push(params.objectId);
    return undefined;
  });

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const handles = new Map<string, unknown>();
  let nextHandle = 0;
  let sharedMutable: Uint8Array | undefined;
  let failMetaTimeout = false;
  let onLastChunk: (() => void) | undefined;

  f.chrome.handle('Runtime.evaluate', async (params) => {
    const expr = String(params?.expression ?? '');
    const ctx = vm.createContext({
      Blob,
      Uint8Array,
      ArrayBuffer,
      btoa,
      Buffer,
      RangeError,
      TypeError,
      JSON,
      String,
      Number,
      Math,
      setShared: (u: Uint8Array) => {
        sharedMutable = u;
      },
    });
    const val = await vm.runInContext(expr, ctx);
    const id = `vm-h-${++nextHandle}`;
    handles.set(id, val);
    return { result: { type: 'object', objectId: id } };
  });

  f.chrome.handle('Runtime.callFunctionOn', async (params) => {
    const obj = handles.get(String(params?.objectId ?? ''));
    const fnSrc = String(params?.functionDeclaration ?? '');
    if (fnSrc.includes("this.type === 'stream'")) {
      if (failMetaTimeout) {
        await new Promise((r) => setTimeout(r, 300));
      }
      const fn = vm.runInNewContext(`(${fnSrc})`, { Blob, Uint8Array, ArrayBuffer, btoa });
      const res = await fn.call(obj);
      return { result: { type: 'object', value: res } };
    }
    const args = ((params?.arguments as Array<{ value: unknown }>) ?? []).map((a) => a.value);
    const fn = vm.runInNewContext(`(${fnSrc})`, { Blob, Uint8Array, ArrayBuffer, btoa });
    const res = await fn.call(obj, ...args);
    if (sharedMutable && args[0] === 0) {
      sharedMutable.fill(6);
    }
    const totalSize = (obj as { size?: number } | undefined)?.size ?? 0;
    if (onLastChunk && Number(args[1]) === totalSize) {
      onLastChunk();
    }
    return { result: { type: 'string', value: res } };
  });

  // 1. Exact 12 MiB stays inline (0 chunk reads).
  const callsBefore12 = f.chrome.commands.filter(
    (c) => c.method === 'Runtime.callFunctionOn',
  ).length;
  const exact12 = await f.tool('browser_evaluate', {
    tabId,
    script: `const u = new Uint8Array(${MAX_ARTIFACT_BYTES}); u.fill(5); return u;`,
    saveAs: { name: 'exact12.bin' },
  });
  assert.equal(exact12.isError, undefined, JSON.stringify(exact12.content));
  assert.equal(reported(exact12).sizeBytes, MAX_ARTIFACT_BYTES);
  const callsFor12 =
    f.chrome.commands.filter((c) => c.method === 'Runtime.callFunctionOn').length - callsBefore12;
  assert.equal(callsFor12, 1, 'exact 12 MiB must use single unwrap call and 0 chunk calls');

  // 2. P1-3: 12 MiB + 1 B mutable offset Uint8Array mutated after chunk 1 MUST still save immutable all-5 snapshot!
  sharedMutable = undefined;
  const over12 = MAX_ARTIFACT_BYTES + 1;
  const mutableRes = await f.tool('browser_evaluate', {
    tabId,
    script: `const raw = new Uint8Array(${over12} + 16); raw.fill(9); const view = new Uint8Array(raw.buffer, 8, ${over12}); view.fill(5); setShared(view); return view;`,
    saveAs: { name: 'mutable.bin' },
  });
  assert.equal(mutableRes.isError, undefined, JSON.stringify(mutableRes.content));
  assert.equal(reported(mutableRes).sizeBytes, over12);
  const savedBuf = await readFile(join(dlDir, 'mutable.bin'));
  assert.equal(savedBuf[0], 5);
  assert.equal(savedBuf[savedBuf.length - 1], 5, 'tail byte must stay 5 despite page mutation');

  // 3. P1-1: Metadata read timeout after script already ran MUST report failedPhase="save", scriptCompleted=true, retryable=false.
  failMetaTimeout = true;
  const metaErr = await f.tool('browser_evaluate', {
    tabId,
    script: 'return { ok: true };',
    saveAs: { name: 'meta-fail.json' },
    timeout: 80,
  });
  failMetaTimeout = false;
  assert.equal(metaErr.isError, true);
  assert.equal(reported(metaErr).failedPhase, 'save');
  assert.equal(reported(metaErr).scriptCompleted, true);
  assert.equal(reported(metaErr).retryable, false);

  // 4. P1-2: Navigation during final chunk MUST NOT overwrite pre-existing target file!
  const targetPath = join(dlDir, 'protected.bin');
  await writeFile(targetPath, 'original', 'utf8');
  onLastChunk = () => {
    f.session.tab(tabId).mainFrame.invalidate();
  };
  const navAtEnd = await f.tool('browser_evaluate', {
    tabId,
    script: `const u = new Uint8Array(${over12}); u.fill(7); return new Blob([u]);`,
    saveAs: { name: 'protected.bin', overwrite: true },
  });
  onLastChunk = undefined;
  assert.equal(navAtEnd.isError, true);
  assert.equal(reported(navAtEnd).failedPhase, 'save');
  assert.equal(reported(navAtEnd).scriptCompleted, true);
  assert.equal(reported(navAtEnd).retryable, false);
  assert.equal(
    await readFile(targetPath, 'utf8'),
    'original',
    'original file must remain untouched',
  );

  // 5. P1-2 (direct saveArtifactStream): assertCurrent throwing before rename/link preserves existing file and leaves zero temp files.
  let throwOnCommit = false;
  await assert.rejects(
    saveArtifactStream(
      dlDir,
      false,
      { name: 'protected.bin', overwrite: true },
      { size: 4 },
      async (writeChunk) => {
        await writeChunk(Buffer.from('XXXX'));
        throwOnCommit = true;
      },
      MAX_STREAM_ARTIFACT_BYTES,
      () => {
        if (throwOnCommit) throw new Error('aborted before commit');
      },
    ),
    /aborted before commit/,
  );
  assert.equal(await readFile(targetPath, 'utf8'), 'original');
  const leftoverTmps = (await readdir(dlDir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmps, []);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(released.length >= 3);
});

test('v0.3.2 audit P1-4/P2-2/P2-3: activeDialog identity race, main-frame conditional wait, and concurrent foreign blank page', async (t) => {
  // 1. P1-4: Dialog A degrades to region, is replaced by Dialog B, OR matches without a ref then B appears.
  for (const mutation of ['degrade-to-region', 'replace-with-B', 'no-ref-then-B'] as const) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    let axReads = 0;
    mockSnapshotSurface(f.chrome, () => {
      axReads++;
      if (axReads === 1) {
        return [
          {
            nodeId: 'root',
            role: { type: 'role', value: 'RootWebArea' },
            ignored: false,
            childIds: ['dlgA'],
          },
          {
            nodeId: 'dlgA',
            parentId: 'root',
            role: { type: 'role', value: 'dialog' },
            ignored: false,
            name: { type: 'computedString', value: 'Dialog A' },
            ...(mutation === 'no-ref-then-B' ? {} : { backendDOMNodeId: 201 }),
            childIds: ['btnA'],
          },
          {
            nodeId: 'btnA',
            parentId: 'dlgA',
            role: { type: 'role', value: 'button' },
            ignored: false,
            name: { type: 'computedString', value: 'Old A Button' },
            backendDOMNodeId: 202,
            childIds: [],
          },
        ];
      }
      return [
        {
          nodeId: 'root',
          role: { type: 'role', value: 'RootWebArea' },
          ignored: false,
          childIds: mutation === 'degrade-to-region' ? ['dlgA'] : ['dlgA', 'dlgB'],
        },
        {
          nodeId: 'dlgA',
          parentId: 'root',
          role: { type: 'role', value: 'region' },
          ignored: false,
          name: { type: 'computedString', value: 'Dialog A' },
          backendDOMNodeId: 201,
          childIds: ['btnA'],
        },
        {
          nodeId: 'btnA',
          parentId: 'dlgA',
          role: { type: 'role', value: 'button' },
          ignored: false,
          name: { type: 'computedString', value: 'Old A Button' },
          backendDOMNodeId: 202,
          childIds: [],
        },
        ...(mutation !== 'degrade-to-region'
          ? ([
              {
                nodeId: 'dlgB',
                parentId: 'root',
                role: { type: 'role', value: 'dialog' },
                ignored: false,
                name: { type: 'computedString', value: 'Dialog B' },
                backendDOMNodeId: 301,
                childIds: ['btnB'],
              },
              {
                nodeId: 'btnB',
                parentId: 'dlgB',
                role: { type: 'role', value: 'button' },
                ignored: false,
                name: { type: 'computedString', value: 'New B Button' },
                backendDOMNodeId: 302,
                childIds: [],
              },
            ] satisfies Protocol.Accessibility.AXNode[])
          : []),
      ];
    });

    const res = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'wait', ms: 1 }],
        expect: { modal: true },
        snapshot: true,
        snapshotRoot: 'activeDialog',
      }),
    );
    assert.equal(res.expectation, 'met');
    assert.equal(res.snapshot, undefined, `${mutation} must not return stale/mixed modal nodes`);
    if (mutation === 'no-ref-then-B') {
      assert.equal(
        axReads,
        1,
        'must not re-probe a different modal when expect matched without ref',
      );
      assert.match(String(res.snapshotError ?? ''), /matched without a DOM ref/);
    } else {
      assert.equal(axReads, 2, 'must detect identity mismatch in the same 2nd AX capture');
      assert.match(String(res.snapshotError ?? ''), /Active modal dialog changed or closed/);
    }
  }

  // 2. P2-2: Subframe hover followed by main-frame conditional wait (without frameId) returns to f1.
  {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const mainId = tab.mainFrame.id;
    const childId = 'p2-2-child';
    f.chrome.emit(
      'Page.frameAttached',
      { frameId: childId, parentFrameId: mainId },
      tab.session.id,
    );
    f.chrome.emit(
      'Page.frameNavigated',
      { frame: fakeFrame(childId, 'l2', 'https://child.test/form', mainId), type: 'Navigation' },
      tab.session.id,
    );
    await tab.cdp.send('Browser.getVersion');
    const mainAlias = f.session.frameAlias(mainId);
    const childAlias = f.session.frameAlias(childId);
    mockSnapshotSurface(f.chrome, (frameId) => [
      {
        nodeId: 'r',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: ['b'],
      },
      {
        nodeId: 'b',
        parentId: 'r',
        role: { type: 'role', value: 'button' },
        ignored: false,
        name: { type: 'computedString', value: frameId === childId ? 'Child' : 'Main' },
        backendDOMNodeId: frameId === childId ? 601 : 602,
        childIds: [],
      },
    ]);
    const childSnap = reported(
      await f.tool('browser_snapshot', { tabId, frameId: childAlias, mode: 'interactive' }),
    );
    t.mock.method(Element.prototype, 'hover', async () => ({ x: 10, y: 10 }));
    const res = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [
          { action: 'hover', ref: childSnap.nodes[0].ref },
          { action: 'wait', url: 'about:blank' },
        ],
        snapshot: true,
        snapshotMode: 'interactive',
      }),
    );
    assert.equal(
      res.snapshot?.frameId,
      mainAlias,
      'main-frame conditional wait must reset to main frame',
    );
  }

  // 3. P2-3: Concurrent foreign blank target during background:true create invalidates frontTab cache.
  {
    const chrome = await ScriptedChrome.start();
    t.after(() => chrome.close());
    await using browser = await chrome.connect();
    chrome.handle('Page.bringToFront', () => undefined);
    const initial = browser.tabs[0] ?? (await browser.newTab());
    await initial.bringToFront();
    assert.equal(browser.frontTab, initial);

    chrome.handle('Target.createTarget', () => {
      chrome.addPage({ url: 'about:blank' });
      return { targetId: chrome.addPage({ url: 'about:blank' }) };
    });
    await browser.newTab('about:blank', browser.defaultContext, { background: true });
    await browser.cdp.send('Browser.getVersion');
    assert.equal(
      browser.frontTab,
      undefined,
      'foreign blank target created concurrently must invalidate frontTab cache',
    );
  }
});
