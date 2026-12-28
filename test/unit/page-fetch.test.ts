import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pageFetch } from '../../src/dom/browser-runtime.ts';
import { FetchCancelledError } from '../../src/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

/** A page request that stays pending until the page aborts it. */
async function pendingFetch() {
  const chrome = await ScriptedChrome.start();
  const log = { started: 0, aborted: 0 };
  let abort!: () => void;
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.callFunctionOn', async ({ functionDeclaration: code }) => {
    if (code.includes('controller?.abort()')) {
      log.aborted++;
      abort();
      return { result: { type: 'boolean', value: true } };
    }
    log.started++;
    await new Promise<void>((resolve) => (abort = resolve));
    return {
      result: { type: 'undefined' },
      exceptionDetails: {
        exceptionId: 1,
        text: 'Uncaught',
        lineNumber: 0,
        columnNumber: 0,
        exception: { type: 'object', description: 'AbortError: signal is aborted' },
      },
    };
  });
  const browser = await chrome.connect();
  return {
    tab: browser.tabs[0]!,
    log,
    async [Symbol.asyncDispose]() {
      await browser.close();
      await chrome.close();
    },
  };
}

test('an abort with any reason aborts the page request', async () => {
  for (const reason of ['stop', undefined, 0, new Error('stop')]) {
    await using f = await pendingFetch();
    const controller = new AbortController();
    const fetching = f.tab.fetch('/slow', { signal: controller.signal }).catch((e: unknown) => e);
    while (!f.log.started) await sleep(5);
    controller.abort(reason);
    const error = await fetching;
    assert.ok(error instanceof FetchCancelledError, `${String(reason)}: ${String(error)}`);
    assert.equal(error.aborted, true);
    assert.equal(f.log.aborted, 1);
  }
});

test('a timeout aborts the page request', async () => {
  await using f = await pendingFetch();
  const error = await f.tab.fetch('/slow', { timeout: 300 }).catch((e: unknown) => e);
  assert.ok(error instanceof FetchCancelledError);
  assert.equal(error.aborted, true);
  assert.equal(f.log.aborted, 1);
});

test('timeout or abort while waiting for isolated world never dispatches pageFetch', async () => {
  for (const mode of ['timeout', 'abort'] as const) {
    await using chrome = await ScriptedChrome.start();
    let releaseWorld!: () => void;
    const worldGate = new Promise<void>((resolve) => {
      releaseWorld = resolve;
    });
    const dispatched: string[] = [];
    chrome.handle('Page.createIsolatedWorld', async () => {
      await worldGate;
      return { executionContextId: 9 };
    });
    chrome.handle('Runtime.callFunctionOn', ({ functionDeclaration }) => {
      dispatched.push(String(functionDeclaration));
      return { result: { type: 'object', value: { ok: true } } };
    });
    await using browser = await chrome.connect();
    const tab = browser.tabs[0]!;
    tab.mainFrame.invalidate();

    const controller = new AbortController();
    if (mode === 'abort') setTimeout(() => controller.abort(new Error('caller-stop')), 25);
    const started = performance.now();
    const error = await tab
      .fetch('https://fixture.invalid/post', {
        method: 'POST',
        timeout: mode === 'timeout' ? 60 : 5_000,
        signal: controller.signal,
      })
      .catch((e: unknown) => e);
    const elapsed = performance.now() - started;
    releaseWorld();
    await sleep(60);

    assert.ok(error instanceof FetchCancelledError, `${mode}: ${String(error)}`);
    assert.equal(error.aborted, true, mode);
    assert.ok(elapsed < 1_000, `${mode} should not wait 2s for abortPageFetch (${elapsed}ms)`);
    assert.equal(
      dispatched.some((code) => code.includes('function pageFetch(')),
      false,
      `${mode} must not dispatch pageFetch after cancellation`,
    );
    assert.equal(dispatched.length, 0, `${mode} must not dispatch abortPageFetch before send`);
  }
});

test('synchronous abort inside beforeSend prevents dispatching pageFetch or abortPageFetch', async () => {
  await using chrome = await ScriptedChrome.start();
  const controller = new AbortController();
  const events: string[] = [];
  await using browser = await chrome.connect({
    beforeSend(method, params) {
      if (
        method === 'Runtime.callFunctionOn' &&
        String(
          (params as { functionDeclaration?: string } | undefined)?.functionDeclaration,
        ).includes('function pageFetch(')
      ) {
        events.push('abort');
        controller.abort(new Error('beforeSend-cancel'));
      }
    },
  });
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 9 }));
  chrome.handle('Runtime.callFunctionOn', ({ functionDeclaration }) => {
    events.push(
      String(functionDeclaration).includes('function pageFetch(') ? 'pageFetch' : 'abortPageFetch',
    );
    return { result: { type: 'boolean', value: false } };
  });

  const error = await browser.tabs[0]!.fetch('https://fixture.invalid/post', {
    method: 'POST',
    signal: controller.signal,
  }).catch((e: unknown) => e);
  await sleep(30);

  assert.ok(error instanceof FetchCancelledError);
  assert.equal(error.aborted, true);
  assert.deepEqual(events, ['abort']);
});

test('pageFetch short-circuits non-2xx responses when requireOk is true before body parsing or rejectContentTypes', async (t) => {
  let bodyCanceled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    const res = new Response('<html>403 Forbidden</html>', {
      status: 403,
      statusText: 'Forbidden',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const origCancel = res.body!.cancel.bind(res.body);
    res.body!.cancel = async () => {
      bodyCanceled = true;
      return origCancel();
    };
    return res;
  });

  const out = await pageFetch({
    id: 'http-403-json',
    url: 'https://example.test/api/protected',
    init: {},
    responseType: 'json',
    maxBytes: 1024,
    requireOk: true,
    rejectContentTypes: ['text/html'],
  });
  assert.equal(out.status, 403);
  assert.equal(out.ok, false);
  assert.equal(out.rejectedContentType, undefined);
  assert.equal(out.body, null);
  assert.equal(bodyCanceled, true);
});
