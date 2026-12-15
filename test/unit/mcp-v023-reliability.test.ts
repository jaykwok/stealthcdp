import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser } from '../../src/browser/browser.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../../src/mcp/manager.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';
import { encodePng } from '../../src/mcp/png.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;

function makeAxButton(
  nodeId: string,
  backendDOMNodeId: number,
  name: string,
): Protocol.Accessibility.AXNode {
  return {
    nodeId,
    ignored: false,
    role: { type: 'role', value: 'button' },
    name: { type: 'computedString', value: name },
    backendDOMNodeId,
  };
}

function makeLayoutSnapshot(
  frameIds: readonly string[],
  backendIdsByFrame: readonly (readonly number[])[],
): Protocol.DOMSnapshot.CaptureSnapshotResponse {
  return {
    strings: [...frameIds],
    documents: frameIds.map((_, docIdx) => {
      const backendIds = backendIdsByFrame[docIdx] ?? [];
      return {
        frameId: docIdx,
        nodes: { backendNodeId: [...backendIds] },
        layout: {
          nodeIndex: backendIds.map((_, i) => i),
          bounds: backendIds.map((_, i) => [10, 10 + i * 40, 120, 30]),
        },
      };
    }),
  } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
}

const layoutMetrics: Protocol.Page.GetLayoutMetricsResponse = {
  layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
  visualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 0,
    pageY: 0,
    clientWidth: 800,
    clientHeight: 600,
    scale: 1,
    zoom: 1,
  },
  contentSize: { x: 0, y: 0, width: 800, height: 600 },
  cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
  cssVisualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 0,
    pageY: 0,
    clientWidth: 800,
    clientHeight: 600,
    scale: 1,
    zoom: 1,
  },
  cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
};

async function scriptedMcp(t: TestContext, options: BrowserSessionManagerOptions = {}) {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client(
    { name: 'v023-reliability', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await manager.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const session = manager.session('alice', id);
  return { chrome, browser, manager, session, client, tool };
}

test('batch steps pre-validate statically before dispatching any input and wait rejects empty conditions', async (t) => {
  const f = await scriptedMcp(t);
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

test('MCP resource snapshots and marked screenshots do not clobber the diff baseline', async (t) => {
  const f = await scriptedMcp(t);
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

test('dynamic MCP instructions reflect registered tools and stay aligned with tools/list', async (t) => {
  // Default headless server (10 agent tools + browser_evaluate, no browser_handoff)
  const standard = await scriptedMcp(t);
  const standardToolObjs = (await standard.client.listTools()).tools;
  const standardTools = standardToolObjs.map((tool) => tool.name);
  const standardInstructions = standard.client.getInstructions() ?? '';
  assert.deepEqual(standardTools, [
    'browser_tabs',
    'browser_snapshot',
    'browser_find',
    'browser_read',
    'browser_wait',
    'browser_screenshot',
    'browser_navigate',
    'browser_act',
    'browser_dialog',
    'browser_close_tab',
    'browser_evaluate',
  ]);
  for (const name of standardTools) assert.match(standardInstructions, new RegExp(name));
  assert.doesNotMatch(standardInstructions, /browser_handoff|browser_admin|browser_capture/);
  assert.match(standardInstructions, /browser_navigate\(action="open", snapshot=true\)/);
  assert.match(standardInstructions, /browser_snapshot/);

  // readOnly server exposes strictly the 6 inspect tools (and only read-only network/console when explicitly requested)
  const readOnly = await scriptedMcp(t, { readOnly: true });
  const roToolObjs = (await readOnly.client.listTools()).tools;
  const roTools = roToolObjs.map((tool) => tool.name);
  const roInstructions = readOnly.client.getInstructions() ?? '';
  assert.deepEqual(roTools, [
    'browser_tabs',
    'browser_snapshot',
    'browser_find',
    'browser_read',
    'browser_wait',
    'browser_screenshot',
  ]);
  for (const name of roTools) assert.match(roInstructions, new RegExp(name));
  assert.doesNotMatch(
    roInstructions,
    /browser_navigate|browser_act|browser_dialog|browser_close_tab|browser_evaluate|browser_handoff/,
  );

  const roWithExt = await scriptedMcp(t, {
    readOnly: true,
    extensions: ['network', 'console', 'evaluate', 'admin', 'handoff'],
  });
  assert.deepEqual(
    (await roWithExt.client.listTools()).tools.map((tool) => tool.name),
    [
      'browser_tabs',
      'browser_snapshot',
      'browser_find',
      'browser_read',
      'browser_wait',
      'browser_screenshot',
      'browser_network',
      'browser_console',
    ],
  );

  // Trimmed configuration via disabledTools removes tools from both tools/list and instructions
  const core = await scriptedMcp(t, {
    disabledTools: [
      'browser_evaluate',
      'browser_find',
      'browser_read',
      'browser_wait',
      'browser_screenshot',
      'browser_dialog',
      'browser_close_tab',
      'browser_handoff',
    ],
  });
  const coreTools = (await core.client.listTools()).tools;
  const coreInstructions = core.client.getInstructions() ?? '';
  assert.deepEqual(
    coreTools.map((tool) => tool.name),
    ['browser_tabs', 'browser_snapshot', 'browser_navigate', 'browser_act'],
  );
  assert.doesNotMatch(
    coreInstructions,
    /browser_evaluate|browser_find|browser_read|browser_wait|browser_screenshot|browser_dialog|browser_close_tab|browser_handoff/,
  );

  // Local handoff enabled -> includes browser_handoff; remoteHandoff without HTTP origin does not register browser_handoff
  const noOriginRemote = await scriptedMcp(t, { remoteHandoff: true });
  assert.ok(
    !(await noOriginRemote.client.listTools()).tools.some(
      (tool) => tool.name === 'browser_handoff',
    ),
  );
  const handoff = await scriptedMcp(t, { humanInteraction: true });
  const handoffTools = (await handoff.client.listTools()).tools.map((tool) => tool.name);
  const handoffInstructions = handoff.client.getInstructions() ?? '';
  assert.ok(handoffTools.includes('browser_handoff'));
  assert.match(handoffInstructions, /browser_handoff/);

  // Lightweight schema-size efficiency regression guard (ceiling, not brittle exact equality)
  const standardBytes = Buffer.byteLength(JSON.stringify(standardToolObjs), 'utf8');
  const roBytes = Buffer.byteLength(JSON.stringify(roToolObjs), 'utf8');
  const coreBytes = Buffer.byteLength(JSON.stringify(coreTools), 'utf8');
  assert.ok(standardBytes < 40_000, `standard tools schema unexpectedly large: ${standardBytes} B`);
  assert.ok(roBytes < 16_000, `inspect tools schema unexpectedly large: ${roBytes} B`);
  assert.ok(
    coreBytes <= standardBytes * 0.75,
    `trimmed core (${coreBytes} B) should save >=25% vs standard (${standardBytes} B)`,
  );
});

test('SessionStatus and browser://state expose permanent connection-level inputBlocked without leaking error details', async (t) => {
  const f = await scriptedMcp(t);
  await f.tool('browser_navigate', { action: 'open', url: 'about:blank' });

  const readState = async () => {
    const res = await f.client.readResource({ uri: 'browser://state' });
    return JSON.parse((res.contents[0] as { text: string }).text) as Record<string, unknown>;
  };

  assert.equal(f.session.status().inputBlocked, false);
  assert.equal((await readState()).inputBlocked, false);
  assert.equal(reported(await f.tool('browser_tabs')).inputBlocked, false);

  // Transient cleanup-in-progress must NOT report permanent inputBlocked.
  f.browser.input.cleaningStarted();
  try {
    assert.equal(f.session.status().inputBlocked, false);
    assert.equal((await readState()).inputBlocked, false);
  } finally {
    f.browser.input.cleaningFinished();
  }

  // Permanent coordinator block sets inputBlocked: true without exposing internal error details.
  f.browser.input.block(new Error('SECRET_CLEANUP_DETAIL'));
  assert.equal(f.session.status().inputBlocked, true);
  const stateText = (
    (await f.client.readResource({ uri: 'browser://state' })).contents[0] as { text: string }
  ).text;
  assert.equal(JSON.parse(stateText).inputBlocked, true);
  assert.doesNotMatch(stateText, /SECRET_CLEANUP_DETAIL/);
  assert.equal(reported(await f.tool('browser_tabs')).inputBlocked, true);
});

test('CLI thin client supports snap --offset, find --frame/--limit, wait --ms/--frame, and snapshot size stays compact', async (t) => {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('DOM.resolveNode', (params) => ({
    object: { type: 'object', objectId: `obj-${params?.backendNodeId ?? 0}` },
  }));
  chrome.handle('Runtime.callFunctionOn', (params) => {
    if (params.functionDeclaration === 'function(){return this.isConnected}') {
      return { result: { type: 'boolean', value: true } };
    }
    const ids = (params.arguments ?? [])
      .slice(1)
      .map((a: any) => Number(String(a.objectId ?? '').replace('obj-', '')));
    return {
      result: {
        type: 'object',
        value: ids.map((id) => ({
          ok: true,
          value: {
            tag: 'button',
            text: `Action ${id - 200}`,
            visible: true,
            enabled: true,
            box: { x: 10, y: 10, width: 120, height: 30 },
          },
        })),
      },
    };
  });
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
  const buttons = [1, 2, 3].map((i) => makeAxButton(`b${i}`, 200 + i, `Action ${i}`));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['t1', ...buttons.map((b) => b.nodeId)],
      },
      {
        nodeId: 't1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Long explanatory text '.repeat(8) },
      },
      ...buttons,
    ],
  }));
  const browser = await chrome.connect();
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([browser.tabs[0]!.mainFrame.id], [[201, 202, 203]]),
  );
  t.mock.method(Browser, 'launch', async () => browser);

  const token = randomBytes(24).toString('hex');
  const manager = new BrowserSessionManager();
  const socketServer = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'cli-user' },
  });
  t.after(async () => {
    await socketServer.close();
    await manager.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });

  const conn = { path: socketServer.path, token };
  const opened = await runCliSubcommand(['open', 'about:blank', '--json'], conn);
  assert.equal(opened.exitCode, 0);

  // snap --limit 1 --offset 1 paginates cleanly without Unknown option error.
  const page1 = await runCliSubcommand(['snap', '--limit', '1', '--offset', '0', '--json'], conn);
  assert.equal(page1.exitCode, 0);
  const page2 = await runCliSubcommand(['snap', '--limit', '1', '--offset', '1', '--json'], conn);
  assert.equal(page2.exitCode, 0);
  assert.equal((page2.data as { offset: number; nodes: Array<{ name: string }> }).offset, 1);
  assert.equal((page2.data as { nodes: Array<{ name: string }> }).nodes[0]?.name, 'Action 2');

  // Snapshot efficiency sanity: interactive < full, and unchanged diff < interactive.
  const fullSnap = await runCliSubcommand(['snap', '--full'], conn);
  const interactiveSnap = await runCliSubcommand(['snap'], conn);
  const diffSnap = await runCliSubcommand(['snap', '--diff'], conn);
  assert.equal(fullSnap.exitCode, 0);
  assert.equal(interactiveSnap.exitCode, 0);
  assert.equal(diffSnap.exitCode, 0);
  assert.ok(interactiveSnap.stdout.length < fullSnap.stdout.length);
  assert.ok(diffSnap.stdout.length < interactiveSnap.stdout.length);

  // wait --ms and --frame/--url work via CLI.
  const waitMs = await runCliSubcommand(['wait', '--ms', '5', '--json'], conn);
  assert.equal(waitMs.exitCode, 0);
  assert.equal((waitMs.data as { matched: boolean }).matched, true);

  const waitUrl = await runCliSubcommand(
    ['wait', '--url', 'about:blank', '--frame', 'f1', '--json'],
    conn,
  );
  assert.equal(waitUrl.exitCode, 0);
  assert.equal((waitUrl.data as { matched: boolean }).matched, true);

  // find --role --frame --limit works via CLI.
  const found = await runCliSubcommand(
    ['find', '--role', 'button', '--frame', 'f1', '--limit', '1', '--json'],
    conn,
  );
  assert.equal(found.exitCode, 0);
  assert.equal((found.data as { elements: unknown[] }).elements.length, 1);
});
