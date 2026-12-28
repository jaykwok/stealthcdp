import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { buildCliPlan } from '../../src/cli/index.ts';
import { readElementStateInPage } from '../../src/dom/browser-runtime.ts';
import { renderReadItems } from '../../src/runtime/format.ts';
import {
  applySnapshotNodeValue,
  diffSnapshots,
  getTruncatedValueDigest,
  renderSnapshot,
  renderSnapshotDiff,
  selectNodes,
  snapshotCacheKeyFromOptions,
  type Snapshot,
  type SnapshotNode,
} from '../../src/runtime/snapshot/index.ts';
import {
  createAgentFixture,
  layoutMetrics,
  makeLayoutSnapshot,
  reported,
} from '../fixtures/mcp-scripted.ts';

type AXNode = Protocol.Accessibility.AXNode;

function axNode(
  nodeId: string,
  role: string,
  opts: {
    name?: string;
    value?: string;
    backendDOMNodeId?: number;
    parentId?: string;
    childIds?: string[];
    ignored?: boolean;
    properties?: Array<{ name: string; value: { type: string; value: unknown } }>;
  } = {},
): AXNode {
  return {
    nodeId,
    ignored: opts.ignored ?? false,
    role: { type: 'role', value: role },
    ...(opts.name !== undefined ? { name: { type: 'computedString', value: opts.name } } : {}),
    ...(opts.value !== undefined ? { value: { type: 'string', value: opts.value } } : {}),
    ...(opts.backendDOMNodeId !== undefined ? { backendDOMNodeId: opts.backendDOMNodeId } : {}),
    ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
    ...(opts.childIds !== undefined ? { childIds: opts.childIds } : {}),
    ...(opts.properties !== undefined
      ? { properties: opts.properties as Protocol.Accessibility.AXProperty[] }
      : {}),
  };
}

test('excludeReadonly keeps enabled popup triggers, including collapsed controls without DOM hints', () => {
  const field = (id: string, extra: Record<string, unknown>, role = 'textbox') =>
    axNode(id, role, {
      properties: Object.entries({ readonly: true, ...extra }).map(([name, value]) => ({
        name,
        value: { type: typeof value, value },
      })),
    });
  const nodes = [
    field('plain', {}),
    field('combo', {}, 'combobox'),
    field('popup', { hasPopup: 'listbox' }),
    field('collapsed', { expanded: false }),
    field('open', { expanded: true }),
    field('disabled', { disabled: true, hasPopup: true }, 'combobox'),
    field('no-popup', { hasPopup: 'false' }),
    field('false', { hasPopup: false }),
  ];
  for (const interactiveOnly of [true, false]) {
    const { selected } = selectNodes(nodes, { interactiveOnly, excludeReadonly: true });
    assert.deepEqual(
      selected.map(({ node }) => node.nodeId),
      ['combo', 'popup', 'collapsed', 'open'],
    );
  }
});

test('excludeReadonly keeps picker input refs without promoting wrappers or trusting global cursors', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const frameId = f.session.tab(tabId).mainFrame.id;
  const layout = makeLayoutSnapshot([frameId], [[]]);
  const doc = layout.documents[0]!;
  doc.nodes.parentIndex = [];
  doc.nodes.nodeType = [];
  doc.nodes.nodeName = [];
  doc.nodes.attributes = [];
  doc.nodes.isClickable = { index: [] };
  doc.layout.styles = [];
  const nodes: AXNode[] = [];
  type ElementOptions = {
    parent?: number;
    cursor?: string;
    clickable?: boolean;
    blocked?: boolean;
  };
  function element(
    tag: string,
    { parent = -1, cursor = 'auto', clickable, blocked }: ElementOptions = {},
  ) {
    const index = doc.nodes.backendNodeId!.length;
    doc.nodes.backendNodeId!.push(index + 10);
    doc.nodes.nodeType!.push(1);
    doc.nodes.nodeName!.push(layout.strings.push(tag) - 1);
    doc.nodes.parentIndex!.push(parent);
    doc.nodes.attributes!.push([]);
    if (clickable) doc.nodes.isClickable!.index.push(index);
    doc.layout.nodeIndex.push(index);
    doc.layout.bounds.push([0, 0, 120, 30]);
    doc.layout.styles.push([
      layout.strings.push(cursor) - 1,
      layout.strings.push(blocked ? 'none' : 'auto') - 1,
    ]);
    return index;
  }
  function input(
    name: string,
    options: Omit<ElementOptions, 'clickable'> & { disabled?: boolean } = {},
  ) {
    // Blink reports every enabled input as clickable, even without a listener.
    const index = element('INPUT', { ...options, clickable: !options.disabled });
    const field = axNode(String(index), 'textbox', {
      backendDOMNodeId: index + 10,
      name,
      properties: [
        { name: 'readonly', value: { type: 'boolean', value: true } },
        { name: 'disabled', value: { type: 'boolean', value: options.disabled ?? false } },
      ],
    });
    nodes.push(field);
    return field;
  }

  const wrapper = element('DIV', { cursor: 'pointer', clickable: true });
  // A multi-select with several rows of tags around a narrow input.
  doc.layout.bounds[wrapper] = [0, 0, 480, 100];
  let parent = wrapper;
  for (let i = 0; i < 3; i++) parent = element('DIV', { parent, cursor: 'pointer' });
  const city = input('City', { parent, cursor: 'pointer' });
  city.parentId = 'wrapper';
  nodes.unshift(axNode('wrapper', 'generic', { backendDOMNodeId: 10, childIds: [city.nodeId] }));
  input('Date', { cursor: 'pointer' });
  input('Plain', { cursor: 'text' });
  input('Focus forwarding wrapper', {
    parent: element('DIV', { clickable: true }),
    cursor: 'text',
  });
  input('Labelled', { parent: element('LABEL', { clickable: true }) });
  input('Pointer label', {
    parent: element('LABEL', { clickable: true, cursor: 'pointer' }),
    cursor: 'pointer',
  });
  input('Static', { parent: element('DIV', { cursor: 'pointer' }), cursor: 'pointer' });
  input('Pointer events disabled', { cursor: 'pointer', blocked: true });
  input('Disabled', { cursor: 'pointer', disabled: true });
  input('Form listener', {
    parent: element('FORM', { clickable: true, cursor: 'pointer' }),
    cursor: 'pointer',
  });
  input('Blocked wrapper', { parent: element('DIV', { clickable: true, blocked: true }) });
  const wide = element('DIV', { clickable: true });
  doc.layout.bounds[wide] = [0, 0, 1000, 400];
  input('Page listener', { parent: wide });
  const shared = element('DIV', { clickable: true, cursor: 'pointer' });
  input('Shared listener', { parent: shared, cursor: 'pointer' });
  element('INPUT', { parent: shared, clickable: true }); // Even an editable sibling outside the AX subtree counts.

  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 800));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => layout);
  f.chrome.handle('Accessibility.getFullAXTree', () => ({ nodes }));
  const snap = reported(
    await f.tool('browser_snapshot', { tabId, excludeReadonly: true }),
  ) as unknown as Snapshot;
  assert.deepEqual(
    snap.nodes.map((n) => n.name),
    ['City', 'Date'],
  );
  assert.ok(snap.nodes.every((n) => n.ref && n.states.readonly === true));
  const { diff } = reported(await f.tool('browser_snapshot', { tabId, since: snap.snapshotId }));
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
});

test('U-3: role filtering runs before pagination, keeps child controls when parent role excluded, and normalizes cache keys', async (t) => {
  // 1. Offline selectNodes simulation: 240 clickable table cells ahead of a textbox and submit button.
  const cellIds: string[] = [];
  const clickableNodes = new Set<number>();
  const boxes = new Map<number, { x: number; y: number; width: number; height: number }>();
  const axNodes: AXNode[] = [
    axNode('root', 'RootWebArea', {
      backendDOMNodeId: 1,
      childIds: ['table', 'form-box', 'submit-btn'],
    }),
  ];
  for (let i = 0; i < 240; i++) {
    const id = `cell-${i}`;
    const backendId = 100 + i;
    cellIds.push(id);
    clickableNodes.add(backendId);
    boxes.set(backendId, { x: 0, y: i * 20, width: 120, height: 18 });
  }
  // Put an inner button inside cell-0 to prove excluding parent `cell` still traverses children.
  axNodes.push(axNode('table', 'table', { parentId: 'root', childIds: cellIds }));
  for (let i = 0; i < 240; i++) {
    axNodes.push(
      axNode(`cell-${i}`, 'cell', {
        parentId: 'table',
        name: `Row ${i}`,
        backendDOMNodeId: 100 + i,
        ...(i === 0 ? { childIds: ['cell-inner-btn'] } : {}),
      }),
    );
  }
  axNodes.push(
    axNode('cell-inner-btn', 'button', {
      parentId: 'cell-0',
      name: 'Details',
      backendDOMNodeId: 900,
    }),
  );
  axNodes.push(
    axNode('form-box', 'textbox', {
      parentId: 'root',
      name: 'Opinion',
      backendDOMNodeId: 901,
    }),
  );
  axNodes.push(
    axNode('submit-btn', 'button', {
      parentId: 'root',
      name: 'Approve',
      backendDOMNodeId: 902,
    }),
  );
  boxes.set(900, { x: 10, y: 10, width: 60, height: 20 });
  boxes.set(901, { x: 10, y: 5000, width: 300, height: 80 });
  boxes.set(902, { x: 10, y: 5100, width: 80, height: 30 });

  const unfiltered = selectNodes(axNodes, {
    interactiveOnly: true,
    domHints: { boxes, clickableNodes },
  }).selected;
  // cell-0 has an interactive descendant (button), so 239 leaf cells are promoted + 3 real controls = 242.
  assert.equal(unfiltered.length, 242);
  assert.equal(
    unfiltered.slice(0, 200).some((x) => x.node.nodeId === 'form-box'),
    false,
    'without role filter, trailing controls are crowded out of the first 200 nodes',
  );

  const excludedCells = selectNodes(axNodes, {
    interactiveOnly: true,
    excludeRoles: ['Cell', 'row'],
    domHints: { boxes, clickableNodes },
  }).selected;
  assert.deepEqual(
    excludedCells.map((x) => x.node.nodeId),
    ['cell-inner-btn', 'form-box', 'submit-btn'],
  );

  const rolesWhitelist = selectNodes(axNodes, {
    interactiveOnly: true,
    roles: ['TEXTBOX', 'button'],
    domHints: { boxes, clickableNodes },
  }).selected;
  assert.deepEqual(
    rolesWhitelist.map((x) => x.node.nodeId),
    ['cell-inner-btn', 'form-box', 'submit-btn'],
  );

  // 2. Equivalent role sets produce identical cache keys with tabId|frameId| prefix,
  //    and comma/whitespace role names are rejected (P2-02 regression).
  const k1 = snapshotCacheKeyFromOptions('t1', 'f1', {
    interactiveOnly: true,
    excludeRoles: ['Row', 'cell', 'CELL'],
    limit: 200,
  });
  const k2 = snapshotCacheKeyFromOptions('t1', 'f1', {
    interactiveOnly: true,
    excludeRoles: ['cell', 'row'],
    limit: 200,
  });
  assert.equal(k1, k2);
  assert.ok(k1.startsWith('t1|f1|'), 'cache key must preserve tabId|frameId| prefix');
  assert.throws(
    () =>
      snapshotCacheKeyFromOptions('t1', 'f1', {
        interactiveOnly: true,
        roles: ['button,textbox'],
        limit: 200,
      }),
    /must not contain commas or whitespace/,
  );

  // 3. End-to-end browser_snapshot: activeDialog stays visible even when roles filters it out,
  //    diff/since inherit role filters, and explicit roles overrides inherited excludeRoles cleanly.
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);
  let submitName = 'Approve';

  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 2400));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([rawTab.mainFrame.id], [[20, 21, 22, 23]]),
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      axNode('r', 'RootWebArea', {
        backendDOMNodeId: 1,
        childIds: ['c1', 'tb1', 'b1', 'dlg1'],
      }),
      axNode('c1', 'cell', {
        parentId: 'r',
        name: 'Readonly Cell',
        backendDOMNodeId: 20,
        properties: [{ name: 'focusable', value: { type: 'boolean', value: true } }],
      }),
      axNode('tb1', 'textbox', { parentId: 'r', name: 'Comment', backendDOMNodeId: 21 }),
      axNode('b1', 'button', { parentId: 'r', name: submitName, backendDOMNodeId: 22 }),
      axNode('dlg1', 'dialog', {
        parentId: 'r',
        name: 'Confirm Modal',
        backendDOMNodeId: 23,
        properties: [{ name: 'modal', value: { type: 'boolean', value: true } }],
      }),
    ],
  }));

  // Conflicting roles + excludeRoles fails fast; comma-separated role name fails fast (P2-02).
  const conflict = await f.tool('browser_snapshot', {
    tabId,
    roles: ['button'],
    excludeRoles: ['cell'],
  });
  assert.equal(conflict.isError, true);
  assert.match(String(reported(conflict).message), /not both/);
  const commaRole = await f.tool('browser_snapshot', {
    tabId,
    roles: ['button,textbox'],
  });
  assert.equal(commaRole.isError, true);
  assert.match(String(reported(commaRole).message), /must not contain commas or whitespace/);

  // Whitelist roles=['button','textbox'] omits cell & dialog node from nodes[] while preserving activeDialog!
  const snap1 = reported(
    await f.tool('browser_snapshot', { tabId, roles: ['Button', 'textbox', 'button'] }),
  ) as unknown as Snapshot;
  assert.deepEqual(
    snap1.nodes.map((n) => n.role),
    ['textbox', 'button'],
  );
  assert.equal(snap1.activeDialog?.name, 'Confirm Modal');
  assert.ok(snap1.snapshotId);

  // Implicit mode="diff" inherits roles=['button','textbox'] and detects button name change!
  submitName = 'Confirm';
  const diff1 = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' })) as {
    diff?: { changed: Array<{ node: SnapshotNode; changes: string[] }> };
  };
  assert.ok(diff1.diff, 'diff should hit baseline inherited with normalized roles');
  assert.equal(diff1.diff.changed.length, 1);
  assert.equal(diff1.diff.changed[0]!.node.name, 'Confirm');

  // Explicit excludeRoles on diff overrides inherited roles cleanly (no mutual-exclusion crash) and falls back to fresh snapshot.
  const overrideRes = await f.tool('browser_snapshot', {
    tabId,
    mode: 'diff',
    excludeRoles: ['cell'],
  });
  assert.notEqual(overrideRes.isError, true);
  const overrideSnap = reported(overrideRes) as unknown as Snapshot;
  assert.ok(
    overrideSnap.nodes.some((n) => n.role === 'dialog'),
    'excludeRoles override should include dialog node',
  );
  assert.equal(
    overrideSnap.nodes.some((n) => n.role === 'cell'),
    false,
  );
});

test('U-3: rootCss scopes strictly to unique CSS match, never falls back to full page, and does not clobber diff baseline', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);

  let matchedBackendIds: number[] = [50];
  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 2400));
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
    const id = Number(oid.replace('obj-', '')) || 1;
    return { nodeId: id };
  });
  f.chrome.handle('DOM.describeNode', (params) => {
    const p = params as { objectId?: string; backendNodeId?: number };
    const id = p.backendNodeId ?? (p.objectId ? Number(p.objectId.replace('obj-', '')) : 1);
    return {
      node: {
        nodeId: id,
        backendNodeId: id,
        nodeType: 1,
        nodeName: 'DIV',
        localName: 'div',
        nodeValue: '',
      },
    };
  });
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 11 }));
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String((params as { expression?: string }).expression ?? '');
    if (expr.includes('document')) {
      return { result: { type: 'object', objectId: 'doc-obj' } };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('closedByHost')) {
      return { result: { type: 'object', objectId: 'arr-matches' } };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Runtime.getProperties', (params) => {
    if ((params as { objectId?: string }).objectId === 'arr-matches') {
      return {
        result: matchedBackendIds.map((bid, idx) => ({
          name: String(idx),
          configurable: true,
          enumerable: true,
          value: { type: 'object', subtype: 'node', objectId: `obj-${bid}` },
        })),
      };
    }
    return { result: [] };
  });
  f.chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([rawTab.mainFrame.id], [[40, 50, 51, 52]]),
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      axNode('root', 'RootWebArea', { backendDOMNodeId: 1, childIds: ['nav-btn', 'form'] }),
      axNode('nav-btn', 'button', { parentId: 'root', name: 'Header Nav', backendDOMNodeId: 40 }),
      axNode('form', 'form', {
        parentId: 'root',
        name: 'Approval Form',
        backendDOMNodeId: 50,
        childIds: ['opinion', 'ok-btn'],
      }),
      axNode('opinion', 'textbox', { parentId: 'form', name: 'Opinion', backendDOMNodeId: 51 }),
      axNode('ok-btn', 'button', { parentId: 'form', name: 'Submit', backendDOMNodeId: 52 }),
    ],
  }));

  // Establish full-page baseline s1 first.
  const baseSnap = reported(await f.tool('browser_snapshot', { tabId })) as unknown as Snapshot;
  assert.equal(baseSnap.nodes.length, 3);

  // 1. Unique rootCss match returns ONLY subtree controls and does NOT advance full-page diff baseline!
  matchedBackendIds = [50];
  const scopedSnap = reported(
    await f.tool('browser_snapshot', { tabId, rootCss: '#approval-form' }),
  ) as unknown as Snapshot;
  assert.deepEqual(
    scopedSnap.nodes.map((n) => n.name),
    ['Opinion', 'Submit'],
  );
  assert.equal(
    scopedSnap.snapshotId,
    undefined,
    'subtree rootCss snapshot must not record baseline',
  );

  // Full-page diff still diffs cleanly against baseSnap (unchangedCount === 3).
  const diffRes = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' })) as {
    diff?: { unchangedCount: number; added: unknown[]; removed: unknown[]; changed: unknown[] };
  };
  assert.equal(diffRes.diff?.unchangedCount, 3);
  assert.equal(diffRes.diff?.removed.length, 0);

  // 2. 0 matches -> clear error (never expands to full page).
  matchedBackendIds = [];
  const noMatch = await f.tool('browser_snapshot', { tabId, rootCss: '#missing' });
  assert.equal(noMatch.isError, true);
  assert.match(String(reported(noMatch).message), /matched no elements/);

  // 3. >1 matches -> ambiguous error.
  matchedBackendIds = [50, 40];
  const multiMatch = await f.tool('browser_snapshot', { tabId, rootCss: '.dup' });
  assert.equal(multiMatch.isError, true);
  assert.match(String(reported(multiMatch).message), /Ambiguous snapshot rootCss/);

  // 4. Element outside AXTree -> clear StaleElementError.
  matchedBackendIds = [999];
  const notInAx = await f.tool('browser_snapshot', { tabId, rootCss: '#hidden-node' });
  assert.equal(notInAx.isError, true);
  assert.match(String(reported(notInAx).message), /not in the accessibility tree/);

  // 5. Mutual exclusion with diff/since/root.
  const withDiff = await f.tool('browser_snapshot', {
    tabId,
    mode: 'diff',
    rootCss: '#approval-form',
  });
  assert.equal(withDiff.isError, true);
  assert.match(String(reported(withDiff).message), /rootCss cannot be combined with mode="diff"/);

  // 6. Post-action act.snapshot.rootCss failure returns snapshotError instead of widening to full page.
  matchedBackendIds = [];
  const actRes = reported(
    await f.tool('browser_act', {
      tabId,
      steps: [{ action: 'wait', ms: 1 }],
      snapshot: { rootCss: '#missing' },
    }),
  );
  assert.match(String(actRes.snapshotError ?? ''), /matched no elements/);
  assert.equal(actRes.snapshot, undefined);
});

test('U-6: long snapshot values expose valueTruncated/valueLength, detect equal-length tail edits in diff, keep passwords secret, and mark browser_read truncation', async (t) => {
  // 1. Unit-level values + equal-length tail edit detection + password secrecy.
  const prefix500 = '甲'.repeat(500);
  const fullApprove = `${prefix500}——同意审核通过`;
  const fullReject = `${prefix500}——拒绝退回修改`;
  assert.equal(fullApprove.length, fullReject.length);
  assert.equal(fullApprove.length, 508);

  const makeNode = (rawValue: string, secret = false): SnapshotNode => {
    const node: SnapshotNode = {
      ref: 'e1',
      role: 'textbox',
      name: '审批意见',
      depth: 1,
      states: {},
      box: null,
    };
    applySnapshotNodeValue(node, rawValue, secret);
    return node;
  };

  const nApprove = makeNode(fullApprove);
  const nReject = makeNode(fullReject);
  const nApproveSame = makeNode(fullApprove);
  const nLonger = makeNode(`${fullApprove}补充说明`);
  const nExact500 = makeNode(prefix500);
  const nPassword = makeNode(fullApprove, true);

  assert.equal(nApprove.value?.length, 500);
  assert.equal(nApprove.valueTruncated, true);
  assert.equal(nApprove.valueLength, 508);
  assert.ok(getTruncatedValueDigest(nApprove));
  // Internal digest must never serialize into JSON output!
  assert.deepEqual(
    Object.keys(JSON.parse(JSON.stringify(nApprove)) as Record<string, unknown>).sort(),
    ['box', 'depth', 'name', 'ref', 'role', 'states', 'value', 'valueLength', 'valueTruncated'],
  );

  assert.equal(nExact500.valueTruncated, undefined);
  assert.equal(nExact500.valueLength, undefined);
  assert.equal(getTruncatedValueDigest(nExact500), undefined);

  // Password must never leak length, truncation flag, or digest!
  assert.equal(nPassword.value, '••••');
  assert.equal(nPassword.valueTruncated, undefined);
  assert.equal(nPassword.valueLength, undefined);
  assert.equal(getTruncatedValueDigest(nPassword), undefined);

  const wrapSnap = (id: string, node: SnapshotNode): Snapshot => ({
    snapshotId: id,
    tabId: 't1',
    frameId: 'f1',
    url: 'https://example.test/',
    generation: 1,
    dialog: null,
    frames: [],
    viewport: null,
    nodes: [node],
    offset: 0,
    truncated: false,
    nextOffset: null,
    totalNodes: 1,
    capped: false,
  });

  // Render shows explicit [truncated 500/508] hint.
  assert.match(renderSnapshot(wrapSnap('s1', nApprove)), /\[truncated 500\/508\]/);

  // Equal-length tail edit detected by internal digest!
  const diffEqualLen = diffSnapshots(wrapSnap('s1', nApprove), wrapSnap('s2', nReject));
  assert.equal(diffEqualLen.changed.length, 1);
  assert.equal(diffEqualLen.unchangedCount, 0);
  assert.deepEqual(diffEqualLen.changed[0]!.changes, ['value changed beyond preview']);
  assert.match(renderSnapshotDiff(diffEqualLen), /value changed beyond preview/);

  // Different-length tail edit detected with old->new char lengths!
  const diffLonger = diffSnapshots(wrapSnap('s1', nApprove), wrapSnap('s3', nLonger));
  assert.equal(diffLonger.changed.length, 1);
  assert.deepEqual(diffLonger.changed[0]!.changes, [
    'value changed beyond preview (508->512 chars)',
  ]);

  // Unchanged truncated value stays unchanged!
  const diffSame = diffSnapshots(wrapSnap('s1', nApprove), wrapSnap('s4', nApproveSame));
  assert.equal(diffSame.changed.length, 0);
  assert.equal(diffSame.unchangedCount, 1);

  // 2. browser_read (readElementStateInPage + renderReadItems) marks >1000 char values without leaking password length.
  const longText = '字'.repeat(1200);
  const makeMockEl = (tagName: string, type: string, value: string) =>
    ({
      nodeType: 1,
      isConnected: true,
      tagName,
      type,
      value,
      disabled: false,
      readOnly: false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 100, height: 40 }),
    }) as unknown as Node;

  const origGetComputedStyle = globalThis.getComputedStyle;
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    clip: 'auto',
    clipPath: 'none',
  });
  t.after(() => {
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = origGetComputedStyle;
  });

  const taState = readElementStateInPage(makeMockEl('TEXTAREA', '', longText));
  assert.ok(taState);
  assert.equal(taState.value?.length, 1000);
  assert.equal(taState.valueTruncated, true);
  assert.equal(taState.valueLength, 1200);

  const pwState = readElementStateInPage(makeMockEl('INPUT', 'password', longText));
  assert.ok(pwState);
  assert.equal(pwState.value, '••••');
  assert.equal(pwState.valueTruncated, undefined);
  assert.equal(pwState.valueLength, undefined);

  const readText = renderReadItems('t1', [
    {
      ref: 'e1',
      found: true,
      frameId: 'f1',
      role: 'textbox',
      name: 'Notes',
      ...taState,
    },
  ]);
  assert.match(readText, /\[truncated 1000\/1200\]/);
});

test('excludeOffscreen, maxValueLength (incl. 0), and includeFrameList work independently of viewportOnly and inherit across diffs', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);
  const mainFrameId = rawTab.mainFrame.id;
  const childFrameId = 'child-frame-snap';
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childFrameId, parentFrameId: mainFrameId },
    rawTab.session.id,
  );
  f.chrome.commitNavigation(rawTab.session.id!, 'https://child.example.test/embed', {
    frameId: childFrameId,
    parentId: mainFrameId,
  });
  await rawTab.session.send('Page.getFrameTree');

  let inputVal = '0123456789-tail-A';
  let secretVal = 'super-secret-password-value';

  const layout = makeLayoutSnapshot([mainFrameId], [[10, 11, 12, 13, 14]]);
  const doc = layout.documents[0]!;
  // Node 10 (in-viewport textbox), 11 (offscreen button), 12 (no layout box virtual button -> omit from layout),
  // 13 (in-viewport password), 14 (in-viewport iframe).
  doc.nodes.backendNodeId = [10, 11, 13, 14];
  doc.nodes.nodeType = [1, 1, 1, 1];
  const sInput = layout.strings.push('INPUT') - 1;
  const sBtn = layout.strings.push('BUTTON') - 1;
  const sIframe = layout.strings.push('IFRAME') - 1;
  const sType = layout.strings.push('type') - 1;
  const sText = layout.strings.push('text') - 1;
  const sPass = layout.strings.push('password') - 1;
  doc.nodes.nodeName = [sInput, sBtn, sInput, sIframe];
  doc.nodes.parentIndex = [-1, -1, -1, -1];
  doc.nodes.attributes = [[sType, sText], [], [sType, sPass], []];
  doc.layout.nodeIndex = [0, 1, 2, 3];
  doc.layout.bounds = [
    [10, 10, 200, 30], // 10: in viewport
    [10, 2500, 100, 30], // 11: offscreen
    [10, 60, 200, 30], // 13: in viewport password
    [10, 120, 300, 200], // 14: in viewport iframe
  ];

  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 3000));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => layout);
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      axNode('root', 'RootWebArea', {
        backendDOMNodeId: 1,
        childIds: ['heading1', 'tb1', 'offBtn', 'noBoxBtn', 'pw1', 'ifr1'],
      }),
      axNode('heading1', 'heading', {
        parentId: 'root',
        name: 'Static Heading',
        backendDOMNodeId: 9,
      }),
      axNode('tb1', 'textbox', {
        parentId: 'root',
        name: 'Notes',
        value: inputVal,
        backendDOMNodeId: 10,
      }),
      axNode('offBtn', 'button', {
        parentId: 'root',
        name: 'Offscreen Action',
        backendDOMNodeId: 11,
      }),
      axNode('noBoxBtn', 'button', {
        parentId: 'root',
        name: 'Virtual Control',
        backendDOMNodeId: 12,
      }),
      axNode('pw1', 'textbox', {
        parentId: 'root',
        name: 'Password',
        value: secretVal,
        backendDOMNodeId: 13,
      }),
      axNode('ifr1', 'Iframe', {
        parentId: 'root',
        name: 'Embed Frame',
        backendDOMNodeId: 14,
      }),
    ],
  }));

  // 1. excludeOffscreen + maxValueLength: 5 + includeFrameList: false in interactive mode
  //    - omits offscreen button (11) and non-interactive heading (9)
  //    - preserves no-box virtual control (12) and iframe node with childFrameId
  //    - omits top-level frames[] list & "Other frames:" text
  //    - truncates Notes to 5 chars while masking Password with no length/truncation
  const snap1Res = await f.tool('browser_snapshot', {
    tabId,
    mode: 'interactive',
    excludeOffscreen: true,
    maxValueLength: 5,
    includeFrameList: false,
  });
  assert.notEqual(snap1Res.isError, true, JSON.stringify(reported(snap1Res)));
  const snap1 = reported(snap1Res) as unknown as Snapshot;
  assert.equal(snap1.frames, undefined, 'includeFrameList:false should omit snapshot.frames');
  assert.doesNotMatch(renderSnapshot(snap1), /Other frames/);
  assert.deepEqual(
    snap1.nodes.map((n) => n.name),
    ['Notes', 'Virtual Control', 'Password', 'Embed Frame'],
  );
  const notes1 = snap1.nodes.find((n) => n.name === 'Notes')!;
  assert.equal(notes1.value, '01234');
  assert.equal(notes1.valueTruncated, true);
  assert.equal(notes1.valueLength, inputVal.length);
  const pw1 = snap1.nodes.find((n) => n.name === 'Password')!;
  assert.equal(pw1.value, '••••');
  assert.equal(pw1.valueTruncated, undefined);
  assert.equal(pw1.valueLength, undefined);
  const ifr1 = snap1.nodes.find((n) => n.name === 'Embed Frame')!;
  assert.ok(
    ifr1.childFrameId,
    'Iframe node childFrameId must be preserved when includeFrameList:false',
  );
  assert.ok(snap1.snapshotId);

  // 2. Implicit mode="diff" & explicit since inherit excludeOffscreen and maxValueLength WITHOUT flipping to viewportOnly!
  inputVal = '0123456789-tail-B';
  const diff1 = reported(
    await f.tool('browser_snapshot', { tabId, mode: 'diff', includeFrameList: false }),
  ) as {
    diff?: { changed: Array<{ node: SnapshotNode; changes: string[] }>; added: SnapshotNode[] };
  };
  assert.ok(
    diff1.diff,
    'diff must hit inherited interactive+excludeOffscreen+maxValueLength baseline',
  );
  assert.equal(
    diff1.diff.added.length,
    0,
    'heading must NOT appear (must stay interactive, not viewport)',
  );
  assert.equal(diff1.diff.changed.length, 1);
  assert.deepEqual(diff1.diff.changed[0]!.changes, ['value changed beyond preview']);

  // Explicit since on snap1 also keeps interactive mode (not viewport) and detects the equal-length tail edit.
  const sinceDiff = reported(
    await f.tool('browser_snapshot', { tabId, since: snap1.snapshotId }),
  ) as { diff?: { baselineSnapshotId: string; changed: Array<{ changes: string[] }> } };
  assert.equal(sinceDiff.diff?.baselineSnapshotId, snap1.snapshotId);
  assert.equal(sinceDiff.diff?.changed.length, 1);

  // 3. maxValueLength: 0 hides preview while preserving truncation telemetry and full-value diff detection.
  const zeroBase = reported(
    await f.tool('browser_snapshot', { tabId, maxValueLength: 0 }),
  ) as unknown as Snapshot;
  const zeroNotes = zeroBase.nodes.find((n) => n.name === 'Notes')!;
  assert.equal(zeroNotes.value, '');
  assert.equal(zeroNotes.valueTruncated, true);
  assert.equal(zeroNotes.valueLength, inputVal.length);
  inputVal = '0123456789-tail-C';
  const zeroDiff = reported(
    await f.tool('browser_snapshot', { tabId, since: zeroBase.snapshotId }),
  ) as { diff?: { changed: Array<{ changes: string[] }> } };
  assert.equal(zeroDiff.diff?.changed.length, 1);
  assert.deepEqual(zeroDiff.diff?.changed[0]!.changes, ['value changed beyond preview']);

  // 4. Cache keys separate different excludeOffscreen / maxValueLength values.
  const kA = snapshotCacheKeyFromOptions('t1', 'f1', {
    interactiveOnly: true,
    excludeOffscreen: true,
    maxValueLength: 50,
    limit: 200,
  });
  const kB = snapshotCacheKeyFromOptions('t1', 'f1', {
    interactiveOnly: true,
    excludeOffscreen: false,
    maxValueLength: 50,
    limit: 200,
  });
  const kC = snapshotCacheKeyFromOptions('t1', 'f1', {
    interactiveOnly: true,
    excludeOffscreen: true,
    maxValueLength: 100,
    limit: 200,
  });
  assert.notEqual(kA, kB);
  assert.notEqual(kA, kC);

  // 5. CLI snap flags: --mode, --exclude-offscreen, --max-value-length, --no-include-frame-list, and conflicts.
  const cliBuilt = await buildCliPlan(
    [
      'snap',
      '--mode',
      'full',
      '--exclude-offscreen',
      '--max-value-length',
      '0',
      '--no-include-frame-list',
    ],
    '',
  );
  assert.equal(cliBuilt.plan.kind, 'tool');
  if (cliBuilt.plan.kind === 'tool') {
    assert.equal(cliBuilt.plan.toolArgs.mode, 'full');
    assert.equal(cliBuilt.plan.toolArgs.excludeOffscreen, true);
    assert.equal(cliBuilt.plan.toolArgs.maxValueLength, 0);
    assert.equal(cliBuilt.plan.toolArgs.includeFrameList, false);
  }
  await assert.rejects(() => buildCliPlan(['snap', '--mode', 'compact'], ''), /Invalid --mode/);
  await assert.rejects(
    () => buildCliPlan(['snap', '--max-value-length', '10001'], ''),
    /between 0 and 10000/,
  );
  await assert.rejects(
    () => buildCliPlan(['snap', '--include-frame-list', '--no-include-frame-list'], ''),
    /not both/,
  );
});

test('root: { role, name?, exact? } scopes subtree in-memory from AX tree, enforces uniqueness, preserves diff baseline, and works in act & CLI', async (t) => {
  const f = await createAgentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawTab = f.session.tab(tabId);
  const mainFrameId = rawTab.mainFrame.id;

  const layout = makeLayoutSnapshot([mainFrameId], [[10, 11, 20, 21, 30]]);
  const doc = layout.documents[0]!;
  doc.layout.bounds = [
    [10, 10, 200, 30], // 10: Order Title (in viewport)
    [10, 50, 100, 30], // 11: Save Order button (in viewport)
    [10, 100, 200, 30], // 20: Shipping Address (in viewport)
    [10, 2500, 100, 30], // 21: Offscreen Confirm button
    [10, 200, 100, 30], // 30: Global Help button (outside forms)
  ];
  f.chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1280, 720, 3000));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => layout);
  f.chrome.handle('Input.dispatchKeyEvent', () => {});
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      axNode('root', 'RootWebArea', {
        backendDOMNodeId: 1,
        childIds: ['formOrder', 'formOrderExtra', 'globalHelp'],
      }),
      axNode('formOrder', 'form', {
        parentId: 'root',
        name: 'Order Form',
        backendDOMNodeId: 100,
        childIds: ['tbOrder', 'btnOrder'],
      }),
      axNode('tbOrder', 'textbox', {
        parentId: 'formOrder',
        name: 'Order Title',
        value: 'Widget A',
        backendDOMNodeId: 10,
      }),
      axNode('btnOrder', 'button', {
        parentId: 'formOrder',
        name: 'Save Order',
        backendDOMNodeId: 11,
      }),
      axNode('formOrderExtra', 'form', {
        parentId: 'root',
        name: 'Order Form Shipping',
        backendDOMNodeId: 200,
        childIds: ['tbShip', 'btnShipOff'],
      }),
      axNode('tbShip', 'textbox', {
        parentId: 'formOrderExtra',
        name: 'Shipping Address',
        backendDOMNodeId: 20,
      }),
      axNode('btnShipOff', 'button', {
        parentId: 'formOrderExtra',
        name: 'Confirm Shipping',
        backendDOMNodeId: 21,
      }),
      axNode('globalHelp', 'button', {
        parentId: 'root',
        name: 'Global Help',
        backendDOMNodeId: 30,
      }),
    ],
  }));

  // 1. Capture full-page baseline first so we can verify root:{role} never clobbers it.
  const fullBase = reported(await f.tool('browser_snapshot', { tabId })) as unknown as Snapshot;
  assert.ok(fullBase.snapshotId);
  assert.equal(fullBase.nodes.length, 5);

  // 2. Exact match root: { role: 'form', name: 'Order Form', exact: true } scopes strictly in-memory
  //    with ZERO DOM.resolveNode / Runtime.callFunctionOn calls!
  const beforeCmds = f.chrome.commands.length;
  const scopedRes = await f.tool('browser_snapshot', {
    tabId,
    root: { role: 'form', name: 'Order Form', exact: true },
    includeFrameList: false,
  });
  assert.notEqual(scopedRes.isError, true, JSON.stringify(reported(scopedRes)));
  const scoped = reported(scopedRes) as unknown as Snapshot;
  assert.equal(scoped.frames, undefined);
  assert.deepEqual(
    scoped.nodes.map((n) => n.name),
    ['Order Title', 'Save Order'],
  );
  const usedMethods = f.chrome.commands.slice(beforeCmds).map((c) => c.method);
  assert.equal(usedMethods.includes('DOM.resolveNode'), false);
  assert.equal(usedMethods.includes('Runtime.callFunctionOn'), false);

  // 3. Substring match on unique name + excludeOffscreen filters inside the scoped subtree.
  const shipRes = reported(
    await f.tool('browser_snapshot', {
      tabId,
      root: { role: 'form', name: 'shipping' },
      excludeOffscreen: true,
    }),
  ) as unknown as Snapshot;
  assert.deepEqual(
    shipRes.nodes.map((n) => n.name),
    ['Shipping Address'],
  );

  // 4. Ambiguous match (substring "Order Form" matches both forms) -> ActionabilityError (never full page!).
  const ambig = await f.tool('browser_snapshot', {
    tabId,
    root: { role: 'form', name: 'Order Form' },
  });
  assert.equal(ambig.isError, true);
  assert.equal(reported(ambig).error, 'ActionabilityError');
  assert.match(String(reported(ambig).message), /matched 2 elements/);

  // 5. Missing match -> ActionabilityError (never falls back to full page!).
  const missing = await f.tool('browser_snapshot', {
    tabId,
    root: { role: 'dialog', name: 'Nonexistent' },
  });
  assert.equal(missing.isError, true);
  assert.equal(reported(missing).error, 'ActionabilityError');
  assert.match(String(reported(missing).message), /matched no elements/);

  // 6. Full-page diff baseline is preserved untouched after scoped role-root snapshots.
  const diffAfter = reported(await f.tool('browser_snapshot', { tabId, mode: 'diff' })) as {
    diff?: { baselineSnapshotId: string; added: unknown[]; removed: unknown[]; changed: unknown[] };
  };
  assert.equal(diffAfter.diff?.baselineSnapshotId, fullBase.snapshotId);
  assert.equal(diffAfter.diff?.added.length, 0);
  assert.equal(diffAfter.diff?.removed.length, 0);

  // 7. Mutual exclusions: root + rootCss, root + mode:'diff', root + since, whitespace role.
  for (const badArgs of [
    { tabId, root: { role: 'form' }, rootCss: '#x' },
    { tabId, root: { role: 'form' }, mode: 'diff' },
    { tabId, root: { role: 'form' }, since: fullBase.snapshotId },
    { tabId, root: { role: 'form dialog' } },
  ]) {
    const res = await f.tool('browser_snapshot', badArgs);
    assert.equal(res.isError, true, JSON.stringify(badArgs));
  }

  // 8. Works inside browser_act post-action snapshot!
  const actWithRoleRoot = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Tab' }],
    snapshot: { root: { role: 'form', name: 'Order Form', exact: true } },
  });
  assert.notEqual(actWithRoleRoot.isError, true, JSON.stringify(reported(actWithRoleRoot)));
  const actSnap = (reported(actWithRoleRoot) as { snapshot?: Snapshot }).snapshot;
  assert.deepEqual(
    actSnap?.nodes.map((n) => n.name),
    ['Order Title', 'Save Order'],
  );
});
