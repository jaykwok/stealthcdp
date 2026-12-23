import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { checkElementValueInPage } from '../../src/dom/browser-runtime.ts';
import { Element } from '../../src/dom/element.ts';
import type { BrowserSessionManagerOptions } from '../../src/mcp/server.ts';
import {
  createAgentFixture,
  mkDomNode,
  mkFrame,
  mkNav,
  mockSimpleDomSurface,
  reported,
  tick,
} from '../fixtures/mcp-scripted.ts';

const agentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options);

test('dynamic target ambiguity, step-level stable-value gating, element replacement, and zero-leak textFile', async (t) => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v040-textfile-'));
  t.after(() => rm(uploadDir, { recursive: true, force: true }));
  const secretOpinion = 'SENSITIVE-APPROVAL-TEXT-2026-12-17-DO-NOT-ECHO-IN-RECEIPT';
  await writeFile(join(uploadDir, 'opinion.txt'), secretOpinion, 'utf8');
  await writeFile(join(uploadDir, 'bad-utf8.bin'), Buffer.from([0xff, 0xfe, 0x80]));

  const f = await agentFixture(t, { uploadDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // 1. textFile preflight checks (traversal & invalid UTF-8) fail BEFORE step 0 with zero input dispatched.
  let keyDispatches = 0;
  let mouseDispatches = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keyDispatches++;
  });
  f.chrome.handle('Input.dispatchMouseEvent', () => {
    mouseDispatches++;
  });
  f.chrome.handle('Input.insertText', () => undefined);

  const dummyRef = f.session.addRef(
    new Element(
      f.session.tab(tabId).mainFrame,
      99,
      f.session.tab(tabId).mainFrame.generation,
      f.session.tab(tabId).mainFrame.session,
    ),
  );
  const traversalRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'type', ref: dummyRef, textFile: '../escape.txt' },
    ],
  });
  assert.equal(traversalRes.isError, true);
  assert.equal(reported(traversalRes).completedSteps, 0);
  assert.equal(keyDispatches, 0);

  const badUtf8Res = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'type', ref: dummyRef, textFile: 'bad-utf8.bin' },
    ],
  });
  assert.equal(badUtf8Res.isError, true);
  assert.match(String(reported(badUtf8Res).message), /valid UTF-8/i);
  assert.equal(keyDispatches, 0);

  // 2. Dynamic target with >1 visible matches rejects as Ambiguous with candidates and zero input.
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2', '3'] },
    {
      nodeId: '2',
      backendDOMNodeId: 10,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: '提交' },
    },
    {
      nodeId: '3',
      backendDOMNodeId: 11,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: '提交' },
    },
  ]);
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `node-${(params as { backendNodeId: number }).backendNodeId}`,
    },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    const args = (params as { arguments?: Array<unknown> }).arguments ?? [];
    if (fn.includes('spec.visible')) {
      const count = Math.max(1, args.length - 1);
      return {
        result: {
          type: 'object',
          value: Array.from({ length: count }, () => ({
            ok: true,
            value: { visible: true, enabled: true, text: '提交' },
          })),
        },
      };
    }
    if (fn.includes('els.map')) {
      const count = Math.max(1, args.length - 1);
      return {
        result: {
          type: 'object',
          value: Array.from({ length: count }, () => ({
            ok: true,
            value: {
              tag: 'button',
              role: 'button',
              name: '提交',
              text: '提交',
              visible: true,
              enabled: true,
              inViewport: true,
            },
          })),
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  const ambigClick = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', target: { role: 'button', name: '提交' } }],
  });
  assert.equal(ambigClick.isError, true);
  assert.equal(reported(ambigClick).error, 'ActionabilityError');
  assert.equal(reported(ambigClick).retryable, false);
  assert.match(String(reported(ambigClick).message), /Ambiguous target/);
  assert.equal(mouseDispatches, 0);

  // 3. Dynamic target fill(textFile) + step-level wait(matchStepIndex) catches async reset & NEVER clicks submit;
  //    never leaks secretOpinion anywhere in receipts or error messages!
  let currentValue = '';
  let nodeConnected = true;
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2', '3'] },
    {
      nodeId: '2',
      backendDOMNodeId: 30,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Opinion' },
    },
    {
      nodeId: '3',
      backendDOMNodeId: 31,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: 'Approve' },
    },
  ]);
  f.chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [10, 10, 210, 10, 210, 40, 10, 40],
      padding: [10, 10, 210, 10, 210, 40, 10, 40],
      border: [10, 10, 210, 10, 210, 40, 10, 40],
      margin: [10, 10, 210, 10, 210, 40, 10, 40],
      width: 200,
      height: 30,
    },
  }));
  f.chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 210, 10, 210, 40, 10, 40]],
  }));
  f.chrome.handle('DOM.scrollIntoViewIfNeeded', () => undefined);
  f.chrome.handle('DOM.focus', () => undefined);
  f.chrome.handle('DOM.getNodeForLocation', () => ({
    backendNodeId: 30,
    frameId: f.session.tab(tabId).mainFrame.id,
  }));
  f.chrome.handle('DOM.describeNode', () => ({
    node: {
      nodeId: 30,
      backendNodeId: 30,
      nodeType: 1,
      nodeName: 'TEXTAREA',
      localName: 'textarea',
      nodeValue: '',
      attributes: [],
    },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    const args = (params as { arguments?: Array<{ value?: unknown }> }).arguments ?? [];
    if (fn.includes('isConnected') && fn.includes('isPassword')) {
      const rawArg = args[0]?.value;
      const expected =
        typeof rawArg === 'string'
          ? rawArg
          : String((rawArg as { expected?: unknown } | undefined)?.expected ?? '');
      const includePreview =
        typeof rawArg === 'string'
          ? true
          : (rawArg as { includePreview?: boolean } | undefined)?.includePreview !== false;
      return {
        result: {
          type: 'object',
          value: {
            connected: nodeConnected,
            matches: nodeConnected && currentValue === expected,
            isPassword: false,
            length: currentValue.length,
            ...(includePreview ? { preview: currentValue.slice(0, 120) } : {}),
          },
        },
      };
    }
    if (fn.includes('spec.visible')) {
      const count = Math.max(1, args.length - 1);
      return {
        result: {
          type: 'object',
          value: Array.from({ length: count }, () => ({
            ok: true,
            value: { visible: true, enabled: true, text: '' },
          })),
        },
      };
    }
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
        },
      };
    }
    if (fn.includes('childTarget')) {
      return { result: { type: 'string', value: currentValue } };
    }
    if (fn.startsWith('function(hit)') || fn.startsWith('function(el, { x, y })')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('w: innerWidth')) {
      return { result: { type: 'object', value: { x: 100, y: 25, w: 1280, h: 800 } } };
    }
    if (fn.includes('valid:') || fn.includes('closedShadowHitCheck')) {
      return {
        result: {
          type: 'object',
          value: {
            valid: true,
            closedShadowHitCheck: false,
            fragmentIndex: 0,
            hitX: 100,
            hitY: 25,
            u: 0.5,
            v: 0.5,
          },
        },
      };
    }
    if (fn.includes('activeElement')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('select()') || fn.includes('isContentEditable')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, kind: 'input', hasValue: false, value: currentValue, tag: 'TEXTAREA' },
        },
      };
    }
    if (fn.includes('getBoundingClientRect') && fn.includes('checkVisibility')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('aria-disabled')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('elementsFromPoint') || fn.includes('elementFromPoint')) {
      return { result: { type: 'boolean', value: true } };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String((params as { expression?: string }).expression ?? '');
    if (expr.includes('elementFromPoint') || expr.includes('elementsFromPoint')) {
      return { result: { type: 'object', value: { ok: true, hit: true } } };
    }
    return { result: { type: 'boolean', value: true } };
  });

  // Simulate async AJAX clearing the box 50ms after fill(target, textFile) while step 1 waits for stableMs: 180.
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  f.chrome.handle('Input.insertText', (params) => {
    currentValue = String((params as { text?: string }).text ?? '');
    resetTimer = setTimeout(() => {
      currentValue = '';
    }, 50);
  });

  const resetBlocked = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Opinion' },
        textFile: 'opinion.txt',
        clearStrategy: 'dom',
      },
      { action: 'wait', matchStepIndex: 0, stableMs: 180 },
      { action: 'click', target: { role: 'button', name: 'Approve' } },
    ],
    timeout: 320,
  });
  if (resetTimer) clearTimeout(resetTimer);
  assert.equal(resetBlocked.isError, true);
  assert.equal(reported(resetBlocked).failedStepIndex, 1, JSON.stringify(resetBlocked));
  assert.equal(reported(resetBlocked).failedStepAction, 'wait');
  assert.equal(reported(resetBlocked).completedSteps, 1);
  assert.equal(
    mouseDispatches,
    0,
    'submit click step 2 MUST NOT fire when step 1 stability wait fails',
  );
  // Verify step 0 returned resolved ref + frameId AND ZERO leak of secretOpinion!
  const step0Receipt = reported(resetBlocked).stepResults[0];
  assert.match(String(step0Receipt.ref), /^e\d+$/);
  assert.equal(step0Receipt.frameId, 'f1');
  assert.equal(step0Receipt.valueLength, secretOpinion.length);
  assert.equal(step0Receipt.verified, true);
  assert.equal(step0Receipt.value, undefined);
  assert.doesNotMatch(JSON.stringify(resetBlocked), /SENSITIVE-APPROVAL-TEXT/);

  // 4. Detached / replaced element during stableMs fails immediately with StaleElementError.
  f.chrome.handle('Input.insertText', (params) => {
    currentValue = String((params as { text?: string }).text ?? '');
    setTimeout(() => {
      nodeConnected = false;
    }, 30);
  });
  const tDet = performance.now();
  const detachedFail = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Opinion' },
        textFile: 'opinion.txt',
        clearStrategy: 'dom',
      },
      { action: 'wait', matchStepIndex: 0, stableMs: 300 },
      { action: 'click', target: { role: 'button', name: 'Approve' } },
    ],
    timeout: 2000,
  });
  assert.equal(detachedFail.isError, true);
  assert.equal(reported(detachedFail).error, 'StaleElementError');
  assert.ok(performance.now() - tDet < 1000, 'should fail fast on element detach/replacement');
  assert.equal(mouseDispatches, 0);

  // 5. Stable fill(textFile) + wait(matchStepIndex) succeeds with zero text echo!
  nodeConnected = true;
  f.chrome.handle('Input.insertText', (params) => {
    currentValue = String((params as { text?: string }).text ?? '');
  });
  const okRes = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Opinion' },
        textFile: 'opinion.txt',
        clearStrategy: 'dom',
      },
      { action: 'wait', matchStepIndex: 0, stableMs: 60 },
    ],
    timeout: 2000,
  });
  assert.equal(okRes.isError, undefined, JSON.stringify(okRes.content));
  assert.equal(reported(okRes).completedSteps, 2);
  assert.equal(reported(okRes).stepResults[1].valueLength, secretOpinion.length);
  assert.equal(reported(okRes).stepResults[1].value, undefined);
  assert.doesNotMatch(JSON.stringify(okRes), /SENSITIVE-APPROVAL-TEXT/);

  // 6. If the page truncates a textFile write, step receipt reports verified:false (never falsely true) with zero text echo!
  f.chrome.handle('Input.insertText', (params) => {
    currentValue = String((params as { text?: string }).text ?? '').slice(0, 10);
  });
  const truncRes = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Opinion' },
        textFile: 'opinion.txt',
        clearStrategy: 'dom',
      },
    ],
  });
  assert.equal(truncRes.isError, undefined);
  assert.equal(reported(truncRes).stepResults[0].verified, false);
  assert.equal(reported(truncRes).stepResults[0].valueLength, 10);
  assert.equal(reported(truncRes).stepResults[0].expectedLength, secretOpinion.length);
  assert.doesNotMatch(JSON.stringify(truncRes), /SENSITIVE-APPROVAL-TEXT/);
});

test('wrapper matchStepIndex verifies inner editable child, freezes per-step identity, and fails fast on replacement or lost identity', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mkEl = (id: number) =>
    new Element(tab.mainFrame, id, tab.mainFrame.generation, tab.mainFrame.session);
  const inputDom = (value: string) => ({
    nodeType: 1,
    isConnected: true,
    tagName: 'INPUT',
    value,
  });
  let enterCount = 0;
  f.chrome.handle('Input.dispatchKeyEvent', (p) => {
    if (p.type === 'rawKeyDown' && p.key === 'Enter') enterCount++;
  });

  // Wrapper with childTarget receipt checks inner <input> rather than wrapper textContent.
  const wrapStub = mkEl(501);
  wrapStub.fill = async (_text, opts) => {
    opts?.onEditTarget?.({
      childTarget: { tag: 'INPUT', path: [0] },
      childIdentityLost: false,
      proxyTextarea: false,
    });
  };
  wrapStub.readPostEditControlState = async () => ({ value: '', isProxy: false });
  wrapStub.evaluate = (async (fn: any, arg: any) =>
    fn(
      {
        nodeType: 1,
        isConnected: true,
        tagName: 'DIV',
        textContent: 'OK',
        children: [{ tagName: 'INPUT', value: '' }],
      },
      arg,
    )) as any;
  const wrapStubRef = f.session.addRef(wrapStub);
  const resChildTarget = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 220,
    steps: [
      { action: 'fill', ref: wrapStubRef, text: 'OK' },
      { action: 'wait', matchStepIndex: 0, stableMs: 20 },
      { action: 'press_key', key: 'Enter' },
    ],
  });
  assert.equal(resChildTarget.isError, true);
  assert.equal(reported(resChildTarget).failedStepIndex, 1);
  assert.equal(enterCount, 0);

  // Frozen per-step editedElement prevents a second wrapper edit from masking stale step-0 child.
  const wrap = mkEl(230);
  const childA = mkEl(231);
  const childB = mkEl(232);
  const wrapRef = f.session.addRef(wrap);
  let wrapCalls = 0;
  wrap.fill = async (_text, opts) => {
    opts?.onEditTarget?.({
      editedElement: ++wrapCalls === 1 ? childA : childB,
      childIdentityLost: false,
      proxyTextarea: false,
    });
  };
  wrap.readPostEditControlState = async () => ({ value: 'OK', isProxy: false });
  childA.evaluate = async () =>
    ({ connected: false, matches: false, isPassword: false, length: 0 }) as any;
  childB.evaluate = async (fn: any, arg: any) => fn(inputDom('OK'), arg);
  const frozenRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'fill', ref: wrapRef, text: 'OK' },
      { action: 'fill', ref: wrapRef, text: 'OK' },
      { action: 'wait', matchStepIndex: 0, stableMs: 0 },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(frozenRes.isError, true);
  assert.equal(reported(frozenRes).error, 'StaleElementError');
  assert.equal(enterCount, 0);

  // Unresolved child identity (childIdentityLost) fails fast on matchStepIndex.
  const wrapLost = mkEl(233);
  const wrapLostRef = f.session.addRef(wrapLost);
  wrapLost.fill = async (_text, opts) => {
    opts?.onEditTarget?.({
      childTarget: { tag: 'INPUT', path: [0] },
      childIdentityLost: true,
      proxyTextarea: false,
    });
  };
  wrapLost.readPostEditControlState = async () => ({ value: 'OK', isProxy: false });
  const lostRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'fill', ref: wrapLostRef, text: 'OK' },
      { action: 'wait', matchStepIndex: 0, stableMs: 0 },
      { action: 'press_key', key: 'Enter' },
    ],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(lostRes.isError, true);
  assert.equal(reported(lostRes).error, 'StaleElementError');
  assert.equal(enterCount, 0);

  // Real inner child backendNodeId replaced mid-stability check fails fast with StaleElementError.
  let childReplaced = false;
  let valueCheckCalls = 0;
  f.chrome.handle('DOM.resolveNode', (params) => {
    const id = (params as { backendNodeId?: number }).backendNodeId;
    if (id === 555 && childReplaced) throw new Error('Could not find node with given id');
    return { object: { type: 'object', objectId: `obj-${id}` } };
  });
  f.chrome.handle('DOM.describeNode', (params) => {
    if ((params as { objectId?: string }).objectId === 'child-inner-obj') {
      return { node: mkDomNode({ nodeId: 555, backendNodeId: 555, nodeName: 'INPUT' }) };
    }
    return { node: mkDomNode({ nodeId: 550, backendNodeId: 550, nodeName: 'DIV' }) };
  });
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}' || fn.includes('activeElement')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: {
            ok: true,
            mode: 'dom',
            hadSelection: false,
            resolvedToChild: true,
            childTarget: { tag: 'INPUT', path: [0] },
          },
        },
      };
    }
    if (fn.includes('isConnected') && fn.includes('isPassword')) {
      valueCheckCalls++;
      if (valueCheckCalls === 2) childReplaced = true;
      return {
        result: {
          type: 'object',
          value: { connected: true, matches: true, isPassword: false, length: 2, preview: 'OK' },
        },
      };
    }
    if (fn.includes('resolveEditableChildInPage')) {
      return { result: { type: 'object', objectId: 'child-inner-obj' } };
    }
    return { result: { type: 'string', value: 'OK' } };
  });
  f.chrome.handle('Input.insertText', () => undefined);
  const realWrapRef = f.session.addRef(mkEl(550));
  const replacedRes = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 1500,
    steps: [
      { action: 'fill', ref: realWrapRef, text: 'OK', clearStrategy: 'dom' },
      { action: 'wait', matchStepIndex: 0, stableMs: 300 },
      { action: 'press_key', key: 'Enter' },
    ],
  });
  assert.equal(replacedRes.isError, true);
  assert.equal(reported(replacedRes).error, 'StaleElementError');
  assert.equal(reported(replacedRes).failedStepIndex, 1);
  assert.equal(enterCount, 0);
});

test('textFile redaction blocks type without ref and suppresses secret echoes across wait, expect, follow-up append, and submit failure', async (t) => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'scdp-redaction-echo-'));
  t.after(() => rm(uploadDir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-APPROVAL-BODY-987654';
  await writeFile(join(uploadDir, 'secret.txt'), secret, 'utf8');

  const f = await agentFixture(t, { uploadDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mkEl = (id: number) =>
    new Element(tab.mainFrame, id, tab.mainFrame.generation, tab.mainFrame.session);

  // type(textFile) without ref is rejected statically with zero input events.
  let keys = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keys++;
  });
  const noRef = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'type', textFile: 'secret.txt' }],
    waitFor: 'none',
  });
  assert.equal(noRef.isError, true);
  assert.equal(reported(noRef).completedSteps, 0);
  assert.equal(reported(noRef).retryable, false);
  assert.match(String(reported(noRef).message), /requires "ref"/);
  assert.equal(keys, 0);

  // Follow-up plain append & submit failure both redact prior textFile content.
  const b2El = mkEl(220);
  const b2Ref = f.session.addRef(b2El);
  let b2Val = '';
  b2El.fill = async (v) => {
    b2Val = v;
  };
  b2El.type = async (v) => {
    b2Val += v;
    return {} as any;
  };
  b2El.readPostEditControlState = async () => ({ value: b2Val, isProxy: false });
  const first = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref: b2Ref, textFile: 'secret.txt' }],
    waitFor: 'none',
  });
  assert.equal(first.isError, undefined);
  assert.equal(f.session.isSensitiveElement(b2El), true);
  const append = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'type', ref: b2Ref, text: '!' }],
    waitFor: 'none',
  });
  assert.equal(append.isError, undefined);
  assert.equal(JSON.stringify(reported(append)).includes(secret), false);
  assert.equal(reported(append).stepResults[0].valueRedacted, true);

  const origKeyPress = tab.keyboard.press.bind(tab.keyboard);
  tab.keyboard.press = async () => {
    throw new Error('simulated enter failure');
  };
  try {
    const submitErr = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'type', ref: b2Ref, text: '?', submit: true }],
      waitFor: 'none',
    });
    assert.equal(submitErr.isError, true);
    assert.equal(JSON.stringify(reported(submitErr)).includes(secret), false);
    assert.equal(reported(submitErr).valueRedacted, true);
  } finally {
    tab.keyboard.press = origKeyPress;
  }

  // Dynamic target fill(textFile) redacts explicit wait & cross-batch expect on a separate ref to the same backendNodeId.
  let written777 = '';
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
    {
      nodeId: '2',
      backendDOMNodeId: 777,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Secret Field' },
    },
  ]);
  const oldRef = reported(await f.tool('browser_snapshot', { tabId })).nodes[0].ref as string;
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `obj-${(params as { backendNodeId?: number }).backendNodeId}`,
    },
  }));
  f.chrome.handle('Input.insertText', (params) => {
    written777 = String((params as { text?: string }).text ?? '');
  });
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}' || fn.includes('activeElement')) {
      return { result: { type: 'boolean', value: true } };
    }
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: [{ ok: true, value: { visible: true, enabled: true, text: '' } }],
        },
      };
    }
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
        },
      };
    }
    if (fn.includes('isConnected') && fn.includes('isPassword')) {
      return {
        result: {
          type: 'object',
          value: {
            connected: true,
            matches: false,
            isPassword: false,
            length: written777.length,
            preview: written777,
          },
        },
      };
    }
    return { result: { type: 'string', value: written777 } };
  });
  const sameBatch = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 180,
    steps: [
      {
        action: 'fill',
        target: { role: 'textbox', name: 'Secret Field' },
        textFile: 'secret.txt',
        clearStrategy: 'dom',
      },
      { action: 'wait', ref: oldRef, value: 'other', stableMs: 0 },
    ],
  });
  assert.equal(sameBatch.isError, true);
  assert.equal(reported(sameBatch).error, 'TimeoutError');
  assert.doesNotMatch(JSON.stringify(sameBatch), /TOP-SECRET-APPROVAL-BODY/);

  const crossBatch = await f.tool('browser_act', {
    tabId,
    waitFor: 'none',
    timeout: 180,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { ref: oldRef, value: 'other', stableMs: 0 },
  });
  assert.equal(crossBatch.isError, true);
  assert.equal(reported(crossBatch).error, 'TimeoutError');
  assert.doesNotMatch(JSON.stringify(crossBatch), /TOP-SECRET-APPROVAL-BODY/);
});

test('textFile wrapper writes fail fast when inner child identity cannot be resolved', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-d5-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'secret.txt'), 'TOP-SECRET-WRAPPER-FAILFAST', 'utf8');

  const f = await agentFixture(t, { uploadDir: dir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  let written = '';
  f.chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `ed-${(p as { backendNodeId?: number }).backendNodeId}` },
  }));
  f.chrome.handle('DOM.describeNode', (p) => {
    if ((p as { objectId?: string }).objectId === 'inner-child') {
      throw new Error('DOM.describeNode temporarily unavailable');
    }
    return { node: mkDomNode({ nodeId: 455, backendNodeId: 455, nodeName: 'INPUT' }) };
  });
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: {
            ok: true,
            mode: 'dom',
            hadSelection: false,
            resolvedToChild: true,
            childTarget: { tag: 'INPUT', path: [0] },
          },
        },
      };
    }
    if (fn.includes('resolveEditableChildInPage')) {
      return { result: { type: 'object', objectId: 'inner-child' } };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Input.insertText', (p) => {
    written = String((p as { text?: string }).text ?? '');
    return undefined;
  });
  const wrapperRef = f.session.addRef(
    new Element(tab.mainFrame, 450, tab.mainFrame.generation, tab.mainFrame.session),
  );
  const res = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref: wrapperRef, textFile: 'secret.txt', clearStrategy: 'dom' }],
    timeout: 450,
    waitFor: 'none',
  });
  assert.equal(res.isError, true);
  assert.equal(reported(res).error, 'InputActionError');
  assert.match(String(reported(res).message), /Cannot edit wrapper control/);
  assert.equal(reported(res).dispatch, undefined);
  assert.equal(written, '');
});

test('wrapper fill verifies focus directly on the resolved inner child so sibling inputs never receive textFile', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-e4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-SIBLING-FOCUS';
  await writeFile(join(dir, 'secret.txt'), secret, 'utf8');

  for (const shift of [true, false]) {
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const doc: { activeElement?: any } = {};
    const makeNode = () => ({
      nodeType: 1,
      isConnected: true,
      tagName: 'INPUT',
      value: '',
      getRootNode: () => doc,
    });
    const intended = makeNode();
    const sibling = { ...makeNode(), type: 'search' };
    const wrapper = {
      ...makeNode(),
      tagName: 'DIV',
      children: [intended, sibling],
      contains(el: unknown) {
        return this.children.includes(el as any);
      },
    };
    const nodes: Record<string, any> = { n550: wrapper, n555: intended, n556: sibling };
    const outerRef = f.session.addRef(
      new Element(tab.mainFrame, 550, tab.mainFrame.generation, tab.mainFrame.session),
    );
    f.chrome.handle('DOM.resolveNode', (p) => ({
      object: { type: 'object', objectId: `n${(p as { backendNodeId?: number }).backendNodeId}` },
    }));
    f.chrome.handle('DOM.describeNode', () => {
      if (shift) doc.activeElement = sibling;
      return { node: mkDomNode({ nodeId: 555, backendNodeId: 555, nodeName: 'INPUT' }) };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('selectContent')) {
        doc.activeElement = intended;
        return {
          result: {
            type: 'object',
            value: {
              ok: true,
              mode: 'dom',
              hadSelection: false,
              resolvedToChild: true,
              childTarget: { tag: 'INPUT', path: [0] },
            },
          },
        };
      }
      if (fn.includes('resolveEditableChildInPage')) {
        return { result: { type: 'object', objectId: 'n555' } };
      }
      const el = nodes[String((p as { objectId?: string }).objectId ?? '')];
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(`(${fn}).apply(el, args)`, { el, args }, { timeout: 80 });
        return { result: { type: 'boolean', value } };
      }
      if (fn.includes('isPassword') && fn.includes('isConnected')) {
        const expected = String(
          (p as { arguments?: Array<{ value?: unknown }> }).arguments?.[0]?.value ?? '',
        );
        return { result: { type: 'object', value: checkElementValueInPage(el, expected) } };
      }
      return { result: { type: 'string', value: el?.value ?? '' } };
    });
    f.chrome.handle('Input.insertText', (p) => {
      doc.activeElement.value = String((p as { text?: string }).text ?? '');
      return undefined;
    });
    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref: outerRef, textFile: 'secret.txt', clearStrategy: 'dom' }],
      timeout: 650,
      waitFor: 'none',
    });
    if (shift) {
      assert.equal(res.isError, true);
      assert.equal(sibling.value, '');
      assert.equal(intended.value, '');
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(intended.value, secret);
      assert.equal(sibling.value, '');
    }
  }
});

test('textFile redaction survives same-document context loss and main-frame or recreated child-frame BFCache restores', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-bfcache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-BFCACHE-TOKEN';
  await writeFile(join(dir, 'secret.txt'), secret, 'utf8');

  const f = await agentFixture(t, { uploadDir: dir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const mkEl = (frame: typeof tab.mainFrame, id: number) =>
    new Element(frame, id, frame.generation, frame.session);
  const inputDom = (value: string) => ({
    nodeType: 1,
    isConnected: true,
    tagName: 'INPUT',
    value,
  });

  // 1. Main-frame same-doc context loss + main-frame BFCache restore.
  const mainOrig = mkFrame({
    id: tab.mainFrame.id,
    loaderId: 'doc-bf-1',
    url: 'https://example.org/doc-bf-1',
  });
  const childOrig = mkFrame({
    id: 'bf-child',
    parentId: tab.mainFrame.id,
    name: 'wf_bf',
    loaderId: 'child-bf-1',
    url: 'https://example.org/child-bf-1',
  });
  f.chrome.emit('Page.frameNavigated', { frame: mainOrig, type: 'Navigation' }, tab.session.id);
  for (let i = 0; i < 80 && tab.mainFrame.loaderId !== mainOrig.loaderId; i++) await tick(5);
  f.chrome.emit('Page.frameNavigated', { frame: childOrig, type: 'Navigation' }, tab.session.id);
  for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === childOrig.id); i++) await tick(5);
  const origChildFrame = tab.frames.find((fr) => fr.id === childOrig.id)!;

  let mainVal = '';
  let childVal = '';
  const mainEl = mkEl(tab.mainFrame, 305);
  mainEl.fill = async (v) => {
    mainVal = v;
  };
  mainEl.readPostEditControlState = async () => ({ value: mainVal, isProxy: false });
  const childEl = mkEl(origChildFrame, 465);
  childEl.fill = async (v) => {
    childVal = v;
  };
  childEl.readPostEditControlState = async () => ({ value: childVal, isProxy: false });

  const mainRef = f.session.addRef(mainEl);
  const childRef = f.session.addRef(childEl);
  assert.equal(
    (
      await f.tool('browser_act', {
        tabId,
        steps: [
          { action: 'fill', ref: mainRef, textFile: 'secret.txt' },
          { action: 'fill', ref: childRef, textFile: 'secret.txt' },
        ],
        waitFor: 'none',
      })
    ).isError,
    undefined,
  );

  // Trigger same-doc context loss -> generation bumps while loaderId/documentCommit stay same.
  const genBefore = tab.mainFrame.generation;
  const commitBefore = tab.mainFrame.documentCommit;
  f.chrome.handle('Runtime.evaluate', () => {
    throw new Error('Cannot find context with specified id');
  });
  await assert.rejects(tab.mainFrame.evaluate('1'), /Cannot find context/);
  assert.ok(tab.mainFrame.generation > genBefore);
  assert.equal(tab.mainFrame.documentCommit, commitBefore);

  const afterCtxEl = mkEl(tab.mainFrame, 305);
  afterCtxEl.evaluate = async (fn: any, arg: any) => fn(inputDom(mainVal), arg);
  const afterCtxRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ref: f.session.addRef(afterCtxEl), value: 'other', stableMs: 0 }],
      timeout: 300,
      waitFor: 'none',
    }),
  );
  assert.equal(afterCtxRes.error, 'TimeoutError');
  assert.equal(JSON.stringify(afterCtxRes).includes(secret), false);

  // Navigate away and BFCache-restore BOTH main frame and recreated child Frame object.
  const awayFrame = mkFrame({
    id: tab.mainFrame.id,
    loaderId: 'doc-away',
    url: 'https://example.org/away',
  });
  f.chrome.emit('Page.frameNavigated', { frame: awayFrame, type: 'Navigation' }, tab.session.id);
  for (let i = 0; i < 80 && tab.mainFrame.loaderId !== 'doc-away'; i++) await tick(5);
  f.chrome.handle('Page.getFrameTree', () => ({
    frameTree: { frame: mainOrig, childFrames: [{ frame: childOrig }] },
  }));
  f.chrome.emit(
    'Page.frameNavigated',
    { frame: mainOrig, type: 'BackForwardCacheRestore' as Protocol.Page.NavigationType },
    tab.session.id,
  );
  for (
    let i = 0;
    i < 80 &&
    (tab.mainFrame.loaderId !== mainOrig.loaderId ||
      !tab.frames.some((fr) => fr.id === childOrig.id && fr.loaderId === childOrig.loaderId));
    i++
  ) {
    await tick(5);
  }
  const restoredChild = tab.frames.find((fr) => fr.id === childOrig.id)!;
  assert.notEqual(restoredChild, origChildFrame);

  for (const [frame, nodeId, val] of [
    [tab.mainFrame, 305, mainVal],
    [restoredChild, 465, childVal],
  ] as const) {
    const el = mkEl(frame, nodeId);
    el.evaluate = async (fn: any, arg: any) => fn(inputDom(val), arg);
    const check = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'wait', ref: f.session.addRef(el), value: 'other', stableMs: 0 }],
        timeout: 300,
        waitFor: 'none',
      }),
    );
    assert.equal(check.error, 'TimeoutError');
    assert.equal(JSON.stringify(check).includes(secret), false);
  }
});

test('textFile sensitive-document cache refreshes LRU on read hits and evicts idle history ahead of live documents', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-e5-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-LRU-ACTIVE-FORM';
  await writeFile(join(dir, 'secret.txt'), secret, 'utf8');

  const f = await agentFixture(t, { uploadDir: dir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const values = new Map<string, string>();
  let focus = '';
  f.chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `n${(p as { backendNodeId?: number }).backendNodeId}` },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
    const id = String((p as { objectId?: string }).objectId ?? '');
    if (fn.includes('selectContent')) {
      focus = id;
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
    const val = values.get(id) ?? '';
    if (fn.includes('isPassword') && fn.includes('isConnected')) {
      const expected = String(
        (p as { arguments?: Array<{ value?: unknown }> }).arguments?.[0]?.value ?? '',
      );
      return {
        result: {
          type: 'object',
          value: checkElementValueInPage(
            { nodeType: 1, isConnected: true, tagName: 'INPUT', value: val } as any,
            expected,
          ),
        },
      };
    }
    return { result: { type: 'string', value: val } };
  });
  f.chrome.handle('Input.insertText', (p) => {
    values.set(focus, String((p as { text?: string }).text ?? ''));
    return undefined;
  });

  const fillNode = async (frame: typeof tab.mainFrame, id: number) => {
    const ref = f.session.addRef(new Element(frame, id, frame.generation, frame.session));
    const r = reported(
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'fill', ref, textFile: 'secret.txt', clearStrategy: 'dom' }],
        timeout: 650,
        waitFor: 'none',
      }),
    );
    assert.equal(r.completedSteps, 1);
    return ref;
  };
  const navRev = async (n: number) => {
    const loaderId = `rev-${n}`;
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'lru-child',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId,
        url: `https://example.org/${loaderId}`,
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80; i++) {
      const fr = tab.frames.find((x) => x.id === 'lru-child');
      if (fr?.loaderId === loaderId) return fr;
      await tick(5);
    }
    throw new Error('child did not commit');
  };

  // Fill main form, churn 34 child navigations, verify main form remains redacted across the 32-doc cap!
  const mainRef = await fillNode(tab.mainFrame, 701);
  for (let n = 1; n <= 31; n++) {
    const fr = await navRev(n);
    await fillNode(fr, 800 + n);
  }
  const before = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ref: mainRef, value: 'other', stableMs: 0 }],
      timeout: 220,
      waitFor: 'none',
    }),
  );
  assert.equal(before.error, 'TimeoutError');
  assert.equal(JSON.stringify(before).includes(secret), false);

  for (let n = 32; n <= 34; n++) {
    const fr = await navRev(n);
    await fillNode(fr, 800 + n);
  }
  const after = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ref: mainRef, value: 'other', stableMs: 0 }],
      timeout: 220,
      waitFor: 'none',
    }),
  );
  assert.equal(after.error, 'TimeoutError');
  assert.equal(JSON.stringify(after).includes(secret), false);
});

test('contenteditable fill rejects focus inside nested non-editable form control while allowing editor or inner editable paragraph', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-ce-focus-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-RICH-TEXT-NOTE';
  await writeFile(join(dir, 'secret.txt'), secret, 'utf8');

  for (const mode of ['nested-input', 'editable-child', 'editor-self'] as const) {
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const doc: { activeElement?: any } = {};
    const makeDomNode = (tagName: string, extra: Record<string, unknown> = {}) => {
      const node: any = {
        nodeType: 1,
        isConnected: true,
        tagName,
        value: '',
        textContent: '',
        isContentEditable: false,
        children: [] as any[],
        parentElement: null as any,
        getRootNode: () => doc,
        getAttribute: () => null,
        contains(other: unknown) {
          if (other === this) return true;
          return this.children.some((c: any) => c.contains(other));
        },
        ...extra,
      };
      return node;
    };
    const nestedSearch = makeDomNode('INPUT', { type: 'search', isContentEditable: false });
    const island = makeDomNode('SPAN', {
      isContentEditable: false,
      getAttribute: (attr: string) => (attr === 'contenteditable' ? 'false' : null),
    });
    island.children.push(nestedSearch);
    nestedSearch.parentElement = island;

    const editableParagraph = makeDomNode('P', { isContentEditable: true });
    const editor = makeDomNode('DIV', {
      isContentEditable: true,
      getAttribute: (attr: string) => (attr === 'contenteditable' ? 'true' : null),
    });
    editor.children.push(editableParagraph, island);
    editableParagraph.parentElement = editor;
    island.parentElement = editor;

    const wrapper = makeDomNode('DIV');
    wrapper.children.push(editor);
    editor.parentElement = wrapper;

    const nodes: Record<string, any> = { n750: wrapper, n755: editor };
    const outerRef = f.session.addRef(
      new Element(tab.mainFrame, 750, tab.mainFrame.generation, tab.mainFrame.session),
    );
    f.chrome.handle('DOM.resolveNode', (p) => ({
      object: { type: 'object', objectId: `n${(p as { backendNodeId?: number }).backendNodeId}` },
    }));
    f.chrome.handle('DOM.describeNode', () => {
      doc.activeElement =
        mode === 'nested-input'
          ? nestedSearch
          : mode === 'editable-child'
            ? editableParagraph
            : editor;
      return { node: mkDomNode({ nodeId: 755, backendNodeId: 755, nodeName: 'DIV' }) };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      if (fn.includes('selectContent')) {
        doc.activeElement = editor;
        return {
          result: {
            type: 'object',
            value: {
              ok: true,
              mode: 'dom',
              hadSelection: false,
              resolvedToChild: true,
              childTarget: { tag: 'DIV', path: [0] },
            },
          },
        };
      }
      if (fn.includes('resolveEditableChildInPage')) {
        return { result: { type: 'object', objectId: 'n755' } };
      }
      const el = nodes[String((p as { objectId?: string }).objectId ?? '')];
      if (fn.includes('activeElement') || fn === 'function(){return this.isConnected}') {
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = runInNewContext(`(${fn}).apply(el, args)`, { el, args }, { timeout: 80 });
        return { result: { type: 'boolean', value } };
      }
      return { result: { type: 'string', value: el?.textContent ?? '' } };
    });
    f.chrome.handle('Input.insertText', (p) => {
      const text = String((p as { text?: string }).text ?? '');
      if (doc.activeElement === nestedSearch) {
        nestedSearch.value += text;
      } else {
        editor.textContent += text;
      }
      return undefined;
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref: outerRef, textFile: 'secret.txt', clearStrategy: 'dom' }],
      timeout: 650,
      waitFor: 'none',
    });
    if (mode === 'nested-input') {
      assert.equal(res.isError, true, 'focus inside nested non-editable input must abort fill');
      assert.equal(nestedSearch.value, '');
      assert.equal(editor.textContent, '');
      assert.equal(JSON.stringify(res).includes(secret), false);
    } else {
      assert.equal(res.isError, undefined, `expected ${mode} to succeed: ${JSON.stringify(res)}`);
      assert.equal(editor.textContent, secret);
      assert.equal(nestedSearch.value, '');
      assert.equal(JSON.stringify(res).includes(secret), false);
    }
  }
});

test('chunked textFile fill re-verifies focus after resolving persistent isolated handle before chunk 0', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-redaction-chunk0-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = 'TOP-SECRET-CHUNKED-PAYLOAD-VALUE-FOR-TEST. '.repeat(3);
  await writeFile(join(dir, 'secret.txt'), secret, 'utf8');

  for (const move of [true, false]) {
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    tab.setInputPolicy({ seed: 42, fillDelay: [0, 0] });
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 761, tab.mainFrame.generation, tab.mainFrame.session),
    );
    let initialFocusChecked = false;
    let resolvedPersistent = false;
    let focused = true;
    let targetVal = '';
    let otherVal = '';
    f.chrome.handle('DOM.resolveNode', (p) => {
      if (initialFocusChecked && !resolvedPersistent && p?.backendNodeId === 761) {
        resolvedPersistent = true;
        if (move) focused = false;
      }
      return { object: { type: 'object', objectId: `n${p?.backendNodeId}` } };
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
      if (fn.includes('activeElement')) {
        initialFocusChecked = true;
        return { result: { type: 'boolean', value: focused } };
      }
      if (fn === 'function(){return this.isConnected}') {
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'string', value: targetVal } };
    });
    f.chrome.handle('Input.insertText', (p) => {
      const chunk = String((p as { text?: string }).text ?? '');
      if (focused) targetVal += chunk;
      else otherVal += chunk;
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [
        {
          action: 'fill',
          ref,
          textFile: 'secret.txt',
          cadence: 'chunked',
          clearStrategy: 'dom',
        },
      ],
      timeout: 800,
      waitFor: 'none',
    });
    assert.equal(initialFocusChecked, true);
    assert.equal(resolvedPersistent, true);
    assert.equal(otherVal, '', 'wrong field must receive zero bytes from chunk 0');
    assert.equal(JSON.stringify(res).includes('TOP-SECRET-CHUNKED'), false);
    if (move) {
      assert.equal(res.isError, true);
      assert.equal(targetVal, '');
      assert.equal(reported(res).dispatch, undefined);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(targetVal, secret);
      assert.equal(reported(res).completedSteps, 1);
    }
  }
});

test('textFile post-edit verification compares full untruncated contenteditable and unmasked password values without leaking preview', async (t) => {
  const cases = [
    { label: 'long contenteditable', text: 'x'.repeat(630), editable: true, matched: true },
    {
      label: 'contenteditable suffix mismatch',
      text: 'x'.repeat(500),
      editable: true,
      append: '!',
      matched: false,
    },
    { label: 'password exact match', text: 'mock-secret-val', password: true, matched: true },
    {
      label: 'password mask collision',
      text: '\u2022'.repeat(4),
      password: true,
      override: 'different',
      matched: false,
    },
    { label: 'plain input match', text: 'draft', matched: true },
  ];

  for (const tc of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'scdp-l2-verify-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'draft.txt'), tc.text, 'utf8');
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 600, tab.mainFrame.generation, tab.mainFrame.session),
    );
    const doc: { activeElement?: unknown } = {};
    class HTMLInputElement {}
    class HTMLTextAreaElement {}
    class HTMLSelectElement {}
    const field: any = Object.assign(tc.editable ? {} : new HTMLInputElement(), {
      isConnected: true,
      nodeType: 1,
      tagName: tc.editable ? 'DIV' : 'INPUT',
      getRootNode: () => doc,
      getAttribute: () => null,
      isContentEditable: Boolean(tc.editable),
      ...(tc.editable
        ? { textContent: '' }
        : { value: '', type: tc.password ? 'password' : 'text' }),
    });
    doc.activeElement = field;
    const wireResults: unknown[] = [];
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n600' } }));
    f.chrome.handle('Runtime.releaseObjectGroup', () => {});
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
      wireResults.push(value);
      return { result: { type: typeof value, value } };
    });
    f.chrome.handle('Input.insertText', (p) => {
      field[tc.editable ? 'textContent' : 'value'] =
        tc.override ?? `${String((p as { text?: string }).text ?? '')}${tc.append ?? ''}`;
    });

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'fill', ref, textFile: 'draft.txt' }],
      waitFor: 'none',
    });
    const r = reported(res);
    const actual = String(tc.editable ? field.textContent : field.value);
    assert.equal(res.isError, undefined, tc.label);
    assert.equal(r.completedSteps, 1, tc.label);
    assert.equal(JSON.stringify(r).includes(tc.text), false, `${tc.label}: no receipt echo`);
    assert.equal(
      wireResults.some(
        (v) => v && typeof v === 'object' && 'preview' in (v as Record<string, unknown>),
      ),
      false,
      `${tc.label}: checkElementValueInPage must omit preview on sensitive checks`,
    );
    assert.equal(r.stepResults[0].verified, tc.matched, tc.label);
    if (tc.password) {
      assert.equal(r.stepResults[0].valueMasked, true, tc.label);
      assert.equal(r.stepResults[0].valueLength, undefined, tc.label);
    } else {
      assert.equal(r.stepResults[0].valueLength, actual.length, tc.label);
    }
  }
});

test('ordinary MCP wrapper type/fill enforces resolved child identity to prevent prior textFile leaks and sibling writes', async (t) => {
  const secret = 'audit-draft-123';
  for (const lost of [true, false]) {
    for (const steal of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), 'scdp-l4-wrapper-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      await writeFile(join(dir, 'draft.txt'), secret, 'utf8');
      const f = await agentFixture(t, { uploadDir: dir });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const inner = f.session.addRef(
        new Element(tab.mainFrame, 601, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const outer = f.session.addRef(
        new Element(tab.mainFrame, 600, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const doc: { activeElement?: any } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const base = {
        nodeType: 1,
        isConnected: true,
        getAttribute: () => null,
        getRootNode: () => doc,
      };
      const makeInput = (type: string) =>
        Object.assign(new HTMLInputElement(), base, { tagName: 'INPUT', value: '', type });
      const field = makeInput('text');
      const sibling = makeInput('search');
      const wrapper = {
        ...base,
        tagName: 'DIV',
        children: [field, sibling] as unknown[],
        contains(n: unknown) {
          return this.children.includes(n);
        },
      };
      const nodes: Record<string, unknown> = { n600: wrapper, n601: field };
      let described = false;
      f.chrome.handle('DOM.resolveNode', (p) => ({
        object: {
          type: 'object',
          objectId: `n${String((p as { backendNodeId?: number }).backendNodeId)}`,
        },
      }));
      f.chrome.handle('Runtime.releaseObjectGroup', () => {});
      f.chrome.handle('DOM.describeNode', (p) => {
        if ((p as { objectId?: string }).objectId !== 'n601') throw new Error('unexpected node');
        described = true;
        if (steal) doc.activeElement = sibling;
        if (lost) throw new Error('temporary describe failure');
        return {
          node: {
            nodeId: 601,
            backendNodeId: 601,
            nodeType: 1,
            nodeName: 'INPUT',
            localName: 'input',
            nodeValue: '',
          },
        };
      });
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        const el = nodes[String((p as { objectId?: string }).objectId ?? '')];
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        if (fn.includes('selectContent')) {
          doc.activeElement = field;
          return {
            result: {
              type: 'object',
              value: {
                ok: true,
                mode: el === wrapper ? 'none' : 'dom',
                hadSelection: false,
                resolvedToChild: el === wrapper,
                ...(el === wrapper ? { childTarget: { tag: 'INPUT', path: [0] } } : {}),
              },
            },
          };
        }
        const value = runInNewContext(
          `(${fn}).apply(el, args)`,
          { el, args, document: doc, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement },
          { timeout: 120 },
        );
        if (value === field) return { result: { type: 'object', objectId: 'n601' } };
        return { result: { type: typeof value, value } };
      });
      f.chrome.handle('Input.insertText', (p) => {
        doc.activeElement.value += String((p as { text?: string }).text ?? '');
      });

      const first = await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'fill', ref: inner, textFile: 'draft.txt' }],
        waitFor: 'none',
      });
      assert.equal(first.isError, undefined);
      assert.equal(field.value, secret);
      assert.equal(f.session.isSensitiveElement(f.session.element(tab.id, inner)), true);

      const follow = await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'type', ref: outer, text: '!' }],
        waitFor: 'none',
      });
      const r = reported(follow);
      const evidence = `lost=${lost} steal=${steal}: ${JSON.stringify({ described, sibling: sibling.value, r })}`;
      assert.equal(described, true, evidence);
      assert.equal(sibling.value, '', evidence);
      assert.equal(JSON.stringify(r).includes(secret), false, evidence);
      if (!lost && !steal) {
        assert.equal(follow.isError, undefined, evidence);
        assert.equal(field.value, `${secret}!`, evidence);
        assert.equal(r.stepResults[0].valueRedacted, true, evidence);
        assert.equal(r.stepResults[0].valueLength, secret.length + 1, evidence);
      } else {
        assert.equal(follow.isError, true, evidence);
        assert.equal(r.completedSteps, 0, evidence);
      }
    }
  }
});

test('textFile submit:true aborts Enter on confirmed full-replace mismatch while preserving match and append submit semantics', async (t) => {
  const cases = [
    {
      label: 'fill match submits',
      step: { action: 'fill', textFile: 'draft.txt', submit: true },
      initial: '',
      override: undefined as string | undefined,
      expectEnter: true,
    },
    {
      label: 'fill mismatch aborts submit',
      step: { action: 'fill', textFile: 'draft.txt', submit: true },
      initial: '',
      override: 'dra',
      expectEnter: false,
    },
    {
      label: 'type replace:true mismatch aborts submit',
      step: { action: 'type', textFile: 'draft.txt', replace: true, submit: true },
      initial: '',
      override: 'dra',
      expectEnter: false,
    },
    {
      label: 'type append preserves submit even when full value differs from appended textFile',
      step: { action: 'type', textFile: 'draft.txt', submit: true },
      initial: 'prefix-',
      override: undefined as string | undefined,
      expectEnter: true,
    },
  ];

  for (const tc of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'scdp-m4-submit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const secret = 'draft-secret';
    await writeFile(join(dir, 'draft.txt'), secret, 'utf8');
    const f = await agentFixture(t, { uploadDir: dir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const ref = f.session.addRef(
      new Element(tab.mainFrame, 650, tab.mainFrame.generation, tab.mainFrame.session),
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
      value: tc.initial,
      getRootNode: () => doc,
      getAttribute: () => null,
      matches: () => false,
      focus() {
        doc.activeElement = this;
      },
      select() {},
    });
    doc.activeElement = field;
    const keys: string[] = [];
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n650' } }));
    f.chrome.handle('Runtime.releaseObjectGroup', () => {});
    f.chrome.handle('Input.dispatchKeyEvent', (p) => {
      if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
    });
    f.chrome.handle('Input.insertText', (p) => {
      const inserted = String((p as { text?: string }).text ?? '');
      field.value = tc.override ?? (tc.step.action === 'type' ? field.value + inserted : inserted);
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

    const res = await f.tool('browser_act', {
      tabId,
      steps: [{ ...tc.step, ref }],
      waitFor: 'none',
    });
    const r = reported(res);
    const evidence = `${tc.label}: ${JSON.stringify({ keys, r })}`;
    assert.equal(JSON.stringify(r).includes(secret), false, evidence);
    assert.equal(keys.includes('Enter'), tc.expectEnter, evidence);
    if (tc.expectEnter) {
      assert.equal(res.isError, undefined, evidence);
      assert.equal(r.stepResults[0].submitted, true, evidence);
    } else {
      assert.equal(res.isError, true, evidence);
      assert.equal(r.textWritten, true, evidence);
      assert.equal(r.verified, false, evidence);
      assert.equal(r.submitted, false, evidence);
      assert.equal(r.dispatch, 'sent', evidence);
      assert.equal(r.retryable, false, evidence);
    }
  }
});

test('dynamic proxy-textarea transition omits verified/valueLength and final Enter keyDown catches mid-cleanup or resolveNode resets', async (t) => {
  // 1. Textarea transitioning to role="code" mid-write reports valueOmitted: 'proxy-textarea' and still submits.
  for (const action of ['fill', 'type'] as const) {
    for (const mode of ['normal', 'proxy', 'transition'] as const) {
      const dir = await mkdtemp(join(tmpdir(), 'scdp-n2-proxy-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      await writeFile(join(dir, 'draft.txt'), 'draft', 'utf8');
      const f = await agentFixture(t, { uploadDir: dir });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 670, tab.mainFrame.generation, tab.mainFrame.session),
      );
      const doc: { activeElement?: unknown } = {};
      class HTMLInputElement {}
      class HTMLTextAreaElement {}
      class HTMLSelectElement {}
      const field: any = Object.assign(new HTMLTextAreaElement(), {
        isConnected: true,
        nodeType: 1,
        tagName: 'TEXTAREA',
        value: '',
        getRootNode: () => doc,
        getAttribute: (k: string) => (mode === 'proxy' && k === 'role' ? 'code' : null),
        matches: () => false,
        focus() {
          doc.activeElement = this;
        },
        select() {},
      });
      doc.activeElement = field;
      const keys: string[] = [];
      let seenProxy = false;

      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n670' } }));
      f.chrome.handle('Runtime.releaseObjectGroup', () => {});
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && typeof p.key === 'string') keys.push(p.key);
      });
      f.chrome.handle('Input.insertText', (p) => {
        field.value += String((p as { text?: string }).text ?? '');
        if (mode === 'transition') {
          field.getAttribute = (k: string) => (k === 'role' ? 'code' : null);
        }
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
        if (value && typeof value === 'object' && value.isProxy === true) seenProxy = true;
        return { result: { type: typeof value, value } };
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action,
            ref,
            textFile: 'draft.txt',
            submit: true,
            ...(action === 'type' ? { replace: true } : {}),
          },
        ],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${action} ${mode}: ${JSON.stringify({ seenProxy, keys, r })}`;
      assert.equal(res.isError, undefined, evidence);
      assert.equal(field.value, 'draft', evidence);
      assert.equal(keys.includes('Enter'), true, evidence);
      if (mode === 'transition') assert.equal(seenProxy, true, evidence);
      if (mode === 'normal') {
        assert.equal(r.stepResults[0].verified, true, evidence);
      } else {
        assert.equal(r.stepResults[0].valueOmitted, 'proxy-textarea', evidence);
        assert.equal(r.stepResults[0].verified, undefined, evidence);
        assert.equal(r.stepResults[0].valueLength, undefined, evidence);
      }
    }
  }

  // 2. Equal-length value reset during readback cleanup or submit focus resolveNode aborts Enter.
  for (const action of ['fill', 'type'] as const) {
    for (const when of ['readbackCleanup', 'submitFocus', 'none'] as const) {
      const dir = await mkdtemp(join(tmpdir(), 'scdp-n3-reset-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      await writeFile(join(dir, 'draft.txt'), 'draft', 'utf8');
      const f = await agentFixture(t, { uploadDir: dir });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const ref = f.session.addRef(
        new Element(tab.mainFrame, 671, tab.mainFrame.generation, tab.mainFrame.session),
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
      let verificationGroup: string | undefined;
      let prepared = false;
      let reset = false;
      const keys: string[] = [];

      f.chrome.handle('DOM.resolveNode', () => {
        if (when === 'submitFocus' && prepared && !reset) {
          field.value = 'reset';
          reset = true;
        }
        return { object: { type: 'object', objectId: 'n671' } };
      });
      f.chrome.handle('Runtime.releaseObjectGroup', (p) => {
        const g = (p as { objectGroup?: string }).objectGroup;
        if (when === 'readbackCleanup' && g && g === verificationGroup && !reset) {
          field.value = 'reset';
          reset = true;
        }
      });
      f.chrome.handle('Input.insertText', (p) => {
        field.value += String((p as { text?: string }).text ?? '');
      });
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && p.key === 'Enter') keys.push('Enter');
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
        if (
          value &&
          typeof value === 'object' &&
          value.matches === true &&
          value.connected === true
        ) {
          prepared = true;
          verificationGroup = (p as { objectGroup?: string }).objectGroup;
        }
        return { result: { type: typeof value, value } };
      });

      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          {
            action,
            ref,
            textFile: 'draft.txt',
            submit: true,
            ...(action === 'type' ? { replace: true } : {}),
          },
        ],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${action} ${when}: ${JSON.stringify({ reset, keys, r })}`;
      assert.equal(reset, when !== 'none', evidence);
      assert.equal(keys.includes('Enter'), when === 'none', evidence);
      assert.equal(JSON.stringify(r).includes('draft'), false, evidence);
      if (when === 'none') {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.stepResults[0].submitted, true, evidence);
        assert.equal(r.stepResults[0].verified, true, evidence);
      } else {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.dispatch, 'sent', evidence);
        assert.equal(r.retryable, false, evidence);
        assert.equal(r.textWritten, true, evidence);
        assert.equal(r.verified, false, evidence);
        assert.equal(r.submitted, false, evidence);
      }
    }
  }
});

test('plain-text readback freezes mid-write proxy transition without polluting earlier frozen normal steps', async (t) => {
  const makeTextarea = () => {
    class HTMLInputElement {}
    class HTMLTextAreaElement {
      nodeType = 1;
      isConnected = true;
      tagName = 'TEXTAREA';
      value = '';
      readOnly = false;
      disabled = false;
      isContentEditable = false;
      proxyRole = false;
      getRootNode() {
        return doc;
      }
      getAttribute(k: string) {
        return k === 'role' && this.proxyRole ? 'code' : null;
      }
      matches() {
        return false;
      }
      closest() {
        return null;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 200, bottom: 80, width: 200, height: 80 };
      }
      focus() {
        doc.activeElement = this;
      }
      select() {}
      contains(n: unknown) {
        return n === this;
      }
    }
    class HTMLSelectElement {}
    const doc: { activeElement: unknown } = { activeElement: null };
    const field = new HTMLTextAreaElement();
    doc.activeElement = field;
    const run = (fn: string, args: unknown[]) =>
      runInNewContext(
        `(${fn}).apply(el, args)`,
        {
          el: field,
          args,
          document: doc,
          getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
          HTMLInputElement,
          HTMLTextAreaElement,
          HTMLSelectElement,
        },
        { timeout: 120 },
      );
    return { field, run };
  };

  // 1. Plain fill and type(replace:true) freeze proxy state detected during post-edit readback.
  for (const action of ['fill', 'type'] as const) {
    for (const transition of [false, true]) {
      const f = await agentFixture(t);
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      const el = new Element(tab.mainFrame, 781, tab.mainFrame.generation, tab.session);
      const ref = f.session.addRef(el);
      const { field, run } = makeTextarea();
      const keys: string[] = [];
      f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n781' } }));
      f.chrome.handle('Input.insertText', (p) => {
        field.value += String((p as { text?: string }).text ?? '');
        if (transition) field.proxyRole = true;
      });
      f.chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'rawKeyDown' && p.key === 'Enter') keys.push('Enter');
      });
      f.chrome.handle('Runtime.callFunctionOn', (p) => {
        const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
        const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
          (a) => a.value,
        );
        const value = run(fn, args) as { isProxy?: boolean } | undefined;
        // Revert proxy role right after post-edit readback observes it so matchStepIndex must
        // rely on the frozen step record rather than the later live DOM state.
        if (transition && fn.includes('readPostEditControlInPage') && value?.isProxy === true) {
          field.proxyRole = false;
        }
        return { result: { type: typeof value, value } };
      });
      const res = await f.tool('browser_act', {
        tabId,
        steps: [
          { action, ref, text: 'draft', ...(action === 'type' ? { replace: true } : {}) },
          { action: 'wait', matchStepIndex: 0, stableMs: 0 },
          { action: 'press_key', key: 'Enter' },
        ],
        waitFor: 'none',
      });
      const r = reported(res);
      const evidence = `${action} transition=${transition}: ${JSON.stringify({ keys, r })}`;
      if (transition) {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.stepResults[0].valueOmitted, 'proxy-textarea', evidence);
        assert.equal('value' in r.stepResults[0], false, evidence);
        assert.equal(r.failedStepIndex, 1, evidence);
        assert.match(String(r.message), /proxy textarea/, evidence);
        assert.deepEqual(keys, [], evidence);
      } else {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(r.stepResults[0].value, 'draft', evidence);
        assert.equal(r.completedSteps, 3, evidence);
        assert.deepEqual(keys, ['Enter'], evidence);
      }
    }
  }

  // 2. Step 1 proxy edit on the same ref must not pollute step 0's frozen proxyTextarea: false.
  for (const kind of ['wait', 'expect'] as const) {
    const f = await agentFixture(t);
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    const el = new Element(tab.mainFrame, 782, tab.mainFrame.generation, tab.session);
    const ref = f.session.addRef(el);
    const { field, run } = makeTextarea();
    let writes = 0;
    let firstReadGroup: string | undefined;
    let secondReadGroup: string | undefined;
    f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'n782' } }));
    f.chrome.handle('Input.dispatchKeyEvent', () => {});
    f.chrome.handle('Input.insertText', (p) => {
      writes++;
      field.value = String((p as { text?: string }).text ?? '');
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String((p as { functionDeclaration?: string }).functionDeclaration ?? '');
      const args = ((p as { arguments?: Array<{ value?: unknown }> }).arguments ?? []).map(
        (a) => a.value,
      );
      const value = run(fn, args) as { value?: unknown; isProxy?: boolean } | undefined;
      if (fn.includes('readPostEditControlInPage')) {
        const g = (p as { objectGroup?: string }).objectGroup;
        if (writes === 1 && value?.value === 'draft') firstReadGroup = g;
        if (writes === 2 && value?.isProxy === true) secondReadGroup = g;
      }
      return { result: { type: typeof value, value } };
    });
    f.chrome.handle('Runtime.releaseObjectGroup', (p) => {
      const g = (p as { objectGroup?: string }).objectGroup;
      if (g && g === firstReadGroup) field.proxyRole = true;
      if (g && g === secondReadGroup) field.proxyRole = false;
    });
    const check = { matchStepIndex: 0, stableMs: 0 };
    const steps = [
      { action: 'fill', ref, text: 'draft' },
      { action: 'fill', ref, text: 'draft' },
    ];
    const res = await f.tool('browser_act', {
      tabId,
      steps:
        kind === 'expect'
          ? steps
          : [...steps, { action: 'wait', ...check }, { action: 'press_key', key: 'Enter' }],
      ...(kind === 'expect' ? { expect: check } : {}),
      waitFor: 'none',
    });
    const r = reported(res);
    const evidence = `${kind}: ${JSON.stringify(r)}`;
    assert.equal(res.isError, undefined, evidence);
    assert.equal(r.stepResults[0].value, 'draft', evidence);
    assert.equal(r.stepResults[1].valueOmitted, 'proxy-textarea', evidence);
    if (kind === 'expect') assert.equal(r.expectation, 'met', evidence);
    else assert.equal(r.completedSteps, 4, evidence);
  }
});

test('readTextFile strips one leading UTF-8 BOM while preserving whitespace and newlines, and browser_act hints include static examples', async (t) => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'stealthcdp-bom-hints-'));
  t.after(() => rm(uploadDir, { recursive: true, force: true }));
  await writeFile(join(uploadDir, 'bom-lf.txt'), Buffer.from('efbbbf6162630a', 'hex'));
  await writeFile(join(uploadDir, 'bom-crlf.txt'), Buffer.from('efbbbf6162630d0a', 'hex'));
  await writeFile(join(uploadDir, 'spaces.txt'), Buffer.from('20206162632020', 'hex'));
  await writeFile(join(uploadDir, 'double-bom.txt'), Buffer.from('efbbbfefbbbf616263', 'hex'));

  const f = await agentFixture(t, { uploadDir });
  assert.equal(await f.session.readTextFile('bom-lf.txt'), 'abc\n');
  assert.equal(await f.session.readTextFile('bom-crlf.txt'), 'abc\r\n');
  assert.equal(await f.session.readTextFile('spaces.txt'), '  abc  ');
  assert.equal(await f.session.readTextFile('double-bom.txt'), '\uFEFFabc');

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // 1. type + textFile missing ref
  const typeNoRef = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'type', textFile: 'spaces.txt' }],
    }),
  );
  assert.match(String(typeNoRef.message), /requires "ref"/);
  assert.match(String(typeNoRef.message), /"textFile":"body\.txt"/);
  assert.doesNotMatch(String(typeNoRef.message), /spaces\.txt/);

  // 2. ref + frame conflict
  const refFrame = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'click', ref: 'e1', frame: { name: 'secret_frame' } }],
    }),
  );
  assert.match(String(refFrame.message), /cannot specify "frameId" or "frame"/);
  assert.match(String(refFrame.message), /"frame":\{"name":"checkout"\}/);
  assert.doesNotMatch(String(refFrame.message), /secret_frame/);

  // 3. matchStepIndex combined with frame/newDocument & invalid prior reference
  const matchCombo = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'fill', ref: 'e1', text: 'x' },
        { action: 'wait', matchStepIndex: 0, frame: { name: 'secret_frame' } },
      ],
    }),
  );
  assert.match(String(matchCombo.message), /cannot be combined with other wait fields/);
  assert.match(String(matchCombo.message), /"matchStepIndex":0,"stableMs":300/);

  const matchBadPrior = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [
        { action: 'click', ref: 'e1' },
        { action: 'wait', matchStepIndex: 0 },
      ],
    }),
  );
  assert.match(String(matchBadPrior.message), /must reference an earlier "fill" or "type"/);
  assert.match(String(matchBadPrior.message), /"matchStepIndex":0,"stableMs":300/);

  // 4. newDocument without preceding non-wait step
  const newDocNoPrior = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', newDocument: true, target: { css: '#done' } }],
    }),
  );
  assert.match(String(newDocNoPrior.message), /requires at least one preceding non-wait step/);
  assert.match(String(newDocNoPrior.message), /"newDocument":true,"target":\{"css":"#done"\}/);

  // 5. unknown frameId includes frame: { name } and static example
  const badFrame = reported(await f.tool('browser_snapshot', { tabId, frameId: 'legacy_name' }));
  assert.match(String(badFrame.message), /Unknown frame/);
  assert.match(String(badFrame.message), /frame: \{ name \}/);
  assert.match(String(badFrame.message), /\{"frame":\{"name":"checkout"\}\}/);
});
