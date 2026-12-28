// Isolated VM smoke-check gate (`npm run check`): serializes every exported function in
// `src/dom/browser-runtime.ts` via `.toString()` into a clean browser-like V8 context without
// Node.js or module-level bindings and exercises representative call paths.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as browserRuntime from '../src/dom/browser-runtime.ts';

const ALLOWED_BROWSER_GLOBALS = new Set([
  'Object',
  'Array',
  'Set',
  'Map',
  'WeakMap',
  'WeakSet',
  'Number',
  'String',
  'Boolean',
  'RegExp',
  'Math',
  'JSON',
  'Promise',
  'Error',
  'TypeError',
  'RangeError',
  'Symbol',
  'Infinity',
  'NaN',
  'undefined',
  'document',
  'window',
  'globalThis',
  'getComputedStyle',
  'getSelection',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'setTimeout',
  'clearTimeout',
  'innerWidth',
  'innerHeight',
  'Node',
  'Date',
  'performance',
  'location',
  'AbortController',
  'Blob',
  'fetch',
  'Uint8Array',
  'btoa',
  'TextDecoder',
  'MutationObserver',
  'PerformanceObserver',
  'Element',
  'HTMLElement',
  'SVGElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLSlotElement',
  'ShadowRoot',
  'Document',
  'Event',
  'XPathResult',
]);

class MockHTMLInputElement {
  nodeType = 1;
  tagName = 'INPUT';
  type = 'text';
  value = 'hello';
  checked = false;
  readOnly = false;
  isContentEditable = false;
  matches() {
    return false;
  }
  getAttribute() {
    return null;
  }
  focus() {}
  select() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 };
  }
}
class MockHTMLTextAreaElement extends MockHTMLInputElement {
  override tagName = 'TEXTAREA';
}
class MockHTMLSelectElement extends MockHTMLInputElement {
  override tagName = 'SELECT';
  multiple = false;
  selectedIndex = 0;
  options: Array<{
    value: string;
    label: string;
    textContent: string;
    selected: boolean;
    matches: () => boolean;
  }>;
  events: string[] = [];
  constructor() {
    super();
    const self = this;
    this.options = [
      { value: 'a', label: 'A', textContent: 'A', selected: true, matches: () => false },
      { value: 'b', label: 'B', textContent: 'B', selected: false, matches: () => false },
    ].map((opt, idx) => ({
      ...opt,
      get selected() {
        return self.selectedIndex === idx;
      },
      set selected(v: boolean) {
        if (v) self.selectedIndex = idx;
      },
    }));
  }
  get selectedOptions() {
    return this.options.filter((o) => o.selected);
  }
  getRootNode(): { activeElement: unknown } {
    return { activeElement: this };
  }
  dispatchEvent(ev: { type: string }) {
    this.events.push(ev.type);
    return true;
  }
}
class MockSVGElement {}
class MockMutationObserver {
  private readonly cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {}
  takeRecords() {
    void this.cb;
    return [];
  }
  disconnect() {}
}
class MockPerformanceObserver {
  constructor(_cb: (list: { getEntries(): unknown[] }) => void) {}
  observe() {}
  disconnect() {}
}

function makeIsolatedBrowserSandbox() {
  const base: Record<string, unknown> = {
    Element: MockHTMLInputElement,
    HTMLElement: MockHTMLInputElement,
    HTMLInputElement: MockHTMLInputElement,
    HTMLTextAreaElement: MockHTMLTextAreaElement,
    HTMLSelectElement: MockHTMLSelectElement,
    SVGElement: MockSVGElement,
    MutationObserver: MockMutationObserver,
    PerformanceObserver: MockPerformanceObserver,
    location: { href: 'https://example.test/' },
    fetch: async () => ({
      url: 'https://example.test/',
      status: 200,
      statusText: 'OK',
      ok: true,
      redirected: false,
      type: 'basic',
      headers: new Map([['content-type', 'text/plain']]),
      body: null,
    }),
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      clip: 'auto',
      clipPath: 'none',
    }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    document: {
      nodeType: 9,
      visibilityState: 'hidden',
      activeElement: null,
      documentElement: { nodeType: 1, tagName: 'HTML' },
      body: {
        nodeType: 1,
        tagName: 'BODY',
        childNodes: [
          {
            nodeType: 3,
            nodeValue: 'Visible sample text',
            parentElement: new MockHTMLInputElement(),
          },
        ],
        querySelectorAll: () => [],
      },
      querySelectorAll: () => [],
      createRange: () => ({ selectNodeContents() {}, collapsed: false }),
    },
    innerWidth: 1280,
    innerHeight: 720,
  };
  const proxy = new Proxy(base, {
    has(_target, prop) {
      if (typeof prop === 'symbol') return prop in base;
      if (!ALLOWED_BROWSER_GLOBALS.has(prop)) {
        throw new ReferenceError(
          `browser-runtime function referenced forbidden external identifier "${prop}"`,
        );
      }
      return prop in base || prop in globalThis;
    },
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop as unknown as string];
      if (!ALLOWED_BROWSER_GLOBALS.has(prop)) {
        throw new ReferenceError(
          `browser-runtime function referenced forbidden external identifier "${prop}"`,
        );
      }
      if (prop in target) return target[prop];
      return (globalThis as Record<string, unknown>)[prop];
    },
  });
  base.globalThis = base;
  return vm.createContext(proxy);
}

const exportedEntries = Object.entries(browserRuntime).filter(([, v]) => typeof v === 'function');
assert.ok(exportedEntries.length >= 6, 'Expected browser-runtime exports');

for (const [name, fn] of exportedEntries) {
  const source = (fn as Function).toString();
  const context = makeIsolatedBrowserSandbox();
  const compiled = vm.runInContext(`(${source})`, context, {
    filename: `browser-runtime:${name}`,
  }) as Function;
  assert.equal(typeof compiled, 'function', `${name} did not compile to a function`);

  // Smoke-execute each serialized function inside the isolated VM so runtime identifier lookups
  // inside branches are also exercised with zero Node scope access!
  const mockEl = new MockHTMLInputElement();
  if (name === 'isElementVisible' || name === 'isElementEnabled') {
    assert.equal(compiled(mockEl), true);
    // Direct Text child of a ShadowRoot (parentElement === null, parentNode.nodeType === 11):
    assert.equal(
      compiled({ nodeType: 3, parentElement: null, parentNode: { nodeType: 11, host: mockEl } }),
      true,
    );
  } else if (name === 'isInComposedTree') {
    assert.equal(compiled(mockEl, mockEl), true);
  } else if (name === 'inspectCheckableElement') {
    assert.deepEqual({ ...compiled(mockEl) }, { ok: false });
  } else if (name === 'prepareEditableElement') {
    const ok = compiled(mockEl, { op: 'fill', selectContent: true, strategy: 'auto' });
    assert.equal(ok.ok, true);
    const bad = Object.assign(new MockHTMLInputElement(), { type: 'checkbox' });
    assert.equal(compiled(bad, { op: 'type', selectContent: false, strategy: 'auto' }).ok, false);
  } else if (name === 'readElementControlValue') {
    assert.equal(compiled(mockEl), 'hello');
    const longInput = Object.assign(new MockHTMLInputElement(), {
      type: 'text',
      value: 'X'.repeat(501),
    });
    assert.equal(compiled(longInput).length, 501);
    const pw = Object.assign(new MockHTMLInputElement(), { type: 'password', value: 'secret' });
    assert.equal(compiled(pw), '••••');
    const visibleTextarea = Object.assign(new MockHTMLTextAreaElement(), { value: 'plain text' });
    assert.equal(compiled(visibleTextarea), 'plain text');
    const proxyTextarea = Object.assign(new MockHTMLTextAreaElement(), {
      value: '   ',
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    });
    assert.equal(compiled(proxyTextarea), null);
  } else if (name === 'readPostEditControlInPage') {
    assert.deepEqual({ ...compiled(mockEl) }, { value: 'hello', isProxy: false });
    const pw = Object.assign(new MockHTMLInputElement(), { type: 'password', value: 'secret' });
    assert.deepEqual({ ...compiled(pw) }, { value: '••••', isProxy: false });
    const visibleTextarea = Object.assign(new MockHTMLTextAreaElement(), { value: 'plain text' });
    assert.deepEqual({ ...compiled(visibleTextarea) }, { value: 'plain text', isProxy: false });
    const proxyTextarea = Object.assign(new MockHTMLTextAreaElement(), {
      value: '   ',
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    });
    assert.deepEqual({ ...compiled(proxyTextarea) }, { value: null, isProxy: true });
    const wrapper = Object.assign(new MockHTMLInputElement(), {
      tagName: 'DIV',
      children: [visibleTextarea],
    });
    assert.deepEqual(
      { ...compiled(wrapper, { path: [0], tag: 'TEXTAREA' }) },
      { value: 'plain text', isProxy: false },
    );
    assert.deepEqual(
      { ...compiled(wrapper, { path: [0], tag: 'INPUT' }) },
      { value: null, isProxy: false },
    );
    const longEditable = {
      nodeType: 1,
      tagName: 'DIV',
      isContentEditable: true,
      textContent: `${'a'.repeat(500)}Z`,
      getAttribute: () => null,
    };
    assert.deepEqual(
      { ...compiled(longEditable, { expected: `${'a'.repeat(500)}Z` }) },
      {
        value: 'a'.repeat(500),
        isProxy: false,
        valueTruncated: true,
        valueLength: 501,
        verified: true,
      },
    );
    assert.deepEqual(
      { ...compiled(longEditable, { expected: `${'a'.repeat(500)}X` }) },
      {
        value: 'a'.repeat(500),
        isProxy: false,
        valueTruncated: true,
        valueLength: 501,
        verified: false,
      },
    );
    assert.deepEqual(
      { ...compiled(pw, { expected: 'secret' }) },
      { value: '••••', isProxy: false },
    );
  } else if (name === 'hasVisibleTextInTree') {
    assert.equal(compiled(null, 'Visible sample'), true);
    assert.equal(compiled(null, 'Missing needle'), false);
  } else if (name === 'isProxyBufferTextarea') {
    const normalTa = new MockHTMLTextAreaElement();
    assert.equal(compiled(normalTa), false);
    const tinyTa = Object.assign(new MockHTMLTextAreaElement(), {
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    });
    assert.equal(compiled(tinyTa), true);
  } else if (name === 'checkComposedHit') {
    assert.equal(compiled(mockEl, mockEl), true);
    const textNode = { nodeType: 3, parentElement: mockEl };
    assert.equal(compiled(mockEl, textNode), true);
    const other = Object.assign(new MockHTMLInputElement(), {
      getRootNode: () => ({ nodeType: 9 }),
    });
    const closedTarget = Object.assign(new MockHTMLInputElement(), {
      getRootNode: () => ({ nodeType: 11, mode: 'closed', host: null }),
    });
    assert.equal(compiled(other, closedTarget), 'closed-shadow');
  } else if (name === 'describeElement') {
    const desc = compiled(mockEl);
    assert.equal(desc.tag, 'input');
    assert.equal(desc.visible, true);
    assert.equal(desc.enabled, true);
  } else if (name === 'checkRefState') {
    assert.equal(
      compiled(Object.assign(new MockHTMLInputElement(), { isConnected: true }), 'enabled'),
      true,
    );
    assert.equal(
      compiled(Object.assign(new MockHTMLInputElement(), { isConnected: false }), 'attached'),
      false,
    );
    assert.equal(
      compiled(Object.assign(new MockHTMLInputElement(), { isConnected: false }), 'detached'),
      true,
    );
    assert.equal(
      compiled(
        Object.assign(new MockHTMLInputElement(), {
          isConnected: true,
          getBoundingClientRect: () => ({
            left: 0,
            top: 0,
            right: 0,
            bottom: 25,
            width: 0,
            height: 25,
          }),
        }),
        'visible',
      ),
      false,
    );
  } else if (name === 'diagnoseObstructionInFrame') {
    const shadow = {
      composedParent: () => null,
      isInComposedTree: (a: unknown, b: unknown) => a === b,
    };
    assert.equal(compiled(shadow, { sameFrame: true }, [mockEl, mockEl]), null);
    assert.equal(compiled(shadow, { sameFrame: false }, [mockEl]).tag, 'input');
  } else if (name === 'observeSpaQuietWindow') {
    const out = await compiled(40);
    assert.deepEqual({ ...out }, { mutated: false, resources: 0 });
  } else if (name === 'startClickEffectProbe') {
    const connectedEl = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      getRootNode: () => context.document,
    });
    assert.equal(compiled(connectedEl, { id: 'p1', ttlMs: 500 }), true);
    const finish = vm.runInContext(
      `(${browserRuntime.finishClickEffectProbe.toString()})`,
      context,
    );
    const snap = finish('p1');
    assert.deepEqual(
      { ...snap },
      {
        mutated: false,
        stateChanged: false,
        focusChanged: false,
        urlChanged: false,
        dialogOpened: false,
      },
    );
  } else if (name === 'finishClickEffectProbe') {
    assert.equal(compiled('missing'), null);
  } else if (name === 'readElementStateInPage') {
    const input = Object.assign(new MockHTMLInputElement(), {
      tagName: 'INPUT',
      type: 'password',
      value: 's3cr3t',
      disabled: false,
      readOnly: false,
      isConnected: true,
    });
    const st = compiled(input);
    assert.equal(st.tag, 'input');
    assert.equal(st.value, '••••');
    assert.equal(st.visible, true);
    const zeroWidth = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 0, height: 20 }),
    });
    assert.equal(compiled(zeroWidth).visible, false);
    const zeroHeight = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 20, height: 0 }),
    });
    assert.equal(compiled(zeroHeight).visible, false);
    const hiddenByCheckVisibility = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      checkVisibility: () => false,
    });
    assert.equal(compiled(hiddenByCheckVisibility).visible, false);
  } else if (name === 'resolveEditableChildInPage') {
    const inner = { nodeType: 1, tagName: 'INPUT', id: 'f', children: [] };
    const wrap = { nodeType: 1, tagName: 'DIV', children: [inner] };
    assert.equal(compiled(wrap, { tag: 'INPUT', path: [0], id: 'f' }), inner);
    assert.equal(compiled(wrap, { tag: 'TEXTAREA', path: [0] }), null);
  } else if (name === 'checkElementValueInPage') {
    const pwd = Object.assign(new MockHTMLInputElement(), {
      tagName: 'INPUT',
      type: 'password',
      value: 's3cr3t',
      isConnected: true,
    });
    const checked = compiled(pwd, 's3cr3t');
    assert.equal(checked.matches, true);
    assert.equal(checked.isPassword, true);
    assert.equal(checked.preview, undefined);
    const plain = Object.assign(new MockHTMLInputElement(), {
      tagName: 'INPUT',
      type: 'text',
      value: 'hello',
      isConnected: true,
    });
    assert.equal(compiled(plain, { expected: 'hello', includePreview: false }).preview, undefined);
    assert.equal(compiled(plain, { expected: 'hello', includePreview: true }).preview, 'hello');
    const proxyTa = Object.assign(new MockHTMLTextAreaElement(), {
      tagName: 'TEXTAREA',
      value: 'hello',
      isConnected: true,
      getAttribute: (k: string) => (k === 'role' ? 'code' : null),
    });
    const proxyChecked = compiled(proxyTa, 'hello');
    assert.equal(proxyChecked.isProxy, true);
    assert.equal(proxyChecked.matches, false);
    const wrap = {
      nodeType: 1,
      tagName: 'DIV',
      textContent: 'OK',
      isConnected: true,
      children: [{ nodeType: 1, tagName: 'INPUT', value: '', isConnected: true }],
    };
    const wrapped = compiled(wrap, { expected: 'OK', childTarget: { tag: 'INPUT', path: [0] } });
    assert.equal(wrapped.connected, true);
    assert.equal(wrapped.matches, false);
    assert.equal(wrapped.length, 0);
  } else if (name === 'pageFetch') {
    const res = await compiled({
      id: 'f1',
      url: 'https://example.test/',
      init: {},
      responseType: 'text',
      maxBytes: 1024,
    });
    assert.equal(res.status, 200);
    const rej = await compiled({
      id: 'f2',
      url: 'https://example.test/',
      init: {},
      responseType: 'text',
      maxBytes: 1024,
      rejectContentTypes: ['text/plain'],
    });
    assert.equal(rej.rejectedContentType, 'text/plain');
  } else if (name === 'pageFetchBlob') {
    const res = await compiled({
      id: 'fb1',
      url: 'https://example.test/',
      init: {},
      maxBytes: 1024,
      requireOk: true,
    });
    assert.equal(res.status, 200);
    assert.equal(res.size, 0);
    const rej = await compiled({
      id: 'fb2',
      url: 'https://example.test/',
      init: {},
      maxBytes: 1024,
      requireOk: true,
      rejectContentTypes: ['text/*'],
    });
    assert.equal(rej.rejectedContentType, 'text/plain');
    assert.equal(rej.kind, 'none');
  } else if (name === 'readFetchMetaInPage') {
    const meta = compiled.call({
      url: 'https://example.test/a',
      status: 200,
      statusText: 'OK',
      ok: true,
      redirected: false,
      type: 'basic',
      headers: { 'content-type': 'text/plain' },
      mediaType: 'text/plain',
      size: 4,
      kind: 'buffer',
    });
    assert.equal(meta.status, 200);
    assert.equal(meta.mediaType, 'text/plain');
    assert.equal(meta.rejectedContentType, '');
  } else if (name === 'readFetchBlobChunkInPage') {
    const bytes = new Uint8Array([72, 105, 33]);
    assert.equal(await compiled.call({ kind: 'buffer', data: bytes }, 0, 3), 'SGkh');
    assert.equal(
      await compiled.call(
        {
          kind: 'blob',
          data: {
            slice: (s: number, e: number) => ({
              arrayBuffer: async () => bytes.slice(s, e).buffer,
            }),
          },
        },
        0,
        2,
      ),
      'SGk=',
    );
  } else if (name === 'abortPageFetch') {
    assert.equal(compiled('missing'), false);
  } else if (name === 'waitForFrameInPage') {
    const wf = await compiled({ frames: 1, rafTimeoutMs: 20, hiddenDelayMs: 0 });
    assert.equal(wf.mode, 'hidden-timer');
  } else if (name === 'isEditableTargetFocusedInPage') {
    const doc: { activeElement: unknown } = { activeElement: null };
    const input = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      getRootNode: () => doc,
    });
    doc.activeElement = input;
    assert.equal(compiled(input, false), true);
    const other = Object.assign(new MockHTMLInputElement(), {
      isConnected: true,
      getRootNode: () => doc,
    });
    doc.activeElement = other;
    assert.equal(compiled(input, false), false);
    // Rich text contenteditable host: allow inner paragraph, reject nested input inside non-editable island.
    const nestedInput = Object.assign(new MockHTMLInputElement(), {
      tagName: 'INPUT',
      isConnected: true,
      isContentEditable: false,
      getRootNode: () => doc,
      parentElement: null as unknown,
    });
    const island = {
      tagName: 'SPAN',
      isContentEditable: false,
      contentEditable: 'false',
      parentElement: null as unknown,
    };
    const para = {
      tagName: 'P',
      isContentEditable: true,
      contentEditable: 'inherit',
      parentElement: null as unknown,
    };
    const editor = {
      tagName: 'DIV',
      isConnected: true,
      isContentEditable: true,
      getRootNode: () => doc,
      contains: (node: unknown) => node === para || node === island || node === nestedInput,
    };
    nestedInput.parentElement = island;
    island.parentElement = editor;
    para.parentElement = editor;
    doc.activeElement = para;
    assert.equal(compiled(editor, false), true);
    doc.activeElement = nestedInput;
    assert.equal(compiled(editor, false), false);
  } else if (name === 'inspectSelectElement') {
    const sel = new MockHTMLSelectElement();
    let focusCalls = 0;
    sel.focus = () => {
      focusCalls++;
    };
    assert.deepEqual(
      { ...compiled(sel, { requested: ['b'], human: false }) },
      {
        ok: true,
        mode: 'dom',
      },
    );
    assert.deepEqual(
      { ...compiled(sel, { requested: ['a'], human: true }) },
      {
        ok: true,
        mode: 'noop',
        values: ['a'],
      },
    );
    assert.equal(compiled(sel, { requested: ['b'], human: true }).mode, 'keyboard');
    assert.equal(focusCalls, 0);
  } else if (name === 'focusSelectElement') {
    const doc: { activeElement: unknown } = { activeElement: null };
    const sel = new MockHTMLSelectElement();
    let focusCalls = 0;
    sel.getRootNode = () => doc;
    sel.focus = () => {
      focusCalls++;
      doc.activeElement = sel;
    };
    assert.equal(compiled(sel), true);
    assert.equal(focusCalls, 1);
    const unfocusable = new MockHTMLSelectElement();
    unfocusable.getRootNode = () => ({ activeElement: null });
    assert.equal(compiled(unfocusable), false);
    assert.equal(compiled(new MockHTMLInputElement()), false);
  } else if (name === 'applyDomSelect') {
    const sel = new MockHTMLSelectElement();
    const out = compiled(sel, { requested: ['b'] });
    assert.equal(out.ok, true);
    assert.deepEqual([...out.values], ['b']);
    assert.deepEqual(sel.events, ['input', 'change']);
  } else if (name === 'applyFallbackSelect') {
    const sel = new MockHTMLSelectElement();
    const out = compiled(sel, { targetValue: 'b', targetIndex: 1 });
    assert.deepEqual([...out], ['b']);
  } else {
    assert.fail(`Unhandled browser-runtime export "${name}" in check-browser-runtime.ts`);
  }
}

console.log(
  `browser-runtime check ok (${exportedEntries.length} isolated browser functions verified)`,
);
