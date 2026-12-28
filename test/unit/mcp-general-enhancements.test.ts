import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { Browser } from '../../src/browser/browser.ts';
import { Element } from '../../src/dom/element.ts';
import {
  isElementEnabled,
  isElementVisible,
  prepareEditableElement,
  readElementControlValue,
} from '../../src/dom/browser-runtime.ts';
import { ActionBlockedError, ActionabilityError } from '../../src/errors.ts';
import { InputAction } from '../../src/input/action.ts';
import { InputActionError, InputBehavior } from '../../src/input/behavior.ts';
import {
  BrowserSessionManager,
  type BrowserSessionManagerOptions,
} from '../../src/runtime/manager.ts';
import { encodePng } from '../../src/runtime/png.ts';
import {
  createBrowserMcpServer,
  type BrowserActionContext,
  type SessionActivityStatus,
} from '../../src/mcp/server.ts';
import { renderSnapshot, selectNodes } from '../../src/runtime/snapshot/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;
const replyText = (reply: CallToolResult) =>
  (reply.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';

async function scriptedMcp(t: TestContext, options: BrowserSessionManagerOptions = {}) {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id }, 'modern');
  const client = new Client(
    { name: 'enhancements', version: '1' },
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

test('non-ARIA cursor:pointer and isClickable promotion deduplicates inherited cursors, skips pointer-events:none and root wrappers, and omits StaticText refs', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  let capturedStyles: string[] = [];

  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 1000,
      clientHeight: 800,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 },
    cssContentSize: { x: 0, y: 0, width: 1000, height: 800 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 },
    visualViewport: {} as never,
    contentSize: {} as never,
  }));

  // DOM structure:
  // 0: DIV#root (isClickable=true from React delegation) -> MUST NOT be promoted!
  // 1: DIV.option-a (cursor:pointer, parent #root cursor:auto) -> PROMOTED ("A. Binary Search")
  // 2:   SPAN.badge (inherits cursor:pointer from #1) -> NOT promoted separately
  // 3:   #text "A." (nodeType=3) -> non-element, no ref
  // 4:   SPAN.label (inherits cursor:pointer from #1) -> NOT promoted separately
  // 5:   #text "Binary Search" (nodeType=3) -> non-element, no ref
  // 6: DIV.option-b (cursor:auto, isClickable=true from Vue @click) -> PROMOTED ("B. Merge Sort")
  // 7:   #text "B. Merge Sort" (nodeType=3)
  // 8: DIV.disabled-overlay (cursor:pointer, pointer-events:none) -> MUST NOT be promoted!
  // 9: DIV.icon-close (cursor:pointer, no text, 24x24 box) -> PROMOTED as icon-only clickable
  // 10: DIV.rich-editor (contenteditable="true") -> included in interactiveOnly
  f.chrome.handle('DOMSnapshot.captureSnapshot', (params) => {
    capturedStyles = params?.computedStyles ?? [];
    return {
      strings: [
        tab.mainFrame.id, // 0
        'DIV', // 1
        'SPAN', // 2
        '#text', // 3
        'auto', // 4
        'pointer', // 5
        'none', // 6
        'contenteditable', // 7
        'true', // 8
      ],
      documents: [
        {
          frameId: 0,
          nodes: {
            parentIndex: [-1, 0, 1, 2, 1, 4, 0, 6, 0, 0, 0],
            nodeType: [1, 1, 1, 3, 1, 3, 1, 3, 1, 1, 1],
            nodeName: [1, 1, 2, 3, 2, 3, 1, 3, 1, 1, 1],
            backendNodeId: [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
            attributes: [[], [], [], [], [], [], [], [], [], [], [7, 8]],
            isClickable: { index: [0, 6, 8] },
          },
          layout: {
            nodeIndex: [0, 1, 2, 4, 6, 8, 9, 10],
            bounds: [
              [0, 0, 1000, 800],
              [20, 40, 300, 40],
              [24, 48, 20, 20],
              [50, 48, 200, 20],
              [20, 90, 300, 40],
              [20, 140, 300, 40],
              [940, 10, 24, 24],
              [20, 200, 500, 120],
            ],
            styles: [
              [4, 4], // #root: cursor=auto, pe=auto
              [5, 4], // option-a: cursor=pointer
              [5, 4], // badge: inherited cursor=pointer
              [5, 4], // label: inherited cursor=pointer
              [4, 4], // option-b: cursor=auto (isClickable=true)
              [5, 6], // disabled-overlay: cursor=pointer, pointer-events=none
              [5, 4], // icon-close: cursor=pointer
              [4, 4], // rich-editor
            ],
          },
        },
      ],
    } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
  });

  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'doc',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        name: { type: 'computedString', value: 'Quiz' },
        backendDOMNodeId: 1,
        childIds: ['root'],
      },
      {
        nodeId: 'root',
        parentId: 'doc',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        name: { type: 'computedString', value: '' },
        backendDOMNodeId: 100,
        childIds: ['optA', 'optB', 'disabledOverlay', 'iconClose', 'editor'],
      },
      {
        nodeId: 'optA',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        name: { type: 'computedString', value: '' },
        backendDOMNodeId: 101,
        childIds: ['badge', 'label'],
      },
      {
        nodeId: 'badge',
        parentId: 'optA',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 102,
        childIds: ['tA1'],
      },
      {
        nodeId: 'tA1',
        parentId: 'badge',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'A.' },
        backendDOMNodeId: 103,
      },
      {
        nodeId: 'label',
        parentId: 'optA',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 104,
        childIds: ['tA2'],
      },
      {
        nodeId: 'tA2',
        parentId: 'label',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Binary Search' },
        backendDOMNodeId: 105,
      },
      {
        nodeId: 'optB',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 106,
        childIds: ['tB'],
      },
      {
        nodeId: 'tB',
        parentId: 'optB',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'B. Merge Sort' },
        backendDOMNodeId: 107,
      },
      {
        nodeId: 'disabledOverlay',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 108,
        childIds: ['tDisabled'],
      },
      {
        nodeId: 'tDisabled',
        parentId: 'disabledOverlay',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Overlay Text' },
      },
      {
        nodeId: 'iconClose',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 109,
      },
      {
        nodeId: 'editor',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 110,
      },
    ],
  }));

  // 1. interactive snapshot includes option-a, option-b, icon-close, and contenteditable editor — NOT #root or disabledOverlay!
  const interactive = reported(
    await f.tool('browser_snapshot', {
      tabId,
      mode: 'interactive',
      includeBoxes: false,
    }),
  );
  expect(capturedStyles).toEqual(['cursor', 'pointer-events']);
  expect(
    interactive.nodes.map((n: any) => [
      n.role,
      n.name,
      Boolean(n.ref),
      Boolean(n.states.clickable),
    ]),
  ).toEqual([
    ['generic', 'A. Binary Search', true, true],
    ['generic', 'B. Merge Sort', true, true],
    ['generic', '', true, true],
    ['generic', '', true, false],
  ]);
  const interactiveText = renderSnapshot(interactive as any);
  expect(interactiveText).toContain('- generic "A. Binary Search" [e1] clickable');
  expect(interactiveText).toContain('- generic "B. Merge Sort" [e2] clickable');

  // 2. Full snapshot suppresses duplicated child StaticText under promoted options and gives StaticText ref:null!
  const full = reported(await f.tool('browser_snapshot', { tabId, mode: 'full' }));
  const overlayStatic = full.nodes.find(
    (n: any) => n.role === 'StaticText' && n.name === 'Overlay Text',
  );
  expect(overlayStatic).toBeDefined();
  expect(overlayStatic.ref).toBeNull();
  // Child StaticTexts "A." and "Binary Search" are suppressed because they were fully aggregated into option-a.
  expect(full.nodes.some((n: any) => n.role === 'StaticText' && n.name === 'Binary Search')).toBe(
    false,
  );

  // 3. Marked screenshot in interactive mode labels the promoted non-ARIA clickable options!
  const png = encodePng({ width: 1000, height: 800, data: new Uint8Array(1000 * 800 * 4) });
  f.chrome.handle('Page.captureScreenshot', () => ({ data: png.toString('base64') }));
  const marked = reported(
    await f.tool('browser_screenshot', {
      tabId,
      marks: 'interactive',
      maxWidth: 1000,
    }),
  );
  expect(marked.legend).toBeUndefined();
  expect(marked.marks.map((l: any) => [l.name, l.box.y])).toEqual([
    ['A. Binary Search', 40],
    ['B. Merge Sort', 90],
    ['', 10],
    ['', 200],
  ]);
});

test('selectNodes preserves child StaticText in full mode when a promoted clickable card exceeds synthetic name cap', () => {
  const longText = 'word '.repeat(50).trim(); // 249 chars > 160 cap
  const nodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'card',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      backendDOMNodeId: 10,
      childIds: ['txt'],
    },
    {
      nodeId: 'txt',
      parentId: 'card',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: longText },
      backendDOMNodeId: 11,
    },
  ];
  const { selected } = selectNodes(nodes, {
    interactiveOnly: false,
    domHints: {
      boxes: new Map([[10, { x: 0, y: 0, width: 400, height: 100 }]]),
      pointerCursorNodes: new Set([10]),
    },
  });
  expect(selected).toHaveLength(2);
  expect(selected[0]!.clickable).toBe(true);
  expect(selected[0]!.syntheticName?.endsWith('…')).toBe(true);
  expect(selected[1]!.node.role?.value).toBe('StaticText');
});

test('predicates lift DOM Text nodes safely instead of throwing TypeError', () => {
  const origGetComputedStyle = globalThis.getComputedStyle;
  (globalThis as any).getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
  try {
    const parentEl = {
      nodeType: 1,
      matches: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 50, height: 20 }),
    };
    const textNode = { nodeType: 3, parentElement: parentEl } as unknown as HTMLElement;
    const orphanText = { nodeType: 3, parentElement: null } as unknown as HTMLElement;
    expect(isElementVisible(textNode)).toBe(true);
    expect(isElementEnabled(textNode)).toBe(true);
    expect(isElementVisible(orphanText)).toBe(false);
    expect(isElementEnabled(orphanText)).toBe(false);
  } finally {
    (globalThis as any).getComputedStyle = origGetComputedStyle;
  }
});

test('Element.fill and Element.type support editor containers, shortcut clearing on Monaco/CodeMirror/ProseMirror, and explicit clearStrategy', async (t) => {
  const runEditorCase = async (opts: {
    mac: boolean;
    evalResult: Record<string, unknown> | string;
    op: 'fill' | 'type';
    text: string;
    clearStrategy?: 'auto' | 'dom' | 'shortcut';
    replace?: boolean;
  }) => {
    const chrome = await ScriptedChrome.start();
    const origVersion = chrome.handle.bind(chrome);
    if (opts.mac) {
      origVersion('Browser.getVersion', () => ({
        protocolVersion: '1.3',
        product: 'Chrome/130.0.0.0',
        revision: '1',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        jsVersion: '13.0',
      }));
    }
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
    chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'editor-1' } }));
    chrome.handle('Runtime.releaseObjectGroup', () => {});
    const dispatchedKeys: Array<{ type: string; key?: string; modifiers?: number }> = [];
    const insertedTexts: string[] = [];
    chrome.handle('Input.dispatchKeyEvent', (p) => {
      dispatchedKeys.push({ type: p.type, key: p.key, modifiers: p.modifiers });
    });
    chrome.handle('Input.insertText', (p) => {
      insertedTexts.push(p.text);
    });
    const focusArgs: boolean[] = [];
    chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String(p.functionDeclaration ?? '');
      if (fn === 'function(){return this.isConnected}')
        return { result: { type: 'boolean', value: true } };
      if (fn.includes('childAllowed')) {
        focusArgs.push(Boolean(p.arguments?.[0]?.value));
        return { result: { type: 'boolean', value: true } };
      }
      return { result: { type: 'object', value: opts.evalResult } };
    });
    const browser = await chrome.connect();
    t.after(async () => {
      await browser.close().catch(() => {});
      await chrome.close();
    });
    const tab = browser.tabs[0]!;
    const el = new Element(tab.mainFrame, 7, tab.mainFrame.generation, tab.session);
    if (opts.op === 'fill') {
      await el.fill(opts.text, { clearStrategy: opts.clearStrategy });
    } else {
      await el.type(opts.text, { replace: opts.replace, clearStrategy: opts.clearStrategy });
    }
    return { dispatchedKeys, insertedTexts, focusArgs };
  };

  // 1. Monaco container resolvedToChild=true, shortcut mode on Windows/Linux uses Control+a + Backspace + insertText
  const winFill = await runEditorCase({
    mac: false,
    evalResult: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: true },
    op: 'fill',
    text: 'int main() {\n  return 0;\n}',
  });
  // Four focus checks for shortcut fill: before Control, before 'a', before Backspace, and before insertText.
  expect(winFill.focusArgs).toEqual([true, true, true, true]);
  expect(
    winFill.dispatchedKeys
      .filter((k) => k.type === 'rawKeyDown')
      .map((k) => `${k.key}:${k.modifiers}`),
  ).toEqual(['Control:2', 'a:2', 'Backspace:0']);
  expect(winFill.insertedTexts).toEqual(['int main() {\n  return 0;\n}']);

  // 2. macOS uses Meta+a + Backspace and fill('') sends Backspace only once (no insertText)
  const macClear = await runEditorCase({
    mac: true,
    evalResult: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
    op: 'fill',
    text: '',
  });
  expect(
    macClear.dispatchedKeys
      .filter((k) => k.type === 'rawKeyDown')
      .map((k) => `${k.key}:${k.modifiers}`),
  ).toEqual(['Meta:4', 'a:4', 'Backspace:0']);
  expect(macClear.insertedTexts).toEqual([]);

  // 3. Plain input in DOM mode uses zero Control+a shortcuts
  const plainDom = await runEditorCase({
    mac: false,
    evalResult: { ok: true, mode: 'dom', hadSelection: true, resolvedToChild: false },
    op: 'fill',
    text: 'hello',
  });
  expect(plainDom.dispatchedKeys).toEqual([]);
  expect(plainDom.insertedTexts).toEqual(['hello']);

  // 4. type({ replace: true }) on shortcut editor sends Control+a + Backspace + typed text
  const editorType = await runEditorCase({
    mac: false,
    evalResult: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: true },
    op: 'type',
    text: 'ok',
    replace: true,
  });
  expect(editorType.focusArgs.every((v) => v === true)).toBe(true);
  expect(
    editorType.dispatchedKeys.filter((k) => k.type === 'rawKeyDown').map((k) => k.key),
  ).toEqual(['Control', 'a', 'Backspace']);
  expect(editorType.insertedTexts).toEqual(['o', 'k']);

  // 5. Invalid clearStrategy fails fast with TypeError
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect();
  t.after(async () => {
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const tab = browser.tabs[0]!;
  const el = new Element(tab.mainFrame, 7, tab.mainFrame.generation, tab.session);
  await expect(el.fill('x', { clearStrategy: 'bogus' as any })).rejects.toThrow(TypeError);
  await expect(el.type('x', { clearStrategy: 'bogus' as any })).rejects.toThrow(TypeError);
});

test('InputPolicy.activateTab:never suppresses automatic Page.bringToFront while preserving explicit bringToFront', async (t) => {
  const f = await scriptedMcp(t, {
    inputPolicy: { mode: 'instant', activateTab: 'never' },
    extensions: ['downloads', 'evaluate', 'handoff', 'admin'],
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const bringCount = () => f.chrome.commands.filter((c) => c.method === 'Page.bringToFront').length;

  expect(tab.inputBehavior.policy.activateTab).toBe('never');
  await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click_at', x: 10, y: 10 }],
    waitFor: 'none',
  });
  await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'press_key', key: 'Escape' }],
    waitFor: 'none',
  });
  await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'click_at', x: 15, y: 15 },
      { action: 'press_key', key: 'Tab' },
    ],
    waitFor: 'none',
  });
  await tab.activate();
  expect(bringCount()).toBe(0);

  // Explicit bringToFront() still works!
  await tab.bringToFront();
  expect(bringCount()).toBe(1);

  // browser_admin(input_policy_set) validates & updates activateTab
  const updated = reported(
    await f.tool('browser_admin', {
      command: {
        action: 'input_policy_set',
        tabId,
        policy: { activateTab: 'auto' },
      },
    }),
  );
  expect(updated.policy.activateTab).toBe('auto');
  expect(() =>
    new InputBehavior(
      (task) => task(),
      () => {},
    ).configure({ activateTab: 'invalid' as any }),
  ).toThrow('Invalid activateTab mode');
});

test('browser_tabs probes visible/focused without blocking on pending dialogs and tracks activeTabId when minimized', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId: t1 } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const { tabId: t2 } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const raw1 = f.session.tab(t1);
  const raw2 = f.session.tab(t2);

  let state: Record<string, { visible: boolean; focused: boolean }> = {
    [raw1.session.id!]: { visible: false, focused: false },
    [raw2.session.id!]: { visible: true, focused: true },
  };
  const evaluatedSessions: string[] = [];
  f.chrome.handle('Runtime.evaluate', (_params, command) => {
    const sid = command.sessionId ?? '';
    evaluatedSessions.push(sid);
    return { result: { type: 'object', value: state[sid] } };
  });

  // 1. t2 is focused and visible -> activeTabId='t2'
  const first = reported(await f.tool('browser_tabs'));
  expect(first.activeTabId).toBe('t2');
  expect(first.tabs.find((x: any) => x.tabId === 't1')).toMatchObject({
    active: false,
    visible: false,
    focused: false,
  });
  expect(first.tabs.find((x: any) => x.tabId === 't2')).toMatchObject({
    active: true,
    visible: true,
    focused: true,
  });

  // 2. Window minimized (both hidden/unfocused) -> preserves last active tab ('t2')
  state = {
    [raw1.session.id!]: { visible: false, focused: false },
    [raw2.session.id!]: { visible: false, focused: false },
  };
  const minimized = reported(await f.tool('browser_tabs'));
  expect(minimized.activeTabId).toBe('t2');

  // 3. User switches to t1 -> activeTabId follows to 't1'
  state = {
    [raw1.session.id!]: { visible: true, focused: true },
    [raw2.session.id!]: { visible: false, focused: false },
  };
  const switched = reported(await f.tool('browser_tabs'));
  expect(switched.activeTabId).toBe('t1');

  // 4. Open JS dialog on t1 -> browser_tabs skips evaluating t1 so it never hangs!
  evaluatedSessions.length = 0;
  f.chrome.emit(
    'Page.javascriptDialogOpening',
    {
      frameId: raw1.mainFrame.id,
      url: 'about:blank',
      message: 'Alert!',
      type: 'alert',
      hasBrowserHandler: true,
    },
    raw1.session.id,
  );
  await f.browser.cdp.send('Browser.getVersion');
  const withDialog = reported(await f.tool('browser_tabs'));
  expect(evaluatedSessions).not.toContain(raw1.session.id);
  expect(withDialog.tabs.find((x: any) => x.tabId === 't1').dialog).toMatchObject({
    type: 'alert',
    message: 'Alert!',
  });
});

test('beforeAction blocks mutating, navigation, dialog, and batch substeps before any CDP input is dispatched', async (t) => {
  const seen: BrowserActionContext[] = [];
  const f = await scriptedMcp(t, {
    beforeAction: (ctx) => {
      seen.push(ctx);
      if (ctx.action === 'goto' && String(ctx.args.url).includes('forbidden')) {
        throw new ActionBlockedError('Navigation to forbidden URL blocked', {
          action: ctx.action,
          reason: 'url-policy',
          hint: 'Stay on allowed domain.',
        });
      }
      if (ctx.action === 'click' && ctx.element?.backendNodeId === 999) {
        throw new ActionBlockedError('Submit button blocked', {
          action: ctx.action,
          reason: 'danger-button',
          hint: 'Never click submit.',
        });
      }
      if (ctx.action === 'click_at' && ctx.args.x === 666) {
        throw new ActionBlockedError('Coordinate blocked', { action: ctx.action });
      }
      if (ctx.action === 'press_key' && ctx.args.key === 'Enter') {
        throw new ActionBlockedError('Enter blocked', {
          action: ctx.action,
          hint: 'Do not press Enter.',
        });
      }
      if (
        ctx.action === 'dialog' &&
        ctx.args.accept === true &&
        ctx.dialog?.message.includes('交卷')
      ) {
        throw new ActionBlockedError('Dialog accept blocked', {
          action: ctx.action,
          reason: 'danger-dialog',
          hint: 'Dismiss instead of accepting.',
        });
      }
      if (ctx.action === 'drag' && ctx.toElement?.backendNodeId === 999) {
        throw new ActionBlockedError('Drag destination blocked', { action: ctx.action });
      }
    },
  });

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const safeRef = f.session.addRef(
    new Element(tab.mainFrame, 10, tab.mainFrame.generation, tab.session),
  );
  const dangerRef = f.session.addRef(
    new Element(tab.mainFrame, 999, tab.mainFrame.generation, tab.session),
  );
  let clickedBackendIds: number[] = [];
  t.mock.method(Element.prototype, 'click', async function (this: Element) {
    clickedBackendIds.push(this.backendNodeId);
  });

  // 1. Blocked navigate sends zero Page.navigate
  const navBefore = f.chrome.commands.filter((c) => c.method === 'Page.navigate').length;
  const blockedNav = await f.tool('browser_navigate', { tabId, url: 'https://forbidden.test/' });
  expect(blockedNav.isError).toBe(true);
  expect(reported(blockedNav)).toMatchObject({
    error: 'ActionBlockedError',
    retryable: false,
    action: 'goto',
    reason: 'url-policy',
    hint: 'Stay on allowed domain.',
  });
  expect(f.chrome.commands.filter((c) => c.method === 'Page.navigate').length).toBe(navBefore);

  // 2. Blocked click sends zero input
  const blockedClick = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'click', ref: dangerRef }],
  });
  expect(blockedClick.isError).toBe(true);
  expect(reported(blockedClick)).toMatchObject({
    error: 'ActionBlockedError',
    retryable: false,
    reason: 'danger-button',
    hint: 'Never click submit.',
    failedStepIndex: 0,
    failedStepAction: 'click',
    completedSteps: 0,
  });
  expect(clickedBackendIds).toEqual([]);

  // 3. Blocked click_at & press_key send zero CDP input events
  const inputBefore = f.chrome.commands.filter((c) => c.method.startsWith('Input.')).length;
  expect(
    (await f.tool('browser_act', { tabId, steps: [{ action: 'click_at', x: 666, y: 10 }] }))
      .isError,
  ).toBe(true);
  expect(
    (await f.tool('browser_act', { tabId, steps: [{ action: 'press_key', key: 'Enter' }] }))
      .isError,
  ).toBe(true);
  expect(f.chrome.commands.filter((c) => c.method.startsWith('Input.')).length).toBe(inputBefore);

  // 4. Drag receives both element and toElement
  const blockedDrag = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'drag', from: safeRef, to: dangerRef }],
  });
  expect(blockedDrag.isError).toBe(true);
  expect(reported(blockedDrag).error).toBe('ActionBlockedError');

  // 5. Batch executes step 0 (safeRef) and blocks step 1 (dangerRef) with zero dispatch on step 1!
  const batchRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'click', ref: safeRef },
      { action: 'click', ref: dangerRef },
    ],
    waitFor: 'none',
  });
  expect(batchRes.isError).toBe(true);
  expect(clickedBackendIds).toEqual([10]);
  expect(reported(batchRes)).toMatchObject({
    error: 'ActionBlockedError',
    retryable: false,
    completedSteps: 1,
    failedStepIndex: 1,
    failedStepAction: 'click',
  });
  expect(reported(batchRes).failedStep).toBeUndefined();
  expect(reported(batchRes).hint).toContain('Never click submit.');
  expect(seen.at(-1)?.batch).toEqual({ stepIndex: 1, totalSteps: 2 });

  // 6. Dialog accept blocked while dismiss allowed
  let dialogHandled = 0;
  f.chrome.handle('Page.handleJavaScriptDialog', () => {
    dialogHandled++;
  });
  f.chrome.emit(
    'Page.javascriptDialogOpening',
    {
      frameId: tab.mainFrame.id,
      url: 'about:blank',
      message: '确定要交卷吗？',
      type: 'confirm',
      hasBrowserHandler: true,
    },
    tab.session.id,
  );
  await f.browser.cdp.send('Browser.getVersion');
  const blockedDialog = await f.tool('browser_dialog', {
    tabId,
    accept: true,
  });
  expect(blockedDialog.isError).toBe(true);
  expect(reported(blockedDialog)).toMatchObject({
    error: 'ActionBlockedError',
    retryable: false,
    reason: 'danger-dialog',
    action: 'dialog',
  });
  expect(dialogHandled).toBe(0);
  const dismissedDialog = await f.tool('browser_dialog', {
    tabId,
    accept: false,
  });
  expect(dismissedDialog.isError).toBeFalsy();
  expect(dialogHandled).toBe(1);
});

test('defaultIncludeBoxes:false omits boxes by default and snapshotDiff isolates baselines per filter mode', async (t) => {
  const f = await scriptedMcp(t, { defaultIncludeBoxes: false });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  let btnName = 'Save';

  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 1800 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  f.chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id],
        documents: [
          {
            frameId: 0,
            nodes: { backendNodeId: [1, 2, 3] },
            layout: {
              nodeIndex: [0, 1, 2],
              bounds: [
                [10, 20, 400, 30],
                [10, 80, 100, 30],
                [10, 1200, 100, 30],
              ],
            },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'h1',
        ignored: false,
        role: { type: 'role', value: 'heading' },
        name: { type: 'computedString', value: 'Question 1' },
        backendDOMNodeId: 1,
      },
      {
        nodeId: 'b1',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: btnName },
        backendDOMNodeId: 2,
      },
      {
        nodeId: 'b2',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Footer Action' },
        backendDOMNodeId: 3,
      },
    ],
  }));

  // 1. Full browser_snapshot omits @x,y WxH boxes by default when defaultIncludeBoxes:false while keeping offscreen markers!
  const fullSnap = await f.tool('browser_snapshot', { tabId, mode: 'full' });
  expect(reported(fullSnap).includeBoxes).toBe(false);
  expect(replyText(fullSnap)).not.toContain('@');
  expect(replyText(fullSnap)).toContain('offscreen');

  // Explicit includeBoxes:true still returns boxes
  const withBoxes = await f.tool('browser_snapshot', {
    tabId,
    mode: 'full',
    includeBoxes: true,
  });
  expect(replyText(withBoxes)).toContain('@10,80 100x30');

  // 2. Follow-up snapshot: { mode: 'diff' } (interactiveOnly:true) after a full snapshot MUST NOT diff against the full baseline!
  t.mock.method(Element.prototype, 'hover', async () => {});
  const btnRef = reported(fullSnap).nodes.find((n: any) => n.role === 'button').ref;
  const firstDiff = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'hover', ref: btnRef }],
    snapshot: { mode: 'diff' },
  });
  // First interactive snapshot returns baseline (not a bogus diff removing "Question 1"!)
  expect(reported(firstDiff).snapshotDiff).toBeUndefined();
  expect(reported(firstDiff).snapshot).toBeDefined();
  expect(replyText(firstDiff)).not.toContain('removed');

  // Second interactive diff compares cleanly against the interactive baseline without embedding full snapshot!
  btnName = 'Saved!';
  const secondDiff = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'hover', ref: btnRef }],
    snapshot: { mode: 'diff' },
  });
  expect(reported(secondDiff).snapshot).toBeUndefined();
  expect(reported(secondDiff).snapshotDiff).toBeDefined();
  expect(reported(secondDiff).snapshotDiff.removed).toEqual([]);
  expect(reported(secondDiff).snapshotDiff.changed).toHaveLength(1);
  expect(reported(secondDiff).snapshotDiff.changed[0].node.name).toBe('Saved!');
});

test('Element actionability rejects Text nodes with ActionabilityError instead of TypeError', async (t) => {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'text-node' } }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    const exec = Function(`return (${fn})`)();
    const fakeTextNode = { nodeType: 3, isConnected: true };
    const val = exec.apply(
      fakeTextNode,
      (p.arguments ?? []).map((a) => a.value),
    );
    return { result: { type: typeof val === 'string' ? 'string' : 'object', value: val } };
  });
  const browser = await chrome.connect();
  t.after(async () => {
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const tab = browser.tabs[0]!;
  const textEl = new Element(tab.mainFrame, 99, tab.mainFrame.generation, tab.session);
  await expect(textEl.isChecked()).rejects.toThrow(ActionabilityError);
  await expect(textEl.fill('abc')).rejects.toThrow(/requires an input/);
  await expect(textEl.type('abc')).rejects.toThrow(/requires an enabled editable element/);
});

test('selectNodes handles Chromium focusable RootWebArea/wrappers and inherited editable descendants cleanly', () => {
  const nodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      ignored: false,
      role: { type: 'role', value: 'RootWebArea' },
      name: { type: 'computedString', value: 'Page' },
      properties: [{ name: 'focusable', value: { type: 'booleanOrUndefined', value: true } }],
      childIds: ['scroll-wrap', 'input-el', 'ce-el'],
    },
    {
      nodeId: 'scroll-wrap',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      properties: [{ name: 'focusable', value: { type: 'booleanOrUndefined', value: true } }],
      backendDOMNodeId: 20,
      childIds: ['opt-1'],
    },
    {
      nodeId: 'opt-1',
      parentId: 'scroll-wrap',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      backendDOMNodeId: 21,
      childIds: ['opt-1-txt'],
    },
    {
      nodeId: 'opt-1-txt',
      parentId: 'opt-1',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Choice A' },
      backendDOMNodeId: 22,
    },
    {
      nodeId: 'input-el',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'textbox' },
      name: { type: 'computedString', value: 'Name' },
      properties: [
        { name: 'focusable', value: { type: 'booleanOrUndefined', value: true } },
        { name: 'editable', value: { type: 'token', value: 'plaintext' } },
      ],
      backendDOMNodeId: 30,
      childIds: ['input-shadow-div'],
    },
    {
      nodeId: 'input-shadow-div',
      parentId: 'input-el',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      properties: [{ name: 'editable', value: { type: 'token', value: 'plaintext' } }],
      backendDOMNodeId: 31,
      childIds: ['input-shadow-txt'],
    },
    {
      nodeId: 'input-shadow-txt',
      parentId: 'input-shadow-div',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Ada' },
      properties: [{ name: 'editable', value: { type: 'token', value: 'plaintext' } }],
      backendDOMNodeId: 32,
    },
    {
      nodeId: 'ce-el',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      properties: [
        { name: 'focusable', value: { type: 'booleanOrUndefined', value: true } },
        { name: 'editable', value: { type: 'token', value: 'richtext' } },
      ],
      backendDOMNodeId: 40,
      childIds: ['ce-p'],
    },
    {
      nodeId: 'ce-p',
      parentId: 'ce-el',
      ignored: false,
      role: { type: 'role', value: 'paragraph' },
      properties: [{ name: 'editable', value: { type: 'token', value: 'richtext' } }],
      backendDOMNodeId: 41,
      childIds: ['ce-txt'],
    },
    {
      nodeId: 'ce-txt',
      parentId: 'ce-p',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'Line 1' },
      properties: [{ name: 'editable', value: { type: 'token', value: 'richtext' } }],
      backendDOMNodeId: 42,
    },
  ];
  const domHints = {
    boxes: new Map([
      [20, { x: 0, y: 0, width: 400, height: 200 }],
      [21, { x: 10, y: 10, width: 200, height: 30 }],
      [30, { x: 10, y: 60, width: 200, height: 30 }],
      [40, { x: 10, y: 100, width: 300, height: 80 }],
    ]),
    pointerCursorNodes: new Set([21]),
    clickableNodes: new Set<number>(),
    editableNodes: new Set([40]),
  };

  // interactiveOnly excludes RootWebArea and inherited editable descendants while promoting opt-1 inside a focusable wrapper.
  const { selected } = selectNodes(nodes, { interactiveOnly: true, domHints });
  expect(selected.map((s) => s.node.nodeId)).toEqual(['opt-1', 'input-el', 'ce-el']);
  expect(selected[0]).toMatchObject({ clickable: true, syntheticName: 'Choice A' });

  // Subtree interactiveOnly rooted at <input> returns only the textbox itself, never UA shadow children.
  const { selected: inputSubtree } = selectNodes(nodes, {
    root: 30,
    interactiveOnly: true,
    domHints,
  });
  expect(inputSubtree.map((s) => s.node.nodeId)).toEqual(['input-el']);
});

test('non-ARIA selected class and data-state heuristics drive snapshotDiff without false positives', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  let optionASelected = false;
  let optionBInnerChecked = false;
  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
    layoutViewport: { clientWidth: 800, clientHeight: 600 } as never,
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => {
    const strings = [
      tab.mainFrame.id, // 0
      'Quiz', // 1
      'DIV', // 2
      'SPAN', // 3
      'BUTTON', // 4
      'pointer', // 5
      'auto', // 6
      'class', // 7
      optionASelected
        ? 'option-item el-radio--checked'
        : 'option-item unselected active:bg-blue-500', // 8
      'option-item', // 9
      optionBInnerChecked ? 'radio-dot is-checked' : 'radio-dot inactive', // 10
      'data-state', // 11
      'checked', // 12
      'interactive not-selected', // 13
    ];
    return {
      strings,
      documents: [
        {
          frameId: 0,
          title: 1,
          nodes: {
            parentIndex: [-1, 0, 0, 2, 0, 0, 0],
            nodeType: [1, 1, 1, 1, 1, 1, 1],
            nodeName: [2, 2, 2, 3, 2, 2, 4],
            backendNodeId: [1, 10, 11, 12, 13, 14, 15],
            attributes: [
              [], // 1: root container (cursor: auto)
              [7, 8], // 10: Option A (toggles selected, starts with Tailwind active:bg-blue-500 & unselected)
              [7, 9], // 11: Option B wrapper
              [7, 10], // 12: Option B inner decorative dot (ignored in AXTree, toggles is-checked)
              [11, 12], // 13: Option C (data-state="checked")
              [7, 13], // 14: Option D (interactive not-selected -> must NOT match)
              [7, 8], // 15: Native ARIA option with explicit aria-selected="false" -> must NOT override ARIA
            ],
          },
          layout: {
            nodeIndex: [0, 1, 2, 3, 4, 5, 6],
            bounds: [
              [0, 0, 800, 600],
              [10, 10, 200, 30],
              [10, 50, 200, 30],
              [14, 58, 14, 14],
              [10, 90, 200, 30],
              [10, 130, 200, 30],
              [10, 170, 200, 30],
            ],
            styles: [
              [6, 6],
              [5, 6],
              [5, 6],
              [5, 6],
              [5, 6],
              [5, 6],
              [5, 6],
            ],
          },
        },
      ],
    } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
  });
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        name: { type: 'computedString', value: 'Quiz' },
        childIds: ['opt-a', 'opt-b', 'opt-c', 'opt-d', 'aria-opt'],
      },
      {
        nodeId: 'opt-a',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 10,
        childIds: ['opt-a-t'],
      },
      {
        nodeId: 'opt-a-t',
        parentId: 'opt-a',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Option A' },
      },
      {
        nodeId: 'opt-b',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 11,
        childIds: ['opt-b-dot', 'opt-b-t'],
      },
      {
        nodeId: 'opt-b-dot',
        parentId: 'opt-b',
        ignored: true, // decorative dot ignored in AXTree!
        role: { type: 'role', value: 'none' },
        backendDOMNodeId: 12,
      },
      {
        nodeId: 'opt-b-t',
        parentId: 'opt-b',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Option B' },
      },
      {
        nodeId: 'opt-c',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 13,
        childIds: ['opt-c-t'],
      },
      {
        nodeId: 'opt-c-t',
        parentId: 'opt-c',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Option C' },
      },
      {
        nodeId: 'opt-d',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'generic' },
        backendDOMNodeId: 14,
        childIds: ['opt-d-t'],
      },
      {
        nodeId: 'opt-d-t',
        parentId: 'opt-d',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Option D' },
      },
      {
        nodeId: 'aria-opt',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'option' },
        name: { type: 'computedString', value: 'ARIA Option' },
        properties: [{ name: 'selected', value: { type: 'boolean', value: false } }],
        backendDOMNodeId: 15,
      },
    ],
  }));

  const snap1 = reported(await f.tool('browser_snapshot', { tabId, mode: 'interactive' }));
  const byName = (snap: any, name: string) => snap.nodes.find((n: any) => n.name === name);
  expect(byName(snap1, 'Option A').states).toEqual({ clickable: true });
  expect(byName(snap1, 'Option B').states).toEqual({ clickable: true });
  expect(byName(snap1, 'Option C').states).toEqual({ clickable: true, selected: true });
  expect(byName(snap1, 'Option D').states).toEqual({ clickable: true });
  expect(byName(snap1, 'ARIA Option').states).toEqual({ selected: false });

  // Clicking Option A adds el-radio--checked and Option B toggles inner dot is-checked -> diff catches both!
  optionASelected = true;
  optionBInnerChecked = true;
  const diffRes = await f.tool('browser_snapshot', {
    tabId,
    mode: 'diff',
  });
  const diff = reported(diffRes).diff;
  expect(reported(diffRes).nodes).toBeUndefined();
  expect(diff.changed.map((c: any) => [c.node.name, c.changes])).toEqual([
    ['Option A', ['state:selected']],
    ['Option B', ['state:selected']],
  ]);
  expect(replyText(diffRes)).toContain('Option A');
  expect(replyText(diffRes)).toContain('state:selected');
});

test('tabId supports "active" alias and optional omission on non-destructive tools while browser_close_tab stays explicit', async (t) => {
  const seenTabIds: Array<string | undefined> = [];
  const f = await scriptedMcp(t, {
    beforeAction: (ctx) => {
      seenTabIds.push(ctx.tabId);
    },
  });
  const t1 = reported(await f.tool('browser_navigate', { action: 'open' })).tabId as string;
  const t2 = reported(await f.tool('browser_navigate', { action: 'open' })).tabId as string;
  const raw1 = f.session.tab(t1);
  const raw2 = f.session.tab(t2);
  let activeSession = raw2.session.id!;

  f.chrome.handle('Runtime.evaluate', (p, cmd) => {
    if (String(p.expression).includes('document.visibilityState')) {
      const active = cmd.sessionId === activeSession;
      return { result: { type: 'object', value: { visible: active, focused: active } } };
    }
    return {
      result: {
        type: 'object',
        value: { type: 'json', json: JSON.stringify(cmd.sessionId) },
      },
    };
  });
  f.chrome.handle('Runtime.callFunctionOn', (_p, cmd) => ({
    result: { type: 'string', value: cmd.sessionId },
  }));

  // Omitting tabId targets active tab (t2) and passes concrete alias 't2' to beforeAction
  seenTabIds.length = 0;
  const evalOmitted = await f.tool('browser_evaluate', {
    script: 'return "ok"',
    world: 'isolated',
  });
  expect(evalOmitted.isError).toBeFalsy();
  expect(seenTabIds).toEqual([t2]);

  // Switch active tab to t1 -> explicit tabId: 'active' follows to t1
  activeSession = raw1.session.id!;
  seenTabIds.length = 0;
  const evalActive = await f.tool('browser_evaluate', {
    tabId: 'active',
    script: 'return "ok"',
    world: 'isolated',
  });
  expect(evalActive.isError).toBeFalsy();
  expect(seenTabIds).toEqual([t1]);

  // browser_dialog with omitted tabId routes directly to the tab holding the open JS dialog
  f.chrome.handle('Page.handleJavaScriptDialog', () => {});
  f.chrome.emit(
    'Page.javascriptDialogOpening',
    {
      frameId: raw2.mainFrame.id,
      url: 'about:blank',
      message: 'Confirm?',
      type: 'confirm',
      hasBrowserHandler: true,
    },
    raw2.session.id,
  );
  await f.browser.cdp.send('Browser.getVersion');
  const dialogRes = reported(await f.tool('browser_dialog', { accept: false }));
  expect(dialogRes).toMatchObject({
    action: 'dialog',
    handled: true,
    tabId: t2,
  });

  // Destructive browser_close_tab rejects omitted tabId and "active", requiring an explicit concrete tabId
  const omitClose = await f.tool('browser_close_tab', {});
  expect(omitClose.isError).toBe(true);
  const activeClose = await f.tool('browser_close_tab', { tabId: 'active' });
  expect(activeClose.isError).toBe(true);
  expect(reported(activeClose).error).toBe('TypeError');
  const explicitClose = reported(await f.tool('browser_close_tab', { tabId: t1 }));
  expect(explicitClose).toEqual({ closed: t1 });
});

test('MCP schemas omit prefixItems/items:false, validate browser_find target locators, and drop x-mcp-header under compatibleSchemas/auto', async (t) => {
  // 1. Modern server: zero prefixItems, x-mcp-header retained for HTTP 2026-07-28
  const modern = await scriptedMcp(t);
  const modernTools = await modern.client.listTools();
  const modernJson = JSON.stringify(modernTools.tools);
  expect(modernJson).not.toContain('prefixItems');
  expect(modernJson).toContain('"x-mcp-header":"Tab-Id"');

  // 2. browser_find accepts structured target { role, name, exact }
  const { tabId } = reported(await modern.tool('browser_navigate', { action: 'open' }));
  modern.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'btn',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Next Question' },
        backendDOMNodeId: 77,
      },
    ],
  }));
  modern.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'node-77' },
  }));
  modern.chrome.handle('Runtime.callFunctionOn', () => ({
    result: {
      type: 'object',
      value: [
        {
          ok: true,
          value: { tag: 'button', text: 'Next Question', visible: true, enabled: true },
        },
      ],
    },
  }));
  const roleMatch = reported(
    await modern.tool('browser_find', {
      target: { role: 'button', name: 'Next Question', exact: true },
    }),
  );
  expect(roleMatch.tabId).toBe(tabId);
  expect(roleMatch.elements).toHaveLength(1);
  expect(roleMatch.elements[0]).toMatchObject({ role: 'button', name: 'Next Question' });

  // Conflicting or missing locators fail cleanly
  expect((await modern.tool('browser_find', { tabId })).isError).toBe(true);
  expect(
    (await modern.tool('browser_find', { tabId, target: { css: '#a', text: 'b' } })).isError,
  ).toBe(true);
  expect(
    (await modern.tool('browser_find', { tabId, target: { css: '#a', name: 'foo' } })).isError,
  ).toBe(true);

  // 3. Zero-config InMemoryTransport client connects to createBrowserMcpServer without versionNegotiation config
  const compatServer = createBrowserMcpServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await compatServer.connect(b);
  const zeroConfigClient = new Client({ name: 'zero-config', version: '1.0.0' });
  t.after(async () => {
    await zeroConfigClient.close().catch(() => {});
    await compatServer.close().catch(() => {});
  });
  await zeroConfigClient.connect(a);
  const compatTools = await zeroConfigClient.listTools();
  const compatJson = JSON.stringify(compatTools.tools);
  expect(compatJson).not.toContain('prefixItems');
  expect(compatJson).not.toContain('x-mcp-header');
  const compatTabs = reported(
    (await zeroConfigClient.callTool({
      name: 'browser_tabs',
      arguments: {},
    })) as CallToolResult,
  );
  expect(compatTabs).toMatchObject({ connected: false, tabs: [], activeTabId: null });

  // Pinned modern (2026-07-28) client also works against createBrowserMcpServer (auto)
  const modernOverAuto = createBrowserMcpServer();
  const [c, d] = InMemoryTransport.createLinkedPair();
  await modernOverAuto.connect(d);
  const pinnedModern = new Client(
    { name: 'pinned-modern', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  t.after(async () => {
    await pinnedModern.close().catch(() => {});
    await modernOverAuto.close().catch(() => {});
  });
  await pinnedModern.connect(c);
  const pinnedTools = await pinnedModern.listTools();
  expect(JSON.stringify(pinnedTools.tools)).not.toContain('x-mcp-header');
});

test('Element.fill and browser_act(fill) support chunked human-cadence insertion preserving newlines and emoji', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const insertedChunks: string[] = [];
  f.chrome.handle('Input.insertText', (p) => {
    insertedChunks.push(String(p.text ?? ''));
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'editor-el' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const code = [
    'def solve(arr):',
    '    # 🚀 Unicode & emoji check across multiple chunked slices',
    '    return sum(x * 2 for x in arr if x > 0)',
  ].join('\n');
  const el = new Element(tab.mainFrame, 50, tab.mainFrame.generation, tab.session);
  await el.fill(code, { cadence: 'chunked' });
  expect(insertedChunks.length).toBeGreaterThan(3);
  expect(insertedChunks.join('')).toBe(code);
  expect(insertedChunks.every((c) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(c))).toBe(true);

  // Invalid cadence fails explicitly
  await expect(el.fill('abc', { cadence: 'bogus' as any })).rejects.toThrow(TypeError);

  // InputPolicy.fillDelay controls the inter-chunk pause passed to InputAction.pace
  const paces: number[] = [];
  const paceMock = t.mock.method(InputAction.prototype, 'pace', async (ms: number) => {
    paces.push(ms);
  });
  try {
    insertedChunks.length = 0;
    tab.setInputPolicy({ mode: 'human', seed: 7, fillCadence: 'chunked', fillDelay: [250, 500] });
    await el.fill(code, { cadence: 'chunked' });
    const chunkPaces = paces.slice(-(insertedChunks.length - 1));
    expect(insertedChunks.length).toBeGreaterThan(3);
    expect(chunkPaces.every((ms) => ms >= 250 && ms <= 500)).toBe(true);

    paces.length = 0;
    insertedChunks.length = 0;
    tab.setInputPolicy({
      mode: 'human',
      seed: 7,
      pause: [0, 0],
      pressDelay: [0, 0],
      fillCadence: 'chunked',
      fillDelay: [0, 0],
    });
    await el.fill(code, { cadence: 'chunked' });
    expect(paces.every((ms) => ms === 0)).toBe(true);
  } finally {
    paceMock.mock.restore();
    tab.setInputPolicy({ mode: 'instant' });
  }

  // MCP browser_act fill with cadence: 'chunked' also streams multiple insertText chunks
  insertedChunks.length = 0;
  const ref = f.session.addRef(el);
  const fillRes = await f.tool('browser_act', {
    tabId,
    steps: [
      {
        action: 'fill',
        ref,
        text: 'line one with enough words\nline two with more words\nline three end',
        cadence: 'chunked',
      },
    ],
  });
  expect(fillRes.isError).toBeFalsy();
  expect(insertedChunks.length).toBeGreaterThan(2);
  expect(insertedChunks.join('')).toBe(
    'line one with enough words\nline two with more words\nline three end',
  );
});

test('session.ensureStarted connects browser, creates an initial tab only when empty, and returns typed SessionActivityStatus', async (t) => {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', value: { visible: true, focused: true } },
  }));
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager({});
  const { id } = manager.create('host');
  const session = manager.session('host', id);
  t.after(async () => {
    await manager.close().catch(() => {});
    await chrome.close();
  });

  // First call: browser already has 1 tab from connect -> does NOT open an extra tab
  const status1: SessionActivityStatus = await session.ensureStarted();
  expect(status1.connected).toBe(true);
  expect(status1.activeTabId).toBe('t1');
  expect(status1.tabs).toHaveLength(1);
  // Strict TS check without any casts: active, visible, focused are typed on SessionActivityStatus['tabs'][number]
  const firstTab = status1.tabs[0]!;
  const isActive: boolean = firstTab.active;
  const isVisible: boolean | undefined = firstTab.visible;
  const isFocused: boolean | undefined = firstTab.focused;
  expect({ isActive, isVisible, isFocused }).toEqual({
    isActive: true,
    isVisible: true,
    isFocused: true,
  });

  // Close the tab so session has 0 tabs -> ensureStarted opens about:blank automatically
  await session.tab('t1').close();
  expect(session.status().tabs).toHaveLength(0);
  const status2: SessionActivityStatus = await session.ensureStarted();
  expect(status2.tabs).toHaveLength(1);
  expect(status2.activeTabId).toBe(status2.tabs[0]!.tabId);
  expect(status2.tabs[0]!.active).toBe(true);

  // Hot reconnect to an existing browser with exposeExistingTabs: true connects BEFORE checking
  // tabs().length === 0, keeping the pre-existing page untouched with zero Target.createTarget calls.
  const existingChrome = await ScriptedChrome.start({
    pages: [{ url: 'https://exam.example/q1', title: 'Exam Q1' }],
  });
  existingChrome.handle('Page.bringToFront', () => {});
  existingChrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  existingChrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', value: { visible: true, focused: true } },
  }));
  const coldChrome = await ScriptedChrome.start({
    pages: [{ url: 'https://exam.example/q1', title: 'Exam Q1' }],
  });
  const hotManager = new BrowserSessionManager({
    connect: { endpoint: existingChrome.endpoint },
    exposeExistingTabs: true,
  });
  const coldNoTabManager = new BrowserSessionManager({
    connect: { endpoint: coldChrome.endpoint },
    exposeExistingTabs: false,
  });
  t.after(async () => {
    await hotManager.close().catch(() => {});
    await coldNoTabManager.close().catch(() => {});
    await existingChrome.close();
    await coldChrome.close();
  });

  const hotSession = hotManager.session('host', hotManager.create('host').id);
  const hotStatus = await hotSession.ensureStarted();
  expect(hotStatus.connected).toBe(true);
  expect(hotStatus.tabs).toHaveLength(1);
  expect(hotStatus.activeTabId).toBe('t1');
  expect(hotStatus.tabs[0]!.url).toBe('https://exam.example/q1');
  expect(existingChrome.commands.filter((c) => c.method === 'Target.createTarget')).toHaveLength(0);

  // Repeat ensureStarted() on the connected session remains idempotent.
  const hotStatus2 = await hotSession.ensureStarted();
  expect(hotStatus2.tabs).toHaveLength(1);
  expect(existingChrome.commands.filter((c) => c.method === 'Target.createTarget')).toHaveLength(0);

  // Cold ensureStarted({ ensureTab: false }) connects the browser without creating a tab.
  const coldSession = coldNoTabManager.session('host', coldNoTabManager.create('host').id);
  const coldStatus = await coldSession.ensureStarted(undefined, { ensureTab: false });
  expect(coldStatus.connected).toBe(true);
  expect(coldStatus.tabs).toHaveLength(0);
  expect(coldStatus.activeTabId).toBeNull();
  expect(coldChrome.commands.filter((c) => c.method === 'Target.createTarget')).toHaveLength(0);
});

test('selectNodes folds atomic MathML subtrees into single ref-less lines while preserving math notation and interactive descendants', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  f.chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 0,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
    layoutViewport: { clientWidth: 800, clientHeight: 600 } as never,
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  f.chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [tab.mainFrame.id, 'Math'],
        documents: [
          {
            frameId: 0,
            title: 1,
            nodes: { parentIndex: [-1], nodeType: [1], nodeName: [1], backendNodeId: [1] },
            layout: { nodeIndex: [0], bounds: [[0, 0, 800, 600]], styles: [] },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        name: { type: 'computedString', value: 'Math' },
        childIds: ['math1', 'math2', 'math-interactive'],
      },
      // 1 <= n <= 10^5 with an unrendered annotation child that must be ignored
      {
        nodeId: 'math1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'MathMLMath' },
        backendDOMNodeId: 100,
        childIds: ['row1', 'ann1'],
      },
      {
        nodeId: 'row1',
        parentId: 'math1',
        ignored: false,
        role: { type: 'role', value: 'MathMLRow' },
        backendDOMNodeId: 101,
        childIds: ['n1', 'op1', 'mi1', 'op2', 'sup1'],
      },
      {
        nodeId: 'n1',
        parentId: 'row1',
        ignored: false,
        role: { type: 'role', value: 'MathMLNumber' },
        backendDOMNodeId: 102,
        childIds: ['n1-t'],
      },
      {
        nodeId: 'n1-t',
        parentId: 'n1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '1' },
      },
      {
        nodeId: 'op1',
        parentId: 'row1',
        ignored: false,
        role: { type: 'role', value: 'MathMLOperator' },
        backendDOMNodeId: 103,
        childIds: ['op1-t'],
      },
      {
        nodeId: 'op1-t',
        parentId: 'op1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '≤' },
      },
      {
        nodeId: 'mi1',
        parentId: 'row1',
        ignored: false,
        role: { type: 'role', value: 'MathMLIdentifier' },
        backendDOMNodeId: 104,
        childIds: ['mi1-t'],
      },
      {
        nodeId: 'mi1-t',
        parentId: 'mi1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '𝑛' },
      },
      {
        nodeId: 'op2',
        parentId: 'row1',
        ignored: false,
        role: { type: 'role', value: 'MathMLOperator' },
        backendDOMNodeId: 105,
        childIds: ['op2-t'],
      },
      {
        nodeId: 'op2-t',
        parentId: 'op2',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '≤' },
      },
      {
        nodeId: 'sup1',
        parentId: 'row1',
        ignored: false,
        role: { type: 'role', value: 'MathMLSup' },
        backendDOMNodeId: 106,
        childIds: ['sup-base', 'sup-exp'],
      },
      {
        nodeId: 'sup-base',
        parentId: 'sup1',
        ignored: false,
        role: { type: 'role', value: 'MathMLNumber' },
        childIds: ['sup-base-t'],
      },
      {
        nodeId: 'sup-base-t',
        parentId: 'sup-base',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '10' },
      },
      {
        nodeId: 'sup-exp',
        parentId: 'sup1',
        ignored: false,
        role: { type: 'role', value: 'MathMLNumber' },
        childIds: ['sup-exp-t'],
      },
      {
        nodeId: 'sup-exp-t',
        parentId: 'sup-exp',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '5' },
      },
      {
        nodeId: 'ann1',
        parentId: 'math1',
        ignored: true,
        ignoredReasons: [{ name: 'notRendered', value: { type: 'boolean', value: true } }],
        role: { type: 'role', value: 'generic' },
        childIds: ['ann1-t'],
      },
      {
        nodeId: 'ann1-t',
        parentId: 'ann1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '1 \\le n \\le 10^5' },
      },
      // Fraction & sqrt: (a + b)/sqrt(n)
      {
        nodeId: 'math2',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'MathMLMath' },
        backendDOMNodeId: 200,
        childIds: ['frac1'],
      },
      {
        nodeId: 'frac1',
        parentId: 'math2',
        ignored: false,
        role: { type: 'role', value: 'MathMLFraction' },
        childIds: ['frac-num', 'frac-den'],
      },
      {
        nodeId: 'frac-num',
        parentId: 'frac1',
        ignored: false,
        role: { type: 'role', value: 'MathMLRow' },
        childIds: ['fa', 'fp', 'fb'],
      },
      {
        nodeId: 'fa',
        parentId: 'frac-num',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'a' },
      },
      {
        nodeId: 'fp',
        parentId: 'frac-num',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: '+' },
      },
      {
        nodeId: 'fb',
        parentId: 'frac-num',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'b' },
      },
      {
        nodeId: 'frac-den',
        parentId: 'frac1',
        ignored: false,
        role: { type: 'role', value: 'MathMLSquareRoot' },
        childIds: ['fn'],
      },
      {
        nodeId: 'fn',
        parentId: 'frac-den',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'n' },
      },
      // Interactive child inside math must NOT be folded away
      {
        nodeId: 'math-interactive',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'MathMLMath' },
        backendDOMNodeId: 300,
        childIds: ['math-link'],
      },
      {
        nodeId: 'math-link',
        parentId: 'math-interactive',
        ignored: false,
        role: { type: 'role', value: 'link' },
        name: { type: 'computedString', value: 'Theorem 1' },
        backendDOMNodeId: 301,
      },
    ],
  }));

  const full = reported(await f.tool('browser_snapshot', { tabId, mode: 'full' }));
  const mathNodes = full.nodes.filter((n: any) => n.role === 'MathMLMath');
  expect(mathNodes[0]).toMatchObject({ role: 'MathMLMath', name: '1 ≤ n ≤ 10^5', ref: null });
  expect(mathNodes[1]).toMatchObject({ role: 'MathMLMath', name: '(a + b)/sqrt(n)', ref: null });
  // Internal MathMLRow/MathMLNumber/MathMLOperator nodes were collapsed away
  expect(full.nodes.some((n: any) => n.role === 'MathMLRow' || n.role === 'MathMLNumber')).toBe(
    false,
  );
  // Interactive link inside math-interactive stays intact with a ref
  const link = full.nodes.find((n: any) => n.role === 'link' && n.name === 'Theorem 1');
  expect(link?.ref).toBeTruthy();
});

test('selectNodes aggregates syntheticName through transparent ignored wrappers and folded MathML while blocking aria-hidden subtrees', () => {
  const nodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      ignored: false,
      role: { type: 'role', value: 'RootWebArea' },
      childIds: ['opt-a'],
    },
    {
      nodeId: 'opt-a',
      parentId: 'root',
      ignored: false,
      role: { type: 'role', value: 'generic' },
      backendDOMNodeId: 52,
      childIds: ['ignored-wrap', 'aria-hidden-dup'],
    },
    // Transparent layout wrapper marked ignored: true (uninteresting) in Chrome AXTree
    {
      nodeId: 'ignored-wrap',
      parentId: 'opt-a',
      ignored: true,
      ignoredReasons: [{ name: 'uninteresting', value: { type: 'boolean', value: true } }],
      role: { type: 'role', value: 'generic' },
      childIds: ['prefix-txt', 'opt-math'],
    },
    {
      nodeId: 'prefix-txt',
      parentId: 'ignored-wrap',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'A.' },
    },
    {
      nodeId: 'opt-math',
      parentId: 'ignored-wrap',
      ignored: false,
      role: { type: 'role', value: 'MathMLMath' },
      backendDOMNodeId: 53,
      childIds: ['m-o', 'm-lp', 'm-n', 'm-log', 'm-n2', 'm-rp'],
    },
    {
      nodeId: 'm-o',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: '𝑂' },
    },
    {
      nodeId: 'm-lp',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: '(' },
    },
    {
      nodeId: 'm-n',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'n' },
    },
    {
      nodeId: 'm-log',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'log' },
    },
    {
      nodeId: 'm-n2',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'n' },
    },
    {
      nodeId: 'm-rp',
      parentId: 'opt-math',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: ')' },
    },
    // aria-hidden visual duplicate must NOT leak into syntheticName
    {
      nodeId: 'aria-hidden-dup',
      parentId: 'opt-a',
      ignored: true,
      ignoredReasons: [{ name: 'ariaHiddenSubtree', value: { type: 'boolean', value: true } }],
      role: { type: 'role', value: 'generic' },
      childIds: ['hidden-txt'],
    },
    {
      nodeId: 'hidden-txt',
      parentId: 'aria-hidden-dup',
      ignored: false,
      role: { type: 'role', value: 'StaticText' },
      name: { type: 'computedString', value: 'DUPLICATE_HIDDEN' },
    },
  ];

  const domHints = {
    boxes: new Map([[52, { x: 10, y: 10, width: 220, height: 32 }]]),
    pointerCursorNodes: new Set([52]),
    selectedNodes: new Set([52]),
  };
  const { selected: interactive } = selectNodes(nodes, { interactiveOnly: true, domHints });
  expect(interactive).toHaveLength(1);
  expect(interactive[0]).toMatchObject({
    clickable: true,
    selected: true,
    syntheticName: 'A. O(n log n)',
  });

  // In full snapshot, child StaticText and folded MathMLMath are suppressed because opt-a absorbed them completely.
  const { selected: full } = selectNodes(nodes, { interactiveOnly: false, domHints });
  expect(full.map((s) => s.node.nodeId)).toEqual(['root', 'opt-a']);
});

test('chunked fill bounds chunk count, adapts to slow IPC within tight deadlines, and inherits expanded timeout budgets', async (t) => {
  // 1. Long 2,000-char multi-line code with simulated 15ms per-chunk IPC finishes cleanly inside a 4,000ms budget
  const f = await scriptedMcp(t, { operationTimeout: 60_000 });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const chunks: string[] = [];
  f.chrome.handle('Input.insertText', async (p) => {
    await sleep(15);
    chunks.push(String(p.text ?? ''));
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'code-el' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const longCode = Array.from(
    { length: 70 },
    (_, i) => `    ans += dp[${i}] * (i + 1) // line ${i}`,
  ).join('\n');
  expect(longCode.length).toBeGreaterThan(2000);
  const el = new Element(tab.mainFrame, 60, tab.mainFrame.generation, tab.session);
  const t0 = performance.now();
  await el.fill(longCode, { cadence: 'chunked', timeout: 4000 });
  const elapsed = performance.now() - t0;
  expect(chunks.join('')).toBe(longCode);
  expect(chunks.length).toBeGreaterThan(5);
  expect(chunks.length).toBeLessThanOrEqual(45);
  expect(elapsed).toBeLessThan(4000);

  // 2. browser_act(fill)({ cadence: 'chunked' }) automatically receives up to 30s when operationTimeout is 60s
  const seenTimeouts: Array<number | undefined> = [];
  t.mock.method(
    Element.prototype,
    'fill',
    async function (_text: string, opts?: { timeout?: number }) {
      seenTimeouts.push(opts?.timeout);
    },
  );
  const ref = f.session.addRef(el);
  await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref, text: 'hello', cadence: 'instant' }],
  });
  await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref, text: 'hello', cadence: 'chunked' }],
  });
  expect(seenTimeouts[0]!).toBeLessThanOrEqual(10_000);
  expect(seenTimeouts[1]!).toBeGreaterThan(20_000);
  expect(seenTimeouts[1]!).toBeLessThanOrEqual(30_000);

  // 3. Explicit defaultTimeout on BrowserMcpOptions applies across tools (clamped to operationTimeout)
  const custom = await scriptedMcp(t, { operationTimeout: 60_000, defaultTimeout: 45_000 });
  const listed = await custom.client.listTools();
  const waitTool = listed.tools.find((item) => item.name === 'browser_wait');
  expect((waitTool?.inputSchema.properties as Record<string, any>)?.timeout?.default).toBe(45_000);
  expect(() => new BrowserSessionManager({ defaultTimeout: 0 })).toThrow(RangeError);
});

test('chunked fill uses indent-safe chunk boundaries preventing auto-indent stacking in code editors', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  tab.setInputPolicy({ mode: 'human', seed: 42 });

  const chunks: string[] = [];
  let simulatedAutoIndentBuffer = '';
  f.chrome.handle('Input.insertText', (p) => {
    const piece = String(p.text ?? '');
    chunks.push(piece);
    // Simulate a code editor that appends auto-indent whenever an insertText chunk ends with a newline.
    simulatedAutoIndentBuffer += piece;
    if (piece.endsWith('\n') || piece.endsWith('\r')) {
      simulatedAutoIndentBuffer += '    ';
    }
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'editor-indent' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const nestedCode = [
    '#include <bits/stdc++.h>',
    'using namespace std;',
    '',
    'long long solve(int n) {',
    '    long long ans = 0;',
    '    for (int i = 1; i <= n; i++) {',
    '        if (i % 2 == 1) {',
    '            ans += 1LL * i * i;',
    '        } else {',
    '            ans -= i;',
    '        }',
    '    }',
    '    ',
    '    return ans;',
    '}',
  ].join('\n');

  const el = new Element(tab.mainFrame, 71, tab.mainFrame.generation, tab.session);
  await el.fill(nestedCode, { cadence: 'chunked' });

  expect(chunks.length).toBeGreaterThan(5);
  expect(chunks.join('')).toBe(nestedCode);
  // 1. No non-final chunk may end with \n or \r.
  for (let i = 0; i < chunks.length - 1; i++) {
    expect(chunks[i]!.endsWith('\n')).toBe(false);
    expect(chunks[i]!.endsWith('\r')).toBe(false);
  }
  // 2. No non-first chunk may start with \n, \r, or inside leading line indentation.
  let lineHasNonWs = false;
  for (let i = 0; i < chunks.length; i++) {
    const piece = chunks[i]!;
    if (i > 0) {
      expect(piece.startsWith('\n')).toBe(false);
      expect(piece.startsWith('\r')).toBe(false);
      expect(lineHasNonWs).toBe(true);
    }
    for (const ch of piece) {
      if (ch === '\n' || ch === '\r') lineHasNonWs = false;
      else if (ch !== ' ' && ch !== '\t') lineHasNonWs = true;
    }
  }
  // 3. Simulated auto-indenting editor receives verbatim code with zero indent stacking.
  expect(simulatedAutoIndentBuffer).toBe(nestedCode);

  // 4. CRLF and trailing whitespace-only line preserve exact code without dangling newline chunks.
  chunks.length = 0;
  const crlfCode = [
    'def f(x, y):',
    '    if x > 0 and y > 0:',
    '        return x * 2 + y * 3',
    '    return x - y',
    '    ',
    '',
  ].join('\r\n');
  await el.fill(crlfCode, { cadence: 'chunked' });
  expect(chunks.join('')).toBe(crlfCode);
  for (let i = 0; i < chunks.length - 1; i++) {
    expect(/[\r\n]$/.test(chunks[i]!)).toBe(false);
    expect(/^[\r\n]/.test(chunks[i + 1]!)).toBe(false);
  }
});

test('InputPolicy.fillCadence configures auto/chunked pacing and inherits into browser_act steps', async (t) => {
  const f = await scriptedMcp(t, {
    operationTimeout: 60_000,
    extensions: ['downloads', 'evaluate', 'handoff', 'admin'],
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const chunks: string[] = [];
  f.chrome.handle('Input.insertText', (p) => {
    chunks.push(String(p.text ?? ''));
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'policy-el' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const el = new Element(tab.mainFrame, 72, tab.mainFrame.generation, tab.session);
  const ref = f.session.addRef(el);
  const multiLine = [
    'function sum(values) {',
    '    return values.reduce((acc, item) => acc + item, 0);',
    '}',
  ].join('\n');

  // 1. Configure fillCadence: 'auto' via browser_admin(input_policy_set) in human mode
  const polAuto = reported(
    await f.tool('browser_admin', {
      command: {
        action: 'input_policy_set',
        tabId,
        policy: { mode: 'human', seed: 7, fillCadence: 'auto' },
      },
    }),
  );
  expect(polAuto.policy.fillCadence).toBe('auto');

  // Short single-line text stays instant (1 insertText)
  chunks.length = 0;
  expect(
    (await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: 'hello world' }] }))
      .isError,
  ).toBeFalsy();
  expect(chunks).toEqual(['hello world']);

  // Multi-line text automatically switches to chunked when cadence is omitted
  chunks.length = 0;
  expect(
    (await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: multiLine }] }))
      .isError,
  ).toBeFalsy();
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.join('')).toBe(multiLine);

  // Explicit cadence: 'instant' overrides policy fillCadence: 'auto'
  chunks.length = 0;
  expect(
    (
      await f.tool('browser_act', {
        tabId,
        steps: [{ action: 'fill', ref, text: multiLine, cadence: 'instant' }],
      })
    ).isError,
  ).toBeFalsy();
  expect(chunks).toEqual([multiLine]);

  // In instant mode, fillCadence: 'auto' keeps multi-line fills instant
  await f.tool('browser_admin', {
    command: {
      action: 'input_policy_set',
      tabId,
      policy: { mode: 'instant', fillCadence: 'auto' },
    },
  });
  chunks.length = 0;
  expect(
    (await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: multiLine }] }))
      .isError,
  ).toBeFalsy();
  expect(chunks).toEqual([multiLine]);

  // 2. Policy fillCadence: 'chunked' expands omitted MCP timeout and passes undefined cadence to Element.fill
  const polChunked = reported(
    await f.tool('browser_admin', {
      command: {
        action: 'input_policy_set',
        tabId,
        policy: { mode: 'human', fillCadence: 'chunked' },
      },
    }),
  );
  expect(polChunked.policy.fillCadence).toBe('chunked');

  const seenCalls: Array<{ cadence: unknown; timeout: number | undefined }> = [];
  t.mock.method(
    Element.prototype,
    'fill',
    async function (_text: string, opts?: { cadence?: unknown; timeout?: number }) {
      seenCalls.push({ cadence: opts?.cadence, timeout: opts?.timeout });
    },
  );
  await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref, text: multiLine }],
    waitFor: 'none',
  });
  expect(seenCalls).toHaveLength(1);
  expect(seenCalls[0]!.cadence).toBeUndefined();
  expect(seenCalls[0]!.timeout).toBeGreaterThan(20_000);
  expect(seenCalls[0]!.timeout).toBeLessThanOrEqual(30_000);

  // Legacy object fillCadence is rejected by MCP schema validation
  expect(
    (
      await f.tool('browser_admin', {
        command: {
          action: 'input_policy_set',
          tabId,
          policy: { mode: 'human', fillCadence: { mode: 'chunked', maxDurationMs: 20_000 } },
        },
      })
    ).isError,
  ).toBe(true);

  // Policy fillDelay round-trips through MCP input_policy_set and rejects reversed / out-of-range pairs
  const polDelay = reported(
    await f.tool('browser_admin', {
      command: {
        action: 'input_policy_set',
        tabId,
        policy: { mode: 'human', fillCadence: 'auto', fillDelay: [250, 500] },
      },
    }),
  );
  expect(polDelay.policy.fillDelay).toEqual([250, 500]);
  for (const bad of [
    [500, 250],
    [0, 10_001],
  ]) {
    expect(
      (
        await f.tool('browser_admin', {
          command: {
            action: 'input_policy_set',
            tabId,
            policy: { fillDelay: bad },
          },
        })
      ).isError,
    ).toBe(true);
  }
});

test('chunked fill detects mid-fill focus loss and stops without sending remaining chunks', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const chunks: string[] = [];
  let focusRemaining = true;

  f.chrome.handle('Input.insertText', (p) => {
    chunks.push(String(p.text ?? ''));
    // Lose focus immediately after the 2nd chunk is sent
    if (chunks.length >= 2) focusRemaining = false;
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'focus-loss-el' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: focusRemaining } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const code = Array.from({ length: 8 }, (_, i) => `    int value_${i} = ${i} * 10;`).join('\n');
  const el = new Element(tab.mainFrame, 73, tab.mainFrame.generation, tab.session);

  let caught: unknown;
  try {
    await el.fill(code, { cadence: 'chunked' });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(InputActionError);
  const actionErr = caught as InputActionError;
  expect(actionErr.cause).toBeInstanceOf(ActionabilityError);
  expect(actionErr.cause instanceof Error ? actionErr.cause.message : '').toMatch(
    /lost focus mid-insertion after 2\/\d+ chunks/,
  );
  // Remaining chunks were NEVER sent after focus was lost!
  expect(chunks).toHaveLength(2);

  // Over MCP browser_act fill, mid-fill focus loss returns non-retryable structured error
  chunks.length = 0;
  focusRemaining = true;
  const ref = f.session.addRef(el);
  const mcpRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref, text: code, cadence: 'chunked' }],
  });
  expect(mcpRes.isError).toBe(true);
  const errBody = reported(mcpRes);
  expect(errBody.retryable).toBe(false);
  expect(errBody.causeError).toBe('ActionabilityError');
  expect(String(errBody.message)).toMatch(/lost focus mid-insertion after 2\/\d+ chunks/);
  expect(chunks).toHaveLength(2);
});

test('proxy <textarea> omits misleading value in readElementControlValue and annotates fill/type receipts with valueOmitted', async (t) => {
  // 1. Direct browser-runtime verification in an isolated browser-like VM context.
  type MockStyle = {
    display?: string;
    visibility?: string;
    opacity?: string;
    clip?: string;
    clipPath?: string;
    position?: string;
    overflow?: string;
    overflowX?: string;
    overflowY?: string;
  };
  type MockRect = {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  class MockBaseEl {
    nodeType = 1;
    tagName = 'DIV';
    id = '';
    isContentEditable = false;
    readOnly = false;
    parentElement: MockBaseEl | null = null;
    children: MockBaseEl[] = [];
    attrs: Record<string, string> = {};
    styleObj: MockStyle = {};
    rectObj: MockRect = { left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120 };
    matches(_selector?: string) {
      return false;
    }
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
    hasAttribute(name: string) {
      return Object.hasOwn(this.attrs, name);
    }
    closest(selector: string): MockBaseEl | null {
      const roles = Array.from(selector.matchAll(/\[role="([^"]+)"\]/g), (m) => m[1]!);
      for (let cur: MockBaseEl | null = this; cur; cur = cur.parentElement) {
        if (roles.includes(cur.attrs.role ?? '')) return cur;
      }
      return null;
    }
    contains(other: MockBaseEl | null): boolean {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    getRootNode(): { activeElement: MockBaseEl | null } {
      return rootDoc;
    }
    querySelectorAll(): MockBaseEl[] {
      return [];
    }
    getBoundingClientRect() {
      return this.rectObj;
    }
    focus() {
      rootDoc.activeElement = this;
    }
    select() {}
  }
  const rootDoc: { activeElement: MockBaseEl | null } = { activeElement: null };
  class MockInput extends MockBaseEl {
    override tagName = 'INPUT';
    type = 'text';
    value = '';
    checked = false;
  }
  class MockTextArea extends MockBaseEl {
    override tagName = 'TEXTAREA';
    value = '';
  }
  class MockSelect extends MockBaseEl {
    override tagName = 'SELECT';
    multiple = false;
    value = '';
    selectedOptions: Array<{ value: string }> = [];
  }
  const body = new MockBaseEl();
  body.tagName = 'BODY';
  const ctx = vm.createContext({
    HTMLInputElement: MockInput,
    HTMLTextAreaElement: MockTextArea,
    HTMLSelectElement: MockSelect,
    document: { body },
    getComputedStyle: (el: MockBaseEl) => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      clip: 'auto',
      clipPath: 'none',
      position: 'static',
      overflow: el.styleObj.overflow ?? 'visible',
      overflowX: el.styleObj.overflowX ?? el.styleObj.overflow ?? 'visible',
      overflowY: el.styleObj.overflowY ?? el.styleObj.overflow ?? 'visible',
      ...el.styleObj,
    }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  });
  const runRead = vm.runInContext(`(${readElementControlValue.toString()})`, ctx) as (
    el: MockBaseEl,
    childTarget?: { path: number[]; tag: string; id?: string; name?: string } | null,
  ) => unknown;
  const runPrep = vm.runInContext(`(${prepareEditableElement.toString()})`, ctx) as (
    el: MockBaseEl,
    opts: { op: 'fill' | 'type'; selectContent: boolean; strategy: 'auto' | 'dom' | 'shortcut' },
  ) => Record<string, unknown>;

  const makeTextarea = (
    value: string,
    opts: {
      rect?: Partial<MockRect>;
      style?: MockStyle;
      attrs?: Record<string, string>;
      parent?: MockBaseEl;
    } = {},
  ) => {
    const ta = new MockTextArea();
    ta.value = value;
    ta.parentElement = opts.parent ?? body;
    if (opts.rect) ta.rectObj = { ...ta.rectObj, ...opts.rect };
    if (opts.style) ta.styleObj = opts.style;
    if (opts.attrs) ta.attrs = opts.attrs;
    return ta;
  };

  // Ordinary visible <textarea>, scrolled-off-top <textarea>, and visible <textarea> under role="application"
  // must all preserve their exact value.
  const normalTa = makeTextarea('real form value');
  expect(runRead(normalTa)).toBe('real form value');
  expect(runPrep(normalTa, { op: 'fill', selectContent: true, strategy: 'auto' })).toMatchObject({
    ok: true,
    mode: 'dom',
    proxyTextarea: false,
  });

  const scrolledOffTa = makeTextarea('scrolled value', {
    rect: { top: -240, bottom: -120, width: 300, height: 120 },
  });
  expect(runRead(scrolledOffTa)).toBe('scrolled value');
  expect(
    runPrep(scrolledOffTa, { op: 'fill', selectContent: true, strategy: 'auto' }),
  ).toMatchObject({ ok: true, mode: 'shortcut', proxyTextarea: false });

  const appShell = new MockBaseEl();
  appShell.parentElement = body;
  appShell.attrs = { role: 'application' };
  const visibleInAppTa = makeTextarea('visible inside app shell', { parent: appShell });
  expect(runRead(visibleInAppTa)).toBe('visible inside app shell');
  expect(
    runPrep(visibleInAppTa, { op: 'fill', selectContent: true, strategy: 'auto' }),
  ).toMatchObject({ ok: true, mode: 'shortcut', proxyTextarea: false });

  // Wrapper container around a normal visible <textarea> (even inside role="application") must
  // read the exact target child via childTarget (never a sibling when focus shifts) and never
  // report proxyTextarea=true.
  const normalWrapper = new MockBaseEl();
  normalWrapper.parentElement = appShell;
  normalWrapper.attrs = { role: 'textbox' };
  normalWrapper.matches = (selector?: string) => Boolean(selector?.includes('[role="textbox"]'));
  const wrappedNormalTa = makeTextarea('wrapped form text', { parent: normalWrapper });
  wrappedNormalTa.id = 'field-a';
  const siblingInput = new MockInput();
  siblingInput.parentElement = normalWrapper;
  siblingInput.id = 'field-b';
  siblingInput.value = 'sibling secret';
  normalWrapper.children = [wrappedNormalTa, siblingInput];
  normalWrapper.querySelectorAll = () => [wrappedNormalTa];
  const normalPrep = runPrep(normalWrapper, {
    op: 'fill',
    selectContent: true,
    strategy: 'auto',
  });
  expect(normalPrep).toMatchObject({
    ok: true,
    mode: 'shortcut',
    resolvedToChild: true,
    proxyTextarea: false,
    childTarget: { path: [0], tag: 'TEXTAREA', id: 'field-a' },
  });
  const normalChildTarget = normalPrep.childTarget as {
    path: number[];
    tag: string;
    id?: string;
  };
  expect(runRead(normalWrapper)).toBeNull();
  // Synchronous focus shift to sibling B inside the same container must STILL read A, never B!
  siblingInput.focus();
  expect(runRead(normalWrapper, normalChildTarget)).toBe('wrapped form text');
  // If A is removed and sibling B shifts into index 0, tag/id mismatch must return null, never B!
  normalWrapper.children = [siblingInput];
  expect(runRead(normalWrapper, normalChildTarget)).toBeNull();

  // Wrapper container around a true collapsed proxy <textarea> returns null even via childTarget
  // and reports proxyTextarea=true.
  const proxyWrapper = new MockBaseEl();
  proxyWrapper.parentElement = body;
  const wrappedProxyTa = makeTextarea('   ', {
    parent: proxyWrapper,
    rect: { width: 1, height: 1, right: 1, bottom: 1 },
  });
  proxyWrapper.children = [wrappedProxyTa];
  proxyWrapper.querySelectorAll = () => [wrappedProxyTa];
  const proxyPrep = runPrep(proxyWrapper, { op: 'fill', selectContent: true, strategy: 'auto' });
  expect(proxyPrep).toMatchObject({
    ok: true,
    mode: 'shortcut',
    resolvedToChild: true,
    proxyTextarea: true,
    childTarget: { path: [0], tag: 'TEXTAREA' },
  });
  expect(
    runRead(proxyWrapper, proxyPrep.childTarget as { path: number[]; tag: string }),
  ).toBeNull();

  // Axis mismatch (overflow-x: hidden with wide width and short height) and distant ancestor (> 6 levels)
  // must not trigger false-positive proxy detection.
  const axisMismatchParent = new MockBaseEl();
  axisMismatchParent.parentElement = body;
  axisMismatchParent.styleObj = { overflowX: 'hidden', overflowY: 'visible' };
  axisMismatchParent.rectObj = { left: 0, top: 0, right: 300, bottom: 8, width: 300, height: 8 };
  const axisMismatchTa = makeTextarea('axis mismatch visible', { parent: axisMismatchParent });
  expect(runRead(axisMismatchTa)).toBe('axis mismatch visible');
  expect(
    runPrep(axisMismatchTa, { op: 'fill', selectContent: true, strategy: 'auto' }),
  ).toMatchObject({ ok: true, mode: 'dom', proxyTextarea: false });

  const distantCollapsed = new MockBaseEl();
  distantCollapsed.parentElement = body;
  distantCollapsed.styleObj = { overflow: 'hidden' };
  distantCollapsed.rectObj = { left: 0, top: 0, right: 2, bottom: 2, width: 2, height: 2 };
  let chain: MockBaseEl = distantCollapsed;
  for (let i = 0; i < 6; i++) {
    const hop = new MockBaseEl();
    hop.parentElement = chain;
    chain = hop;
  }
  const distantTa = makeTextarea('distant ancestor visible', { parent: chain });
  expect(runRead(distantTa)).toBe('distant ancestor visible');
  expect(runPrep(distantTa, { op: 'fill', selectContent: true, strategy: 'auto' })).toMatchObject({
    ok: true,
    mode: 'dom',
    proxyTextarea: false,
  });

  // Proxy <textarea> patterns must return null from readElementControlValue and flag proxyTextarea: true.
  const codeHost = new MockBaseEl();
  codeHost.parentElement = body;
  codeHost.attrs = { role: 'code' };

  const cmWrapper = new MockBaseEl();
  cmWrapper.parentElement = body;
  cmWrapper.styleObj = { overflow: 'hidden', position: 'relative' };
  cmWrapper.rectObj = { left: 10, top: 10, right: 13, bottom: 10, width: 3, height: 0 };

  const proxyCases = [
    makeTextarea('    ', { rect: { width: 1, height: 1, right: 1, bottom: 1 } }),
    makeTextarea('    ', { style: { opacity: '0' } }),
    makeTextarea('    ', { style: { clip: 'rect(0px, 0px, 0px, 0px)' } }),
    makeTextarea('    ', { style: { clipPath: 'inset(50%)' } }),
    makeTextarea('    ', { attrs: { role: 'code' } }),
    makeTextarea('    ', { parent: codeHost }),
    makeTextarea('    ', {
      style: { position: 'absolute' },
      rect: { left: -9999, right: -9699, top: 0, bottom: 20, width: 300, height: 20 },
    }),
    makeTextarea('    ', {
      parent: cmWrapper,
      style: { position: 'absolute' },
      rect: { left: 10, top: 0, right: 1010, bottom: 16, width: 1000, height: 16 },
    }),
  ];
  for (const proxyTa of proxyCases) {
    expect(runRead(proxyTa)).toBeNull();
    expect(runPrep(proxyTa, { op: 'fill', selectContent: true, strategy: 'auto' })).toMatchObject({
      ok: true,
      mode: 'shortcut',
      proxyTextarea: true,
    });
  }

  // 2. End-to-end MCP browser_act(fill) and browser_act(type) receipts omit value and report valueOmitted.
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  let targetIsProxy = true;
  let targetResolvedToChild = false;
  let lastChildTargetArg: unknown;
  let lastReadObjectId: unknown;
  let readThrows = false;
  let navigateDuringRead = false;
  f.chrome.handle('DOM.resolveNode', (p) => ({
    object: {
      type: 'object',
      objectId: p?.backendNodeId === 81 ? 'child-ta-obj' : 'ta-obj',
    },
  }));
  f.chrome.handle('DOM.describeNode', (p) => {
    if (p?.objectId === 'child-ta-obj') {
      return {
        node: {
          nodeId: 81,
          backendNodeId: 81,
          nodeType: 1,
          nodeName: 'TEXTAREA',
          localName: 'textarea',
          nodeValue: '',
        },
      };
    }
    throw new Error(`Unexpected describeNode objectId: ${String(p?.objectId)}`);
  });
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('function readPostEditControlInPage(')) {
      lastReadObjectId = p.objectId;
      if (navigateDuringRead) {
        f.chrome.commitNavigation(tab.session.id!, 'https://navigated.test/');
        return { result: { type: 'object', value: { value: null, isProxy: false } } };
      }
      if (readThrows) {
        return {
          exceptionDetails: {
            exceptionId: 1,
            text: 'Cannot find context with specified id',
            lineNumber: 0,
            columnNumber: 0,
          },
          result: { type: 'object', subtype: 'error', description: 'context gone' },
        };
      }
      return targetIsProxy
        ? { result: { type: 'object', value: { value: null, isProxy: true } } }
        : { result: { type: 'object', value: { value: 'hello world', isProxy: false } } };
    }
    if (fn.startsWith('function(t){return (') && fn.includes('resolveEditableChildInPage')) {
      lastChildTargetArg = p.arguments?.[0]?.value;
      return { result: { type: 'object', objectId: 'child-ta-obj' } };
    }
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: {
          ok: true,
          mode: targetIsProxy ? 'shortcut' : 'dom',
          hadSelection: true,
          resolvedToChild: targetResolvedToChild,
          ...(targetResolvedToChild
            ? { childTarget: { path: [0], tag: 'TEXTAREA', id: 'field-a' } }
            : {}),
          proxyTextarea: targetIsProxy,
        },
      },
    };
  });

  const el = new Element(tab.mainFrame, 80, tab.mainFrame.generation, tab.session);
  const ref = f.session.addRef(el);

  const proxyFill = reported(
    await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: 'int main() {}' }] }),
  ).stepResults[0];
  expect('value' in proxyFill).toBe(false);
  expect(proxyFill.valueOmitted).toBe('proxy-textarea');

  const proxyType = reported(
    await f.tool('browser_act', { tabId, steps: [{ action: 'type', ref, text: 'x' }] }),
  ).stepResults[0];
  expect('value' in proxyType).toBe(false);
  expect(proxyType.valueOmitted).toBe('proxy-textarea');

  targetIsProxy = false;
  targetResolvedToChild = true;
  const normalFill = reported(
    await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: 'hello world' }] }),
  ).stepResults[0];
  expect(normalFill.value).toBe('hello world');
  expect('valueOmitted' in normalFill).toBe(false);
  expect(lastChildTargetArg).toEqual({ path: [0], tag: 'TEXTAREA', id: 'field-a' });
  expect(lastReadObjectId).toBe('child-ta-obj');
  targetResolvedToChild = false;

  // If readControlValue fails mid-read on a proxy textarea, do not falsely tag valueOmitted.
  targetIsProxy = true;
  readThrows = true;
  const failedReadFill = reported(
    await f.tool('browser_act', { tabId, steps: [{ action: 'fill', ref, text: 'retry' }] }),
  ).stepResults[0];
  expect('value' in failedReadFill).toBe(false);
  expect('valueOmitted' in failedReadFill).toBe(false);
  readThrows = false;

  // If navigation commits after fill (!stillSameDoc), do not falsely tag valueOmitted: 'proxy-textarea'.
  navigateDuringRead = true;
  const navFillReply = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'fill', ref, text: 'go', submit: true }],
  });
  expect(navFillReply.isError).toBeFalsy();
  const navFill = reported(navFillReply);
  expect(navFill.stoppedEarly).toBe(true);
  expect(navFill.stopReason).toBe('navigated');
  expect('value' in navFill).toBe(false);
  expect('valueOmitted' in navFill).toBe(false);
  navigateDuringRead = false;
});

test('chunked fill avoids splitting after opening brackets/quotes and avoids 1-char tail chunks', async (t) => {
  const f = await scriptedMcp(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const chunks: string[] = [];
  f.chrome.handle('Input.insertText', (p) => {
    chunks.push(String(p.text ?? ''));
  });
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: 'delim-el' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (p) => {
    const fn = String(p.functionDeclaration ?? '');
    if (fn === 'function(){return this.isConnected}')
      return { result: { type: 'boolean', value: true } };
    if (fn.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    return {
      result: {
        type: 'object',
        value: { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild: false },
      },
    };
  });

  const el = new Element(tab.mainFrame, 81, tab.mainFrame.generation, tab.session);
  const samples = [
    'const cfg = {a:[1,2],b:"hello",c:\'world\',d:`tpl`}; const next = {e:[3,4],f:"more"};',
    'fn(alpha("one"),beta([\'two\',`three`]),{key:"val"}) + fn(gamma("four"),delta("five"))',
  ];
  for (const seed of [1, 7, 19]) {
    tab.setInputPolicy({ mode: 'human', seed });
    for (const sample of samples) {
      chunks.length = 0;
      await el.fill(sample, { cadence: 'chunked' });
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(sample);
      for (let i = 0; i < chunks.length - 1; i++) {
        expect(/[({["'`]$/.test(chunks[i]!)).toBe(false);
      }
      for (const piece of chunks) {
        expect(Array.from(piece).length).toBeGreaterThanOrEqual(2);
      }
    }
  }

  // Pure opening-delimiter string must never loop forever or drop characters.
  chunks.length = 0;
  const allOpen = '((((([[[[{{{{""""\'\'\'\'````((((([[[[{{{{';
  await el.fill(allOpen, { cadence: 'chunked' });
  expect(chunks).toEqual([allOpen]);

  // Grapheme-safe chunking never splits ZWJ emoji sequences or CRLF pairs across chunks.
  const graphemeSample = 'ab👩‍💻cd '.repeat(12).trim();
  chunks.length = 0;
  await el.fill(graphemeSample, { cadence: 'chunked' });
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join('')).toBe(graphemeSample);
  expect(chunks.some((piece) => piece.includes('👩‍💻'))).toBe(true);
  for (const piece of chunks) {
    expect(piece.startsWith('\u200d')).toBe(false);
    expect(piece.endsWith('\u200d')).toBe(false);
  }

  const crlfSample =
    'alpha_one\r\n  beta_two\r\n    gamma_three\r\n      delta_four\r\n        epsilon';
  chunks.length = 0;
  await el.fill(crlfSample, { cadence: 'chunked' });
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join('')).toBe(crlfSample);
  for (let i = 0; i < chunks.length - 1; i++) {
    expect(chunks[i]!.endsWith('\r')).toBe(false);
    expect(chunks[i]!.endsWith('\n')).toBe(false);
    expect(chunks[i + 1]!.startsWith('\n')).toBe(false);
    expect(chunks[i + 1]!.startsWith('\r')).toBe(false);
  }
});
