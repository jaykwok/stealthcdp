import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { Element } from '../../src/dom/element.ts';
import { StaleElementError } from '../../src/errors.ts';
import { evaluateScript } from '../../src/mcp/evaluate.ts';
import { BrowserSessionManager } from '../../src/mcp/server.ts';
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
import type { ActFinalizeContext } from '../../src/mcp/session.ts';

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

test('FrameManager excludes Dedicated Workers from Target.setAutoAttach until worker environment overrides are configured', async () => {
  const chrome = await ScriptedChrome.start();
  try {
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 5 }));
    chrome.handle('Runtime.evaluate', () => ({ result: { type: 'object', value: {} } }));
    chrome.handle('Runtime.callFunctionOn', () => ({
      result: { type: 'object', value: { width: 1280, height: 720, deviceScaleFactor: 1 } },
    }));
    chrome.handle('Emulation.setTimezoneOverride', () => {});
    const browser = await chrome.connect();
    try {
      const tab = browser.tabs[0]!;
      const lastAutoAttach = () =>
        chrome.commands
          .filter((c) => c.method === 'Target.setAutoAttach' && c.sessionId === tab.session.id)
          .at(-1)?.params as Protocol.Target.SetAutoAttachRequest | undefined;
      const excludesWorker = (req: Protocol.Target.SetAutoAttachRequest | undefined) =>
        req?.filter?.some((f) => f.type === 'worker' && f.exclude === true) === true;
      assert.equal(lastAutoAttach()?.waitForDebuggerOnStart, true);
      assert.equal(excludesWorker(lastAutoAttach()), true);
      await tab.setEnvironment({ timezone: 'UTC' });
      assert.equal(excludesWorker(lastAutoAttach()), false);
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
  assert.match(
    rendered,
    /Active dialog: dialog "Confirm approval" \[e55\] \(snapshot with root="e55" to scope\)/,
  );
  assert.match(
    rendered,
    /\[\.\.\.40 nodes omitted; pinned dialog\/footer below — continue with offset=1\]/,
  );

  const next: Snapshot = {
    ...base,
    nodes: [...base.nodes, makeNode(56, { name: 'Approve' })],
  };
  const diff = diffSnapshots(base, next);
  assert.deepEqual(diff.activeDialog, activeDialog);
  const diffText = renderSnapshotDiff(diff);
  assert.match(diffText, /Scroll y=360\/1440 \(50%\)/);
  assert.match(diffText, /Active dialog: dialog "Confirm approval" \[e55\]/);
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

  const chrome = await ScriptedChrome.start();
  const token = randomBytes(24).toString('hex');
  const manager = new BrowserSessionManager({ connect: { endpoint: chrome.endpoint } });
  const server = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'cli-test' },
  });
  try {
    chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [] }));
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
  } finally {
    await server.close();
    await manager.close();
    await chrome.close();
  }
});
