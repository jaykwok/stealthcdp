import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Protocol } from 'devtools-protocol';
import {
  Element,
  InputActionError,
  Keyboard,
  StaleElementError,
  TimeoutError,
  type Tab,
} from '../../src/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { CONTROL, LABEL, scriptDom } from '../fixtures/scripted-dom.ts';

async function scriptedElement() {
  const chrome = await ScriptedChrome.start();
  let tab!: Tab;
  const dom = scriptDom(chrome, () => tab.mainFrame.id);
  const browser = await chrome.connect({ timeout: 2000 });
  tab = browser.tabs[0]!;
  const element = new Element(tab.mainFrame, CONTROL, tab.mainFrame.generation, tab.session);
  return {
    chrome,
    dom,
    tab,
    element,
    async [Symbol.asyncDispose]() {
      await browser.close();
      await chrome.close();
    },
  };
}
const actionFailure = async (operation: Promise<unknown>) => {
  const error = await operation.catch((error: unknown) => error);
  assert.ok(error instanceof InputActionError, String(error));
  return error;
};

test('setChecked checks an unchecked radio and refuses only to uncheck one', async () => {
  await using f = await scriptedElement();
  f.dom.control.radio = true;
  assert.deepEqual(await f.element.setChecked(true), { changed: true, clicked: 'control' });
  assert.deepEqual(f.dom.pressed, [CONTROL]);
  assert.deepEqual(await f.element.setChecked(true), { changed: false });
  const error = await actionFailure(f.element.setChecked(false));
  assert.match(String(error.cause), /radio cannot be unchecked/);
  assert.equal(error.report.dispatched, 0);
  assert.deepEqual(f.dom.pressed, [CONTROL]);
});

test('setChecked clicks the rendered label of a control a click cannot reach', async () => {
  await using f = await scriptedElement();
  f.dom.control.rendered = false;
  f.dom.useLabel = true;
  assert.deepEqual(await f.element.setChecked(true), { changed: true, clicked: 'label' });
  assert.deepEqual(f.dom.pressed, [LABEL]);
});

test('setChecked never clicks the label of a disabled control', async () => {
  await using f = await scriptedElement();
  Object.assign(f.dom.control, { rendered: false, disabled: true });
  f.dom.useLabel = true;
  const error = await actionFailure(f.element.setChecked(true, { timeout: 150 }));
  assert.ok(error.cause instanceof TimeoutError);
  assert.equal(error.report.dispatched, 0);
  assert.deepEqual(f.dom.pressed, []);
});

test('setChecked waits for a disabled control, within its deadline', async () => {
  await using f = await scriptedElement();
  f.dom.control.disabled = true;
  setTimeout(() => (f.dom.control.disabled = false), 60);
  assert.deepEqual(await f.element.setChecked(true, { timeout: 2000 }), {
    changed: true,
    clicked: 'control',
  });
  assert.deepEqual(f.dom.pressed, [CONTROL]);
});

test('setChecked reports a click that did not change the state, without repeating it', async () => {
  await using f = await scriptedElement();
  f.dom.clickChanges = false;
  const error = await actionFailure(f.element.setChecked(true, { timeout: 3000 }));
  assert.match(String(error.cause), /not repeated/);
  assert.deepEqual(f.dom.pressed, [CONTROL]);
});

test('dispatched counts every sent press, release and key', async () => {
  await using f = await scriptedElement();
  const report = await new Keyboard(f.tab.cdp).press('a');
  // rawKeyDown, char and keyUp.
  assert.equal(report.dispatched, 3);
  const keys = f.chrome.commands.filter(({ method }) => method === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 3);
});

test('every locator action queries again and reaches the element', async () => {
  await using f = await scriptedElement();
  const { dom } = f;
  const locator = f.tab.locator('input', { pierce: false });
  assert.equal(await locator.count(), 1);
  assert.equal((await locator.element()).backendNodeId, CONTROL);
  await locator.click();
  assert.deepEqual(dom.pressed, [CONTROL]);
  assert.deepEqual(await locator.hover(), { x: 10, y: 10 });
  await locator.fill('filled');
  await locator.type('t');
  assert.deepEqual(dom.typed, ['filled', 't']);
  dom.control.checked = false;
  assert.deepEqual(await locator.setChecked(true), { changed: true, clicked: 'control' });
  assert.equal(await locator.text(), 'text');
  assert.equal(await locator.attribute('name'), 'value');
  assert.equal(dom.queries, 9);
});

test('a locator runs an action again when the element was replaced before any input', async () => {
  await using f = await scriptedElement();
  f.dom.replaceBeforeInput = true;
  await f.tab.locator('input', { pierce: false }).click({ timeout: 3000 });
  assert.equal(f.dom.queries, 2);
  assert.deepEqual(f.dom.pressed, [CONTROL]);
});

test('a locator never repeats an action once input was sent', async () => {
  await using f = await scriptedElement();
  f.dom.replaceOnPress = true;
  const error = await actionFailure(
    f.tab.locator('input', { pierce: false }).click({ timeout: 3000 }),
  );
  assert.ok(error.report.dispatched > 0);
  assert.equal(f.dom.queries, 1);
  assert.deepEqual(f.dom.pressed, [CONTROL]);
});

test('one locator timeout covers finding the element and reading it', async () => {
  await using f = await scriptedElement();
  f.dom.readDelay = 600;
  for (const read of [
    () => f.tab.locator('input', { pierce: false }).text({ timeout: 120 }),
    () => f.tab.locator('input', { pierce: false }).attribute('name', { timeout: 120 }),
  ]) {
    const started = performance.now();
    await assert.rejects(read(), TimeoutError);
    assert.ok(performance.now() - started < 500);
  }
});

test('a locator read stops on abort, and waits within its timeout for a match', async () => {
  await using f = await scriptedElement();
  f.dom.readDelay = 400;
  const controller = new AbortController();
  const stopped = f.tab.locator('input', { pierce: false }).text({ signal: controller.signal });
  await sleep(40);
  controller.abort(new Error('stop'));
  await assert.rejects(stopped, /stop/);
  f.dom.readDelay = 0;
  f.chrome.replyOnce('Runtime.getProperties', { result: [] });
  assert.equal(
    await f.tab.locator('input', { pierce: false }).attribute('name', { timeout: 2000 }),
    'value',
  );
  f.chrome.handle('Runtime.getProperties', () => ({ result: [] }));
  await assert.rejects(
    f.tab.locator('input', { pierce: false }).text({ timeout: 80 }),
    TimeoutError,
  );
});

test('element reads accept a timeout and signal', async () => {
  await using f = await scriptedElement();
  f.dom.readDelay = 400;
  await assert.rejects(f.element.text({ timeout: 40 }), TimeoutError);
  await assert.rejects(f.element.attribute('name', { timeout: 40 }), TimeoutError);
  await assert.rejects(f.element.html({ signal: AbortSignal.abort(new Error('stop')) }), /stop/);
  f.dom.readDelay = 0;
  assert.equal(await f.element.text({ timeout: 1000 }), 'text');
  assert.equal(await f.element.attribute('name'), 'value');
});

test('setChecked does not press a label once its control becomes disabled', async () => {
  await using f = await scriptedElement();
  Object.assign(f.dom.control, { rendered: false });
  f.dom.useLabel = true;
  f.chrome.handle('Input.dispatchMouseEvent', ({ type }) => {
    if (type === 'mouseMoved') f.dom.control.disabled = true;
    if (type === 'mousePressed') f.dom.pressed.push(LABEL);
  });
  const error = await actionFailure(f.element.setChecked(true, { timeout: 1000 }));
  assert.match(String(error.cause), /became disabled/);
  assert.equal(f.dom.control.disabled, true, 'the pointer reached the label');
  assert.deepEqual(f.dom.pressed, []);
  assert.equal(error.report.dispatched, 0);
});

/** A human-mode element whose geometry reads answer `box` in a 100 × 100 viewport. */
async function placedElement(box: () => Promise<unknown> | unknown) {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'element' } }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.callFunctionOn', async ({ functionDeclaration: code }) => ({
    result: {
      type: 'object',
      value: code === 'function(){return this.isConnected}' ? true : await box(),
    },
  }));
  chrome.handle(
    'Page.getLayoutMetrics',
    () => ({ cssVisualViewport: { clientWidth: 100, clientHeight: 100 } }) as any,
  );
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  return {
    chrome,
    tab,
    element: new Element(tab.mainFrame, 1, tab.mainFrame.generation, tab.session),
    async [Symbol.asyncDispose]() {
      await browser.close();
      await chrome.close();
    },
  };
}

test('human scrolling stops the wheel at its limit, also within a round', async () => {
  // The target never moves, so one round of wheel packets would outlast the limit.
  await using f = await placedElement(() => ({ x: 50, y: 300, w: 100, h: 100 }));
  f.tab.setInputPolicy({
    mode: 'human',
    wheelProfile: 'wheel',
    scrollSteps: [120, 120],
    pause: [0, 0],
  });
  let lastWheel = 0;
  f.chrome.handle('Input.dispatchMouseEvent', ({ type }) => {
    if (type === 'mouseWheel') lastWheel = performance.now();
  });
  const start = performance.now();
  await f.element.scrollIntoView({ timeout: 10_000 });
  assert.ok(lastWheel > start, 'the wheel scrolled');
  assert.ok(lastWheel - start < 4000, `wheel packet at ${Math.round(lastWheel - start)} ms`);
  assert.ok(f.chrome.commands.some((c) => c.method === 'DOM.scrollIntoViewIfNeeded'));
});

test('a standalone scrollIntoView keeps its timeout during the geometry reads', async () => {
  await using f = await placedElement(async () => {
    await sleep(300);
    return { x: 50, y: 50, w: 100, h: 100 };
  });
  f.tab.setInputPolicy({ mode: 'human' });
  await assert.rejects(f.element.scrollIntoView({ timeout: 60 }), TimeoutError);
});

test('a standalone scrollIntoView keeps its timeout during the pause between wheel rounds', async (t) => {
  await using f = await placedElement(() => ({ x: 50, y: 300, w: 100, h: 100 }));
  f.tab.setInputPolicy({ mode: 'human', scrollSteps: [1, 1], pause: [0, 0] });
  // Make the inter-round pause deterministically long (random() -> 10 -> 460ms) so setup
  // WS round-trips never race the timeout before the first wheel packet is sent.
  t.mock.method(f.tab.inputBehavior, 'random', () => 10);
  let wheel = 0;
  f.chrome.handle('Input.dispatchMouseEvent', ({ type }) => {
    if (type === 'mouseWheel') wheel ||= performance.now();
  });
  await assert.rejects(f.element.scrollIntoView({ timeout: 200 }), TimeoutError);
  assert.ok(wheel, 'the wheel scrolled');
  const after = performance.now() - wheel;
  assert.ok(after < 400, `rejected ${Math.round(after)} ms after the wheel`);
});

test('the wheel sends nothing once an async guard outlasts its limit', async () => {
  await using f = await placedElement(() => ({ x: 50, y: 300, w: 100, h: 100 }));
  f.tab.setInputPolicy({ mode: 'human', scrollSteps: [1, 1], pause: [0, 0] });
  // Placing the pointer is the last step before the first packet's guard.
  let placed = false;
  f.chrome.handle('Page.getLayoutMetrics', () => {
    placed = true;
    return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } } as any;
  });
  const sent: string[] = [];
  f.chrome.handle('Input.dispatchMouseEvent', ({ type }) => {
    sent.push(type);
  });
  const until = performance.now() + 80;
  await f.tab.mouse.wheel(0, 100, {
    timeout: 1000,
    until,
    guard: async () => {
      if (placed) await sleep(until - performance.now() + 20);
    },
  });
  assert.deepEqual(sent, []);
});

test('scrolling an element into view calls the caller guard once per wheel event', async () => {
  await using f = await scriptedElement();
  f.tab.setInputPolicy({
    mode: 'human',
    scrollSteps: [1, 1],
    moveSteps: [1, 1],
    moveDuration: [0, 0],
    pause: [0, 0],
  });
  // Below the viewport, and still there after the wheel: one round of wheel events.
  f.dom.box = { x: 50, y: 900, w: 800, h: 600 };
  let checks = 0;
  await f.element.hover({
    guard: (checkpoint) => {
      if (checkpoint.type === 'wheel') checks++;
    },
  });
  const wheels = f.chrome.commands.filter(
    (c) =>
      c.method === 'Input.dispatchMouseEvent' &&
      (c.params as { type: string }).type === 'mouseWheel',
  ).length;
  assert.equal(wheels, 1);
  assert.equal(checks, wheels);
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

test('Element.click, fill, type, and select invoke the caller guard at most once per dispatch checkpoint', async () => {
  await using f = await scriptedElement();
  f.chrome.handle('Input.insertText', () => {});
  f.chrome.handle('Input.dispatchKeyEvent', () => {});
  f.chrome.handle('Input.dispatchMouseEvent', () => {});

  // 1. click: caller guard fires once for mouseDown.
  let mouseDownCalls = 0;
  await f.element.click({
    guard: (cp) => {
      if (cp.type === 'mouseDown') mouseDownCalls++;
    },
  });
  assert.equal(mouseDownCalls, 1);

  // 2. fill & type: caller guard fires once per text/keyDown checkpoint (never doubled by nested action).
  const origCall = f.chrome.handle.bind(f.chrome);
  origCall('Runtime.callFunctionOn', (params) => {
    const fn = String(params.functionDeclaration ?? '');
    if (fn.includes('selectContent')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
        },
      };
    }
    if (fn.includes('inspectSelectElement')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'keyboard', delta: 1, targetIndex: 1, targetValue: 'b' },
        },
      };
    }
    if (fn.includes('targetIndex')) {
      return { result: { type: 'object', value: ['b'] } };
    }
    return { result: { type: 'boolean', value: true } };
  });

  let fillTextCalls = 0;
  await f.element.fill('hello', {
    clearStrategy: 'dom',
    guard: (cp) => {
      if (cp.type === 'text') fillTextCalls++;
    },
  });
  assert.equal(fillTextCalls, 1);

  let typeTextCalls = 0;
  await f.element.type('ab', {
    guard: (cp) => {
      if (cp.type === 'text') typeTextCalls++;
    },
  });
  assert.equal(typeTextCalls, 2);

  // 3. human-mode select: caller guard fires once per ArrowDown keyDown and once per phase:'before' RPC.
  f.tab.setInputPolicy({ mode: 'human', pressDelay: [0, 0], pause: [0, 0] });
  let selectKeyDowns = 0;
  let selectBeforeSteps = 0;
  await f.element.select(['b'], {
    guard: (cp) => {
      if (cp.type === 'keyDown') selectKeyDowns++;
      if (cp.type === 'step' && cp.phase === 'before') selectBeforeSteps++;
    },
  });
  assert.equal(selectKeyDowns, 1);
  // Two explicit pre-mutation RPCs (selectInPage + applyFallbackSelect) + two InputBehavior.run pre-checks.
  assert.ok(selectBeforeSteps >= 2);
});

test('Element.type forwards onSegment for both early stop (false) and thrown errors', async () => {
  await using f = await scriptedElement();
  const sent: string[] = [];
  f.chrome.handle('Input.insertText', (p) => {
    sent.push(p.text);
  });

  // 1. Returning false stops typing cleanly after the first segment.
  const seen: string[] = [];
  const report = await f.element.type('abc', {
    onSegment: async (segment) => {
      seen.push(segment);
      return false;
    },
  });
  assert.equal(report.status, 'completed');
  assert.deepEqual({ sent, seen }, { sent: ['a'], seen: ['a'] });

  // 2. Throwing in onSegment interrupts typing with InputActionError preserving the cause.
  sent.length = 0;
  const stopError = new Error('stop after first segment');
  const err = await actionFailure(
    f.element.type('xyz', {
      onSegment: async () => {
        throw stopError;
      },
    }),
  );
  assert.equal(err.cause, stopError);
  assert.deepEqual(sent, ['x']);
});

test('Element.setChecked invokes caller mouseDown guard once on both control and label click paths', async () => {
  for (const which of ['control', 'label'] as const) {
    await using f = await scriptedElement();
    if (which === 'label') {
      f.dom.useLabel = true;
      f.dom.control.rendered = false;
    }
    let mouseDownCalls = 0;
    const res = await f.element.setChecked(true, {
      guard: (cp) => {
        if (cp.type === 'mouseDown') mouseDownCalls++;
      },
    });
    assert.equal(res.clicked, which);
    assert.equal(f.dom.pressed.length, 1);
    assert.equal(mouseDownCalls, 1);
  }
});
