import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  readElementControlValue,
  readPostEditControlInPage,
} from '../../src/dom/browser-runtime.ts';
import { Element } from '../../src/dom/element.ts';
import { TimeoutError } from '../../src/errors.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { selectNodes } from '../../src/runtime/snapshot/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  createAgentFixture,
  createLaunchedMcpFixture,
  fakeFrame,
  layoutMetrics,
  mkDomNode,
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
const defaultLayout = layoutMetrics(1280, 720, 2400);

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

test('browser_act expect: value stability (oscillation, >1000-char, password masking), canceled download failure, and modal subtree scoping', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-expect-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await launchedFixture(t, { downloadDir: dlDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['t1', 'outside', 'dlg'],
      },
      {
        nodeId: 't1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Amount' },
        backendDOMNodeId: 201,
      },
      {
        nodeId: 'outside',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'OUTSIDE_TEXT' },
        backendDOMNodeId: 202,
      },
      {
        nodeId: 'dlg',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'OTHER_DIALOG' },
        childIds: ['dlg-inside'],
        backendDOMNodeId: 203,
      },
      {
        nodeId: 'dlg-inside',
        parentId: 'dlg',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'INSIDE_MODAL_BODY' },
        backendDOMNodeId: 204,
      },
    ],
  }));
  const snap = reported(await f.tool('browser_snapshot', { tabId }));
  const ref = snap.nodes[0].ref as string;

  // P1-5a: Continuous polling catches value oscillation (a -> b -> a) inside stableMs!
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'obj-201' } }));
  let currentVal = '1000';
  let currentIsPassword = false;
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const expected = String(params.arguments?.[0]?.value ?? '');
    const matches = currentVal === expected;
    return {
      result: {
        type: 'object',
        value: {
          connected: true,
          matches,
          isPassword: currentIsPassword,
          length: currentVal.length,
          ...(currentIsPassword ? {} : { preview: currentVal.slice(0, 120) }),
        },
      },
    };
  });

  // Flip to '0' partway through stableMs, then back to '1000' too late to hold 180ms inside 260ms budget.
  const t1 = setTimeout(() => {
    currentVal = '0';
  }, 45);
  const t2 = setTimeout(() => {
    currentVal = '1000';
  }, 150);
  const oscillated = await f.tool('browser_act', {
    tabId,
    timeout: 260,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: '1000', stableMs: 180 },
  });
  clearTimeout(t1);
  clearTimeout(t2);
  assert.equal(oscillated.isError, true);
  const errData = reported(oscillated);
  assert.equal(errData.dispatch, 'sent');
  assert.equal(errData.actionCompleted, true);
  assert.equal(errData.failedPhase, 'expect');
  assert.equal(errData.expectation, 'timeout');
  assert.equal(errData.retryable, false);

  // P1-5b: Long value (>1000 chars) compares FULL value (no truncation) and omits full value dump in receipt.
  const longText = 'X'.repeat(2000);
  currentVal = longText;
  const longOk = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: longText, stableMs: 30 },
  });
  assert.equal(longOk.isError, undefined, JSON.stringify(longOk.content));
  assert.equal(reported(longOk).expectation, 'met');
  assert.equal(reported(longOk).verification.valueLength, 2000);
  assert.equal(reported(longOk).verification.value, undefined);

  // P1-5c: Password value is never echoed in receipt OR timeout error!
  currentIsPassword = true;
  currentVal = 'SuperSecretPass!99';
  const pwOk = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: 'SuperSecretPass!99', stableMs: 30 },
  });
  assert.equal(pwOk.isError, undefined);
  assert.equal(reported(pwOk).verification.valueMasked, true);
  assert.doesNotMatch(JSON.stringify(pwOk), /SuperSecretPass/);

  const pwFail = await f.tool('browser_act', {
    tabId,
    timeout: 120,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: 'WrongSecretPass!00', stableMs: 30 },
  });
  assert.equal(pwFail.isError, true);
  assert.doesNotMatch(JSON.stringify(pwFail), /SuperSecretPass|WrongSecretPass/);
  currentIsPassword = false;

  // P1-4: expect.modal MUST scope name matching strictly to activeDialog's subtree (reject OUTSIDE_TEXT, accept INSIDE_MODAL_BODY).
  const modalMiss = await f.tool('browser_act', {
    tabId,
    timeout: 180,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'OUTSIDE_TEXT' } },
  });
  assert.equal(modalMiss.isError, true);
  assert.equal(reported(modalMiss).failedPhase, 'expect');
  // P1-7a: Pure wait batch must NOT report dispatch: 'sent'!
  assert.equal(reported(modalMiss).dispatch, undefined);

  const modalHit = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'INSIDE_MODAL_BODY' } },
  });
  assert.equal(modalHit.isError, undefined, JSON.stringify(modalHit.content));
  assert.equal(reported(modalHit).expectation, 'met');
  assert.equal(
    reported(modalHit).dispatch,
    undefined,
    'pure wait batch must not set dispatch=sent',
  );

  // P1-3: Canceled download MUST fail expect.download with failedPhase='expect', expectation='failed', preserving download receipt!
  const tab = f.session.tab(tabId);
  const canceledAct = f.tool('browser_act', {
    tabId,
    timeout: 3000,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { download: true },
  });
  setTimeout(() => {
    f.chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid: 'dl-canceled-1',
      url: 'https://erp.test/abort.csv',
      suggestedFilename: 'abort.csv',
    });
    f.chrome.emit('Browser.downloadProgress', {
      guid: 'dl-canceled-1',
      totalBytes: 100,
      receivedBytes: 10,
      state: 'canceled',
    });
  }, 25);
  const canceledRes = await canceledAct;
  assert.equal(canceledRes.isError, true);
  const canceledData = reported(canceledRes);
  assert.equal(canceledData.failedPhase, 'expect');
  assert.equal(canceledData.expectation, 'failed');
  assert.equal(canceledData.retryable, false);
  assert.equal(canceledData.download.state, 'canceled');
  assert.equal(canceledData.download.guid, 'dl-canceled-1');

  // Completed download with real file hashing + non-mutating cursor succeeds.
  const filePath = join(dlDir, 'report.csv');
  const fileBytes = Buffer.from('id,amount\n1,1000\n', 'utf8');
  await writeFile(filePath, fileBytes);
  const expectedSha = createHash('sha256').update(fileBytes).digest('hex');

  const actWithDl = f.tool('browser_act', {
    tabId,
    timeout: 3000,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { download: { filter: '*.csv' } },
  });
  setTimeout(() => {
    f.chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid: 'dl-guid-1',
      url: 'https://erp.test/export.csv',
      suggestedFilename: 'report.csv',
    });
    void writeFile(join(dlDir, 'dl-guid-1'), fileBytes).then(() => {
      f.chrome.emit('Browser.downloadProgress', {
        guid: 'dl-guid-1',
        totalBytes: fileBytes.byteLength,
        receivedBytes: fileBytes.byteLength,
        state: 'completed',
      });
    });
  }, 30);

  const dlRes = await actWithDl;
  assert.equal(dlRes.isError, undefined, JSON.stringify(dlRes.content));
  const dlData = reported(dlRes);
  assert.equal(dlData.dispatch, 'sent');
  assert.equal(dlData.expectation, 'met');
  assert.equal(dlData.download.sha256, expectedSha);
  assert.equal(dlData.download.sizeBytes, fileBytes.byteLength);
  assert.match(String(dlData.download.file), /^report/);

  // browser_downloads action="get" and action="list" with filter.
  const got = reported(await f.tool('browser_downloads', { action: 'get', id: 'dl-guid-1' }));
  assert.equal(got.download.sha256, expectedSha);
  const filtered = reported(await f.tool('browser_downloads', { action: 'list', filter: '*.csv' }));
  assert.equal(filtered.downloads.length, 2);
  const unmatched = reported(
    await f.tool('browser_downloads', { action: 'list', filter: '*.pdf' }),
  );
  assert.equal(unmatched.downloads.length, 0);
});

test('text locator exact/state fidelity and dialog-interrupted step skips expect', async (t) => {
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // P1-4: text locator with exact: true / state: 'enabled' must NOT degrade to substring text search.
  const seenQuerySpecs: Array<{ spec: unknown; visibleArg: unknown }> = [];
  f.chrome.handle('DOM.getDocument', () => ({
    root: {
      nodeId: 1,
      backendNodeId: 1,
      nodeType: 9,
      nodeName: '#document',
      localName: '',
      nodeValue: '',
    },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const firstArg = params.arguments?.[0]?.value;
    if (firstArg && typeof firstArg === 'object' && 'text' in firstArg) {
      seenQuerySpecs.push({ spec: firstArg, visibleArg: params.arguments?.[1]?.value });
    }
    return { result: { type: 'object', objectId: 'q-arr' } };
  });
  f.chrome.handle('Runtime.getProperties', () => ({ result: [] }));

  const waitExactFail = await f.tool('browser_wait', {
    tabId,
    timeout: 80,
    condition: { target: { text: 'Save', exact: true }, state: 'enabled' },
  });
  assert.equal(waitExactFail.isError, true);
  assert.ok(seenQuerySpecs.length > 0, 'expected element query call for exact/enabled text wait');
  assert.deepEqual(seenQuerySpecs[0]?.spec, {
    text: 'Save',
    exact: true,
    matchVisible: true,
    matchEnabled: true,
  });

  // state: 'attached' must pass visible: false so hidden attached text nodes are not skipped!
  seenQuerySpecs.length = 0;
  const waitAttachedFail = await f.tool('browser_wait', {
    tabId,
    timeout: 80,
    condition: { target: { text: 'HiddenNote' }, state: 'attached' },
  });
  assert.equal(waitAttachedFail.isError, true);
  const attachedCalls = seenQuerySpecs.filter(
    (entry) => (entry.spec as { text?: string } | undefined)?.text === 'HiddenNote',
  );
  assert.ok(attachedCalls.length > 0, 'expected element query call for attached text wait');
  assert.equal(attachedCalls[0]?.visibleArg, false);

  // P1-7b: When a step is interrupted by a native JS dialog (pendingSteps=1), expect MUST NOT run.
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        url: tab.url,
        frameId: tab.mainFrame.id,
        message: 'Confirm?',
        type: 'confirm',
        hasBrowserHandler: false,
      },
      tab.session.id,
    );
    return new Promise(() => {}); // hangs until dialog is handled
  });
  let snapshotCalledForExpect = false;
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    snapshotCalledForExpect = true;
    return { nodes: [] };
  });

  const pendingRes = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { modal: { name: 'ShouldNotRun' } },
  });
  assert.equal(pendingRes.isError, undefined);
  const pendingData = reported(pendingRes);
  assert.equal(pendingData.pendingSteps, 1);
  assert.equal(pendingData.expectation, undefined);
  assert.equal(pendingData.actionCompleted, undefined);
  assert.equal(snapshotCalledForExpect, false);
});

test('per-dialog text budget, expect.modal scoped fallback beyond 12 lines, screenshot annotations, and Blob.size pre-check', async (t) => {
  // 1. Per-dialog text budget: 12 text lines in dialog 0 must NOT starve dialog 1!
  const axNodes: Protocol.Accessibility.AXNode[] = [];
  for (let i = 0; i < 2; i++) {
    const nodeId = `d${i}`;
    const count = i === 0 ? 12 : 2;
    const childIds = Array.from({ length: count }, (_, j) => `${nodeId}-${j}`);
    axNodes.push({
      nodeId,
      role: { type: 'role', value: 'dialog' },
      name: { type: 'computedString', value: `dialog ${i}` },
      ignored: false,
      childIds,
    });
    for (const id of childIds) {
      axNodes.push({
        nodeId: id,
        parentId: nodeId,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: id },
        ignored: false,
      });
    }
  }
  const picked = selectNodes(axNodes, { interactiveOnly: true }).selected.map((s) =>
    String(s.node.name?.value ?? ''),
  );
  assert.equal(picked.filter((n) => n.startsWith('d0-')).length, 12);
  assert.equal(picked.filter((n) => n.startsWith('d1-')).length, 2);

  // 2. expect.modal bounded scoped-root fallback matches text beyond the 12-line interactive display cap.
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-r2-polish-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await launchedFixture(t, { downloadDir: dlDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const longDialogChildren = Array.from({ length: 15 }, (_, idx) => `line-${idx + 1}`);
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['dlg'],
      },
      {
        nodeId: 'dlg',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: '' },
        backendDOMNodeId: 900,
        childIds: longDialogChildren,
      },
      ...longDialogChildren.map(
        (id, idx) =>
          ({
            nodeId: id,
            parentId: 'dlg',
            ignored: false,
            role: { type: 'role', value: 'StaticText' },
            name: {
              type: 'computedString',
              value: idx === 14 ? 'LINE_15_CONFIRM_ORDER' : `Paragraph line ${idx + 1}`,
            },
            backendDOMNodeId: 901 + idx,
          }) as Protocol.Accessibility.AXNode,
      ),
    ],
  }));

  const modalHit = await f.tool('browser_act', {
    tabId,
    timeout: 600,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'LINE_15_CONFIRM_ORDER' } },
  });
  assert.equal(modalHit.isError, undefined, JSON.stringify(modalHit.content));
  assert.equal(reported(modalHit).expectation, 'met');

  // 3. browser_screenshot annotations reflect write capability when saveAs is exposed vs read-only otherwise.
  const writableTools = (await f.client.listTools()).tools;
  const writableShot = writableTools.find((tool) => tool.name === 'browser_screenshot');
  assert.equal(writableShot?.annotations?.readOnlyHint, false);

  const noDlFixture = await launchedFixture(t, { extensions: [] });
  const noDlShot = (await noDlFixture.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_screenshot',
  );
  assert.equal(noDlShot?.annotations?.readOnlyHint, true);

  // 4. evaluateScript checks Blob.size before invoking value.arrayBuffer().
  let evalExpr = '';
  f.chrome.handle('Runtime.evaluate', (params) => {
    evalExpr = String(params.expression ?? '');
    return { result: { type: 'object', value: { type: 'json', json: '{"ok":true}' } } };
  });
  const saveRes = await f.tool('browser_evaluate', {
    tabId,
    script: 'return { ok: true };',
    saveAs: { name: 'probe.json' },
  });
  assert.equal(saveRes.isError, undefined, JSON.stringify(saveRes.content));
  const sizeIdx = evalExpr.indexOf('value.size');
  const bufIdx = evalExpr.indexOf('value.arrayBuffer()');
  assert.ok(sizeIdx > 0 && bufIdx > sizeIdx, 'Blob.size check must precede value.arrayBuffer()');
});

test('single-capture expect.modal prevents cross-snapshot race and enforces alertdialog/aria-live/global text budgets', async (t) => {
  // 1. P2-1: alertdialog and aria-live dialogs respect the 12-per-dialog / 48-total budget while standalone alert preserves feedback text.
  const makeDialogTree = (
    role: string,
    lines: number,
    extraProps?: Protocol.Accessibility.AXProperty[],
  ): Protocol.Accessibility.AXNode[] => {
    const ids = Array.from({ length: lines }, (_, i) => `ln-${i}`);
    return [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: ['d0', 'toast'],
      },
      {
        nodeId: 'd0',
        parentId: 'root',
        role: { type: 'role', value: role },
        name: { type: 'computedString', value: 'Modal' },
        ignored: false,
        ...(extraProps ? { properties: extraProps } : {}),
        childIds: ids,
      },
      ...ids.map(
        (id) =>
          ({
            nodeId: id,
            parentId: 'd0',
            role: { type: 'role', value: 'StaticText' },
            name: { type: 'computedString', value: id },
            ignored: false,
          }) as Protocol.Accessibility.AXNode,
      ),
      {
        nodeId: 'toast',
        parentId: 'root',
        role: { type: 'role', value: 'alert' },
        ignored: false,
        childIds: ['toast-txt'],
      },
      {
        nodeId: 'toast-txt',
        parentId: 'toast',
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Saved toast' },
        ignored: false,
      },
    ];
  };

  for (const [label, nodes] of [
    ['dialog', makeDialogTree('dialog', 70)],
    ['alertdialog', makeDialogTree('alertdialog', 70)],
    [
      'aria-live dialog',
      makeDialogTree('dialog', 70, [{ name: 'live', value: { type: 'token', value: 'polite' } }]),
    ],
  ] as const) {
    const picked = selectNodes(nodes, { interactiveOnly: true }).selected;
    const dialogTexts = picked.filter(
      (s) => s.node.role?.value === 'StaticText' && String(s.node.name?.value).startsWith('ln-'),
    );
    const toastTexts = picked.filter((s) => s.node.name?.value === 'Saved toast');
    assert.equal(dialogTexts.length, 12, `${label} must cap StaticText at 12`);
    assert.equal(toastTexts.length, 1, `${label} must keep standalone alert feedback text`);
  }

  // Global cap across 5 dialogs (5 * 12 = 60 -> capped at 48 total).
  const multiDialogNodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      role: { type: 'role', value: 'RootWebArea' },
      ignored: false,
      childIds: ['d0', 'd1', 'd2', 'd3', 'd4'],
    },
  ];
  for (let d = 0; d < 5; d++) {
    const childIds = Array.from({ length: 12 }, (_, j) => `d${d}-t${j}`);
    multiDialogNodes.push({
      nodeId: `d${d}`,
      parentId: 'root',
      role: { type: 'role', value: 'alertdialog' },
      name: { type: 'computedString', value: `Dialog ${d}` },
      ignored: false,
      childIds,
    });
    for (const cid of childIds) {
      multiDialogNodes.push({
        nodeId: cid,
        parentId: `d${d}`,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: cid },
        ignored: false,
      });
    }
  }
  const totalKept = selectNodes(multiDialogNodes, { interactiveOnly: true }).selected.filter(
    (s) => s.node.role?.value === 'StaticText',
  ).length;
  assert.equal(totalKept, 48, 'multi-dialog total StaticText must be capped at 48');

  // 2. P1-1 & P2-2: single-capture expect.modal handles dynamic dialog switch, >300-char text, and dialog->region mutation!
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const buildDynamicTree = (
    role: string,
    showB: boolean,
    tailText: string,
  ): Protocol.Accessibility.AXNode[] => {
    const ids = Array.from({ length: 15 }, (_, i) => `line-${i}`);
    return [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: showB ? ['a', 'b'] : ['a'],
      },
      {
        nodeId: 'a',
        parentId: 'root',
        role: { type: 'role', value: role },
        ignored: false,
        name: { type: 'computedString', value: 'Original A' },
        backendDOMNodeId: 101,
        childIds: ids,
      },
      ...ids.map(
        (id, i) =>
          ({
            nodeId: id,
            parentId: 'a',
            role: { type: 'role', value: 'StaticText' },
            ignored: false,
            name: { type: 'computedString', value: i === 14 ? tailText : `paragraph-${i}` },
            backendDOMNodeId: 300 + i,
          }) as Protocol.Accessibility.AXNode,
      ),
      ...(showB
        ? ([
            {
              nodeId: 'b',
              parentId: 'root',
              role: { type: 'role', value: 'dialog' },
              ignored: false,
              name: { type: 'computedString', value: 'Target B' },
              backendDOMNodeId: 102,
              childIds: [],
            },
          ] as Protocol.Accessibility.AXNode[])
        : []),
    ];
  };

  let scenario = 0;
  let axReads = 0;
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    axReads++;
    return {
      nodes: buildDynamicTree(
        axReads > 1 && scenario === 3 ? 'region' : 'dialog',
        axReads > 1 && scenario === 1,
        scenario === 2
          ? `${'x'.repeat(310)}Target B`
          : scenario === 0 || (scenario === 3 && axReads > 1)
            ? 'Target B'
            : 'plain',
      ),
    };
  });

  // Scenario 0: line 15 of dialog A matches in a single AX read.
  scenario = 0;
  axReads = 0;
  const r0 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r0.isError, undefined, JSON.stringify(r0.content));
  assert.equal(reported(r0).expectation, 'met');
  assert.equal(reported(r0).activeDialog.name, 'Original A');
  assert.equal(axReads, 1);

  // Scenario 1: dialog B becomes active on poll 2 -> MUST return B (not A!).
  scenario = 1;
  axReads = 0;
  const r1 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r1.isError, undefined, JSON.stringify(r1.content));
  assert.equal(reported(r1).expectation, 'met');
  assert.equal(reported(r1).activeDialog.name, 'Target B');
  assert.equal(axReads, 2);

  // Scenario 2: target text beyond char 310 in a single StaticText node matches in 1 AX read!
  scenario = 2;
  axReads = 0;
  const r2 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r2.isError, undefined, JSON.stringify(r2.content));
  assert.equal(reported(r2).expectation, 'met');
  assert.equal(reported(r2).activeDialog.name, 'Original A');
  assert.equal(axReads, 1);

  // Scenario 3: dialog A turns into a plain region with target text -> MUST time out (never falsely return A!).
  scenario = 3;
  axReads = 0;
  const r3 = await f.tool('browser_act', {
    tabId,
    timeout: 220,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r3.isError, true);
  assert.equal(reported(r3).error, 'TimeoutError');
  assert.equal(reported(r3).failedPhase, 'expect');
});

test('findActiveModal re-validates subframe generation and preserves timeout during frameViewportClip', async (t) => {
  for (const scenario of [
    'stable',
    'navigate-during-clip',
    'timeout-during-clip',
    'timeout-during-scroll-probe',
  ] as const) {
    const chrome = await ScriptedChrome.start();
    const manager = new BrowserSessionManager({
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
    });
    const { id } = manager.create('r4');
    const server = createBrowserMcpServer({}, { manager, principal: 'r4', leaseId: id });
    const client = new Client(
      { name: `r4-${scenario}`, version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await manager.close().catch(() => {});
      await chrome.close().catch(() => {});
    });
    await server.connect(b);
    await client.connect(a);

    const session = manager.session('r4', id);
    await session.getBrowser(new AbortController().signal);
    const tab = session.tabs()[0]!;
    const tabId = session.tabAlias(tab.id);
    const frameId = 'child-r4';
    chrome.emit('Page.frameAttached', { frameId, parentFrameId: tab.mainFrame.id }, tab.session.id);
    const navChild = (path: string) =>
      chrome.commitNavigation(tab.session.id!, `https://fixture.test/${path}`, {
        frameId,
        parentId: tab.mainFrame.id,
      });
    navChild('first');
    await tab.session.send('Page.getFrameTree');
    const frame = tab.frames.find((fr) => fr.id === frameId)!;
    const frameAlias = session.frameAlias(frame.id);
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.getLayoutMetrics', () => defaultLayout);
    chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    chrome.handle('DOM.getBoxModel', () => ({
      model: {
        content: [5, 5, 605, 5, 605, 405, 5, 405],
        padding: [5, 5, 605, 5, 605, 405, 5, 405],
        border: [5, 5, 605, 5, 605, 405, 5, 405],
        margin: [5, 5, 605, 5, 605, 405, 5, 405],
        width: 600,
        height: 400,
      },
    }));

    const originalGen = frame.generation;
    let ownerCalls = 0;
    chrome.handle('DOM.getFrameOwner', async () => {
      ownerCalls++;
      if (scenario === 'navigate-during-clip' && ownerCalls === 2) navChild('second');
      if (scenario === 'timeout-during-clip' && ownerCalls === 2) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return { backendNodeId: 151 };
    });
    if (scenario === 'timeout-during-scroll-probe') {
      chrome.handle('Page.createIsolatedWorld', async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { executionContextId: 1 };
      });
    }
    chrome.handle('Accessibility.getFullAXTree', (params) => ({
      nodes:
        params?.frameId === frameId && frame.generation === originalGen
          ? [
              {
                nodeId: 'dlg',
                role: { type: 'role', value: 'dialog' },
                ignored: false,
                name: { type: 'computedString', value: 'First document only' },
                backendDOMNodeId: 202,
                childIds: [],
              },
            ]
          : [],
    }));

    const res = (await client.callTool({
      name: 'browser_act',
      arguments: {
        tabId,
        steps: [{ action: 'wait', ms: 1 }],
        expect: { modal: { name: 'First document only' }, frameId: frameAlias },
        timeout: 240,
      },
    })) as CallToolResult;

    if (scenario === 'stable') {
      assert.equal(res.isError, undefined, JSON.stringify(res.content));
      assert.equal(reported(res).expectation, 'met');
      assert.equal(reported(res).activeDialog.name, 'First document only');
      session.element(tabId, reported(res).activeDialog.ref as string).assertValid();
    } else {
      assert.equal(res.isError, true, `${scenario} must time out instead of returning stale ref`);
      assert.equal(reported(res).error, 'TimeoutError');
      assert.equal(reported(res).failedPhase, 'expect');
    }
  }
});

test('activeDialog identity race, main-frame conditional wait, and concurrent foreign blank page', async (t) => {
  // 1. P1-4: Dialog A degrades to region, is replaced by Dialog B, OR matches without a ref then B appears.
  for (const mutation of ['degrade-to-region', 'replace-with-B', 'no-ref-then-B'] as const) {
    const f = await bareAgentFixture(t);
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
        snapshot: { root: 'activeDialog' },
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
    const f = await bareAgentFixture(t);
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
        snapshot: { mode: 'interactive' },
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

test('expect.anyOf declaration priority, dialog interruption, download branch, and modalGone', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v040-anyof-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await agentFixture(t, { downloadDir: dlDir, extensions: ['downloads'] });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);

  // 1. Multiple branches satisfied on the same tick -> deterministic declaration-order matchedIndex: 0!
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: tab.mainFrame.id,
      loaderId: 'l-done',
      url: 'https://oa.example.com/result/42',
    }),
    tab.session.id,
  );
  await tick();
  f.chrome.handle('Runtime.evaluate', () => ({ result: { type: 'boolean', value: true } }));

  const bothTrue = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ url: '*result/42*' }, { target: { text: '提交成功' } }],
    },
    timeout: 1000,
  });
  assert.equal(bothTrue.isError, undefined, JSON.stringify(bothTrue.content));
  assert.equal(reported(bothTrue).matchedIndex, 0);
  assert.equal(reported(bothTrue).verification?.kind, 'anyOf');

  // 2. Second branch matches when first does not.
  const secondTrue = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ url: '*never-match*' }, { target: { text: '提交成功' } }],
    },
    timeout: 1000,
  });
  assert.equal(secondTrue.isError, undefined);
  assert.equal(reported(secondTrue).matchedIndex, 1);

  // 3. anyOf download branch ignores canceled downloads, matches completed, and does NOT advance shared cursor!
  f.chrome.handle('Runtime.evaluate', (params) => {
    const p = params as { returnByValue?: boolean };
    if (p.returnByValue !== true) {
      return { result: { type: 'object', objectId: '1.1.1' } };
    }
    return { result: { type: 'boolean', value: false } };
  });
  const dlFile = join(dlDir, 'export.xlsx');
  await writeFile(dlFile, 'excel-bytes', 'utf8');
  setTimeout(() => {
    f.chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid: 'dl-cancel-1',
      url: 'https://oa.example.com/export-cancel.xlsx',
      suggestedFilename: 'export-cancel.xlsx',
    });
    f.chrome.emit('Browser.downloadProgress', {
      guid: 'dl-cancel-1',
      totalBytes: 10,
      receivedBytes: 0,
      state: 'canceled',
    });
    setTimeout(() => {
      f.chrome.emit('Browser.downloadWillBegin', {
        frameId: tab.mainFrame.id,
        guid: 'dl-ok-1',
        url: 'https://oa.example.com/export.xlsx',
        suggestedFilename: 'export.xlsx',
      });
      f.chrome.emit('Browser.downloadProgress', {
        guid: 'dl-ok-1',
        totalBytes: 11,
        receivedBytes: 11,
        state: 'completed',
        filePath: dlFile,
      });
    }, 30);
  }, 20);
  const dlAnyOf = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ download: { filter: '*.xlsx' } }, { url: '*never*' }],
    },
    timeout: 1500,
  });
  assert.equal(dlAnyOf.isError, undefined, JSON.stringify(dlAnyOf.content));
  assert.equal(reported(dlAnyOf).matchedIndex, 0);
  assert.equal(reported(dlAnyOf).download?.guid, 'dl-ok-1');
  assert.equal(reported(dlAnyOf).download?.state, 'completed');

  // 4. Native JS dialog interrupts anyOf when no modal branch exists; matches modal branch when present!
  f.chrome.handle('DOM.describeNode', () => ({
    node: mkDomNode({ nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document' }),
  }));
  f.chrome.handle('Runtime.callFunctionOn', () => ({
    result: { type: 'boolean', value: false },
  }));
  setTimeout(() => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        type: 'alert',
        message: 'Duplicate entry',
        url: tab.url,
        frameId: tab.mainFrame.id,
        hasBrowserHandler: false,
      },
      tab.session.id,
    );
  }, 30);
  const dialogInterrupt = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ url: '*never*' }, { target: { text: 'Done' } }],
    },
    timeout: 1000,
  });
  assert.equal(dialogInterrupt.isError, undefined, JSON.stringify(dialogInterrupt.content));
  assert.equal(reported(dialogInterrupt).expectation, 'interrupted');
  assert.equal(reported(dialogInterrupt).dialog?.message, 'Duplicate entry');
  f.chrome.emit(
    'Page.javascriptDialogClosed',
    { frameId: tab.mainFrame.id, result: true, userInput: '' },
    tab.session.id,
  );
  await tick();

  // Dialog opening during expect matches a modal branch inside anyOf in declaration order!
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: [] },
  ]);
  setTimeout(() => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        type: 'alert',
        message: 'Duplicate entry',
        url: tab.url,
        frameId: tab.mainFrame.id,
        hasBrowserHandler: false,
      },
      tab.session.id,
    );
  }, 30);
  const dialogMatchesModal = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ url: '*never*' }, { modal: { name: 'Duplicate' } }],
    },
    timeout: 1000,
  });
  assert.equal(dialogMatchesModal.isError, undefined);
  assert.equal(reported(dialogMatchesModal).expectation, 'met');
  assert.equal(reported(dialogMatchesModal).matchedIndex, 1);
  f.chrome.emit(
    'Page.javascriptDialogClosed',
    { frameId: tab.mainFrame.id, result: true, userInput: '' },
    tab.session.id,
  );
  await tick();

  // 5. modalGone waits until ARIA modal disappears.
  let modalOpen = true;
  mockSimpleDomSurface(f.chrome, () =>
    modalOpen
      ? [
          { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
          {
            nodeId: '2',
            backendDOMNodeId: 77,
            role: { type: 'role', value: 'dialog' },
            name: { type: 'computedString', value: 'Confirm' },
          },
        ]
      : [{ nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: [] }],
  );
  setTimeout(() => {
    modalOpen = false;
  }, 60);
  const goneRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Escape' }],
    expect: { modalGone: true },
    timeout: 1000,
  });
  assert.equal(goneRes.isError, undefined, JSON.stringify(goneRes.content));
  assert.equal(reported(goneRes).verification?.kind, 'modalGone');
});

test('browser_dialog rejects a dialog replaced, closed, or newly opened while awaiting beforeAction approval', async (t) => {
  for (const mode of ['same', 'replaced', 'closed', 'opened-late'] as const) {
    let beforeHook:
      | ((ctx: { action: string; dialog?: { message?: string } | null }) => Promise<void> | void)
      | undefined;
    const f = await agentFixture(t, {
      beforeAction: (ctx) => beforeHook?.(ctx as any),
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const openDialog = (message: string) =>
      f.chrome.emit(
        'Page.javascriptDialogOpening',
        {
          type: 'confirm',
          frameId: tab.mainFrame.id,
          url: tab.url,
          message,
          hasBrowserHandler: true,
        },
        tab.session.id,
      );
    const closeDialog = () =>
      f.chrome.emit(
        'Page.javascriptDialogClosed',
        { frameId: tab.mainFrame.id, result: false, userInput: '' },
        tab.session.id,
      );

    if (mode !== 'opened-late') {
      openDialog('Preview?');
      for (let i = 0; i < 60 && f.session.dialog(tab.id)?.message !== 'Preview?'; i++)
        await tick(5);
    }
    const sent: Array<[string | undefined, unknown]> = [];
    f.chrome.handle('Page.handleJavaScriptDialog', (p) => {
      sent.push([f.session.dialog(tab.id)?.message, (p as { accept?: boolean }).accept]);
      return undefined;
    });
    beforeHook = async (ctx) => {
      if (ctx.action !== 'dialog') return;
      if (mode === 'replaced') {
        closeDialog();
        openDialog('Delete?');
        for (let i = 0; i < 60 && f.session.dialog(tab.id)?.message !== 'Delete?'; i++)
          await tick(5);
      } else if (mode === 'closed') {
        closeDialog();
        for (let i = 0; i < 60 && f.session.dialog(tab.id) !== null; i++) await tick(5);
      } else if (mode === 'opened-late') {
        openDialog('Unexpected?');
        for (let i = 0; i < 60 && f.session.dialog(tab.id)?.message !== 'Unexpected?'; i++)
          await tick(5);
      }
    };
    const res = await f.tool('browser_dialog', { tabId, accept: true, timeout: 900 });
    if (mode === 'same') {
      assert.equal(res.isError, undefined);
      assert.deepEqual(sent, [['Preview?', true]]);
    } else {
      assert.equal(res.isError, true);
      assert.equal(reported(res).error, 'ActionabilityError');
      assert.deepEqual(sent, []);
    }
  }
});

test('expect.modal re-verifies pinned logical frame after async AX probe before matching', async (t) => {
  for (const drift of [true, false]) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'e3-child',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'e3-child'); i++) await tick(5);
    const child = tab.frames.find((fr) => fr.id === 'e3-child')!;
    let checked = false;
    f.chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    f.chrome.handle('Accessibility.getFullAXTree', async (params) => {
      if ((params as { frameId?: string } | undefined)?.frameId === 'e3-child') {
        checked = true;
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
      }
      return {
        nodes: [
          {
            nodeId: 'a',
            ignored: false,
            role: { type: 'role', value: 'dialog' },
            name: { type: 'string', value: 'Saved' },
            backendDOMNodeId: 156,
            properties: [{ name: 'modal', value: { type: 'boolean', value: true } }],
          },
        ],
      };
    });
    const r = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'wait', ms: 1 }],
        expect: {
          anyOf: [{ modal: { name: 'Saved' }, frame: { url: '*/old' } }, { url: 'about:blank' }],
        },
        timeout: 650,
        waitFor: 'none',
      }),
    );
    assert.equal(checked, true);
    assert.equal(r.expectation, 'met');
    assert.equal(r.matchedIndex, drift ? 1 : 0);
  }
});

test('native JS dialogs honor explicit frame scoping in expect.anyOf', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: 'd8-child',
      parentId: tab.mainFrame.id,
      name: 'wf_d8',
      loaderId: 'd8-old',
      url: 'https://example.org/d8-old',
    }),
    tab.session.id,
  );
  for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'd8-child'); i++) await tick(5);

  for (const fromMain of [true, false]) {
    const sourceFrame = fromMain ? tab.mainFrame : tab.frames.find((fr) => fr.id === 'd8-child')!;
    let fired = false;
    f.chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    f.chrome.handle('Accessibility.getFullAXTree', () => {
      if (!fired) {
        fired = true;
        f.chrome.emit(
          'Page.javascriptDialogOpening',
          {
            type: 'alert',
            frameId: sourceFrame.id,
            url: sourceFrame.url,
            message: 'OK',
            hasBrowserHandler: true,
          },
          tab.session.id,
        );
      }
      return { nodes: [] };
    });
    const res = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'press_key', key: 'Space' }],
        expect: {
          anyOf: [{ frame: { name: 'wf_d8' }, modal: { name: 'OK' } }, { modal: true }],
        },
        timeout: 450,
        waitFor: 'none',
      }),
    );
    assert.equal(fired, true);
    assert.equal(res.expectation, 'met');
    assert.equal(res.matchedIndex, fromMain ? 1 : 0);
    f.chrome.emit(
      'Page.javascriptDialogClosed',
      { frameId: sourceFrame.id, result: true, userInput: '' },
      tab.session.id,
    );
    await tick();
  }
});

test('expect.modalGone stays pending for never-seen or hash-changed frames and matches on true frame detach', async (t) => {
  let beforeHook: ((ctx: { action: string }) => Promise<void> | void) | undefined;
  const f = await agentFixture(t, {
    beforeAction: (ctx) => beforeHook?.(ctx),
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => undefined);

  // Never-seen frame does not steal priority in anyOf.
  const neverSeen = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 400,
    steps: [{ action: 'wait', ms: 1 }],
    expect: {
      anyOf: [{ modalGone: true, frame: { name: 'never-existed' } }, { url: '*blank*' }],
    },
  });
  assert.equal(neverSeen.isError, undefined);
  assert.equal(reported(neverSeen).matchedIndex, 1);

  // Still-mounted frame whose hash changes stops matching url glob -> stays pending; true detach -> matches.
  f.chrome.emit(
    'Page.frameNavigated',
    mkNav({
      id: 'child-modal-gone',
      parentId: tab.mainFrame.id,
      name: 'wf_mg',
      loaderId: 'approved',
      url: 'https://example.org/approved',
    }),
    tab.session.id,
  );
  for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-modal-gone'); i++)
    await tick(5);
  const child = tab.frames.find((fr) => fr.id === 'child-modal-gone')!;
  const origFindModal = f.session.findActiveModal.bind(f.session);
  f.session.findActiveModal = async () =>
    ({ modal: { ref: 'e1' }, frameId: f.session.frameAlias('child-modal-gone') }) as any;
  try {
    beforeHook = async (ctx) => {
      if (ctx.action === 'press_key') {
        f.chrome.emit(
          'Page.navigatedWithinDocument',
          {
            frameId: 'child-modal-gone',
            url: child.url + '#details',
            navigationType: 'fragment',
          },
          tab.session.id,
        );
        for (let i = 0; i < 50 && !child.url.endsWith('#details'); i++) await tick(5);
      }
    };
    const hashRes = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'press_key', key: 'Space' }],
        expect: { anyOf: [{ modalGone: true, frame: { url: '*approved' } }, { url: '*blank*' }] },
        timeout: 450,
        waitFor: 'none',
      }),
    );
    assert.equal(child.detached, false);
    assert.equal(hashRes.matchedIndex, 1);

    beforeHook = async (ctx) => {
      if (ctx.action === 'press_key') {
        f.chrome.emit(
          'Page.frameDetached',
          { frameId: 'child-modal-gone', reason: 'remove' },
          tab.session.id,
        );
        for (let i = 0; i < 50 && !child.detached; i++) await tick(5);
      }
    };
    const detachRes = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'press_key', key: 'Space' }],
        expect: {
          anyOf: [{ modalGone: true, frame: { url: '*approved#details' } }, { url: '*nope*' }],
        },
        timeout: 450,
        waitFor: 'none',
      }),
    );
    assert.equal(child.detached, true);
    assert.equal(detachRes.matchedIndex, 0);
  } finally {
    beforeHook = undefined;
    f.session.findActiveModal = origFindModal;
  }
});

test('expect.modal returns bounded compact summary (text + buttons) in one AX capture and skips input values', async (t) => {
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const extraButtons: Protocol.Accessibility.AXNode[] = [];
  const extraIds: string[] = [];
  for (let i = 0; i < 15; i++) {
    const id = `btn-${i}`;
    extraIds.push(id);
    extraButtons.push({
      nodeId: id,
      parentId: 'dlg',
      role: { type: 'role', value: 'button' },
      ignored: false,
      name: { type: 'computedString', value: i === 1 ? '确认' : `Btn ${i}` },
      backendDOMNodeId: 600 + i,
      properties: [
        ...(i === 1 ? [{ name: 'focused', value: { type: 'boolean', value: true } }] : []),
        ...(i === 2 ? [{ name: 'disabled', value: { type: 'boolean', value: true } }] : []),
      ] as Protocol.Accessibility.AXProperty[],
    });
  }

  let axReads = 0;
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    axReads++;
    return {
      nodes: [
        {
          nodeId: 'root',
          role: { type: 'role', value: 'RootWebArea' },
          ignored: false,
          childIds: ['dlg'],
        },
        {
          nodeId: 'dlg',
          parentId: 'root',
          role: { type: 'role', value: 'dialog' },
          ignored: false,
          name: { type: 'computedString', value: '确认操作' },
          backendDOMNodeId: 500,
          childIds: ['title-dup', 'body-1', 'secret-input', ...extraIds],
        },
        {
          nodeId: 'title-dup',
          parentId: 'dlg',
          role: { type: 'role', value: 'StaticText' },
          ignored: false,
          name: { type: 'computedString', value: '确认操作' },
        },
        {
          nodeId: 'body-1',
          parentId: 'dlg',
          role: { type: 'role', value: 'StaticText' },
          ignored: false,
          name: { type: 'computedString', value: '确认提交当前内容吗？' },
        },
        {
          nodeId: 'secret-input',
          parentId: 'dlg',
          role: { type: 'role', value: 'textbox' },
          ignored: false,
          name: { type: 'computedString', value: 'OTP' },
          value: { type: 'string', value: '998877-MUST-NOT-APPEAR' },
          childIds: ['secret-inner-text'],
        },
        {
          nodeId: 'secret-inner-text',
          parentId: 'secret-input',
          role: { type: 'role', value: 'StaticText' },
          ignored: false,
          name: { type: 'computedString', value: '998877-MUST-NOT-APPEAR' },
        },
        ...extraButtons,
      ],
    };
  });

  const res = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: true },
  });
  assert.notEqual(res.isError, true, JSON.stringify(reported(res)));
  assert.equal(axReads, 1, 'compact modal summary must reuse the single AX tree capture');
  const data = reported(res) as {
    activeDialog?: {
      role: string;
      name: string;
      text?: string;
      buttons?: Array<{ ref: string | null; name: string; focused: boolean; disabled?: boolean }>;
    };
    verification?: { modal?: { text?: string; buttons?: unknown[] } };
  };
  assert.equal(data.activeDialog?.role, 'dialog');
  assert.equal(data.activeDialog?.name, '确认操作');
  assert.equal(data.activeDialog?.text, '确认提交当前内容吗？');
  assert.ok(!JSON.stringify(data).includes('998877-MUST-NOT-APPEAR'));
  assert.equal(data.activeDialog?.buttons?.length, 12, 'buttons must be capped at 12');
  assert.equal(data.activeDialog?.buttons?.[1]?.name, '确认');
  assert.equal(data.activeDialog?.buttons?.[1]?.focused, true);
  assert.ok(data.activeDialog?.buttons?.[1]?.ref?.startsWith('e'));
  assert.equal(data.activeDialog?.buttons?.[2]?.disabled, true);
  assert.deepEqual(data.verification?.modal, data.activeDialog);

  // Native JS dialog triggered while expect.modal is polling keeps native shape with no fabricated buttons.
  const rawTab = f.session.tab(tabId);
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        url: 'https://fixture.test/',
        frameId: rawTab.mainFrame.id,
        message: 'Native alert!',
        type: 'alert',
        hasBrowserHandler: true,
      },
      rawTab.session.id,
    );
    return { nodes: [] };
  });
  const nativeRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      expect: { modal: true },
    }),
  ) as { verification?: { dialog?: { message: string }; modal?: unknown } };
  assert.equal(nativeRes.verification?.dialog?.message, 'Native alert!');
  assert.equal(nativeRes.verification?.modal, undefined);
});

test('browser_act optional steps skip only pre-dispatch target-not-found/target-hidden, track skippedSteps, and fail on guard/ambiguity/frame/post-dispatch', async (t) => {
  let blockClick = false;
  const f = await launchedFixture(t, {
    beforeAction: async (ctx) => {
      if (blockClick && ctx.action === 'click') {
        throw new Error('blocked by test hook');
      }
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let mode: 'missing' | 'hidden' | 'ambiguous' | 'visible' = 'missing';
  f.chrome.handle('DOM.getDocument', () => ({
    root: {
      nodeId: 1,
      backendNodeId: 1,
      nodeType: 9,
      nodeName: '#document',
      localName: '',
      nodeValue: '',
    },
  }));
  f.chrome.handle('DOM.resolveNode', (params) => {
    const bid = (params as { backendNodeId?: number }).backendNodeId ?? 1;
    return { object: { type: 'object', objectId: `obj-${bid}` } };
  });
  f.chrome.handle('DOM.requestNode', (params) => {
    const oid = String((params as { objectId?: string }).objectId ?? '');
    return { nodeId: Number(oid.replace('obj-', '')) || 1 };
  });
  f.chrome.handle('DOM.describeNode', (params) => {
    const p = params as { objectId?: string; backendNodeId?: number };
    const id = p.backendNodeId ?? (p.objectId ? Number(p.objectId.replace('obj-', '')) : 1);
    return {
      node: {
        nodeId: id,
        backendNodeId: id,
        nodeType: 1,
        nodeName: 'BUTTON',
        localName: 'button',
        nodeValue: '',
      },
    };
  });
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 21 }));
  f.chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'doc-obj' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('closedByHost')) {
      const requireVisible =
        (params as { arguments?: Array<{ value?: unknown }> }).arguments?.[1]?.value === true;
      if (mode === 'missing') return { result: { type: 'object', objectId: 'arr-empty' } };
      if (mode === 'hidden') {
        return {
          result: { type: 'object', objectId: requireVisible ? 'arr-empty' : 'arr-one' },
        };
      }
      if (mode === 'ambiguous') return { result: { type: 'object', objectId: 'arr-two' } };
      return { result: { type: 'object', objectId: 'arr-one' } };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Runtime.getProperties', (params) => {
    const oid = (params as { objectId?: string }).objectId;
    if (oid === 'arr-one') {
      return {
        result: [
          {
            name: '0',
            configurable: true,
            enumerable: true,
            value: { type: 'object', subtype: 'node', objectId: 'obj-70' },
          },
        ],
      };
    }
    if (oid === 'arr-two') {
      return {
        result: [
          {
            name: '0',
            configurable: true,
            enumerable: true,
            value: { type: 'object', subtype: 'node', objectId: 'obj-70' },
          },
          {
            name: '1',
            configurable: true,
            enumerable: true,
            value: { type: 'object', subtype: 'node', objectId: 'obj-71' },
          },
        ],
      };
    }
    return { result: [] };
  });

  // 1. Static validation: optional:true rejects ref and rejects matchStepIndex referencing an optional step.
  const optRefErr = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', ref: 'e1', optional: true }],
  });
  assert.equal(optRefErr.isError, true);
  assert.match(String(reported(optRefErr).message), /requires a dynamic "target", not "ref"/);

  const optMatchErr = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'fill', target: { css: '#note' }, text: 'hi', optional: true },
      { action: 'wait', matchStepIndex: 0, stableMs: 100 },
    ],
  });
  assert.equal(optMatchErr.isError, true);
  assert.match(String(reported(optMatchErr).message), /cannot reference an optional step/);

  // 2. Missing dynamic target skips cleanly, reports skippedSteps: 1 and completedSteps: 1.
  mode = 'missing';
  const skippedMiss = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'click', target: { css: '.promo-close' }, optional: true },
        { action: 'wait', ms: 1 },
      ],
    }),
  ) as {
    completedSteps: number;
    skippedSteps?: number;
    totalSteps: number;
    stepResults: Array<Record<string, unknown>>;
  };
  assert.equal(skippedMiss.completedSteps, 1);
  assert.equal(skippedMiss.skippedSteps, 1);
  assert.equal(skippedMiss.totalSteps, 2);
  assert.deepEqual(skippedMiss.stepResults[0], {
    index: 0,
    action: 'click',
    skipped: true,
    reason: 'target_not_found',
  });

  // 3. Hidden target skips with reason: 'target_hidden', and all-skipped batch still returns clean tab summary.
  mode = 'hidden';
  const allSkipped = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'click', target: { css: '.hidden-tip' }, optional: true }],
    }),
  ) as {
    tabId: string;
    completedSteps: number;
    skippedSteps?: number;
    stepResults: Array<Record<string, unknown>>;
  };
  assert.equal(allSkipped.tabId, tabId);
  assert.equal(allSkipped.completedSteps, 0);
  assert.equal(allSkipped.skippedSteps, 1);
  assert.equal(allSkipped.stepResults[0]?.reason, 'target_hidden');

  // 4. Ambiguous target is NEVER skipped by optional:true.
  mode = 'ambiguous';
  const ambigRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', target: { css: '.dup-btn' }, optional: true }],
  });
  assert.equal(ambigRes.isError, true);
  assert.match(String(reported(ambigRes).message), /Ambiguous target/);

  // 5. Missing logical frame is NEVER skipped by optional:true.
  mode = 'missing';
  const missingFrameRes = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'click',
        target: { css: '.close' },
        frame: { name: 'no-such-frame' },
        optional: true,
      },
    ],
  });
  assert.equal(missingFrameRes.isError, true);
  assert.match(String(reported(missingFrameRes).message), /No child frame matched/);

  // 6. beforeAction policy denial is NEVER skipped by optional:true.
  mode = 'visible';
  blockClick = true;
  const blockedRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', target: { css: '.ok' }, optional: true }],
  });
  assert.equal(blockedRes.isError, true);
  assert.match(String(reported(blockedRes).message), /blocked by test hook/);
  blockClick = false;

  // 7 & 8. Cross-document navigation or TimeoutError during secondary hidden-element probe
  // must NEVER be swallowed into target-not-found or allow later steps to run on the new page.
  const origFindByRole = f.session.findByRole.bind(f.session);
  for (const probeFailure of ['nav', 'timeout'] as const) {
    let calls = 0;
    f.session.findByRole = async (frame, ...rest) => {
      calls++;
      if (calls === 2) {
        if (probeFailure === 'nav') {
          f.chrome.commitNavigation(frame.session.id!, 'https://next.example.test/');
          for (let i = 0; i < 100 && frame.url !== 'https://next.example.test/'; i++) {
            await tick();
          }
        } else {
          throw new TimeoutError('secondary hidden probe timed out');
        }
      }
      return [];
      void rest;
    };
    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'click', target: { role: 'button', name: 'Optional tip' }, optional: true },
        { action: 'wait', ms: 1 },
      ],
    });
    assert.equal(res.isError, true, `secondary probe ${probeFailure} must not skip`);
    assert.equal(reported(res).completedSteps, 0);
    assert.equal(
      reported(res).error,
      probeFailure === 'nav' ? 'StaleElementError' : 'TimeoutError',
    );
  }
  f.session.findByRole = origFindByRole;
});

test('inline fill receipt returns verified, valueLength, and valueTruncated while preserving sensitive redaction and omitting verified on plain type', async (t) => {
  const f = await launchedFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);

  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: ['ed1'],
      },
      {
        nodeId: 'ed1',
        parentId: 'root',
        role: { type: 'role', value: 'textbox' },
        ignored: false,
        name: { type: 'computedString', value: 'Editor' },
        backendDOMNodeId: 88,
      },
    ],
  }));
  const snap = reported(await f.tool('browser_snapshot', { tabId })) as {
    nodes: Array<{ ref: string }>;
  };
  const ref = snap.nodes[0]!.ref;
  const el = f.session.lookupRef(tabId, ref).element;

  let readResponse: {
    value: string | null;
    isProxy: boolean;
    valueLength?: number;
    valueTruncated?: boolean;
    verified?: boolean;
  } = {
    value: 'a'.repeat(500),
    isProxy: false,
    valueTruncated: true,
    valueLength: 501,
    verified: true,
  };
  let lastExpected: string | undefined;
  el.fill = async (_text, opts) => {
    opts?.onFirstDispatch?.();
  };
  el.type = async (_text, opts) => {
    opts?.onFirstDispatch?.();
    return { method: 'keys', events: 1 } as never;
  };
  el.readPostEditControlState = async (_opts, _editTarget, expected) => {
    lastExpected = expected;
    return readResponse;
  };

  // 1. Long fill returns truncated preview + valueLength + valueTruncated + verified:true.
  const longText = `${'a'.repeat(500)}Z`;
  const fillRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, text: longText }],
      waitFor: 'none',
    }),
  ) as { stepResults: Array<Record<string, unknown>> };
  assert.equal(lastExpected, longText);
  assert.equal(fillRes.stepResults[0]?.value, 'a'.repeat(500));
  assert.equal(fillRes.stepResults[0]?.valueTruncated, true);
  assert.equal(fillRes.stepResults[0]?.valueLength, 501);
  assert.equal(fillRes.stepResults[0]?.verified, true);

  // 2. Proxy textarea omits verified and sets valueOmitted.
  readResponse = { value: null, isProxy: true };
  const proxyRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, text: 'hello' }],
      waitFor: 'none',
    }),
  ) as { stepResults: Array<Record<string, unknown>> };
  assert.equal(proxyRes.stepResults[0]?.verified, undefined);
  assert.equal(proxyRes.stepResults[0]?.valueOmitted, 'proxy-textarea');

  // 3. Plain type (replace not true) does NOT pass expected and omits verified.
  readResponse = { value: 'hello', isProxy: false };
  const typeRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'type', ref, text: 'world' }],
      waitFor: 'none',
    }),
  ) as { stepResults: Array<Record<string, unknown>> };
  assert.equal(lastExpected, undefined);
  assert.equal(typeRes.stepResults[0]?.verified, undefined);

  // 4. Public readElementControlValue preserves full >500-char values (zero silent truncation)
  //    and readPostEditControlInPage omits `verified` on password inputs.
  const origInput = (globalThis as Record<string, unknown>).HTMLInputElement;
  const origTextarea = (globalThis as Record<string, unknown>).HTMLTextAreaElement;
  const origSelect = (globalThis as Record<string, unknown>).HTMLSelectElement;
  class MockInput {}
  class MockTextarea {}
  class MockSelect {}
  (globalThis as Record<string, unknown>).HTMLInputElement = MockInput;
  (globalThis as Record<string, unknown>).HTMLTextAreaElement = MockTextarea;
  (globalThis as Record<string, unknown>).HTMLSelectElement = MockSelect;
  try {
    const longInput = Object.assign(new MockInput(), {
      type: 'text',
      value: 'X'.repeat(501),
    }) as unknown as HTMLElement;
    const fullRead = readElementControlValue(longInput);
    assert.equal(typeof fullRead, 'string');
    assert.equal((fullRead as string).length, 501);

    const pwInput = Object.assign(new MockInput(), {
      type: 'password',
      value: 'top-secret',
    }) as unknown as HTMLElement;
    const pwEdit = readPostEditControlInPage(pwInput, { expected: 'top-secret' });
    assert.equal('verified' in pwEdit, false);
    assert.deepEqual(pwEdit, { value: '••••', isProxy: false });
  } finally {
    if (origInput === undefined) delete (globalThis as Record<string, unknown>).HTMLInputElement;
    else (globalThis as Record<string, unknown>).HTMLInputElement = origInput;
    if (origTextarea === undefined)
      delete (globalThis as Record<string, unknown>).HTMLTextAreaElement;
    else (globalThis as Record<string, unknown>).HTMLTextAreaElement = origTextarea;
    if (origSelect === undefined) delete (globalThis as Record<string, unknown>).HTMLSelectElement;
    else (globalThis as Record<string, unknown>).HTMLSelectElement = origSelect;
  }
  void rawTab;
});
