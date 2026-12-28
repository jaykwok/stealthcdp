import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser } from '../../src/browser/browser.ts';
import { Element } from '../../src/dom/element.ts';
import { StaleElementError } from '../../src/errors.ts';
import {
  armExpectation,
  normalizeActExpect,
  normalizeCondition,
  verifyExpectation,
  waitForDocumentCondition,
} from '../../src/runtime/conditions/index.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { EventHub } from '../../src/utils.ts';
import { expect } from '../fixtures/expect.ts';
import {
  createAgentFixture,
  createLaunchedMcpFixture,
  fakeFrame,
  mkDomNode,
  mkFrame,
  mkNav,
  mockSimpleDomSurface,
  mockSnapshotSurface,
  reported,
  tick,
} from '../fixtures/mcp-scripted.ts';

const launchedFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(t, options);
const bareAgentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options, { preRegisterDefaults: false });
const agentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options);

test('browser_wait pierces closed Shadow DOM via IsolatedWorldPool without Runtime.enable', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const manager = new BrowserSessionManager();
  t.after(() => manager.close());
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client({ name: 'wait-shadow', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(() => client.close());

  const openRes = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open' },
  })) as CallToolResult;
  const tabId = (openRes.structuredContent as { tabId: string }).tabId;
  const session = manager.session('alice', id);
  const tab = session.tab(tabId);
  const world = session.worldPoolFor(tab.session).world(tab.mainFrame.id);

  // Light DOM evaluation returns false; closed Shadow DOM lookup finds the secret status text.
  chrome.handle('Runtime.evaluate', () => ({ result: { type: 'boolean', value: false } }));
  let closedTextVisible = true;
  t.mock.method(world, 'withClosedShadowRoots', async (_fn: unknown, needle: unknown) => {
    return closedTextVisible && String(needle) === 'Closed Turnstile Ready';
  });

  const found = (await client.callTool({
    name: 'browser_wait',
    arguments: { tabId, condition: { target: { text: 'Closed Turnstile Ready' } }, timeout: 1000 },
  })) as CallToolResult;
  expect(found.isError).toBeFalsy();
  expect(found.structuredContent).toMatchObject({
    matched: true,
    tabId: 't1',
    text: 'Closed Turnstile Ready',
  });

  closedTextVisible = false;
  const gone = (await client.callTool({
    name: 'browser_wait',
    arguments: { tabId, condition: { textGone: 'Closed Turnstile Ready' }, timeout: 1000 },
  })) as CallToolResult;
  expect(gone.isError).toBeFalsy();
  expect(gone.structuredContent).toMatchObject({
    matched: true,
    tabId: 't1',
    textGone: 'Closed Turnstile Ready',
  });
  expect(chrome.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);
});

test('browser_act watches targeted child iframe and tracks per-frame loading independently without cross-frame race', async (t) => {
  // 1. Unit verification of concurrent main + child frameStartedLoading where child finishes before main.
  const events = new EventHub<{ method: string; frameId?: string }>();
  const signal = new AbortController().signal;
  const mockTab = {
    id: 'tab',
    url: 'https://fixture.test',
    closed: false,
    crashed: false,
    mainFrame: { id: 'main', generation: 0 },
    framesManager: { changes: new EventHub() },
    session: {
      on: (method: string, listener: (e: { frameId?: string }) => void) =>
        events.on((e) => {
          if (method === e.method) listener(e);
        }),
    },
  } as any;
  const rawSession = new BrowserMcpSession();
  t.after(() => rawSession.dispose());
  const watchFrame = { id: 'child', session: mockTab.session } as any;
  let mainStopped = false;
  const actResult = await rawSession.act(
    mockTab,
    { watchFrame, signal, waitFor: 'auto', timeout: 500 },
    async () => {
      events.emit({ method: 'Page.frameStartedLoading', frameId: 'main' });
      events.emit({ method: 'Page.frameStartedLoading', frameId: 'child' });
      events.emit({ method: 'Page.frameStoppedLoading', frameId: 'child' });
      setTimeout(() => {
        mainStopped = true;
        events.emit({ method: 'Page.frameStoppedLoading', frameId: 'main' });
      }, 90);
    },
  );
  assert.equal(mainStopped, true, 'must wait for main frame to stop loading after child finishes');
  assert.equal(actResult.summary.loading, false);

  // 2. End-to-end child iframe ref watch + expect.modal via MCP.
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const childFrameId = 'child-frame-1';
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
        loaderId: 'child-ld-1',
        url: 'https://erp.test/modal-form',
        domainAndRegistry: 'erp.test',
        securityOrigin: 'https://erp.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
    },
    tab.session.id,
  );
  for (let i = 0; i < 40 && !tab.frames.some((fr) => fr.id === childFrameId); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(
    tab.frames.some((fr) => fr.id === childFrameId),
    'child frame should be attached',
  );

  let modalOpen = false;
  f.chrome.handle('Accessibility.getFullAXTree', (params) => {
    if (params?.frameId === childFrameId) {
      return {
        nodes: [
          {
            nodeId: 'c1',
            ignored: false,
            role: { type: 'role', value: 'button' },
            name: { type: 'computedString', value: 'Apply Filter' },
            backendDOMNodeId: 701,
          },
        ],
      };
    }
    return {
      nodes: [
        {
          nodeId: 'r1',
          ignored: false,
          role: { type: 'role', value: 'RootWebArea' },
          childIds: modalOpen ? ['dlg1'] : [],
        },
        ...(modalOpen
          ? ([
              {
                nodeId: 'dlg1',
                parentId: 'r1',
                ignored: false,
                role: { type: 'role', value: 'dialog' },
                name: { type: 'computedString', value: 'Filter Applied' },
                backendDOMNodeId: 702,
              },
            ] as Protocol.Accessibility.AXNode[])
          : []),
      ],
    };
  });
  const childSnap = reported(
    await f.tool('browser_snapshot', { tabId, frameId: f.session.frameAlias(childFrameId) }),
  );
  const childBtnRef = childSnap.nodes[0].ref as string;

  let watchedStopped = false;
  const { Element } = await import('../../src/dom/element.ts');
  t.mock.method(Element.prototype, 'hover', async () => {
    f.chrome.emit('Page.frameStartedLoading', { frameId: childFrameId }, tab.session.id);
    setTimeout(() => {
      watchedStopped = true;
      modalOpen = true;
      f.chrome.emit('Page.frameStoppedLoading', { frameId: childFrameId }, tab.session.id);
    }, 100);
    return { x: 20, y: 20 };
  });

  const actRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'hover', ref: childBtnRef }],
    waitFor: 'auto',
    expect: { modal: { name: 'Filter Applied' } },
  });
  assert.equal(actRes.isError, undefined, JSON.stringify(actRes.content));
  assert.equal(
    watchedStopped,
    true,
    'browser_act must automatically watch targeted child iframe and await frameStoppedLoading',
  );
  assert.equal(reported(actRes).expectation, 'met');
  assert.equal(reported(actRes).activeDialog.name, 'Filter Applied');

  // Direct verifyExpectation check: canceled download throws EnrichedStepError carrying download receipt.
  const armed = {
    beforeTabIds: new Set(['tab']),
    beforeDownloadSeq: 0,
    seenModalFrames: new Map(),
  };
  const canceledDownload = {
    id: 'c1',
    sequence: 1,
    tabId: 't1',
    url: 'https://fixture.test/a.bin',
    suggestedFilename: 'a.bin',
    file: 'a.bin',
    state: 'canceled',
    receivedBytes: 0,
    totalBytes: 10,
    startedAt: Date.now(),
  };
  const fakeSession = {
    tabAlias: () => 't1',
    dialog: () => undefined,
    downloadList: () => [canceledDownload],
    waitForDownload: async () => canceledDownload,
  } as any;
  const fakeTab = {
    ...mockTab,
    closed: false,
    session: { on: () => () => {} },
  } as any;
  await assert.rejects(
    () =>
      verifyExpectation(
        fakeSession,
        fakeTab,
        normalizeActExpect({ download: true }, { allowDownload: true }),
        armed,
        { timeout: 200, signal },
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /state="canceled"/);
      return true;
    },
  );
});

test('browser_act preferred-frame propagation and browser_wait subframe description', async (t) => {
  const f = await bareAgentFixture(t);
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
    snapshot: { mode: 'interactive' },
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
    snapshot: { mode: 'interactive' },
  });
  assert.equal(hoverPlusClickAtRes.isError, undefined, JSON.stringify(hoverPlusClickAtRes.content));
  const hoverPlusClickAt = reported(hoverPlusClickAtRes);
  assert.equal(hoverPlusClickAt.snapshot?.frameId, mainAlias);

  // 3. Conditional wait targeting childFrame sets preferredFrame to childAlias!
  const waitInChildRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', frameId: childAlias, loadState: 'complete' }],
    snapshot: { mode: 'interactive' },
  });
  assert.equal(waitInChildRes.isError, undefined, JSON.stringify(waitInChildRes.content));
  const waitInChild = reported(waitInChildRes);
  assert.equal(waitInChild.snapshot?.frameId, childAlias);
});

test('logical frame matching, ambiguity errors, and documentCommit-based newDocument reload gating', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mainId = tab.mainFrame.id;
  const childId = 'frame-process-1';

  // Attach child iframe with name="process_frame" and initial old document.
  f.chrome.emit('Page.frameAttached', { frameId: childId, parentFrameId: mainId }, tab.session.id);
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: childId,
      parentId: mainId,
      loaderId: 'loader-old',
      name: 'process_frame',
      url: 'https://oa.example.com/workflow/submit?step=1',
    }),
    tab.session.id,
  );
  await tick();
  const childFrame = tab.frames.find((fr) => fr.id === childId)!;
  assert.ok(childFrame, 'child frame should be tracked');
  assert.equal(childFrame.documentCommit, 1);

  // 1. Context-gone / invalidate / same-document nav MUST NOT increment documentCommit.
  const commitBeforeNoise = childFrame.documentCommit;
  const genBeforeNoise = childFrame.generation;
  childFrame.invalidate();
  assert.equal(childFrame.generation, genBeforeNoise + 1);
  assert.equal(childFrame.documentCommit, commitBeforeNoise);
  f.chrome.emit(
    'Page.navigatedWithinDocument',
    {
      frameId: childId,
      url: 'https://oa.example.com/workflow/submit?step=1#hash',
      navigationType: 'fragment',
    },
    tab.session.id,
  );
  await tick();
  assert.equal(childFrame.documentCommit, commitBeforeNoise);

  // 2. Ambiguous logical frame selector fails fast with ActionabilityError and retryable:false.
  const dupChildId = 'frame-process-dup';
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: dupChildId, parentFrameId: mainId },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: dupChildId,
      parentId: mainId,
      loaderId: 'loader-dup',
      name: 'process_frame',
      url: 'https://oa.example.com/workflow/submit?step=dup',
    }),
    tab.session.id,
  );
  await tick();
  mockSimpleDomSurface(f.chrome, () => []);
  const ambigSnap = await f.tool('browser_snapshot', { tabId, frame: { name: 'process_frame' } });
  assert.equal(ambigSnap.isError, true);
  assert.equal(reported(ambigSnap).error, 'ActionabilityError');
  assert.equal(reported(ambigSnap).retryable, false);
  assert.match(String(reported(ambigSnap).message), /Ambiguous frame selector/);

  // Narrowing by AND (name + url) disambiguates cleanly.
  const narrowedSnap = await f.tool('browser_snapshot', {
    tabId,
    frame: { name: 'process_frame', url: '*step=1*' },
  });
  assert.equal(narrowedSnap.isError, undefined, JSON.stringify(narrowedSnap.content));
  assert.equal(reported(narrowedSnap).frameId, f.session.frameAlias(childId));

  // Detach duplicate frame before testing newDocument reload gating.
  f.chrome.emit('Page.frameDetached', { frameId: dupChildId, reason: 'remove' }, tab.session.id);
  await tick();

  // 3. Old document ALREADY has #opinion enabled; newDocument:true MUST wait until real Page.frameNavigated!
  let reloaded = false;
  let queryOnOldDocCount = 0;
  let queryOnNewDocCount = 0;
  f.chrome.handle('DOM.getDocument', () => ({
    root: mkDomNode({ nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document' }),
  }));
  f.chrome.handle('Runtime.evaluate', () => ({ result: { type: 'boolean', value: true } }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('queryDeepCss')) {
      if (reloaded) queryOnNewDocCount++;
      else queryOnOldDocCount++;
      return { result: { type: 'object', objectId: reloaded ? 'new-list' : 'old-list' } };
    }
    if (fn.includes('els.map')) {
      return {
        result: {
          type: 'object',
          value: [
            {
              ok: true,
              value: {
                tag: 'textarea',
                role: 'textbox',
                name: reloaded ? 'New Opinion' : 'Old Opinion',
                text: '',
                visible: true,
                enabled: true,
                inViewport: true,
              },
            },
          ],
        },
      };
    }
    return {
      result: { type: 'object', value: [{ ok: true, value: { visible: true, enabled: true } }] },
    };
  });
  f.chrome.handle('Runtime.getProperties', () => ({
    result: [
      {
        name: '0',
        enumerable: true,
        configurable: true,
        value: { type: 'object', objectId: reloaded ? 'new-el' : 'old-el' },
      },
    ],
  }));
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `resolved-${(params as { backendNodeId?: number }).backendNodeId ?? 0}`,
    },
  }));
  f.chrome.handle('DOM.describeNode', () => ({
    node: mkDomNode({ backendNodeId: reloaded ? 202 : 101, nodeName: 'TEXTAREA' }),
  }));
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);

  // Trigger a spurious generation bump + same-document hash nav at 40ms, then REAL cross-document commit at 120ms.
  setTimeout(() => {
    childFrame.invalidate();
    f.chrome.emit(
      'Page.navigatedWithinDocument',
      {
        frameId: childId,
        url: 'https://oa.example.com/workflow/submit?step=1#still-old',
        navigationType: 'fragment',
      },
      tab.session.id,
    );
  }, 40);
  setTimeout(() => {
    reloaded = true;
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: childId,
        parentId: mainId,
        loaderId: 'loader-new',
        name: 'process_frame',
        url: 'https://oa.example.com/workflow/submit?step=2',
      }),
      tab.session.id,
    );
  }, 120);

  const t0 = performance.now();
  const res = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Space' },
      {
        action: 'wait',
        frame: { name: 'process_frame' },
        newDocument: true,
        target: { css: '#opinion' },
        state: 'attached',
      },
    ],
    timeout: 2000,
  });
  const elapsed = performance.now() - t0;
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  assert.ok(
    elapsed >= 100,
    `expected wait to block until real commit at 120ms, finished in ${elapsed}ms`,
  );
  assert.equal(queryOnOldDocCount, 0, 'must NOT query or match #opinion on the old document');
  assert.ok(queryOnNewDocCount >= 1, 'should query #opinion only after new cross-document commit');
  assert.equal(reported(res).stepResults[1].newDocument, true);
  assert.equal(reported(res).stepResults[1].element?.name, 'New Opinion');

  // 4. Recreated iframe (old detached, new frameId attached with same logical name) also satisfies newDocument!
  const recreatedId = 'frame-process-2';
  setTimeout(() => {
    f.chrome.emit('Page.frameDetached', { frameId: childId, reason: 'remove' }, tab.session.id);
    f.chrome.emit(
      'Page.frameAttached',
      { frameId: recreatedId, parentFrameId: mainId },
      tab.session.id,
    );
    // Notice: bare frameAttached without commit yet; commit fires 40ms later.
    setTimeout(() => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: recreatedId,
          parentId: mainId,
          loaderId: 'loader-recreated',
          name: 'process_frame',
          url: 'https://oa.example.com/workflow/submit?step=3',
        }),
        tab.session.id,
      );
    }, 40);
  }, 40);

  const recreatedRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Space' },
      { action: 'wait', frame: { name: 'process_frame' }, newDocument: true, url: '*step=3*' },
    ],
    timeout: 2000,
  });
  assert.equal(recreatedRes.isError, undefined, JSON.stringify(recreatedRes.content));
  assert.equal(reported(recreatedRes).stepResults[1].frameId, f.session.frameAlias(recreatedId));
  assert.match(String(reported(recreatedRes).stepResults[1].url), /step=3/);
});

test('single-document condition pinning rejects cross-document URL and text stitching', async (t) => {
  for (const sameDoc of [true, false]) {
    let beforeHook: ((ctx: { action: string }) => Promise<void> | void) | undefined;
    const f = await agentFixture(t, {
      beforeAction: (ctx) => beforeHook?.(ctx),
    });
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const navChild = async (loaderId: string) => {
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: 'child-pin',
          parentId: tab.mainFrame.id,
          name: 'workflow',
          loaderId,
          url: `https://example.org/${loaderId}`,
        }),
        tab.session.id,
      );
      for (let i = 0; i < 80; i++) {
        if (tab.frames.find((fr) => fr.id === 'child-pin')?.loaderId === loaderId) return;
        await tick(5);
      }
    };
    await navChild('old');
    beforeHook = async (ctx) => {
      if (ctx.action === 'wait') await navChild('approved');
    };
    let changed = false;
    f.chrome.handle('Runtime.evaluate', () => ({
      result: { type: 'boolean', value: sameDoc || changed },
    }));
    (f.session as any).worldPoolFor = () => ({
      world: () => ({
        withClosedShadowRoots: async () => {
          await navChild('other');
          changed = true;
          return false;
        },
      }),
    });
    const r = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Space' },
        {
          action: 'wait',
          newDocument: true,
          frame: { name: 'workflow' },
          url: '*approved',
          target: { text: 'Ready' },
        },
        { action: 'press_key', key: 'Enter' },
      ],
      timeout: 450,
      waitFor: 'none',
    });
    assert.equal(keys.includes('Enter'), sameDoc);
    if (!sameDoc) {
      assert.equal(r.isError, true);
      assert.equal(reported(r).failedStepIndex, 1);
      assert.equal(reported(r).error, 'TimeoutError');
    }
  }
});

test('strict frameId rejects disposed aliases without falling back to same-named frames', async (t) => {
  const f = await agentFixture(t);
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
  await emitNav('child-orig', 'workflow', 'v1');
  const firstAlias = f.session.frameAlias('child-orig');
  f.chrome.emit('Page.frameDetached', { frameId: 'child-orig', reason: 'remove' }, tab.session.id);
  await tick(15);
  await emitNav('child-impostor', firstAlias, 'impostor');

  let evalRuns = 0;
  f.chrome.handle('Runtime.evaluate', () => {
    evalRuns++;
    return { result: { type: 'object', value: { type: 'json', json: '42' } } };
  });
  const res = await f.tool('browser_evaluate', {
    tabId,
    frameId: firstAlias,
    script: 'return 42;',
  });
  assert.equal(res.isError, true);
  assert.equal(reported(res).failedPhase, 'preflight');
  assert.match(String(reported(res).message), /frame: \{ name \}/);
  assert.equal(evalRuns, 0);
});

test('BFCache restore and OOPIF mergeTree loader changes increment Frame.documentCommit', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);

  const beforeBf = tab.mainFrame.documentCommit;
  const bfFrame = mkFrame({
    id: tab.mainFrame.id,
    loaderId: 'bf-loader-1',
    url: 'https://oa.test/bfcached',
  });
  f.chrome.handle('Page.getFrameTree', () => ({ frameTree: { frame: bfFrame } }));
  f.chrome.emit(
    'Page.frameNavigated',
    { frame: bfFrame, type: 'BackForwardCacheRestore' },
    tab.session.id,
  );
  await tick(25);
  assert.equal(tab.mainFrame.documentCommit, beforeBf + 1);

  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: 'oopif-1',
      parentId: tab.mainFrame.id,
      name: 'oopif_child',
      loaderId: 'oopif-l1',
      url: 'https://cross.test/v1',
    }),
    tab.session.id,
  );
  await tick(15);
  const oopifFrame = tab.frames.find((fr) => fr.id === 'oopif-1')!;
  const commitBeforeSwap = oopifFrame.documentCommit;
  (tab.framesManager as any).mergeTree(
    {
      frame: mkFrame({
        id: 'oopif-1',
        parentId: tab.mainFrame.id,
        name: 'oopif_child',
        loaderId: 'oopif-l2',
        url: 'https://cross.test/v2',
      }),
    },
    tab.session,
  );
  assert.equal(oopifFrame.documentCommit, commitBeforeSwap + 1);
});

test('textGone distinguishes permanent closed-shadow probe failures from recoverable stale errors', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  let enterFired = 0;
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown' && p.key === 'Enter') enterFired++;
  });
  f.chrome.handle('Runtime.evaluate', () => ({ result: { type: 'boolean', value: false } }));

  (f.session as any).worldPoolFor = () => ({
    world: () => ({
      withClosedShadowRoots: async () => {
        throw new Error('Permanent shadow probe failure');
      },
    }),
  });
  const perm = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 500,
    steps: [
      { action: 'wait', textGone: 'Pending' },
      { action: 'press_key', key: 'Enter' },
    ],
  });
  assert.equal(perm.isError, true);
  assert.match(String(reported(perm).message), /Permanent shadow probe failure/);
  assert.equal(enterFired, 0);

  let shadowAttempts = 0;
  (f.session as any).worldPoolFor = () => ({
    world: () => ({
      withClosedShadowRoots: async () => {
        shadowAttempts++;
        if (shadowAttempts === 1) throw new StaleElementError('transient nav');
        return false;
      },
    }),
  });
  const recov = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 500,
    steps: [{ action: 'wait', textGone: 'Pending' }],
  });
  assert.equal(recov.isError, undefined, JSON.stringify(recov.content));
  assert.ok(shadowAttempts >= 2);
});

test('ref visibility and hidden probes enforce unified geometry and 3-state absence semantics', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const keys: string[] = [];
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
  });

  // Zero-width ref is not visible under unified checkRefState.
  const zeroEl = new Element(tab.mainFrame, 240, tab.mainFrame.generation, tab.mainFrame.session);
  const zeroRef = f.session.addRef(zeroEl);
  zeroEl.evaluate = async (fn: any, arg: any) =>
    fn(
      {
        nodeType: 1,
        isConnected: true,
        tagName: 'INPUT',
        value: '',
        getBoundingClientRect: () => ({ width: 0, height: 25 }),
      },
      arg,
    );
  const origDescribe = f.session.describe.bind(f.session);
  f.session.describe = async () => ({ ref: zeroRef, visible: false }) as any;
  try {
    const vis = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'wait', ref: zeroRef, state: 'visible' },
        { action: 'press_key', key: 'Enter' },
      ],
      timeout: 300,
      waitFor: 'none',
    });
    assert.equal(vis.isError, true);
    assert.equal(reported(vis).error, 'TimeoutError');
    assert.equal(keys.includes('Enter'), false);
  } finally {
    f.session.describe = origDescribe;
  }

  // Context-only probe error stays unknown (pending); confirmed hidden releases Enter.
  const hiddenEl = new Element(tab.mainFrame, 304, tab.mainFrame.generation, tab.mainFrame.session);
  const hiddenRef = f.session.addRef(hiddenEl);
  let calls = 0;
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'c4-obj' } }));
  f.chrome.handle('Runtime.callFunctionOn', () => {
    if (++calls === 1) throw new Error('Cannot find context with specified id');
    return { result: { type: 'boolean', value: false } };
  });
  keys.splice(0);
  const ctxOnly = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'wait', ref: hiddenRef, state: 'hidden' },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 300,
    waitFor: 'none',
  });
  assert.equal(ctxOnly.isError, true);
  assert.equal(reported(ctxOnly).error, 'TimeoutError');
  assert.equal(keys.includes('Enter'), false);

  f.chrome.handle('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: true } }));
  keys.splice(0);
  const confirmed = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'wait', ref: hiddenRef, state: 'hidden' },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(confirmed.isError, undefined);
  assert.equal(keys.includes('Enter'), true);
});

test('ref condition with explicit logical frame re-verifies frame pin after async probe', async (t) => {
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
        id: 'd3-child',
        parentId: tab.mainFrame.id,
        name: 'wf_d3',
        loaderId: 'd3-old',
        url: 'https://example.org/d3-old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'd3-child'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'd3-child')!;
    const ref = f.session.addRef(new Element(child, 403, child.generation, child.session));
    f.chrome.handle('DOM.resolveNode', () => ({
      object: { type: 'object', objectId: 'd3-probe' },
    }));
    f.chrome.handle('Runtime.callFunctionOn', async () => {
      if (drift) {
        f.chrome.emit(
          'Page.navigatedWithinDocument',
          {
            frameId: child.id,
            url: 'https://example.org/d3-other',
            navigationType: 'historyApi',
          },
          tab.session.id,
        );
        for (let i = 0; i < 80 && !child.url.endsWith('/d3-other'); i++) await tick(5);
      }
      return { result: { type: 'boolean', value: true } };
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'wait', ref, state: 'hidden', frame: { url: '*/d3-old' } },
        { action: 'press_key', key: 'Enter' },
      ],
      timeout: 320,
      waitFor: 'none',
    });
    assert.equal(keys.includes('Enter'), !drift);
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).error, 'TimeoutError');
    }
  }
});

test('newDocument baseline tracks Frame instance identity across BFCache same-frameId restoration', async (t) => {
  for (const sameId of [true, false]) {
    let beforeWait: (() => Promise<void>) | undefined;
    const f = await agentFixture(t, {
      beforeAction: async (ctx) => {
        if (ctx.action === 'wait') await beforeWait?.();
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const parent = tab.mainFrame;
    const keys: string[] = [];
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    const emitNav = (
      frame: { id: string; parentId?: string; name?: string; loaderId: string; url: string },
      type: Protocol.Page.NavigationType = 'Navigation',
    ) => {
      f.chrome.emit('Page.frameNavigated', { frame: mkFrame(frame), type }, tab.session.id);
    };
    const waitUntil = async (fn: () => boolean) => {
      for (let i = 0; i < 100 && !fn(); i++) await tick(5);
      assert.equal(fn(), true, 'expected scripted frame update');
    };

    const main = { id: parent.id, loaderId: 'root-original', url: 'https://example.org/home' };
    emitNav(main);
    await waitUntil(() => parent.loaderId === 'root-original');
    emitNav({
      id: 'bf-child',
      parentId: parent.id,
      name: 'workflow',
      loaderId: 'initial',
      url: 'https://example.org/initial',
    });
    await waitUntil(() => tab.frames.find((fr) => fr.id === 'bf-child')?.loaderId === 'initial');
    const oldChild = tab.frames.find((fr) => fr.id === 'bf-child')!;
    const restoredId = sameId ? 'bf-child' : 'bf-child-2';
    const restoredFrame = mkFrame({
      id: restoredId,
      parentId: parent.id,
      name: 'workflow',
      loaderId: 'initial',
      url: 'https://example.org/initial',
    });
    f.chrome.handle('Page.getFrameTree', () => ({
      frameTree: {
        frame: mkFrame(main),
        childFrames: [{ frame: restoredFrame }],
      },
    }));

    let waitCalls = 0;
    beforeWait = async () => {
      waitCalls++;
      if (waitCalls === 1) {
        emitNav({ id: parent.id, loaderId: 'away', url: 'https://example.org/away' });
        await waitUntil(() => parent.loaderId === 'away' && oldChild.detached);
        emitNav(main, 'BackForwardCacheRestore');
        await waitUntil(
          () =>
            parent.loaderId === 'root-original' &&
            tab.frames.find((fr) => fr.id === restoredId)?.loaderId === 'initial',
        );
      } else if (waitCalls === 2) {
        emitNav({
          id: restoredId,
          parentId: parent.id,
          name: 'workflow',
          loaderId: 'final',
          url: 'https://example.org/final',
        });
        await waitUntil(() => tab.frames.find((fr) => fr.id === restoredId)?.loaderId === 'final');
      }
    };

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Tab' },
        { action: 'wait', newDocument: true },
        { action: 'wait', newDocument: true, frame: { name: 'workflow' }, url: '*/final' },
        { action: 'press_key', key: 'Enter' },
      ],
      timeout: 900,
      waitFor: 'none',
    });
    const currentChild = tab.frames.find((fr) => fr.id === restoredId);
    assert.equal(waitCalls, 2);
    assert.notEqual(oldChild, currentChild);
    assert.equal(currentChild?.loaderId, 'final');
    assert.equal(res.isError, undefined, JSON.stringify(reported(res)));
    assert.equal(keys.includes('Enter'), true);
    assert.equal(reported(res).completedSteps, 4);

    // Negative control: same-instance invalidation without a new commit still must NOT satisfy newDocument.
    beforeWait = async () => {
      currentChild?.invalidate();
    };
    const invalidRes = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'press_key', key: 'Tab' },
        { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
        { action: 'press_key', key: 'Escape' },
      ],
      timeout: 220,
      waitFor: 'none',
    });
    assert.equal(invalidRes.isError, true);
    assert.equal(keys.includes('Escape'), false);

    // Chained newDocument waits on the restored child consume each commit strictly once.
    for (const fresh of [false, true]) {
      let chainedWaits = 0;
      const chainKeysStart = keys.length;
      beforeWait = async () => {
        chainedWaits++;
        if (chainedWaits === 1) {
          emitNav({
            id: restoredId,
            parentId: parent.id,
            name: 'workflow',
            loaderId: fresh ? 'chain-a-fresh' : 'chain-a',
            url: 'https://example.org/chain-a',
          });
          await waitUntil(
            () =>
              tab.frames.find((fr) => fr.id === restoredId)?.loaderId ===
              (fresh ? 'chain-a-fresh' : 'chain-a'),
          );
        } else if (chainedWaits === 2 && fresh) {
          emitNav({
            id: restoredId,
            parentId: parent.id,
            name: 'workflow',
            loaderId: 'chain-b',
            url: 'https://example.org/chain-b',
          });
          await waitUntil(
            () => tab.frames.find((fr) => fr.id === restoredId)?.loaderId === 'chain-b',
          );
        }
      };
      const chainRes = await f.tool('browser_act', {
        tabId,
        steps: [
          { action: 'press_key', key: 'Tab' },
          { action: 'wait', newDocument: true, frame: { name: 'workflow' }, url: '*/chain-a' },
          { action: 'wait', newDocument: true, frame: { name: 'workflow' } },
          { action: 'press_key', key: 'Enter' },
        ],
        timeout: 450,
        waitFor: 'none',
      });
      const chainKeys = keys.slice(chainKeysStart);
      assert.equal(chainedWaits, 2);
      assert.equal(chainKeys.includes('Enter'), fresh);
      if (fresh) {
        assert.equal(chainRes.isError, undefined, JSON.stringify(reported(chainRes)));
        assert.equal(reported(chainRes).completedSteps, 4);
      } else {
        assert.equal(chainRes.isError, true);
        assert.equal(reported(chainRes).failedStepIndex, 2);
      }
    }
  }
});

test('value stability verification re-checks document validity after evaluate object-group cleanup', async (t) => {
  for (const mode of ['wait', 'matchStepIndex', 'expect'] as const) {
    for (const reload of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const keys: string[] = [];
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
      });
      const navWorkflow = async (loaderId: string) => {
        f.chrome.emit(
          'Page.frameNavigated',
          mkNav({
            id: 'val-workflow',
            parentId: tab.mainFrame.id,
            name: 'workflow',
            loaderId,
            url: `https://example.org/${loaderId}`,
          }),
          tab.session.id,
        );
        for (
          let i = 0;
          i < 80 && tab.frames.find((fr) => fr.id === 'val-workflow')?.loaderId !== loaderId;
          i++
        ) {
          await tick(5);
        }
      };
      await navWorkflow('initial');
      const frame = tab.frames.find((fr) => fr.id === 'val-workflow')!;
      const ref = f.session.addRef(new Element(frame, 610, frame.generation, frame.session));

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

      let verificationGroup: string | undefined;
      let released = false;
      let samples = 0;
      const stableMs = mode === 'matchStepIndex' ? 30 : 0;
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n610' } }));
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
        ) as Record<string, unknown> | undefined;
        if (value?.matches === true && value.connected === true) {
          verificationGroup = (p as { objectGroup?: string }).objectGroup;
        }
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', async (p) => {
        const group = (p as { objectGroup?: string }).objectGroup;
        if (group && group === verificationGroup) {
          if (++samples === 1 && stableMs > 0) return;
          released = true;
          if (stableMs > 0) await tick(stableMs);
          if (reload) await navWorkflow('replacement');
        }
      });

      const check =
        mode === 'wait' ? { ref, value: 'draft', stableMs } : { matchStepIndex: 0, stableMs };
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          { action: 'fill', ref, text: 'draft' },
          ...(mode === 'expect'
            ? []
            : [
                { action: 'wait', ...check },
                { action: 'press_key', key: 'Enter' },
              ]),
        ],
        ...(mode === 'expect' ? { expect: check } : {}),
        timeout: 900,
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${mode} reload=${reload}: ${JSON.stringify({ r, keys, loader: frame.loaderId })}`;
      assert.equal(released, true, evidence);
      assert.equal(frame.loaderId, reload ? 'replacement' : 'initial', evidence);
      if (mode === 'expect') {
        assert.equal(r.verification?.matched === true, !reload, evidence);
      } else {
        assert.equal(keys.includes('Enter'), !reload, evidence);
        if (reload) {
          assert.equal(res.isError, true, evidence);
          assert.equal(r.failedStepAction, 'wait', evidence);
        } else {
          assert.equal(res.isError, undefined, evidence);
          assert.equal(r.completedSteps, 3, evidence);
        }
      }
    }
  }
});

test('stableMs excludes async object-group cleanup latency and rejects virtualized proxy textarea buffers', async (t) => {
  // 1. Delayed releaseObjectGroup cannot count toward stableMs; same-document reset is caught.
  for (const mode of ['ref', 'matchStepIndex', 'expect'] as const) {
    for (const reset of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 640, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const keys: string[] = [];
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
      const samples: Array<{ t: number; matches: boolean }> = [];
      const stableMs = 150;
      let verificationGroup: string | undefined;
      let blocked = false;

      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
      });
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n640' } }));
      f.chrome.handle('Input.insertText', (p) => {
        field.value = String((p as { text?: string }).text ?? '');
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
        ) as Record<string, unknown> | undefined;
        if (fn.includes('checkElementValueInPage') && value) {
          samples.push({ t: performance.now(), matches: value.matches === true });
          if (value.matches === true && value.connected === true) {
            verificationGroup = (p as { objectGroup?: string }).objectGroup;
          }
        }
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', async (p) => {
        const group = (p as { objectGroup?: string }).objectGroup;
        if (!blocked && group && group === verificationGroup && samples.length === 2) {
          blocked = true;
          if (reset) field.value = 'reset';
          await tick(stableMs + 15);
        }
      });

      const cond =
        mode === 'ref' ? { ref, value: 'draft', stableMs } : { matchStepIndex: 0, stableMs };
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          { action: 'fill', ref, text: 'draft' },
          ...(mode === 'expect'
            ? []
            : [
                { action: 'wait', ...cond },
                { action: 'press_key', key: 'Enter' },
              ]),
        ],
        ...(mode === 'expect' ? { expect: cond } : {}),
        timeout: 900,
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${mode} reset=${reset}: ${JSON.stringify({ samples, keys, r })}`;
      assert.ok(samples.length >= 2, evidence);
      if (!reset) {
        assert.ok(
          samples.at(-1)!.t - samples[0]!.t >= stableMs - 5,
          `${evidence}: actual sampled span must reach stableMs`,
        );
      }
      if (mode === 'expect') {
        assert.equal(r.verification?.matched === true, !reset, evidence);
      } else {
        assert.equal(keys.includes('Enter'), !reset, evidence);
        if (reset) {
          assert.equal(res.isError, true, evidence);
          assert.equal(r.failedStepAction, 'wait', evidence);
        } else {
          assert.equal(res.isError, undefined, evidence);
          assert.equal(r.completedSteps, 3, evidence);
        }
      }
    }
  }

  // 2. Proxy textarea buffers are rejected consistently across matchStepIndex, expect, and direct ref wait.
  for (const mode of ['matchStepIndex', 'expect', 'ref', 'direct_wait'] as const) {
    for (const proxy of [true, false]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 641, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const keys: string[] = [];
      const doc: { activeElement?: unknown } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const field = Object.assign(proxy ? new HTMLTextAreaElement() : new HTMLInputElement(), {
        isConnected: true,
        nodeType: 1,
        tagName: proxy ? 'TEXTAREA' : 'INPUT',
        type: 'text',
        value: mode === 'direct_wait' ? 'draft' : '',
        getRootNode: () => doc,
        getAttribute: (k: string) => (proxy && k === 'role' ? 'code' : null),
        matches: () => false,
        focus() {
          doc.activeElement = this;
        },
        select() {},
      });
      doc.activeElement = field;
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
      });
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n641' } }));
      f.chrome.handle('Runtime.releaseObjectGroup', () => {});
      f.chrome.handle('Input.insertText', (p) => {
        field.value = String((p as { text?: string }).text ?? '');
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
        return { result: { type: typeof value, value } };
      });

      const cond =
        mode === 'ref' || mode === 'direct_wait'
          ? { ref, value: 'draft', stableMs: 20 }
          : { matchStepIndex: 0, stableMs: 20 };
      const steps =
        mode === 'direct_wait'
          ? [
              { action: 'wait', ...cond },
              { action: 'press_key', key: 'Enter' },
            ]
          : [
              { action: 'fill', ref, text: 'draft' },
              ...(mode === 'expect'
                ? []
                : [
                    { action: 'wait', ...cond },
                    { action: 'press_key', key: 'Enter' },
                  ]),
            ];
      const res = await f.tool('browser_act', {
        tabId,
        steps,
        ...(mode === 'expect' ? { expect: cond } : {}),
        timeout: 600,
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${mode} proxy=${proxy}: ${JSON.stringify({ keys, r })}`;
      if (mode === 'expect') {
        assert.equal(r.verification?.matched === true, !proxy, evidence);
      } else {
        assert.equal(keys.includes('Enter'), !proxy, evidence);
        if (proxy) {
          assert.equal(res.isError, true, evidence);
          assert.equal(r.failedStepAction, 'wait', evidence);
        } else {
          assert.equal(res.isError, undefined, evidence);
          assert.equal(r.completedSteps, mode === 'direct_wait' ? 2 : 3, evidence);
        }
      }
    }
  }
});

test('pollConditions shares a single decrementing poll budget across sequential RPCs and blocks late native dialogs past deadline', async (t) => {
  // 1. Compound loadState + target.text shares one deadline across sequential probes.
  for (const slow of [false, true]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    f.chrome.handle('Runtime.evaluate', async (p) => {
      const expr = String((p as { expression?: string }).expression ?? '');
      if (expr === 'globalThis') return { result: { type: 'object', objectId: 'global-1' } };
      if (expr.includes('hasVisibleTextInTree') || expr.includes('Ready')) {
        await tick(slow ? 75 : 10);
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'boolean', value: true } };
    });
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('readyState')) {
        await tick(slow ? 75 : 10);
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'boolean', value: true } };
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', loadState: 'complete', target: { text: 'Ready' } }],
      timeout: 110,
      waitFor: 'none',
    });
    const r = reported(res);
    const evidence = `compound slow=${slow}: ${JSON.stringify(r)}`;
    if (slow) {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'TimeoutError', evidence);
    } else {
      assert.equal(res.isError, undefined, evidence);
      assert.equal(r.completedSteps, 1, evidence);
    }
  }

  // 2. Ref state check + describe() share one deadline across browser_wait, expect, and anyOf.
  for (const entry of ['wait', 'expect', 'anyOf'] as const) {
    for (const slow of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 777, tab.mainFrame.generation, tab.session);
      const ref = f.session.addRef(el);
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n777' } }));
      f.chrome.handle('Accessibility.getPartialAXTree', () => ({ nodes: [] }));
      f.chrome.handle('Runtime.callFunctionOn', async (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        await tick(slow ? 80 : 10);
        if (fn.includes('checkRefState')) return { result: { type: 'boolean', value: true } };
        return {
          result: {
            type: 'object',
            value: [
              {
                ok: true,
                value: {
                  tag: 'button',
                  text: 'OK',
                  visible: true,
                  enabled: true,
                  inViewport: true,
                },
              },
            ],
          },
        };
      });
      const res =
        entry === 'wait'
          ? await f.tool('browser_wait', {
              tabId,
              condition: { ref, state: 'visible' },
              timeout: 120,
            })
          : await f.tool('browser_act', {
              tabId,
              steps: [{ action: 'wait', ms: 1 }],
              expect:
                entry === 'expect'
                  ? { ref, state: 'visible' }
                  : { anyOf: [{ ref, state: 'visible' }, { url: '*/never' }] },
              timeout: 120,
              waitFor: 'none',
            });
      const r = reported(res);
      const evidence = `${entry} slow=${slow}: ${JSON.stringify(r)}`;
      if (slow) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        if (entry === 'wait') assert.equal(r.matched, true, evidence);
        else assert.equal(r.expectation, 'met', evidence);
      }
    }
  }

  // 3. Native dialog arriving after the total wait deadline expires must fail with TimeoutError,
  // while one arriving within the deadline matches normally.
  for (const afterDeadline of [false, true]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    let emitted = false;
    const emitDialog = (message: string) => {
      if (emitted) return;
      emitted = true;
      f.chrome.emit(
        'Page.javascriptDialogOpening',
        {
          url: tab.url,
          message,
          type: 'confirm',
          hasBrowserHandler: true,
          defaultPrompt: '',
          frameId: tab.mainFrame.id,
        },
        tab.session.id,
      );
    };
    f.chrome.handle('Runtime.evaluate', (p) => {
      const expr = String((p as { expression?: string }).expression ?? '');
      if (expr === 'globalThis') return { result: { type: 'object', objectId: 'global-1' } };
      return { result: { type: 'boolean', value: false } };
    });
    f.chrome.handle('Runtime.callFunctionOn', () => {
      if (afterDeadline) {
        // Hold the event loop slightly past the 25ms deadline, then emit the dialog before
        // returning so openedDialog is populated on the next poll loop check.
        const spinUntil = performance.now() + 45;
        while (performance.now() < spinUntil) {}
        emitDialog('Late confirm');
      } else {
        setTimeout(() => emitDialog('Timely confirm'), 10);
      }
      return { result: { type: 'boolean', value: false } };
    });
    const res = await f.tool('browser_wait', {
      tabId,
      condition: { loadState: 'complete' },
      timeout: afterDeadline ? 25 : 150,
    });
    const r = reported(res);
    const evidence = `dialog afterDeadline=${afterDeadline} emitted=${emitted}: ${JSON.stringify(r)}`;
    assert.equal(emitted, true, evidence);
    if (afterDeadline) {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.error, 'TimeoutError', evidence);
    } else {
      assert.equal(res.isError, undefined, evidence);
      assert.equal(r.interruptedByDialog, true, evidence);
      assert.equal(r.dialog?.message, 'Timely confirm', evidence);
    }
  }
});

test('browser_wait shares one deadline across implicit active-tab resolution, delay, and condition paths', async (t) => {
  for (const kind of ['delay', 'condition', 'both'] as const) {
    for (const mode of ['ok', 'slow', 'split'] as const) {
      const f = await agentFixture(t);
      await f.tool('browser_navigate', { action: 'open' });
      const { tabId: tab2Id } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab2 = f.session.tab(tab2Id);
      f.chrome.handle('Runtime.evaluate', async (p, cmd) => {
        const expr = String((p as { expression?: string }).expression ?? '');
        if (expr.includes('hasFocus')) {
          if (mode === 'slow') await tick(125);
          else if (mode === 'split') await tick(65);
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
        if (expr === 'globalThis') return { result: { type: 'object', objectId: 'g-wait' } };
        return { result: { type: 'boolean', value: true } };
      });
      f.chrome.handle('Runtime.callFunctionOn', async () => {
        if (mode === 'split' && kind === 'condition') await tick(75);
        return { result: { type: 'boolean', value: true } };
      });
      const args: Record<string, unknown> = {
        timeout: mode === 'split' ? 110 : 75,
        ...(kind === 'delay' || kind === 'both' ? { ms: mode === 'split' ? 70 : 15 } : {}),
        ...(kind === 'condition' || kind === 'both'
          ? { condition: { loadState: 'complete' } }
          : {}),
      };
      const res = await f.tool('browser_wait', args);
      const r = reported(res);
      const evidence = `${kind} ${mode}: ${JSON.stringify(r)}`;
      if (mode === 'ok') {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.matched, true, evidence);
      } else {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
      }
    }
  }
});

test('value stability cleanup enforces deadline and abort signal, and pollConditions rejects cancellation on probe return', async (t) => {
  // 1. Delayed Runtime.releaseObjectGroup past deadline rejects match across wait/expect ref/matchStepIndex.
  for (const mode of ['waitRef', 'waitIndex', 'expectRef', 'expectIndex'] as const) {
    for (const slowCleanup of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 790, tab.mainFrame.generation, tab.session);
      const ref = f.session.addRef(el);
      el.fill = async () => {};
      el.readPostEditControlState = async () => ({ value: 'OK', isProxy: false });
      let checkGroup: string | undefined;
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n790' } }));
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('checkElementValueInPage')) {
          checkGroup = (p as { objectGroup?: string }).objectGroup;
          return {
            result: {
              type: 'object',
              value: { connected: true, matches: true, isPassword: false, length: 2 },
            },
          };
        }
        return { result: { type: 'boolean', value: true } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', async (p) => {
        if (
          slowCleanup &&
          checkGroup &&
          (p as { objectGroup?: string }).objectGroup === checkGroup
        ) {
          await tick(210);
        }
      });
      const check =
        mode === 'waitRef' || mode === 'expectRef'
          ? { ref, value: 'OK', stableMs: 0 }
          : { matchStepIndex: 0, stableMs: 0 };
      const isExpect = mode === 'expectRef' || mode === 'expectIndex';
      const steps =
        mode === 'waitRef'
          ? [{ action: 'wait', ...check }]
          : mode === 'waitIndex'
            ? [
                { action: 'fill', ref, text: 'OK' },
                { action: 'wait', ...check },
              ]
            : [{ action: 'fill', ref, text: 'OK' }];
      const res = await f.tool('browser_act', {
        tabId,
        steps,
        ...(isExpect ? { expect: check } : {}),
        timeout: 120,
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${mode} slowCleanup=${slowCleanup}: ${JSON.stringify(r)}`;
      if (slowCleanup) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        if (isExpect) assert.equal(r.expectation, 'met', evidence);
        else assert.equal(r.completedSteps, steps.length, evidence);
      }
    }
  }

  // 2. Abort during final object-group cleanup rejects instead of returning matched=true
  // across both verifyElementValueStability and pollConditions.
  for (const target of ['value', 'document'] as const) {
    for (const cancelDuringCleanup of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 791, tab.mainFrame.generation, tab.session);
      const ref = f.session.addRef(el);
      const ac = new AbortController();
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n791' } }));
      f.chrome.handle('Runtime.evaluate', (p) => {
        const expr = String((p as { expression?: string }).expression ?? '');
        if (expr === 'globalThis') return { result: { type: 'object', objectId: 'g-cancel' } };
        return { result: { type: 'boolean', value: true } };
      });
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('checkElementValueInPage')) {
          return {
            result: {
              type: 'object',
              value: { connected: true, matches: true, isPassword: false, length: 2 },
            },
          };
        }
        return { result: { type: 'boolean', value: true } };
      });
      const abortInCleanup = () => {
        if (cancelDuringCleanup && !ac.signal.aborted) ac.abort(new Error('cancelled-in-cleanup'));
      };
      f.chrome.handle('Runtime.releaseObject', abortInCleanup);
      f.chrome.handle('Runtime.releaseObjectGroup', abortInCleanup);
      if (target === 'value') {
        const armed = armExpectation(f.session, tab, {
          kind: 'value',
          ref,
          value: 'OK',
          stableMs: 0,
        });
        const run = () =>
          verifyExpectation(
            f.session,
            tab,
            normalizeActExpect({ ref, value: 'OK', stableMs: 0 }, { allowDownload: false }),
            armed,
            {
              timeout: 400,
              signal: ac.signal,
            },
          );
        if (cancelDuringCleanup) await assert.rejects(run, /cancelled-in-cleanup/);
        else assert.equal((await run()).matched, true);
      } else {
        const cond = normalizeCondition({ ref, state: 'hidden' }, 'test');
        const run = () =>
          waitForDocumentCondition(f.session, tab, cond, { timeout: 400, signal: ac.signal });
        if (cancelDuringCleanup) await assert.rejects(run, /cancelled-in-cleanup/);
        else assert.equal((await run()).matched, true);
      }
    }
  }
});

test('condition verification honors native dialogs opened during cleanup and fixed delays re-check deadline on wakeup', async (t) => {
  // 1. Q4: Native dialog opened during Runtime.releaseObjectGroup cleanup interrupts wait/expect
  // and selects the modal branch in anyOf instead of falsely matching the preceding condition.
  for (const mode of ['wait', 'expect', 'anyOf', 'value'] as const) {
    for (const popup of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 795, tab.mainFrame.generation, tab.session);
      const ref = f.session.addRef(el);
      let emitted = false;
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n795' } }));
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        if (fn.includes('checkElementValueInPage')) {
          return {
            result: {
              type: 'object',
              value: { connected: true, matches: true, isPassword: false, length: 2 },
            },
          };
        }
        return { result: { type: 'boolean', value: true } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', async () => {
        if (popup && !emitted) {
          emitted = true;
          f.chrome.emit(
            'Page.javascriptDialogOpening',
            {
              url: tab.url,
              message: 'Cleanup alert',
              type: 'alert',
              hasBrowserHandler: true,
              defaultPrompt: '',
              frameId: tab.mainFrame.id,
            },
            tab.session.id,
          );
          for (let i = 0; i < 40 && !f.session.dialog(tab.id); i++) await tick(5);
        }
      });
      const res =
        mode === 'wait'
          ? await f.tool('browser_wait', {
              tabId,
              condition: { ref, state: 'hidden' },
              timeout: 400,
            })
          : await f.tool('browser_act', {
              tabId,
              steps: [{ action: 'wait', ms: 1 }],
              expect:
                mode === 'expect'
                  ? { ref, state: 'hidden' }
                  : mode === 'anyOf'
                    ? { anyOf: [{ ref, state: 'hidden' }, { modal: true }] }
                    : { ref, value: 'OK', stableMs: 0 },
              timeout: 400,
              waitFor: 'none',
            });
      const r = reported(res);
      const evidence = `${mode} popup=${popup}: ${JSON.stringify(r)}`;
      assert.equal(res.isError, undefined, evidence);
      if (mode === 'wait') {
        assert.equal(r.matched, !popup, evidence);
        assert.equal(Boolean(r.interruptedByDialog), popup, evidence);
      } else if (mode === 'anyOf') {
        assert.equal(r.expectation, 'met', evidence);
        assert.equal(r.verification?.matchedIndex, popup ? 1 : 0, evidence);
      } else {
        assert.equal(r.expectation, popup ? 'interrupted' : 'met', evidence);
        assert.equal(Boolean(r.verification?.interruptedByDialog), popup, evidence);
      }
    }
  }

  // 2. Q5: Fixed ms delay re-checks timerStep() after wakeup so event-loop stalls past timeout
  // throw TimeoutError instead of falsely reporting success.
  for (const entry of ['wait', 'act'] as const) {
    for (const stall of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      if (stall) {
        setTimeout(() => {
          const until = performance.now() + 180;
          while (performance.now() < until) {}
        }, 25);
      }
      const res =
        entry === 'wait'
          ? await f.tool('browser_wait', { tabId, ms: 60, timeout: 140 })
          : await f.tool('browser_act', {
              tabId,
              steps: [{ action: 'wait', ms: 60 }],
              timeout: 140,
              waitFor: 'none',
            });
      const r = reported(res);
      const evidence = `${entry} stall=${stall}: ${JSON.stringify(r)}`;
      if (stall) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        if (entry === 'wait') assert.equal(r.matched, true, evidence);
        else assert.equal(r.completedSteps, 1, evidence);
      }
    }
  }
});
