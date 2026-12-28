import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { spyOn } from 'jest-mock';
import { Network } from '../../src/page/network.ts';
import type { Environment, Tab } from '../../src/page/tab.ts';
import type { EventParams, Session } from '../../src/protocol/connection.ts';
import { EventHub, delay, poll } from '../../src/utils.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { NO_REPLY, ScriptedChrome } from '../../src/testing/index.ts';
import { StealthCdpError, ProtocolError, TimeoutError } from '../../src/errors.ts';
import type { BrowserSessionManagerOptions } from '../../src/runtime/manager.ts';
import { createLaunchedMcpFixture, reported } from '../fixtures/mcp-scripted.ts';

const networkMcpFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(
    t,
    { extensions: ['downloads', 'evaluate', 'handoff', 'network', 'console', 'admin'], ...options },
    { width: 800, height: 600, contentHeight: 600 },
  );

async function scripted() {
  const chrome = await ScriptedChrome.start();
  const errors: unknown[] = [];
  const browser = await chrome.connect({ onError: (e) => errors.push(e) }).catch(async (error) => {
    await chrome.close();
    throw error;
  });
  const tab = browser.tabs[0]!;
  const sent = (method: string, session?: Session) =>
    chrome.commands.filter((c) => c.method === method && (!session || c.sessionId === session.id));
  const until = (check: () => boolean) =>
    poll(async () => check() || undefined, { timeout: 2000 }, 'scripted condition');
  const attach = async () => {
    const session = await browser.attachSession(tab.id);
    await tab.network.configure(session);
    return session;
  };
  const dispose = async () => {
    await browser.close().finally(() => chrome.close());
  };
  return { chrome, browser, tab, errors, sent, until, attach, dispose };
}
const paused = (requestId: string, url = 'http://a.test/') =>
  ({
    requestId,
    request: { url, method: 'GET', headers: {}, initialPriority: 'High' },
    frameId: 'frame',
    resourceType: 'Fetch',
  }) as unknown as EventParams<'Fetch.requestPaused'>;
const challenge = (requestId: string) =>
  ({
    ...paused(requestId),
    authChallenge: { origin: 'http://a.test', scheme: 'basic', realm: 'a' },
  }) as unknown as EventParams<'Fetch.authRequired'>;

test('concurrent Network users wait for the same enable and share failures before retrying', async () => {
  const commands: string[] = [];
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const session = {
    closed: false,
    disconnected: new EventHub<Error>(),
    on: () => () => {},
    send: (method: string) => {
      commands.push(method);
      if (method === 'Network.enable')
        return new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        });
      return Promise.resolve({});
    },
  } as unknown as Session;
  const network = new Network({ reportError: () => {} } as unknown as Tab);
  await network.configure(session);
  const first = network.enable();
  let secondDone = false;
  const second = network.enable().then(() => {
    secondDone = true;
  });
  const headers = network.setExtraHeaders({ 'x-test': 'ready' });
  await Promise.resolve();
  await Promise.resolve();
  expect(secondDone).toBe(false);
  expect(commands).toEqual(['Network.enable']);
  const error = new Error('enable rejected');
  const outcomes = Promise.allSettled([first, second, headers]);
  fail(error);
  for (const outcome of await outcomes)
    expect(outcome).toEqual({ status: 'rejected', reason: error });
  const retry = network.enable();
  finish();
  await retry;
  // The headers failed with the setup, so they are not part of the retried state.
  expect(commands).toEqual(['Network.enable', 'Network.enable']);
  network.dispose();
});

test('failed MCP response capture releases its listener and permits a fresh start', async () => {
  const session = new BrowserMcpSession({});
  const responses = new EventHub();
  let attempts = 0;
  const tab = {
    network: {
      responses,
      enable: async () => {
        if (++attempts === 1) throw new Error('enable rejected');
      },
    },
  } as unknown as Tab;
  const lookup = spyOn(session, 'tab').mockReturnValue(tab);
  try {
    await expect(session.capture('tab', 'start')).rejects.toThrow('enable rejected');
    expect(responses.size).toBe(0);
    expect(() => session.captured('tab', undefined, 10)).toThrow('capture is off');
    await session.capture('tab', 'start');
    expect(attempts).toBe(2);
    expect(responses.size).toBe(1);
  } finally {
    await session.dispose();
    lookup.mockRestore();
  }
  expect(responses.size).toBe(0);
});

test('setExtraHeaders validates first and keeps only what Chrome accepted', async () => {
  const { chrome, tab, sent, attach, dispose } = await scripted();
  try {
    chrome.handle('Network.enable', () => undefined);
    chrome.handle('Network.setExtraHTTPHeaders', () => undefined);
    const invalid: Array<Record<string, string>> = [
      { 'bad name': 'x' },
      { '': 'x' },
      { 'x-test': 'a\r\nb: c' },
    ];
    for (const headers of invalid)
      await expect(tab.network.setExtraHeaders(headers)).rejects.toBeInstanceOf(TypeError);
    expect(sent('Network.enable')).toEqual([]);
    expect(tab.network.networkEnabled).toBe(false);
    // Chrome accepts any text here and sends its UTF-8 bytes.
    await tab.network.setExtraHeaders({ 'x-name': '中文' });
    chrome.replyOnce('Network.setExtraHTTPHeaders', () => {
      throw new Error('Invalid header value');
    });
    await expect(tab.network.setExtraHeaders({ 'x-name': 'trailing\n' })).rejects.toThrow(
      'Invalid header value',
    );
    const extra = await attach();
    expect(sent('Network.setExtraHTTPHeaders', extra).map((c) => c.params)).toEqual([
      { headers: { 'x-name': '中文' } },
    ]);
  } finally {
    await dispose();
  }
});

test('cache and offline state survive only an accepted change', async () => {
  const { chrome, tab, sent, attach, dispose } = await scripted();
  try {
    chrome.handle('Network.enable', () => undefined);
    const refuse = () => {
      throw new Error('refused');
    };
    chrome.replyOnce('Network.setCacheDisabled', refuse);
    chrome.replyOnce('Network.emulateNetworkConditions', refuse);
    await expect(tab.network.setCacheEnabled(false)).rejects.toThrow('refused');
    await expect(tab.network.setOffline(true)).rejects.toThrow('refused');
    const extra = await attach();
    await tab.network.enable();
    expect(sent('Network.enable', extra)).toHaveLength(1);
    expect(sent('Network.setCacheDisabled', extra)).toEqual([]);
    expect(sent('Network.emulateNetworkConditions', extra)).toEqual([]);
  } finally {
    await dispose();
  }
});

test('a session joining during setExtraHeaders ends up with the new headers', async () => {
  const { chrome, tab, sent, until, attach, dispose } = await scripted();
  try {
    chrome.handle('Network.enable', () => undefined);
    chrome.handle('Network.setExtraHTTPHeaders', () => undefined);
    let release: (() => void) | undefined;
    chrome.replyOnce(
      'Network.setExtraHTTPHeaders',
      () => new Promise((resolve) => (release = () => resolve())),
    );
    const update = tab.network.setExtraHeaders({ 'x-test': 'next' });
    await until(() => !!release);
    const extra = await attach();
    release!();
    await update;
    expect(sent('Network.setExtraHTTPHeaders', extra).at(-1)!.params).toEqual({
      headers: { 'x-test': 'next' },
    });
  } finally {
    await dispose();
  }
});

test('a refused configure step is reported and the session setup carries on', async () => {
  const { chrome, browser, tab, errors, sent, dispose } = await scripted();
  try {
    const refusing = new Set<string | undefined>();
    chrome.handle('Network.enable', (_, command) => {
      if (refusing.has(command.sessionId)) throw new Error('Network.enable refused');
      return undefined;
    });
    chrome.handle('Fetch.enable', () => undefined);
    chrome.handle('Page.addScriptToEvaluateOnNewDocument', () => ({ identifier: 'script' }));
    await tab.network.enable();
    await tab.network.route(/never/, () => {});
    await tab.addInitScript('0');
    const noNetwork = await browser.attachSession(tab.id);
    refusing.add(noNetwork.id);
    await tab.configureSession(noNetwork);
    expect(sent('Fetch.enable', noNetwork)).toHaveLength(1);
    expect(sent('Page.addScriptToEvaluateOnNewDocument', noNetwork)).toHaveLength(1);
    expect(errors.map(String)).toEqual([expect.stringContaining('Network.enable refused')]);
    // The next enable() retries what failed, and only that.
    refusing.clear();
    await tab.network.enable();
    expect(sent('Network.enable', noNetwork)).toHaveLength(2);
    expect(sent('Network.enable', tab.session)).toHaveLength(1);

    chrome.handle('Fetch.enable', () => {
      throw new Error('Fetch.enable refused');
    });
    const noFetch = await browser.attachSession(tab.id);
    await tab.configureSession(noFetch);
    expect(sent('Network.enable', noFetch)).toHaveLength(1);
    expect(sent('Page.addScriptToEvaluateOnNewDocument', noFetch)).toHaveLength(1);
    expect(errors.map(String)).toEqual([
      expect.stringContaining('Network.enable refused'),
      expect.stringContaining('Fetch.enable refused'),
    ]);
  } finally {
    await dispose();
  }
});

test('a refused environment override costs a session no init scripts and still rejects', async () => {
  const { chrome, browser, tab, sent, dispose } = await scripted();
  try {
    chrome.handle('Page.addScriptToEvaluateOnNewDocument', () => ({ identifier: 'script' }));
    (tab as unknown as { environment: Environment }).environment = { timezone: 'UTC' };
    await tab.addInitScript('0');
    chrome.handle('Emulation.setTimezoneOverride', () => {
      throw new Error('override refused');
    });
    const session = await browser.attachSession(tab.id);
    await expect(tab.configureSession(session)).rejects.toThrow('override refused');
    expect(sent('Page.addScriptToEvaluateOnNewDocument', session)).toHaveLength(1);
  } finally {
    await dispose();
  }
});

test('configure ignores sessions that are closed or close during setup', async () => {
  const { chrome, browser, tab, errors, dispose } = await scripted();
  try {
    chrome.handle('Network.enable', (_, command) => {
      if (command.sessionId === tab.session.id) return undefined;
      chrome.detachSession(command.sessionId!);
      return NO_REPLY;
    });
    await tab.network.enable();
    const closing = await browser.attachSession(tab.id);
    await tab.network.configure(closing);
    expect(closing.closed).toBe(true);
    const closed = await browser.attachSession(tab.id);
    await closed.detach();
    await tab.network.configure(closed);
    expect(errors).toEqual([]);
  } finally {
    await dispose();
  }
});

test('each responses subscription retries a failed enable; none repeats a good one', async () => {
  const { chrome, tab, errors, sent, until, dispose } = await scripted();
  try {
    chrome.handle('Network.enable', () => undefined);
    chrome.replyOnce('Network.enable', () => {
      throw new Error('enable refused');
    });
    tab.network.responses.on(() => {});
    await until(() => errors.length === 1);
    expect(tab.network.networkEnabled).toBe(false);
    tab.network.responses.on(() => {});
    await until(() => tab.network.networkEnabled && sent('Network.enable').length === 2);
    await tab.network.enable();
    tab.network.responses.on(() => {});
    await tab.network.enable();
    expect(sent('Network.enable')).toHaveLength(2);
    expect(errors).toHaveLength(1);
  } finally {
    await dispose();
  }
});

test('a failed call leaves an earlier Network request standing', async () => {
  const fake = (refuse: boolean) => {
    const sent: string[] = [];
    const session = {
      closed: false,
      disconnected: new EventHub<Error>(),
      on: () => () => {},
      send: async (method: string) => {
        sent.push(method);
        if (refuse) throw new ProtocolError(method, -32000, 'refused');
        return {};
      },
    };
    return { session, sent, as: session as unknown as Session };
  };
  const errors: unknown[] = [];
  const network = new Network({ reportError: (e: unknown) => errors.push(e) } as unknown as Tab);
  const first = fake(false);
  await network.configure(first.as);
  await network.enable();
  // The only enabled session goes away, as with a cross-process navigation.
  first.session.closed = true;
  first.session.disconnected.emit(new Error('replaced'));
  const refusing = fake(true);
  await network.configure(refusing.as);
  await expect(network.setOffline(true)).rejects.toBeInstanceOf(ProtocolError);
  expect(network.networkEnabled).toBe(true);
  const next = fake(false);
  await network.configure(next.as);
  expect(next.sent).toEqual(['Network.enable']);
  expect(errors).toHaveLength(1);
  network.dispose();
});

test('a Fetch command Chrome refuses reopens the route for the handler and fallback', async () => {
  const { chrome, tab, errors, sent, until, dispose } = await scripted();
  try {
    chrome.handle('Fetch.enable', () => undefined);
    chrome.handle('Fetch.continueRequest', () => undefined);
    chrome.handle('Fetch.failRequest', () => undefined);
    chrome.handle('Fetch.fulfillRequest', () => {
      throw new Error('Invalid http status code or phrase');
    });
    let caught: unknown;
    let open: boolean | undefined;
    await tab.network.route(/caught$/, async (route) => {
      caught = await route.fulfill({ status: 0 }).catch((e: unknown) => e);
      open = !route.done;
    });
    await tab.network.route(/thrown$/, (route) => route.fulfill({ status: 0 }));
    await tab.network.route(/retried$/, (route) =>
      route.fulfill({ status: 0 }).catch(() => route.abort('BlockedByClient')),
    );
    chrome.emit('Fetch.requestPaused', paused('a', 'http://a.test/caught'), tab.session.id);
    await until(() => sent('Fetch.continueRequest').length === 1);
    expect(caught).toBeInstanceOf(ProtocolError);
    expect(open).toBe(true);
    expect(sent('Fetch.continueRequest')[0]!.params).toEqual({ requestId: 'a' });
    expect(errors).toEqual([]);

    chrome.emit('Fetch.requestPaused', paused('b', 'http://a.test/thrown'), tab.session.id);
    await until(() => sent('Fetch.failRequest').length === 1);
    expect(sent('Fetch.failRequest')[0]!.params).toEqual({
      requestId: 'b',
      errorReason: 'Aborted',
    });
    expect(errors).toHaveLength(1);

    chrome.emit('Fetch.requestPaused', paused('c', 'http://a.test/retried'), tab.session.id);
    await until(() => sent('Fetch.failRequest').length === 2);
    expect(sent('Fetch.failRequest')[1]!.params).toEqual({
      requestId: 'c',
      errorReason: 'BlockedByClient',
    });
    expect(errors).toHaveLength(1);
  } finally {
    await dispose();
  }
});

test('a Fetch command without a verdict from Chrome keeps the route claimed', async (t) => {
  const { chrome, tab, errors, sent, until, dispose } = await scripted();
  try {
    // Only the unanswered Fetch command needs a short deadline, not the startup handshake.
    const send: Session['send'] = (method, ...params) =>
      tab.session.sendWith(
        method,
        method === 'Fetch.continueRequest' ? { timeout: 50 } : {},
        ...params,
      );
    t.mock.method(tab.session, 'send', send);
    chrome.handle('Fetch.enable', () => undefined);
    chrome.handle('Fetch.continueRequest', () => NO_REPLY);
    chrome.handle('Fetch.failRequest', () => undefined);
    let first: unknown;
    let second: unknown;
    await tab.network.route(/./, async (route) => {
      first = await route.continue().catch((e: unknown) => e);
      second = await route.abort().catch((e: unknown) => e);
    });
    chrome.emit('Fetch.requestPaused', paused('a'), tab.session.id);
    await until(() => second !== undefined);
    expect(first).toBeInstanceOf(TimeoutError);
    expect(second).toBeInstanceOf(StealthCdpError);
    expect(String(second)).toContain('already handled');
    expect(sent('Fetch.failRequest')).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await dispose();
  }
});

for (const message of ['Invalid InterceptionId.', 'Fetch domain is not enabled'])
  test(`"${message}" means the request is gone, not that the route failed`, async () => {
    const { chrome, browser, tab, errors, sent, until, dispose } = await scripted();
    try {
      const gone = () => {
        throw new Error(message);
      };
      chrome.handle('Fetch.enable', () => undefined);
      chrome.handle('Fetch.continueRequest', gone);
      chrome.handle('Fetch.fulfillRequest', gone);
      chrome.handle('Fetch.continueWithAuth', gone);
      let answered: boolean | undefined;
      await tab.network.route(/answered$/, async (route) => {
        await route.fulfill({});
        answered = route.done;
      });
      await tab.network.authenticate({ username: 'user', password: 'pass' });
      chrome.emit('Fetch.requestPaused', paused('a', 'http://a.test/answered'), tab.session.id);
      chrome.emit('Fetch.requestPaused', paused('b', 'http://a.test/fallback'), tab.session.id);
      chrome.emit('Fetch.authRequired', challenge('c'), tab.session.id);
      await until(() => answered === true && sent('Fetch.continueWithAuth').length === 1);
      await browser.connection.drain({ timeout: 2000 });
      await delay(10);
      expect(sent('Fetch.continueRequest')).toHaveLength(1);
      expect(sent('Fetch.failRequest')).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await dispose();
    }
  });

test('a failed route() leaves no handler and restores Fetch on every session', async () => {
  const { chrome, tab, errors, sent, until, attach, dispose } = await scripted();
  try {
    const extra = await attach();
    let refuse = true;
    chrome.handle('Fetch.enable', (_, command) => {
      if (refuse && command.sessionId === extra.id) throw new Error('Fetch.enable refused');
      return undefined;
    });
    chrome.handle('Fetch.disable', () => undefined);
    chrome.handle('Fetch.continueRequest', () => undefined);
    let handled = 0;
    await expect(tab.network.route(/./, () => void handled++)).rejects.toThrow(
      'Fetch.enable refused',
    );
    expect(sent('Fetch.disable', tab.session)).toHaveLength(1);
    expect(sent('Fetch.disable', extra)).toHaveLength(1);
    chrome.emit('Fetch.requestPaused', paused('a'), tab.session.id);
    await until(() => sent('Fetch.continueRequest').length === 1);
    expect(handled).toBe(0);
    expect(errors).toEqual([]);

    // Another route keeps Fetch on, so undoing this one disables nothing.
    refuse = false;
    await tab.network.route(/kept/, () => {});
    refuse = true;
    await expect(tab.network.route(/./, () => void handled++)).rejects.toThrow(
      'Fetch.enable refused',
    );
    expect(sent('Fetch.disable')).toHaveLength(2);
    // The same session refuses the undo too; that is reported, not thrown over the first error.
    expect(errors.map(String)).toEqual([expect.stringContaining('Fetch.enable refused')]);
  } finally {
    await dispose();
  }
});

test('a failed authenticate() keeps the previous credentials', async () => {
  const { chrome, tab, sent, until, dispose } = await scripted();
  try {
    chrome.handle('Fetch.enable', () => undefined);
    chrome.handle('Fetch.continueWithAuth', () => undefined);
    await tab.network.authenticate({ username: 'first', password: 'pass' });
    chrome.replyOnce('Fetch.enable', () => {
      throw new Error('Fetch.enable refused');
    });
    await expect(
      tab.network.authenticate({ username: 'second', password: 'pass' }),
    ).rejects.toThrow('Fetch.enable refused');
    chrome.emit('Fetch.authRequired', challenge('a'), tab.session.id);
    await until(() => sent('Fetch.continueWithAuth').length === 1);
    expect(sent('Fetch.continueWithAuth')[0]!.params).toMatchObject({
      authChallengeResponse: { username: 'first' },
    });
  } finally {
    await dispose();
  }
});

test('every session-wide operation tolerates a session that closes under it', async () => {
  const { chrome, tab, errors, sent, attach, dispose } = await scripted();
  try {
    const close = (command: { sessionId?: string }) => {
      if (command.sessionId === tab.session.id) return undefined;
      chrome.detachSession(command.sessionId!);
      return NO_REPLY;
    };
    chrome.handle('Network.enable', () => undefined);
    chrome.handle('Network.setExtraHTTPHeaders', (_, command) => close(command));
    chrome.handle('Network.setCacheDisabled', (_, command) => close(command));
    chrome.handle('Network.emulateNetworkConditions', (_, command) => close(command));
    chrome.handle('Fetch.enable', (_, command) => close(command));
    chrome.handle('Fetch.disable', (_, command) => close(command));
    const operations: Array<() => Promise<unknown>> = [
      () => tab.network.setExtraHeaders({ 'x-test': '1' }),
      () => tab.network.setCacheEnabled(false),
      () => tab.network.setOffline(true),
      () => tab.network.authenticate({ username: 'user', password: 'pass' }),
      () => tab.network.authenticate(),
    ];
    for (const operation of operations) {
      const extra = await attach();
      await operation();
      expect(extra.closed).toBe(true);
    }
    const routed = await attach();
    const unroute = await tab.network.route(/./, () => {});
    expect(routed.closed).toBe(true);
    const unrouted = await attach();
    await unroute();
    expect(unrouted.closed).toBe(true);
    expect(sent('Fetch.disable', tab.session)).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await dispose();
  }
});

test('route matching never touches the caller RegExp and keeps its meaning', async () => {
  const { chrome, tab, sent, until, dispose } = await scripted();
  try {
    chrome.handle('Fetch.enable', () => undefined);
    chrome.handle('Fetch.continueRequest', () => undefined);
    const global = /global/g;
    const sticky = /http:\/\/sticky/y;
    const ignoreCase = /IGNORE/i;
    global.lastIndex = 3;
    sticky.lastIndex = 9;
    const hits: string[] = [];
    const hit = (route: { request: { requestId: string } }) => {
      hits.push(route.request.requestId);
    };
    await tab.network.route(global, hit);
    await tab.network.route(sticky, hit);
    await tab.network.route(ignoreCase, hit);
    const urls = [
      'http://a.test/global',
      'http://a.test/global',
      'http://sticky.test/',
      'http://a.test/http://sticky',
      'http://a.test/ignore',
    ];
    for (const [i, url] of urls.entries())
      chrome.emit('Fetch.requestPaused', paused(String(i), url), tab.session.id);
    await until(() => sent('Fetch.continueRequest').length === urls.length);
    expect(hits).toEqual(['0', '1', '2', '4']);
    expect(global.lastIndex).toBe(3);
    expect(sticky.lastIndex).toBe(9);
  } finally {
    await dispose();
  }
});

test('Network.disable respects ownership across MCP capture, explicit enable, waitForResponse, headers, cache and offline', async (t) => {
  const f = await networkMcpFixture(t);
  const { chrome, session, tool } = f;
  chrome.handle('Network.setExtraHTTPHeaders', () => {});
  chrome.handle('Network.setCacheDisabled', () => {});
  chrome.handle('Network.emulateNetworkConditions', () => {});

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);
  const count = (method: string) => chrome.commands.filter((c) => c.method === method).length;

  // 1. Exclusive MCP capture start -> stop sends Network.enable then Network.disable.
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  assert.equal(tab.network.networkEnabled, true);
  assert.equal(count('Network.enable'), 1);
  assert.equal(count('Network.disable'), 0);

  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(tab.network.networkEnabled, false);
  assert.equal(count('Network.disable'), 1);

  // Post-stop OOPIF attaching must NOT receive Network.enable.
  const oopifAfterStop = await f.browser.attachSession(tab.id);
  await tab.network.configure(oopifAfterStop);
  assert.equal(count('Network.enable'), 1);

  // 2. Explicit user tab.network.enable() survives MCP start -> stop even with 0 listeners.
  await tab.network.enable();
  assert.equal(tab.network.networkEnabled, true);
  const disablesBefore = count('Network.disable');
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(count('Network.disable'), disablesBefore);
  assert.equal(tab.network.networkEnabled, true);
  // Explicit user disable() releases it cleanly.
  assert.equal(await tab.network.disable(), true);
  assert.equal(count('Network.disable'), disablesBefore + 2); // main + oopifAfterStop
  assert.equal(tab.network.networkEnabled, false);

  // 3. Active waitForResponse keeps Network enabled across MCP start -> stop.
  const abortWait = new AbortController();
  const waiter = tab.network
    .waitForResponse(() => false, { signal: abortWait.signal, timeout: 5000 })
    .catch(() => {});
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  const disablesBeforeWaiterStop = count('Network.disable');
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeWaiterStop);
  assert.equal(tab.network.networkEnabled, true);
  abortWait.abort(new Error('done'));
  await waiter;
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);

  // 4. Extra HTTP headers keep Network enabled across MCP stop.
  await tab.network.setExtraHeaders({ 'x-stealth': '1' });
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  const disablesBeforeHeadersStop = count('Network.disable');
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeHeadersStop);
  assert.equal(await tab.network.disable(), false);
  await tab.network.setExtraHeaders({});
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);

  // 5. Cache disabled and offline mode each keep Network enabled across MCP stop.
  await tab.network.setCacheEnabled(false);
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  const disablesBeforeCacheStop = count('Network.disable');
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeCacheStop);
  await tab.network.setCacheEnabled(true);
  assert.equal(await tab.network.disable(), true);

  await tab.network.setOffline(true);
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  const disablesBeforeOfflineStop = count('Network.disable');
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(count('Network.disable'), disablesBeforeOfflineStop);
  await tab.network.setOffline(false);
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);
});

test('Network.disable handles rapid start/stop races, OOPIF churn and partial session failures', async (t) => {
  await using chrome = await ScriptedChrome.start();
  await using browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});

  // 1. Rapid stop while Network.enable is still in flight waits for enable, then sends disable in order.
  let releaseEnable: (() => void) | undefined;
  chrome.replyOnce(
    'Network.enable',
    () =>
      new Promise<void>((resolve) => {
        releaseEnable = resolve;
      }),
  );
  const firstLease = tab.network.acquireCapture();
  await poll(async () => (releaseEnable ? true : undefined), { timeout: 2000 });
  const stopPromise = firstLease.release();
  releaseEnable!();
  await firstLease.ready;
  assert.equal(await stopPromise, true);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands
      .filter((c) => c.method === 'Network.enable' || c.method === 'Network.disable')
      .map((c) => c.method),
    ['Network.enable', 'Network.disable'],
  );

  // 2. Rapid start while Network.disable is still in flight queues enable strictly after disable.
  chrome.commands.length = 0;
  const lease1 = tab.network.acquireCapture();
  await lease1.ready;
  let releaseDisable: (() => void) | undefined;
  chrome.replyOnce(
    'Network.disable',
    () =>
      new Promise<void>((resolve) => {
        releaseDisable = resolve;
      }),
  );
  const disabling = lease1.release();
  await poll(async () => (releaseDisable ? true : undefined), { timeout: 2000 });
  const lease2 = tab.network.acquireCapture();
  releaseDisable!();
  const [disabledResult] = await Promise.all([disabling, lease2.ready]);
  assert.equal(disabledResult, false);
  assert.equal(tab.network.networkEnabled, true);
  assert.deepEqual(
    chrome.commands
      .filter((c) => c.method === 'Network.enable' || c.method === 'Network.disable')
      .map((c) => c.method),
    ['Network.enable', 'Network.disable', 'Network.enable'],
  );

  // 3. OOPIF attaches while enabled, then detaches mid-disable without leaving stale state.
  const oopif = await browser.attachSession(tab.id);
  await tab.network.configure(oopif);
  let releaseOopifDisable: (() => void) | undefined;
  chrome.handle('Network.disable', (_params, command) => {
    if (command.sessionId === oopif.id) {
      return new Promise<void>((resolve) => {
        releaseOopifDisable = resolve;
      });
    }
    return undefined;
  });
  const closing = lease2.release();
  await poll(async () => (releaseOopifDisable ? true : undefined), { timeout: 2000 });
  await oopif.detach();
  releaseOopifDisable!();
  assert.equal(await closing, true);
  assert.equal(tab.network.networkEnabled, false);

  // 4. Partial session failure during Network.disable keeps failed session marked active for clean retry.
  chrome.handle('Network.disable', () => {});
  const oopif2 = await browser.attachSession(tab.id);
  await tab.network.configure(oopif2);
  await tab.network.enable();
  chrome.commands.length = 0;

  let failOnce = true;
  chrome.handle('Network.disable', (_params, command) => {
    if (command.sessionId === oopif2.id && failOnce) {
      failOnce = false;
      throw new Error('transient disable error');
    }
    return undefined;
  });
  await assert.rejects(() => tab.network.disable(), ProtocolError);
  // Main session was disabled; oopif2 remains active so networkEnabled stays truthfully true.
  assert.equal(tab.network.networkEnabled, true);
  const firstAttempt = chrome.commands
    .filter((c) => c.method === 'Network.disable')
    .map((c) => c.sessionId);
  assert.deepEqual(firstAttempt, [tab.session.id, oopif2.id]);

  // Retry disables ONLY the failed session (oopif2) and succeeds.
  chrome.commands.length = 0;
  assert.equal(await tab.network.disable(), true);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable').map((c) => c.sessionId),
    [oopif2.id],
  );
  await oopif2.detach();
});

test('MCP Network capture rolls back partial enable failures, retries failed stops and serializes in-flight config updates', async (t) => {
  const f = await networkMcpFixture(t);
  const { chrome, browser, session, tool } = f;
  chrome.handle('Network.setExtraHTTPHeaders', () => {});
  chrome.handle('Network.setCacheDisabled', () => {});
  chrome.handle('Network.emulateNetworkConditions', () => {});

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);

  // 1. Partial enable failure (main succeeds, second session rejects) rolls back main session cleanly.
  const oopif = await browser.attachSession(tab.id);
  await tab.network.configure(oopif);
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif.id) throw new Error('oopif enable refused');
    return undefined;
  });
  chrome.commands.length = 0;
  const startFail = await tool('browser_capture', {
    tabId,
    channel: 'network',
    action: 'start',
  });
  assert.equal(startFail.isError, true);
  assert.equal(tab.network.responses.size, 0);
  assert.equal(tab.network.failures.size, 0);
  assert.equal(tab.network.networkEnabled, false);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable').map((c) => c.sessionId),
    [tab.session.id],
  );
  // Newly attached OOPIF after rolled-back start must NOT receive Network.enable.
  chrome.handle('Network.enable', () => {});
  chrome.commands.length = 0;
  const postRollbackOopif = await browser.attachSession(tab.id);
  await tab.network.configure(postRollbackOopif);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.enable'),
    [],
  );
  await postRollbackOopif.detach();

  // 2. Partial start failure must NOT disable a Network domain explicitly held by the user.
  await tab.network.enable();
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif.id) throw new Error('oopif enable refused');
    return undefined;
  });
  const oopif3 = await browser.attachSession(tab.id);
  chrome.handle('Network.enable', (_params, command) => {
    if (command.sessionId === oopif3.id) throw new Error('oopif3 enable refused');
    return undefined;
  });
  await tab.network.configure(oopif3);
  chrome.commands.length = 0;
  const startFailWithHolder = await tool('browser_capture', {
    tabId,
    channel: 'network',
    action: 'start',
  });
  assert.equal(startFailWithHolder.isError, true);
  assert.equal(tab.network.networkEnabled, true);
  assert.deepEqual(
    chrome.commands.filter((c) => c.method === 'Network.disable'),
    [],
  );
  await oopif3.detach();
  await oopif.detach();
  chrome.handle('Network.enable', () => {});
  assert.equal(await tab.network.disable(), true);

  // 3. Transient Network.disable failure on MCP stop is retried on subsequent stop and recovers cleanly.
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  let failDisableOnce = true;
  chrome.handle('Network.disable', () => {
    if (failDisableOnce) {
      failDisableOnce = false;
      throw new Error('disable temporarily rejected');
    }
    return undefined;
  });
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(tab.network.networkEnabled, true);
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(tab.network.networkEnabled, false);

  // 4. In-flight setExtraHeaders / setCacheEnabled(false) / setOffline(true) vs concurrent MCP stop.
  chrome.handle('Network.disable', () => {});
  for (const scenario of [
    {
      name: 'headers',
      method: 'Network.setExtraHTTPHeaders' as const,
      apply: () => tab.network.setExtraHeaders({ 'x-race': '1' }),
      clear: () => tab.network.setExtraHeaders({}),
    },
    {
      name: 'cache',
      method: 'Network.setCacheDisabled' as const,
      apply: () => tab.network.setCacheEnabled(false),
      clear: () => tab.network.setCacheEnabled(true),
    },
    {
      name: 'offline',
      method: 'Network.emulateNetworkConditions' as const,
      apply: () => tab.network.setOffline(true),
      clear: () => tab.network.setOffline(false),
    },
  ]) {
    // 4a. Config succeeds after stop ran mid-flight -> Network MUST stay enabled and propagate to new OOPIFs.
    await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
    let releaseConfig: (() => void) | undefined;
    chrome.replyOnce(
      scenario.method,
      () =>
        new Promise<void>((resolve) => {
          releaseConfig = resolve;
        }),
    );
    const applying = scenario.apply();
    await poll(async () => (releaseConfig ? true : undefined), { timeout: 2000 });
    const disablesBefore = chrome.commands.filter((c) => c.method === 'Network.disable').length;
    await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
    assert.equal(
      chrome.commands.filter((c) => c.method === 'Network.disable').length,
      disablesBefore,
      `${scenario.name}: stop must not disable Network while config is in flight`,
    );
    releaseConfig!();
    await applying;
    assert.equal(tab.network.networkEnabled, true);
    const lateOopif = await browser.attachSession(tab.id);
    chrome.commands.length = 0;
    await tab.network.configure(lateOopif);
    assert.ok(
      chrome.commands.some((c) => c.method === 'Network.enable' && c.sessionId === lateOopif.id),
      `${scenario.name}: late OOPIF must receive Network.enable`,
    );
    assert.ok(
      chrome.commands.some((c) => c.method === scenario.method && c.sessionId === lateOopif.id),
      `${scenario.name}: late OOPIF must receive persisted config`,
    );
    await lateOopif.detach();
    await scenario.clear();
    assert.equal(await tab.network.disable(), true);

    // 4b. Config fails after stop ran mid-flight -> pendingRelease tears down Network cleanly.
    await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
    let rejectConfig: ((err: Error) => void) | undefined;
    chrome.replyOnce(
      scenario.method,
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectConfig = reject;
        }),
    );
    const failingApply = scenario.apply();
    await poll(async () => (rejectConfig ? true : undefined), { timeout: 2000 });
    await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
    rejectConfig!(new Error(`${scenario.name} rejected`));
    await assert.rejects(() => failingApply);
    await poll(async () => (!tab.network.networkEnabled ? true : undefined), { timeout: 2000 });
    assert.equal(tab.network.networkEnabled, false);
  }

  // 5. Deferred teardown failure (config rejects AND subsequent async Network.disable rejects once)
  //    is recoverable via a subsequent MCP stop.
  await tool('browser_capture', { tabId, channel: 'network', action: 'start' });
  let rejectHeaders: ((err: Error) => void) | undefined;
  chrome.replyOnce(
    'Network.setExtraHTTPHeaders',
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectHeaders = reject;
      }),
  );
  const pendingHeaders = tab.network.setExtraHeaders({ 'x-double-fail': '1' });
  await poll(async () => (rejectHeaders ? true : undefined), { timeout: 2000 });
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });

  let failDeferredDisableOnce = true;
  chrome.handle('Network.disable', () => {
    if (failDeferredDisableOnce) {
      failDeferredDisableOnce = false;
      throw new Error('deferred disable failed');
    }
    return undefined;
  });
  chrome.commands.length = 0;
  rejectHeaders!(new Error('headers failed'));
  await assert.rejects(() => pendingHeaders, /headers failed/);
  await poll(
    async () => (chrome.commands.some((c) => c.method === 'Network.disable') ? true : undefined),
    { timeout: 2000 },
  );
  assert.equal(tab.network.networkEnabled, true);

  // Subsequent MCP stop retries the retained idempotent release hook and finishes teardown cleanly.
  await tool('browser_capture', { tabId, channel: 'network', action: 'stop' });
  assert.equal(tab.network.networkEnabled, false);
  assert.equal(chrome.commands.filter((c) => c.method === 'Network.disable').length, 2);
});
