import { test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { Connection } from '../../src/protocol/connection.ts';
import { Frame, FrameManager } from '../../src/page/frames.ts';
import type { Tab } from '../../src/page/tab.ts';
import { TimeoutError } from '../../src/errors.ts';
import type { Transport } from '../../src/transport/transport.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

// A renderer that answers only the listed methods; everything else stalls until the
// connection deadline (deliberately far beyond the caller's own budget).
function stalled(answers: Record<string, unknown> = {}) {
  const sent: string[] = [];
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const transport: Transport = {
    send(message) {
      const { id, method, params, sessionId } = JSON.parse(message);
      sent.push(method);
      calls.push({ method, params });
      if (method in answers) {
        const entry = answers[method];
        const result = typeof entry === 'function' ? entry(params) : entry;
        queueMicrotask(() => transport.onmessage?.(JSON.stringify({ id, sessionId, result })));
      }
    },
    close() {},
  };
  const connection = new Connection(transport, { timeout: 5_000 });
  const session = connection.session('page');
  const manager = new FrameManager({} as Tab, session);
  const frame = new Frame(manager, 'root', session);
  manager.frames.set(frame.id, frame);
  manager.mainFrame = frame;
  return { connection, manager, frame, sent, calls };
}

test('waitForSelector timeout bounds the execution-context lookup', async () => {
  const { connection, manager, frame, sent } = stalled();
  try {
    const started = performance.now();
    await expect(frame.waitForSelector('#missing', { timeout: 50 })).rejects.toThrow(TimeoutError);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(sent).toContain('Page.createIsolatedWorld');
  } finally {
    manager.dispose();
    await connection.close();
  }
});

test('an abort signal ends a query stalled inside a DOM request', async () => {
  const { connection, manager, frame, sent } = stalled({
    'Page.createIsolatedWorld': { executionContextId: 7 },
    'Runtime.callFunctionOn': { result: { type: 'object', objectId: 'doc-1' } },
  });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('caller cancelled')), 30);
    const started = performance.now();
    await expect(
      frame.waitForSelector('#missing', { timeout: 4_000, signal: controller.signal }),
    ).rejects.toThrow('caller cancelled');
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(sent).toContain('DOM.describeNode');
  } finally {
    manager.dispose();
    await connection.close();
  }
});

test('later query steps get only the remaining budget', async () => {
  const { connection, manager, frame, sent } = stalled({
    'Page.createIsolatedWorld': { executionContextId: 7 },
    'Runtime.callFunctionOn': { result: { type: 'object', objectId: 'doc-1' } },
  });
  try {
    const started = performance.now();
    await expect(frame.queryAll('#missing', { timeout: 80 })).rejects.toThrow(TimeoutError);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(sent).toContain('DOM.describeNode');
    // Object cleanup is still attempted, on its own deadline.
    expect(sent).toContain('Runtime.releaseObjectGroup');
  } finally {
    manager.dispose();
    await connection.close();
  }
});

const makeNode = (backendNodeId: number, nodeType: number, extra: object = {}) => ({
  nodeId: backendNodeId,
  backendNodeId,
  nodeType,
  nodeName: '',
  localName: '',
  nodeValue: '',
  ...extra,
});

const isDocLookup = (params?: { functionDeclaration?: string }) =>
  Boolean(params?.functionDeclaration?.includes('document.documentElement||document'));

test('closed shadow roots found by one DOM scan serve later queries until the DOM changes', async () => {
  const document = makeNode(1, 9, {
    frameId: 'root',
    children: [makeNode(2, 1, { shadowRoots: [makeNode(3, 11, { shadowRootType: 'closed' })] })],
  });
  let matched = true;
  const { connection, manager, frame, sent, calls } = stalled({
    'Page.createIsolatedWorld': { executionContextId: 7 },
    'DOM.describeNode': (params: { pierce?: boolean }) => ({
      node: params?.pierce ? document : makeNode(10, 1),
    }),
    'DOM.resolveNode': { object: { type: 'object', objectId: 'root' } },
    'Runtime.callFunctionOn': (params: { functionDeclaration?: string }) =>
      isDocLookup(params)
        ? { result: { type: 'object', objectId: 'doc-1' } }
        : matched
          ? { result: { type: 'object', objectId: 'matches-1' } }
          : { result: { type: 'undefined' } },
    'Runtime.getProperties': {
      result: [{ name: '0', value: { type: 'object', objectId: 'el-10' } }],
    },
    'Runtime.releaseObjectGroup': {},
  });
  const scans = () =>
    calls.filter((call) => call.method === 'DOM.describeNode' && call.params?.pierce === true)
      .length;
  try {
    expect((await frame.queryAll('#inside')).map((el) => el.backendNodeId)).toEqual([10]);
    expect((await frame.queryAll('#inside')).map((el) => el.backendNodeId)).toEqual([10]);
    expect(scans()).toBe(1);
    // Both queries resolved the cached closed shadow root alongside document.
    expect(sent.filter((method) => method === 'DOM.resolveNode').length).toBe(2);
    connection.transport.onmessage?.(
      JSON.stringify({
        method: 'DOM.childNodeInserted',
        params: { parentNodeId: 1, previousNodeId: 2, node: makeNode(4, 1) },
        sessionId: 'page',
      }),
    );
    await frame.queryAll('#inside');
    expect(scans()).toBe(2);
    // Once structural DOM events are advancing revision, even empty results reuse the cache.
    matched = false;
    expect(await frame.queryAll('#missing')).toEqual([]);
    expect(scans()).toBe(2);
  } finally {
    manager.dispose();
    await connection.close();
  }
});

test('piercing query refreshes revision-0 shadow cache once on dynamic addition, skips unchanged retry, and refreshes vanished roots', async () => {
  let closedIds: number[] = [];
  let missingIds = new Set<number>();
  let matchForRoots = (_extraIds: string[]): number[] => [];
  const docNode = () =>
    makeNode(1, 9, {
      frameId: 'root',
      children: closedIds.length
        ? [
            makeNode(2, 1, {
              shadowRoots: closedIds.map((id) => makeNode(id, 11, { shadowRootType: 'closed' })),
            }),
          ]
        : [],
    });
  const resultMap = new Map<string, number[]>();
  let seq = 0;
  const { connection, manager, frame, calls } = stalled({
    'Page.createIsolatedWorld': { executionContextId: 7 },
    'DOM.describeNode': (params: { pierce?: boolean; objectId?: string }) => ({
      node: params?.pierce ? docNode() : makeNode(Number(params.objectId!.replace('el-', '')), 1),
    }),
    'DOM.resolveNode': (params: { backendNodeId: number }) =>
      missingIds.has(params.backendNodeId)
        ? { object: { type: 'undefined' } }
        : { object: { type: 'object', objectId: `sr-${params.backendNodeId}` } },
    'Runtime.callFunctionOn': (params: {
      functionDeclaration?: string;
      arguments?: Array<{ objectId?: string }>;
    }) => {
      if (isDocLookup(params)) return { result: { type: 'object', objectId: 'doc-1' } };
      const extraIds = (params.arguments ?? [])
        .map((arg) => arg.objectId)
        .filter((id): id is string => Boolean(id));
      const ids = matchForRoots(extraIds);
      if (!ids.length) return { result: { type: 'undefined' } };
      const key = `matches-${++seq}`;
      resultMap.set(key, ids);
      return { result: { type: 'object', objectId: key } };
    },
    'Runtime.getProperties': (params: { objectId: string }) => ({
      result: (resultMap.get(params.objectId) ?? []).map((id, index) => ({
        name: String(index),
        value: { type: 'object', objectId: `el-${id}` },
      })),
    }),
    'Runtime.releaseObjectGroup': {},
  });
  const scans = () =>
    calls.filter((call) => call.method === 'DOM.describeNode' && call.params?.pierce === true)
      .length;
  const searches = () =>
    calls.filter((call) => call.method === 'Runtime.callFunctionOn' && !isDocLookup(call.params))
      .length;
  try {
    // 1. Initial scan caches `roots: undefined` (no DOM events pushed, revision stays 0).
    expect(await frame.queryAll('#inside')).toEqual([]);
    expect(scans()).toBe(1);
    expect(searches()).toBe(1);

    // 2. Closed shadow root is dynamically attached without incrementing domRevision.
    closedIds = [3];
    matchForRoots = (extra) => (extra.includes('sr-3') ? [10] : []);
    expect((await frame.queryAll('#inside')).map((el) => el.backendNodeId)).toEqual([10]);
    expect(scans()).toBe(2);
    expect(searches()).toBe(3);

    // 3. Subsequent matching query reuses cached root without another DOM.describeNode scan.
    expect((await frame.queryAll('#inside')).map((el) => el.backendNodeId)).toEqual([10]);
    expect(scans()).toBe(2);
    expect(searches()).toBe(4);

    // 4. Unmatched query refreshes scan once, but skips a second SEARCH when roots are unchanged.
    matchForRoots = () => [];
    expect(await frame.queryAll('#absent')).toEqual([]);
    expect(scans()).toBe(3);
    expect(searches()).toBe(5);

    // 5. Vanished cached root forces a refresh once even when light DOM produced a match.
    closedIds = [4];
    missingIds = new Set([3]);
    matchForRoots = (extra) => (extra.includes('sr-4') ? [11, 12] : [11]);
    expect((await frame.queryAll('.item')).map((el) => el.backendNodeId)).toEqual([11, 12]);
    expect(scans()).toBe(4);
    expect(searches()).toBe(7);
  } finally {
    manager.dispose();
    await connection.close();
  }
});

test('QueryOptions.visible=false is unrestricted across selectors/enabled while Locator.filter({ visible: false }) stays hidden-only', async () => {
  await using chrome = await ScriptedChrome.start();
  let lastSearchArgs: unknown[] = [];
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'n1',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Save' },
        backendDOMNodeId: 101,
      },
      {
        nodeId: 'n2',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Hidden' },
        backendDOMNodeId: 102,
      },
    ],
  }));
  chrome.handle('DOM.describeNode', (p) => ({
    node: p?.pierce
      ? makeNode(1, 9, { frameId: 'root', children: [] })
      : makeNode(Number(String(p?.objectId ?? '').replace('el-', '')) || 101, 1),
  }));
  chrome.handle('DOM.resolveNode', (p) => ({
    object: { type: 'object', objectId: `el-${p?.backendNodeId ?? 101}` },
  }));
  chrome.handle('Runtime.getProperties', () => ({
    result: [
      {
        name: '0',
        value: { type: 'object', objectId: 'el-101' },
        configurable: true,
        enumerable: true,
      },
    ],
  }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (isDocLookup(p)) return { result: { type: 'object', objectId: 'doc-1' } };
    if (fn.includes('spec.visible')) {
      const ids = (p.arguments ?? [])
        .slice(1)
        .map((a) => Number(String(a.objectId ?? '').replace('el-', '')));
      return {
        result: {
          type: 'object',
          value: ids.map((id) => ({
            ok: true,
            value: { visible: id === 101, enabled: true },
          })),
        },
      };
    }
    lastSearchArgs = (p.arguments ?? []).map((a) => a.value);
    return { result: { type: 'object', objectId: 'matches-1' } };
  });

  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;

  // 1. Visible role button: waitFor('attached') succeeds and waitFor('detached') times out.
  const saveBtn = tab.locator({ role: 'button', name: 'Save' });
  expect(await saveBtn.count()).toBe(1);
  await saveBtn.waitFor({ state: 'attached', timeout: 200 });
  await expect(saveBtn.waitFor({ state: 'detached', timeout: 120 })).rejects.toThrow(TimeoutError);

  // 2. Role query with visible=false + enabled=true returns BOTH visible (101) and hidden (102);
  //    visible=true returns only 101; Locator.filter({ visible: false }) returns only hidden 102.
  const allEnabled = await tab.queryAll({ role: 'button' }, { visible: false, enabled: true });
  expect(allEnabled.map((e) => e.backendNodeId)).toEqual([101, 102]);
  const visibleOnly = await tab.queryAll({ role: 'button' }, { visible: true, enabled: true });
  expect(visibleOnly.map((e) => e.backendNodeId)).toEqual([101]);
  const hiddenOnly = await tab.locator({ role: 'button' }).filter({ visible: false }).all();
  expect(hiddenOnly.map((e) => e.backendNodeId)).toEqual([102]);

  // 3. Nested has: { role } inside Locator.waitFor({ state: 'attached' }) matches visible role child.
  await tab
    .locator('.card')
    .filter({ has: { role: 'button', name: 'Save' } })
    .waitFor({ state: 'attached', timeout: 200 });

  // 4. Table-driven check for CSS / XPath / text with visible: false + enabled: true:
  //    spec.matchVisible must stay undefined (unrestricted), with the require-visible arg false.
  for (const selector of [{ css: '.btn' }, { xpath: '//button' }, { text: 'Save' }] as const) {
    lastSearchArgs = [];
    await tab.queryAll(selector, { visible: false, enabled: true });
    const spec = lastSearchArgs[0] as { matchVisible?: boolean; matchEnabled?: boolean };
    expect(spec.matchVisible).toBeUndefined();
    expect(spec.matchEnabled).toBe(true);
    expect(lastSearchArgs[1]).toBe(false);
  }
});
