import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  InputActionError,
  InputBlockedError,
  Keyboard,
  type Browser,
  type Session,
  type ScopedInput,
} from '../../src/index.ts';
import { TargetSession } from '../../src/raw/index.ts';
import { ScriptedChrome, NO_REPLY } from '../../src/testing/index.ts';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function model(chrome: ScriptedChrome) {
  const blurred = new Set<string>();
  chrome.handle('Runtime.callFunctionOn', (params, command) => {
    if (params.functionDeclaration.includes(':read-write'))
      return { result: { type: 'object', value: { kind: 'editable', host: false } } };
    if (params.functionDeclaration.includes('isConnected'))
      return { result: { type: 'boolean', value: !blurred.has(command.sessionId!) } };
    return { result: { type: 'object', objectId: 'editor' } };
  });
  // The explicit execution context's global object, through which focus probes run.
  chrome.handle('Runtime.evaluate', () => ({ result: { type: 'object', objectId: 'global' } }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Input.imeSetComposition', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Page.bringToFront', () => {});
  return (session: Session) => blurred.add(session.id!);
}
async function failure(promise: Promise<unknown>): Promise<InputActionError> {
  const error = await promise.catch((e) => e);
  assert.ok(error instanceof InputActionError);
  return error;
}
async function loseFocus(
  browser: Browser,
  session: Session,
  blur: (s: Session) => void,
  prepare?: (input: ScopedInput) => Promise<void>,
  cleanupTimeout = 1000,
) {
  return failure(
    browser.inputScope(session, { pageEvents: false }).run(
      async (input) => {
        await prepare?.(input);
        await input.composition.update('unfinished');
        blur(session);
        await input.composition.commit();
      },
      { executionContextId: 42, cleanupTimeout },
    ),
  );
}
async function blocked(keyboard: Keyboard) {
  const error = await failure(keyboard.insertText('must not send'));
  assert.ok(error.cause instanceof InputBlockedError);
  await error.cleanup;
  return error.cause;
}

test('unconfirmed composition cancel blocks the entire connection, even after the page closes', async () => {
  await using chrome = await ScriptedChrome.start({ pages: [{}, {}] });
  const blur = model(chrome);
  await using browser = await chrome.connect();
  const [a, b] = browser.tabs;
  const raw = await browser.attachSession(a!.id);
  assert.equal('recoverComposition' in browser.inputScope(raw), false);
  const error = await loseFocus(browser, raw, blur);
  assert.equal((await error.cleanup).status, 'failed');
  assert.match(String(await blocked(a!.keyboard)), /new connection/);
  assert.match(String(await blocked(b!.keyboard)), /new connection/);

  await raw.detach();
  const reattached = await browser.attachSession(a!.id);
  assert.match(String(await blocked(new Keyboard(reattached))), /new connection/);

  const destroyed = browser.cdp.waitFor('Target.targetDestroyed', (e) => e.targetId === a!.id);
  chrome.destroyTarget(a!.id);
  await destroyed;
  assert.match(String(await blocked(b!.keyboard)), /new connection/);
  chrome.assertDone();
});

test('OOPIF composition cleanup failure blocks the connection across frames and other pages', async () => {
  await using chrome = await ScriptedChrome.start({ pages: [{}, {}] });
  const blur = model(chrome);
  await using browser = await chrome.connect({ attach: 'none' });
  const [a, b] = await Promise.all(
    browser.pageTargets.map((p) => browser.attachSession(p.targetId)),
  );
  const info = {
    targetId: 'child',
    type: 'iframe',
    title: '',
    url: 'https://child.test',
    attached: true,
    canAccessOpener: false,
  };
  chrome.emit(
    'Target.attachedToTarget',
    { sessionId: 'child-session', targetInfo: info, waitingForDebugger: false },
    a!.id,
  );
  chrome.emit(
    'Target.attachedToTarget',
    {
      sessionId: 'sibling-session',
      targetInfo: { ...info, targetId: 'sibling' },
      waitingForDebugger: false,
    },
    a!.id,
  );
  await browser.cdp.send('Browser.getVersion');
  const child = browser.connection.session('child-session');
  assert.equal((await (await loseFocus(browser, child, blur)).cleanup).status, 'failed');
  assert.match(String(await blocked(new Keyboard(a!))), /new connection/);
  assert.match(
    String(await blocked(new Keyboard(browser.connection.session('sibling-session')))),
    /new connection/,
  );
  assert.match(
    String(
      await blocked(new Keyboard(new TargetSession(browser.connection, 'ind-child', 'child'))),
    ),
    /new connection/,
  );
  assert.match(String(await blocked(new Keyboard(b!))), /new connection/);
  chrome.assertDone();
});

for (const destroy of [false, true]) {
  test(`composition cleanup waits for late replies; destroyed during drain=${destroy}`, async () => {
    await using chrome = await ScriptedChrome.start({ pages: [{}, {}] });
    const blur = model(chrome),
      reply = gate(),
      sent = gate();
    chrome.handle('Runtime.evaluate', async (params) => {
      // The composition's focus probes run through the explicit context's global object.
      if (params.expression === 'globalThis')
        return { result: { type: 'object', objectId: 'global' } };
      sent.resolve();
      await reply.promise;
      return { result: { type: 'undefined' } };
    });
    await using browser = await chrome.connect({ attach: 'none' });
    const [a, b] = await Promise.all(
      browser.pageTargets.map((p) => browser.attachSession(p.targetId)),
    );
    // A raw command issued inside the action belongs to it; its caller stops waiting early.
    const error = await loseFocus(browser, a!, blur, async () => {
      await a!
        .sendWith('Runtime.evaluate', { timeout: 10 }, { expression: 'late raw reply' })
        .catch(() => {});
    });
    await sent.promise;
    let finished = false;
    const next = new Keyboard(b!).insertText('next').then(
      () => {
        finished = true;
      },
      (e) => {
        finished = true;
        return e;
      },
    );
    await sleep(20);
    assert.equal(finished, false);
    assert.equal(chrome.commands.filter((c) => c.method === 'Input.insertText').length, 0);
    if (destroy) {
      const destroyed = browser.cdp.waitFor('Target.targetDestroyed');
      chrome.destroyTarget(a!.targetId);
      await destroyed;
    }
    reply.resolve();
    assert.equal((await error.cleanup).status, 'failed');
    const outcome = await next;
    if (!destroy) {
      assert.ok(outcome instanceof InputActionError);
      assert.ok(outcome.cause instanceof InputBlockedError);
      assert.match(String(outcome.cause), /new connection/);
      await outcome.cleanup;
      assert.match(String(await blocked(new Keyboard(a!))), /new connection/);
    } else {
      assert.equal(outcome, undefined);
      await new Keyboard(browser.connection.session('unmapped')).insertText('no stale block');
    }
    chrome.assertDone();
  });
}

for (const otherFailure of [
  'object-release',
  'key-release',
  'unanswered',
  'unknown-owner',
] as const) {
  test(`${otherFailure} keeps composition cleanup failure connection-wide`, async () => {
    await using chrome = await ScriptedChrome.start({ pages: [{}, {}] });
    const blur = model(chrome);
    await using browser = await chrome.connect({ attach: 'none' });
    const [a, b] = await Promise.all(
      browser.pageTargets.map((p) => browser.attachSession(p.targetId)),
    );
    if (otherFailure === 'object-release')
      chrome.handle('Runtime.releaseObjectGroup', () => {
        throw new Error('release failed');
      });
    if (otherFailure === 'key-release')
      chrome.handle('Input.dispatchKeyEvent', (p) => {
        if (p.type === 'keyUp') throw new Error('key remains held');
      });
    if (otherFailure === 'unanswered')
      chrome.handle('Runtime.evaluate', (params) =>
        params.expression === 'globalThis'
          ? { result: { type: 'object', objectId: 'global' } }
          : NO_REPLY,
      );
    const owner = otherFailure === 'unknown-owner' ? browser.connection.session('unmapped') : a!;
    const error = await loseFocus(
      browser,
      owner,
      blur,
      otherFailure === 'key-release'
        ? async (input) => {
            await input.keyboard.down('Shift');
          }
        : otherFailure === 'unanswered'
          ? async () => {
              // The action's own command that never gets a reply.
              await a!
                .sendWith('Runtime.evaluate', { timeout: 10 }, { expression: 'no reply' })
                .catch(() => {});
            }
          : undefined,
      50,
    );
    assert.equal((await error.cleanup).status, 'failed');
    assert.match(String(await blocked(new Keyboard(b!))), /new connection/);
    const destroyed = browser.cdp.waitFor('Target.targetDestroyed');
    chrome.destroyTarget(a!.targetId);
    await destroyed;
    assert.match(String(await blocked(new Keyboard(b!))), /new connection/);
    chrome.assertDone();
  });
}
