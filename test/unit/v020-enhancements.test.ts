import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { startClickEffectProbe, finishClickEffectProbe } from '../../src/dom/browser-runtime.ts';
import type { Protocol } from 'devtools-protocol';
import { ScriptedChrome, createInputReport } from '../../src/testing/index.ts';
import { Element } from '../../src/dom/element.ts';
import { InputActionError, InputBlockedError } from '../../src/input/behavior.ts';
import { Keyboard } from '../../src/input/input.ts';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../src/errors.ts';
import { evaluateScript } from '../../src/mcp/evaluate.ts';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { BrowserSessionManager, createBrowserMcpServer } from '../../src/mcp/server.ts';
import { BrowserMcpSession, type ActFinalizeContext } from '../../src/mcp/session.ts';
import { poll } from '../../src/utils.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import {
  diffSnapshots,
  renderSnapshot,
  renderSnapshotDiff,
  sliceWithFocus,
  type Snapshot,
  type SnapshotLandmark,
  type SnapshotNode,
} from '../../src/mcp/snapshot.ts';
import { classifyClickObservedChange, scrollReceipt } from '../../src/mcp/step-executor.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';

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

function makeActCtx(
  overrides: {
    dialog?: { type: string; message: string; defaultPrompt: string } | null;
    pending?: boolean;
    tabClosed?: boolean;
    newTabs?: Array<{ tabId: string; url: string }>;
    downloads?: ActFinalizeContext['summary']['downloads'];
    navigated?: boolean;
    quiet?: { mutated: boolean; resources: number };
  } = {},
): ActFinalizeContext {
  return {
    pending: overrides.pending ?? false,
    ...(overrides.quiet ? { quiet: overrides.quiet } : {}),
    summary: {
      tabId: 't1',
      url: 'https://example.test/',
      navigated: overrides.navigated ?? false,
      loading: false,
      tabClosed: overrides.tabClosed ?? false,
      newTabs: overrides.newTabs ?? [],
      ...(overrides.downloads ? { downloads: overrides.downloads } : {}),
      dialog: overrides.dialog ?? null,
    },
  };
}

test('evaluateScript(world="main", element) uses Runtime.callFunctionOn with zero globalThis writes', async () => {
  const chrome = await ScriptedChrome.start();
  try {
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
    chrome.handle('Runtime.evaluate', (params) => {
      if (params.expression === 'this.document') {
        return { result: { type: 'object', objectId: '1.7.1' } };
      }
      return { result: { type: 'object', value: { type: 'json', json: '"from-eval"' } } };
    });
    chrome.handle('DOM.describeNode', () => ({
      node: {
        nodeId: 1,
        backendNodeId: 1,
        nodeType: 9,
        nodeName: '#document',
        localName: '',
        nodeValue: '',
      },
    }));
    chrome.handle('DOM.resolveNode', (params) => ({
      object: {
        type: 'object',
        objectId: params?.executionContextId === 7 ? '1.7.2' : '1.1.2',
      },
    }));
    chrome.handle('Runtime.callFunctionOn', (params) => {
      const fn = String(params.functionDeclaration ?? '');
      if (fn.includes('return this.isConnected'))
        return { result: { type: 'boolean', value: true } };
      if (fn.includes('JSON.parse(rawArg)')) {
        return { result: { type: 'object', value: { type: 'json', json: '{"ok":true}' } } };
      }
      return { result: { type: 'undefined' } };
    });
    const browser = await chrome.connect();
    try {
      const tab = browser.tabs[0]!;
      const el = new Element(tab.mainFrame, 42, tab.mainFrame.generation, tab.session);
      const before = chrome.commands.length;
      const out = await evaluateScript(tab.mainFrame, 'return { ok: true };', null, {
        world: 'main',
        timeout: 2000,
        element: el,
      });
      assert.deepEqual(out, { type: 'json', value: { ok: true } });
      const callFns = chrome.commands
        .slice(before)
        .filter((c) => c.method === 'Runtime.callFunctionOn')
        .map((c) =>
          String((c.params as Protocol.Runtime.CallFunctionOnRequest).functionDeclaration),
        );
      assert.equal(
        callFns.some((fn) => fn.includes('Object.defineProperty')),
        false,
        'main-world element evaluation must not call Object.defineProperty on globalThis',
      );
      assert.equal(
        callFns.some((fn) => fn.includes('JSON.parse(rawArg)')),
        true,
      );
    } finally {
      await browser.close();
    }
  } finally {
    await chrome.close();
  }
});

test('Element.evaluate skips separate isConnected RTT while preserving detached StaleElementError', async () => {
  const chrome = await ScriptedChrome.start();
  try {
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 3 }));
    chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'node-1' } }));
    let connected = true;
    chrome.handle('Runtime.callFunctionOn', (params): Protocol.Runtime.CallFunctionOnResponse => {
      const fn = String(params.functionDeclaration ?? '');
      if (fn.includes('__scdp_detached_') && !connected) {
        const match = /__scdp_detached_[^"]+__/.exec(fn);
        return {
          result: { type: 'undefined' },
          exceptionDetails: { exceptionId: 1, text: match![0], lineNumber: 0, columnNumber: 0 },
        };
      }
      return { result: { type: 'string', value: 'ok-value' } };
    });
    const browser = await chrome.connect();
    try {
      const tab = browser.tabs[0]!;
      const el = new Element(tab.mainFrame, 10, tab.mainFrame.generation, tab.session);
      const before = chrome.commands.length;
      assert.equal(await el.evaluate((node) => node.tagName), 'ok-value');
      const callFns = chrome.commands
        .slice(before)
        .filter((c) => c.method === 'Runtime.callFunctionOn')
        .map((c) => (c.params as Protocol.Runtime.CallFunctionOnRequest).functionDeclaration);
      assert.equal(
        callFns.includes('function(){return this.isConnected}'),
        false,
        'evaluate() must not emit a redundant pre-call isConnected round-trip',
      );
      connected = false;
      await assert.rejects(
        () => el.evaluate((node) => node.tagName),
        (err: unknown) => err instanceof StaleElementError && err.reason === 'node-detached',
      );
    } finally {
      await browser.close();
    }
  } finally {
    await chrome.close();
  }
});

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

test('click probe observes the document and only the shadow root containing the target', () => {
  const document = { nodeType: 9, documentElement: {} };
  for (const targetRoot of [document, { nodeType: 11 }]) {
    const observed: unknown[] = [];
    let disconnected = false;
    const result = runInNewContext(
      `(${startClickEffectProbe})(el, { id: 'p', ttlMs: 500 }); (${finishClickEffectProbe})('p')`,
      {
        el: { getRootNode: () => targetRoot, isConnected: true, nodeType: 1 },
        document,
        setTimeout,
        clearTimeout,
        MutationObserver: class {
          observe(root: unknown) {
            observed.push(root);
          }
          takeRecords() {
            return observed.includes(targetRoot) ? [{}] : [];
          }
          disconnect() {
            disconnected = true;
          }
        },
      },
    );
    assert.deepEqual(
      observed,
      targetRoot === document ? [document.documentElement] : [document.documentElement, targetRoot],
    );
    assert.equal(result.mutated, targetRoot !== document);
    assert.equal(disconnected, true);
  }
});

test('classifyClickObservedChange separates focus-only and none from stronger signals', () => {
  const quietNone = { mutated: false, stateChanged: false, focusChanged: false, urlChanged: false };
  assert.equal(classifyClickObservedChange(makeActCtx(), quietNone, false), 'none');
  assert.equal(
    classifyClickObservedChange(makeActCtx(), { ...quietNone, focusChanged: true }, false),
    'focus-only',
  );
  assert.equal(
    classifyClickObservedChange(
      makeActCtx({ quiet: { mutated: false, resources: 2 } }),
      quietNone,
      false,
    ),
    'resource',
  );
  assert.equal(
    classifyClickObservedChange(makeActCtx(), { ...quietNone, mutated: true }, false),
    'dom',
  );
  assert.equal(
    classifyClickObservedChange(makeActCtx(), { ...quietNone, stateChanged: true }, false),
    'state',
  );
  assert.equal(
    classifyClickObservedChange(makeActCtx(), { ...quietNone, urlChanged: true }, false),
    'navigation',
  );
  assert.equal(
    classifyClickObservedChange(makeActCtx({ navigated: true }), null, false),
    'navigation',
  );
  assert.equal(
    classifyClickObservedChange(
      makeActCtx({ newTabs: [{ tabId: 't2', url: 'about:blank' }] }),
      null,
      false,
    ),
    'tab',
  );
  assert.equal(classifyClickObservedChange(makeActCtx({ pending: true }), null, false), 'dialog');
  assert.equal(classifyClickObservedChange(makeActCtx(), null, false), undefined);
});

test('scrollReceipt reports honest noMoveReason only when scroll position does not move', () => {
  const flat = {
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 800,
    scrollHeight: 600,
    clientWidth: 800,
    clientHeight: 600,
  };
  assert.equal(scrollReceipt(flat, flat, 0, 300).noMoveReason, 'not-scrollable');

  const atBottom = {
    scrollLeft: 0,
    scrollTop: 400,
    scrollWidth: 800,
    scrollHeight: 1000,
    clientWidth: 800,
    clientHeight: 600,
  };
  assert.equal(scrollReceipt(atBottom, atBottom, 0, 300).noMoveReason, 'at-boundary');

  const mid = {
    scrollLeft: 0,
    scrollTop: 100,
    scrollWidth: 800,
    scrollHeight: 1000,
    clientWidth: 800,
    clientHeight: 600,
  };
  assert.equal(scrollReceipt(mid, mid, 0, 300, true).noMoveReason, 'obscured-or-wrong-target');
  assert.equal(scrollReceipt(mid, mid, 0, 300, false).noMoveReason, 'blocked-or-intercepted');

  const moved = { ...mid, scrollTop: 320 };
  const ok = scrollReceipt(mid, moved, 0, 300);
  assert.equal(ok.moved, true);
  assert.equal('noMoveReason' in ok, false);
  const rtlMid = {
    scrollLeft: -200,
    scrollTop: 0,
    scrollWidth: 1000,
    scrollHeight: 600,
    clientWidth: 400,
    clientHeight: 600,
  };
  const rtlMidReceipt = scrollReceipt(rtlMid, rtlMid, -100, 0);
  assert.equal(rtlMidReceipt.atLeft, false);
  assert.equal(rtlMidReceipt.atRight, false);
  assert.equal(rtlMidReceipt.noMoveReason, 'blocked-or-intercepted');
  const rtlLeftEdge = { ...rtlMid, scrollLeft: -600 };
  const rtlEdgeReceipt = scrollReceipt(rtlLeftEdge, rtlLeftEdge, -100, 0);
  assert.equal(rtlEdgeReceipt.atLeft, true);
  assert.equal(rtlEdgeReceipt.noMoveReason, 'at-boundary');
});

test('v0.2.1 audit fixes: CLI validation, submit unknown, click wait timeout, probe fallback, InputBlockedError, activeDialog, and waitForTab', async (t) => {
  // 1. CLI rejects `type --replace` without ref and invalid UTF-8 on `batch --stdin`.
  await assert.rejects(
    runCliSubcommand(['type', 'new', '--replace', '--json'], {
      path: 'unused',
      token: 'unused',
    }),
    TypeError,
  );
  async function* badUtf8() {
    yield Buffer.from([0xff, 0xfe]);
  }
  await assert.rejects(
    runCliSubcommand(
      ['batch', '--stdin', '--json'],
      { path: 'unused', token: 'unused' },
      badUtf8(),
    ),
    TypeError,
  );

  // 2. MCP receipts: Enter failure after dispatch -> submitted: 'unknown'; type replace without ref rejected;
  //    InputBlockedError -> retryable: false; probe-arm failure + waitFor:'load' timeout keep observedChange:'tab' and newTabs.
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({
    toolset: 'classic',
    connect: { endpoint: chrome.endpoint },
  });
  const lease = manager.create('v021');
  const server = createBrowserMcpServer({}, { manager, principal: 'v021', leaseId: lease.id });
  const client = new Client(
    { name: 'v021-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await manager.close().catch(() => {});
    await chrome.close().catch(() => {});
  });
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 },
        cssContentSize: { width: 800, height: 600, x: 0, y: 0 },
      }) as unknown as Protocol.Page.GetLayoutMetricsResponse,
  );
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 42,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Open' },
      },
    ],
  }));
  const opened = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', snapshot: true },
  })) as CallToolResult;
  const { tabId } = opened.structuredContent as { tabId: string };
  const ref = (opened.structuredContent as { snapshot: { nodes: Array<{ ref: string }> } }).snapshot
    .nodes[0]!.ref;

  // type replace without ref fails explicitly in MCP too.
  const badType = (await client.callTool({
    name: 'browser_act',
    arguments: { tabId, steps: [{ action: 'type', text: 'new', replace: true }] },
  })) as CallToolResult;
  assert.equal(badType.isError, true);

  // Enter failure after dispatch marks submitted: 'unknown' instead of false.
  t.mock.method(Keyboard.prototype, 'type', async () => createInputReport({ action: 'type' }));
  let pressErr: unknown = new InputActionError(
    createInputReport({ action: 'press', status: 'interrupted', dispatched: 1 }),
    new Error('keyUp failed'),
  );
  t.mock.method(Keyboard.prototype, 'press', async () => {
    throw pressErr;
  });
  const enterUnknown = (await client.callTool({
    name: 'browser_act',
    arguments: { tabId, steps: [{ action: 'type', text: 'hi', submit: true }] },
  })) as CallToolResult;
  assert.equal(enterUnknown.isError, true);
  assert.equal((enterUnknown.structuredContent as { submitted?: unknown }).submitted, 'unknown');
  assert.equal((enterUnknown.structuredContent as { retryable?: unknown }).retryable, false);

  // InputBlockedError wrapped in InputActionError is non-retryable and avoids refresh-refs hint.
  pressErr = new InputActionError(
    createInputReport({ action: 'press', status: 'interrupted', dispatched: 0 }),
    new InputBlockedError('Input cleanup was not confirmed; use a new connection'),
  );
  const blockedRes = (await client.callTool({
    name: 'browser_act',
    arguments: { tabId, steps: [{ action: 'press_key', key: 'Enter' }] },
  })) as CallToolResult;
  const blockedData = blockedRes.structuredContent as { retryable?: boolean; hint?: string };
  assert.equal(blockedData.retryable, false);
  assert.match(blockedData.hint ?? '', /new connection/i);

  // Transient cleanup-in-progress InputBlockedError stays non-retryable without asking to reconnect.
  pressErr = new InputActionError(
    createInputReport({ action: 'press', status: 'interrupted', dispatched: 0 }),
    new InputBlockedError('Input cleanup is still in progress'),
  );
  const cleaningRes = (await client.callTool({
    name: 'browser_act',
    arguments: { tabId, steps: [{ action: 'press_key', key: 'Enter' }] },
  })) as CallToolResult;
  const cleaningData = cleaningRes.structuredContent as { retryable?: boolean; hint?: string };
  assert.equal(cleaningData.retryable, false);
  assert.match(cleaningData.hint ?? '', /still in progress/i);
  assert.doesNotMatch(cleaningData.hint ?? '', /new connection/i);

  // Click whose probe fails to arm still preserves observedChange:'tab' and newTabs on waitFor:'load' timeout.
  t.mock.method(Element.prototype, 'evaluate', async () => {
    throw new Error('probe failed');
  });
  let mainTargetId = '';
  let openPopup = true;
  t.mock.method(Element.prototype, 'click', async function (this: Element) {
    mainTargetId = this.frame.id;
    if (openPopup) {
      chrome.addPage({ url: 'https://popup.test', openerId: this.frame.tab.id });
    }
    return { x: 10, y: 10 };
  });
  const waitTimedOut = (await client.callTool({
    name: 'browser_act',
    arguments: {
      tabId,
      steps: [{ action: 'click', ref }],
      waitFor: 'load',
      timeout: 60,
    },
  })) as CallToolResult;
  assert.equal(waitTimedOut.isError, true);
  const timeoutData = waitTimedOut.structuredContent as {
    actionCompleted?: boolean;
    failedPhase?: string;
    completedSteps?: number;
    retryable?: boolean;
    newTabs?: Array<{ url: string }>;
    stepResults?: Array<{ observedChange?: string }>;
  };
  assert.equal(timeoutData.actionCompleted, true);
  assert.equal(timeoutData.failedPhase, 'wait');
  assert.equal(timeoutData.completedSteps, 1);
  assert.equal(timeoutData.retryable, false);
  assert.equal(
    timeoutData.newTabs?.some((nt) => nt.url === 'https://popup.test'),
    true,
  );
  assert.equal(timeoutData.stepResults?.[0]?.observedChange, 'tab');

  // Probe failure with no side effect omits observedChange rather than claiming 'none'.
  openPopup = false;
  const quietClick = (await client.callTool({
    name: 'browser_act',
    arguments: { tabId, steps: [{ action: 'click', ref }], waitFor: 'none' },
  })) as CallToolResult;
  assert.equal(quietClick.isError, undefined);
  assert.equal(
    'observedChange' in
      ((quietClick.structuredContent as { stepResults: Array<Record<string, unknown>> })
        .stepResults[0] ?? {}),
    false,
  );

  // 3. activeDialog skips unfocused zero-area dialogs and prefers in-viewport over offscreen.
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['2', '3'],
      },
      {
        nodeId: '2',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 60,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'Visible dialog' },
      },
      {
        nodeId: '3',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 61,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'Offscreen dialog' },
      },
    ],
  }));
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        documents: [
          {
            documentURL: 0,
            frameId: 1,
            nodes: { parentIndex: [-1, -1], nodeType: [1, 1], backendNodeId: [60, 61] },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [10, 10, 200, 100],
                [2000, 2000, 200, 100],
              ],
              styles: [[], []],
            },
          },
        ],
        strings: ['about:blank', mainTargetId],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  const inViewSnap = (await client.callTool({
    name: 'browser_observe',
    arguments: { tabId, action: 'snapshot', includeBoxes: true },
  })) as CallToolResult;
  assert.equal(
    (inViewSnap.structuredContent as { activeDialog?: { name: string } }).activeDialog?.name,
    'Visible dialog',
  );
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        documents: [
          {
            documentURL: 0,
            frameId: 1,
            nodes: { parentIndex: [-1], nodeType: [1], backendNodeId: [60] },
            layout: { nodeIndex: [0], bounds: [[10, 10, 0, 0]], styles: [[]] },
          },
        ],
        strings: ['about:blank', mainTargetId],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 60,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'Collapsed dialog' },
      },
    ],
  }));
  const zeroSnap = (await client.callTool({
    name: 'browser_observe',
    arguments: { tabId, action: 'snapshot', includeBoxes: true },
  })) as CallToolResult;
  assert.equal((zeroSnap.structuredContent as { activeDialog?: unknown }).activeDialog, undefined);

  // A 0x0 dialog shell hosting a visible in-viewport descendant (even across an ignored wrapper) keeps activeDialog.
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        documents: [
          {
            documentURL: 0,
            frameId: 1,
            nodes: { parentIndex: [-1, 0, 1], nodeType: [1, 1, 1], backendNodeId: [60, 61, 62] },
            layout: {
              nodeIndex: [0, 2],
              bounds: [
                [-100, -100, 0, 0],
                [10, 10, 80, 32],
              ],
              styles: [[], []],
            },
          },
        ],
        strings: ['about:blank', mainTargetId],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 60,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'Portal dialog' },
        childIds: ['3'],
      },
      {
        nodeId: '3',
        ignored: true,
        ignoredReasons: [{ name: 'uninteresting', value: { type: 'boolean', value: true } }],
        parentId: '2',
        backendDOMNodeId: 61,
        role: { type: 'role', value: 'generic' },
        childIds: ['4'],
      },
      {
        nodeId: '4',
        ignored: false,
        parentId: '3',
        backendDOMNodeId: 62,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Save' },
      },
    ],
  }));
  const portalSnap = (await client.callTool({
    name: 'browser_observe',
    arguments: { tabId, action: 'snapshot', includeBoxes: true },
  })) as CallToolResult;
  const portalDialog = (
    portalSnap.structuredContent as { activeDialog?: { name: string; offscreen?: boolean } }
  ).activeDialog;
  assert.equal(portalDialog?.name, 'Portal dialog');
  assert.equal(portalDialog?.offscreen, undefined);

  // Interrupted partial step (interruptedBy) followed by waitFor:'load' timeout stays actionCompleted:false, completedSteps:0.
  const origAct = BrowserMcpSession.prototype.act;
  const actMock = t.mock.method(
    BrowserMcpSession.prototype,
    'act',
    async function (this: BrowserMcpSession, ...actArgs: Parameters<typeof origAct>) {
      return origAct.call(this, actArgs[0], actArgs[1], async () => ({
        action: 'fill',
        filled: true,
        interruptedBy: 'navigated',
      }));
    },
  );
  try {
    const partialWaitErr = (await client.callTool({
      name: 'browser_act',
      arguments: {
        tabId,
        steps: [{ action: 'fill', ref, text: 'draft', submit: true }],
        waitFor: 'load',
        timeout: 40,
      },
    })) as CallToolResult;
    assert.equal(partialWaitErr.isError, true);
    const partialData = partialWaitErr.structuredContent as {
      actionCompleted?: boolean;
      failedPhase?: string;
      stoppedEarly?: boolean;
      stopReason?: string;
      completedSteps?: number;
      stepResults?: unknown[];
      retryable?: boolean;
      filled?: boolean;
    };
    assert.equal(partialData.actionCompleted, false);
    assert.equal(partialData.failedPhase, 'wait');
    assert.equal(partialData.stoppedEarly, true);
    assert.equal(partialData.stopReason, 'navigated');
    assert.equal(partialData.completedSteps, 0);
    assert.deepEqual(partialData.stepResults, []);
    assert.equal(partialData.retryable, false);
    assert.equal(partialData.filled, true);
  } finally {
    actMock.mock.restore();
  }

  // 4. browser.waitForTab keeps predicate's own TimeoutError and ignores same-stack events after abort.
  const rawChrome = await ScriptedChrome.start();
  const rawBrowser = await rawChrome.connect();
  t.after(async () => {
    await rawBrowser.close().catch(() => {});
    await rawChrome.close().catch(() => {});
  });
  const customTimeout = new TimeoutError('predicate boom');
  const waitingErr = rawBrowser.waitForTab(() => {
    throw customTimeout;
  });
  rawChrome.addPage({ url: 'https://err.test' });
  await assert.rejects(waitingErr, (err) => err === customTimeout);

  const ac = new AbortController();
  let predCalls = 0;
  rawBrowser.tabCreated.on(() => ac.abort());
  const waitingAborted = rawBrowser.waitForTab(
    () => {
      predCalls++;
      return true;
    },
    { signal: ac.signal },
  );
  rawChrome.addPage({ url: 'https://abort.test' });
  await assert.rejects(waitingAborted);
  assert.equal(predCalls, 0);
});

test('CLI thin client supports batch --stdin (BOM + chunked UTF-8 + envelope) with --diff and rejects invalid combos', async () => {
  await assert.rejects(
    () => runCliSubcommand(['click', 'e1', '--stdin']),
    /only supported with stealthcdp batch/,
  );
  await assert.rejects(() => runCliSubcommand(['tabs', '--diff']), /only supported on snap/);
  const dummy = { path: 'unused.sock', token: 'x'.repeat(32) };
  await assert.rejects(
    () => runCliSubcommand(['batch', '[]', '--stdin'], dummy, '[]'),
    /either a JSON steps argument or --stdin/,
  );
  await assert.rejects(
    () => runCliSubcommand(['batch', '--stdin'], dummy, '\uFEFF   '),
    /No JSON steps received on stdin/,
  );
  await assert.rejects(
    () => runCliSubcommand(['batch', '--stdin'], dummy, '{"notSteps":1}'),
    /Expected a JSON array/,
  );
  await assert.rejects(
    () =>
      runCliSubcommand(
        ['batch', '--stdin'],
        dummy,
        '{"tabId":"t2","timeout":500,"steps":[{"action":"wait","ms":1}]}',
      ),
    /Unsupported top-level batch key\(s\): tabId, timeout/,
  );
  await assert.rejects(
    () => runCliSubcommand(['dialog', 'dismis'], dummy),
    /Usage: stealthcdp dialog <accept\|dismiss>/,
  );

  const chrome = await ScriptedChrome.start();
  const token = randomBytes(24).toString('hex');
  const manager = new BrowserSessionManager({ connect: { endpoint: chrome.endpoint } });
  const server = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'cli-test' },
  });
  try {
    chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [] }));
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Input.dispatchMouseEvent', () => {});
    chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
          cssContentSize: { width: 1280, height: 720, x: 0, y: 0 },
        }) as unknown as Protocol.Page.GetLayoutMetricsResponse,
    );
    const conn = { path: server.path, token };
    const opened = await runCliSubcommand(['open', '--snap', '--json'], conn);
    assert.equal(opened.exitCode, 0, opened.stderr);
    const payloadBuf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ steps: [{ action: 'wait', ms: 1 }] }), 'utf8'),
    ]);
    async function* splitChunks() {
      yield payloadBuf.subarray(0, 2);
      yield payloadBuf.subarray(2, 10);
      yield payloadBuf.subarray(10);
    }
    const batched = await runCliSubcommand(
      ['batch', '--stdin', '--diff', '--json'],
      conn,
      splitChunks(),
    );
    assert.equal(batched.exitCode, 0, batched.stderr);
    const parsed = JSON.parse(batched.stdout) as {
      completedSteps: number;
      snapshotDiff?: unknown;
    };
    assert.equal(parsed.completedSteps, 1);
    assert.ok(parsed.snapshotDiff, 'expected incremental snapshotDiff when --diff follows --snap');
    const hovered = await runCliSubcommand(['hover', '10,10', '--diff', '--json'], conn);
    assert.equal(hovered.exitCode, 0, hovered.stderr);
  } finally {
    await server.close();
    await manager.close();
    await chrome.close();
  }
});

test('browser_observe interactive -> mode="diff" reuses cached baseline and prefers focused modal activeDialog', async () => {
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({
    toolset: 'classic',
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
      name: 'browser_observe',
      arguments: { action: 'snapshot', tabId, mode: 'interactive' },
    })) as CallToolResult;
    const firstData = first.structuredContent as { activeDialog?: SnapshotLandmark };
    assert.equal(firstData.activeDialog?.name, 'Approve payment');

    const second = (await client.callTool({
      name: 'browser_observe',
      arguments: { action: 'snapshot', tabId, mode: 'diff' },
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

test('browser_act excludes pending dialog-blocked step from completedSteps and preserves progress on mid-batch budget expiry', async () => {
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({ connect: { endpoint: chrome.endpoint } });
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
    const opened = (await client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open' },
    })) as CallToolResult;
    const tabId = (opened.structuredContent as { tabId: string }).tabId;

    // Mid-batch budget expiry between step 0 and step 1 must keep stepResults and set retryable:false.
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Input.dispatchKeyEvent', () => {});
    let fakeNow = 1000;
    const realNow = performance.now.bind(performance);
    const origAct = BrowserMcpSession.prototype.act;
    let actCalls = 0;
    BrowserMcpSession.prototype.act = async function (
      this: BrowserMcpSession,
      ...actArgs: Parameters<typeof origAct>
    ) {
      const res = await origAct.apply(this, actArgs);
      if (++actCalls === 1) fakeNow = 10_000;
      return res;
    } as typeof origAct;
    performance.now = () => fakeNow;
    let expired: CallToolResult;
    try {
      expired = (await client.callTool({
        name: 'browser_act',
        arguments: {
          tabId,
          timeout: 500,
          steps: [
            { action: 'press_key', key: 'a' },
            { action: 'press_key', key: 'b' },
          ],
        },
      })) as CallToolResult;
    } finally {
      BrowserMcpSession.prototype.act = origAct;
      performance.now = realNow;
    }
    assert.equal(expired.isError, true);
    const errData = expired.structuredContent as {
      failedStepIndex: number;
      failedStepAction: string;
      completedSteps: number;
      retryable: boolean;
      hint?: string;
      stepResults: unknown[];
    };
    assert.equal(errData.failedStepIndex, 1);
    assert.equal(errData.failedStepAction, 'press_key');
    assert.equal(errData.completedSteps, 1);
    assert.equal(errData.stepResults.length, 1);
    assert.equal(errData.retryable, false);
    assert.match(errData.hint ?? '', /Earlier input or steps already ran/);

    // Dialog interrupting step 0 while in flight reports completedSteps:0 and pendingSteps:1.
    const pendingAct = client.callTool({
      name: 'browser_act',
      arguments: {
        tabId,
        steps: [
          { action: 'wait', ms: 500 },
          { action: 'wait', ms: 10 },
        ],
      },
    }) as Promise<CallToolResult>;
    const pageSessionId = chrome.commands.find((c) => c.sessionId)?.sessionId;
    setTimeout(() => {
      chrome.emit(
        'Page.javascriptDialogOpening',
        {
          url: 'about:blank',
          frameId: 'page-1',
          message: 'Confirm?',
          type: 'confirm',
          hasBrowserHandler: true,
        },
        pageSessionId,
      );
    }, 30);
    const blocked = (await pendingAct).structuredContent as {
      completedSteps: number;
      pendingSteps?: number;
      remainingSteps?: number;
      stopReason?: string;
    };
    assert.equal(blocked.completedSteps, 0);
    assert.equal(blocked.pendingSteps, 1);
    assert.equal(blocked.remainingSteps, 1);
    assert.equal(blocked.stopReason, 'dialog');
  } finally {
    await client.close();
    await server.close();
    await manager.close();
    await chrome.close();
  }
});

test('browser_act marks post-write submit:true Enter failures non-retryable with aligned hint and aggregates batch newTabs/downloads', async () => {
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({ connect: { endpoint: chrome.endpoint } });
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
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Input.dispatchKeyEvent', () => {});
    chrome.handle('Input.insertText', () => {});
    const opened = (await client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open' },
    })) as CallToolResult;
    const tabId = (opened.structuredContent as { tabId: string }).tabId;

    const origPress = Keyboard.prototype.press;
    Keyboard.prototype.press = async function (key, opts) {
      if (key === 'Enter') {
        throw new InputActionError(
          createInputReport({ action: 'press', status: 'interrupted', dispatched: 0 }),
          new ActionabilityError('Enter blocked before dispatch'),
        );
      }
      return origPress.call(this, key, opts);
    };
    let submitFailed: CallToolResult;
    try {
      submitFailed = (await client.callTool({
        name: 'browser_act',
        arguments: {
          tabId,
          steps: [{ action: 'type', text: 'hello', submit: true }],
        },
      })) as CallToolResult;
    } finally {
      Keyboard.prototype.press = origPress;
    }
    assert.equal(submitFailed.isError, true);
    const submitData = submitFailed.structuredContent as {
      retryable: boolean;
      textWritten?: boolean;
      submitted?: boolean;
      hint?: string;
    };
    assert.equal(submitData.retryable, false);
    assert.equal(submitData.textWritten, true);
    assert.equal(submitData.submitted, false);
    assert.match(submitData.hint ?? '', /Earlier input or steps already ran/);

    const origAct = BrowserMcpSession.prototype.act;
    let callIdx = 0;
    BrowserMcpSession.prototype.act = async function (
      this: BrowserMcpSession,
      ...actArgs: Parameters<typeof origAct>
    ) {
      const res = await origAct.apply(this, actArgs);
      if (++callIdx === 1) {
        res.summary.newTabs = [{ tabId: 't2', url: 'https://example.test/popup' }];
        res.summary.downloads = [
          {
            guid: 'g1',
            sequence: 1,
            tabId: 't1',
            url: 'https://example.test/a.pdf',
            suggestedFilename: 'a.pdf',
            state: 'completed',
            file: 'a.pdf',
          },
        ];
      }
      return res;
    } as typeof origAct;
    let batched: CallToolResult;
    try {
      batched = (await client.callTool({
        name: 'browser_act',
        arguments: {
          tabId,
          steps: [
            { action: 'wait', ms: 1 },
            { action: 'wait', ms: 1 },
          ],
        },
      })) as CallToolResult;
    } finally {
      BrowserMcpSession.prototype.act = origAct;
    }
    assert.equal(batched.isError, undefined);
    const batchData = batched.structuredContent as {
      newTabs: Array<{ tabId: string; url: string }>;
      downloads?: Array<{ sequence: number; file: string }>;
    };
    assert.deepEqual(batchData.newTabs, [{ tabId: 't2', url: 'https://example.test/popup' }]);
    assert.equal(batchData.downloads?.length, 1);
    assert.equal(batchData.downloads?.[0]?.file, 'a.pdf');
  } finally {
    await client.close();
    await server.close();
    await manager.close();
    await chrome.close();
  }
});

test('Connection pairs consecutive plain-session crashes by generation without cancelling recovered requests', async () => {
  const chrome = await ScriptedChrome.start();
  try {
    let resolveRecovered: ((value: Protocol.Runtime.EvaluateResponse) => void) | undefined;
    chrome.handle('Runtime.evaluate', () => new Promise((r) => (resolveRecovered = r)));
    chrome.handle('Page.bringToFront', () => {});
    const browser = await chrome.connect();
    try {
      const tab = browser.tabs[0]!;
      const sid = tab.session.id!;
      const tid = tab.id;
      let crashCount = 0;
      tab.session.crashed?.on(() => {
        crashCount++;
      });
      // Two rapid Inspector crashes before the two lagging browser-level Target crash notices arrive.
      chrome.emit('Inspector.targetCrashed', undefined, sid);
      chrome.emit('Inspector.targetCrashed', undefined, sid);
      await poll(
        async () => (crashCount === 2 ? true : undefined),
        { timeout: 2000 },
        'two crashes',
      );
      const recovered = tab.session.send('Runtime.evaluate', { expression: '1+1' });
      await poll(
        async () => (resolveRecovered ? true : undefined),
        { timeout: 2000 },
        'recovered sent',
      );
      chrome.emit('Target.targetCrashed', { targetId: tid, status: 'crashed', errorCode: 1 });
      chrome.emit('Target.targetCrashed', { targetId: tid, status: 'crashed', errorCode: 1 });
      await tab.session.send('Page.bringToFront');
      assert.equal(crashCount, 2, 'lagging paired target crashes must not trigger a third crash');
      resolveRecovered!({ result: { type: 'number', value: 2 } });
      assert.equal((await recovered).result.value, 2);
    } finally {
      await browser.close();
    }
  } finally {
    await chrome.close();
  }
});
