import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Element } from '../../src/dom/element.ts';
import { encodePng } from '../../src/runtime/png.ts';
import { classifyClickObservedChange } from '../../src/runtime/steps/index.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import {
  diffSnapshots,
  renderSnapshot,
  renderSnapshotDiff,
  sliceWithFocus,
  type Snapshot,
  type SnapshotLandmark,
  type SnapshotNode,
} from '../../src/runtime/snapshot/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  createAgentFixture,
  createLaunchedMcpFixture,
  makeAxButton,
  makeLayoutSnapshot,
  mkDomNode,
  mkNav,
  mockSimpleDomSurface,
  mockSnapshotSurface,
  reported,
  textOf,
  tick,
} from '../fixtures/mcp-scripted.ts';

const launchedFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(t, options);
const bareAgentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options, { preRegisterDefaults: false });
const agentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options);
const replyText = textOf;

function makeNode(index: number, overrides: Partial<SnapshotNode> = {}): SnapshotNode {
  return {
    ref: `e${index}`,
    role: 'button',
    name: `Row ${index}`,
    depth: 1,
    states: {},
    box: null,
    ...overrides,
  };
}

test('sliceWithFocus pins trailing dialog ahead of footer while keeping unbroken nextOffset', () => {
  const entries = Array.from({ length: 60 }, (_, i) => ({
    id: i,
    inDialog: i >= 55 && i <= 58,
    inFooter: i === 59,
  }));
  const sliced = sliceWithFocus(entries, 0, 20, true);
  assert.equal(sliced.page.length, 20);
  assert.equal(sliced.pinnedTailStart, 15);
  assert.equal(sliced.nextOffset, 15);
  assert.equal(sliced.omittedBeforeTail, 40);
  assert.deepEqual(
    sliced.page.slice(15).map((e) => e.id),
    [55, 56, 57, 58, 59],
  );
  // Explicit offset pagination remains contiguous so omitted rows (e.g. row 47) stay addressable.
  const row47Page = sliceWithFocus(entries, 40, 20, true);
  assert.equal(row47Page.pinnedTailStart, undefined);
  assert.equal(row47Page.page[7]?.id, 47);

  // Pages with no trailing dialog/footer stay untouched.
  const plain = sliceWithFocus(
    entries.map((e): { id: number; inDialog?: boolean; inFooter?: boolean } => ({ id: e.id })),
    0,
    20,
    true,
  );
  assert.equal(plain.pinnedTailStart, undefined);
  assert.equal(plain.nextOffset, 20);
  assert.equal(plain.page.at(-1)?.id, 19);
});

test('renderSnapshot and renderSnapshotDiff surface activeDialog, gap marker, and scroll summary', () => {
  const activeDialog: SnapshotLandmark = { ref: 'e55', role: 'dialog', name: 'Confirm approval' };
  const base: Snapshot = {
    tabId: 't1',
    url: 'https://example.test/approvals',
    title: 'Approvals',
    dialog: null,
    activeDialog,
    frames: [{ frameId: 'f1', url: 'https://example.test/approvals' }],
    frameId: 'f1',
    generation: 1,
    viewport: { width: 1280, height: 720 },
    scroll: { x: 0, y: 360, width: 1280, height: 1440 },
    pinnedTailStart: 1,
    omittedBeforeTail: 40,
    nodes: [makeNode(1), makeNode(55, { role: 'dialog', name: 'Confirm approval' })],
    offset: 0,
    truncated: true,
    nextOffset: 1,
    totalNodes: 42,
    capped: false,
  };
  const rendered = renderSnapshot(base);
  assert.match(rendered, /\[1 of 42 nodes \(\+1 pinned\); continue with offset=1\]/);
  for (const offset of [42, 43]) {
    const empty = { ...base, nodes: [], offset, nextOffset: null };
    assert.match(renderSnapshot(empty), new RegExp(`offset=${offset} .*retry with offset=0`));
    assert.doesNotMatch(renderSnapshot({ ...empty, totalNodes: 0 }), /retry with offset/);
    assert.match(renderSnapshot({ ...empty, capped: true }), /snapshot a root element/);
  }
  assert.match(
    rendered,
    /Active dialog: dialog "Confirm approval" \[e55\] \(snapshot with root="e55" to scope\)/,
  );
  assert.match(
    rendered,
    /\[\.\.\.40 total omitted nodes; pinned dialog\/footer below — continue with offset=1\]/,
  );

  const next: Snapshot = {
    ...base,
    nodes: [...base.nodes, makeNode(56, { name: 'Approve' })],
  };
  const diff = diffSnapshots(base, next);
  assert.deepEqual(diff.activeDialog, activeDialog);
  assert.equal(diff.totalNodes, 42);
  assert.equal(diff.truncated, true);
  assert.equal(diff.nextOffset, 1);
  assert.equal(diff.reordered, undefined);
  const diffText = renderSnapshotDiff(diff);
  assert.match(diffText, /Scroll y=360\/1440 \(50%\)/);
  assert.match(diffText, /Active dialog: dialog "Confirm approval" \[e55\]/);
  assert.match(diffText, /\[1 of 42 nodes \(\+2 pinned\); continue with offset=1\]/);

  const reordered = diffSnapshots(
    { ...base, nodes: [makeNode(1), makeNode(2)] },
    { ...base, nodes: [makeNode(2), makeNode(1)] },
  );
  assert.equal(reordered.reordered, true);
  assert.match(renderSnapshotDiff(reordered), /, reordered/);

  const structural = diffSnapshots(
    { ...base, nodes: [makeNode(1, { depth: 1, childFrameId: 'f1' })] },
    { ...base, nodes: [makeNode(1, { depth: 3, childFrameId: 'f2' })] },
  );
  assert.deepEqual(structural.changed[0]?.changes, ['depth:1->3', 'frame']);
});

test('browser_snapshot interactive -> mode="diff" reuses cached baseline and prefers focused modal activeDialog', async () => {
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({
    connect: { endpoint: chrome.endpoint },
  });
  const lease = manager.create('audit');
  const server = createBrowserMcpServer({}, { manager, principal: 'audit', leaseId: lease.id });
  const client = new Client(
    { name: 'audit-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'RootWebArea' },
          childIds: ['2', '4'],
        },
        {
          nodeId: '2',
          ignored: false,
          parentId: '1',
          backendDOMNodeId: 20,
          role: { type: 'role', value: 'dialog' },
          name: { type: 'computedString', value: 'Approve payment' },
          properties: [{ name: 'modal', value: { type: 'boolean', value: true } }],
          childIds: ['3'],
        },
        {
          nodeId: '3',
          ignored: false,
          parentId: '2',
          backendDOMNodeId: 21,
          role: { type: 'role', value: 'button' },
          name: { type: 'computedString', value: 'Confirm' },
          properties: [{ name: 'focused', value: { type: 'boolean', value: true } }],
        },
        {
          nodeId: '4',
          ignored: false,
          parentId: '1',
          backendDOMNodeId: 22,
          role: { type: 'role', value: 'dialog' },
          name: { type: 'computedString', value: 'Background drawer' },
          properties: [],
        },
      ],
    }));
    chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
          cssContentSize: { width: 1280, height: 720, x: 0, y: 0 },
        }) as unknown as Protocol.Page.GetLayoutMetricsResponse,
    );
    const opened = (await client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open' },
    })) as CallToolResult;
    const tabId = (opened.structuredContent as { tabId: string }).tabId;
    const first = (await client.callTool({
      name: 'browser_snapshot',
      arguments: { tabId, mode: 'interactive' },
    })) as CallToolResult;
    const firstData = first.structuredContent as { activeDialog?: SnapshotLandmark };
    assert.equal(firstData.activeDialog?.name, 'Approve payment');

    const second = (await client.callTool({
      name: 'browser_snapshot',
      arguments: { tabId, mode: 'diff' },
    })) as CallToolResult;
    const secondData = second.structuredContent as { diff?: { activeDialog?: SnapshotLandmark } };
    assert.ok(
      secondData.diff,
      'mode="diff" after mode="interactive" must return an incremental diff',
    );
    assert.equal(secondData.diff.activeDialog?.name, 'Approve payment');
  } finally {
    await client.close();
    await server.close();
    await manager.close();
    await chrome.close();
  }
});

test('MCP resource snapshots and marked screenshots do not clobber the diff baseline', async (t) => {
  const f = await launchedFixture(t);
  let label = 'Save';
  let childLabel = 'Child Save';
  const opened = reported(await f.tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = f.session.tab(tabId);
  const childFrameId = 'child-marks-frame';
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childFrameId, parentFrameId: tab.mainFrame.id },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    {
      type: 'Navigation',
      frame: {
        id: childFrameId,
        parentId: tab.mainFrame.id,
        loaderId: 'child-loader',
        url: 'https://child.test/',
        domainAndRegistry: '',
        securityOrigin: 'https://child.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
    },
    tab.session.id,
  );
  await f.browser.cdp.send('Browser.getVersion');
  const childAlias = f.session.frameAlias(childFrameId);

  f.chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes:
      params?.frameId === childFrameId
        ? [
            {
              nodeId: 'croot',
              ignored: false,
              role: { type: 'role', value: 'RootWebArea' },
              childIds: ['cb1'],
            },
            makeAxButton('cb1', 201, childLabel),
          ]
        : [
            {
              nodeId: 'root',
              ignored: false,
              role: { type: 'role', value: 'RootWebArea' },
              childIds: ['b1'],
            },
            makeAxButton('b1', 101, label),
          ],
  }));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([tab.mainFrame.id, childFrameId], [[101], [201]]),
  );
  f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 99 }));
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [100, 100, 300, 100, 300, 200, 100, 200],
      padding: [],
      border: [],
      margin: [],
      width: 200,
      height: 100,
    },
  }));
  const tinyPng = encodePng({ width: 200, height: 100, data: new Uint8Array(200 * 100 * 4) });
  f.chrome.handle('Page.captureScreenshot', () => ({ data: tinyPng.toString('base64') }));

  // 1. Resource read must not advance interactive diff baseline.
  const initial = reported(await f.tool('browser_snapshot', { tabId, mode: 'interactive' }));
  assert.equal(initial.nodes[0].name, 'Save');

  label = 'Edited';
  const resSnap = await f.client.readResource({ uri: `browser://tabs/${tabId}/snapshot` });
  assert.match((resSnap.contents[0] as { text: string }).text, /Edited/);

  const diffAfterResource = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' }));
  assert.ok(diffAfterResource.diff, 'diff should still compare against pre-resource baseline');
  assert.equal(diffAfterResource.diff.changed.length, 1);
  assert.equal(diffAfterResource.diff.changed[0].node.name, 'Edited');

  // 2. Marked screenshot (`marks: "all"`, `includeFrames: true`) must not advance main or child-frame diff baselines.
  const vpInitial = reported(
    await f.tool('browser_snapshot', {
      tabId,
      mode: 'viewport',
      limit: 500,
      includeBoxes: true,
    }),
  );
  assert.equal(
    vpInitial.nodes.some((n: { name: string }) => n.name === 'Edited'),
    true,
  );
  const childInitial = reported(
    await f.tool('browser_snapshot', {
      tabId,
      frameId: childAlias,
      mode: 'viewport',
      limit: 499,
      includeBoxes: true,
    }),
  );
  assert.equal(
    childInitial.nodes.some((n: { name: string }) => n.name === 'Child Save'),
    true,
  );

  label = 'Published';
  childLabel = 'Child Published';
  const shot = await f.tool('browser_screenshot', {
    tabId,
    marks: 'all',
    includeFrames: true,
  });
  assert.equal(shot.isError, undefined);
  assert.equal(
    reported(shot).marks.some((m: { name: string }) => m.name === 'Published'),
    true,
  );
  assert.equal(
    reported(shot).marks.some((m: { name: string }) => m.name === 'Child Published'),
    true,
  );

  // Verify both public MCP explicit `since` baseline and internal `lastSnapshots` baseline stay intact after marks screenshot.
  const mcpDiffAfterMarks = reported(
    await f.tool('browser_snapshot', {
      tabId,
      mode: 'viewport',
      since: vpInitial.snapshotId,
      includeBoxes: true,
      limit: 500,
    }),
  );
  assert.ok(
    mcpDiffAfterMarks.diff,
    'MCP browser_snapshot(since) should still diff against pre-marks baseline',
  );
  assert.equal(mcpDiffAfterMarks.diff.changed.length, 1);
  assert.equal(mcpDiffAfterMarks.diff.changed[0].node.name, 'Published');

  const mcpChildDiffAfterMarks = reported(
    await f.tool('browser_snapshot', {
      tabId,
      frameId: childAlias,
      mode: 'viewport',
      since: childInitial.snapshotId,
      includeBoxes: true,
      limit: 499,
    }),
  );
  assert.ok(
    mcpChildDiffAfterMarks.diff,
    'MCP child-frame browser_snapshot(since) should keep its pre-marks baseline',
  );
  assert.equal(mcpChildDiffAfterMarks.diff.changed.length, 1);
  assert.equal(mcpChildDiffAfterMarks.diff.changed[0].node.name, 'Child Published');

  // Re-baseline and repeat once more for internal lastSnapshots check without explicit `since`.
  label = 'Published v2';
  childLabel = 'Child Published v2';
  const shot2 = await f.tool('browser_screenshot', {
    tabId,
    marks: 'all',
    includeFrames: true,
  });
  assert.equal(shot2.isError, undefined);

  const diffAfterMarks = await f.session.snapshotDiff(
    tabId,
    {
      interactiveOnly: false,
      viewportOnly: true,
      includeBoxes: true,
      limit: 500,
    },
    { timeout: 5000 },
  );
  assert.equal(diffAfterMarks.isDiff, true, 'diff should still compare against pre-marks baseline');
  assert.equal(diffAfterMarks.diff.changed.length, 1);
  assert.equal(diffAfterMarks.diff.changed[0]!.node.name, 'Published v2');

  const childDiffAfterMarks = await f.session.snapshotDiff(
    tabId,
    {
      frameId: childAlias,
      interactiveOnly: false,
      viewportOnly: true,
      includeBoxes: true,
      limit: 499,
    },
    { timeout: 5000 },
  );
  assert.equal(
    childDiffAfterMarks.isDiff,
    true,
    'child iframe diff should keep its pre-marks baseline',
  );
  assert.equal(childDiffAfterMarks.diff.changed.length, 1);
  assert.equal(childDiffAfterMarks.diff.changed[0]!.node.name, 'Child Published v2');
});

test('diffSnapshots suppresses viewport churn by default, retains ARIA modal text, and supports explicit since baselines', async (t) => {
  const baseSnap: Snapshot = {
    tabId: 't1',
    url: 'https://app.test/',
    frameId: 'f1',
    generation: 1,
    snapshotId: 's1',
    dialog: null,
    frames: [],
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        ref: 'e1',
        depth: 0,
        role: 'button',
        name: 'Save',
        box: null,
        states: {},
        offscreen: false,
      },
      {
        ref: 'e2',
        depth: 0,
        role: 'button',
        name: 'Footer',
        box: null,
        states: {},
        offscreen: true,
      },
    ],
    offset: 0,
    truncated: false,
    nextOffset: null,
    totalNodes: 2,
    capped: false,
  };
  const scrolledSnap: Snapshot = {
    ...baseSnap,
    snapshotId: 's2',
    nodes: [
      { ref: 'e1', depth: 0, role: 'button', name: 'Save', box: null, states: {}, offscreen: true },
      {
        ref: 'e2',
        depth: 0,
        role: 'button',
        name: 'Footer',
        box: null,
        states: {},
        offscreen: false,
      },
    ],
  };

  // Pure viewport churn ignored by default; surfaced when includeViewportChurn: true.
  const quietDiff = diffSnapshots(baseSnap, scrolledSnap);
  assert.equal(quietDiff.changed.length, 0);
  assert.equal(quietDiff.added.length, 0);
  assert.equal(quietDiff.removed.length, 0);
  assert.equal(quietDiff.baselineSnapshotId, 's1');
  assert.equal(quietDiff.snapshotId, 's2');

  const verboseDiff = diffSnapshots(baseSnap, scrolledSnap, { includeViewportChurn: true });
  assert.equal(verboseDiff.changed.length, 2);

  // ARIA dialogOpened in ClickEffectSnapshot upgrades observedChange from focus-only/none to dialog.
  const dummyCtx = {
    summary: {
      tabId: 't1',
      url: 'https://app.test/',
      navigated: false,
      dialog: null,
      newTabs: [],
      tabClosed: false,
    },
    pending: false,
  } as any;
  assert.equal(
    classifyClickObservedChange(
      dummyCtx,
      {
        mutated: false,
        stateChanged: false,
        focusChanged: true,
        urlChanged: false,
        dialogOpened: true,
      },
      false,
    ),
    'dialog',
  );

  // Full end-to-end snapshotId, explicit `since`, unnamed ARIA dialog body text, and excludeDisabled.
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  let phase = 1;
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: phase === 1 ? ['b1', 'd1'] : ['b1', 'd1', 'dlg'],
      },
      {
        nodeId: 'b1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: phase === 1 ? 'Submit' : 'Submitted' },
        backendDOMNodeId: 10,
      },
      {
        nodeId: 'd1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Locked Field' },
        properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
        backendDOMNodeId: 11,
      },
      ...(phase === 2
        ? ([
            {
              nodeId: 'dlg',
              parentId: 'root',
              ignored: false,
              role: { type: 'role', value: 'dialog' },
              name: { type: 'computedString', value: '' },
              childIds: ['dlg-txt', 'dlg-ok'],
              backendDOMNodeId: 12,
            },
            {
              nodeId: 'dlg-txt',
              parentId: 'dlg',
              ignored: false,
              role: { type: 'role', value: 'StaticText' },
              name: { type: 'computedString', value: 'Confirm approval of order #42?' },
              backendDOMNodeId: 13,
            },
            {
              nodeId: 'dlg-ok',
              parentId: 'dlg',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'OK' },
              backendDOMNodeId: 14,
            },
          ] as Protocol.Accessibility.AXNode[])
        : []),
    ],
  }));

  const s1Res = await f.tool('browser_snapshot', { tabId, excludeDisabled: true });
  assert.equal(s1Res.isError, undefined);
  const s1 = reported(s1Res);
  assert.equal(s1.snapshotId, 's1');
  assert.equal(
    (s1.nodes as Array<{ name: string }>).some((n) => n.name === 'Locked Field'),
    false,
    'excludeDisabled should omit disabled textbox',
  );

  phase = 2;
  const s2Res = await f.tool('browser_snapshot', { tabId, excludeDisabled: true });
  assert.equal(reported(s2Res).snapshotId, 's2');
  assert.match(replyText(s2Res), /Confirm approval of order #42\?/);
  assert.match(replyText(s2Res), /button "OK"/);

  const diffSinceS1 = await f.tool('browser_snapshot', {
    tabId,
    since: 's1',
    excludeDisabled: true,
  });
  assert.equal(reported(diffSinceS1).diff.baselineSnapshotId, 's1');
  assert.ok(
    (reported(diffSinceS1).diff.added as Array<{ name: string }>).some((n) =>
      n.name.includes('Confirm approval of order #42?'),
    ),
  );

  // Unknown since baseline falls back to full snapshot with sinceExpired: true.
  const expiredRes = await f.tool('browser_snapshot', {
    tabId,
    since: 's999',
    excludeDisabled: true,
  });
  assert.equal(reported(expiredRes).sinceExpired, true);
  assert.match(replyText(expiredRes), /"since" snapshot baseline expired/);
});

test('diff scope inheritance inherits excludeDisabled/limit/includeBoxes from latest compatible baseline', async (t) => {
  const f = await bareAgentFixture(t);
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

  // Act with snapshot:{mode:"diff"} -> inherits excludeDisabled:true + limit:50 from s3!
  showModal = true;
  const actRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    snapshot: { mode: 'diff' },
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
      snapshot: { mode: 'diff' },
    }),
  );
  assert.ok(afterNav.snapshot, 'new generation starts fresh snapshot without cross-nav scope leak');
  assert.equal(afterNav.snapshot.nodes.length, 75);
});

test('snapshot root:"activeDialog" scopes strictly to modal without expanding on missing/stale dialog or polluting diff baseline', async (t) => {
  const f = await bareAgentFixture(t);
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

  // 1. With expect:{modal:true} + snapshot:{root:"activeDialog"}: returns ONLY modal subtree.
  const withModal = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: true },
    snapshot: { root: 'activeDialog' },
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

  // 2. When modal is absent, snapshot:{root:"activeDialog"} MUST return snapshotError & NEVER dump full page!
  modalPresent = false;
  const noModal = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    snapshot: { root: 'activeDialog' },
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
  await rawTab.cdp.send('Browser.getVersion');
  const withNative = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      snapshot: { root: 'activeDialog' },
    }),
  );
  assert.equal(withNative.dialog?.type, 'confirm');
  assert.equal(withNative.snapshotError, undefined);
});

test('snapshot folds multiple about:blank frames with compact short IDs while keeping single blank frame and structured frames intact', () => {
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

test('excludeReadonly, iframe inline metadata, navigate snapshot options + subframe follow, tabs readyState, and windowOpens', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mainId = tab.mainFrame.id;
  const childWorkId = 'child-work-1';
  const childChatId = 'child-chat-1';

  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({ id: mainId, loaderId: 'm1', url: 'https://oa.example.com/home' }),
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childWorkId, parentFrameId: mainId },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: childWorkId,
      parentId: mainId,
      loaderId: 'cw1',
      name: 'work_frame',
      url: 'https://oa.example.com/workflow/submit?token=SECRET123',
    }),
    tab.session.id,
  );
  f.chrome.emit('Page.frameStartedLoading', { frameId: childWorkId }, tab.session.id);

  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childChatId, parentFrameId: mainId },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: childChatId,
      parentId: mainId,
      loaderId: 'cc1',
      name: '',
      url: 'https://chat.other.example/widget?key=XYZ',
    }),
    tab.session.id,
  );
  await tick();

  // Build minimal DOMSnapshot with iframe boxes (800x520 for work_frame, 0x0 for chat) + contentDocumentIndex.
  const strings = [
    '',
    'IFRAME',
    'https://oa.example.com/home',
    'https://oa.example.com/workflow/submit',
    'https://chat.other.example/widget',
    mainId,
    childWorkId,
    childChatId,
  ];
  const domSnap = {
    strings,
    documents: [
      {
        documentURL: 2,
        title: 0,
        baseURL: 2,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 5,
        nodes: {
          parentIndex: [-1, 0, 0],
          nodeType: [9, 1, 1],
          nodeName: [0, 1, 1],
          nodeValue: [0, 0, 0],
          backendNodeId: [1, 50, 51],
          attributes: [[], [], []],
          contentDocumentIndex: { index: [1, 2], value: [1, 2] },
        },
        layout: {
          nodeIndex: [1, 2],
          styles: [[], []],
          bounds: [
            [10, 20, 800, 520],
            [0, 0, 0, 0],
          ],
          text: [0, 0],
          stackingContexts: { index: [] },
        },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
      },
      {
        documentURL: 3,
        title: 0,
        baseURL: 3,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 6,
        nodes: {},
        layout: {},
        textBoxes: {},
      },
      {
        documentURL: 4,
        title: 0,
        baseURL: 4,
        contentLanguage: 0,
        encodingName: 0,
        publicId: 0,
        systemId: 0,
        frameId: 7,
        nodes: {},
        layout: {},
        textBoxes: {},
      },
    ],
  };

  mockSimpleDomSurface(
    f.chrome,
    (requestedFrameId) => {
      if (requestedFrameId === childWorkId) {
        return [
          {
            nodeId: 'w1',
            role: { type: 'role', value: 'RootWebArea' },
            childIds: ['w2', 'w3', 'w4'],
          },
          {
            nodeId: 'w2',
            backendDOMNodeId: 60,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: 'Readonly Order No' },
            properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
          },
          {
            nodeId: 'w3',
            backendDOMNodeId: 61,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: 'Disabled Field' },
            properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
          },
          {
            nodeId: 'w4',
            backendDOMNodeId: 62,
            role: { type: 'role', value: 'textbox' },
            name: { type: 'computedString', value: 'Editable Comment' },
          },
        ];
      }
      return [
        {
          nodeId: '1',
          role: { type: 'role', value: 'RootWebArea' },
          childIds: ['2', '3', '4', '5'],
        },
        {
          nodeId: '2',
          backendDOMNodeId: 40,
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'RO Input' },
          properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
        },
        {
          nodeId: '3',
          backendDOMNodeId: 41,
          role: { type: 'role', value: 'button' },
          name: { type: 'computedString', value: 'Action' },
        },
        {
          nodeId: '4',
          backendDOMNodeId: 50,
          role: { type: 'role', value: 'Iframe' },
          name: { type: 'computedString', value: '' },
        },
        {
          nodeId: '5',
          backendDOMNodeId: 51,
          role: { type: 'role', value: 'Iframe' },
          name: { type: 'computedString', value: '' },
        },
      ];
    },
    () => domSnap as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('DOM.describeNode', (params) => {
    const id = (params as { backendNodeId?: number }).backendNodeId;
    return {
      node: mkDomNode({
        backendNodeId: id ?? 50,
        nodeName: 'IFRAME',
        frameId: id === 50 ? childWorkId : childChatId,
      }),
    };
  });

  // 1. Main frame snapshot with excludeReadonly:true filters RO Input while rendering rich iframe inline metadata without query tokens!
  const mainSnap = await f.tool('browser_snapshot', { tabId, excludeReadonly: true });
  assert.equal(mainSnap.isError, undefined, JSON.stringify(mainSnap.content));
  const mainText = textOf(mainSnap);
  const iframeLines = mainText.split('\n').filter((l) => l.includes('- Iframe'));
  assert.doesNotMatch(mainText, /RO Input/);
  assert.match(mainText, /Action/);
  assert.match(iframeLines.join('\n'), /800x520 frameName="work_frame" \/workflow\/submit loading/);
  assert.match(iframeLines.join('\n'), /0x0 https:\/\/chat\.other\.example\/widget/);
  assert.doesNotMatch(
    iframeLines.join('\n'),
    /SECRET123|XYZ/,
    'inline iframe URL must strip query parameters',
  );

  // Implicit diff inherits excludeReadonly:true (so RO Input does NOT reappear as a spurious diff addition!).
  const diffSnap = await f.tool('browser_snapshot', { tabId, mode: 'diff' });
  assert.equal(diffSnap.isError, undefined);
  assert.equal(reported(diffSnap).diff?.added?.length, 0);

  // 2. browser_navigate with expect targeting logical child frame + snapshot options filters disabled/readonly and follows child frame!
  f.chrome.handle('Page.reload', () => {
    setTimeout(() => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({ id: mainId, loaderId: 'm2', url: 'https://oa.example.com/home' }),
        tab.session.id,
      );
      f.chrome.emit(
        'Page.lifecycleEvent',
        { frameId: mainId, loaderId: 'm2', name: 'load', timestamp: 1 },
        tab.session.id,
      );
      f.chrome.emit(
        'Page.frameAttached',
        { frameId: childWorkId, parentFrameId: mainId },
        tab.session.id,
      );
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: childWorkId,
          parentId: mainId,
          loaderId: 'cw2',
          name: 'work_frame',
          url: 'https://oa.example.com/workflow/submit',
        }),
        tab.session.id,
      );
    }, 10);
  });
  const navRes = await f.tool('browser_navigate', {
    action: 'reload',
    tabId,
    expect: { frame: { name: 'work_frame' }, url: '*workflow/submit*' },
    snapshot: { excludeDisabled: true, excludeReadonly: true, limit: 50 },
  });
  assert.equal(navRes.isError, undefined, JSON.stringify(navRes.content));
  const navSnap = reported(navRes).snapshot;
  assert.equal(navSnap.frameId, f.session.frameAlias(childWorkId));
  assert.deepEqual(
    navSnap.nodes.map((n: any) => n.name),
    ['Editable Comment'],
  );

  // 3. browser_tabs compact omits readyState; verbose:true returns readyState from existing probe.
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String((params as { expression?: string }).expression ?? '');
    if (expr.includes('readyState')) {
      return {
        result: { type: 'object', value: { visible: true, focused: true, readyState: 'complete' } },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  const compactTabs = await f.tool('browser_tabs', {});
  assert.equal(reported(compactTabs).tabs[0].readyState, undefined);
  const verboseTabs = await f.tool('browser_tabs', { verbose: true });
  assert.equal(reported(verboseTabs).tabs[0].readyState, 'complete');

  // 4. Passive Page.windowOpen recording surfaces windowOpens in browser_act receipt.
  let emittedPopup = false;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    if (!emittedPopup) {
      emittedPopup = true;
      f.chrome.emit(
        'Page.windowOpen',
        {
          url: 'https://oa.example.com/detail?id=99',
          windowName: '_blank',
          windowFeatures: [],
          userGesture: true,
        },
        tab.session.id,
      );
    }
  });
  const actPopup = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Enter' }],
  });
  assert.equal(actPopup.isError, undefined);
  assert.deepEqual(reported(actPopup).windowOpens, [
    { url: 'https://oa.example.com/detail?id=99', windowName: '_blank', userGesture: true },
  ]);
});

test('explicit since inherits excludeReadonly from baseline and expires on conflicting override', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2', '3'] },
    {
      nodeId: '2',
      backendDOMNodeId: 91,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'RO' },
      properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
    },
    {
      nodeId: '3',
      backendDOMNodeId: 92,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Save' },
    },
  ]);
  const sBase = reported(await f.tool('browser_snapshot', { tabId, excludeReadonly: true }));
  const sSince = reported(await f.tool('browser_snapshot', { tabId, since: sBase.snapshotId }));
  assert.ok(sSince.diff);
  assert.equal(sSince.diff.added.length, 0);
  const sConflict = reported(
    await f.tool('browser_snapshot', { tabId, since: sBase.snapshotId, excludeReadonly: false }),
  );
  assert.equal(sConflict.sinceExpired, true);
});

test('strict schemas reject unrecognized wait, modal, and sibling snapshot fields', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const invalidCases: Array<{ tool: string; args: Record<string, unknown>; match: RegExp }> = [
    {
      tool: 'browser_act',
      args: { tabId, steps: [{ action: 'wait', css: '#go' }] },
      match: /Unrecognized key: "css"/,
    },
    {
      tool: 'browser_act',
      args: { tabId, steps: [{ action: 'wait', target: { css: '#go' }, visible: true }] },
      match: /Unrecognized key: "visible"/,
    },
    {
      tool: 'browser_wait',
      args: { tabId, condition: { target: { css: '#go' }, visible: true } },
      match: /Unrecognized key: "visible"/,
    },
    {
      tool: 'browser_act',
      args: { tabId, steps: [{ action: 'wait', ms: 1 }], expect: { modal: { frameId: 'f1' } } },
      match: /Invalid/i,
    },
    {
      tool: 'browser_act',
      args: { tabId, steps: [{ action: 'wait', ms: 1 }], snapshot: true, snapshotMode: 'diff' },
      match: /Unrecognized key: "snapshotMode"/,
    },
    {
      tool: 'browser_navigate',
      args: { action: 'reload', tabId, snapshot: true, snapshotRoot: 'activeDialog' },
      match: /Unrecognized key: "snapshotRoot"/,
    },
    {
      tool: 'browser_dialog',
      args: { tabId, accept: true, snapshot: true, snapshotMode: 'diff' },
      match: /Unrecognized key: "snapshotMode"/,
    },
    {
      tool: 'browser_act',
      args: {
        tabId,
        steps: [{ action: 'wait', ms: 1 }],
        snapshot: { root: 'activeDialog', mode: 'diff' },
      },
      match: /root cannot be combined with mode="diff"/,
    },
  ];
  for (const tc of invalidCases) {
    const r = await f.tool(tc.tool, tc.args);
    assert.equal(r.isError, true, `expected strict schema rejection for ${tc.tool}`);
    const msg = String(reported(r).message ?? textOf(r));
    assert.match(msg, tc.match);
  }
});

test('explicit snapshot.root and snapshot.frame never widen on missing root or navigation and outrank expect.modal', async (t) => {
  let beforeHook: ((ctx: { action: string }) => Promise<void> | void) | undefined;
  const f = await agentFixture(t, {
    beforeAction: (ctx) => beforeHook?.(ctx),
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);
  f.chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [] }));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));

  // Missing explicit root returns snapshotError rather than widening.
  const missing = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      snapshot: { root: 'e99999' },
      waitFor: 'none',
    }),
  );
  assert.equal(missing.snapshot, undefined);
  assert.equal(typeof missing.snapshotError, 'string');

  // Explicit snapshot.root is preserved across main-document navigation and returns snapshotError.
  const rootRef = f.session.addRef(
    new Element(tab.mainFrame, 303, tab.mainFrame.generation, tab.mainFrame.session),
  );
  beforeHook = async (ctx) => {
    if (ctx.action === 'wait') {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({ id: tab.mainFrame.id, loaderId: 'c3-nav', url: 'https://example.org/c3-nav' }),
        tab.session.id,
      );
      for (let i = 0; i < 80 && tab.mainFrame.loaderId !== 'c3-nav'; i++) await tick(5);
    }
  };
  const afterNav = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Space' },
        { action: 'wait', newDocument: true },
      ],
      snapshot: { root: rootRef },
      timeout: 1000,
      waitFor: 'none',
    }),
  );
  beforeHook = undefined;
  assert.equal(afterNav.navigated, true);
  assert.equal(afterNav.snapshot, undefined);
  assert.equal(typeof afterNav.snapshotError, 'string');

  // Explicit snapshot.frame outranks expect.modal matched in another frame.
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: 'child-c7',
      parentId: tab.mainFrame.id,
      name: 'wf_c7',
      loaderId: 'old',
      url: 'https://example.org/old',
    }),
    tab.session.id,
  );
  for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-c7'); i++) await tick(5);
  f.chrome.handle('Accessibility.getFullAXTree', (p) => ({
    nodes: [
      {
        nodeId: 'a',
        ignored: false,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'string', value: p?.frameId === 'child-c7' ? 'Child' : 'Main' },
        backendDOMNodeId: p?.frameId === 'child-c7' ? 356 : 355,
        properties: [{ name: 'modal', value: { type: 'boolean', value: true } }],
      },
    ],
  }));
  const framePrecedence = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      expect: { modal: true },
      snapshot: { root: 'activeDialog', frame: { name: 'wf_c7' } },
      timeout: 1000,
      waitFor: 'none',
    }),
  );
  assert.equal(framePrecedence.verification?.modal?.name, 'Main');
  assert.equal(framePrecedence.snapshot?.frameId, f.session.frameAlias('child-c7'));
});

test('logical frame scoped snapshots reject same-document route drift during AX capture without polluting diff baselines', async (t) => {
  for (const mode of ['snapshot', 'act'] as const) {
    for (const drift of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: 'child-drift',
          parentId: tab.mainFrame.id,
          name: 'workflow',
          loaderId: 'v1',
          url: 'https://example.org/old',
        }),
        tab.session.id,
      );
      for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-drift'); i++) {
        await tick(5);
      }
      const child = tab.frames.find((fr) => fr.id === 'child-drift')!;
      let triggerDrift = false;
      f.chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
      f.chrome.handle('Accessibility.getFullAXTree', async (p) => {
        if ((p as { frameId?: string })?.frameId === 'child-drift' && triggerDrift) {
          triggerDrift = false;
          f.chrome.emit(
            'Page.navigatedWithinDocument',
            {
              frameId: 'child-drift',
              url: 'https://example.org/other',
              navigationType: 'historyApi',
            },
            tab.session.id,
          );
          for (let i = 0; i < 50 && !child.url.endsWith('/other'); i++) await tick(5);
        }
        return {
          nodes: [
            {
              nodeId: 'btn',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: {
                type: 'string',
                value: child.url.endsWith('/other') ? 'OtherRoute' : 'OldRoute',
              },
              backendDOMNodeId: 256,
            },
          ],
        };
      });

      // Establish a valid baseline on /old first so we can verify drift never pollutes diff history.
      const baseSnap = reported(
        await f.tool('browser_snapshot', { tabId, frame: { url: '*/old' } }),
      );
      assert.equal(baseSnap.nodes[0].name, 'OldRoute');

      triggerDrift = drift;
      const res =
        mode === 'snapshot'
          ? await f.tool('browser_snapshot', { tabId, frame: { url: '*/old' } })
          : await f.tool('browser_act', {
              tabId,
              steps: [{ action: 'wait', ms: 1 }],
              waitFor: 'none',
              snapshot: { frame: { url: '*/old' } },
              timeout: 700,
            });
      const data = reported(res);
      if (drift) {
        assert.equal(JSON.stringify(res).includes('OtherRoute'), false);
        if (mode === 'snapshot') {
          assert.equal(res.isError, true);
          assert.equal(data.error, 'StaleElementError');
        } else {
          assert.equal(res.isError, undefined);
          assert.equal(data.completedSteps, 1);
          assert.equal(data.snapshot, undefined);
          assert.equal(typeof data.snapshotError, 'string');
        }
        // Returning the frame to /old and diffing must compare against the original clean baseline.
        f.chrome.emit(
          'Page.navigatedWithinDocument',
          {
            frameId: 'child-drift',
            url: 'https://example.org/old',
            navigationType: 'historyApi',
          },
          tab.session.id,
        );
        for (let i = 0; i < 50 && !child.url.endsWith('/old'); i++) await tick(5);
        const diffAfter = reported(
          await f.tool('browser_snapshot', { tabId, mode: 'diff', frame: { url: '*/old' } }),
        );
        assert.equal(diffAfter.diff?.baselineSnapshotId, baseSnap.snapshotId);
        assert.equal(diffAfter.diff?.added.length, 0);
        assert.equal(diffAfter.diff?.changed.length, 0);
      } else {
        assert.equal(res.isError, undefined);
        assert.equal(JSON.stringify(res).includes('OldRoute') || Boolean(data.snapshotDiff), true);
      }
    }
  }
});

test('browser_find on a live logical frame whose route drifts reports context-gone rather than frame-detached', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g5',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g5'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'child-g5')!;
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: 'b1',
          ignored: false,
          role: { type: 'role', value: 'button' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 530,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'btn-530' } }));
    let described = false;
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      described = true;
      if (drift) {
        f.chrome.emit(
          'Page.navigatedWithinDocument',
          {
            frameId: child.id,
            url: 'https://example.org/other',
            navigationType: 'historyApi',
          },
          tab.session.id,
        );
        for (let i = 0; i < 50 && !child.url.endsWith('/other'); i++) await tick(5);
      }
      return {
        result: {
          type: 'object',
          value: [
            {
              ok: true,
              value: {
                tag: 'button',
                text: drift ? 'OtherRoute' : 'OldRoute',
                visible: true,
                inViewport: true,
                enabled: true,
              },
            },
          ],
        },
      };
    });

    const res = await f.tool('browser_find', {
      tabId,
      frame: { url: '*/old' },
      target: { role: 'button', name: 'Choice' },
    });
    const data = reported(res);
    assert.equal(described, true);
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(child.detached, false);
      assert.equal(data.error, 'StaleElementError');
      assert.equal(data.reason, 'context-gone');
      assert.equal(JSON.stringify(res).includes('OtherRoute'), false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(data.elements?.[0]?.text, 'OldRoute');
    }
  }
});

test('browser_snapshot role root forwards structured ActionabilityError.reason and ignores prototype property names', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  mockSnapshotSurface(f.chrome, () => [
    {
      nodeId: 'root',
      ignored: false,
      role: { type: 'role', value: 'RootWebArea' },
      childIds: ['f1', 'f2'],
    },
    {
      nodeId: 'f1',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'form' },
      backendDOMNodeId: 10,
      childIds: [],
    },
    {
      nodeId: 'f2',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'form' },
      backendDOMNodeId: 11,
      childIds: [],
    },
  ]);

  for (const [role, expectedReason] of [
    ['dialog', 'target-not-found'],
    ['form', 'target-ambiguous'],
    ['constructor', 'target-not-found'],
    ['toString', 'target-not-found'],
    ['__proto__', 'target-not-found'],
  ] as const) {
    const res = await f.tool('browser_snapshot', { tabId, root: { role } });
    const data = reported(res);
    assert.equal(res.isError, true, role);
    assert.equal(data.error, 'ActionabilityError', role);
    assert.equal(data.reason, expectedReason, role);
  }

  for (const absentRole of ['constructor', '__proto__', 'dialog'] as const) {
    const findRes = await f.tool('browser_find', { tabId, target: { role: absentRole } });
    assert.equal(findRes.isError, undefined, absentRole);
    assert.deepEqual(reported(findRes).elements, [], absentRole);
  }
});
