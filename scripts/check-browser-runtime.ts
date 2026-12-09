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
  'Element',
  'HTMLElement',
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

function makeIsolatedBrowserSandbox() {
  const base: Record<string, unknown> = {
    HTMLInputElement: MockHTMLInputElement,
    HTMLTextAreaElement: MockHTMLTextAreaElement,
    HTMLSelectElement: MockHTMLSelectElement,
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
  }
}

console.log(
  `browser-runtime check ok (${exportedEntries.length} isolated browser functions verified)`,
);
