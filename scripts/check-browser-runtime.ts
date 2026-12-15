// Compile-time / static check gate (`npm run check`): verifies that every exported function in
// `src/dom/browser-runtime.ts` is 100% self-contained when serialized via `.toString()` into a
// clean browser-like V8 context with ZERO access to Node.js or module-level bindings.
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
  selectedOptions = [{ value: 'a' }];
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
  private readonly cb: (list: { getEntries(): unknown[] }) => void;
  constructor(cb: (list: { getEntries(): unknown[] }) => void) {
    this.cb = cb;
  }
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
    const pw = Object.assign(new MockHTMLInputElement(), { type: 'password', value: 'secret' });
    assert.equal(compiled(pw), '••••');
    const visibleTextarea = Object.assign(new MockHTMLTextAreaElement(), { value: 'plain text' });
    assert.equal(compiled(visibleTextarea), 'plain text');
    const proxyTextarea = Object.assign(new MockHTMLTextAreaElement(), {
      value: '   ',
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 }),
    });
    assert.equal(compiled(proxyTextarea), null);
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
  } else if (name === 'pageFetch') {
    const res = await compiled({
      id: 'f1',
      url: 'https://example.test/',
      init: {},
      responseType: 'text',
      maxBytes: 1024,
    });
    assert.equal(res.status, 200);
  } else if (name === 'abortPageFetch') {
    assert.equal(compiled('missing'), false);
  } else if (name === 'waitForFrameInPage') {
    const wf = await compiled({ frames: 1, rafTimeoutMs: 20, hiddenDelayMs: 0 });
    assert.equal(wf.mode, 'hidden-timer');
  }
}

console.log(
  `browser-runtime check ok (${exportedEntries.length} isolated browser functions verified)`,
);
