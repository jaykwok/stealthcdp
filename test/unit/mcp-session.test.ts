import fsPromises, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { expect } from '../fixtures/expect.ts';
import { Browser } from '../../src/browser/browser.ts';
import { acquireProfileLock, BrowserProcess } from '../../src/browser/launcher.ts';
import { Element } from '../../src/dom/element.ts';
import { ActionBlockedError, ProfileInUseError, TimeoutError } from '../../src/errors.ts';
import { InputActionError, InputBehavior, InputBlockedError } from '../../src/input/behavior.ts';
import {
  BrowserSessionManager,
  type BrowserSessionManagerOptions,
} from '../../src/runtime/manager.ts';
import { BrowserPool } from '../../src/runtime/pool.ts';
import { BrowserScheduler } from '../../src/runtime/scheduler.ts';
import { McpRegistry } from '../../src/runtime/registry.ts';
import { createBrowserMcpServer, toolError } from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { WebSocketTransport } from '../../src/transport/websocket.ts';
import assert from 'node:assert/strict';
import { EventHub, poll, removeTree } from '../../src/utils.ts';
import { createLaunchedMcpFixture } from '../fixtures/mcp-scripted.ts';

const free = new AbortController().signal;
/** A promise settled from outside, for an action or operation that must stay in progress. */
function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fakeTab(browser: any, id = 'tab') {
  const hub = new EventHub<{ method: string; event: unknown }>();
  const session: any = {
    id: `session-${id}`,
    closed: false,
    disconnected: new EventHub(),
    on: (method: string, listener: (event: any) => void) =>
      hub.on((e) => {
        if (e.method === method) listener(e.event);
      }),
    send: async () => ({}),
    sendWith: async () => ({ nodes: [] }),
  };
  const tab: any = {
    id,
    url: 'https://fixture.test/',
    closed: false,
    browser,
    session,
    context: undefined,
    framesManager: { changes: new EventHub() },
    downloads: new EventHub(),
    inputBehavior: undefined as unknown as InputBehavior,
    network: { responses: new EventHub(), enable: async () => {} },
    setInputPolicy() {},
    withInput: (task: () => Promise<unknown>) => task(),
    activate: async () => {},
    keyboard: { press: async () => {} },
    bringToFront: async () => {
      browser.frontTab = tab;
    },
    close: async () => {
      tab.closed = true;
    },
  };
  tab.inputBehavior = new InputBehavior(
    (task) => tab.withInput(task),
    () => {},
  );
  tab.mainFrame = { id: 'frame', generation: 0, detached: false, session, tab, url: tab.url };
  tab.frames = [tab.mainFrame];
  const emit = (method: string, event: unknown = {}) => hub.emit({ method, event });
  return { tab, emit, listeners: () => hub.size };
}
function fakeBrowser() {
  const browser: any = {
    closed: false,
    owned: true,
    tabs: [],
    tabCreated: new EventHub(),
    input: {},
    close: async () => {
      browser.closed = true;
    },
  };
  return browser;
}
/** A session on one fake tab, past its lazy browser start. */
async function opened(options: { operationTimeout?: number; uploadDir?: string } = {}) {
  const browser = fakeBrowser();
  const fake = fakeTab(browser);
  browser.tabs.push(fake.tab);
  const allocation = new BrowserScheduler();
  const session = new BrowserMcpSession({
    ...options,
    acquire: async () => ({ browser, scheduler: allocation, release: async () => {} }),
  });
  await session.run(free, async () => {}, true);
  return { session, browser, allocation, ...fake };
}
const dialog = { type: 'confirm', message: 'Proceed?', defaultPrompt: '' };
const types = (session: BrowserMcpSession) => session.eventLog().events.map((event) => event.type);

test('an action interrupted by a dialog returns at once and keeps both queues until it settles', async () => {
  const { session, tab, emit, allocation, listeners } = await opened();
  const action = deferred<string>();
  const reply = await session.run(
    free,
    (signal) =>
      session.act(tab, { waitFor: 'auto', timeout: 5000, signal }, () => {
        queueMicrotask(() => emit('Page.javascriptDialogOpening', dialog));
        return action.promise;
      }),
    { mode: 'tab', tabId: tab.id },
  );
  expect(reply.result).toBeUndefined();
  expect(reply.summary).toMatchObject({ tabId: 't1', pending: true, dialog: { type: 'confirm' } });
  expect(listeners()).toBe(2); // The two dialog listeners stay installed between actions.
  expect(session.status().queuedOperations).toBe(1);
  expect(allocation.activeTabs).toBe(1);

  const history: string[] = [];
  const next = session.run(
    free,
    async () => {
      history.push('next');
    },
    { mode: 'tab', tabId: tab.id },
  );
  // A waiting operation stays cancellable.
  const controller = new AbortController();
  const cancelled = session.run(
    controller.signal,
    async () => {
      history.push('cancelled');
    },
    { mode: 'tab', tabId: tab.id },
  );
  controller.abort(new Error('Client cancelled'));
  await expect(cancelled).rejects.toThrow('Client cancelled');
  // The interrupt path answers dialogs meanwhile.
  await session.interrupt(free, async () => {
    history.push('interrupt');
  });
  await tick();
  expect(history).toEqual(['interrupt']);

  action.resolve('done');
  await next;
  expect(history).toEqual(['interrupt', 'next']);
  expect(types(session)).toContain('action-completed');
  await tick();
  expect(session.status().queuedOperations).toBe(0);
  expect(allocation.activeTabs).toBe(0);
  await session.dispose();
});

test('an action settling before a dialog opens keeps its result and the usual wait', async () => {
  const { session, tab, emit } = await opened();
  const reply = await session.run(free, (signal) =>
    session.act(tab, { waitFor: 'load', timeout: 5000, signal }, async () => {
      setTimeout(() => emit('Page.javascriptDialogOpening', dialog), 5);
      return 'clicked';
    }),
  );
  // Without the dialog event the load wait would run for the full timeout.
  expect(reply.result).toBe('clicked');
  expect(reply.summary.pending).toBeUndefined();
  expect(types(session)).not.toContain('action-completed');
  await session.dispose();
});

test('a failed background action is reported as an event, not an unhandled rejection', async (t) => {
  const { session, tab, emit } = await opened();
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const action = deferred<void>();
  await session.run(free, (signal) =>
    session.act(tab, { waitFor: 'none', timeout: 5000, signal }, () => {
      emit('Page.javascriptDialogOpening', dialog);
      return action.promise;
    }),
  );
  let notified = 0;
  session.changes.on(() => {
    notified++;
  });
  action.reject(new Error('Input click interrupted'));
  await session.run(free, async () => {});
  await sleep(5);
  expect(unhandled).toEqual([]);
  expect(notified).toBeGreaterThan(0);
  expect(session.eventLog().events.at(-1)).toMatchObject({
    type: 'action-failed',
    tabId: 't1',
    error: 'Input click interrupted',
  });
  await session.dispose();
});

test('an open dialog answers an action at once, and the operation deadline bounds its hold', async () => {
  const { session, tab, emit } = await opened({ operationTimeout: 40 });
  emit('Page.javascriptDialogOpening', dialog);
  const aborted = deferred<void>();
  const action = deferred<void>();
  const reply = await session.run(free, (signal) => {
    signal.addEventListener('abort', () => aborted.resolve());
    return session.act(tab, { waitFor: 'auto', timeout: 5000, signal }, () => action.promise);
  });
  expect(reply.summary).toMatchObject({ pending: true, dialog: { type: 'confirm' } });
  // A waiting tool has its own deadline, whatever the operation ahead of it does.
  const waiting = session.run(free, async () => 'never');
  await expect(waiting).rejects.toBeInstanceOf(TimeoutError);
  await expect(waiting).rejects.toThrow('Browser operation deadline exceeded');
  await aborted.promise;
  expect(session.status().queuedOperations).toBe(1);
  action.resolve();
  await expect(session.run(free, async () => 'next')).resolves.toBe('next');
  await session.dispose();
});

test('a dialog event of another tab or a closed dialog does not end an action early', async () => {
  const { session, tab, emit } = await opened();
  const other = fakeTab(tab.browser, 'other');
  tab.browser.tabs.push(other.tab);
  tab.browser.tabCreated.emit(other.tab);
  emit('Page.javascriptDialogOpening', dialog);
  emit('Page.javascriptDialogClosed');
  const reply = await session.run(free, (signal) =>
    session.act(tab, { waitFor: 'none', timeout: 5000, signal }, async () => {
      other.emit('Page.javascriptDialogOpening', dialog);
      await sleep(5);
      return 'done';
    }),
  );
  expect(reply.result).toBe('done');
  expect(reply.summary.pending).toBeUndefined();
  expect(reply.summary.dialog).toBeNull();
  await session.dispose();
});

test('an abort after the action reports the action as completed', async () => {
  const { session, tab } = await opened();
  const controller = new AbortController();
  let actions = 0;
  const failure = await session
    .act(tab, { waitFor: 'load', timeout: 5000, signal: controller.signal }, async () => {
      actions++;
      setTimeout(
        () => controller.abort(new TimeoutError('Browser operation deadline exceeded')),
        5,
      );
    })
    .catch((error: Error) => error);
  expect(failure).toBeInstanceOf(TimeoutError);
  expect((failure as Error).message).toMatch(/^Action completed, but .*not replayed$/);
  expect((failure as Error).message).toContain('Browser operation deadline exceeded');
  expect(((failure as Error).cause as Error).message).toBe('Browser operation deadline exceeded');
  expect(actions).toBe(1);
  // Already aborted when the action returns: the same report.
  const aborted = new AbortController();
  await expect(
    session.act(tab, { waitFor: 'auto', timeout: 5000, signal: aborted.signal }, async () => {
      aborted.abort(new Error('Client cancelled'));
    }),
  ).rejects.toThrow(/^Action completed, but .*Client cancelled/);
  // waitFor none has nothing left to wait for.
  const none = new AbortController();
  none.abort();
  const reply = await session.act(
    tab,
    { waitFor: 'none', timeout: 5000, signal: none.signal },
    async () => 'done',
  );
  expect(reply.result).toBe('done');
  await session.dispose();
});

test('queue updates notify without filling the event log', async () => {
  const { session } = await opened();
  await tick();
  const before = session.eventLog().events.length;
  let notified = 0;
  session.changes.on(() => {
    notified++;
  });
  const gate = deferred<void>();
  const running = session.run(free, () => gate.promise);
  expect(notified).toBe(1);
  gate.resolve();
  await running;
  await tick();
  expect(notified).toBe(2);
  expect(session.eventLog().events.length).toBe(before);
  await session.dispose();
});

test('tab info reports the last input without its trace or random state', async () => {
  const { session, tab } = await opened();
  expect(session.tabInfo(tab).lastInput).toBeUndefined();
  tab.inputBehavior.lastReport = {
    action: 'click',
    status: 'interrupted',
    seed: 7,
    randomState: 8,
    completedSegments: 1,
    events: 2,
    trace: [{ type: 'mouseMoved', x: 1, y: 2 }],
    cleanupErrors: ['secret detail'],
    phase: 'done',
    cleanup: 'failed',
  };
  expect(session.tabInfo(tab).lastInput).toEqual({
    action: 'click',
    status: 'interrupted',
    events: 2,
    completedSegments: 1,
    cleanup: 'failed',
  });
  await session.dispose();
});

test('toolError and background action-failed expose truncated InputBlockedError root causes', async () => {
  const root = new TimeoutError(
    'Input cleanup deadline exceeded (pending: Input.dispatchMouseEvent x1)',
  );
  const blocked = new InputBlockedError('Input cleanup was not confirmed; use a new connection', {
    cause: root,
  });
  const bare = toolError(blocked).structuredContent as Record<string, unknown>;
  expect(bare.error).toBe('InputBlockedError');
  expect(bare.causeError).toBe('TimeoutError');
  expect(bare.causeMessage).toBe(
    'TimeoutError: Input cleanup deadline exceeded (pending: Input.dispatchMouseEvent x1)',
  );

  const wrapped = new InputActionError(
    {
      action: 'click',
      status: 'interrupted',
      seed: 1,
      randomState: 1,
      completedSegments: 0,
      events: 0,
      dispatched: 0,
      sent: {
        moves: 0,
        wheels: 0,
        presses: 0,
        keys: 0,
        characters: 0,
        releases: 0,
        text: 0,
        composition: 0,
      },
      skippedMoves: 0,
      lateReplies: 0,
      presentationRecoveries: 0,
      plannedMs: 0,
      actualMs: 0,
      trace: [],
      cleanupErrors: [],
      phase: 'done',
      cleanup: 'completed',
    },
    blocked,
  );
  const wrappedData = toolError(wrapped).structuredContent as Record<string, unknown>;
  expect(wrappedData.error).toBe('InputActionError');
  expect(wrappedData.causeError).toBe('InputBlockedError');
  expect(wrappedData.causeMessage).toBe(
    'TimeoutError: Input cleanup deadline exceeded (pending: Input.dispatchMouseEvent x1)',
  );

  const longBlocked = new InputBlockedError('blocked', { cause: new Error('x'.repeat(2500)) });
  const longData = toolError(longBlocked).structuredContent as Record<string, unknown>;
  expect(typeof longData.causeMessage).toBe('string');
  expect((longData.causeMessage as string).length).toBe(1000);

  const withoutCause = toolError(new InputBlockedError('blocked')).structuredContent as Record<
    string,
    unknown
  >;
  expect(withoutCause.causeMessage).toBeUndefined();

  const { session, tab, emit } = await opened();
  emit('Page.javascriptDialogOpening', dialog);
  const pendingAction = deferred<void>();
  const outcome = await session.run(free, (signal) =>
    session.act(tab, { waitFor: 'auto', timeout: 5000, signal }, () => pendingAction.promise),
  );
  expect(outcome.summary).toMatchObject({ pending: true });
  pendingAction.reject(wrapped);
  const failed = await poll(
    async () => session.eventLog().events.find((event) => event.type === 'action-failed'),
    { timeout: 1000 },
  );
  expect(failed.error).toContain(
    'TimeoutError: Input cleanup deadline exceeded (pending: Input.dispatchMouseEvent x1)',
  );
  expect((failed.error ?? '').length).toBeLessThanOrEqual(2000);
  await session.dispose();
});

test('snapshots mask passwords by attribute name, whatever other attribute values say', async () => {
  const { session, tab } = await opened();
  const fields: Record<number, string[] | undefined> = {
    1: ['name', 'type', 'type', 'password'],
    2: ['name', 'type', 'type', 'text'],
    3: ['name', 'type'],
    4: ['type', 'PASSWORD'],
    5: ['aria-label', 'type', 'value', 'password', 'type', 'password'],
    6: ['name', 'type', 'id', 'password'],
    7: undefined,
  };
  tab.session.sendWith = async (
    method: string,
    _wait: unknown,
    params?: { backendNodeId?: number },
  ) => {
    if (method === 'DOM.describeNode') {
      const attributes = fields[params!.backendNodeId!];
      if (!attributes) throw new Error('Node is gone');
      return { node: { attributes } };
    }
    return {
      nodes: Object.keys(fields).map((id) => ({
        nodeId: id,
        role: { value: 'textbox' },
        name: { value: `field ${id}` },
        value: { value: `value-${id}` },
        backendDOMNodeId: Number(id),
      })),
    };
  };
  const { nodes } = await session.snapshot('tab', { limit: 10 }, {});
  expect(nodes.map((node) => node.value)).toEqual([
    '••••',
    'value-2',
    'value-3',
    '••••',
    '••••',
    'value-6',
    '••••',
  ]);
  await session.dispose();
});

test('a snapshot beyond the node limit says so, on every page and in its text', async () => {
  const { session, tab } = await opened();
  const tree = (count: number) => [
    { nodeId: 'root', role: { value: 'generic' }, childIds: [...Array(count).keys()].map(String) },
    ...[...Array(count).keys()].map((i) => ({
      nodeId: String(i),
      parentId: 'root',
      role: { value: 'button' },
      name: { value: `b${i}` },
    })),
  ];
  tab.session.sendWith = async () => ({ nodes: tree(20_050) });
  const first = await session.snapshot('tab', { limit: 100 }, {});
  expect(first).toMatchObject({
    totalNodes: 20_000,
    capped: true,
    truncated: true,
    nextOffset: 100,
  });
  expect(BrowserMcpSession.snapshotText(first)).toContain('[100 of 20000+ nodes; continue with');
  const last = await session.snapshot('tab', { limit: 100, offset: 19_900 }, {});
  expect(last).toMatchObject({ capped: true, truncated: true, nextOffset: null });
  expect(last.nodes).toHaveLength(100);
  expect(BrowserMcpSession.snapshotText(last)).toContain('Stopped at the limit of 20000 nodes');
  // Exactly at the limit nothing was left out.
  tab.session.sendWith = async () => ({ nodes: tree(20_000) });
  const whole = await session.snapshot('tab', { limit: 100, offset: 19_900 }, {});
  expect(whole).toMatchObject({
    totalNodes: 20_000,
    capped: false,
    truncated: false,
    nextOffset: null,
  });
  expect(BrowserMcpSession.snapshotText(whole)).not.toContain('nodes');
  await session.dispose();
});

test('ref eviction drops the least recently used ref', async () => {
  const { session, tab } = await opened();
  const add = (id: number) => session.addRef(new Element(tab.mainFrame, id, 0, tab.session));
  const refs = [...Array(2000).keys()].map((i) => add(i + 1));
  // Used through element() and observed again through addRef().
  session.element('tab', refs[0]!);
  expect(add(2)).toBe(refs[1]);
  expect(session.status().retainedRefs).toBe(2000);
  add(2001);
  expect(session.status().retainedRefs).toBe(2000);
  expect(() => session.element('tab', refs[2]!)).toThrow('Unknown or expired ref');
  expect(session.element('tab', refs[0]!).backendNodeId).toBe(1);
  expect(session.element('tab', refs[1]!).backendNodeId).toBe(2);
  // A live node evicted earlier gets a new ref.
  expect(add(3)).not.toBe(refs[2]);
  await session.dispose();
});

test('upload names cannot probe outside the directory, and errors hide host paths', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'stealthcdp-upload-')));
  const root = join(base, 'uploads');
  await mkdir(root);
  await writeFile(join(root, 'a.txt'), 'a');
  await writeFile(join(root, '..dots.txt'), 'dots');
  await writeFile(join(base, 'outside.txt'), 'outside');
  const { session } = await opened({ uploadDir: root });
  try {
    expect(await session.uploadPaths(['a.txt', '..dots.txt'])).toEqual([
      join(root, 'a.txt'),
      join(root, '..dots.txt'),
    ]);
    // An existing and a missing file outside are refused alike, before the file system is asked.
    for (const name of [`..${sep}outside.txt`, '../outside.txt', '../missing.txt', 'x/../../y'])
      await expect(session.uploadPaths([name])).rejects.toThrow(
        `File is outside the upload directory: ${name}`,
      );
    await expect(session.uploadPaths([join(base, 'outside.txt')])).rejects.toThrow('relative');
    await expect(session.uploadPaths(['.'])).rejects.toThrow('outside');
    const missing = await session.uploadPaths(['missing.txt']).catch((error: Error) => error);
    expect((missing as Error).message).toBe('Cannot read upload file: missing.txt');
    expect((missing as Error).message).not.toContain(base);
    expect(((missing as Error).cause as NodeJS.ErrnoException).code).toBe('ENOENT');
    // Junctions need no privilege on Windows; a link that leaves the directory is still refused.
    await symlink(base, join(root, 'link'), 'junction');
    await expect(session.uploadPaths([join('link', 'outside.txt')])).rejects.toThrow('outside');
    const gone = new BrowserMcpSession({ uploadDir: join(base, 'absent') });
    const noDirectory = await gone.uploadPaths(['a.txt']).catch((error: Error) => error);
    expect((noDirectory as Error).message).toBe('The upload directory is not available');
    await gone.dispose();
  } finally {
    await session.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test('response capture reports whether it records', async () => {
  const { session } = await opened();
  expect(await session.capture('tab', 'clear')).toBe(false);
  expect(await session.capture('tab', 'start')).toBe(true);
  expect(await session.capture('tab', 'start')).toBe(true);
  expect(await session.capture('tab', 'clear')).toBe(true);
  expect(await session.capture('tab', 'stop')).toBe(false);
  expect(await session.capture('tab', 'stop')).toBe(false);
  await session.dispose();
});

test('a session connects only through a browser pool', () => {
  expect(() => new BrowserMcpSession({ connect: { endpoint: 'ws://127.0.0.1:1' } })).toThrow(
    'browser pool',
  );
});

/** A manager whose Browser.launch yields a fake browser, one lease and an in-memory modern client. */
async function connected(t: TestContext, options: BrowserSessionManagerOptions = {}) {
  const browser = fakeBrowser();
  const fake = fakeTab(browser);
  const context = {
    id: 'context',
    close: async () => {},
    newTab: async () => {
      browser.tabs.push(fake.tab);
      browser.tabCreated.emit(fake.tab);
      return fake.tab;
    },
  };
  fake.tab.context = context;
  browser.newContext = async () => context;
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client(
    { name: 'tools', version: '1' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close();
    await manager.close();
  });
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const session = manager.session('alice', id);
  return { browser, ...fake, client, server, manager, session, tool };
}
const reported = (reply: CallToolResult) => reply.structuredContent as Record<string, any>;

test('tools refuse invalid or conflicting arguments cleanly', async (t) => {
  const { tool } = await connected(t, {
    allowNetworkBody: true,
    extensions: ['downloads', 'evaluate', 'handoff', 'network', 'admin'],
  });
  await tool('browser_navigate', { action: 'open' });
  const tabId = 'tab';
  for (const [name, args] of [
    ['browser_navigate', { action: 'goto', tabId }],
    ['browser_close_tab', { tabId: 'active' }],
    ['browser_find', { tabId, target: { css: 'a' }, frameId: 'f1', allFrames: true }],
    ['browser_wait', { tabId }],
    ['browser_screenshot', { tabId, ref: 'e1', fullPage: true }],
    ['browser_screenshot', { tabId, includeFrames: true }],
    ['browser_screenshot', { tabId, scale: 0.5, maxWidth: 800 }],
    ['browser_screenshot', { tabId, format: 'png', quality: 80 }],
    ['browser_screenshot', { tabId, marks: 'interactive', scale: 1, maxWidth: 800 }],
    ['browser_admin', { command: { action: 'storage_clear_site_data', tabId } }],
  ] as const) {
    const reply = await tool(name, args);
    expect(reply.isError).toBe(true);
    expect(reported(reply).error).toBe('TypeError');
  }
  // Invalid shapes, missing required fields, and conflicting locators fail schema validation.
  for (const [name, args] of [
    ['browser_admin', { command: { action: 'environment_align', tabId } }],
    ['browser_act', { tabId }],
    ['browser_act', { tabId, steps: [] }],
    ['browser_act', { tabId, action: 'click', ref: 'e1' }],
    ['browser_act', { tabId, action: 'click', steps: [{ action: 'press_key', key: 'Enter' }] }],
    ['browser_close_tab', {}],
    ['browser_find', { tabId }],
    ['browser_find', { tabId, target: { css: 'a', xpath: '//a' } }],
    ['browser_find', { tabId, selector: 'a' }],
    ['browser_wait', { tabId, selector: 'a' }],
    ['browser_response_body', { tabId }],
    ['browser_admin', { command: { action: 'input_policy_set', tabId } }],
    ['browser_admin', { command: { action: 'environment_set', tabId } }],
  ] as const) {
    const reply = await tool(name, args);
    expect(reply.isError).toBe(true);
  }
  // Valid forms with an unknown tabId fail with DisconnectedError.
  for (const [name, args] of [
    [
      'browser_admin',
      {
        command: {
          action: 'environment_align',
          tabId: 'missing',
          environment: { timezone: 'UTC' },
        },
      },
    ],
    [
      'browser_act',
      { tabId: 'missing', steps: [{ action: 'drag', from: { ref: 'e1' }, to: { ref: 'e2' } }] },
    ],
    [
      'browser_act',
      { tabId: 'missing', steps: [{ action: 'drag', from: { ref: 'e1' }, to: { x: 1, y: 2 } }] },
    ],
    ['browser_act', { tabId: 'missing', steps: [{ action: 'scroll', ref: 'e1', deltaY: 10 }] }],
    ['browser_screenshot', { tabId: 'missing', fullPage: true }],
    ['browser_screenshot', { tabId: 'missing', ref: 'e1' }],
    ['browser_screenshot', { tabId: 'missing', maxWidth: 800 }],
  ] as const) {
    const reply = await tool(name, args);
    expect(reply.isError).toBe(true);
    expect(reported(reply).error).toBe('DisconnectedError');
  }
});

test('a failed follow-up snapshot does not turn a completed action into an error', async (t) => {
  const { tool, tab } = await connected(t);
  await tool('browser_navigate', { action: 'open' });
  tab.session.sendWith = async () => {
    throw new Error('Tree is gone');
  };
  const reply = await tool('browser_act', {
    tabId: 'tab',
    steps: [{ action: 'press_key', key: 'Enter' }],
    waitFor: 'none',
    snapshot: true,
  });
  expect(reply.isError).toBeFalsy();
  expect(reported(reply)).toMatchObject({
    completedSteps: 1,
    totalSteps: 1,
    tabId: 't1',
    snapshotError: 'Tree is gone',
  });
  expect(reported(reply).stepResults[0]).toEqual({
    index: 0,
    action: 'press_key',
    pressed: 'Enter',
  });
  expect(reported(reply).snapshot).toBeUndefined();
});

test('tool steps without a timeout of their own stop at the operation deadline', async (t) => {
  const uploads = await mkdtemp(join(tmpdir(), 'stealthcdp-upload-'));
  const states = await mkdtemp(join(tmpdir(), 'stealthcdp-state-'));
  t.after(async () => {
    await rm(uploads, { recursive: true, force: true });
    await rm(states, { recursive: true, force: true });
  });
  await writeFile(join(uploads, 'a.txt'), 'a');
  const { tool, tab, session } = await connected(t, {
    operationTimeout: 60,
    uploadDir: uploads,
    stateDir: states,
    extensions: ['downloads', 'evaluate', 'handoff', 'admin'],
  });
  await tool('browser_navigate', { action: 'open' });
  const stuck = () => new Promise(() => {});
  const ref = session.addRef(new Element(tab.mainFrame, 1, 0, tab.session));
  tab.screenshot = stuck;
  tab.close = stuck;
  tab.session.sendWith = stuck;
  tab.context.storageState = stuck;
  tab.context.restoreStorage = stuck;
  for (const [name, args] of [
    ['browser_screenshot', { tabId: 'tab' }],
    ['browser_screenshot', { tabId: 'tab', ref }],
    ['browser_act', { tabId: 'tab', steps: [{ action: 'upload', ref, files: ['a.txt'] }] }],
    ['browser_admin', { command: { action: 'storage_save', name: 'login', tabId: 'tab' } }],
    ['browser_close_tab', { tabId: 'tab' }],
  ] as const) {
    const reply = await tool(name, args);
    expect(reported(reply)).toMatchObject({
      error: 'TimeoutError',
      message: 'Browser operation deadline exceeded',
    });
  }
  // A restore reads the file first, then waits on the browser.
  tab.context.storageState = async () => ({ version: 2, cookies: [], origins: [] });
  expect(
    (
      await tool('browser_admin', {
        command: {
          action: 'storage_save',
          name: 'login',
          tabId: 'tab',
        },
      })
    ).isError,
  ).toBeFalsy();
  expect(
    reported(
      await tool('browser_admin', {
        command: {
          action: 'storage_restore',
          name: 'login',
          tabId: 'tab',
        },
      }),
    ),
  ).toMatchObject({ error: 'TimeoutError' });
});

test('browser_act select stops at its own timeout', async (t) => {
  const { tool, tab, session } = await connected(t);
  await tool('browser_navigate', { action: 'open' });
  const ref = session.addRef(new Element(tab.mainFrame, 1, 0, tab.session));
  tab.withInput = () => new Promise(() => {});
  const reply = await tool('browser_act', {
    tabId: 'tab',
    steps: [{ action: 'select', ref, values: ['a'] }],
    timeout: 20,
  });
  expect(reported(reply)).toMatchObject({
    error: 'InputActionError',
    causeError: 'TimeoutError',
  });
});

test('browser_capture network reports the real recording state after clear', async (t) => {
  const { tool } = await connected(t, { extensions: ['network'] });
  await tool('browser_navigate', { action: 'open' });
  const network = async (action: string) =>
    reported(await tool('browser_capture', { channel: 'network', action, tabId: 'tab' })).capturing;
  expect(await network('clear')).toBe(false);
  expect(await network('start')).toBe(true);
  expect(await network('clear')).toBe(true);
  expect(await network('stop')).toBe(false);
  expect(await network('clear')).toBe(false);
});

test('a handoff waits its turn to move focus, answers past the queue and forgets the front tab', async (t) => {
  const { tool, client, session, browser, tab } = await connected(t, { humanInteraction: true });
  await tool('browser_navigate', { action: 'open' });
  let prompts = 0,
    action: 'accept' | 'decline' = 'accept',
    atPrompt: unknown;
  let holdQueue: Promise<unknown> | undefined;
  const queue = deferred<void>();
  client.setRequestHandler('elicitation/create', async () => {
    prompts++;
    atPrompt = browser.frontTab;
    // The user switches tabs, and another operation takes the queue meanwhile.
    browser.frontTab = tab;
    holdQueue = session.run(free, () => queue.promise);
    return action === 'accept' ? { action, content: { finished: true } } : { action };
  });
  const gate = deferred<void>();
  const running = session.run(free, () => gate.promise);
  let settled = false;
  const first = tool('browser_handoff', { tabId: 'tab' }).then((reply) => {
    settled = true;
    return reply;
  });
  await sleep(20);
  expect(prompts).toBe(0);
  expect(settled).toBe(false);
  gate.resolve();
  await running;
  const reply = await first;
  expect(prompts).toBe(1);
  expect(atPrompt).toBeUndefined();
  expect(reported(reply).completed).toBe(true);
  expect(browser.frontTab).toBeUndefined();
  queue.resolve();
  await holdQueue;
  // A declined second round forgets it as well.
  action = 'decline';
  expect(reported(await tool('browser_handoff', { tabId: 'tab' })).completed).toBe(false);
  expect(prompts).toBe(2);
  expect(browser.frontTab).toBeUndefined();
  await holdQueue;
});

test('resource updates are coalesced', async (t) => {
  const { client, session } = await connected(t);
  const updates: string[] = [];
  client.setNotificationHandler('notifications/resources/updated', ({ params }) => {
    updates.push(params.uri);
  });
  const subscription = await client.listen({
    resourceSubscriptions: ['browser://state', 'browser://events'],
  });
  await sleep(60);
  updates.length = 0;
  for (let i = 0; i < 100; i++) session.changed('burst');
  await poll(async () => (updates.length >= 2 ? true : undefined), { timeout: 2000 });
  await sleep(60);
  expect(updates.sort()).toEqual(['browser://events', 'browser://state']);
  for (let i = 0; i < 10; i++) session.changed('later');
  await poll(async () => (updates.length >= 4 ? true : undefined), { timeout: 2000 });
  await sleep(60);
  expect(updates).toHaveLength(4);
  await subscription?.close();
});

test('server cleanup runs once, on the transport closing or on close()', async (t) => {
  const closes = t.mock.method(BrowserSessionManager.prototype, 'close');
  const manager = new BrowserSessionManager();
  t.after(() => manager.close());
  closes.mock.resetCalls();
  const { id } = manager.create('alice');
  const session = manager.session('alice', id);

  // A bound instance stops listening when its transport closes, connected or not.
  const bound = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  expect(session.changes.size).toBe(1);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await bound.connect(b);
  await a.close();
  await poll(async () => (session.changes.size === 0 ? true : undefined), { timeout: 2000 });
  await bound.close();
  await bound.close();
  expect(closes.mock.callCount()).toBe(0);

  // An owning instance closes its manager once, even without a first message.
  const owning = createBrowserMcpServer();
  const [c, d] = InMemoryTransport.createLinkedPair();
  await owning.connect(d);
  await c.close();
  await poll(async () => (closes.mock.callCount() ? true : undefined), { timeout: 2000 });
  await owning.close();
  expect(closes.mock.callCount()).toBe(1);

  // close() first: the transport closing afterwards changes nothing.
  closes.mock.resetCalls();
  const closing = createBrowserMcpServer();
  const [e, f] = InMemoryTransport.createLinkedPair();
  await closing.connect(f);
  await closing.close();
  await e.close();
  await tick();
  expect(closes.mock.callCount()).toBe(1);

  // Never connected: close() alone cleans up.
  const unused = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  expect(session.changes.size).toBe(1);
  await unused.close();
  expect(session.changes.size).toBe(0);
});

test('a manager failure during transport close reaches the server error callback', async (t) => {
  const failure = new Error('Browser did not close');
  t.mock.method(BrowserSessionManager.prototype, 'close', async () => {
    throw failure;
  });
  const server = createBrowserMcpServer();
  const errors: Error[] = [];
  server.server.onerror = (error) => errors.push(error);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await a.close();
  await poll(async () => (errors.length ? true : undefined), { timeout: 2000 });
  expect(errors).toEqual([failure]);
  await expect(server.close()).rejects.toBe(failure);
});

test('BrowserPool retains entries whose close() failed so subsequent close() retries them', async (t) => {
  let closeCalls = 0;
  let closed = false;
  const fakeBrowser: any = {
    get closed() {
      return closed;
    },
    get needsClose() {
      return !closed;
    },
    input: { blocked: false },
    async newContext() {
      return { id: 'ctx-1', async close() {} };
    },
    async close() {
      closeCalls++;
      if (closeCalls === 1) throw new Error('Transient browser close failure');
      closed = true;
    },
  };
  t.mock.method(Browser, 'launch', async () => fakeBrowser);

  const pool = new BrowserPool({}, 2, 4, 16);
  const alloc = await pool.acquire(free);
  await alloc.release();
  expect(pool.stats().browsers).toBe(1);

  // First close fails while browser is still open: pool frees the active slot yet retains the
  // browser in pendingClose so subsequent close() retries instead of losing the live process.
  await expect(pool.close()).rejects.toThrow('Transient browser close failure');
  expect(closeCalls).toBe(1);
  expect(pool.stats().browsers).toBe(0);

  // Second close retries the failed browser and cleans it up once closed.
  await pool.close();
  expect(closeCalls).toBe(2);
  expect(pool.stats().browsers).toBe(0);

  // Third close is a clean no-op once the browser has actually closed.
  await pool.close();
  expect(closeCalls).toBe(2);
});

test('BrowserSessionManager.close() retries real owned Browser process teardown after CDP disconnect', async (t) => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Browser.close', () => {});
  let processCloseAttempts = 0;
  const diagnostics = { exited: false };
  t.mock.method(BrowserProcess, 'start', async () => ({
    endpoint: chrome.endpoint,
    transport: await WebSocketTransport.connect(chrome.endpoint),
    process: {
      released: false,
      diagnostics,
      captureDiagnostics: async () => {},
      waitForExit: async () => false,
      close: async () => {
        processCloseAttempts++;
        if (processCloseAttempts === 1) throw new Error('Owned Chrome process still running');
        diagnostics.exited = true;
      },
    },
  }));

  const manager = new BrowserSessionManager({ launch: { headless: true } });
  const { id } = manager.create('alice');
  await manager.run('alice', id, () => manager.session('alice', id).newTab(free));

  // First close disconnects CDP (browser.closed === true) but fails killing the OS process.
  await expect(manager.close()).rejects.toThrow('Owned Chrome process still running');
  expect(processCloseAttempts).toBe(1);
  expect(diagnostics.exited).toBe(false);
  // Manager stays stopped against new leases while close is retried.
  expect(() => manager.create('alice')).toThrow(/stopping/i);

  // Second close reaches the pool and retries closing the owned process until exited.
  await manager.close();
  expect(processCloseAttempts).toBe(2);
  expect(diagnostics.exited).toBe(true);

  // Subsequent close is an idempotent no-op.
  await manager.close();
  expect(processCloseAttempts).toBe(2);
});

test('McpRegistry prunes closed tab aliases while preserving pinned opener and download references', async () => {
  const registry = new McpRegistry();
  for (let i = 0; i < 10_000; i++) {
    const rawId = `target-${i}`;
    const alias = registry.tabAlias(rawId);
    expect(registry.resolveTabAlias(alias)).toBe(rawId);
    registry.onTabClosed(rawId, []);
  }
  expect(registry.retainedTabAliases).toBe(0);
  expect(registry.hasTabAlias('target-0')).toBe(false);
  expect(registry.hasTabAlias('target-9999')).toBe(false);

  // Pinned opener (live popup) and pinned download retain closed tab aliases until no longer needed.
  const openerAlias = registry.tabAlias('opener-raw');
  const popupAlias = registry.tabAlias('popup-raw');
  const downloadTabAlias = registry.tabAlias('dl-raw');
  registry.openers.set('popup-raw', 'opener-raw');
  const livePopup = { id: 'popup-raw', frames: [] } as any;

  registry.onTabClosed('opener-raw', [livePopup], ['dl-raw']);
  expect(registry.hasTabAlias('opener-raw')).toBe(true);
  expect(registry.resolveTabAlias(openerAlias)).toBe('opener-raw');
  expect(registry.hasTabAlias('dl-raw')).toBe(true);
  expect(registry.resolveTabAlias(downloadTabAlias)).toBe('dl-raw');
  expect(registry.hasTabAlias('popup-raw')).toBe(true);
  expect(registry.resolveTabAlias(popupAlias)).toBe('popup-raw');

  // Once the popup closes and no downloads pin old tabs, all closed aliases are reclaimed.
  registry.onTabClosed('popup-raw', []);
  expect(registry.retainedTabAliases).toBe(0);

  // Session act() summary keeps the original tab alias when an action closes the tab, without
  // re-minting a stale alias in the registry.
  const { session, tab } = await opened();
  const originalAlias = session.tabAlias(tab.id);
  const { summary } = await session.act(
    tab,
    { waitFor: 'none', timeout: 1000, signal: free },
    async () => {
      tab.closed = true;
      tab.session.disconnected.emit(undefined);
    },
  );
  expect(summary.tabClosed).toBe(true);
  expect(summary.tabId).toBe(originalAlias);
  expect(session.status().retainedTabAliases).toBe(0);
  await session.dispose();
});

test('BrowserMcpSession configures downloadDir on pre-existing tabs and updates entry.file after rename', async (t) => {
  await using chrome = await ScriptedChrome.start();
  const existingId = chrome.addPage({ url: 'https://example.test/' });
  const downloadCalls: unknown[] = [];
  chrome.handle('Browser.setDownloadBehavior', (params) => {
    downloadCalls.push(params);
  });
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-existing-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  const browser = await chrome.connect({ attach: 'all' });
  t.after(() => browser.disconnect());
  const session = new BrowserMcpSession({
    downloadDir: dlDir,
    exposeExistingTabs: true,
    acquire: async () => ({
      browser,
      scheduler: new BrowserScheduler({ queueLimit: 16 }),
      release: async () => {},
    }),
  });
  t.after(() => session.dispose());

  // Connecting without calling newTab() must still configure Browser.setDownloadBehavior once.
  await session.getBrowser(free);
  expect(downloadCalls).toHaveLength(1);
  expect(downloadCalls[0]).toMatchObject({
    behavior: 'allowAndName',
    downloadPath: dlDir,
    eventsEnabled: true,
  });

  // Resolving the existing tab reuses the already-prepared context without duplicate CDP calls.
  const tab = await session.resolveTab(undefined, free);
  expect(tab.id).toBe(existingId);
  expect(downloadCalls).toHaveLength(1);

  // A popup can disappear before downloadWillBegin. Restore the name without
  // assigning its download to the opener or consuming the next MCP receipt.
  await writeFile(join(dlDir, 'manual-guid'), 'manual');
  await writeFile(join(dlDir, 'report.pdf'), 'original');
  const popup = chrome.addPage({ openerId: tab.id });
  chrome.destroyTarget(popup);
  chrome.emit('Browser.downloadWillBegin', {
    frameId: popup,
    guid: 'manual-guid',
    url: 'https://example.test/report.pdf',
    suggestedFilename: '../report.pdf',
  });
  chrome.emit('Browser.downloadProgress', {
    guid: 'manual-guid',
    totalBytes: 6,
    receivedBytes: 6,
    state: 'completed',
  });
  await poll(
    async () => {
      const names = await readdir(dlDir);
      return names.includes('report (1).pdf') && !names.includes('manual-guid') ? true : undefined;
    },
    { timeout: 2000 },
    'unattributed popup download',
  );
  expect(await readFile(join(dlDir, 'report (1).pdf'), 'utf8')).toBe('manual');
  expect(await readFile(join(dlDir, 'report.pdf'), 'utf8')).toBe('original');
  expect(session.downloadList()).toEqual([]);
  expect(session.latestDownload).toBe(0);

  // Completed download renames <guid> to sanitized original filename before downloadList/wait settle.
  await writeFile(join(dlDir, 'dl-guid-1'), 'pdf-bytes');
  const waiting = session.waitForDownload(session.tabAlias(tab.id), undefined, { timeout: 2000 });
  chrome.emit('Browser.downloadWillBegin', {
    frameId: tab.mainFrame.id,
    guid: 'dl-guid-1',
    url: 'https://example.test/invoice.pdf',
    suggestedFilename: '../invoice.pdf',
  });
  chrome.emit('Browser.downloadProgress', {
    guid: 'dl-guid-1',
    totalBytes: 9,
    receivedBytes: 9,
    state: 'completed',
  });
  const entry = await waiting;
  expect(entry).toMatchObject({
    sequence: 1,
    guid: 'dl-guid-1',
    suggestedFilename: '../invoice.pdf',
    state: 'completed',
    file: 'invoice.pdf',
  });
  expect(await readFile(join(dlDir, 'invoice.pdf'), 'utf8')).toBe('pdf-bytes');
});

test('concurrent getBrowser() waits for prepareContext() and shares failure rollback', async (t) => {
  const gate = deferred();
  let releases = 0;
  let downloadCalls = 0;
  const context = {
    setDownloadDirectory: () => {
      downloadCalls++;
      return gate.promise;
    },
  };
  const browser = {
    closed: false,
    tabs: [],
    defaultContext: context,
    tabCreated: new EventHub(),
    close: async () => {},
  };
  const session = new BrowserMcpSession({
    downloadDir: '/tmp/stealthcdp-dl',
    acquire: async () => ({
      browser: browser as unknown as Browser,
      context: context as unknown as Browser['defaultContext'],
      scheduler: new BrowserScheduler({ queueLimit: 16 }),
      release: async () => {
        releases++;
      },
    }),
  });
  t.after(() => session.dispose());

  let secondResolved = false;
  const first = session.getBrowser(free);
  await tick();
  const second = session.getBrowser(free).then((value) => {
    secondResolved = true;
    return value;
  });
  await tick();
  expect(downloadCalls).toBe(1);
  expect(secondResolved).toBe(false);

  gate.reject(new Error('download setup failed'));
  const results = await Promise.allSettled([first, second]);
  expect(results[0]?.status).toBe('rejected');
  expect(results[1]?.status).toBe('rejected');
  expect(secondResolved).toBe(false);
  expect(releases).toBe(1);
});

test('BrowserMcpSession does not eagerly configure defaultContext when no existing tabs are attached', async (t) => {
  let downloadCalls = 0;
  const browser = {
    closed: false,
    tabs: [],
    defaultContext: {
      setDownloadDirectory: async () => {
        downloadCalls++;
      },
    },
    tabCreated: new EventHub(),
    close: async () => {},
  };
  const session = new BrowserMcpSession({
    downloadDir: '/tmp/stealthcdp-dl',
    acquire: async () => ({
      browser: browser as unknown as Browser,
      scheduler: new BrowserScheduler({ queueLimit: 16 }),
      release: async () => {},
    }),
  });
  t.after(() => session.dispose());

  await session.getBrowser(free);
  expect(downloadCalls).toBe(0);
});

test('browser_admin exposes storage_clear_site_data without stateDir and screenshot saveAs rejects unsafe names', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-saveas-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  await using chrome = await ScriptedChrome.start();
  chrome.addPage({ url: 'https://example.test/' });
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Page.captureScreenshot', () => ({ data: Buffer.from('png').toString('base64') }));
  chrome.handle(
    'Page.getLayoutMetrics',
    () =>
      ({
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
        cssVisualViewport: {
          offsetX: 0,
          offsetY: 0,
          pageX: 0,
          pageY: 0,
          clientWidth: 800,
          clientHeight: 600,
          scale: 1,
          zoom: 1,
        },
        cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
      }) as any,
  );
  const server = createBrowserMcpServer({
    downloadDir: dlDir,
    exposeExistingTabs: true,
    connect: { endpoint: chrome.endpoint },
    extensions: ['downloads', 'admin'],
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'wave0', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const tools = (await client.listTools()).tools;
  const admin = tools.find((item) => item.name === 'browser_admin');
  const adminSchemaJson = JSON.stringify(admin?.inputSchema ?? {});
  expect(adminSchemaJson).toContain('storage_clear_site_data');
  expect(adminSchemaJson).not.toContain('storage_save');

  await client.callTool({ name: 'browser_navigate', arguments: { action: 'open' } });
  chrome.handle('Storage.clearDataForOrigin', () => undefined);
  const clearReply = (await client.callTool({
    name: 'browser_admin',
    arguments: {
      command: {
        action: 'storage_clear_site_data',
        origins: ['https://unused.test'],
        types: ['localStorage'],
      },
    },
  })) as CallToolResult;
  if (clearReply.isError) throw new Error(JSON.stringify(clearReply.content));
  expect(clearReply.structuredContent).toMatchObject({
    cleared: { origins: ['https://unused.test'] },
  });

  const saveReply = (await client.callTool({
    name: 'browser_admin',
    arguments: { command: { action: 'storage_save', name: 'x' } },
  })) as CallToolResult;
  expect(saveReply.isError).toBe(true);
  for (const badName of ['.', 'CON.png', 'C:foo.png', 'a/b.png']) {
    const reply = (await client.callTool({
      name: 'browser_screenshot',
      arguments: { saveAs: badName },
    })) as CallToolResult;
    expect(reply.isError).toBe(true);
  }
});

test('SessionStatus and browser://state expose permanent connection-level inputBlocked without leaking error details', async (t) => {
  const f = await createLaunchedMcpFixture(t);
  await f.tool('browser_navigate', { action: 'open', url: 'about:blank' });

  const readState = async () => {
    const res = await f.client.readResource({ uri: 'browser://state' });
    return JSON.parse((res.contents[0] as { text: string }).text) as Record<string, unknown>;
  };

  assert.equal(f.session.status().inputBlocked, false);
  assert.equal((await readState()).inputBlocked, false);
  assert.equal(reported(await f.tool('browser_tabs')).inputBlocked, false);

  // Transient cleanup-in-progress must NOT report permanent inputBlocked.
  f.browser.input.cleaningStarted();
  try {
    assert.equal(f.session.status().inputBlocked, false);
    assert.equal((await readState()).inputBlocked, false);
  } finally {
    f.browser.input.cleaningFinished();
  }

  // Permanent coordinator block sets inputBlocked: true without exposing internal error details.
  f.browser.input.block(new Error('SECRET_CLEANUP_DETAIL'));
  assert.equal(f.session.status().inputBlocked, true);
  const stateText = (
    (await f.client.readResource({ uri: 'browser://state' })).contents[0] as { text: string }
  ).text;
  assert.equal(JSON.parse(stateText).inputBlocked, true);
  assert.doesNotMatch(stateText, /SECRET_CLEANUP_DETAIL/);
  assert.equal(reported(await f.tool('browser_tabs')).inputBlocked, true);
});

test('download cursors clear on tab close and session release, and readTextFile enforces bounded chunked reads', async (t) => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Browser.setDownloadBehavior', () => {});
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cursors-text-'));
  t.after(() => removeTree(dir));
  const manager = new BrowserSessionManager({
    connect: { endpoint: chrome.endpoint },
    downloadDir: dir,
    uploadDir: dir,
  });
  t.after(() => manager.close());
  const lease = manager.create('cursor-test');
  const session = manager.session('cursor-test', lease.id);

  // 1. Create and close 105 tabs each with a canceled download + waitForDownload.
  for (let i = 0; i < 105; i++) {
    const tab = await session.newTab(new AbortController().signal, 'about:blank');
    const alias = session.tabAlias(tab.id);
    const guid = `dl-cursor-${i}`;
    chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid,
      url: `https://example.test/f-${i}.bin`,
      suggestedFilename: `f-${i}.bin`,
    });
    chrome.emit('Browser.downloadProgress', {
      guid,
      totalBytes: 10,
      receivedBytes: 0,
      state: 'canceled',
    });
    await session.waitForDownload(alias, undefined, { timeout: 2000 });
    await tab.close();
  }
  assert.equal(
    session.downloadCursorCount,
    0,
    'closed tabs must remove their download wait cursors',
  );
  assert.equal(
    session.downloadList({}).length,
    100,
    'bounded 100-entry download history preserved',
  );

  // 2. readTextFile uses bounded chunked reads: caps concurrent growth at MAX_TEXT_FILE_BYTES + 1
  //    and stops between chunks when cancelled via options.signal.
  const sampleFile = join(dir, 'growing.txt');
  await writeFile(sampleFile, 'hello', 'utf8');
  const exactTextFile = join(dir, 'exact-100k-chars.txt');
  await writeFile(exactTextFile, 'a'.repeat(100_000), 'utf8');
  assert.equal((await session.readTextFile('exact-100k-chars.txt')).length, 100_000);

  const origOpen = fsPromises.open;
  let totalReadBytes = 0;
  let readCalls = 0;
  let handleClosed = false;
  let abortOnFirstRead: AbortController | undefined;
  const openSpy = t.mock.method(
    fsPromises,
    'open',
    async (...args: Parameters<typeof fsPromises.open>) => {
      const realHandle = await origOpen(...args);
      const fakePayload = Buffer.alloc(500_000, 0x61);
      handleClosed = false;
      totalReadBytes = 0;
      readCalls = 0;
      return {
        stat: async () => ({ isFile: () => true, size: 5 }),
        read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
          readCalls++;
          if (abortOnFirstRead && readCalls === 1) {
            abortOnFirstRead.abort(new Error('textfile-mid-abort'));
          }
          const pos = position ?? totalReadBytes;
          const count = Math.min(length, Math.max(0, fakePayload.length - pos));
          fakePayload.copy(buf, offset, pos, pos + count);
          totalReadBytes += count;
          return { bytesRead: count, buffer: buf };
        },
        close: async () => {
          handleClosed = true;
          await realHandle.close();
        },
      } as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      session.readTextFile('growing.txt'),
      /Text file exceeds 400000 bytes limit \(400001 bytes\)/,
    );
    assert.equal(
      totalReadBytes,
      400_001,
      'readTextFile must never read past MAX_TEXT_FILE_BYTES + 1',
    );
    assert.equal(handleClosed, true);

    abortOnFirstRead = new AbortController();
    await assert.rejects(
      session.readTextFile('growing.txt', { signal: abortOnFirstRead.signal }),
      /textfile-mid-abort/,
    );
    assert.equal(readCalls, 1, 'readTextFile must stop immediately after chunk observing abort');
    assert.equal(handleClosed, true);
  } finally {
    abortOnFirstRead = undefined;
    openSpy.mock.restore();
    syncBuiltinESMExports();
  }

  // 3. Session release clears any remaining live-tab download cursors.
  const liveTab = await session.newTab(new AbortController().signal, 'about:blank');
  const liveAlias = session.tabAlias(liveTab.id);
  chrome.emit('Browser.downloadWillBegin', {
    frameId: liveTab.mainFrame.id,
    guid: 'dl-live-release',
    url: 'https://example.test/live.bin',
    suggestedFilename: 'live.bin',
  });
  chrome.emit('Browser.downloadProgress', {
    guid: 'dl-live-release',
    totalBytes: 5,
    receivedBytes: 0,
    state: 'canceled',
  });
  await session.waitForDownload(liveAlias, undefined, { timeout: 2000 });
  assert.equal(session.downloadCursorCount, 1);
  await session.release();
  assert.equal(session.downloadCursorCount, 0);
});

test('browser_navigate(open) performs controlled auto-recovery for exited owned browsers and enforces safety boundaries', async (t) => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Browser.close', () => {});
  chrome.handleNavigation();

  interface MockProcHandle {
    transport: WebSocketTransport;
    released: boolean;
    diagnostics: { exited: boolean };
    closeCalls: number;
    waitCalls: number;
    failNextClose?: Error;
    closeGate?: ReturnType<typeof deferred<void>>;
    exitDelayMs?: number;
  }

  const launched: MockProcHandle[] = [];
  let nextExitDelayMs: number | undefined;
  let nextFailClose: Error | undefined;
  let nextCloseGate: ReturnType<typeof deferred<void>> | undefined;

  t.mock.method(BrowserProcess, 'start', async () => {
    const transport = await WebSocketTransport.connect(chrome.endpoint);
    const entry: MockProcHandle = {
      transport,
      released: false,
      diagnostics: { exited: false },
      closeCalls: 0,
      waitCalls: 0,
      failNextClose: nextFailClose,
      closeGate: nextCloseGate,
      exitDelayMs: nextExitDelayMs,
    };
    nextFailClose = undefined;
    nextCloseGate = undefined;
    nextExitDelayMs = undefined;
    launched.push(entry);
    return {
      endpoint: chrome.endpoint,
      transport,
      process: {
        get released() {
          return entry.released;
        },
        set released(v: boolean) {
          entry.released = v;
        },
        diagnostics: entry.diagnostics,
        captureDiagnostics: async () => {},
        waitForExit: async (ms: number, signal?: AbortSignal) => {
          entry.waitCalls++;
          if (entry.diagnostics.exited) return true;
          const deadline = Date.now() + ms;
          if (entry.exitDelayMs !== undefined) {
            const delayMs = entry.exitDelayMs;
            setTimeout(() => {
              entry.diagnostics.exited = true;
            }, delayMs);
          }
          while (!entry.diagnostics.exited && Date.now() < deadline) {
            if (signal?.aborted) throw signal.reason ?? new Error('aborted');
            await sleep(10);
          }
          if (signal?.aborted) throw signal.reason ?? new Error('aborted');
          return entry.diagnostics.exited;
        },
        close: async () => {
          entry.closeCalls++;
          if (entry.closeGate) await entry.closeGate.promise;
          if (entry.failNextClose) {
            const err = entry.failNextClose;
            entry.failNextClose = undefined;
            throw err;
          }
          entry.diagnostics.exited = true;
        },
      },
    };
  });

  // 1. Minimal run_script-only config (no admin/close_browser): first open has no browserRecovered;
  // after owned Chrome exits, non-open tools fail with DisconnectedError while open recovers cleanly.
  const scriptDir = await mkdtemp(join(tmpdir(), 'stealthcdp-recover-scripts-'));
  await writeFile(join(scriptDir, 'ok.js'), 'return 1;');
  const beforeActionCalls: string[] = [];
  let denyOpen = false;
  const manager = new BrowserSessionManager({
    launch: { headless: true },
    scriptDir,
    extensions: ['run_script'],
    beforeAction: async (ctx) => {
      beforeActionCalls.push(ctx.action);
      if (denyOpen && ctx.action === 'open') {
        throw new ActionBlockedError('open blocked by host policy', { action: 'open' });
      }
    },
  });
  const lease = manager.create('alice');
  const server = createBrowserMcpServer(
    {},
    {
      manager,
      principal: 'alice',
      leaseId: lease.id,
    },
  );
  const client = new Client({ name: 'recover-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await manager.close().catch(() => {});
    await rm(scriptDir, { recursive: true, force: true });
  });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const open1 = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/one' },
  })) as CallToolResult;
  assert.equal(open1.isError, undefined, JSON.stringify(open1.content));
  const open1Data = open1.structuredContent as Record<string, unknown>;
  assert.equal('browserRecovered' in open1Data, false);
  assert.equal(launched.length, 1);

  // Simulate user closing Chrome: process exits and CDP transport disconnects.
  launched[0]!.diagnostics.exited = true;
  await launched[0]!.transport.close();
  await sleep(20);

  // Non-open tools MUST continue returning DisconnectedError without recovering.
  for (const [name, args] of [
    ['browser_navigate', { action: 'goto', url: 'https://example.test/two' }],
    ['browser_snapshot', {}],
    ['browser_act', { steps: [{ action: 'press_key', key: 'Enter' }] }],
    ['browser_run_script', { scriptFile: 'ok.js' }],
  ] as const) {
    const res = (await client.callTool({ name, arguments: { ...args } })) as CallToolResult;
    assert.equal(res.isError, true, `${name} must fail after browser exit`);
    assert.equal(
      (res.structuredContent as { error?: string }).error,
      'DisconnectedError',
      `${name} should return DisconnectedError`,
    );
  }
  assert.equal(launched.length, 1, 'non-open tools must never relaunch Chrome');

  // beforeAction denial happens BEFORE any release() or Browser.launch().
  const closeCallsBeforeDeny = launched[0]!.closeCalls;
  denyOpen = true;
  const denied = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/blocked' },
  })) as CallToolResult;
  denyOpen = false;
  assert.equal(denied.isError, true);
  assert.equal((denied.structuredContent as { error?: string }).error, 'ActionBlockedError');
  assert.equal(launched[0]!.closeCalls, closeCallsBeforeDeny, 'denied open must not release');
  assert.equal(launched.length, 1, 'denied open must not launch');

  // Allowed open auto-recovers exited owned Chrome on the same lease even without admin tool.
  const open2 = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/two' },
  })) as CallToolResult;
  assert.equal(open2.isError, undefined, JSON.stringify(open2.content));
  const open2Data = open2.structuredContent as Record<string, unknown>;
  assert.equal(open2Data.browserRecovered, true);
  assert.equal(launched.length, 2);

  // 2. Mid-exit brief wait: process disconnects first, exits 40 ms later -> recovers cleanly.
  launched[1]!.exitDelayMs = 40;
  await launched[1]!.transport.close();
  await sleep(10);
  assert.equal(launched[1]!.diagnostics.exited, false);

  const open3 = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/three' },
  })) as CallToolResult;
  assert.equal(open3.isError, undefined, JSON.stringify(open3.content));
  assert.equal((open3.structuredContent as Record<string, unknown>).browserRecovered, true);
  assert.equal(launched.length, 3);
  assert.ok(launched[1]!.waitCalls >= 1);

  // 3. Concurrent two open calls after exit recover ONCE and open TWO distinct tabs.
  launched[2]!.diagnostics.exited = true;
  await launched[2]!.transport.close();
  await sleep(20);
  const [concA, concB] = (await Promise.all([
    client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open', url: 'https://example.test/c1' },
    }),
    client.callTool({
      name: 'browser_navigate',
      arguments: { action: 'open', url: 'https://example.test/c2' },
    }),
  ])) as [CallToolResult, CallToolResult];
  assert.equal(concA.isError, undefined, JSON.stringify(concA.content));
  assert.equal(concB.isError, undefined, JSON.stringify(concB.content));
  assert.equal(launched.length, 4, 'concurrent opens must trigger at most one recovery');
  const recCount = [concA, concB].filter(
    (r) => (r.structuredContent as Record<string, unknown>).browserRecovered === true,
  ).length;
  assert.equal(recCount, 1);
  assert.notEqual(
    (concA.structuredContent as { tabId?: string }).tabId,
    (concB.structuredContent as { tabId?: string }).tabId,
  );

  // 4. Post-recovery expect failure STILL carries browserRecovered: true.
  launched[3]!.diagnostics.exited = true;
  await launched[3]!.transport.close();
  await sleep(20);
  const failedExpect = (await client.callTool({
    name: 'browser_navigate',
    arguments: {
      action: 'open',
      url: 'https://example.test/expect-fail',
      expect: { url: '*never-matches*' },
      timeout: 120,
    },
  })) as CallToolResult;
  assert.equal(failedExpect.isError, true);
  assert.equal((failedExpect.structuredContent as Record<string, unknown>).browserRecovered, true);
  assert.equal(launched.length, 5);

  // 5. CDP disconnects while Chrome process is STILL running -> refuses recovery and does NOT close/kill process.
  await launched[4]!.transport.close();
  await sleep(20);
  assert.equal(launched[4]!.diagnostics.exited, false);
  const stillAliveRes = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/alive', timeout: 80 },
  })) as CallToolResult;
  assert.equal(stillAliveRes.isError, true);
  assert.equal(launched[4]!.closeCalls, 0, 'must never terminate still-running Chrome process');
  assert.equal(launched.length, 5);

  // 6. Handed-off browser (process.released = true -> !browser.owned) refuses auto-recovery even if exited.
  launched[4]!.released = true;
  launched[4]!.diagnostics.exited = true;
  const handedOffRes = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/handed-off' },
  })) as CallToolResult;
  assert.equal(handedOffRes.isError, true);
  assert.equal((handedOffRes.structuredContent as { error?: string }).error, 'DisconnectedError');
  assert.equal(launched.length, 5);

  // Restore ownership so we can test cleanup failure & abort-during-release cleanly.
  launched[4]!.released = false;
  launched[4]!.failNextClose = new Error('Simulated teardown lock failure');
  const failedCleanup = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/cleanup-fail' },
  })) as CallToolResult;
  assert.equal(failedCleanup.isError, true);
  assert.match(JSON.stringify(failedCleanup.content), /Simulated teardown lock failure/);
  assert.equal(launched.length, 5, 'failed release() must prevent relaunch');

  // 7. Abort/timeout during release() returns promptly on deadline (while holding the queue until
  // cleanup completes), never late-launches a new browser, enforces beforeAction on retry, and
  // preserves browserRecovered: true once recovery completes.
  const recoveredForAbort = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/pre-abort' },
  })) as CallToolResult;
  assert.equal(recoveredForAbort.isError, undefined, JSON.stringify(recoveredForAbort.content));
  assert.equal(
    (recoveredForAbort.structuredContent as Record<string, unknown>).browserRecovered,
    true,
  );
  assert.equal(launched.length, 6);

  const releaseGate = deferred<void>();
  launched[5]!.closeGate = releaseGate;
  launched[5]!.diagnostics.exited = true;
  await launched[5]!.transport.close();
  await sleep(20);

  const tStart = performance.now();
  const abortedRes = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/aborted', timeout: 60 },
  })) as CallToolResult;
  const elapsedMs = performance.now() - tStart;
  assert.equal(abortedRes.isError, true);
  assert.equal((abortedRes.structuredContent as { error?: string }).error, 'TimeoutError');
  assert.ok(
    elapsedMs < 300,
    `timeout during slow release() must return promptly without waiting for cleanup (took ${Math.round(elapsedMs)}ms)`,
  );
  assert.equal(launched.length, 6, 'timeout during release() must not late-launch a new browser');

  // While releaseGate is still held, queue holds back subsequent open until cleanup settles;
  // once cleanup finishes, a denied open STILL blocks BEFORE launching any replacement browser.
  denyOpen = true;
  const deniedRetryPromise = client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/denied-after-timeout' },
  }) as Promise<CallToolResult>;
  await sleep(40);
  releaseGate.resolve();
  const deniedRetry = await deniedRetryPromise;
  denyOpen = false;
  assert.equal(deniedRetry.isError, true);
  assert.equal((deniedRetry.structuredContent as { error?: string }).error, 'ActionBlockedError');
  assert.equal(
    launched.length,
    6,
    'denied retry after interrupted recovery must NOT launch a replacement browser',
  );

  // Subsequent allowed open finishes pending recovery and STILL reports browserRecovered: true.
  const freshOpen = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/live-blocked' },
  })) as CallToolResult;
  assert.equal(freshOpen.isError, undefined, JSON.stringify(freshOpen.content));
  assert.equal((freshOpen.structuredContent as Record<string, unknown>).browserRecovered, true);
  assert.equal(launched.length, 7);

  // 8. Live browser with input.blocked must NOT trigger auto-recovery.
  const liveSession = manager.session('alice', lease.id);
  const liveBrowser = await liveSession.getBrowser(free);
  liveBrowser.input.block(new Error('blocked-test'));
  const openWhileBlocked = (await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open', url: 'https://example.test/live-blocked-2' },
  })) as CallToolResult;
  assert.equal(openWhileBlocked.isError, undefined);
  assert.equal(
    'browserRecovered' in (openWhileBlocked.structuredContent as Record<string, unknown>),
    false,
  );
  assert.equal(launched.length, 7);

  // 9. External --endpoint (!browser.owned) refuses auto-recovery.
  await using extChrome = await ScriptedChrome.start();
  const extSession = new BrowserMcpSession({
    connect: { endpoint: extChrome.endpoint },
    acquire: async (signal) => {
      const browser = await Browser.connect({ endpoint: extChrome.endpoint, signal });
      return {
        browser,
        scheduler: new BrowserScheduler({ queueLimit: 8 }),
        release: async () => browser.close(),
      };
    },
  });
  t.after(() => extSession.dispose());
  const extBrowser = await extSession.getBrowser(free);
  await extBrowser.connection.close();
  await assert.rejects(
    extSession.run(free, async () => 'nope', { open: true, recoverExitedBrowser: true }),
    /Browser disconnected/,
  );
});

test('BrowserPool serializes exclusive release teardown against concurrent acquire and isolates healthy shared leases', async (t) => {
  // 1. Exclusive pool (persistent userDataDir): concurrent acquire waits until old browser.close() finishes.
  let launchCount = 0;
  let firstCloseDone = false;
  let secondLaunchedBeforeFirstClosed = false;
  const closeGate = deferred<void>();

  const makeMockBrowser = (idx: number, gate?: ReturnType<typeof deferred<void>>) => {
    let closed = false;
    return {
      idx,
      get closed() {
        return closed;
      },
      get needsClose() {
        return !closed;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `ctx-${idx}`, async close() {} };
      },
      async close() {
        if (gate) await gate.promise;
        closed = true;
        if (idx === 1) firstCloseDone = true;
      },
    };
  };

  t.mock.method(Browser, 'launch', async () => {
    launchCount++;
    if (launchCount === 2 && !firstCloseDone) secondLaunchedBeforeFirstClosed = true;
    return makeMockBrowser(launchCount, launchCount === 1 ? closeGate : undefined) as never;
  });

  const exclusivePool = new BrowserPool({ launch: { userDataDir: '/tmp/fake-profile' } }, 1, 1, 16);
  const alloc1 = await exclusivePool.acquire(free);
  const releasing = alloc1.release();
  await tick();
  const acquiring2 = exclusivePool.acquire(free);
  await sleep(30);
  assert.equal(launchCount, 1, 'second lease must wait for exclusive close() before launching');
  closeGate.resolve();
  const [, alloc2] = await Promise.all([releasing, acquiring2]);
  assert.equal(firstCloseDone, true);
  assert.equal(secondLaunchedBeforeFirstClosed, false);
  assert.equal(launchCount, 2);
  await alloc2.release();
  await exclusivePool.close();

  // 2. Shared pool: releasing a dead browser on lease 1 leaves lease 2's healthy browser untouched.
  let sharedLaunches = 0;
  const sharedBrowsers: Array<{ closed: boolean; closeCalls: number }> = [];
  t.mock.method(Browser, 'launch', async () => {
    sharedLaunches++;
    const state = { closed: false, closeCalls: 0 };
    sharedBrowsers.push(state);
    return {
      get closed() {
        return state.closed;
      },
      get needsClose() {
        return !state.closed;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `shared-ctx-${sharedLaunches}`, async close() {} };
      },
      async close() {
        state.closeCalls++;
        state.closed = true;
      },
    } as never;
  });

  const sharedPool = new BrowserPool({}, 2, 1, 16);
  const sAlloc1 = await sharedPool.acquire(free);
  const sAlloc2 = await sharedPool.acquire(free);
  assert.equal(sharedLaunches, 2);
  sharedBrowsers[0]!.closed = true;
  await sAlloc1.release();
  assert.equal(sharedBrowsers[1]!.closed, false, 'healthy lease 2 browser must remain open');
  assert.equal(sharedBrowsers[1]!.closeCalls, 0);
  await sAlloc2.release();
  await sharedPool.close();

  // 3. Saturated pool gate (128+ waiting acquires) must never reject release() or leak allocations.
  const launchBlock = deferred<void>();
  let gatedLaunches = 0;
  t.mock.method(Browser, 'launch', async () => {
    gatedLaunches++;
    if (gatedLaunches === 2) await launchBlock.promise;
    let closed = false;
    return {
      get closed() {
        return closed;
      },
      get needsClose() {
        return !closed;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `ctx-gate-${gatedLaunches}`, async close() {} };
      },
      async close() {
        closed = true;
      },
    } as never;
  });

  const busyPool = new BrowserPool({}, 2, 1, 16);
  const firstAlloc = await busyPool.acquire(free);
  // Hold the gate with one in-flight acquire, then fill all 128 waiting slots on the gate.
  const inFlight = busyPool.acquire(free);
  await tick();
  const abortAll = new AbortController();
  const waiters = Array.from({ length: 128 }, () =>
    busyPool.acquire(abortAll.signal).catch(() => undefined),
  );
  // Confirm normal acquire hits the 128 waiting limit.
  await assert.rejects(() => busyPool.acquire(free), /Operation queue limit reached/);
  // Releasing firstAlloc MUST still enqueue without hitting the queue limit!
  const releaseDone = firstAlloc.release();
  abortAll.abort();
  launchBlock.resolve();
  await Promise.all([releaseDone, ...waiters]);
  const secondAlloc = await inFlight;
  await secondAlloc.release();
  assert.equal(
    busyPool.stats().allocations,
    0,
    'pool allocations must not leak under gate saturation',
  );
  await busyPool.close();
});

test('BrowserProcess removes DevToolsActivePort under persistent lock and retries lock unlink without touching a newer owner', async (t) => {
  const profileDir = await mkdtemp(join(tmpdir(), 'stealthcdp-lock-ebusy-'));
  t.after(() => removeTree(profileDir));
  const lockHandle = await acquireProfileLock(profileDir);
  const activePortPath = join(profileDir, 'DevToolsActivePort');
  await writeFile(activePortPath, '9222\n/devtools/browser/old\n', 'utf8');
  const fakeChild = {
    pid: undefined,
    stderr: null,
    on() {},
    once() {},
    off() {},
    kill() {},
    unref() {},
  };
  // Construct a real BrowserProcess instance via its private constructor for deterministic lock/port cleanup testing.
  const ProcessCtor = BrowserProcess as unknown as new (
    child: unknown,
    profile: string,
    temporary: boolean,
    detached: boolean,
    virtualDisplay: boolean,
    lock?: unknown,
  ) => BrowserProcess;
  const proc = new ProcessCtor(fakeChild, profileDir, false, false, false, lockHandle);
  (proc as unknown as { exited: boolean }).exited = true;

  // Attempt 1: fail rm(DevToolsActivePort) with EBUSY. The persistent lock must STILL be held so
  // no new owner can take the profile before DevToolsActivePort is removed.
  // Attempt 2: DevToolsActivePort succeeds, then fail rm(.stealthcdp.lock) with EBUSY.
  let portRmAttempts = 0;
  let lockRmAttempts = 0;
  const origRm = fsPromises.rm;
  fsPromises.rm = (async (p: Parameters<typeof origRm>[0], opts?: Parameters<typeof origRm>[1]) => {
    const target = String(p);
    if (target.endsWith('DevToolsActivePort')) {
      portRmAttempts++;
      if (portRmAttempts === 1) {
        throw Object.assign(new Error('EBUSY: port file busy'), { code: 'EBUSY' });
      }
    }
    if (target.endsWith('.stealthcdp.lock')) {
      lockRmAttempts++;
      if (lockRmAttempts === 1) {
        throw Object.assign(new Error('EBUSY: lock file busy'), { code: 'EBUSY' });
      }
    }
    return origRm(p, opts);
  }) as typeof origRm;
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => proc.close(), /EBUSY: port file busy/);
    assert.equal(portRmAttempts, 1);
    assert.equal(lockRmAttempts, 0, 'must not unlock before DevToolsActivePort is removed');
    assert.equal(proc.needsClose, true);
    await assert.rejects(
      () => acquireProfileLock(profileDir),
      ProfileInUseError,
      'profile lock must remain held after failed DevToolsActivePort removal',
    );

    // Attempt 2: DevToolsActivePort is removed under lock, handle closes, lock unlink hits EBUSY.
    await assert.rejects(() => proc.close(), /EBUSY: lock file busy/);
    assert.equal(portRmAttempts, 2);
    assert.equal(lockRmAttempts, 1);
    assert.equal(
      proc.needsClose,
      true,
      'needsClose must remain true while lock file unlink is pending',
    );

    // Even if a fresh DevToolsActivePort appeared after the lock handle closed, retry #3 must
    // only unlink our pending lock file and never touch DevToolsActivePort again.
    await writeFile(activePortPath, '9333\n/devtools/browser/new\n', 'utf8');
    await proc.close();
    assert.equal(portRmAttempts, 2, 'retry after unlock must not delete DevToolsActivePort');
    assert.equal(lockRmAttempts, 2);
    assert.equal(proc.needsClose, false);
    assert.equal(await readFile(activePortPath, 'utf8'), '9333\n/devtools/browser/new\n');

    // Profile lock can now be acquired cleanly without ProfileInUseError.
    const reacquired = await acquireProfileLock(profileDir);
    await reacquired.close();
  } finally {
    fsPromises.rm = origRm;
    syncBuiltinESMExports();
  }
});

test('BrowserPool bounds pendingClose retry by caller signal and keeps shared healthy leases unblocked', async (t) => {
  // 1. Exclusive pool: pendingClose retry obeys caller timeout while holding pool gate until settled.
  let exclusiveLaunches = 0;
  let firstCloseAttempts = 0;
  const slowRetryGate = deferred<void>();
  let slowRetryStarted = false;
  let slowRetryFinished = false;
  t.mock.method(Browser, 'launch', async () => {
    exclusiveLaunches++;
    const idx = exclusiveLaunches;
    let closed = false;
    return {
      idx,
      get closed() {
        return closed;
      },
      get needsClose() {
        return !closed;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `ex-ctx-${idx}`, async close() {} };
      },
      async close() {
        if (idx === 1) {
          firstCloseAttempts++;
          if (firstCloseAttempts === 1) throw new Error('transient exclusive close failure');
          slowRetryStarted = true;
          await slowRetryGate.promise;
          slowRetryFinished = true;
        }
        closed = true;
      },
    } as never;
  });

  const exclusivePool = new BrowserPool({ launch: { userDataDir: '/tmp/ex-profile' } }, 1, 1, 16);
  const firstAlloc = await exclusivePool.acquire(free);
  await assert.rejects(() => firstAlloc.release(), /transient exclusive close failure/);
  // Browser 1 is now in pendingClose. Acquire with 50ms timeout while retry close hangs.
  const timedOutStart = performance.now();
  await assert.rejects(
    () => exclusivePool.acquire(AbortSignal.timeout(50)),
    (err: unknown) => err instanceof Error && /TimeoutError|AbortError|aborted/i.test(err.name),
  );
  const elapsed = performance.now() - timedOutStart;
  assert.ok(elapsed < 280, `pendingClose retry must honor caller deadline, got ${elapsed}ms`);
  assert.equal(slowRetryStarted, true);
  assert.equal(slowRetryFinished, false);
  assert.equal(exclusiveLaunches, 1, 'pool gate must prevent launching a second exclusive browser');

  // Even a concurrent acquire with short timeout during held gate must time out without launching.
  await assert.rejects(
    () => exclusivePool.acquire(AbortSignal.timeout(30)),
    (err: unknown) => err instanceof Error && /TimeoutError|AbortError|aborted/i.test(err.name),
  );
  assert.equal(exclusiveLaunches, 1);

  // Once the held retry finishes, a subsequent acquire succeeds and launches browser 2.
  slowRetryGate.resolve();
  await tick();
  const secondAlloc = await exclusivePool.acquire(free);
  assert.equal(slowRetryFinished, true);
  assert.equal(exclusiveLaunches, 2);
  await secondAlloc.release();
  await exclusivePool.close();

  // 2. Shared pool: a browser stuck in pendingClose does not block reusing a healthy browser,
  //    yet still counts toward maxBrowsers when a new browser is needed.
  let sharedLaunches = 0;
  let failBrowserAClose = true;
  const sharedStates: Array<{
    idx: number;
    closed: boolean;
    needsClose: boolean;
    closeCalls: number;
  }> = [];
  t.mock.method(Browser, 'launch', async () => {
    sharedLaunches++;
    const state = { idx: sharedLaunches, closed: false, needsClose: true, closeCalls: 0 };
    sharedStates.push(state);
    return {
      idx: state.idx,
      get closed() {
        return state.closed;
      },
      get needsClose() {
        return state.needsClose;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `sh-ctx-${state.idx}`, async close() {} };
      },
      async close() {
        state.closeCalls++;
        if (state.idx === 1 && failBrowserAClose) {
          throw new Error('profile cleanup still busy');
        }
        state.closed = true;
        state.needsClose = false;
      },
    } as never;
  });

  const sharedPool = new BrowserPool({}, 2, 2, 16);
  const a1 = await sharedPool.acquire(free);
  const a2 = await sharedPool.acquire(free);
  const b1 = await sharedPool.acquire(free);
  assert.equal(sharedLaunches, 2);
  // Browser A dies: releasing a1 while a2 is still active does not prematurely close Browser A;
  // releasing the final user a2 attempts close, fails, and moves Browser A into pendingClose.
  sharedStates[0]!.closed = true;
  await a1.release();
  await assert.rejects(() => a2.release(), /profile cleanup still busy/);

  // New lease reuses healthy Browser B immediately without hitting Browser A's failing close!
  const closeCallsBeforeReuse = sharedStates[0]!.closeCalls;
  const b2 = await sharedPool.acquire(free);
  assert.equal((b2.browser as unknown as { idx: number }).idx, 2);
  assert.equal(sharedStates[0]!.closeCalls, closeCallsBeforeReuse);
  assert.equal(sharedStates[1]!.closed, false);

  // Browser B is now full (2/2 contexts) and Browser A still occupies the 2nd browser slot in
  // pendingClose -> acquiring a 3rd lease must retry A and fail rather than exceeding maxBrowsers.
  await assert.rejects(() => sharedPool.acquire(free), /profile cleanup still busy/);
  assert.equal(sharedLaunches, 2);

  // Clean shutdown once A's close recovers.
  failBrowserAClose = false;
  await b1.release();
  await b2.release();
  await sharedPool.close();

  // 3. Shared pool Scenario A: spare capacity still launches when a dead idle browser fails
  //    to close and moves to pendingClose.
  let scenALaunches = 0;
  let scenA1Fail = true;
  const scenAStates: Array<{ idx: number; closed: boolean; needsClose: boolean; closes: number }> =
    [];
  t.mock.method(Browser, 'launch', async () => {
    scenALaunches++;
    const state = { idx: scenALaunches, closed: false, needsClose: true, closes: 0 };
    scenAStates.push(state);
    return {
      idx: state.idx,
      get closed() {
        return state.closed;
      },
      get needsClose() {
        return state.needsClose;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `sa-ctx-${state.idx}`, async close() {} };
      },
      async close() {
        state.closes++;
        if (state.idx === 1 && scenA1Fail) throw new Error('first failed');
        state.closed = true;
        state.needsClose = false;
      },
    } as never;
  });

  const scenAPool = new BrowserPool({}, 2, 1, 16);
  const sa1 = await scenAPool.acquire(free);
  await sa1.release();
  // Browser 1 is idle in entries, then exits unexpectedly.
  scenAStates[0]!.closed = true;
  // Next acquire moves Browser 1 into pendingClose (1/2 capacity) and immediately launches Browser 2.
  const sa2 = await scenAPool.acquire(free);
  assert.equal((sa2.browser as unknown as { idx: number }).idx, 2);
  assert.equal(scenAStates[0]!.closes, 1, 'should not retry just-failed idle entry twice');
  assert.equal(scenALaunches, 2);
  scenA1Fail = false;
  await sa2.release();
  await scenAPool.close();

  // 4. Shared pool Scenario B: when 2 browsers are in pendingClose (maxBrowsers=2), freeing 1 slot
  //    stops retrying immediately instead of waiting on a slow 2nd pendingClose.
  let scenBLaunches = 0;
  const scenB2SlowClose = deferred<void>();
  let scenB2RetryStarted = false;
  let scenBFailInitial = true;
  const scenBStates: Array<{ idx: number; closed: boolean; needsClose: boolean }> = [];
  t.mock.method(Browser, 'launch', async () => {
    scenBLaunches++;
    const state = { idx: scenBLaunches, closed: false, needsClose: true };
    scenBStates.push(state);
    return {
      idx: state.idx,
      get closed() {
        return state.closed;
      },
      get needsClose() {
        return state.needsClose;
      },
      input: { blocked: false },
      async newContext() {
        return { id: `sb-ctx-${state.idx}`, async close() {} };
      },
      async close() {
        if (scenBFailInitial && state.idx <= 2) throw new Error(`initial close fail ${state.idx}`);
        if (state.idx === 2) {
          scenB2RetryStarted = true;
          await scenB2SlowClose.promise;
        }
        state.closed = true;
        state.needsClose = false;
      },
    } as never;
  });

  const scenBPool = new BrowserPool({}, 2, 1, 16);
  const sb1 = await scenBPool.acquire(free);
  const sb2 = await scenBPool.acquire(free);
  scenBStates[0]!.closed = true;
  scenBStates[1]!.closed = true;
  await assert.rejects(() => sb1.release(), /initial close fail 1/);
  await assert.rejects(() => sb2.release(), /initial close fail 2/);
  scenBFailInitial = false;

  // Browser 1 closes fast -> frees 1 slot -> must stop without starting slow Browser 2 retry!
  const sb3Start = performance.now();
  const sb3 = await scenBPool.acquire(AbortSignal.timeout(80));
  assert.ok(performance.now() - sb3Start < 80);
  assert.equal((sb3.browser as unknown as { idx: number }).idx, 3);
  assert.equal(scenB2RetryStarted, false, 'must stop retrying pendingClose once a slot frees up');
  scenB2SlowClose.resolve();
  await sb3.release();
  await scenBPool.close();
});
