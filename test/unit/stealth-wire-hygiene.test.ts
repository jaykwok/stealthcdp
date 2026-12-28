import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { checkAudit, type AuditEvidence } from '../../benchmarks/audit-checks.ts';
import { TimeoutError } from '../../src/errors.ts';
import type { BrowserSessionManagerOptions } from '../../src/runtime/manager.ts';
import { encodePng } from '../../src/runtime/png.ts';
import { NO_REPLY, ScriptedChrome } from '../../src/testing/index.ts';
import { budget, poll, type WaitOptions } from '../../src/utils.ts';
import { forbiddenAutomaticCommands } from '../fixtures/wire.ts';
import {
  createLaunchedMcpFixture,
  makeAxNode,
  makeLayoutSnapshot,
  reported,
} from '../fixtures/mcp-scripted.ts';

const scriptedMcp = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(
    t,
    { extensions: ['downloads', 'evaluate', 'handoff', 'network', 'console', 'admin'], ...options },
    { width: 800, height: 600, contentHeight: 600 },
  );

test('resolveWorkerEnvironment matches Chrome non-empty defaultBrowserContextId while isolating other BrowserContexts', async (t) => {
  await using chrome = await ScriptedChrome.start();
  const defaultCtxId = 'CHROME-DEFAULT-CTX-001';
  const isolatedCtxId = 'CHROME-ISOLATED-CTX-002';
  chrome.handle('Target.getBrowserContexts', () => ({
    browserContextIds: [isolatedCtxId],
    defaultBrowserContextId: defaultCtxId,
  }));
  chrome.handle('Target.createBrowserContext', () => ({ browserContextId: isolatedCtxId }));
  chrome.handle('Target.disposeBrowserContext', () => {});
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Emulation.setTimezoneOverride', () => {});
  chrome.handle('Emulation.setLocaleOverride', () => {});
  chrome.handle('Runtime.runIfWaitingForDebugger', () => {});
  chrome.handle('Target.detachFromTarget', () => {});

  await using browser = await chrome.connect();
  const defaultTab = browser.tabs[0]!;
  t.mock.method(defaultTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await defaultTab.setEnvironment({
    userAgent: 'Default-UA/1.0',
    acceptLanguage: 'fr-FR,fr',
    timezone: 'America/New_York',
  });

  const isolatedCtx = await browser.newContext();
  const isolatedTab = await isolatedCtx.newTab();
  t.mock.method(isolatedTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await isolatedTab.setEnvironment({
    userAgent: 'Isolated-UA/2.0',
    timezone: 'Asia/Tokyo',
  });

  chrome.commands.length = 0;

  // 1. Default-context SharedWorker & ServiceWorker carry Chrome's non-empty defaultBrowserContextId.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-default',
      type: 'service_worker',
      title: 'SW',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'shared-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-shared-default',
      type: 'shared_worker',
      title: 'Shared',
      url: 'https://app.test/shared.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });

  // 2. Isolated-context ServiceWorker receives ONLY isolatedCtx overrides.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-isolated',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-isolated',
      type: 'service_worker',
      title: 'SW-Iso',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });

  // 3. Unknown foreign context must receive neither tab's overrides (only baseEnvironment).
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-foreign',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-foreign',
      type: 'service_worker',
      title: 'SW-Foreign',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'FOREIGN-CTX-999',
    },
  });

  // 4. Manual attach (waitingForDebugger: false) must remain untouched.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-manual',
    waitingForDebugger: false,
    targetInfo: {
      targetId: 't-sw-manual',
      type: 'service_worker',
      title: 'SW-Manual',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: defaultCtxId,
    },
  });

  // 5. Unrecognized context ID previously passed through resolveContext() must NOT alias defaultContext.
  await browser.resolveContext('UNLISTED-CTX-888', { timeout: 2000 });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-unlisted-cached',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-unlisted-cached',
      type: 'service_worker',
      title: 'SW-Unlisted',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'UNLISTED-CTX-888',
    },
  });

  // 6. Late Worker event arriving WHILE isolatedCtx.close() is in flight must NOT receive overrides,
  //    and if close() fails, the context recovers cleanly before a subsequent successful close().
  let rejectClose: ((err: Error) => void) | undefined;
  chrome.replyOnce(
    'Target.disposeBrowserContext',
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectClose = reject;
      }),
  );
  const closingPromise = isolatedCtx.close();
  await poll(async () => (rejectClose ? true : undefined), { timeout: 2000 });
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-closing-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-closing-ctx',
      type: 'service_worker',
      title: 'SW-Closing',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-closing-ctx',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );
  rejectClose!(new Error('dispose rejected'));
  await assert.rejects(() => closingPromise, /dispose rejected/);

  // After a refused close(), isolatedCtx recovers and its Workers receive isolated overrides again.
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-recovered-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-recovered-ctx',
      type: 'service_worker',
      title: 'SW-Recovered',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-recovered-ctx',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );

  // 7. Late Worker event arriving after isolatedCtx is closed must NOT match defaultContext or stale tab.
  await isolatedCtx.close();
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-disposed-ctx',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-disposed-ctx',
      type: 'service_worker',
      title: 'SW-Disposed',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: isolatedCtxId,
    },
  });

  await poll(
    async () => {
      const detached = chrome.commands.filter((c) => c.method === 'Target.detachFromTarget');
      return detached.length === 8 ? true : undefined;
    },
    { timeout: 2000 },
  );

  const bySession = (sid: string) =>
    chrome.commands
      .filter((c) => c.sessionId === sid)
      .map((c) => ({ method: c.method, params: c.params }));

  assert.deepEqual(bySession('sw-default'), [
    {
      method: 'Emulation.setUserAgentOverride',
      params: { userAgent: 'Default-UA/1.0', acceptLanguage: 'fr-FR,fr' },
    },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/New_York' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('shared-default'), [
    {
      method: 'Emulation.setUserAgentOverride',
      params: { userAgent: 'Default-UA/1.0', acceptLanguage: 'fr-FR,fr' },
    },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/New_York' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-isolated'), [
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Isolated-UA/2.0' } },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-foreign'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-unlisted-cached'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-closing-ctx'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-recovered-ctx'), [
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: 'Isolated-UA/2.0' } },
    { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'Asia/Tokyo' } },
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-disposed-ctx'), [
    { method: 'Runtime.runIfWaitingForDebugger', params: undefined },
  ]);
  assert.deepEqual(bySession('sw-manual'), []);
  assert.equal(
    chrome.commands.some(
      (c) =>
        c.method === 'Target.detachFromTarget' &&
        (c.params as { sessionId?: string })?.sessionId === 'sw-manual',
    ),
    false,
  );
});

test('unlisted foreign BrowserContext Tab never leaks overrides back into defaultContext Workers', async (t) => {
  await using chrome = await ScriptedChrome.start({
    defaultBrowserContextId: 'KNOWN-DEFAULT',
    pages: [{ browserContextId: 'KNOWN-DEFAULT' }, { browserContextId: 'UNLISTED-FOREIGN' }],
  });
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Emulation.setTimezoneOverride', () => {});
  chrome.handle('Runtime.runIfWaitingForDebugger', () => {});
  chrome.handle('Target.detachFromTarget', () => {});

  await using browser = await chrome.connect();
  const unlistedTab = browser.tabs.find(
    (tab) => browser.targetInfo.get(tab.id)?.browserContextId === 'UNLISTED-FOREIGN',
  )!;
  assert.ok(unlistedTab);
  t.mock.method(unlistedTab, 'inspectEnvironment', async () => ({
    document: { userAgent: 'Native/1.0' },
  }));
  await unlistedTab.setEnvironment({
    userAgent: 'Unlisted-UA/9.0',
    timezone: 'Asia/Seoul',
  });

  chrome.commands.length = 0;
  chrome.emit('Target.attachedToTarget', {
    sessionId: 'sw-known-default',
    waitingForDebugger: true,
    targetInfo: {
      targetId: 't-sw-known-default',
      type: 'service_worker',
      title: 'SW-Default',
      url: 'https://app.test/sw.js',
      attached: true,
      canAccessOpener: false,
      browserContextId: 'KNOWN-DEFAULT',
    },
  });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.detachFromTarget' &&
          (c.params as { sessionId?: string })?.sessionId === 'sw-known-default',
      )
        ? true
        : undefined,
    { timeout: 2000 },
  );

  assert.deepEqual(
    chrome.commands
      .filter((c) => c.sessionId === 'sw-known-default')
      .map((c) => ({ method: c.method, params: c.params })),
    [{ method: 'Runtime.runIfWaitingForDebugger', params: undefined }],
  );
});

test('MCP full workflow (open/goto/observe/click/fill/press_key/scroll/evaluate/devtools) emits zero forbidden CDP commands and disables Log + Network on stop', async (t) => {
  const f = await scriptedMcp(t);
  const { chrome, session, tool } = f;
  chrome.handleNavigation();
  const blankPng = encodePng({
    width: 200,
    height: 120,
    data: new Uint8Array(200 * 120 * 4),
  }).toString('base64');

  const opened = reported(await tool('browser_navigate', { action: 'open', url: 'about:blank' }));
  const tabId = opened.tabId as string;
  const tab = session.tab(tabId);
  const mainFrameId = tab.mainFrame.id;

  let buttonName = 'Save';
  let filledValue = '';
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['n1', 'n2'],
      },
      makeAxNode('n1', 'button', 101, buttonName),
      makeAxNode('n2', 'textbox', 102, 'Title'),
    ],
  }));
  chrome.handle('Accessibility.queryAXTree', () => ({
    nodes: [makeAxNode('n1', 'button', 101, buttonName)],
  }));
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([mainFrameId], [[101, 102]]),
  );
  chrome.handle('Page.captureScreenshot', () => ({ data: blankPng }));
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('DOM.resolveNode', (params) => {
    const p = params as { backendNodeId?: number; executionContextId?: number };
    const ctx = p.executionContextId ?? 2;
    return { object: { type: 'object', objectId: `100.${ctx}.${p.backendNodeId ?? 1}` } };
  });
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [10, 10, 130, 10, 130, 40, 10, 40],
      padding: [],
      border: [],
      margin: [],
      width: 120,
      height: 30,
    },
  }));
  chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 130, 10, 130, 40, 10, 40]],
  }));
  chrome.handle('DOM.getNodeForLocation', () => ({ backendNodeId: 101, frameId: mainFrameId }));
  chrome.handle('DOM.describeNode', (params) => {
    const oid = String((params as { objectId?: string }).objectId ?? '');
    const isInput = oid.endsWith('.102');
    return {
      node: {
        nodeId: isInput ? 2 : 1,
        backendNodeId: isInput ? 102 : 101,
        nodeType: 1,
        nodeName: isInput ? 'INPUT' : 'BUTTON',
        localName: isInput ? 'input' : 'button',
        nodeValue: '',
        attributes: isInput ? ['type', 'text'] : [],
      },
    };
  });
  chrome.handle('Input.insertText', (params) => {
    filledValue += String((params as { text?: string }).text ?? '');
  });
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const src = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (src.includes('rawArg'))
      return { result: { type: 'object', value: { type: 'json', json: '"OK"' } } };
    if (src.includes('closed-shadow-root-probe'))
      return { result: { type: 'object', subtype: 'null', value: null } };
    if (src.startsWith('function(hit)')) return { result: { type: 'boolean', value: true } };
    if (src.includes('w: innerWidth'))
      return { result: { type: 'object', value: { x: 40, y: 25, w: 800, h: 600 } } };
    if (src.includes('valid:'))
      return { result: { type: 'object', value: { valid: true, u: 0.5, v: 0.5 } } };
    if (src.includes('activeElement')) return { result: { type: 'boolean', value: true } };
    if (src.includes('select()') || src.includes('isContentEditable')) {
      return {
        result: {
          type: 'object',
          value: { ok: true, mode: 'dom', hadSelection: false, resolvedToChild: false },
        },
      };
    }
    if (
      src.includes('__scdp_control_value') ||
      src.includes('readControlValue') ||
      src.includes('proxy')
    ) {
      return { result: { type: 'object', value: { kind: 'value', value: filledValue } } };
    }
    if (src.includes('this.isConnected') && !src.includes('getBoundingClientRect'))
      return { result: { type: 'boolean', value: true } };
    if (src.includes('scrollTop') && src.includes('scrollLeft')) {
      return {
        result: {
          type: 'object',
          value: {
            scrollX: 0,
            scrollY: 0,
            maxScrollX: 0,
            maxScrollY: 500,
            width: 800,
            height: 600,
          },
        },
      };
    }
    if (src.includes('elementsFromPoint') || src.includes('elementFromPoint')) {
      return {
        result: {
          type: 'object',
          value: {
            hit: true,
            inTarget: true,
            point: { x: 40, y: 25 },
            rect: { left: 10, top: 10, right: 130, bottom: 40, width: 120, height: 30 },
            visible: true,
            enabled: true,
          },
        },
      };
    }
    if (src.includes('getBoundingClientRect') && src.includes('checkVisibility'))
      return { result: { type: 'boolean', value: true } };
    if (src.includes('aria-disabled')) return { result: { type: 'boolean', value: true } };
    if (src.includes('isConnected')) {
      return {
        result: {
          type: 'object',
          value: {
            connected: true,
            visible: true,
            enabled: true,
            editable: true,
            tag: 'INPUT',
            type: 'text',
            value: filledValue || 'hello',
            rect: { x: 10, y: 50, width: 120, height: 30 },
          },
        },
      };
    }
    return { result: { type: 'object', value: {} } };
  });
  chrome.handle('Runtime.evaluate', (params) => {
    const p = params as { expression?: string; contextId?: number };
    const expr = String(p.expression ?? '');
    if (expr === 'this.document') {
      return { result: { type: 'object', objectId: `100.${p.contextId ?? 1}.1` } };
    }
    if (expr.includes('JSON.stringify')) {
      return { result: { type: 'object', value: { type: 'json', json: '"iso-ok"' } } };
    }
    return { result: { type: 'boolean', value: true } };
  });

  const okTool = async (name: string, args: Record<string, unknown>) => {
    const res = await tool(name, args);
    assert.notEqual(res.isError, true, `${name} failed: ${JSON.stringify(res.content)}`);
    return reported(res);
  };

  // 0. Navigate via goto
  await okTool('browser_navigate', { action: 'goto', tabId, url: 'https://app.test/form' });

  // 1. Observe: snapshot -> diff -> find -> wait -> marked screenshot
  const snap1 = await okTool('browser_snapshot', { tabId, mode: 'interactive' });
  assert.equal(snap1.nodes?.length, 2);
  const buttonRef = snap1.nodes[0].ref as string;
  const inputRef = snap1.nodes[1].ref as string;
  buttonName = 'Saved';
  await okTool('browser_snapshot', { tabId, mode: 'diff' });
  await okTool('browser_find', { tabId, target: { role: 'button', name: 'Saved' } });
  await okTool('browser_wait', { tabId, ms: 1 });
  await okTool('browser_screenshot', { tabId, marks: 'interactive' });

  // 2. Act: click + fill + press_key + scroll + main/isolated evaluate
  await okTool('browser_act', {
    tabId,
    steps: [
      { action: 'click', ref: buttonRef },
      { action: 'fill', ref: inputRef, text: 'stealth' },
      { action: 'press_key', key: 'Enter' },
      { action: 'scroll', deltaY: 120 },
    ],
  });
  assert.equal(filledValue, 'stealth');
  const isoEval = await okTool('browser_evaluate', {
    tabId,
    world: 'isolated',
    script: 'return "iso-ok";',
  });
  assert.equal(isoEval.value, 'iso-ok');
  const mainEval = await okTool('browser_evaluate', {
    tabId,
    world: 'main',
    ref: buttonRef,
    script: 'return "OK";',
  });
  assert.equal(mainEval.value, 'OK');

  // 3. Telemetry capture: start -> read -> stop for both network and console (non-runtime)
  await okTool('browser_capture', { tabId, channel: 'network', action: 'start' });
  await okTool('browser_network', { tabId });
  await okTool('browser_capture', { tabId, channel: 'network', action: 'stop' });

  await okTool('browser_capture', { tabId, channel: 'console', action: 'start' });
  await okTool('browser_console', { tabId });
  await okTool('browser_capture', { tabId, channel: 'console', action: 'stop' });

  // 4. Restart network capture and verify session.dispose() also sends Network.disable on teardown.
  await okTool('browser_capture', { tabId, channel: 'network', action: 'start' });
  const disablesBeforeDispose = chrome.commands.filter(
    (c) => c.method === 'Network.disable',
  ).length;
  await session.dispose();
  assert.equal(
    chrome.commands.filter((c) => c.method === 'Network.disable').length,
    disablesBeforeDispose + 1,
  );
  assert.equal(tab.network.networkEnabled, false);

  const methods = chrome.commands.map((c) => c.method);
  const disallowed = [...forbiddenAutomaticCommands, 'DOM.getDocument'];
  const violations = methods.filter((m) => disallowed.includes(m));
  assert.deepEqual(violations, [], `Unexpected intrusive CDP commands: ${violations.join(', ')}`);
  assert.ok(methods.includes('Network.disable'), 'Network.disable must run on devtools stop');
  assert.ok(methods.includes('Log.disable'), 'Log.disable must run on console stop');
});

test('inspectEnvironment captures factual window, visibilityState and hasFocus in the same single evaluation', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  let capturedExpression = '';
  let evalCount = 0;
  chrome.handle('Runtime.evaluate', (params) => {
    evalCount++;
    capturedExpression = String((params as { expression?: string }).expression ?? '');
    return {
      result: {
        type: 'object',
        value: {
          userAgent: 'TestChrome/1.0',
          platform: 'Linux x86_64',
          language: 'en-US',
          languages: ['en-US'],
          hardwareConcurrency: 8,
          webdriver: false,
          timezone: 'UTC',
          intlLocale: 'en-US',
          screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 870, colorDepth: 24 },
          viewport: { width: 1280, height: 720, devicePixelRatio: 2 },
          window: { screenX: 20, screenY: 40, outerWidth: 1280, outerHeight: 800 },
          visibilityState: 'visible',
          hasFocus: true,
        },
      },
    };
  });

  await using browser = await chrome.connect();
  const report = await browser.tabs[0]!.inspectEnvironment();
  assert.equal(evalCount, 1);
  assert.match(capturedExpression, /outerWidth/);
  assert.match(capturedExpression, /visibilityState/);
  assert.match(capturedExpression, /hasFocus/);
  assert.deepEqual(report.document.window, {
    screenX: 20,
    screenY: 40,
    outerWidth: 1280,
    outerHeight: 800,
  });
  assert.equal(report.document.visibilityState, 'visible');
  assert.equal(report.document.hasFocus, true);
});

test('checkAudit verifies intlLocale against raw control and explicit-environment locale override', () => {
  const observed = (value: unknown) => ({ status: 'observed', value });
  const makeEvidence = (docIntlLocale: string): AuditEvidence => {
    const baseEnv = {
      userAgent: observed('HeadlessChrome/Test'),
      platform: observed('TestOS'),
      language: observed('en-US'),
      languages: observed(['en-US']),
      hardwareConcurrency: observed(8),
      timezone: observed('UTC'),
      intlLocale: observed('en-US'),
      secureContext: observed(true),
      deviceMemory: observed(8),
      clientHints: {
        status: 'observed',
        lowEntropy: { brands: [{ brand: 'Chrome', version: '1' }], mobile: false },
      },
    };
    const data: AuditEvidence = { runs: [], reports: [], requests: [] };
    for (const stage of [
      'A-native',
      'A-matched',
      'B-endpoint',
      'C-raw',
      'D-attached',
      'D-initialized/E-operations',
    ]) {
      const variant =
        stage === 'D-initialized/E-operations'
          ? {
              name: 'explicit-environment',
              maskHeadless: false,
              environment: {
                userAgent: 'Local-Audit-UA/1.0',
                locale: 'fr-FR',
                acceptLanguage: 'fr-FR,fr',
                timezone: 'America/New_York',
              },
            }
          : undefined;
      const run = variant ? 'D-E-pipe-explicit-environment-0' : `${stage}-0`;
      data.runs.push({ run, stage, variant, repeat: 0 });
      const phases = variant
        ? ['ready', 'dom', 'ax', 'fonts', 'input', 'scroll', 'background-start', 'background-tab']
        : ['ready', 'after-connect-control'];
      if (stage === 'D-attached') phases.push('after-disconnect');
      for (const [phase, lifecycle] of [
        ...phases.map((p) => [p, 'new']),
        ['ready', 'controlled'],
        ...(variant ? [['after-navigation', 'controlled']] : []),
      ]) {
        const env = structuredClone(baseEnv);
        if (variant) {
          env.userAgent.value = 'Local-Audit-UA/1.0';
          env.timezone.value = 'America/New_York';
          env.intlLocale.value = docIntlLocale;
          env.language.value = 'fr-FR';
          env.languages.value = ['fr-FR', 'fr'];
        }
        const workers = Object.fromEntries(
          ['dedicated', 'shared', 'service'].map((kind) => [
            kind,
            {
              status: 'observed',
              environment: structuredClone(env),
              ...(kind === 'service'
                ? {
                    lifecycle: {
                      active: true,
                      previousRegistration: lifecycle === 'controlled',
                      controlled: true,
                      controllerState: 'activated',
                    },
                  }
                : {}),
            },
          ]),
        );
        data.reports.push({
          run,
          phase,
          lifecycle,
          environment: env,
          workers,
          properties: {
            globals: ['window'],
            navigator: {},
            navigatorOwn: {},
            window: {},
            chrome: null,
          },
          sideEffects: { addedGlobals: [], removedGlobals: [], mutations: [] },
        });
        for (const context of ['document', 'dedicated', 'shared', 'service']) {
          data.requests.push({
            run,
            phase,
            lifecycle,
            context,
            headers: {
              'user-agent': env.userAgent.value,
              ...(variant
                ? { 'accept-language': 'fr-FR,fr;q=0.9' }
                : { 'accept-language': 'en-US,en;q=0.9' }),
            },
          });
        }
      }
      data.reports.push({
        run,
        phase: 'cleanup',
        unregistered: [true],
        remainingRegistrations: 0,
        dedicatedTerminated: true,
        sharedClosed: true,
        animationFrameCancelled: true,
      });
    }
    return data;
  };

  assert.equal(checkAudit(makeEvidence('fr-FR'), { requireIntlLocale: true }).passed, true);
  assert.deepEqual(
    checkAudit(makeEvidence('fr-FR'), { requireIntlLocale: true }).exceptionSummary,
    {},
  );
  const bad = checkAudit(makeEvidence('en-US'), { requireIntlLocale: true });
  assert.equal(bad.passed, false);
  assert.ok(bad.failures.some((f) => f.detail.includes('Intl locale')));

  // Missing intlLocale fails when requireIntlLocale:true (current reports) but remains compatible on legacy reports.
  const missingIntl = makeEvidence('fr-FR');
  for (const r of missingIntl.reports) {
    if (r.environment) delete r.environment.intlLocale;
    if (r.workers)
      for (const w of Object.values(r.workers) as Array<any>) delete w.environment?.intlLocale;
  }
  assert.equal(checkAudit(missingIntl).passed, true);
  assert.equal(checkAudit(missingIntl, { requireIntlLocale: true }).passed, false);

  // Document Accept-Language mismatch fails explicit-environment header check.
  const badAcceptLang = makeEvidence('fr-FR');
  for (const req of badAcceptLang.requests.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.context === 'document',
  )) {
    req.headers['accept-language'] = 'en-US,en;q=0.9';
  }
  assert.ok(
    checkAudit(badAcceptLang, { requireIntlLocale: true }).failures.some((f) =>
      f.detail.includes('Accept-Language'),
    ),
  );

  // When a worker stays at native control under explicit-environment, exceptionSummary groups by run variant.
  const workerNative = makeEvidence('fr-FR');
  for (const r of workerNative.reports.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.environment,
  )) {
    r.workers.service.environment.userAgent.value = 'HeadlessChrome/Test';
  }
  for (const req of workerNative.requests.filter(
    (row) => row.run === 'D-E-pipe-explicit-environment-0' && row.context === 'service',
  )) {
    req.headers['user-agent'] = 'HeadlessChrome/Test';
  }
  const summaryRes = checkAudit(workerNative, { requireIntlLocale: true });
  assert.equal(summaryRes.passed, true);
  assert.equal(
    summaryRes.exceptionSummary[
      'D-E-pipe-explicit-environment | explicit-override: service.userAgent: measured difference allowed only for this opt-in configuration'
    ],
    10,
  );
});

test('maskHeadless probes chrome://version inside an ephemeral BrowserContext without touching defaultContext', async () => {
  await using chrome = await ScriptedChrome.start({
    defaultBrowserContextId: 'DEFAULT-CTX',
  });
  chrome.handle('Browser.getVersion', () => ({
    protocolVersion: '1.3',
    product: 'HeadlessChrome/158.0.0.0',
    revision: '@test',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
    jsVersion: '1.0',
  }));
  chrome.handle('Target.createBrowserContext', () => ({ browserContextId: 'EPHEMERAL-MASK-CTX' }));
  chrome.handle('Target.disposeBrowserContext', () => {});
  chrome.handle('Target.setAutoAttach', () => {});
  chrome.handle('Emulation.setUserAgentOverride', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handleNavigation();
  chrome.handle('Runtime.evaluate', () => ({
    result: {
      type: 'object',
      value: {
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        language: 'en-US',
        languages: ['en-US'],
        hardwareConcurrency: 8,
        webdriver: false,
        timezone: 'UTC',
        intlLocale: 'en-US',
        screen: { width: 800, height: 600, availWidth: 800, availHeight: 600, colorDepth: 24 },
        viewport: { width: 800, height: 600, devicePixelRatio: 1 },
        userAgentData: {
          brands: [
            { brand: 'HeadlessChrome', version: '158' },
            { brand: 'Chromium', version: '158' },
          ],
          fullVersionList: [
            { brand: 'HeadlessChrome', version: '158.0.0.0' },
            { brand: 'Chromium', version: '158.0.0.0' },
          ],
          mobile: false,
          platform: 'Linux',
          platformVersion: '6.0.0',
          architecture: 'x86',
          bitness: '64',
          model: '',
          wow64: false,
        },
      },
    },
  }));

  await using browser = await chrome.connect();
  chrome.commands.length = 0;
  await (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless();

  const createdTargets = chrome.commands
    .filter((c) => c.method === 'Target.createTarget')
    .map((c) => c.params as { browserContextId?: string; url?: string });
  assert.equal(createdTargets.length, 1);
  assert.equal(createdTargets[0]!.browserContextId, 'EPHEMERAL-MASK-CTX');
  assert.equal(
    chrome.commands.some(
      (c) =>
        c.method === 'Target.disposeBrowserContext' &&
        (c.params as { browserContextId?: string }).browserContextId === 'EPHEMERAL-MASK-CTX',
    ),
    true,
  );
  assert.equal(browser.baseEnvironment.userAgent?.includes('HeadlessChrome'), false);
  assert.equal(
    browser.baseEnvironment.userAgentMetadata?.brands?.some((b) => b.brand === 'Google Chrome'),
    true,
  );

  // Disposal error from probeContext.close() is reported on browser.errors rather than silently dropped.
  const observedErrors: unknown[] = [];
  const offErr = browser.errors.on((err) => {
    observedErrors.push(err);
  });
  chrome.replyOnce('Target.disposeBrowserContext', () => {
    throw new Error('dispose refused');
  });
  await (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless();
  offErr();
  assert.ok(observedErrors.some((e) => String(e).includes('dispose refused')));

  // Context creation failure propagates cleanly instead of silently mutating defaultContext.
  chrome.replyOnce('Target.createBrowserContext', () => {
    throw new Error('context creation forbidden');
  });
  await assert.rejects(
    () => (browser as unknown as { maskHeadless(): Promise<void> }).maskHeadless(),
    /context creation forbidden/,
  );

  // maskHeadless(step) bounds Target.createBrowserContext and cleans up any late-resolved context,
  // and forwards step into withTempTab so a hung Target.createTarget fails promptly.
  let resolveLateContext!: (res: { browserContextId: string }) => void;
  chrome.replyOnce(
    'Target.createBrowserContext',
    () =>
      new Promise<{ browserContextId: string }>((resolve) => {
        resolveLateContext = resolve;
      }),
  );
  await assert.rejects(
    () =>
      (
        browser as unknown as { maskHeadless(step?: () => WaitOptions): Promise<void> }
      ).maskHeadless(budget({ timeout: 50 }, 'Headless configuration')),
    TimeoutError,
  );
  chrome.commands.length = 0;
  resolveLateContext({ browserContextId: 'LATE-MASK-CTX' });
  await poll(
    async () =>
      chrome.commands.some(
        (c) =>
          c.method === 'Target.disposeBrowserContext' &&
          (c.params as { browserContextId?: string }).browserContextId === 'LATE-MASK-CTX',
      )
        ? true
        : undefined,
    { timeout: 500 },
    'late maskHeadless context disposal',
  );

  chrome.replyOnce('Target.createTarget', () => NO_REPLY);
  await assert.rejects(
    () =>
      (
        browser as unknown as { maskHeadless(step?: () => WaitOptions): Promise<void> }
      ).maskHeadless(budget({ timeout: 50 }, 'Headless configuration')),
    TimeoutError,
  );
});
