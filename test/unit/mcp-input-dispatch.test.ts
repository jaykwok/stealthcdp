import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { finishClickEffectProbe, startClickEffectProbe } from '../../src/dom/browser-runtime.ts';
import { Element } from '../../src/dom/element.ts';
import { ActionabilityError, ProtocolError, TimeoutError } from '../../src/errors.ts';
import { InputActionError, InputBlockedError } from '../../src/input/behavior.ts';
import { Keyboard } from '../../src/input/input.ts';
import { Frame } from '../../src/page/frames.ts';
import { runCliSubcommand } from '../../src/cli/index.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession, type ActFinalizeContext } from '../../src/runtime/session.ts';
import { classifyClickObservedChange, scrollReceipt } from '../../src/runtime/steps/index.ts';
import { createInputReport, ScriptedChrome } from '../../src/testing/index.ts';
import { CONTROL, scriptDom } from '../fixtures/scripted-dom.ts';
import {
  type AgentFixtureOptions,
  createAgentFixture,
  createLaunchedMcpFixture,
  mkNav,
  mockLayoutMetrics,
  mockSimpleDomSurface,
  reported,
  tick,
} from '../fixtures/mcp-scripted.ts';

const launchedFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(t, options);
const agentFixture = (t: TestContext, options: AgentFixtureOptions = {}) =>
  createAgentFixture(t, options);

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

test('CLI validation, submit unknown, click wait timeout, probe fallback, InputBlockedError, activeDialog, and waitForTab', async (t) => {
  // 1. CLI rejects `type --replace` without ref and invalid UTF-8 on `act --stdin`.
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
    runCliSubcommand(['act', '--stdin', '--json'], { path: 'unused', token: 'unused' }, badUtf8()),
    TypeError,
  );

  // 2. MCP receipts: Enter failure after dispatch -> submitted: 'unknown'; type replace without ref rejected;
  //    InputBlockedError -> retryable: false; probe-arm failure + waitFor:'load' timeout keep observedChange:'tab' and newTabs.
  const chrome = await ScriptedChrome.start();
  const manager = new BrowserSessionManager({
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
  t.mock.method(
    Element.prototype,
    'click',
    async function (this: Element, opts?: { onFirstDispatch?: () => void }) {
      opts?.onFirstDispatch?.();
      mainTargetId = this.frame.id;
      if (openPopup) {
        chrome.addPage({ url: 'https://popup.test', openerId: this.frame.tab.id });
      }
      return { x: 10, y: 10 };
    },
  );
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
    name: 'browser_snapshot',
    arguments: { tabId, mode: 'full', includeBoxes: true },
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
    name: 'browser_snapshot',
    arguments: { tabId, mode: 'full', includeBoxes: true },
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
    name: 'browser_snapshot',
    arguments: { tabId, mode: 'full', includeBoxes: true },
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

test('batch steps pre-validate statically before dispatching any input and wait rejects empty conditions', async (t) => {
  const f = await launchedFixture(t);
  const opened = reported(await f.tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;

  const inputCount = () => f.chrome.commands.filter((c) => c.method.startsWith('Input.')).length;

  // Invalid step 2 (`hover` without ref or x/y) must fail before step 1 (`press_key`) dispatches.
  const badHover = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'hover' },
      { action: 'wait', ms: 100 },
    ],
  });
  assert.equal(badHover.isError, true);
  assert.deepEqual(
    {
      error: reported(badHover).error,
      failedStepIndex: reported(badHover).failedStepIndex,
      failedStepAction: reported(badHover).failedStepAction,
      completedSteps: reported(badHover).completedSteps,
      stepResults: reported(badHover).stepResults,
      retryable: reported(badHover).retryable,
    },
    {
      error: 'TypeError',
      failedStepIndex: 1,
      failedStepAction: 'hover',
      completedSteps: 0,
      stepResults: [],
      retryable: false,
    },
  );
  assert.equal(inputCount(), 0);

  // `wait` with only `state` (no target condition) fails in browser_act, and empty/orphan browser_wait fails cleanly.
  const emptyActWait = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', state: 'visible' }],
  });
  assert.equal(emptyActWait.isError, true);
  assert.equal(reported(emptyActWait).error, 'TypeError');
  assert.equal(reported(emptyActWait).failedStepIndex, 0);
  assert.equal(reported(emptyActWait).failedStepAction, 'wait');
  assert.equal(reported(emptyActWait).completedSteps, 0);
  assert.equal(reported(emptyActWait).retryable, false);

  const emptyWait = await f.tool('browser_wait', { tabId });
  assert.equal(emptyWait.isError, true);
  assert.equal(reported(emptyWait).error, 'TypeError');

  const orphanWait = await f.tool('browser_wait', {
    tabId,
    condition: { state: 'visible' },
  });
  assert.equal(orphanWait.isError, true);

  // Orphan `state` with `ms` or conflicting selectors also fail statically before input dispatch.
  const orphanState = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'wait', ms: 50, state: 'visible' },
    ],
  });
  assert.equal(orphanState.isError, true);
  assert.equal(reported(orphanState).failedStepIndex, 1);
  assert.equal(reported(orphanState).completedSteps, 0);
  assert.equal(inputCount(), 0);

  // Static `type`, `press_key`, `scroll`, and `hover` errors all fail pre-dispatch with zero input.
  for (const [step, expectedAction, expectedError] of [
    [{ action: 'type', text: 'abc', replace: true }, 'type', 'TypeError'],
    [{ action: 'type', text: 'abc', keyDelay: [100, 20] }, 'type', 'RangeError'],
    [{ action: 'press_key', key: 'NotAKey' }, 'press_key', 'TypeError'],
    [{ action: 'press_key', key: 'Control+Control' }, 'press_key', 'TypeError'],
    [{ action: 'press_key', key: 'Control+ControlLeft' }, 'press_key', 'TypeError'],
    [{ action: 'scroll', to: 'intoView' }, 'scroll', 'TypeError'],
    [{ action: 'hover', ref: 'e1', x: 10, y: 20 }, 'hover', 'TypeError'],
  ] as const) {
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'press_key', key: 'Enter' }, step],
    });
    assert.equal(res.isError, true);
    assert.equal(reported(res).error, expectedError);
    assert.equal(reported(res).failedStepIndex, 1);
    assert.equal(reported(res).failedStepAction, expectedAction);
    assert.equal(reported(res).completedSteps, 0);
    assert.equal(reported(res).retryable, false);
  }
  assert.equal(inputCount(), 0);

  // `wait` with `ms` exceeding `timeout` must fail with TimeoutError instead of falsely matching.
  const shortWait = await f.tool('browser_wait', {
    tabId,
    ms: 500,
    timeout: 20,
  });
  assert.equal(shortWait.isError, true);
  assert.equal(reported(shortWait).error, 'TimeoutError');

  const shortActWait = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 500 }],
    timeout: 20,
  });
  assert.equal(shortActWait.isError, true);
  assert.equal(reported(shortActWait).error, 'TimeoutError');
  assert.equal(reported(shortActWait).failedStepIndex, 0);
  assert.equal(reported(shortActWait).failedStepAction, 'wait');
  assert.equal(reported(shortActWait).completedSteps, 0);
});

test('pure wait batch postWait timeout omits dispatch:sent with zero input events', async (t) => {
  const f = await launchedFixture(t);
  let keyEvents = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keyEvents++;
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const waitTimeout = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 5 }],
    waitFor: 'load',
    timeout: 90,
  });
  assert.equal(waitTimeout.isError, true);
  const err = reported(waitTimeout);
  assert.equal(err.error, 'TimeoutError');
  assert.equal(err.failedPhase, 'wait');
  assert.equal(err.failedStepAction, 'wait');
  assert.equal(err.actionCompleted, true);
  assert.equal(err.completedSteps, 1);
  assert.equal(err.dispatch, undefined, 'pure wait batch must never report dispatch="sent"');
  assert.equal(keyEvents, 0);
});

test('flattened schema static pre-validation rejects invalid combinations with zero side effects', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let navCalls = 0;
  f.chrome.handle('Page.navigate', () => {
    navCalls++;
    return { frameId: f.session.tab(tabId).mainFrame.id };
  });
  let keyCalls = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keyCalls++;
  });

  // 1. Invalid browser_navigate.expect rejects BEFORE Page.navigate is sent.
  const badNav = await f.tool('browser_navigate', {
    action: 'goto',
    tabId,
    url: 'https://example.com/after',
    expect: { target: { css: '#a', role: 'button' } },
  });
  assert.equal(badNav.isError, true);
  assert.equal(navCalls, 0);

  const badNavFrame = await f.tool('browser_navigate', {
    action: 'goto',
    tabId,
    url: 'https://example.com/after',
    expect: { url: '*after*', frameId: 'f1', frame: { name: 'sub' } },
  });
  assert.equal(badNavFrame.isError, true);
  assert.equal(navCalls, 0);

  // 2. Invalid browser_act steps/expect combos dispatch ZERO input events even after press_key step 0.
  const badBatches: Array<Record<string, unknown>> = [
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'click', ref: 'e1', target: { css: '#a' } },
      ],
    },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'click', target: { name: 'Submit' } },
      ],
    },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'click', target: { css: '#a' }, frameId: 'f2', frame: { name: 'sub' } },
      ],
    },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'click', target: { css: '#a' }, frame: {} },
      ],
    },
    { steps: [{ action: 'wait', newDocument: true }] },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'wait', value: 'x', matchStepIndex: 0 },
      ],
    },
    {
      steps: [
        { action: 'press_key', key: 'Enter' },
        { action: 'wait', matchStepIndex: 0 },
      ],
    },
    {
      steps: [{ action: 'press_key', key: 'Enter' }],
      expect: { anyOf: [{ url: '*a*' }, { url: '*b*' }], modal: true },
    },
    {
      steps: [{ action: 'press_key', key: 'Enter' }],
      expect: { value: 'abc', matchStepIndex: 0 },
    },
    {
      steps: [{ action: 'type', text: 'append only' }],
      expect: { matchStepIndex: 0 },
    },
  ];
  for (const args of badBatches) {
    const res = await f.tool('browser_act', { tabId, ...args });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(args)}`);
  }
  assert.equal(
    keyCalls,
    0,
    'zero Input.dispatchKeyEvent calls should fire on prevalidation failures',
  );

  // 3. textFile is NOT exposed in browser_act schema when uploadDir is omitted.
  const tools = (await f.client.listTools()).tools;
  const actSchemaJson = JSON.stringify(tools.find((item) => item.name === 'browser_act'));
  assert.doesNotMatch(actSchemaJson, /"textFile"/);
});

test('dynamic target aborts on doc change between resolve and input, and CLI snap forwards --exclude-readonly', async (t) => {
  let mouseClicks = 0;
  let tabId = '';
  let triggerNavInGuard = false;
  let chromeRef!: ScriptedChrome;
  let tabSessionId = '';
  let mainFrameId = '';

  const f = await agentFixture(t, {
    beforeAction: async (ctx) => {
      if (triggerNavInGuard && ctx.action === 'click') {
        triggerNavInGuard = false;
        chromeRef.emit(
          'Page.frameNavigated',
          mkNav({
            id: mainFrameId,
            loaderId: 'nav-during-guard',
            url: 'https://sso.example.com/login',
          }),
          tabSessionId,
        );
        await tick(25);
      }
    },
  });
  chromeRef = f.chrome;
  ({ tabId } = reported(await f.tool('browser_navigate', { action: 'open' })));
  const tab = f.session.tab(tabId);
  tabSessionId = tab.session.id ?? '';
  mainFrameId = tab.mainFrame.id;

  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
    {
      nodeId: '2',
      backendDOMNodeId: 90,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Submit' },
    },
  ]);
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'btn-90' } }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: [{ ok: true, value: { visible: true, enabled: true, text: 'Submit' } }],
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Input.dispatchMouseEvent', () => {
    mouseClicks++;
  });

  triggerNavInGuard = true;
  const abortedRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', target: { role: 'button', name: 'Submit' } }],
  });
  assert.equal(abortedRes.isError, true);
  assert.equal(reported(abortedRes).error, 'StaleElementError');
  assert.equal(
    mouseClicks,
    0,
    'navigation after dynamic target resolve MUST abort before mouse dispatch',
  );

  // Verify CLI snap --exclude-readonly maps directly to browser_snapshot({ excludeReadonly: true }).
  const { runCliSubcommand } = await import('../../src/cli/index.ts');
  const { startBrowserMcpSocketServer } = await import('../../src/mcp/socket.ts');
  const tok = 'tok-v040-0123456789abcdef0123456789abcdef';
  const srv = await startBrowserMcpSocketServer({
    tokens: { [tok]: f.principal },
    manager: f.manager,
  });
  t.after(() => srv.close().catch(() => {}));
  // Verify CLI snap --exclude-readonly actually executes against our live tab and omits readonly controls!
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2', '3'] },
    {
      nodeId: '2',
      backendDOMNodeId: 91,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Readonly Code' },
      properties: [{ name: 'readonly', value: { type: 'boolean', value: true } }],
    },
    {
      nodeId: '3',
      backendDOMNodeId: 92,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Submit' },
    },
  ]);
  const leaseId = f.leaseId;
  const cliOut = await runCliSubcommand(
    ['snap', '--tab-id', tabId, '--exclude-readonly', '--json'],
    {
      path: srv.path,
      token: tok,
      leaseId,
    },
  );
  assert.equal(cliOut.exitCode, 0, cliOut.stderr || cliOut.stdout);
  assert.doesNotMatch(cliOut.stdout, /Readonly Code/);
  assert.match(cliOut.stdout, /Submit/);
});

test('newDocument baseline ignores pre-dispatch navigations during beforeAction, click preparation, and select resolution', async (t) => {
  const trace: string[] = [];
  let hookBefore: ((action: string) => Promise<void>) | undefined;
  const f = await agentFixture(t, {
    beforeAction: async (ctx) => {
      await hookBefore?.(ctx.action);
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const emitNav = async (id: string, name: string, loaderId: string) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({ id, parentId: tab.mainFrame.id, name, loaderId, url: `https://oa.test/${loaderId}` }),
      tab.session.id,
    );
    for (let n = 0; n < 50; n++) {
      if (tab.frames.find((fr) => fr.id === id)?.loaderId === loaderId) return;
      await tick(5);
    }
    assert.fail('frame did not commit');
  };
  await emitNav('child-a1', 'workflow', 'v1');
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown') trace.push(String(p.key ?? ''));
  });

  // 1) Navigation during beforeAction before Space is sent must not satisfy newDocument.
  hookBefore = async (action) => {
    if (action === 'press_key') {
      hookBefore = undefined;
      await emitNav('child-a1', 'workflow', 'pre-beforeAction');
      trace.push('pre-nav');
    }
  };
  const r1 = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 260,
    steps: [
      { action: 'press_key', key: 'Space' },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
  });
  assert.equal(r1.isError, true);
  assert.equal(reported(r1).failedStepIndex, 1);
  assert.equal(trace.includes('Enter'), false);

  // 2) Navigation during click scrollIntoView preparation before mousePressed must not satisfy newDocument.
  trace.length = 0;
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
    {
      nodeId: '2',
      backendDOMNodeId: 401,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Go' },
    },
  ]);
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'btn-401' } }));
  f.chrome.handle('DOM.scrollIntoViewIfNeeded', async () => {
    await emitNav('child-a1', 'workflow', 'during-scroll-prep');
    trace.push('scroll-nav');
  });
  f.chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 90, 10, 90, 40, 10, 40]],
  }));
  f.chrome.handle('DOM.getNodeForLocation', () => ({
    backendNodeId: 401,
    frameId: tab.mainFrame.id,
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: [{ ok: true, value: { visible: true, enabled: true, text: 'Go' } }],
        },
      };
    }
    if (fn.includes('w: innerWidth')) {
      return { result: { type: 'object', value: { x: 50, y: 25, w: 1280, h: 800 } } };
    }
    if (fn.includes('valid:') || fn.includes('closedShadowHitCheck')) {
      return {
        result: {
          type: 'object',
          value: {
            valid: true,
            closedShadowHitCheck: false,
            fragmentIndex: 0,
            hitX: 50,
            hitY: 25,
            u: 0.5,
            v: 0.5,
          },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Input.dispatchMouseEvent', (p) => {
    if (p.type === 'mousePressed') trace.push('mousePressed');
  });
  const r2 = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 260,
    steps: [
      { action: 'click', target: { role: 'button', name: 'Go' } },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
  });
  assert.equal(r2.isError, true);
  assert.ok(trace.includes('scroll-nav') && trace.includes('mousePressed'));
  assert.equal(trace.includes('Enter'), false);

  // 3) select DOM.resolveNode early commit cannot satisfy newDocument; post-selection commit does.
  const selRef = f.session.addRef(
    new Element(tab.mainFrame, 250, tab.mainFrame.generation, tab.mainFrame.session),
  );
  let selectPhase: 'early' | 'post' = 'early';
  f.chrome.handle('DOM.resolveNode', async () => {
    if (selectPhase === 'early') await emitNav('child-a1', 'workflow', 'early-select');
    return { object: { type: 'object', objectId: 'select-obj' } };
  });
  f.chrome.handle('Runtime.callFunctionOn', async (p) => {
    const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('inspectSelectElement')) {
      return { result: { type: 'object', value: { ok: true, mode: 'dom' } } };
    }
    if (fn.includes('matchedIndices')) {
      if (selectPhase === 'post') await emitNav('child-a1', 'workflow', 'post-select');
      return {
        result: {
          type: 'object',
          value: { ok: true, values: ['yes'] },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  trace.length = 0;
  const r3Early = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'select', ref: selRef, values: ['yes'] },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 300,
    waitFor: 'none',
  });
  assert.equal(r3Early.isError, true);
  assert.equal(reported(r3Early).error, 'TimeoutError');
  assert.equal(trace.includes('Enter'), false);

  selectPhase = 'post';
  trace.length = 0;
  const r3Post = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'select', ref: selRef, values: ['yes'] },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(r3Post.isError, undefined);
  assert.equal(trace.includes('Enter'), true);
});

test('newDocument wait fails fast when preceded by wait-only or zero-input check, empty type, or empty DOM clear', async (t) => {
  let beforeHook: ((ctx: { action: string }) => Promise<void> | void) | undefined;
  const f = await agentFixture(t, {
    beforeAction: (ctx) => beforeHook?.(ctx),
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const keys: string[] = [];
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
  });
  const navChild = async (loaderId: string) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'noop-child',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId,
        url: `https://example.org/${loaderId}`,
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80; i++) {
      if (tab.frames.find((fr) => fr.id === 'noop-child')?.loaderId === loaderId) return;
      await tick(5);
    }
  };
  await navChild('old');

  // 1) wait-only preceding newDocument is rejected statically.
  const b1 = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'wait', ms: 1 },
      { action: 'wait', newDocument: true },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(b1.isError, true);
  assert.equal(reported(b1).completedSteps, 0);
  assert.equal(reported(b1).failedStepIndex, 1);
  assert.equal(keys.length, 0);

  // 2) No-op check(changed: false) does not arm newDocument.
  const chkEl = new Element(tab.mainFrame, 260, tab.mainFrame.generation, tab.mainFrame.session);
  chkEl.setChecked = async () => ({ changed: false });
  chkEl.readControlValue = async () => true;
  const chkRef = f.session.addRef(chkEl);
  beforeHook = async (ctx) => {
    if (ctx.action === 'wait') await navChild('unrelated-check');
  };
  const noOpCheck = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'check', ref: chkRef, checked: true },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  beforeHook = undefined;
  assert.equal(noOpCheck.isError, true);
  assert.equal(reported(noOpCheck).error, 'ActionabilityError');
  assert.equal(keys.includes('Enter'), false);

  // 3) Empty no-ref type does not arm newDocument.
  beforeHook = async (ctx) => {
    if (ctx.action === 'wait') await navChild('unrelated-empty-type');
  };
  const emptyType = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'type', text: '' },
      { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  beforeHook = undefined;
  assert.equal(emptyType.isError, true);
  assert.equal(reported(emptyType).error, 'ActionabilityError');
  assert.equal(keys.includes('Enter'), false);

  // 4) Empty fill/type DOM clear on an already-empty field does not arm newDocument; nonempty clear (Backspace) does.
  let hadSelection = false;
  f.chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `ed-${(p as { backendNodeId?: number }).backendNodeId}` },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'dom', hadSelection, resolvedToChild: false },
        },
      };
    }
    if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
      return { result: { type: 'boolean', value: true } };
    }
    return { result: { type: 'string', value: '' } };
  });
  const edRef = f.session.addRef(
    new Element(tab.mainFrame, 456, tab.mainFrame.generation, tab.mainFrame.session),
  );
  for (const nonEmpty of [false, true]) {
    hadSelection = nonEmpty;
    for (const action of ['fill', 'type'] as const) {
      keys.splice(0);
      beforeHook = async (ctx) => {
        if (ctx.action === 'wait') await navChild(`clear-${action}-${nonEmpty}`);
      };
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action,
            ref: edRef,
            text: '',
            clearStrategy: 'dom',
            ...(action === 'type' ? { replace: true } : {}),
          },
          { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
          { action: 'press_key', key: 'Enter' },
        ],
        timeout: 450,
        waitFor: 'none',
      });
      beforeHook = undefined;
      if (nonEmpty) {
        assert.equal(res.isError, undefined);
        assert.deepEqual(keys, ['Backspace', 'Enter']);
      } else {
        assert.equal(res.isError, true);
        assert.equal(reported(res).error, 'ActionabilityError');
        assert.equal(keys.includes('Enter'), false);
      }
    }
  }
});

test('dynamic target click aborts when a second same-named iframe appears during beforeAction', async (t) => {
  let hookBefore: ((action: string) => Promise<void>) | undefined;
  const f = await agentFixture(t, {
    beforeAction: async (ctx) => {
      await hookBefore?.(ctx.action);
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const emitNav = async (id: string, name: string, loaderId: string) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({ id, parentId: tab.mainFrame.id, name, loaderId, url: `https://oa.test/${loaderId}` }),
      tab.session.id,
    );
    for (let n = 0; n < 50; n++) {
      if (tab.frames.find((fr) => fr.id === id)?.loaderId === loaderId) return;
      await tick(5);
    }
  };
  await emitNav('slot-1', 'dup_slot', 'l1');
  let clicks = 0;
  f.chrome.handle('Input.dispatchMouseEvent', () => {
    clicks++;
  });
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
    {
      nodeId: '2',
      backendDOMNodeId: 420,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Approve' },
    },
  ]);
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'btn-420' } }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: [{ ok: true, value: { visible: true, enabled: true, text: 'Approve' } }],
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  hookBefore = async (action) => {
    if (action === 'click') {
      hookBefore = undefined;
      await emitNav('slot-2', 'dup_slot', 'l2');
    }
  };
  const res = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'click', frame: { name: 'dup_slot' }, target: { role: 'button', name: 'Approve' } },
    ],
  });
  assert.equal(res.isError, true);
  assert.equal(reported(res).error, 'ActionabilityError');
  assert.equal(clicks, 0);
});

test('main-frame navigation during beforeAction or Page.bringToFront stops press_key and modifier clicks', async (t) => {
  let beforeHook: ((ctx: { action: string }) => Promise<void> | void) | undefined;
  const f = await agentFixture(t, {
    beforeAction: (ctx) => beforeHook?.(ctx),
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const inputCount = () => f.chrome.commands.filter((c) => c.method.startsWith('Input.')).length;
  const navMain = async (loaderId: string) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({ id: tab.mainFrame.id, loaderId, url: `https://example.org/${loaderId}` }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && tab.mainFrame.loaderId !== loaderId; i++) await tick(5);
  };

  // 1) Navigation during beforeAction stops press_key.
  beforeHook = async (ctx) => {
    if (ctx.action === 'press_key') await navMain('nav-in-guard');
  };
  const startPackets = inputCount();
  const guardNav = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'wait', ms: 1 },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  beforeHook = undefined;
  assert.equal(guardNav.isError, true);
  assert.equal(reported(guardNav).error, 'StaleElementError');
  assert.equal(inputCount(), startPackets);

  // 2) Navigation during Page.bringToFront stops press_key.
  f.chrome.handle('Page.bringToFront', async () => {
    await navMain('nav-in-activate-key');
  });
  const actNavKey = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'wait', ms: 1 },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(actNavKey.isError, true);
  assert.equal(reported(actNavKey).error, 'StaleElementError');
  assert.equal(inputCount(), startPackets);

  // 3) Navigation during Page.bringToFront stops ref click with modifiers before holding Control.
  f.session.forgetFrontTab();
  const ref = f.session.addRef(
    new Element(tab.mainFrame, 401, tab.mainFrame.generation, tab.mainFrame.session),
  );
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'd1-probe' } }));
  f.chrome.handle('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: false } }));
  f.chrome.handle('Page.bringToFront', async () => {
    await navMain('nav-in-activate-mod');
  });
  const actNavMod = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', ref, modifiers: ['Control'] }],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(actNavMod.isError, true);
  assert.equal(reported(actNavMod).error, 'StaleElementError');
  assert.equal(inputCount(), startPackets);
});

test('dynamic select re-checks logical frame uniqueness before its mutating RPC', async (t) => {
  for (const conflict of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const navChild = async (id: string, loaderId: string) => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id,
          parentId: tab.mainFrame.id,
          name: 'wf_d2',
          loaderId,
          url: `https://example.org/${loaderId}`,
        }),
        tab.session.id,
      );
      for (let i = 0; i < 80; i++) {
        if (tab.frames.find((fr) => fr.id === id)?.loaderId === loaderId) return;
        await tick(5);
      }
    };
    await navChild('d2-c1', 'old');
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'combobox' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 402,
        },
      ],
    }));
    let probed = false;
    let mutated = false;
    f.chrome.handle('DOM.resolveNode', async () => {
      if (!probed) return { object: { type: 'object', objectId: 'cand' } };
      if (conflict) await navChild('d2-c2', 'ambig');
      return { object: { type: 'object', objectId: 'sel' } };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        probed = true;
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      if (fn.includes('inspectSelectElement')) {
        return { result: { type: 'object', value: { ok: true, mode: 'dom' } } };
      }
      if (fn.includes('matchedIndices')) {
        mutated = true;
        return {
          result: {
            type: 'object',
            value: { ok: true, values: ['yes'] },
          },
        };
      }
      return { result: { type: 'boolean', value: true } };
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'select',
          target: { role: 'combobox', name: 'Choice' },
          frame: { name: 'wf_d2' },
          values: ['yes'],
        },
      ],
      timeout: 450,
      waitFor: 'none',
    });
    assert.equal(mutated, !conflict);
    if (conflict) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).error, 'InputActionError');
      assert.equal(reported(res).causeError, 'ActionabilityError');
    } else {
      assert.equal(res.isError, undefined);
    }
  }
});

test('post-dispatch select and upload RPC timeouts report dispatch:sent and retryable:false', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-post-dispatch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'doc.txt'), 'payload', 'utf8');

  const f = await agentFixture(t, { uploadDir: dir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mkEl = (id: number) =>
    new Element(tab.mainFrame, id, tab.mainFrame.generation, tab.mainFrame.session);

  let selectSent = 0;
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'select-c1' } }));
  f.chrome.handle('Runtime.callFunctionOn', async (p) => {
    const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('inspectSelectElement')) {
      return { result: { type: 'object', value: { ok: true, mode: 'dom' } } };
    }
    if (fn.includes('matchedIndices')) {
      selectSent++;
      await tick(300);
      return {
        result: {
          type: 'object',
          value: { ok: true, values: ['yes'] },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  const selRes = reported(
    await f.tool('browser_act', {
      tabId,
      timeout: 140,
      waitFor: 'none',
      steps: [{ action: 'select', ref: f.session.addRef(mkEl(301)), values: ['yes'] }],
    }),
  );
  assert.equal(selectSent, 1);
  assert.equal(selRes.error, 'InputActionError');
  assert.equal(selRes.causeError, 'TimeoutError');
  assert.equal(selRes.retryable, false);
  assert.equal(selRes.dispatch, 'sent');
  assert.equal(selRes.actionCompleted, undefined);

  f.chrome.handle('DOM.setFileInputFiles', async () => {
    await tick(300);
    return undefined;
  });
  const upRes = reported(
    await f.tool('browser_act', {
      tabId,
      timeout: 140,
      waitFor: 'none',
      steps: [{ action: 'upload', ref: f.session.addRef(mkEl(302)), files: ['doc.txt'] }],
    }),
  );
  assert.equal(upRes.error, 'TimeoutError');
  assert.equal(upRes.retryable, false);
  assert.equal(upRes.dispatch, 'sent');
});

test('compound fill submit guards Enter against logical frame route drift after text insertion', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'e2a-child',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'e2a-child'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'e2a-child')!;
    let value = '';
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 501,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', (p) => ({
      object: { type: 'object', objectId: `n${(p as { backendNodeId?: number }).backendNodeId}` },
    }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      if (fn.includes('selectContent')) {
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
          },
        };
      }
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'string', value } };
    });
    f.chrome.handle('Input.insertText', async (p) => {
      value = String((p as { text?: string }).text ?? '');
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
        for (let i = 0; i < 80 && !child.url.endsWith('/other'); i++) await tick(5);
      }
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'fill',
          target: { role: 'textbox', name: 'Choice' },
          frame: { url: '*/old' },
          text: 'Note',
          submit: true,
          clearStrategy: 'dom',
        },
      ],
      timeout: 650,
      waitFor: 'none',
    });
    assert.equal(value, 'Note');
    assert.equal(keys.includes('Enter'), !drift);
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).textWritten, true);
      assert.equal(reported(res).submitted, false);
      assert.equal(reported(res).dispatch, 'sent');
      assert.equal(reported(res).retryable, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).stepResults[0]?.submitted, true);
    }
  }
});

test('human-mode keyboard select re-checks logical frame route after preparation RPC before sending arrows', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    tab.setInputPolicy({ mode: 'human' });
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'e2b-child',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'e2b-child'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'e2b-child')!;
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'combobox' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 511,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', (p) => ({
      object: { type: 'object', objectId: `n${(p as { backendNodeId?: number }).backendNodeId}` },
    }));
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      if (fn.includes('inspectSelectElement')) {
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
          for (let i = 0; i < 80 && !child.url.endsWith('/other'); i++) await tick(5);
        }
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'keyboard', delta: 1, targetIndex: 1, targetValue: 'yes' },
          },
        };
      }
      if (fn.includes('targetIndex')) return { result: { type: 'object', value: ['yes'] } };
      return { result: { type: 'boolean', value: true } };
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'select',
          target: { role: 'combobox', name: 'Choice' },
          frame: { url: '*/old' },
          values: ['yes'],
        },
      ],
      timeout: 650,
      waitFor: 'none',
    });
    assert.equal(keys.includes('ArrowDown'), !drift);
    if (drift) {
      assert.equal(res.isError, true);
    } else {
      assert.equal(res.isError, undefined);
    }
  }
});

test('batch dispatch:sent reflects genuine transport dispatch across expectations, mixed batches, and failed explicit waits', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);

  // Empty type + met expect omits dispatch:'sent'.
  const emptyMet = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'type', text: '' }],
      expect: { url: 'about:blank' },
      timeout: 450,
      waitFor: 'none',
    }),
  );
  assert.equal(emptyMet.expectation, 'met');
  assert.equal(emptyMet.dispatch, undefined);

  // Prior real input keeps dispatch:'sent' even when followed by a no-op empty type.
  const mixedMet = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Space' },
        { action: 'type', text: '' },
      ],
      expect: { url: 'about:blank' },
      timeout: 450,
      waitFor: 'none',
    }),
  );
  assert.equal(mixedMet.expectation, 'met');
  assert.equal(mixedMet.dispatch, 'sent');

  // Failed explicit wait step reports batch dispatch:'sent' iff an earlier step genuinely dispatched input.
  for (const sent of [true, false]) {
    const failedWait = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [
          sent ? { action: 'press_key', key: 'Space' } : { action: 'type', text: '' },
          { action: 'wait', url: '*/never' },
        ],
        timeout: 220,
        waitFor: 'none',
      }),
    );
    assert.equal(failedWait.failedStepIndex, 1);
    assert.equal(failedWait.error, 'TimeoutError');
    if (sent) assert.equal(failedWait.retryable, false);
    assert.equal(failedWait.dispatch, sent ? 'sent' : undefined);
  }
});

test('human-mode select re-verifies logical frame before final DOM fallback correction after arrow keyUp', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    tab.setInputPolicy({ mode: 'human' });
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-sel-fb',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-sel-fb'); i++) {
      await tick(5);
    }
    const child = tab.frames.find((fr) => fr.id === 'child-sel-fb')!;
    const keyTrace: string[] = [];
    class FakeSelect {
      isConnected = true;
      selectedIndex = 0;
      options: any[] = [
        { value: 'no', matches: () => false },
        { value: 'yes', matches: () => false },
      ];
      get selectedOptions() {
        return [this.options[this.selectedIndex]];
      }
      matches() {
        return false;
      }
      dispatchEvent() {
        return true;
      }
    }
    class FakeEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    const el = new FakeSelect();
    Object.defineProperty(el.options[1], 'selected', {
      set(v: boolean) {
        if (v) el.selectedIndex = 1;
      },
      get() {
        return el.selectedIndex === 1;
      },
    });
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: 'n1',
          ignored: false,
          role: { type: 'role', value: 'combobox' },
          name: { type: 'string', value: 'Choice' },
          backendDOMNodeId: 611,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'sel-611' } }));
    f.chrome.handle('Input.dispatchKeyEvent', async (p) => {
      if (p.type === 'rawKeyDown') keyTrace.push(String(p.key ?? ''));
      if (p.type === 'keyUp' && drift) {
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
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return {
          result: {
            type: 'object',
            value: [{ ok: true, value: { visible: true, enabled: true, text: 'Choice' } }],
          },
        };
      }
      if (fn.includes('inspectSelectElement')) {
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'keyboard', delta: 1, targetIndex: 1, targetValue: 'yes' },
          },
        };
      }
      if (fn.includes('targetIndex')) {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          { el, args, HTMLSelectElement: FakeSelect, Event: FakeEvent },
          { timeout: 100 },
        );
        return { result: { type: 'object', value } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'select',
          target: { role: 'combobox', name: 'Choice' },
          frame: { url: '*/old' },
          values: ['yes'],
        },
      ],
      timeout: 700,
      waitFor: 'none',
    });
    assert.ok(keyTrace.includes('ArrowDown'));
    assert.equal(el.selectedIndex, drift ? 0 : 1);
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).retryable, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('fill with submit:true aborts Enter when focus shifts to another element after text insertion', async (t) => {
  for (const moved of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const doc: { activeElement?: any } = {};
    const field = {
      nodeType: 1,
      tagName: 'INPUT',
      value: '',
      isConnected: true,
      getRootNode: () => doc,
    };
    const otherButton = {
      nodeType: 1,
      tagName: 'BUTTON',
      isConnected: true,
      getRootNode: () => doc,
    };
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 630, tab.mainFrame.generation, tab.mainFrame.session),
    );
    const sentKeys: Array<[string, string]> = [];
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'f630' } }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('selectContent')) {
        doc.activeElement = field;
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
          },
        };
      }
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          { el: field, args },
          { timeout: 80 },
        );
        return { result: { type: 'boolean', value } };
      }
      return { result: { type: 'string', value: field.value } };
    });
    f.chrome.handle('Input.insertText', (p) => {
      field.value = String((p as { text?: string }).text ?? '');
      if (moved) doc.activeElement = otherButton;
    });
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown') {
        sentKeys.push([String(p.key ?? ''), doc.activeElement === field ? 'field' : 'other']);
      }
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, text: 'Approved', submit: true, clearStrategy: 'dom' }],
      timeout: 700,
      waitFor: 'none',
    });
    assert.equal(field.value, 'Approved');
    assert.deepEqual(
      sentKeys.filter(([k]) => k === 'Enter'),
      moved ? [] : [['Enter', 'field']],
    );
    if (moved) {
      assert.equal(res.isError, true);
      const data = reported(res);
      assert.equal(data.textWritten, true);
      assert.equal(data.submitted, false);
      assert.equal(data.dispatch, 'sent');
      assert.equal(data.retryable, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('shortcut clear aborts Backspace when focus shifts between Select-All and Backspace', async (t) => {
  for (const moved of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const doc: { activeElement?: any } = {};
    const field = {
      nodeType: 1,
      tagName: 'INPUT',
      value: 'Draft',
      isConnected: true,
      getRootNode: () => doc,
    };
    const otherInput = {
      nodeType: 1,
      tagName: 'INPUT',
      value: 'KeepMe',
      isConnected: true,
      getRootNode: () => doc,
    };
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 631, tab.mainFrame.generation, tab.mainFrame.session),
    );
    const sentKeys: Array<[string, string]> = [];
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'f631' } }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('selectContent')) {
        doc.activeElement = field;
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
          },
        };
      }
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          { el: field, args },
          { timeout: 80 },
        );
        return { result: { type: 'boolean', value } };
      }
      return { result: { type: 'string', value: field.value } };
    });
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'keyUp' && String(p.key ?? '').toLowerCase() === 'a' && moved) {
        doc.activeElement = otherInput;
      }
      if (p.type === 'rawKeyDown') {
        const key = String(p.key ?? '');
        sentKeys.push([key, doc.activeElement === field ? 'field' : 'other']);
        if (key === 'Backspace') {
          if (doc.activeElement === field) field.value = '';
          else otherInput.value = '';
        }
      }
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, text: '', clearStrategy: 'shortcut' }],
      timeout: 700,
      waitFor: 'none',
    });
    assert.ok(sentKeys.some(([k]) => k.toLowerCase() === 'a'));
    assert.deepEqual(
      sentKeys.filter(([k]) => k === 'Backspace'),
      moved ? [] : [['Backspace', 'field']],
    );
    assert.equal(otherInput.value, 'KeepMe');
    if (moved) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).retryable, false);
      assert.equal(field.value, 'Draft');
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
      assert.equal(field.value, '');
    }
  }
});

test('fill(submit:true) re-verifies logical frame after async focus probe before sending Enter', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g1',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g1'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'child-g1')!;
    let value = '';
    let focusCheckedAfterInsert = false;
    const keys: string[] = [];
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: 'n1',
          ignored: false,
          role: { type: 'role', value: 'textbox' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 641,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'tb-641' } }));
    f.chrome.handle('Input.insertText', (p) => {
      value = String((p as { text?: string }).text ?? '');
    });
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown') keys.push(String(p.key ?? ''));
    });
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      if (fn.includes('selectContent')) {
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
          },
        };
      }
      if (fn.includes('activeElement') && value === 'Note' && !focusCheckedAfterInsert) {
        focusCheckedAfterInsert = true;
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
      }
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'string', value } };
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'fill',
          target: { role: 'textbox', name: 'Choice' },
          frame: { url: '*/old' },
          text: 'Note',
          submit: true,
          clearStrategy: 'dom',
        },
      ],
      timeout: 800,
      waitFor: 'none',
    });
    assert.equal(focusCheckedAfterInsert, true);
    assert.equal(value, 'Note');
    assert.equal(keys.includes('Enter'), !drift);
    if (drift) {
      assert.equal(res.isError, true);
      const data = reported(res);
      assert.equal(data.textWritten, true);
      assert.equal(data.submitted, false);
      assert.equal(data.dispatch, 'sent');
      assert.equal(data.retryable, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('human-mode select checks focus on each arrow keyDown and aborts before mutating sibling control or DOM fallback', async (t) => {
  for (const move of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    tab.setInputPolicy({ mode: 'human' });
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g3',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g3'); i++) await tick(5);
    const doc: { activeElement: any } = { activeElement: null };
    const domEvents: Array<[string, string]> = [];
    const arrowRecipients: string[] = [];
    class FakeSelect {
      isConnected = true;
      selectedIndex = 0;
      name: string;
      options: any[];
      constructor(name: string) {
        this.name = name;
        const owner = this;
        this.options = ['no', 'maybe', 'yes'].map((value, idx) => ({
          value,
          matches: () => false,
          get selected() {
            return owner.selectedIndex === idx;
          },
          set selected(v: boolean) {
            if (v) owner.selectedIndex = idx;
          },
        }));
      }
      matches() {
        return false;
      }
      getAttribute() {
        return null;
      }
      getRootNode() {
        return doc;
      }
      focus() {
        doc.activeElement = this;
      }
      dispatchEvent(ev: { type: string }) {
        domEvents.push([this.name, ev.type]);
      }
      get selectedOptions() {
        return this.options.filter((o) => o.selected);
      }
    }
    class FakeEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    const target = new FakeSelect('target');
    const sibling = new FakeSelect('sibling');
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: 'n1',
          ignored: false,
          role: { type: 'role', value: 'combobox' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: 642,
        },
      ],
    }));
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'sel-642' } }));
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && p.key === 'ArrowDown') {
        arrowRecipients.push(doc.activeElement.name);
        doc.activeElement.selectedIndex++;
      }
      if (p.type === 'keyUp' && move) sibling.focus();
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('spec.visible')) {
        return { result: { type: 'object', value: [{ ok: true, value: { visible: true } }] } };
      }
      if (
        fn.includes('inspectSelectElement') ||
        fn.includes('matchedIndices') ||
        fn.includes('targetIndex') ||
        fn.includes('activeElement')
      ) {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          { el: target, args, HTMLSelectElement: FakeSelect, Event: FakeEvent, document: doc },
          { timeout: 100 },
        );
        return { result: { type: typeof value, value } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'select',
          target: { role: 'combobox', name: 'Choice' },
          frame: { url: '*/old' },
          values: ['yes'],
        },
      ],
      timeout: 900,
      waitFor: 'none',
    });
    assert.deepEqual(arrowRecipients, move ? ['target'] : ['target', 'target']);
    assert.equal(sibling.selectedIndex, 0);
    assert.equal(target.selectedIndex, move ? 1 : 2);
    assert.deepEqual(domEvents, []);
    if (move) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).dispatch, 'sent');
      assert.equal(reported(res).retryable, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('HTML5 dragTo re-verifies source and target documents before dragEnter, dragOver, and drop across both intercept modes', async (t) => {
  for (const intercept of [true, false]) {
    for (const reloadAfter of ['dragEnter', 'dragOver', null] as const) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const childFrame = () => tab.frames.find((fr) => fr.id === 'child-drag');
      const commitChild = async (loaderId: string) => {
        f.chrome.emit(
          'Page.frameNavigated',
          mkNav({
            id: 'child-drag',
            parentId: tab.mainFrame.id,
            name: 'workflow',
            url: 'https://example.org/dropzone',
            loaderId,
          }),
          tab.session.id,
        );
        for (let i = 0; i < 80 && childFrame()?.loaderId !== loaderId; i++) await tick(5);
        assert.equal(childFrame()?.loaderId, loaderId);
      };
      await commitChild('old');
      const from = new Element(tab.mainFrame, 71, tab.mainFrame.generation, tab.mainFrame.session);
      const to = new Element(childFrame()!, 72, childFrame()!.generation, childFrame()!.session);
      from.clickablePoint = async () => ({ x: 5, y: 10 });
      (from as unknown as { localPoint: () => Promise<{ x: number; y: number }> }).localPoint =
        async () => ({ x: 5, y: 10 });
      to.clickablePoint = async () => ({ x: 100, y: 200 });
      f.chrome.handle('Input.setInterceptDrags', () => {
        if (!intercept) throw new ProtocolError('Input.setInterceptDrags', -32601, 'unsupported');
      });
      f.chrome.handle('Input.dispatchMouseEvent', () => {});
      const dragTrace: Array<[string, string | undefined]> = [];
      f.chrome.handle('Input.dispatchDragEvent', async (p) => {
        const type = String((p as { type?: string }).type ?? '');
        dragTrace.push([type, childFrame()?.loaderId]);
        if (type === reloadAfter) await commitChild('new');
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action: 'drag',
            from: f.session.addRef(from),
            to: f.session.addRef(to),
            mode: 'html5',
          },
        ],
        timeout: 1200,
        waitFor: 'none',
      });
      const data = reported(res);
      if (reloadAfter) {
        // Target-frame navigation interrupts the in-flight drag immediately while `dragCancel`
        // finishes inside the action's tracked cleanup (`browser.input` holds subsequent input).
        await tab.browser.input.run(async () => {});
        assert.equal(res.isError, true);
        assert.deepEqual(
          dragTrace.map(([type]) => type),
          reloadAfter === 'dragEnter'
            ? ['dragEnter', 'dragCancel']
            : ['dragEnter', 'dragOver', 'dragCancel'],
        );
        assert.equal(data.dispatch, 'sent');
        assert.equal(data.retryable, false);
        assert.equal(data.completedSteps, 0);
      } else {
        assert.equal(res.isError, undefined);
        assert.deepEqual(
          dragTrace.map(([type]) => type),
          ['dragEnter', 'dragOver', 'drop'],
        );
        assert.equal(data.completedSteps, 1);
      }
    }
  }
});

test('click re-verifies logical frame after final DOM.getNodeForLocation hit test before mousePressed', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-h1',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-h1'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'child-h1')!;
    let hits = 0;
    const packets: Array<[string, string]> = [];
    const register = f.chrome.handle.bind(f.chrome);
    scriptDom(
      {
        handle: (method: any, fn: any) =>
          register(method, async (p: any, ...rest: any[]) => {
            if (
              method === 'Runtime.callFunctionOn' &&
              String(p?.functionDeclaration ?? '').includes('spec.visible')
            ) {
              return {
                result: { type: 'object', value: [{ ok: true, value: { visible: true } }] },
              };
            }
            if (method === 'DOM.getNodeForLocation') {
              hits++;
              if (hits === 2 && drift) {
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
            }
            if (method === 'Input.dispatchMouseEvent') {
              packets.push([String(p?.type ?? ''), child.url]);
            }
            return fn(p, ...rest);
          }),
      } as unknown as ScriptedChrome,
      () => child.id,
    );
    f.chrome.handle('Accessibility.getFullAXTree', () => ({
      nodes: [
        {
          nodeId: '1',
          ignored: false,
          role: { type: 'role', value: 'button' },
          name: { type: 'computedString', value: 'Choice' },
          backendDOMNodeId: CONTROL,
        },
      ],
    }));

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'click', target: { role: 'button', name: 'Choice' }, frame: { url: '*/old' } },
      ],
      timeout: 1000,
      waitFor: 'none',
    });
    assert.ok(hits >= 2);
    assert.equal(child.url.endsWith('/other'), drift);
    assert.equal(
      packets.some(([type]) => type === 'mousePressed'),
      !drift,
    );
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).dispatch, undefined);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('select and upload blocked by connect.beforeSend do not falsely report dispatch:sent', async (t) => {
  for (const op of ['select', 'upload'] as const) {
    for (const deny of [true, false]) {
      let checked = 0;
      const isMutation = (method: string, params: unknown) =>
        op === 'upload'
          ? method === 'DOM.setFileInputFiles'
          : method === 'Runtime.callFunctionOn' &&
            String(
              (params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '',
            ).includes('matchedIndices');
      const f = await agentFixture(t, {
        uploadDir: process.cwd(),
        connect: {
          beforeSend: (method, params) => {
            if (isMutation(method, params)) {
              checked++;
              if (deny) throw new Error('Denied before sending');
            }
          },
        },
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 813, tab.mainFrame.generation, tab.mainFrame.session);
      scriptDom(f.chrome, () => tab.mainFrame.id);
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('inspectSelectElement')) {
          return { result: { type: 'object', value: { ok: true, mode: 'dom' } } };
        }
        if (isMutation('Runtime.callFunctionOn', p)) throw new Error('failure after dispatch');
        return { result: { type: 'boolean', value: true } };
      });
      f.chrome.handle('DOM.setFileInputFiles', () => {
        throw new Error('failure after dispatch');
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action: op,
            ref: f.session.addRef(el),
            ...(op === 'select' ? { values: ['b'] } : { files: ['package.json'] }),
          },
        ],
        timeout: 800,
        waitFor: 'none',
      });
      const data = reported(res);
      const sent = f.chrome.commands.some((c) => isMutation(c.method, c.params));
      assert.equal(checked, 1);
      assert.equal(sent, !deny);
      assert.equal(res.isError, true);
      assert.equal(data.dispatch === 'sent', sent);
      if (sent) assert.equal(data.retryable, false);
    }
  }
});

test('transport dispatch contract: beforeSend rejection vs post-dispatch failure across hover, wheel, DOM scroll, intoView, and browser_dialog', async (t) => {
  for (const mode of ['hover_ref', 'hover_point', 'wheel', 'dom', 'intoView', 'dialog'] as const) {
    for (const deny of [true, false]) {
      const matches = (method: string, params: unknown) => {
        const p = params as { type?: string; expression?: string } | undefined;
        if (mode === 'hover_ref' || mode === 'hover_point') {
          return method === 'Input.dispatchMouseEvent' && p?.type === 'mouseMoved';
        }
        if (mode === 'wheel') {
          return method === 'Input.dispatchMouseEvent' && p?.type === 'mouseWheel';
        }
        if (mode === 'dom') {
          return method === 'Runtime.evaluate' && String(p?.expression ?? '').includes('scrollBy(');
        }
        if (mode === 'intoView') {
          return method === 'DOM.scrollIntoViewIfNeeded';
        }
        return method === 'Page.handleJavaScriptDialog';
      };
      let checked = 0;
      const f = await agentFixture(t, {
        connect: {
          beforeSend: (method, params) => {
            if (matches(method, params)) {
              checked++;
              if (deny) throw new Error('Denied before sending');
            }
          },
        },
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const failAfterSend = () => {
        throw new Error('Failed after dispatch');
      };
      let res: CallToolResult;
      if (mode === 'dialog') {
        f.chrome.emit(
          'Page.javascriptDialogOpening',
          {
            type: 'confirm',
            frameId: tab.mainFrame.id,
            url: tab.url,
            message: 'Proceed?',
            hasBrowserHandler: true,
          },
          tab.session.id,
        );
        for (let i = 0; i < 80 && f.session.dialog(tab.id)?.message !== 'Proceed?'; i++) {
          await tick(5);
        }
        f.chrome.handle('Page.handleJavaScriptDialog', failAfterSend);
        res = await f.tool('browser_dialog', { tabId, accept: true, timeout: 800 });
      } else if (mode === 'hover_ref' || mode === 'hover_point') {
        scriptDom(f.chrome, () => tab.mainFrame.id);
        f.chrome.handle('Input.dispatchMouseEvent', (p) => {
          if (matches('Input.dispatchMouseEvent', p)) failAfterSend();
        });
        const ref = f.session.addRef(
          new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.mainFrame.session),
        );
        res = await f.tool('browser_act', {
          tabId,
          steps: [
            mode === 'hover_ref' ? { action: 'hover', ref } : { action: 'hover', x: 30, y: 40 },
          ],
          timeout: 800,
          waitFor: 'none',
        });
      } else if (mode === 'intoView') {
        const ref = f.session.addRef(
          new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.mainFrame.session),
        );
        f.chrome.handle('DOM.scrollIntoViewIfNeeded', failAfterSend);
        res = await f.tool('browser_act', {
          tabId,
          steps: [{ action: 'scroll', ref, to: 'intoView' }],
          timeout: 800,
          waitFor: 'none',
        });
      } else {
        tab.setInputPolicy({ scroll: mode });
        f.chrome.handle('DOM.getNodeForLocation', () => {
          throw new Error('no child hit');
        });
        mockLayoutMetrics(f.chrome, 800, 600, 2000);
        f.chrome.handle('Input.dispatchMouseEvent', (p) => {
          if (matches('Input.dispatchMouseEvent', p)) failAfterSend();
        });
        f.chrome.handle('Runtime.evaluate', (p) => {
          if (matches('Runtime.evaluate', p)) failAfterSend();
          return { result: { type: 'object', value: null } };
        });
        res = await f.tool('browser_act', {
          tabId,
          steps: [{ action: 'scroll', deltaY: 90 }],
          timeout: 800,
          waitFor: 'none',
        });
      }
      const data = reported(res);
      const sent = f.chrome.commands.some((c) => matches(c.method, c.params));
      assert.equal(checked, 1, `${mode} deny=${deny}: ${JSON.stringify(data)}`);
      assert.equal(sent, !deny, `${mode} deny=${deny}: ${JSON.stringify(data)}`);
      assert.equal(res.isError, true);
      assert.equal(data.dispatch === 'sent', sent, `${mode} deny=${deny}: ${JSON.stringify(data)}`);
      if (sent) assert.equal(data.retryable, false);
    }
  }
});

test('transport dispatch contract: newDocument timing, multi-event first-baseline stability, and zero-event non-inheritance across hover and scroll', async (t) => {
  const commitChild = async (
    f: Awaited<ReturnType<typeof agentFixture>>,
    tab: any,
    loaderId: string,
  ) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-dc',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId,
        url: `https://example.org/${loaderId}`,
      }),
      tab.session.id,
    );
    for (
      let i = 0;
      i < 80 && tab.frames.find((fr: any) => fr.id === 'child-dc')?.loaderId !== loaderId;
      i++
    ) {
      await tick(5);
    }
  };

  // 1. Hover (ref & point), DOM scroll, wheel scroll, and intoView:
  //    - reload before first real dispatch (even with prior Tab step!) must NOT release Enter
  //    - reload after first real dispatch (including multi-event human hover/wheel/intoView!) MUST release Enter
  for (const kind of ['hover_ref', 'hover_point', 'wheel', 'dom', 'intoView'] as const) {
    for (const timing of ['before', 'after_first'] as const) {
      let beforeHook: ((action: string) => Promise<void>) | undefined;
      const f = await agentFixture(t, {
        beforeAction: async (ctx) => {
          await beforeHook?.(ctx.action);
        },
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      await commitChild(f, tab, 'old');
      const keys: string[] = [];
      let realPackets = 0;

      let scriptedDom: ReturnType<typeof scriptDom> | undefined;
      if (kind === 'hover_ref' || kind === 'hover_point') {
        // Multi-event human move verifies later mouseMoved packets never overwrite the first baseline.
        tab.setInputPolicy({
          mode: 'human',
          moveSteps: [3, 3],
          moveDuration: [0, 0],
          pause: [0, 0],
        });
        scriptedDom = scriptDom(f.chrome, () => tab.mainFrame.id);
        scriptedDom.box = { x: 200, y: 200, w: 800, h: 600 };
      } else if (kind === 'wheel') {
        tab.setInputPolicy({
          scroll: 'wheel',
          mode: 'human',
          seed: 42,
          wheelProfile: 'wheel',
          wheelNotch: 120,
          pause: [0, 0],
        });
        f.chrome.handle('DOM.getNodeForLocation', () => {
          throw new Error('no child hit');
        });
        mockLayoutMetrics(f.chrome, 800, 600, 2000);
      } else if (kind === 'dom') {
        tab.setInputPolicy({ scroll: 'dom' });
        f.chrome.handle('DOM.getNodeForLocation', () => {
          throw new Error('no child hit');
        });
        mockLayoutMetrics(f.chrome, 800, 600, 2000);
        f.chrome.handle('Page.createIsolatedWorld', async () => {
          if (timing === 'before') await commitChild(f, tab, 'new');
          return { executionContextId: 11 };
        });
      } else {
        // intoView in human mode with offscreen box exercises wheelIntoView + DOM.scrollIntoViewIfNeeded.
        tab.setInputPolicy({
          mode: 'human',
          scroll: 'wheel',
          scrollSteps: [2, 2],
          moveSteps: [1, 1],
          moveDuration: [0, 0],
          pressDelay: [0, 0],
          pause: [0, 0],
        });
        scriptedDom = scriptDom(f.chrome, () => tab.mainFrame.id);
        scriptedDom.box = { x: 50, y: 900, w: 800, h: 600 };
      }

      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown') keys.push(String(p.key ?? ''));
      });
      f.chrome.handle('Input.dispatchMouseEvent', async (p) => {
        const type = String(p?.type ?? '');
        const isTarget =
          ((kind === 'hover_ref' || kind === 'hover_point') && type === 'mouseMoved') ||
          ((kind === 'wheel' || kind === 'intoView') && type === 'mouseWheel');
        if (isTarget) {
          realPackets++;
          if (kind === 'intoView' && scriptedDom) {
            scriptedDom.box = { x: 200, y: 200, w: 800, h: 600 };
          }
          if (timing === 'after_first' && realPackets === 1) {
            await commitChild(f, tab, 'new');
          }
        }
      });
      f.chrome.handle('Runtime.evaluate', async (p) => {
        if (kind === 'dom' && String(p?.expression ?? '').includes('scrollBy(')) {
          realPackets++;
          if (timing === 'after_first') await commitChild(f, tab, 'new');
        }
        return { result: { type: 'undefined' } };
      });
      f.chrome.handle('DOM.scrollIntoViewIfNeeded', async () => {
        if (kind === 'intoView') {
          realPackets++;
          if (timing === 'after_first' && realPackets === 1) await commitChild(f, tab, 'new');
        }
      });

      beforeHook = async (action) => {
        if (timing === 'before' && kind !== 'dom' && (action === 'hover' || action === 'scroll')) {
          beforeHook = undefined;
          await commitChild(f, tab, 'new');
        }
      };

      const ref = f.session.addRef(
        new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const targetStep =
        kind === 'hover_ref'
          ? { action: 'hover', ref }
          : kind === 'hover_point'
            ? { action: 'hover', x: 41, y: 52 }
            : kind === 'wheel'
              ? { action: 'scroll', deltaY: 240 }
              : kind === 'dom'
                ? { action: 'scroll', deltaY: 150 }
                : { action: 'scroll', ref, to: 'intoView' };

      const steps = [
        ...(timing === 'before' ? [{ action: 'press_key', key: 'Tab' }] : []),
        targetStep,
        { action: 'wait', frame: { name: 'workflow' }, newDocument: true },
        { action: 'press_key', key: 'Enter' },
      ];
      const res = await f.tool('browser_act', {
        tabId,
        steps,
        waitFor: 'none',
        timeout: 650,
      });
      const minPackets = kind === 'dom' ? 1 : 2;
      assert.ok(
        realPackets >= minPackets,
        `${kind} ${timing}: expected >=${minPackets} target packets, got ${realPackets}`,
      );
      assert.equal(
        keys.includes('Enter'),
        timing === 'after_first',
        `${kind} ${timing}: ${JSON.stringify({ keys, realPackets, res: reported(res) })}`,
      );
      if (timing === 'after_first') {
        assert.equal(res.isError, undefined);
        assert.equal(reported(res).completedSteps, 3);
      } else {
        assert.equal(res.isError, true);
        assert.equal(reported(res).failedStepAction, 'wait');
      }
    }
  }

  // 2. Zero-event wheel rounding (deltaY: 1 with wheelNotch: 120) after prior Tab step must NOT
  //    inherit Tab's baseline or release Enter, while keeping monotonic batch dispatch:'sent'.
  for (const deltaY of [1, 120]) {
    let waitHook: (() => Promise<void>) | undefined;
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (ctx.action === 'wait') await waitHook?.();
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    await commitChild(f, tab, 'old');
    tab.setInputPolicy({
      scroll: 'wheel',
      mode: 'human',
      seed: 42,
      wheelProfile: 'wheel',
      wheelNotch: 120,
      pause: [0, 0],
    });
    f.chrome.handle('DOM.getNodeForLocation', () => {
      throw new Error('no child hit');
    });
    mockLayoutMetrics(f.chrome, 800, 600, 2000);
    const keys: string[] = [];
    let wheelEvents = 0;
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown') keys.push(String(p.key ?? ''));
    });
    f.chrome.handle('Input.dispatchMouseEvent', (p) => {
      if (p?.type === 'mouseWheel') wheelEvents++;
    });
    waitHook = async () => {
      waitHook = undefined;
      await commitChild(f, tab, 'new');
    };
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Tab' },
        { action: 'scroll', deltaY },
        { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
        { action: 'press_key', key: 'Enter' },
      ],
      waitFor: 'none',
      timeout: 500,
    });
    assert.equal(wheelEvents, deltaY === 120 ? 1 : 0);
    assert.equal(keys.includes('Enter'), deltaY === 120);
    if (deltaY === 1) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).dispatch, 'sent', 'monotonic batch dispatch from Tab preserved');
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).completedSteps, 4);
    }
  }
});

test('OOPIF hover registers hit-delivery pointer movement without duplicating moves or affecting click', async (t) => {
  for (const scenario of ['hover', 'click', 'hoverFailure', 'hoverDenied'] as const) {
    let beforeSendHook: ((method: string, params: Record<string, unknown>) => void) | undefined;
    const f = await agentFixture(t, {
      connect: {
        beforeSend: (method, params) =>
          beforeSendHook?.(method, (params ?? {}) as Record<string, unknown>),
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'oopif-workflow',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (
      let i = 0;
      i < 80 && tab.frames.find((fr) => fr.id === 'oopif-workflow')?.loaderId !== 'old';
      i++
    ) {
      await tick(5);
    }
    const oop = await tab.browser.attachSession(tab.id);
    tab.framesManager.track(oop);
    const child = new Frame(tab.framesManager, 'oopif-frame', oop);
    child.parentId = tab.mainFrame.id;
    tab.framesManager.frames.set(child.id, child);
    const ref = f.session.addRef(new Element(child, 55, child.generation, oop));

    let hit = false;
    let armed = 0;
    const trace: string[] = [];
    const box = [100, 100, 300, 100, 300, 300, 100, 300];
    f.chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'oop-el' } }));
    f.chrome.handle('Runtime.releaseObjectGroup', () => {});
    f.chrome.handle('Runtime.releaseObject', () => {});
    f.chrome.handle('DOM.getContentQuads', () => ({ quads: [[0, 0, 20, 0, 20, 20, 0, 20]] }));
    f.chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 77 }));
    f.chrome.handle('DOM.getBoxModel', () => ({
      model: { content: box, padding: box, border: box, margin: box, width: 200, height: 200 },
    }));
    f.chrome.handle('Runtime.evaluate', () => ({
      result: { type: 'object', value: { width: 200, height: 200 } },
    }));
    mockLayoutMetrics(f.chrome, 800, 600, 600);
    f.chrome.handle('DOM.getNodeForLocation', () => ({
      backendNodeId: 77,
      frameId: tab.mainFrame.id,
    }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String(p.functionDeclaration ?? '');
      if (fn.includes('valid:'))
        return { result: { type: 'object', value: { valid: true, u: 0.5, v: 0.5 } } };
      if (fn.includes('addEventListener("mousemove"')) {
        armed++;
        return { result: { type: 'object', objectId: 'probe' } };
      }
      if (fn === 'function(){return this.hit}') return { result: { type: 'boolean', value: hit } };
      if (fn === 'function(){this.remove()}') return { result: { type: 'undefined' } };
      return { result: { type: 'boolean', value: true } };
    });
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown') trace.push(String(p.key ?? ''));
    });
    const commitWorkflowNew = async () => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: 'oopif-workflow',
          parentId: tab.mainFrame.id,
          name: 'workflow',
          loaderId: 'new',
          url: 'https://example.org/new',
        }),
        tab.session.id,
      );
      for (
        let i = 0;
        i < 80 && tab.frames.find((fr) => fr.id === 'oopif-workflow')?.loaderId !== 'new';
        i++
      ) {
        await tick(5);
      }
    };
    beforeSendHook = (method, p) => {
      if (
        scenario === 'hoverDenied' &&
        method === 'Input.dispatchMouseEvent' &&
        p.type === 'mouseMoved'
      ) {
        throw new Error('policy rejection');
      }
    };
    f.chrome.handle('Input.dispatchMouseEvent', async (p) => {
      const type = String(p.type ?? '');
      trace.push(type);
      if (type === 'mouseMoved') {
        hit = p.x === 110 && p.y === 110;
        if (scenario === 'hoverFailure') throw new Error('failure after dispatch');
        if (scenario === 'hover') await commitWorkflowNew();
      }
      if (type === 'mousePressed' && scenario === 'click') await commitWorkflowNew();
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: scenario === 'click' ? 'click' : 'hover', ref },
        { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
        { action: 'press_key', key: 'Enter' },
      ],
      waitFor: 'none',
      timeout: 900,
    });
    const r = reported(res);
    assert.equal(armed, 1, `${scenario}: probe should arm once`);
    assert.equal(
      trace.filter((k) => k === 'mouseMoved').length,
      scenario === 'hoverDenied' ? 0 : 1,
      `${scenario}: expected single non-duplicated OOPIF pointer move`,
    );
    if (scenario === 'hoverDenied' || scenario === 'hoverFailure') {
      assert.equal(res.isError, true, scenario);
      assert.equal(r.dispatch === 'sent', scenario === 'hoverFailure', scenario);
      if (scenario === 'hoverFailure') assert.equal(r.retryable, false, scenario);
    } else {
      assert.equal(hit, true, scenario);
      assert.equal(res.isError, undefined, scenario);
      assert.equal(trace.includes('Enter'), true, scenario);
      assert.equal(r.completedSteps, 3, scenario);
    }
  }
});

test('modifier-held click separates modifier dispatch fact from mousePressed navigation baseline', async (t) => {
  for (const byRef of [true, false]) {
    for (const timing of ['preparation', 'press', 'double_press', 'veto'] as const) {
      let beforeSendHook: ((method: string, params: Record<string, unknown>) => void) | undefined;
      const f = await agentFixture(t, {
        connect: {
          beforeSend: (method, params) =>
            beforeSendHook?.(method, (params ?? {}) as Record<string, unknown>),
        },
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      if (timing === 'double_press') {
        tab.setInputPolicy({
          mode: 'human',
          seed: 510762648,
          scroll: 'dom',
          moveSteps: [1, 1],
          moveDuration: [0, 0],
          pressDelay: [0, 0],
          pause: [0, 0],
        });
      }
      const navChild = async (loaderId: string) => {
        f.chrome.emit(
          'Page.frameNavigated',
          mkNav({
            id: 'mod-child',
            parentId: tab.mainFrame.id,
            name: 'workflow',
            loaderId,
            url: `https://example.org/${loaderId}`,
          }),
          tab.session.id,
        );
        for (
          let i = 0;
          i < 80 && tab.frames.find((fr) => fr.id === 'mod-child')?.loaderId !== loaderId;
          i++
        ) {
          await tick(5);
        }
      };
      await navChild('old');
      const ref = f.session.addRef(
        new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.mainFrame.session),
      );
      scriptDom(f.chrome, () => tab.mainFrame.id);
      const events: string[] = [];
      let pressCount = 0;
      if (timing === 'veto') {
        beforeSendHook = (method, p) => {
          if (method === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') {
            throw new Error('press denied');
          }
        };
      }
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown') events.push(String(p.key ?? ''));
      });
      f.chrome.handle('Input.dispatchMouseEvent', async (p) => {
        const type = String(p.type ?? '');
        events.push(type);
        if (timing === 'preparation' && type === 'mouseMoved') await navChild('new');
        if (type === 'mousePressed') {
          pressCount++;
          if ((timing === 'press' || timing === 'double_press') && pressCount === 1) {
            await navChild('new');
          }
        }
      });

      const target = byRef
        ? { action: 'click', ref, modifiers: ['Control'] }
        : { action: 'click_at', x: 48, y: 26, modifiers: ['Control'] };
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          { ...target, ...(timing === 'double_press' ? { clickCount: 2 } : {}) },
          { action: 'wait', frame: { name: 'workflow' }, newDocument: true },
          { action: 'press_key', key: 'Enter' },
        ],
        waitFor: 'none',
        timeout: 600,
      });
      const r = reported(res);
      if (timing === 'veto') {
        assert.equal(res.isError, true);
        assert.equal(events.includes('Control'), true);
        assert.equal(events.includes('mousePressed'), false);
        assert.equal(r.failedStepIndex, 0);
        assert.equal(r.dispatch, 'sent');
        assert.equal(r.retryable, false);
        continue;
      }
      assert.equal(
        pressCount,
        timing === 'double_press' ? 2 : 1,
        `${byRef ? 'click' : 'click_at'} ${timing}: ${JSON.stringify({ events, r })}`,
      );
      const expectEnter = timing === 'press' || timing === 'double_press';
      assert.equal(
        events.includes('Enter'),
        expectEnter,
        `${byRef ? 'click' : 'click_at'} ${timing}: ${JSON.stringify({ events, r })}`,
      );
      if (expectEnter) {
        assert.equal(res.isError, undefined);
        assert.equal(r.completedSteps, 3);
      } else {
        assert.equal(res.isError, true);
        assert.equal(r.failedStepAction, 'wait');
        assert.equal(r.dispatch, 'sent');
      }
    }
  }
});

test('human select rearms newDocument baseline at first arrow key without overwriting on subsequent arrows', async (t) => {
  for (const timing of ['focus', 'firstArrow', 'secondArrow', 'never', 'dom'] as const) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    tab.setInputPolicy({
      mode: timing === 'dom' ? 'instant' : 'human',
      seed: 9,
      scroll: 'dom',
      pressDelay: [0, 0],
      pause: [0, 0],
    });
    const navChild = async (loaderId: string) => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: 'sel-child',
          parentId: tab.mainFrame.id,
          name: 'workflow',
          loaderId,
          url: `https://example.org/${loaderId}`,
        }),
        tab.session.id,
      );
      for (
        let i = 0;
        i < 80 && tab.frames.find((fr) => fr.id === 'sel-child')?.loaderId !== loaderId;
        i++
      ) {
        await tick(5);
      }
    };
    await navChild('old');

    const trace: string[] = [];
    const doc: { activeElement: unknown } = { activeElement: null };
    class HTMLSelectElement {
      isConnected = true;
      selectedIndex = 0;
      options: Array<{ value: string; matches: () => boolean; selected: boolean }>;
      constructor() {
        const owner = this;
        this.options = ['no', 'maybe', 'yes'].map((value, idx) => ({
          value,
          matches: () => false,
          get selected() {
            return owner.selectedIndex === idx;
          },
          set selected(v: boolean) {
            if (v) owner.selectedIndex = idx;
          },
        }));
      }
      matches() {
        return false;
      }
      getAttribute() {
        return null;
      }
      getRootNode() {
        return doc;
      }
      focus() {
        doc.activeElement = this;
      }
      dispatchEvent(ev: { type: string }) {
        trace.push(ev.type);
      }
      get selectedOptions() {
        return this.options.filter((o) => o.selected);
      }
    }

    const el = new HTMLSelectElement();
    const ref = f.session.addRef(
      new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.mainFrame.session),
    );
    scriptDom(f.chrome, () => tab.mainFrame.id);
    f.chrome.handle('Input.dispatchKeyEvent', async (p) => {
      if (p.type !== 'rawKeyDown') return;
      const key = String(p.key ?? '');
      trace.push(key);
      if (key === 'ArrowDown') {
        el.selectedIndex++;
        if (
          (el.selectedIndex === 1 && timing === 'firstArrow') ||
          (el.selectedIndex === 2 && timing === 'secondArrow')
        ) {
          await navChild('new');
        }
      }
    });
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String(p.functionDeclaration ?? '');
      if (
        fn.includes('inspectSelectElement') ||
        fn.includes('matchedIndices') ||
        fn.includes('targetIndex') ||
        fn.includes('activeElement')
      ) {
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          {
            el,
            args: (p.arguments ?? []).map((a) => a.value),
            HTMLSelectElement,
            Event,
            document: doc,
          },
          { timeout: 100 },
        ) as Record<string, unknown>;
        if (fn.includes('inspectSelectElement')) {
          trace.push(String(value.mode ?? ''));
        } else if (fn.includes('matchedIndices')) {
          if (timing === 'dom') await navChild('new');
        } else if (fn.includes('activeElement') && !trace.includes('focus')) {
          trace.push('focus');
          if (timing === 'focus') {
            await navChild('new');
            assert.equal(el.selectedIndex, 0);
            assert.equal(trace.includes('ArrowDown'), false);
          }
        }
        return { result: { type: typeof value, value } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'select', ref, values: ['yes'] },
        { action: 'wait', frame: { name: 'workflow' }, newDocument: true },
        { action: 'press_key', key: 'Enter' },
      ],
      waitFor: 'none',
      timeout: 800,
    });
    const r = reported(res);
    const evidence = `${timing}: ${JSON.stringify({ trace, r })}`;
    assert.equal(el.selectedIndex, 2, evidence);
    if (timing !== 'dom') {
      assert.equal(trace.filter((k) => k === 'ArrowDown').length, 2, evidence);
      assert.deepEqual(trace.slice(0, 3), ['keyboard', 'focus', 'ArrowDown'], evidence);
    }
    const expectPass = timing === 'firstArrow' || timing === 'secondArrow' || timing === 'dom';
    assert.equal(trace.includes('Enter'), expectPass, evidence);
    if (expectPass) {
      assert.equal(res.isError, undefined, evidence);
      assert.equal(r.completedSteps, 3, evidence);
    } else {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.failedStepAction, 'wait', evidence);
      assert.equal(r.dispatch, 'sent', evidence);
    }
  }
});

test('fill/type submit guards Enter char and shortcut Select-All guards keyDown after modifier focus loss', async (t) => {
  // 1. Focus loss on Enter rawKeyDown blocks misdirected Enter char while still releasing keyUp.
  for (const action of ['fill', 'type'] as const) {
    for (const moved of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 620, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const doc: { activeElement?: unknown } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const field = Object.assign(new HTMLInputElement(), {
        isConnected: true,
        nodeType: 1,
        tagName: 'INPUT',
        type: 'text',
        value: '',
        getRootNode: () => doc,
        getAttribute: () => null,
        isContentEditable: false,
      });
      doc.activeElement = field;
      const packets: Array<[string, string]> = [];
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n620' } }));
      f.chrome.handle('Runtime.releaseObjectGroup', () => {});
      f.chrome.handle('Input.insertText', (p) => {
        field.value = String((p as { text?: string }).text ?? '');
      });
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('selectContent')) {
          return {
            result: {
              type: 'object',
              value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
            },
          };
        }
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          {
            el: field,
            args,
            document: doc,
            HTMLInputElement,
            HTMLTextAreaElement,
            HTMLSelectElement,
          },
          { timeout: 120 },
        );
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.key !== 'Enter') return;
        const type = String(p.type ?? '');
        packets.push([type, doc.activeElement === field ? 'intended' : 'other']);
        if (moved && type === 'rawKeyDown') {
          doc.activeElement = { tagName: 'TEXTAREA', isConnected: true };
        }
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [{ action, ref, text: 'X', submit: true }],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${action} moved=${moved}: ${JSON.stringify({ packets, r })}`;
      assert.equal(field.value, 'X', evidence);
      assert.deepEqual(packets[0], ['rawKeyDown', 'intended'], evidence);
      assert.equal(
        packets.some(([type]) => type === 'keyUp'),
        true,
        evidence,
      );
      assert.deepEqual(
        packets.filter(([type]) => type === 'char'),
        moved ? [] : [['char', 'intended']],
        evidence,
      );
      if (moved) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.dispatch, 'sent', evidence);
        assert.equal(r.retryable, false, evidence);
        assert.equal(r.submitted, 'unknown', evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.stepResults[0].submitted, true, evidence);
      }
    }
  }

  // 2. Focus loss on Select-All modifier rawKeyDown blocks 'a' and Backspace across fill and type.
  for (const action of ['fill', 'type'] as const) {
    for (const shift of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 621, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const doc: { activeElement?: unknown } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const field = Object.assign(new HTMLInputElement(), {
        isConnected: true,
        nodeType: 1,
        tagName: 'INPUT',
        type: 'text',
        value: 'before',
        getRootNode: () => doc,
        getAttribute: () => null,
        isContentEditable: false,
      });
      doc.activeElement = field;
      const packets: Array<[string, string]> = [];
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n621' } }));
      f.chrome.handle('Runtime.releaseObjectGroup', () => {});
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('selectContent')) {
          return {
            result: {
              type: 'object',
              value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
            },
          };
        }
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          {
            el: field,
            args,
            document: doc,
            HTMLInputElement,
            HTMLTextAreaElement,
            HTMLSelectElement,
          },
          { timeout: 120 },
        );
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        const type = String(p.type ?? '');
        const key = String(p.key ?? '');
        packets.push([type, key]);
        if (shift && (key === 'Meta' || key === 'Control') && type === 'rawKeyDown') {
          doc.activeElement = { tagName: 'INPUT', isConnected: true, value: 'sibling' };
        }
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action,
            ref,
            text: '',
            ...(action === 'type' ? { replace: true } : {}),
            clearStrategy: 'shortcut',
          },
        ],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${action} shift=${shift}: ${JSON.stringify({ packets, r })}`;
      assert.equal(
        packets.some(([type, key]) => type === 'keyUp' && (key === 'Meta' || key === 'Control')),
        true,
        evidence,
      );
      assert.equal(
        packets.some(([type, key]) => type === 'rawKeyDown' && key.toLowerCase() === 'a'),
        !shift,
        evidence,
      );
      assert.equal(
        packets.some(([type, key]) => type === 'rawKeyDown' && key === 'Backspace'),
        !shift,
        evidence,
      );
      if (shift) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.dispatch, 'sent', evidence);
        assert.equal(r.retryable, false, evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.completedSteps, 1, evidence);
      }
    }
  }
});

test('focus probes reuse one action-scoped handle and defer releaseObjectGroup until InputAction finishes', async (t) => {
  for (const scenario of ['fill', 'type', 'submit', 'char', 'clear'] as const) {
    for (const move of [true, false]) {
      const dir = await mkdtemp(join(tmpdir(), 'scdp-m1-focus-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const payload = 'test-draft';
      await writeFile(join(dir, 'draft.txt'), payload, 'utf8');
      const f = await agentFixture(t, { uploadDir: dir });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 630, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const doc: { activeElement?: any } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const field = Object.assign(new HTMLInputElement(), {
        isConnected: true,
        nodeType: 1,
        tagName: 'INPUT',
        type: 'text',
        value: '',
        getRootNode: () => doc,
        getAttribute: () => null,
        matches: () => false,
        focus() {
          doc.activeElement = this;
        },
        select() {},
      });
      const other = { value: '', tagName: 'INPUT', nodeType: 1, isConnected: true };
      doc.activeElement = field;

      let focusReads = 0;
      let focusGroup: string | undefined;
      let resolveNodeCount = 0;
      let releasedCount = 0;
      let writeDone = false;
      let rawEnter = false;
      const packets: string[] = [];

      f.chrome.handle('DOM.resolveNode', (p) => {
        resolveNodeCount++;
        return {
          object: {
            type: 'object',
            objectId: `n${String((p as { backendNodeId?: number }).backendNodeId)}`,
          },
        };
      });
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          {
            el: field,
            args,
            document: doc,
            HTMLInputElement,
            HTMLTextAreaElement,
            HTMLSelectElement,
          },
          { timeout: 120 },
        );
        if (fn.includes('activeElement') && value === true) {
          if (!((scenario === 'submit' && !writeDone) || (scenario === 'char' && !rawEnter))) {
            focusReads++;
            focusGroup = (p as { objectGroup?: string }).objectGroup;
          }
        }
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', (p) => {
        const group = (p as { objectGroup?: string }).objectGroup;
        if (group && group === focusGroup) {
          releasedCount++;
          packets.push('release-focus-handle');
          if (move) doc.activeElement = other;
        }
      });
      f.chrome.handle('Input.insertText', (p) => {
        packets.push(`insert:${doc.activeElement === field ? 'target' : 'other'}`);
        doc.activeElement.value += String((p as { text?: string }).text ?? '');
        writeDone = true;
      });
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        const type = String(p.type ?? '');
        const key = String(p.key ?? '');
        packets.push(`${type}:${key}:${doc.activeElement === field ? 'target' : 'other'}`);
        if (key === 'Enter' && type === 'rawKeyDown') rawEnter = true;
      });

      const submit = scenario === 'submit' || scenario === 'char';
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action: scenario === 'type' ? 'type' : 'fill',
            ref,
            textFile: 'draft.txt',
            submit,
            ...(scenario === 'clear' ? { clearStrategy: 'shortcut' } : {}),
          },
        ],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${scenario} move=${move}: ${JSON.stringify({ focusReads, resolveNodeCount, releasedCount, packets, r })}`;
      assert.ok(focusReads > 0, evidence);
      assert.ok(releasedCount >= 1, `${evidence}: action cleanup must release cached focus handle`);
      assert.equal(other.value, '', evidence);
      assert.equal(
        packets.some((x) => x.endsWith(':other') && !x.startsWith('keyUp:')),
        false,
        evidence,
      );
      if (scenario === 'type') {
        // Multi-char type reuses one focus handle across all characters instead of resolving per key.
        assert.ok(focusReads >= payload.length, evidence);
        assert.ok(resolveNodeCount <= 4, `${evidence}: expected bounded resolveNode calls`);
      }
      if (!move) {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.completedSteps, 1, evidence);
        assert.equal(field.value, payload, evidence);
        if (submit) assert.equal(r.stepResults[0].submitted, true, evidence);
      }
    }
  }
});

test('browser_act shares one remaining deadline across approval, activation, cleanup, submit, and press_key repeats', async (t) => {
  // 1. Delayed focus or value-readback cleanup past deadline stops submit Enter with submitted:false.
  for (const which of ['focusCleanup', 'valueCleanup', 'normal'] as const) {
    const dir = await mkdtemp(join(tmpdir(), 'scdp-n1-submit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'draft.txt'), 'draft', 'utf8');
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 660, tab.mainFrame.generation, tab.mainFrame.session),
    );
    const doc: { activeElement?: unknown } = {};
    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}
    const field = Object.assign(new HTMLInputElement(), {
      isConnected: true,
      nodeType: 1,
      tagName: 'INPUT',
      type: 'text',
      value: '',
      getRootNode: () => doc,
      getAttribute: () => null,
      matches: () => false,
      focus() {
        doc.activeElement = this;
      },
      select() {},
    });
    doc.activeElement = field;
    let focusGroup: string | undefined;
    let verificationGroup: string | undefined;
    let paused = false;
    const keys: string[] = [];

    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n660' } }));
    f.chrome.handle('Input.insertText', (p) => {
      field.value = String((p as { text?: string }).text ?? '');
    });
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
        (a) => a.value,
      );
      const value = runInNewContext(
        `(${fn}).apply(el, args)`,
        {
          el: field,
          args,
          document: doc,
          HTMLInputElement,
          HTMLTextAreaElement,
          HTMLSelectElement,
        },
        { timeout: 120 },
      ) as Record<string, unknown> | boolean;
      if (fn.includes('activeElement') && value === true) {
        focusGroup = (p as { objectGroup?: string }).objectGroup;
      }
      if (
        value &&
        typeof value === 'object' &&
        value.matches === true &&
        value.connected === true
      ) {
        verificationGroup = (p as { objectGroup?: string }).objectGroup;
      }
      return { result: { type: typeof value, value } };
    });
    f.chrome.handle('Runtime.releaseObjectGroup', async (p) => {
      const g = (p as { objectGroup?: string }).objectGroup;
      if (
        !paused &&
        g &&
        ((which === 'focusCleanup' && g === focusGroup) ||
          (which === 'valueCleanup' && g === verificationGroup))
      ) {
        paused = true;
        await tick(350);
      }
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, textFile: 'draft.txt', submit: true }],
      timeout: 200,
      waitFor: 'none',
    });
    const r = reported(res);
    const evidence = `${which}: ${JSON.stringify({ paused, keys, r })}`;
    assert.equal(field.value, 'draft', evidence);
    assert.equal(paused, which !== 'normal', evidence);
    if (which === 'normal') {
      assert.equal(res.isError, undefined, evidence);
      assert.deepEqual(keys, ['Enter'], evidence);
    } else {
      assert.equal(res.isError, true, evidence);
      assert.deepEqual(keys, [], evidence);
      assert.equal(r.dispatch, 'sent', evidence);
      assert.equal(r.retryable, false, evidence);
      assert.equal(r.textWritten, true, evidence);
      assert.equal(r.submitted, false, evidence);
    }
  }

  // 2. Slow beforeAction approval or Page.bringToFront activation past deadline dispatches zero keys.
  for (const mode of ['approval', 'activation', 'normal'] as const) {
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (mode === 'approval' && ctx.action === 'press_key') await tick(320);
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    if (mode === 'activation') {
      f.chrome.handle('Page.bringToFront', async () => {
        await tick(320);
      });
    }
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'press_key', key: 'Enter' }],
      timeout: 180,
      waitFor: 'none',
    });
    const r = reported(res);
    if (mode === 'normal') {
      assert.equal(res.isError, undefined);
      assert.deepEqual(keys, ['Enter']);
    } else {
      assert.equal(res.isError, true);
      assert.deepEqual(keys, []);
      assert.equal(r.failedStepIndex, 0);
      assert.equal(r.dispatch, undefined);
    }
  }

  // 3. press_key repeat shares one deadline instead of resetting timeout per repetition.
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const timestamps: number[] = [];
  const started = performance.now();
  f.chrome.handle('Input.dispatchKeyEvent', async (p) => {
    if (p.type === 'rawKeyDown') {
      timestamps.push(Math.round(performance.now() - started));
      await tick(110);
    }
  });
  const repRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Tab', repeat: 5 }],
    timeout: 280,
    waitFor: 'none',
  });
  const rep = reported(repRes);
  const evidence = JSON.stringify({ timestamps, rep });
  assert.equal(repRes.isError, true, evidence);
  assert.ok(timestamps.length > 0 && timestamps.length < 5, evidence);
  assert.ok(timestamps.at(-1)! - timestamps[0]! < 310, evidence);
  assert.equal(rep.failedStepIndex, 0, evidence);
  assert.equal(rep.dispatch, 'sent', evidence);
  assert.equal(rep.retryable, false, evidence);
});

test('implicit active-tab resolution shares browser_act and browser_dialog deadlines while preserving chunked default budgets', async (t) => {
  // 1. Explicit timeout bounds implicit active-tab activity probe for browser_act & browser_dialog.
  for (const kind of ['act', 'dialog'] as const) {
    for (const slow of [false, true]) {
      const f = await agentFixture(t);
      await f.tool('browser_navigate', { action: 'open' });
      await f.tool('browser_navigate', { action: 'open' });
      const keys: string[] = [];
      let handledDialogs = 0;
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
      });
      f.chrome.handle('Page.handleJavaScriptDialog', () => {
        handledDialogs++;
      });
      f.chrome.handle('Runtime.evaluate', async (p) => {
        const expr = String((p as { expression?: string }).expression ?? '');
        if (expr.includes('hasFocus')) {
          if (slow) await tick(130);
          return {
            result: {
              type: 'object',
              value: { visible: true, focused: true, readyState: 'complete' },
            },
          };
        }
        return { result: { type: 'boolean', value: true } };
      });
      const res =
        kind === 'act'
          ? await f.tool('browser_act', {
              steps: [{ action: 'press_key', key: 'Enter' }],
              timeout: 65,
              waitFor: 'none',
            })
          : await f.tool('browser_dialog', { accept: true, timeout: 65 });
      const r = reported(res);
      const evidence = `${kind} slow=${slow}: ${JSON.stringify({ keys, handledDialogs, r })}`;
      if (slow) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
        assert.equal(r.retryable, true, evidence);
        assert.deepEqual(keys, [], evidence);
        assert.equal(handledDialogs, 0, evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        if (kind === 'act') assert.deepEqual(keys, ['Enter'], evidence);
        else assert.equal(handledDialogs, 1, evidence);
      }
    }
  }

  // 2. Implicit default timeout keeps chunkedToolTimeout for multi-step batches and chunked fills,
  // while still enforcing defaultTimeout once non-chunked policy is known.
  for (const scenario of ['multi_step', 'human_fill', 'instant_fill'] as const) {
    const f = await agentFixture(t, { defaultTimeout: 65, operationTimeout: 5_000 });
    await f.tool('browser_navigate', { action: 'open' });
    const { tabId: tab2Id } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab2 = f.session.tab(tab2Id);
    tab2.setInputPolicy({
      mode: scenario === 'human_fill' ? 'human' : 'instant',
      fillCadence: 'auto',
    });
    const keys: string[] = [];
    const inserted: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.handle('Input.insertText', (p) => {
      inserted.push(String((p as { text?: string }).text ?? ''));
    });
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n901' } }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
      if (fn.includes('readPostEditControlInPage')) {
        return { result: { type: 'object', value: { value: 'hello', isProxy: false } } };
      }
      if (fn.includes('selectContent') || fn.includes('usesShortcutClear')) {
        return {
          result: {
            type: 'object',
            value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
          },
        };
      }
      return { result: { type: 'boolean', value: true } };
    });
    // Ensure tab2 is resolved as active by returning focused=true only for tab2's session.
    f.chrome.handle('Runtime.evaluate', async (p, cmd) => {
      const expr = String((p as { expression?: string }).expression ?? '');
      if (expr.includes('hasFocus')) {
        await tick(120);
        return {
          result: {
            type: 'object',
            value: {
              visible: cmd.sessionId === tab2.session.id,
              focused: cmd.sessionId === tab2.session.id,
              readyState: 'complete',
            },
          },
        };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const el = new Element(tab2.mainFrame, 901, tab2.mainFrame.generation, tab2.session);
    const ref = f.session.addRef(el);
    const steps =
      scenario === 'multi_step'
        ? [
            { action: 'press_key', key: 'a' },
            { action: 'press_key', key: 'b' },
          ]
        : [{ action: 'fill', ref, text: 'hello' }];
    const res = await f.tool('browser_act', { steps, waitFor: 'none' });
    const r = reported(res);
    const evidence = `${scenario}: ${JSON.stringify({ keys, inserted, r })}`;
    if (scenario === 'instant_fill') {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'TimeoutError', evidence);
      assert.equal(r.retryable, true, evidence);
      assert.deepEqual(inserted, [], evidence);
    } else {
      assert.equal(res.isError, undefined, evidence);
      if (scenario === 'multi_step') assert.deepEqual(keys, ['a', 'b'], evidence);
      else assert.equal(inserted.join(''), 'hello', evidence);
    }
  }
});

test('beforeAction approval obeys step deadline with retryable TimeoutError, aborts approval signal, and preserves external cancellation', async (t) => {
  // 1. Approval timeout across press_key, empty_type, click (no probe started), and dialog.
  for (const kind of ['press_key', 'empty_type', 'click', 'dialog'] as const) {
    let observedSignal: AbortSignal | undefined;
    let lateResolved = false;
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (ctx.action === 'open') return;
        observedSignal = ctx.signal;
        await tick(150);
        lateResolved = true;
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const keys: string[] = [];
    let clicks = 0;
    let probes = 0;
    let dialogs = 0;
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.handle('Input.dispatchMouseEvent', (p) => {
      if (p.type === 'mousePressed') clicks++;
    });
    f.chrome.handle('Page.handleJavaScriptDialog', () => {
      dialogs++;
    });
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n902' } }));
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('MutationObserver')) {
        probes++;
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'boolean', value: true } };
    });

    const el = new Element(tab.mainFrame, 902, tab.mainFrame.generation, tab.session);
    const ref = f.session.addRef(el);
    const res =
      kind === 'dialog'
        ? await f.tool('browser_dialog', { tabId, accept: true, timeout: 60 })
        : await f.tool('browser_act', {
            tabId,
            steps: [
              kind === 'press_key'
                ? { action: 'press_key', key: 'Enter' }
                : kind === 'empty_type'
                  ? { action: 'type', text: '' }
                  : { action: 'click', ref },
            ],
            timeout: 60,
            waitFor: 'none',
          });
    // Wait for the late approval promise to settle and verify zero side effects follow.
    await tick(130);
    const r = reported(res);
    const evidence = `${kind}: ${JSON.stringify({
      lateResolved,
      aborted: observedSignal?.aborted,
      reasonName: observedSignal?.reason instanceof Error ? observedSignal.reason.name : null,
      isTimeoutInstance: observedSignal?.reason instanceof TimeoutError,
      keys,
      clicks,
      probes,
      dialogs,
      r,
    })}`;
    assert.equal(res.isError, true, evidence);
    assert.equal(r.error, 'TimeoutError', evidence);
    assert.equal(r.retryable, true, evidence);
    assert.notEqual(r.dispatch, 'sent', evidence);
    assert.equal(observedSignal?.aborted, true, evidence);
    assert.equal(observedSignal?.reason instanceof TimeoutError, true, evidence);
    assert.equal(lateResolved, true, evidence);
    assert.deepEqual(keys, [], evidence);
    assert.equal(clicks, 0, evidence);
    assert.equal(probes, 0, evidence);
    assert.equal(dialogs, 0, evidence);
  }

  // 2. External request abort during beforeAction propagates cancellation rather than TimeoutError.
  let extSignal: AbortSignal | undefined;
  let releaseApproval!: () => void;
  const enteredApproval = new Promise<void>((resolve) => {
    releaseApproval = resolve;
  });
  const f = await agentFixture(t, {
    beforeAction: async (ctx) => {
      if (ctx.action !== 'press_key') return;
      extSignal = ctx.signal;
      releaseApproval();
      await new Promise<void>((_, reject) => {
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
      });
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  let keys = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keys++;
  });
  const ac = new AbortController();
  const pending = f.client.callTool(
    {
      name: 'browser_act',
      arguments: {
        tabId,
        steps: [{ action: 'press_key', key: 'Enter' }],
        timeout: 2_000,
        waitFor: 'none',
      },
    },
    { signal: ac.signal },
  );
  await enteredApproval;
  ac.abort(new Error('caller cancelled'));
  await assert.rejects(pending);
  for (let i = 0; i < 40 && !extSignal?.aborted; i++) await tick(5);
  assert.equal(extSignal?.aborted, true);
  assert.equal(extSignal?.reason instanceof TimeoutError, false);
  assert.equal(keys, 0);
});

test('click effect probe disarms on post-install deadline expiry, and zero-dispatch prior steps keep pre-dispatch approval timeouts retryable', async (t) => {
  // 1. P4: startClickEffectProbe installs observer, releaseObjectGroup pushes past deadline ->
  // nextWait() throws inside try/catch so finishClickEffectProbe actively disarms and zero click fires.
  {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const el = new Element(tab.mainFrame, 910, tab.mainFrame.generation, tab.session);
    const ref = f.session.addRef(el);
    let started = 0;
    let disarmed = 0;
    let clicks = 0;
    let probeGroup: string | undefined;
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n910' } }));
    f.chrome.handle('Input.dispatchMouseEvent', (p) => {
      if (p.type === 'mousePressed') clicks++;
    });
    f.chrome.handle('Runtime.evaluate', (p) => {
      const expr = String((p as { expression?: string }).expression ?? '');
      if (expr === 'globalThis') return { result: { type: 'object', objectId: 'g-probe' } };
      return { result: { type: 'boolean', value: true } };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('MutationObserver')) {
        started++;
        probeGroup = (p as { objectGroup?: string }).objectGroup;
        return { result: { type: 'boolean', value: true } };
      }
      if (fn.includes('__scdpClickProbes')) {
        disarmed++;
        return {
          result: {
            type: 'object',
            value: { mutated: false, stateChanged: false, focusChanged: false, urlChanged: false },
          },
        };
      }
      return { result: { type: 'boolean', value: true } };
    });
    f.chrome.handle('Runtime.releaseObjectGroup', async (p) => {
      if (probeGroup && (p as { objectGroup?: string }).objectGroup === probeGroup) {
        await tick(140);
      }
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'click', ref }],
      timeout: 70,
      waitFor: 'none',
    });
    const r = reported(res);
    const evidence = JSON.stringify({ started, disarmed, clicks, r });
    assert.equal(res.isError, true, evidence);
    assert.equal(r.error, 'TimeoutError', evidence);
    assert.equal(started, 1, evidence);
    assert.equal(disarmed, 1, evidence);
    assert.equal(clicks, 0, evidence);
    assert.equal(r.dispatch, undefined, evidence);
  }

  // 2. P5: pre-dispatch approval timeout stays retryable: true when prior steps dispatched nothing,
  // and becomes dispatch: 'sent', retryable: false once an earlier step actually sent input.
  for (const prior of ['first', 'wait', 'empty', 'sent'] as const) {
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (ctx.action === 'press_key' && (ctx.args as { key?: string }).key === 'Enter') {
          await tick(180);
        }
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    const steps =
      prior === 'first'
        ? [{ action: 'press_key', key: 'Enter' }]
        : prior === 'wait'
          ? [
              { action: 'wait', ms: 5 },
              { action: 'press_key', key: 'Enter' },
            ]
          : prior === 'empty'
            ? [
                { action: 'type', text: '' },
                { action: 'press_key', key: 'Enter' },
              ]
            : [
                { action: 'press_key', key: 'Tab' },
                { action: 'press_key', key: 'Enter' },
              ];
    const res = await f.tool('browser_act', { tabId, steps, timeout: 80, waitFor: 'none' });
    const r = reported(res);
    const evidence = `${prior}: ${JSON.stringify({ keys, r })}`;
    assert.equal(res.isError, true, evidence);
    assert.equal(r.error, 'TimeoutError', evidence);
    assert.equal(keys.includes('Enter'), false, evidence);
    if (prior === 'sent') {
      assert.equal(r.dispatch, 'sent', evidence);
      assert.equal(r.retryable, false, evidence);
    } else {
      assert.equal(r.dispatch, undefined, evidence);
      assert.equal(r.retryable, true, evidence);
    }
  }
});

test('browser_navigate shares deadline across implicit tab resolution and approval, and marks post-hash-goto reload failure non-retryable', async (t) => {
  // 1. Stalled open approval aborts at deadline instead of holding the queue; slow reload tab
  // resolution times out before invoking beforeAction.
  for (const mode of ['stalledOpen', 'lateReloadTab'] as const) {
    let approvalCalls = 0;
    let approvalSignal: AbortSignal | undefined;
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (mode === 'stalledOpen' && ctx.action === 'open') {
          approvalCalls++;
          approvalSignal = ctx.signal;
          await tick(260);
        } else if (mode === 'lateReloadTab' && ctx.action === 'reload') {
          approvalCalls++;
        }
      },
    });
    if (mode === 'lateReloadTab') {
      await f.tool('browser_navigate', { action: 'open' });
      await f.tool('browser_navigate', { action: 'open' });
      f.chrome.handle('Runtime.evaluate', async (p) => {
        const expr = String((p as { expression?: string }).expression ?? '');
        if (expr.includes('hasFocus')) {
          await tick(130);
          return {
            result: {
              type: 'object',
              value: { visible: true, focused: true, readyState: 'complete' },
            },
          };
        }
        return { result: { type: 'boolean', value: true } };
      });
    }
    const started = performance.now();
    const res =
      mode === 'stalledOpen'
        ? await f.tool('browser_navigate', { action: 'open', timeout: 70 })
        : await f.tool('browser_navigate', { action: 'reload', timeout: 70 });
    const elapsed = Math.round(performance.now() - started);
    const r = reported(res);
    const evidence = `${mode}: ${JSON.stringify({ elapsed, approvalCalls, aborted: approvalSignal?.aborted, r })}`;
    assert.equal(res.isError, true, evidence);
    assert.equal(r.error, 'TimeoutError', evidence);
    assert.equal(r.retryable, true, evidence);
    assert.ok(elapsed < 220, evidence);
    if (mode === 'stalledOpen') {
      assert.equal(approvalCalls, 1, evidence);
      assert.equal(approvalSignal?.aborted, true, evidence);
      assert.equal(approvalSignal?.reason instanceof TimeoutError, true, evidence);
      assert.equal(f.session.tabs().length, 0, evidence);
    } else {
      assert.equal(approvalCalls, 0, evidence);
    }
  }

  // 2. reloadIfSameDocument follow-up reload approval timeout distinguishes identical URL
  // (0 Page.navigate -> retryable: true) from hash-changed URL (1 Page.navigate -> dispatch: 'sent', retryable: false).
  for (const hashChanged of [false, true]) {
    let navCalls = 0;
    let reloadCalls = 0;
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (ctx.action === 'reload') await tick(180);
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({ id: tab.mainFrame.id, loaderId: 'l-hash-1', url: 'https://example.org/app#old' }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && tab.url !== 'https://example.org/app#old'; i++) await tick(5);
    f.chrome.handle('Page.navigate', (p) => {
      navCalls++;
      const nextUrl = String((p as { url?: string }).url ?? '');
      f.chrome.emit(
        'Page.navigatedWithinDocument',
        { frameId: tab.mainFrame.id, url: nextUrl, navigationType: 'historyApi' },
        tab.session.id,
      );
      return { frameId: tab.mainFrame.id };
    });
    f.chrome.handle('Page.reload', () => {
      reloadCalls++;
    });
    const targetUrl = hashChanged ? 'https://example.org/app#new' : 'https://example.org/app#old';
    const res = await f.tool('browser_navigate', {
      tabId,
      action: 'goto',
      url: targetUrl,
      reloadIfSameDocument: true,
      timeout: 80,
    });
    const r = reported(res);
    const evidence = `hashChanged=${hashChanged}: ${JSON.stringify({ navCalls, reloadCalls, r })}`;
    assert.equal(res.isError, true, evidence);
    assert.equal(r.error, 'TimeoutError', evidence);
    assert.equal(reloadCalls, 0, evidence);
    assert.equal(navCalls, hashChanged ? 1 : 0, evidence);
    if (hashChanged) {
      assert.equal(r.dispatch, 'sent', evidence);
      assert.equal(r.retryable, false, evidence);
    } else {
      assert.equal(r.dispatch, undefined, evidence);
      assert.equal(r.retryable, true, evidence);
    }
  }
});

test('reloadIfSameDocument re-verifies document identity and URL after follow-up reload approval', async (t) => {
  for (const hashGoto of [false, true]) {
    for (const drift of ['none', 'hash', 'document', 'sameUrlCommit'] as const) {
      let reloadCalls = 0;
      let tabRef: ReturnType<typeof f.session.tab> | undefined;
      const f = await agentFixture(t, {
        beforeAction: async (ctx) => {
          if (ctx.action !== 'reload' || !tabRef || drift === 'none') return;
          if (drift === 'hash') {
            f.chrome.emit(
              'Page.navigatedWithinDocument',
              {
                frameId: tabRef.mainFrame.id,
                url: 'https://example.org/form#drifted',
                navigationType: 'historyApi',
              },
              tabRef.session.id,
            );
            for (let i = 0; i < 80 && !tabRef.url.endsWith('#drifted'); i++) await tick(5);
          } else if (drift === 'document') {
            f.chrome.emit(
              'Page.frameNavigated',
              mkNav({
                id: tabRef.mainFrame.id,
                loaderId: 'l-unrelated',
                url: 'https://example.org/unrelated',
              }),
              tabRef.session.id,
            );
            for (let i = 0; i < 80 && tabRef.url !== 'https://example.org/unrelated'; i++)
              await tick(5);
          } else {
            f.chrome.emit(
              'Page.frameNavigated',
              mkNav({
                id: tabRef.mainFrame.id,
                loaderId: 'l-same-commit-2',
                url: tabRef.url,
              }),
              tabRef.session.id,
            );
            for (let i = 0; i < 80 && tabRef.mainFrame.loaderId !== 'l-same-commit-2'; i++)
              await tick(5);
          }
        },
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      tabRef = tab;
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({ id: tab.mainFrame.id, loaderId: 'l-q1-1', url: 'https://example.org/form#a' }),
        tab.session.id,
      );
      for (let i = 0; i < 80 && tab.url !== 'https://example.org/form#a'; i++) await tick(5);
      f.chrome.handle('Page.navigate', (p) => {
        const nextUrl = String((p as { url?: string }).url ?? '');
        f.chrome.emit(
          'Page.navigatedWithinDocument',
          { frameId: tab.mainFrame.id, url: nextUrl, navigationType: 'historyApi' },
          tab.session.id,
        );
        return { frameId: tab.mainFrame.id };
      });
      f.chrome.handle('Page.reload', () => {
        reloadCalls++;
        f.chrome.commitNavigation(tab.session.id!, tab.url, { loaderId: 'l-q1-reloaded' });
      });

      const targetUrl = hashGoto ? 'https://example.org/form#b' : 'https://example.org/form#a';
      const res = await f.tool('browser_navigate', {
        tabId,
        action: 'goto',
        url: targetUrl,
        reloadIfSameDocument: true,
        timeout: 400,
      });
      const r = reported(res);
      const evidence = `hashGoto=${hashGoto} drift=${drift}: ${JSON.stringify({ reloadCalls, r })}`;
      if (drift === 'none') {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(reloadCalls, 1, evidence);
      } else {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'StaleElementError', evidence);
        assert.equal(reloadCalls, 0, evidence);
        if (hashGoto) {
          assert.equal(r.dispatch, 'sent', evidence);
          assert.equal(r.retryable, false, evidence);
        } else {
          assert.equal(r.dispatch, undefined, evidence);
        }
      }
    }
  }
});

test('browser_navigate tracks real navigation transport dispatch for retryability and zero-history expect timeouts', async (t) => {
  // 1. Q2: Post-dispatch timeout marks dispatch='sent' & retryable=false (no actionCompleted)
  // across goto, reload, back, forward, sameUrl reload, and open(url); pre-dispatch beforeSend
  // denial leaves dispatch unset.
  for (const kind of ['goto', 'reload', 'back', 'forward', 'sameUrl', 'open'] as const) {
    for (const mode of ['denied', 'noReply', 'committed'] as const) {
      let navCmdSent = 0;
      const f = await agentFixture(t, {
        connect: {
          beforeSend: (method) => {
            if (
              mode === 'denied' &&
              (method === 'Page.navigate' ||
                method === 'Page.reload' ||
                method === 'Page.navigateToHistoryEntry')
            ) {
              throw new Error('Blocked by transport policy');
            }
          },
        },
      });
      let tabId: string | undefined;
      if (kind !== 'open') {
        tabId = reported(await f.tool('browser_navigate', { action: 'open' })).tabId;
        const tab = f.session.tab(tabId!);
        f.chrome.emit(
          'Page.frameNavigated',
          mkNav({ id: tab.mainFrame.id, loaderId: 'l-q2-0', url: 'https://example.org/p1' }),
          tab.session.id,
        );
        for (let i = 0; i < 80 && tab.url !== 'https://example.org/p1'; i++) await tick(5);
      }
      f.chrome.handle('Page.getNavigationHistory', () => ({
        currentIndex: 1,
        entries: [
          {
            id: 1,
            url: 'https://example.org/p0',
            userTypedURL: '',
            title: 'P0',
            transitionType: 'link',
          },
          {
            id: 2,
            url: 'https://example.org/p1',
            userTypedURL: '',
            title: 'P1',
            transitionType: 'link',
          },
          {
            id: 3,
            url: 'https://example.org/p2',
            userTypedURL: '',
            title: 'P2',
            transitionType: 'link',
          },
        ],
      }));
      const onNav = async (sessionId: string) => {
        navCmdSent++;
        if (mode === 'noReply') {
          await tick(260);
          return { frameId: 'f1', loaderId: 'l-late' };
        }
        const targetTab = f.session.tabs().find((tb) => tb.session.id === sessionId);
        const frameId = targetTab?.mainFrame.id ?? 'f1';
        setTimeout(() => {
          f.chrome.emit(
            'Page.frameNavigated',
            mkNav({ id: frameId, loaderId: 'l-commit-only', url: 'https://example.org/next' }),
            sessionId,
          );
          f.chrome.emit('Page.domContentEventFired', { timestamp: 1 }, sessionId);
        }, 10);
        return { frameId, loaderId: 'l-commit-only' };
      };
      f.chrome.handle('Page.navigate', (_p, cmd) => onNav(cmd.sessionId!));
      f.chrome.handle('Page.reload', async (_p, cmd) => {
        await onNav(cmd.sessionId!);
      });
      f.chrome.handle('Page.navigateToHistoryEntry', async (_p, cmd) => {
        await onNav(cmd.sessionId!);
      });

      const args: Record<string, unknown> =
        kind === 'open'
          ? { action: 'open', url: 'https://example.org/next', waitUntil: 'load', timeout: 110 }
          : kind === 'goto'
            ? {
                tabId,
                action: 'goto',
                url: 'https://example.org/next',
                waitUntil: 'load',
                timeout: 110,
              }
            : kind === 'sameUrl'
              ? {
                  tabId,
                  action: 'goto',
                  url: 'https://example.org/p1',
                  reloadIfSameDocument: true,
                  waitUntil: 'load',
                  timeout: 110,
                }
              : { tabId, action: kind, waitUntil: 'load', timeout: 110 };
      const res = await f.tool('browser_navigate', args);
      const r = reported(res);
      const evidence = `${kind} ${mode}: ${JSON.stringify({ navCmdSent, r })}`;
      assert.equal(res.isError, true, evidence);
      if (mode === 'denied') {
        assert.equal(navCmdSent, 0, evidence);
        assert.equal(r.dispatch, undefined, evidence);
      } else {
        assert.equal(navCmdSent, 1, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
        assert.equal(r.dispatch, 'sent', evidence);
        assert.equal(r.retryable, false, evidence);
        assert.equal(r.actionCompleted, undefined, evidence);
      }
    }
  }

  // 2. Q3: back/forward with zero available history entry (moved=false) omits dispatch='sent'
  // and keeps expect TimeoutError retryable, while moved=true marks dispatch='sent' & retryable=false.
  for (const dir of ['back', 'forward'] as const) {
    for (const hasEntry of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      f.chrome.handle('Page.getNavigationHistory', () => ({
        currentIndex: hasEntry ? 1 : 0,
        entries: hasEntry
          ? [
              {
                id: 1,
                url: 'https://example.org/prev',
                userTypedURL: '',
                title: 'Prev',
                transitionType: 'link',
              },
              {
                id: 2,
                url: 'https://example.org/curr',
                userTypedURL: '',
                title: 'Curr',
                transitionType: 'link',
              },
              {
                id: 3,
                url: 'https://example.org/next',
                userTypedURL: '',
                title: 'Next',
                transitionType: 'link',
              },
            ]
          : [
              {
                id: 1,
                url: 'https://example.org/only',
                userTypedURL: '',
                title: 'Only',
                transitionType: 'link',
              },
            ],
      }));
      f.chrome.handle('Page.navigateToHistoryEntry', () => {
        f.chrome.commitNavigation(
          tab.session.id!,
          dir === 'back' ? 'https://example.org/prev' : 'https://example.org/next',
          { loaderId: 'l-hist-moved' },
        );
      });
      const res = await f.tool('browser_navigate', {
        tabId,
        action: dir,
        expect: { url: 'https://never.match/*' },
        timeout: 90,
      });
      const r = reported(res);
      const evidence = `${dir} hasEntry=${hasEntry}: ${JSON.stringify(r)}`;
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'TimeoutError', evidence);
      assert.equal(r.failedPhase, 'expect', evidence);
      assert.equal(r.moved, hasEntry, evidence);
      if (hasEntry) {
        assert.equal(r.dispatch, 'sent', evidence);
        assert.equal(r.retryable, false, evidence);
      } else {
        assert.equal(r.dispatch, undefined, evidence);
        assert.equal(r.retryable, true, evidence);
      }
    }
  }
});

test('browser_navigate open enforces one deadline across initial browser connection, download context setup, approval, and navigation', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-open-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  for (const phase of [
    'control',
    'denied',
    'lateContext',
    'earlyContext',
    'connect',
    'split',
  ] as const) {
    let createdTargets = 0;
    let navigated = 0;
    let approvalCalls = 0;
    const f = await createAgentFixture(
      t,
      {
        downloadDir: dlDir,
        exposeExistingTabs: phase !== 'lateContext',
        beforeAction: async (ctx) => {
          if (ctx.action !== 'open') return;
          approvalCalls++;
          if (phase === 'denied') throw new Error('denied open');
          if (phase === 'split') await tick(110);
        },
      },
      { preRegisterDefaults: false },
    );
    f.chrome.handleNavigation();
    f.chrome.handle('Browser.setDownloadBehavior', async () => {
      if (phase === 'lateContext' || phase === 'earlyContext') await tick(260);
      else if (phase === 'split') await tick(110);
    });
    if (phase === 'connect') {
      f.chrome.handle('Target.getBrowserContexts', async () => {
        await tick(260);
        return { browserContextIds: [] };
      });
    }

    const res = await f.tool('browser_navigate', {
      action: 'open',
      url: 'https://example.org/open',
      timeout: phase === 'control' ? 1000 : 160,
    });
    createdTargets = f.chrome.commands.filter((c) => c.method === 'Target.createTarget').length;
    navigated = f.chrome.commands.filter((c) => c.method === 'Page.navigate').length;
    const r = reported(res);
    const evidence = `${phase}: ${JSON.stringify({ approvalCalls, createdTargets, navigated, r })}`;
    if (phase === 'control') {
      assert.equal(res.isError, undefined, evidence);
      assert.equal(createdTargets, 1, evidence);
      assert.equal(navigated, 1, evidence);
    } else if (phase === 'denied') {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'Error', evidence);
      assert.match(String(r.message ?? ''), /denied open/, evidence);
      assert.equal(approvalCalls, 1, evidence);
      assert.equal(f.chrome.commands.length, 0, 'denied first open must not connect/launch Chrome');
    } else {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'TimeoutError', evidence);
      assert.equal(r.retryable, true, evidence);
      assert.equal(createdTargets, 0, evidence);
      assert.equal(navigated, 0, evidence);
      assert.equal(approvalCalls, 1, evidence);
    }
  }
});
