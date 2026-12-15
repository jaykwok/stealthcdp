import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser, Element } from '../../src/index.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  AGENT_MCP_TOOLS,
  BrowserSessionManager,
  createBrowserMcpServer,
  INSPECT_MCP_TOOLS,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/mcp/session.ts';
import { createBrowserMcpHttpService } from '../../src/mcp/http.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { parseServerArgs } from '../../src/mcp/cli.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';
import { resolveScriptFile, saveEvaluateArtifact } from '../../src/mcp/scripts.ts';
import { diffSnapshots, selectNodes, type Snapshot } from '../../src/mcp/snapshot.ts';
import { classifyClickObservedChange } from '../../src/mcp/step-executor.ts';
import { verifyExpectation } from '../../src/mcp/expect.ts';
import { EventHub } from '../../src/utils.ts';

const reported = (reply: CallToolResult) => (reply.structuredContent ?? {}) as Record<string, any>;
const replyText = (reply: CallToolResult) =>
  reply.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

const layoutMetrics = {
  cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 },
  cssVisualViewport: {
    offsetX: 0,
    offsetY: 0,
    pageX: 0,
    pageY: 0,
    clientWidth: 1280,
    clientHeight: 720,
    scale: 1,
    zoom: 1,
  },
  cssContentSize: { x: 0, y: 0, width: 1280, height: 2400 },
} as unknown as Protocol.Page.GetLayoutMetricsResponse;

async function agentFixture(t: test.TestContext, options: BrowserSessionManagerOptions = {}) {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});
  chrome.handle('Log.enable', () => {});
  chrome.handle('Log.disable', () => {});
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  const server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  const client = new Client(
    { name: 'v030-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await manager.close().catch(() => {});
    await browser.close().catch(() => {});
    await chrome.close().catch(() => {});
  });
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const session = manager.session('alice', id);
  return { chrome, browser, manager, session, client, server, tool };
}

test('default toolset is agent (10 core + slim opt-in extensions); readOnly/inspect are strictly read-only; instructions stay aligned', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stealthcdp-toolset-'));
  const scriptDir = join(root, 'scripts');
  const downloadDir = join(root, 'downloads');
  await mkdir(scriptDir, { recursive: true });
  await mkdir(downloadDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Default agent toolset with extensions: [] exposes ONLY the 10 core tools.
  const coreOnly = await agentFixture(t, { extensions: [] });
  const coreListed = (await coreOnly.client.listTools()).tools;
  assert.deepEqual(
    coreListed.map((tool) => tool.name),
    [...AGENT_MCP_TOOLS],
  );
  const coreInstructions = coreOnly.client.getInstructions() ?? '';
  assert.match(coreInstructions, /browser_snapshot/);
  assert.doesNotMatch(coreInstructions, /browser_evaluate|browser_devtools|browser_admin/);

  // 2. Default agent toolset WITHOUT explicit extensions omits admin/network/console (opt-in!).
  const defaultAgent = await agentFixture(t, { downloadDir });
  const defaultNames = (await defaultAgent.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(defaultNames.includes('browser_downloads'));
  assert.ok(defaultNames.includes('browser_evaluate'));
  assert.ok(!defaultNames.includes('browser_admin'), 'browser_admin must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_network'), 'browser_network must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_console'), 'browser_console must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_capture'), 'browser_capture must be opt-in by default');

  // 3. readOnly: true auto-selects inspect (strict 6 read-only tools, no saveAs, no write tools).
  const ro = await agentFixture(t, { readOnly: true, downloadDir });
  const roListed = (await ro.client.listTools()).tools;
  assert.deepEqual(
    roListed.map((tool) => tool.name),
    [...INSPECT_MCP_TOOLS],
  );
  const shotTool = roListed.find((tool) => tool.name === 'browser_screenshot');
  assert.equal(
    'saveAs' in ((shotTool?.inputSchema.properties as Record<string, unknown>) ?? {}),
    false,
  );
  const roInstructions = ro.client.getInstructions() ?? '';
  assert.match(roInstructions, /read-only workflow/i);
  assert.doesNotMatch(roInstructions, /browser_act|browser_navigate|browser_evaluate/);

  // 4. P0-1: conflicting { toolset: 'agent', readOnly: true } is rejected everywhere (zero CDP dispatch possible).
  assert.throws(
    () => createBrowserMcpServer({ toolset: 'agent', readOnly: true }),
    /readOnly: true cannot be combined with toolset: "agent"/,
  );
  assert.throws(
    () => new BrowserSessionManager({ toolset: 'agent', readOnly: true }),
    /readOnly: true cannot be combined with toolset: "agent"/,
  );
  assert.throws(
    () => new BrowserMcpSession({ toolset: 'agent', readOnly: true }),
    /readOnly: true cannot be combined with toolset: "agent"/,
  );
  assert.throws(
    () => parseServerArgs(['--toolset', 'agent', '--read-only']),
    /readOnly: true cannot be combined with toolset: "agent"/,
  );

  // 5. P0-2: explicit toolset: 'inspect' + downloadDir (+ optional read-only network extension + allowNetworkBody)
  //    MUST remain strictly read-only: NO saveAs on screenshot, NO browser_capture, NO browser_response_body!
  const plainInspect = await agentFixture(t, { toolset: 'inspect', downloadDir });
  assert.deepEqual(
    (await plainInspect.client.listTools()).tools.map((tool) => tool.name),
    [...INSPECT_MCP_TOOLS],
  );
  const strictInspect = await agentFixture(t, {
    toolset: 'inspect',
    downloadDir,
    extensions: ['network'],
    allowNetworkBody: true,
  });
  const inspectTools = (await strictInspect.client.listTools()).tools;
  const inspectNames = inspectTools.map((tool) => tool.name);
  assert.deepEqual(inspectNames, [...INSPECT_MCP_TOOLS, 'browser_network']);
  const inspectShot = inspectTools.find((tool) => tool.name === 'browser_screenshot');
  assert.equal(
    'saveAs' in ((inspectShot?.inputSchema.properties as Record<string, unknown>) ?? {}),
    false,
    'inspect mode must never expose browser_screenshot.saveAs',
  );
  assert.ok(!inspectNames.includes('browser_capture'));
  assert.ok(!inspectNames.includes('browser_response_body'));

  // 6. Legacy toolset:'classic' and legacy disabledTools names are rejected with migration hints.
  assert.throws(
    () => createBrowserMcpServer({ disabledTools: ['browser_devtools'] }),
    /removed legacy tool name/,
  );
  assert.throws(
    () => createBrowserMcpServer({ disabledTools: ['browser_observe'] }),
    /removed legacy tool name/,
  );
  assert.throws(
    () => createBrowserMcpServer({ toolset: 'inspect', disabledTools: ['browser_observe'] }),
    /removed legacy tool name/,
  );
  assert.throws(
    () => createBrowserMcpServer({ toolset: 'classic' as never }),
    /toolset: "classic" was removed/,
  );
  assert.throws(() => parseServerArgs(['--toolset', 'classic']), /toolset: "classic" was removed/);
  assert.throws(
    () => createBrowserMcpServer({ disabledTools: ['browser_eval'] }),
    /unknown tool name/,
  );

  // 7. run_script extension grants curated script execution without inline browser_evaluate.
  const curated = await agentFixture(t, {
    scriptDir,
    downloadDir,
    extensions: ['run_script', 'downloads'],
  });
  const curatedNames = (await curated.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(curatedNames.includes('browser_run_script'));
  assert.ok(curatedNames.includes('browser_downloads'));
  assert.ok(!curatedNames.includes('browser_evaluate'));
  assert.ok(!curatedNames.includes('browser_admin'));

  // 8. parseServerArgs accepts --toolset, --extensions, --extensions none, --script-dir and skips auto downloadDir for inspect.
  const parsed = parseServerArgs([
    '--toolset',
    'inspect',
    '--extensions',
    'network,console',
    '--script-dir',
    scriptDir,
  ]);
  assert.equal(parsed.browser.toolset, 'inspect');
  assert.deepEqual(parsed.browser.extensions, ['network', 'console']);
  assert.equal(parsed.browser.scriptDir, scriptDir);
  assert.equal(
    parsed.browser.downloadDir,
    undefined,
    'inspect mode should not auto-set downloadDir',
  );

  const parsedNone = parseServerArgs(['--extensions', 'none']);
  assert.deepEqual(parsedNone.browser.extensions, []);
  assert.throws(() => parseServerArgs(['--toolset', 'bogus']), TypeError);
  assert.throws(() => parseServerArgs(['--extensions', 'network,invalid']), TypeError);
  assert.throws(() => parseServerArgs(['--extensions', 'none,network']), TypeError);
});

test('MCP tools/list schema byte budgets stay bounded for inspect, agent core, and agent default', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-budget-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  const measure = async (options: BrowserSessionManagerOptions) => {
    const server = createBrowserMcpServer(options);
    const client = new Client(
      { name: 'budget-test', version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      const { tools } = await client.listTools();
      return { count: tools.length, bytes: Buffer.byteLength(JSON.stringify(tools)) };
    } finally {
      await client.close();
      await server.close();
    }
  };

  const inspectSize = await measure({ toolset: 'inspect', downloadDir: dlDir });
  const agentCoreSize = await measure({ extensions: [] });
  const agentDefaultSize = await measure({ downloadDir: dlDir });

  assert.equal(inspectSize.count, 6);
  assert.ok(
    inspectSize.bytes <= 11_500,
    `inspect schema bytes ${inspectSize.bytes} exceeded 11,500 budget`,
  );
  assert.equal(agentCoreSize.count, 10);
  assert.ok(
    agentCoreSize.bytes <= 29_000,
    `agent core schema bytes ${agentCoreSize.bytes} exceeded 29,000 budget`,
  );
  assert.equal(agentDefaultSize.count, 12);
  assert.ok(
    agentDefaultSize.bytes <= 34_000,
    `agent default schema bytes ${agentDefaultSize.bytes} exceeded 34,000 budget`,
  );
});

test('browser_admin storage_clear_site_data requires explicit domains/origins or allKnown: true', async (t) => {
  const f = await agentFixture(t, { extensions: ['admin'] });
  await f.tool('browser_navigate', { action: 'open' });
  f.chrome.handle('Storage.clearDataForOrigin', () => {});
  f.chrome.handle('Storage.getCookies', () => ({ cookies: [] }));
  f.chrome.handle('Network.getCookies', () => ({ cookies: [] }));

  const missingScope = await f.tool('browser_admin', {
    command: { action: 'storage_clear_site_data' },
  });
  assert.equal(missingScope.isError, true);
  assert.equal(reported(missingScope).error, 'TypeError');
  assert.match(String(reported(missingScope).message), /allKnown: true/);

  const explicitAll = await f.tool('browser_admin', {
    command: { action: 'storage_clear_site_data', allKnown: true },
  });
  assert.equal(explicitAll.isError, undefined, JSON.stringify(explicitAll.content));
});

test('v0.3.1 consistency guard: no removed legacy tool names leak into schemas, instructions, or capture errors', async (t) => {
  const f = await agentFixture(t, {
    extensions: ['downloads', 'evaluate', 'network', 'console', 'admin'],
  });
  const tools = (await f.client.listTools()).tools;
  const serializedTools = JSON.stringify(tools);
  assert.doesNotMatch(
    serializedTools,
    /browser_observe|browser_devtools/,
    'registered tool schemas and descriptions must not reference removed legacy tool names',
  );
  const instructions = f.client.getInstructions() ?? '';
  assert.doesNotMatch(instructions, /browser_observe|browser_devtools/);

  // Devtools capture-off errors must direct agents to browser_capture, not removed browser_devtools.
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const netOff = await f.tool('browser_network', { tabId });
  assert.equal(netOff.isError, true);
  assert.match(String(reported(netOff).message), /browser_capture/);
  assert.doesNotMatch(String(reported(netOff).message), /browser_devtools/);

  const conOff = await f.tool('browser_console', { tabId });
  assert.equal(conOff.isError, true);
  assert.match(String(reported(conOff).message), /browser_capture/);
  assert.doesNotMatch(String(reported(conOff).message), /browser_devtools/);

  // When browser_capture is absent (inspect + network/console or disabledTools), neither descriptions nor capture-off errors suggest calling browser_capture.
  const inspectNet = await agentFixture(t, {
    toolset: 'inspect',
    extensions: ['network', 'console'],
  });
  const inspectTools = (await inspectNet.client.listTools()).tools;
  assert.equal(
    inspectTools.some((tool) => tool.name === 'browser_capture'),
    false,
  );
  assert.doesNotMatch(
    JSON.stringify(inspectTools),
    /browser_capture|browser_observe|browser_devtools/,
    'inspect tool descriptions must not instruct agents to call unregistered browser_capture',
  );

  const noCapture = await agentFixture(t, {
    extensions: ['network', 'console'],
    disabledTools: ['browser_capture'],
  });
  const noCapTools = (await noCapture.client.listTools()).tools;
  assert.doesNotMatch(
    JSON.stringify(noCapTools),
    /browser_capture|browser_observe|browser_devtools/,
    'descriptions when browser_capture is disabled must not suggest calling browser_capture',
  );
  const { tabId: ncTab } = reported(await noCapture.tool('browser_navigate', { action: 'open' }));
  const ncNetOff = await noCapture.tool('browser_network', { tabId: ncTab });
  assert.equal(ncNetOff.isError, true);
  assert.doesNotMatch(String(reported(ncNetOff).message), /browser_capture/);
  assert.match(String(reported(ncNetOff).message), /Network capture is off for this session/);

  const ncConOff = await noCapture.tool('browser_console', { tabId: ncTab });
  assert.equal(ncConOff.isError, true);
  assert.doesNotMatch(String(reported(ncConOff).message), /browser_capture/);
  assert.match(String(reported(ncConOff).message), /Console capture is off for this session/);

  // Disabling core tools must not leak disabled tool names into instructions, schemas, or no-tab errors.
  const noTabsRead = await agentFixture(t, { disabledTools: ['browser_tabs', 'browser_read'] });
  const ntrInstructions = noTabsRead.client.getInstructions() ?? '';
  assert.doesNotMatch(ntrInstructions, /browser_tabs|browser_read/);

  const noNavTabs = await agentFixture(t, { disabledTools: ['browser_navigate', 'browser_tabs'] });
  assert.doesNotMatch(noNavTabs.client.getInstructions() ?? '', /browser_navigate|browser_tabs/);
  const noTabSnap = await noNavTabs.tool('browser_snapshot', {});
  assert.equal(noTabSnap.isError, true);
  assert.doesNotMatch(String(reported(noTabSnap).message), /browser_navigate|browser_tabs/);

  const inspectTrimmed = await agentFixture(t, {
    toolset: 'inspect',
    disabledTools: ['browser_tabs', 'browser_find'],
  });
  assert.doesNotMatch(inspectTrimmed.client.getInstructions() ?? '', /browser_tabs|browser_find/);
  assert.doesNotMatch(
    JSON.stringify((await inspectTrimmed.client.listTools()).tools),
    /browser_tabs|browser_find/,
  );
  const inspectNoTab = await inspectTrimmed.tool('browser_snapshot', {});
  assert.equal(inspectNoTab.isError, true);
  assert.doesNotMatch(String(reported(inspectNoTab).message), /browser_tabs|browser_find/);

  const noSnapFind = await agentFixture(t, { disabledTools: ['browser_snapshot', 'browser_find'] });
  assert.doesNotMatch(
    JSON.stringify((await noSnapFind.client.listTools()).tools),
    /browser_snapshot|browser_find/,
  );

  // Tool descriptions must match actually enabled host capabilities (scriptDir, downloadDir, single-channel capture).
  const bareAgent = await agentFixture(t, { extensions: ['evaluate', 'network'] });
  const bareTools = (await bareAgent.client.listTools()).tools;
  const evalDesc = bareTools.find((tool) => tool.name === 'browser_evaluate')?.description ?? '';
  assert.doesNotMatch(evalDesc, /scriptFile|saveAs/);
  const actDesc = bareTools.find((tool) => tool.name === 'browser_act')?.description ?? '';
  assert.doesNotMatch(actDesc, /download/);
  assert.match(actDesc, /non-wait input step/);
  const netOnlyCap = bareTools.find((tool) => tool.name === 'browser_capture');
  assert.ok(netOnlyCap);
  assert.match(netOnlyCap.description ?? '', /network/);
  assert.doesNotMatch(netOnlyCap.description ?? '', /console/);
  assert.equal(
    'includeRuntime' in
      ((netOnlyCap.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    false,
  );

  const consoleOnlyCap = await agentFixture(t, { extensions: ['console'] });
  const conCapTool = (await consoleOnlyCap.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_capture',
  );
  assert.ok(conCapTool);
  assert.match(conCapTool.description ?? '', /console/);
  assert.doesNotMatch(conCapTool.description ?? '', /network/);
  // P2-2: includeRuntime is omitted from browser_capture schema unless host sets allowConsoleRuntime.
  assert.equal(
    'includeRuntime' in
      ((conCapTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    false,
  );
  const consoleRuntimeCap = await agentFixture(t, {
    extensions: ['console'],
    allowConsoleRuntime: true,
  });
  const conRtTool = (await consoleRuntimeCap.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_capture',
  );
  assert.equal(
    'includeRuntime' in
      ((conRtTool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    true,
  );

  // P1-2: Without uploadDir, browser_act omits upload from schema/description and rejects multi-step upload batches with ZERO input dispatched.
  assert.doesNotMatch(actDesc, /\bupload\b/);
  const bareActTool = bareTools.find((tool) => tool.name === 'browser_act');
  assert.doesNotMatch(JSON.stringify(bareActTool?.inputSchema), /"upload"/);
  const { tabId: bareTab } = reported(await bareAgent.tool('browser_navigate', { action: 'open' }));
  bareAgent.chrome.commands.length = 0;
  const uploadBlocked = await bareAgent.tool('browser_act', {
    tabId: bareTab,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'upload', ref: 'e1', files: ['x.txt'] },
    ],
  });
  assert.equal(uploadBlocked.isError, true);
  assert.equal(
    bareAgent.chrome.commands.filter((c) => c.method.startsWith('Input.')).length,
    0,
    'disallowed upload step in batch must reject before dispatching any prior input',
  );

  const scriptOnlyDir = await mkdtemp(join(tmpdir(), 'stealthcdp-runscript-nosave-'));
  t.after(() => rm(scriptOnlyDir, { recursive: true, force: true }));
  const scriptOnly = await agentFixture(t, {
    scriptDir: scriptOnlyDir,
    extensions: ['run_script'],
  });
  const runScriptDesc =
    (await scriptOnly.client.listTools()).tools.find((tool) => tool.name === 'browser_run_script')
      ?.description ?? '';
  assert.doesNotMatch(runScriptDesc, /saveAs/);

  // Batch preflight: unknown ref (step/drag/expect) and missing upload file reject with ZERO input dispatched.
  const uploadDir = await mkdtemp(join(tmpdir(), 'stealthcdp-preflight-up-'));
  t.after(() => rm(uploadDir, { recursive: true, force: true }));
  const preflight = await agentFixture(t, { uploadDir, extensions: ['admin'] });
  const { tabId: pfTab } = reported(await preflight.tool('browser_navigate', { action: 'open' }));
  const pfSessionTab = preflight.session.tab(pfTab);
  const validRef = preflight.session.addRef(
    new Element(
      pfSessionTab.mainFrame,
      11,
      pfSessionTab.mainFrame.generation,
      pfSessionTab.session,
    ),
  );
  preflight.chrome.commands.length = 0;
  const badUploadFile = await preflight.tool('browser_act', {
    tabId: pfTab,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'upload', ref: validRef, files: ['missing.txt'] },
    ],
  });
  assert.equal(badUploadFile.isError, true);
  assert.equal(reported(badUploadFile).completedSteps, 0);
  assert.equal(reported(badUploadFile).failedStepIndex, 1);
  assert.equal(reported(badUploadFile).failedStepAction, 'upload');
  assert.equal(preflight.chrome.commands.filter((c) => c.method.startsWith('Input.')).length, 0);

  for (const [label, args, expectField] of [
    [
      'click unknown ref',
      {
        tabId: pfTab,
        steps: [
          { action: 'press_key', key: 'Enter' },
          { action: 'click', ref: 'e999' },
        ],
      },
      { failedStepIndex: 1, failedStepAction: 'click' },
    ],
    [
      'drag unknown to ref',
      {
        tabId: pfTab,
        steps: [
          { action: 'press_key', key: 'Enter' },
          { action: 'drag', from: validRef, to: { ref: 'e999' } },
        ],
      },
      { failedStepIndex: 1, failedStepAction: 'drag' },
    ],
    [
      'expect unknown ref',
      {
        tabId: pfTab,
        steps: [{ action: 'press_key', key: 'Enter' }],
        expect: { ref: 'e999', state: 'hidden' },
      },
      { failedPhase: 'expect' },
    ],
  ] as const) {
    preflight.chrome.commands.length = 0;
    const res = await preflight.tool('browser_act', args);
    assert.equal(res.isError, true, label);
    assert.equal(reported(res).completedSteps, 0, label);
    for (const [k, v] of Object.entries(expectField)) {
      assert.equal(reported(res)[k], v, `${label}: ${k}`);
    }
    assert.equal(
      preflight.chrome.commands.filter((c) => c.method.startsWith('Input.')).length,
      0,
      `${label} must not dispatch any input`,
    );
  }

  // Static capability trimming on browser_admin (geoIPResolver & stateDir) and browser_handoff (local-only matrix).
  const adminTool = (await preflight.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_admin',
  );
  assert.ok(adminTool);
  assert.doesNotMatch(adminTool.description ?? '', /storage_save|storage_restore/);
  const commandSchema = (
    adminTool.inputSchema as { properties?: { command?: { oneOf?: unknown[]; anyOf?: unknown[] } } }
  ).properties?.command;
  const alignVariant = (commandSchema?.oneOf ?? commandSchema?.anyOf ?? []).find(
    (v: any) => v?.properties?.action?.const === 'environment_align',
  ) as { properties?: Record<string, unknown>; required?: string[] } | undefined;
  assert.ok(alignVariant);
  assert.equal('geoip' in (alignVariant.properties ?? {}), false);
  assert.ok(alignVariant.required?.includes('environment'));

  const localOnlyHandoff = await agentFixture(t, { humanInteraction: true });
  const localHandoffTool = (await localOnlyHandoff.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_handoff',
  );
  assert.ok(localHandoffTool);
  const lhProps =
    (localHandoffTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  assert.equal('handoffId' in lhProps, false);
  assert.equal('resumeCondition' in lhProps, false);
  assert.doesNotMatch(localHandoffTool.description ?? '', /remote|viewer link|wait|cancel/i);

  // Close budget evaluation order & upload preflight timeout without orphaned rejection.
  let delayGuard = false;
  const closeFixture = await agentFixture(t, {
    extensions: ['admin'],
    beforeAction: async () => {
      if (delayGuard) await new Promise((r) => setTimeout(r, 50));
    },
  });
  const { tabId: closeTabId } = reported(
    await closeFixture.tool('browser_navigate', { action: 'open' }),
  );
  delayGuard = true;
  closeFixture.chrome.commands.length = 0;
  const closeGuardExpired = await closeFixture.tool('browser_close_tab', {
    tabId: closeTabId,
    timeout: 15,
  });
  assert.equal(closeGuardExpired.isError, true);
  assert.equal(reported(closeGuardExpired).error, 'TimeoutError');
  assert.equal(
    closeFixture.chrome.commands.filter((c) => c.method === 'Target.closeTarget').length,
    0,
    'expired beforeAction budget must not dispatch Target.closeTarget',
  );

  let releaseCalls = 0;
  const origRelease = closeFixture.session.release.bind(closeFixture.session);
  t.mock.method(closeFixture.session, 'release', async () => {
    releaseCalls++;
    return origRelease();
  });
  const closeBrowserExpired = await closeFixture.tool('browser_admin', {
    command: { action: 'close_browser' },
    timeout: 15,
  });
  assert.equal(closeBrowserExpired.isError, true);
  assert.equal(reported(closeBrowserExpired).error, 'TimeoutError');
  assert.equal(releaseCalls, 0, 'expired beforeAction budget must not call session.release()');
  delayGuard = false;

  // Dispatched close_tab that times out waiting for CDP reply reports retryable: false.
  closeFixture.chrome.handle('Target.closeTarget', () => new Promise(() => {}));
  const closeReplyTimeout = await closeFixture.tool('browser_close_tab', {
    tabId: closeTabId,
    timeout: 25,
  });
  assert.equal(closeReplyTimeout.isError, true);
  assert.equal(reported(closeReplyTimeout).error, 'TimeoutError');
  assert.equal(reported(closeReplyTimeout).retryable, false);

  // Upload preflight timeout evaluates waitStep() before starting uploadPaths() (zero unhandledRejection, retryable: true).
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  t.mock.method(preflight.session, 'uploadPaths', async () => {
    await new Promise((r) => setTimeout(r, 60));
    throw new Error('late upload rejection');
  });
  const uploadTimeout = await preflight.tool('browser_act', {
    tabId: pfTab,
    timeout: 15,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'upload', ref: validRef, files: ['slow.txt'] },
    ],
  });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(uploadTimeout.isError, true);
  assert.equal(reported(uploadTimeout).error, 'TimeoutError');
  assert.equal(reported(uploadTimeout).completedSteps, 0);
  assert.equal(reported(uploadTimeout).retryable, true);
  assert.match(String(reported(uploadTimeout).hint ?? ''), /No steps were dispatched/);
  assert.equal(unhandled.length, 0);
});

test('diffSnapshots suppresses viewport churn by default, retains ARIA modal text, and supports explicit since baselines', async (t) => {
  const baseSnap: Snapshot = {
    tabId: 't1',
    url: 'https://app.test/',
    frameId: 'f1',
    generation: 1,
    snapshotId: 's1',
    dialog: null,
    frames: [],
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        ref: 'e1',
        depth: 0,
        role: 'button',
        name: 'Save',
        box: null,
        states: {},
        offscreen: false,
      },
      {
        ref: 'e2',
        depth: 0,
        role: 'button',
        name: 'Footer',
        box: null,
        states: {},
        offscreen: true,
      },
    ],
    offset: 0,
    truncated: false,
    nextOffset: null,
    totalNodes: 2,
    capped: false,
  };
  const scrolledSnap: Snapshot = {
    ...baseSnap,
    snapshotId: 's2',
    nodes: [
      { ref: 'e1', depth: 0, role: 'button', name: 'Save', box: null, states: {}, offscreen: true },
      {
        ref: 'e2',
        depth: 0,
        role: 'button',
        name: 'Footer',
        box: null,
        states: {},
        offscreen: false,
      },
    ],
  };

  // Pure viewport churn ignored by default; surfaced when includeViewportChurn: true.
  const quietDiff = diffSnapshots(baseSnap, scrolledSnap);
  assert.equal(quietDiff.changed.length, 0);
  assert.equal(quietDiff.added.length, 0);
  assert.equal(quietDiff.removed.length, 0);
  assert.equal(quietDiff.baselineSnapshotId, 's1');
  assert.equal(quietDiff.snapshotId, 's2');

  const verboseDiff = diffSnapshots(baseSnap, scrolledSnap, { includeViewportChurn: true });
  assert.equal(verboseDiff.changed.length, 2);

  // ARIA dialogOpened in ClickEffectSnapshot upgrades observedChange from focus-only/none to dialog.
  const dummyCtx = {
    summary: {
      tabId: 't1',
      url: 'https://app.test/',
      navigated: false,
      dialog: null,
      newTabs: [],
      tabClosed: false,
    },
    pending: false,
  } as any;
  assert.equal(
    classifyClickObservedChange(
      dummyCtx,
      {
        mutated: false,
        stateChanged: false,
        focusChanged: true,
        urlChanged: false,
        dialogOpened: true,
      },
      false,
    ),
    'dialog',
  );

  // Full end-to-end snapshotId, explicit `since`, unnamed ARIA dialog body text, and excludeDisabled.
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  let phase = 1;
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: phase === 1 ? ['b1', 'd1'] : ['b1', 'd1', 'dlg'],
      },
      {
        nodeId: 'b1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: phase === 1 ? 'Submit' : 'Submitted' },
        backendDOMNodeId: 10,
      },
      {
        nodeId: 'd1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Locked Field' },
        properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }],
        backendDOMNodeId: 11,
      },
      ...(phase === 2
        ? ([
            {
              nodeId: 'dlg',
              parentId: 'root',
              ignored: false,
              role: { type: 'role', value: 'dialog' },
              name: { type: 'computedString', value: '' },
              childIds: ['dlg-txt', 'dlg-ok'],
              backendDOMNodeId: 12,
            },
            {
              nodeId: 'dlg-txt',
              parentId: 'dlg',
              ignored: false,
              role: { type: 'role', value: 'StaticText' },
              name: { type: 'computedString', value: 'Confirm approval of order #42?' },
              backendDOMNodeId: 13,
            },
            {
              nodeId: 'dlg-ok',
              parentId: 'dlg',
              ignored: false,
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'OK' },
              backendDOMNodeId: 14,
            },
          ] as Protocol.Accessibility.AXNode[])
        : []),
    ],
  }));

  const s1Res = await f.tool('browser_snapshot', { tabId, excludeDisabled: true });
  assert.equal(s1Res.isError, undefined);
  const s1 = reported(s1Res);
  assert.equal(s1.snapshotId, 's1');
  assert.equal(
    (s1.nodes as Array<{ name: string }>).some((n) => n.name === 'Locked Field'),
    false,
    'excludeDisabled should omit disabled textbox',
  );

  phase = 2;
  const s2Res = await f.tool('browser_snapshot', { tabId, excludeDisabled: true });
  assert.equal(reported(s2Res).snapshotId, 's2');
  assert.match(replyText(s2Res), /Confirm approval of order #42\?/);
  assert.match(replyText(s2Res), /button "OK"/);

  const diffSinceS1 = await f.tool('browser_snapshot', {
    tabId,
    since: 's1',
    excludeDisabled: true,
  });
  assert.equal(reported(diffSinceS1).diff.baselineSnapshotId, 's1');
  assert.ok(
    (reported(diffSinceS1).diff.added as Array<{ name: string }>).some((n) =>
      n.name.includes('Confirm approval of order #42?'),
    ),
  );

  // Unknown since baseline falls back to full snapshot with sinceExpired: true.
  const expiredRes = await f.tool('browser_snapshot', {
    tabId,
    since: 's999',
    excludeDisabled: true,
  });
  assert.equal(reported(expiredRes).sinceExpired, true);
  assert.match(replyText(expiredRes), /"since" snapshot baseline expired/);
});

test('browser_read batch-reads element states with password masking and per-ref stale reporting', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Amount' },
        backendDOMNodeId: 101,
      },
      {
        nodeId: '2',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Password' },
        backendDOMNodeId: 102,
      },
    ],
  }));
  const snap = reported(await f.tool('browser_snapshot', { tabId }));
  const amountRef = snap.nodes[0].ref as string;
  const passRef = snap.nodes[1].ref as string;

  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: { type: 'object', objectId: `obj-${params?.backendNodeId}` },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    if (params.objectId === 'obj-101') {
      return {
        result: {
          type: 'object',
          value: {
            tag: 'input',
            visible: true,
            enabled: true,
            disabled: false,
            readonly: false,
            value: '1000',
          },
        },
      };
    }
    return {
      result: {
        type: 'object',
        value: {
          tag: 'input',
          visible: true,
          enabled: true,
          disabled: false,
          readonly: false,
          value: '••••',
        },
      },
    };
  });

  const readRes = await f.tool('browser_read', {
    tabId,
    refs: [amountRef, passRef, 'e9999'],
  });
  assert.equal(readRes.isError, undefined);
  const items = reported(readRes).items as Array<Record<string, unknown>>;
  assert.equal(items.length, 3);
  assert.equal(items[0]?.found, true);
  assert.equal(items[0]?.value, '1000');
  assert.equal(items[1]?.found, true);
  assert.equal(items[1]?.value, '••••');
  assert.equal(items[2]?.found, false);
  assert.equal(items[2]?.reason, 'stale');
  assert.match(replyText(readRes), /value="1000"/);
  assert.match(replyText(readRes), /<not found: stale>/);
});

test('browser_tabs filter, browser_close_tab guard, and reloadIfSameDocument generation check + beforeAction guard', async (t) => {
  const guardedActions: string[] = [];
  const f = await agentFixture(t, {
    beforeAction: (ctx) => {
      guardedActions.push(ctx.action);
    },
  });
  let reloads = 0;
  let bumpGenerationOnNavigate = false;
  f.chrome.handle('Page.reload', (_params, ctx) => {
    reloads++;
    const sid = ctx.sessionId;
    const targetTab = f.browser.tabs.find((item) => item.session.id === sid);
    if (targetTab) {
      setTimeout(() => {
        f.chrome.emit(
          'Page.frameNavigated',
          {
            type: 'Navigation',
            frame: {
              id: targetTab.mainFrame.id,
              loaderId: `ld-reload-${reloads}`,
              url: targetTab.mainFrame.url,
              domainAndRegistry: 'erp.test',
              securityOrigin: 'https://erp.test',
              mimeType: 'text/html',
              secureContextType: 'Secure',
              crossOriginIsolatedContextType: 'NotIsolated',
              gatedAPIFeatures: [],
            },
          },
          sid,
        );
        f.chrome.emit('Page.loadEventFired', { timestamp: 2 }, sid);
      }, 5);
    }
  });
  f.chrome.handle('Page.navigate', (params, ctx) => {
    const sid = ctx.sessionId;
    const targetTab = f.browser.tabs.find((item) => item.session.id === sid);
    if (targetTab) {
      targetTab.mainFrame.url = String(params.url);
      setTimeout(() => {
        if (bumpGenerationOnNavigate) {
          f.chrome.emit(
            'Page.frameNavigated',
            {
              type: 'Navigation',
              frame: {
                id: targetTab.mainFrame.id,
                loaderId: 'ld-1',
                url: String(params.url),
                domainAndRegistry: 'erp.test',
                securityOrigin: 'https://erp.test',
                mimeType: 'text/html',
                secureContextType: 'Secure',
                crossOriginIsolatedContextType: 'NotIsolated',
                gatedAPIFeatures: [],
              },
            },
            sid,
          );
        }
        f.chrome.emit('Page.loadEventFired', { timestamp: 1 }, sid);
      }, 5);
      return { frameId: targetTab.mainFrame.id, loaderId: 'ld-1' };
    }
    return { frameId: 'f', loaderId: 'ld-1' };
  });

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  tab.mainFrame.url = 'https://erp.test/app#/orders/1';

  // P1-8a: Same-document hash route where goto does NOT advance generation triggers guardAction('reload') + Page.reload!
  guardedActions.length = 0;
  const navRes = await f.tool('browser_navigate', {
    action: 'goto',
    tabId,
    url: 'https://erp.test/app#/orders/1',
    waitUntil: 'commit',
    reloadIfSameDocument: true,
    expect: { url: '*orders/1*' },
  });
  assert.equal(navRes.isError, undefined);
  assert.equal(reloads, 1);
  assert.deepEqual(guardedActions, ['goto', 'reload']);
  assert.equal(reported(navRes).expectation, 'met');

  // P1-8b: When goto ALREADY performs a real document navigation (generation advances), reloadIfSameDocument does NOT double-reload!
  guardedActions.length = 0;
  bumpGenerationOnNavigate = true;
  const fullNavRes = await f.tool('browser_navigate', {
    action: 'goto',
    tabId,
    url: 'https://erp.test/app#/orders/2',
    waitUntil: 'commit',
    reloadIfSameDocument: true,
  });
  assert.equal(fullNavRes.isError, undefined);
  assert.equal(reloads, 1, 'must not trigger redundant reload when goto already navigated');
  assert.deepEqual(guardedActions, ['goto']);

  // browser_tabs({ filter }) filters by URL/title and reports totalTabs.
  const matchedTabs = reported(await f.tool('browser_tabs', { filter: '*erp.test*' }));
  assert.equal(matchedTabs.tabs.length, 1);
  assert.equal(matchedTabs.totalTabs, 1);
  const missedTabs = reported(await f.tool('browser_tabs', { filter: '*other.example*' }));
  assert.equal(missedTabs.tabs.length, 0);
  assert.equal(missedTabs.totalTabs, 1);

  // browser_close_tab rejects "active", accepts explicit tabId.
  const badClose = await f.tool('browser_close_tab', { tabId: 'active' });
  assert.equal(badClose.isError, true);
  assert.match(String(reported(badClose).message), /not "active"/);
  const goodClose = await f.tool('browser_close_tab', { tabId });
  assert.equal(goodClose.isError, undefined);
  assert.equal(reported(goodClose).closed, tabId);
});

test('browser_act expect: value stability (oscillation, >1000-char, password masking), canceled download failure, and modal subtree scoping', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-expect-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await agentFixture(t, { downloadDir: dlDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['t1', 'outside', 'dlg'],
      },
      {
        nodeId: 't1',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'textbox' },
        name: { type: 'computedString', value: 'Amount' },
        backendDOMNodeId: 201,
      },
      {
        nodeId: 'outside',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'OUTSIDE_TEXT' },
        backendDOMNodeId: 202,
      },
      {
        nodeId: 'dlg',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: 'OTHER_DIALOG' },
        childIds: ['dlg-inside'],
        backendDOMNodeId: 203,
      },
      {
        nodeId: 'dlg-inside',
        parentId: 'dlg',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'INSIDE_MODAL_BODY' },
        backendDOMNodeId: 204,
      },
    ],
  }));
  const snap = reported(await f.tool('browser_snapshot', { tabId }));
  const ref = snap.nodes[0].ref as string;

  // P1-5a: Continuous polling catches value oscillation (a -> b -> a) inside stableMs!
  f.chrome.handle('DOM.resolveNode', () => ({ object: { type: 'object', objectId: 'obj-201' } }));
  let currentVal = '1000';
  let currentIsPassword = false;
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const expected = String(params.arguments?.[0]?.value ?? '');
    const matches = currentVal === expected;
    return {
      result: {
        type: 'object',
        value: {
          connected: true,
          matches,
          isPassword: currentIsPassword,
          length: currentVal.length,
          ...(currentIsPassword ? {} : { preview: currentVal.slice(0, 120) }),
        },
      },
    };
  });

  // Flip to '0' partway through stableMs, then back to '1000' too late to hold 180ms inside 260ms budget.
  const t1 = setTimeout(() => {
    currentVal = '0';
  }, 45);
  const t2 = setTimeout(() => {
    currentVal = '1000';
  }, 150);
  const oscillated = await f.tool('browser_act', {
    tabId,
    timeout: 260,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: '1000', stableMs: 180 },
  });
  clearTimeout(t1);
  clearTimeout(t2);
  assert.equal(oscillated.isError, true);
  const errData = reported(oscillated);
  assert.equal(errData.dispatch, 'sent');
  assert.equal(errData.actionCompleted, true);
  assert.equal(errData.failedPhase, 'expect');
  assert.equal(errData.expectation, 'timeout');
  assert.equal(errData.retryable, false);

  // P1-5b: Long value (>1000 chars) compares FULL value (no truncation) and omits full value dump in receipt.
  const longText = 'X'.repeat(2000);
  currentVal = longText;
  const longOk = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: longText, stableMs: 30 },
  });
  assert.equal(longOk.isError, undefined, JSON.stringify(longOk.content));
  assert.equal(reported(longOk).expectation, 'met');
  assert.equal(reported(longOk).verification.valueLength, 2000);
  assert.equal(reported(longOk).verification.value, undefined);

  // P1-5c: Password value is never echoed in receipt OR timeout error!
  currentIsPassword = true;
  currentVal = 'SuperSecretPass!99';
  const pwOk = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: 'SuperSecretPass!99', stableMs: 30 },
  });
  assert.equal(pwOk.isError, undefined);
  assert.equal(reported(pwOk).verification.valueMasked, true);
  assert.doesNotMatch(JSON.stringify(pwOk), /SuperSecretPass/);

  const pwFail = await f.tool('browser_act', {
    tabId,
    timeout: 120,
    steps: [{ action: 'press_key', key: 'Tab' }],
    expect: { ref, value: 'WrongSecretPass!00', stableMs: 30 },
  });
  assert.equal(pwFail.isError, true);
  assert.doesNotMatch(JSON.stringify(pwFail), /SuperSecretPass|WrongSecretPass/);
  currentIsPassword = false;

  // P1-4: expect.modal MUST scope name matching strictly to activeDialog's subtree (reject OUTSIDE_TEXT, accept INSIDE_MODAL_BODY).
  const modalMiss = await f.tool('browser_act', {
    tabId,
    timeout: 180,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'OUTSIDE_TEXT' } },
  });
  assert.equal(modalMiss.isError, true);
  assert.equal(reported(modalMiss).failedPhase, 'expect');
  // P1-7a: Pure wait batch must NOT report dispatch: 'sent'!
  assert.equal(reported(modalMiss).dispatch, undefined);

  const modalHit = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'INSIDE_MODAL_BODY' } },
  });
  assert.equal(modalHit.isError, undefined, JSON.stringify(modalHit.content));
  assert.equal(reported(modalHit).expectation, 'met');
  assert.equal(
    reported(modalHit).dispatch,
    undefined,
    'pure wait batch must not set dispatch=sent',
  );

  // P1-3: Canceled download MUST fail expect.download with failedPhase='expect', expectation='failed', preserving download receipt!
  const tab = f.session.tab(tabId);
  const canceledAct = f.tool('browser_act', {
    tabId,
    timeout: 3000,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { download: true },
  });
  setTimeout(() => {
    f.chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid: 'dl-canceled-1',
      url: 'https://erp.test/abort.csv',
      suggestedFilename: 'abort.csv',
    });
    f.chrome.emit('Browser.downloadProgress', {
      guid: 'dl-canceled-1',
      totalBytes: 100,
      receivedBytes: 10,
      state: 'canceled',
    });
  }, 25);
  const canceledRes = await canceledAct;
  assert.equal(canceledRes.isError, true);
  const canceledData = reported(canceledRes);
  assert.equal(canceledData.failedPhase, 'expect');
  assert.equal(canceledData.expectation, 'failed');
  assert.equal(canceledData.retryable, false);
  assert.equal(canceledData.download.state, 'canceled');
  assert.equal(canceledData.download.guid, 'dl-canceled-1');

  // Completed download with real file hashing + non-mutating cursor succeeds.
  const filePath = join(dlDir, 'report.csv');
  const fileBytes = Buffer.from('id,amount\n1,1000\n', 'utf8');
  await writeFile(filePath, fileBytes);
  const expectedSha = createHash('sha256').update(fileBytes).digest('hex');

  const actWithDl = f.tool('browser_act', {
    tabId,
    timeout: 3000,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { download: { filter: '*.csv' } },
  });
  setTimeout(() => {
    f.chrome.emit('Browser.downloadWillBegin', {
      frameId: tab.mainFrame.id,
      guid: 'dl-guid-1',
      url: 'https://erp.test/export.csv',
      suggestedFilename: 'report.csv',
    });
    void writeFile(join(dlDir, 'dl-guid-1'), fileBytes).then(() => {
      f.chrome.emit('Browser.downloadProgress', {
        guid: 'dl-guid-1',
        totalBytes: fileBytes.byteLength,
        receivedBytes: fileBytes.byteLength,
        state: 'completed',
      });
    });
  }, 30);

  const dlRes = await actWithDl;
  assert.equal(dlRes.isError, undefined, JSON.stringify(dlRes.content));
  const dlData = reported(dlRes);
  assert.equal(dlData.dispatch, 'sent');
  assert.equal(dlData.expectation, 'met');
  assert.equal(dlData.download.sha256, expectedSha);
  assert.equal(dlData.download.sizeBytes, fileBytes.byteLength);
  assert.match(String(dlData.download.file), /^report/);

  // browser_downloads action="get" and action="list" with filter.
  const got = reported(await f.tool('browser_downloads', { action: 'get', id: 'dl-guid-1' }));
  assert.equal(got.download.sha256, expectedSha);
  const filtered = reported(await f.tool('browser_downloads', { action: 'list', filter: '*.csv' }));
  assert.equal(filtered.downloads.length, 2);
  const unmatched = reported(
    await f.tool('browser_downloads', { action: 'list', filter: '*.pdf' }),
  );
  assert.equal(unmatched.downloads.length, 0);
});

test('P1-4 text locator exact/state & P1-7 dialog-interrupted step skips expect', async (t) => {
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // P1-4: text locator with exact: true / state: 'enabled' must NOT degrade to substring text search.
  const seenQuerySpecs: Array<{ spec: unknown; visibleArg: unknown }> = [];
  f.chrome.handle('DOM.getDocument', () => ({
    root: {
      nodeId: 1,
      backendNodeId: 1,
      nodeType: 9,
      nodeName: '#document',
      localName: '',
      nodeValue: '',
    },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const firstArg = params.arguments?.[0]?.value;
    if (firstArg && typeof firstArg === 'object' && 'text' in firstArg) {
      seenQuerySpecs.push({ spec: firstArg, visibleArg: params.arguments?.[1]?.value });
    }
    return { result: { type: 'object', objectId: 'q-arr' } };
  });
  f.chrome.handle('Runtime.getProperties', () => ({ result: [] }));

  const waitExactFail = await f.tool('browser_wait', {
    tabId,
    timeout: 80,
    condition: { target: { text: 'Save', exact: true }, state: 'enabled' },
  });
  assert.equal(waitExactFail.isError, true);
  assert.ok(seenQuerySpecs.length > 0, 'expected element query call for exact/enabled text wait');
  assert.deepEqual(seenQuerySpecs[0]?.spec, {
    text: 'Save',
    exact: true,
    matchVisible: true,
    matchEnabled: true,
  });

  // state: 'attached' must pass visible: false so hidden attached text nodes are not skipped!
  seenQuerySpecs.length = 0;
  const waitAttachedFail = await f.tool('browser_wait', {
    tabId,
    timeout: 80,
    condition: { target: { text: 'HiddenNote' }, state: 'attached' },
  });
  assert.equal(waitAttachedFail.isError, true);
  assert.ok(seenQuerySpecs.length > 0, 'expected element query call for attached text wait');
  assert.equal(seenQuerySpecs[0]?.visibleArg, false);

  // P1-7b: When a step is interrupted by a native JS dialog (pendingSteps=1), expect MUST NOT run.
  const tab = f.session.tab(tabId);
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    f.chrome.emit(
      'Page.javascriptDialogOpening',
      {
        url: tab.url,
        frameId: tab.mainFrame.id,
        message: 'Confirm?',
        type: 'confirm',
        hasBrowserHandler: false,
      },
      tab.session.id,
    );
    return new Promise(() => {}); // hangs until dialog is handled
  });
  let snapshotCalledForExpect = false;
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    snapshotCalledForExpect = true;
    return { nodes: [] };
  });

  const pendingRes = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'press_key', key: 'Enter' }],
    expect: { modal: { name: 'ShouldNotRun' } },
  });
  assert.equal(pendingRes.isError, undefined);
  const pendingData = reported(pendingRes);
  assert.equal(pendingData.pendingSteps, 1);
  assert.equal(pendingData.expectation, undefined);
  assert.equal(pendingData.actionCompleted, undefined);
  assert.equal(snapshotCalledForExpect, false);
});

test('P1-2 & P1-9: scriptDir isolation, post-realpath extension, scriptSha256 audit, and saveAs pre-validation & post-eval failure honesty', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stealthcdp-sandbox-'));
  const scriptDir = join(root, 'scripts');
  const dlDir = join(root, 'downloads');
  const nestedDl = join(scriptDir, 'nested-dl');
  const outsideFile = join(root, 'outside.js');
  await mkdir(scriptDir, { recursive: true });
  await mkdir(dlDir, { recursive: true });
  await mkdir(nestedDl, { recursive: true });
  await writeFile(join(scriptDir, 'extract.js'), 'return { ok: true, input: arg };');
  await writeFile(join(scriptDir, 'notes.txt'), 'not js');
  await writeFile(outsideFile, 'return "escaped";');
  t.after(() => rm(root, { recursive: true, force: true }));

  // P1-2a: scriptDir overlapping downloadDir or stateDir is rejected at startup AND at resolveScriptFile!
  assert.throws(
    () => createBrowserMcpServer({ scriptDir: dlDir, downloadDir: dlDir }),
    /scriptDir must not overlap/,
  );
  assert.throws(
    () => new BrowserSessionManager({ scriptDir, downloadDir: nestedDl }),
    /scriptDir must not overlap/,
  );
  assert.throws(
    () => new BrowserMcpSession({ scriptDir, stateDir: scriptDir }),
    /scriptDir must not overlap/,
  );
  await assert.rejects(() => resolveScriptFile(scriptDir, 'extract.js', [scriptDir]), /overlaps/);

  // Valid read + traversal/extension/missing-dir rejection.
  const extractSource = await resolveScriptFile(scriptDir, 'extract.js');
  assert.match(extractSource, /ok: true/);
  const expectedScriptSha = createHash('sha256').update(extractSource, 'utf8').digest('hex');
  await assert.rejects(() => resolveScriptFile(undefined, 'extract.js'), /scriptDir/);
  await assert.rejects(() => resolveScriptFile(scriptDir, '../outside.js'), /path segments/);
  await assert.rejects(() => resolveScriptFile(scriptDir, 'notes.txt'), /\.js or \.mjs/);
  await assert.rejects(() => resolveScriptFile(scriptDir, outsideFile), /relative/);

  // Symlink escape AND P1-2b post-realpath extension bypass rejection.
  const linkEscape = join(scriptDir, 'escape.js');
  const linkTxt = join(scriptDir, 'disguised.js');
  let symlinkCreated = false;
  try {
    await symlink(outsideFile, linkEscape);
    await symlink(join(scriptDir, 'notes.txt'), linkTxt);
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    await assert.rejects(() => resolveScriptFile(scriptDir, 'escape.js'), /outside scriptDir/);
    await assert.rejects(() => resolveScriptFile(scriptDir, 'disguised.js'), /\.js or \.mjs/);
  }

  // saveEvaluateArtifact: JSON, binary, dedup vs overwrite, traversal & readOnly rejection.
  const first = await saveEvaluateArtifact(
    dlDir,
    false,
    { type: 'json', value: { count: 42 } },
    { name: 'items.json' },
  );
  assert.equal(first.file, 'items.json');
  assert.equal(
    first.sha256,
    createHash('sha256')
      .update(await readFile(first.path))
      .digest('hex'),
  );

  const dup = await saveEvaluateArtifact(
    dlDir,
    false,
    { type: 'json', value: { count: 43 } },
    { name: 'items.json' },
  );
  assert.equal(dup.file, 'items (1).json');

  const overwritten = await saveEvaluateArtifact(
    dlDir,
    false,
    {
      type: 'binary',
      base64: Buffer.from('PDF-BYTES').toString('base64'),
      mediaType: 'application/pdf',
    },
    { name: 'items.json', overwrite: true },
  );
  assert.equal(overwritten.file, 'items.json');
  assert.equal((await readFile(overwritten.path)).toString('utf8'), 'PDF-BYTES');

  await assert.rejects(
    () => saveEvaluateArtifact(dlDir, true, { type: 'json', value: 1 }, { name: 'a.json' }),
    /readOnly/,
  );
  await assert.rejects(
    () => saveEvaluateArtifact(dlDir, false, { type: 'json', value: 1 }, { name: '../a.json' }),
    /plain file name/,
  );

  // P1-2c + P1-9: End-to-end browser_run_script audit hash, pre-eval saveAs validation, and post-eval save failure receipt.
  let observedGuardArgs: Record<string, unknown> | undefined;
  const f = await agentFixture(t, {
    scriptDir,
    downloadDir: dlDir,
    extensions: ['run_script'],
    beforeAction: (ctx) => {
      if (ctx.action === 'evaluate') observedGuardArgs = ctx.args;
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let evalCalls = 0;
  let evalReturn: unknown = { type: 'json', json: JSON.stringify({ ok: true, rows: [1, 2, 3] }) };
  f.chrome.handle('Runtime.evaluate', () => {
    evalCalls++;
    return { result: { type: 'object', value: evalReturn } };
  });

  // P1-9a: Invalid saveAs.name fails BEFORE running the script (0 Runtime.evaluate calls)!
  const badSaveName = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'extract.js',
    saveAs: { name: '../escape.json' },
  });
  assert.equal(badSaveName.isError, true);
  assert.equal(evalCalls, 0, 'invalid saveAs.name must fail before script execution');

  // Happy path verifies scriptSha256 in beforeAction!
  const runRes = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'extract.js',
    arg: { page: 1 },
    saveAs: { name: 'export.json' },
  });
  assert.equal(runRes.isError, undefined, JSON.stringify(runRes.content));
  assert.equal(evalCalls, 1);
  assert.equal(observedGuardArgs?.scriptSha256, expectedScriptSha);
  const saved = reported(runRes);
  assert.equal(saved.saved, true);
  assert.equal(saved.file, 'export.json');
  assert.equal(saved.sizeBytes > 0, true);
  assert.equal(typeof saved.sha256, 'string');

  // P1-9b: Post-execution save failure (script returns undefined) sets failedPhase='save', scriptCompleted=true, retryable=false!
  evalReturn = { type: 'undefined' };
  const saveFailed = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'extract.js',
    saveAs: { name: 'empty.json' },
  });
  assert.equal(saveFailed.isError, true);
  assert.equal(evalCalls, 2);
  const saveErr = reported(saveFailed);
  assert.equal(saveErr.failedPhase, 'save');
  assert.equal(saveErr.scriptCompleted, true);
  assert.equal(saveErr.retryable, false);
});

test('POST /admin/shutdown is idempotent & enforces Bearer auth; CLI subcommands & mismatch upgrade hint work', async (t) => {
  const token = 's'.repeat(40);
  let shutdownCount = 0;
  const service = createBrowserMcpHttpService({
    tokens: { [token]: 'ops' },
    onShutdown: () => {
      shutdownCount++;
    },
  });
  t.after(() => service.close());

  const noAuth = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100' },
    }),
  );
  assert.equal(noAuth.status, 401);
  assert.equal(shutdownCount, 0);

  const wrongMethod = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'GET',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(shutdownCount, 0);

  const okRes1 = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  const okRes2 = await service.fetch(
    new Request('http://127.0.0.1:3100/admin/shutdown', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100', authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(okRes1.status, 202);
  assert.equal(okRes2.status, 202);
  assert.deepEqual(await okRes1.json(), { ok: true, shuttingDown: true, pid: process.pid });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(shutdownCount, 1, 'repeated POST /admin/shutdown must invoke onShutdown once');

  // CLI thin-client `read` and `downloads` subcommands talk to default agent toolset.
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-dl-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  const sock = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { downloadDir: dlDir },
  });
  t.after(async () => {
    await sock.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });
  const conn = { path: sock.path, token, leaseId: 'v030-cli' };
  assert.equal((await runCliSubcommand(['open', '--json'], conn)).exitCode, 0);
  const readOut = await runCliSubcommand(['read', 'e999', '--json'], conn);
  assert.equal(readOut.exitCode, 0, readOut.stderr);
  assert.equal((readOut.data as { items: Array<{ found: boolean }> }).items[0]?.found, false);
  const dlOut = await runCliSubcommand(['downloads', 'list', '--json'], conn);
  assert.equal(dlOut.exitCode, 0, dlOut.stderr);
  assert.deepEqual((dlOut.data as { downloads: unknown[] }).downloads, []);

  // CLI connected to a daemon missing the required tool surfaces an actionable restart hint.
  const restrictedSock = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { extensions: [] },
  });
  t.after(() => restrictedSock.close());
  await assert.rejects(
    () =>
      runCliSubcommand(['net', 'read'], {
        path: restrictedSock.path,
        token,
        leaseId: 'v031-cli-restricted',
      }),
    /stealthcdp daemon stop/,
  );
});

test('P1-6: browser_act watches targeted child iframe AND tracks per-frame loading independently without cross-frame race', async (t) => {
  // 1. Unit verification of concurrent main + child frameStartedLoading where child finishes before main.
  const events = new EventHub<{ method: string; frameId?: string }>();
  const signal = new AbortController().signal;
  const mockTab = {
    id: 'tab',
    url: 'https://fixture.test',
    closed: false,
    crashed: false,
    mainFrame: { id: 'main', generation: 0 },
    framesManager: { changes: new EventHub() },
    session: {
      on: (method: string, listener: (e: { frameId?: string }) => void) =>
        events.on((e) => {
          if (method === e.method) listener(e);
        }),
    },
  } as any;
  const rawSession = new BrowserMcpSession();
  t.after(() => rawSession.dispose());
  const watchFrame = { id: 'child', session: mockTab.session } as any;
  let mainStopped = false;
  const actResult = await rawSession.act(
    mockTab,
    { watchFrame, signal, waitFor: 'auto', timeout: 500 },
    async () => {
      events.emit({ method: 'Page.frameStartedLoading', frameId: 'main' });
      events.emit({ method: 'Page.frameStartedLoading', frameId: 'child' });
      events.emit({ method: 'Page.frameStoppedLoading', frameId: 'child' });
      setTimeout(() => {
        mainStopped = true;
        events.emit({ method: 'Page.frameStoppedLoading', frameId: 'main' });
      }, 90);
    },
  );
  assert.equal(mainStopped, true, 'must wait for main frame to stop loading after child finishes');
  assert.equal(actResult.summary.loading, false);

  // 2. End-to-end child iframe ref watch + expect.modal via MCP.
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const childFrameId = 'child-frame-1';
  f.chrome.emit(
    'Page.frameAttached',
    { frameId: childFrameId, parentFrameId: tab.mainFrame.id },
    tab.session.id,
  );
  f.chrome.emit(
    'Page.frameNavigated',
    {
      type: 'Navigation',
      frame: {
        id: childFrameId,
        parentId: tab.mainFrame.id,
        loaderId: 'child-ld-1',
        url: 'https://erp.test/modal-form',
        domainAndRegistry: 'erp.test',
        securityOrigin: 'https://erp.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
    },
    tab.session.id,
  );
  for (let i = 0; i < 40 && !tab.frames.some((fr) => fr.id === childFrameId); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(
    tab.frames.some((fr) => fr.id === childFrameId),
    'child frame should be attached',
  );

  let modalOpen = false;
  f.chrome.handle('Accessibility.getFullAXTree', (params) => {
    if (params?.frameId === childFrameId) {
      return {
        nodes: [
          {
            nodeId: 'c1',
            ignored: false,
            role: { type: 'role', value: 'button' },
            name: { type: 'computedString', value: 'Apply Filter' },
            backendDOMNodeId: 701,
          },
        ],
      };
    }
    return {
      nodes: [
        {
          nodeId: 'r1',
          ignored: false,
          role: { type: 'role', value: 'RootWebArea' },
          childIds: modalOpen ? ['dlg1'] : [],
        },
        ...(modalOpen
          ? ([
              {
                nodeId: 'dlg1',
                parentId: 'r1',
                ignored: false,
                role: { type: 'role', value: 'dialog' },
                name: { type: 'computedString', value: 'Filter Applied' },
                backendDOMNodeId: 702,
              },
            ] as Protocol.Accessibility.AXNode[])
          : []),
      ],
    };
  });
  const childSnap = reported(
    await f.tool('browser_snapshot', { tabId, frameId: f.session.frameAlias(childFrameId) }),
  );
  const childBtnRef = childSnap.nodes[0].ref as string;

  let watchedStopped = false;
  const { Element } = await import('../../src/dom/element.ts');
  t.mock.method(Element.prototype, 'hover', async () => {
    f.chrome.emit('Page.frameStartedLoading', { frameId: childFrameId }, tab.session.id);
    setTimeout(() => {
      watchedStopped = true;
      modalOpen = true;
      f.chrome.emit('Page.frameStoppedLoading', { frameId: childFrameId }, tab.session.id);
    }, 100);
    return { x: 20, y: 20 };
  });

  const actRes = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'hover', ref: childBtnRef }],
    waitFor: 'auto',
    expect: { modal: { name: 'Filter Applied' } },
  });
  assert.equal(actRes.isError, undefined, JSON.stringify(actRes.content));
  assert.equal(
    watchedStopped,
    true,
    'browser_act must automatically watch targeted child iframe and await frameStoppedLoading',
  );
  assert.equal(reported(actRes).expectation, 'met');
  assert.equal(reported(actRes).activeDialog.name, 'Filter Applied');

  // Direct verifyExpectation check: canceled download throws EnrichedStepError carrying download receipt.
  const armed = { beforeTabIds: new Set(['tab']), beforeDownloadSeq: 0 };
  const fakeSession = {
    tabAlias: () => 't1',
    waitForDownload: async () => ({
      id: 'c1',
      sequence: 1,
      tabId: 't1',
      url: 'https://fixture.test/a.bin',
      suggestedFilename: 'a.bin',
      file: 'a.bin',
      state: 'canceled',
      receivedBytes: 0,
      totalBytes: 10,
      startedAt: Date.now(),
    }),
  } as any;
  await assert.rejects(
    () =>
      verifyExpectation(fakeSession, mockTab, { download: true }, armed, { timeout: 200, signal }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /state="canceled"/);
      return true;
    },
  );
});

test('round-2 P1-1: inspect mode lazily connects to external browser without creating tabs or setting download behavior', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-inspect-connect-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  const chrome = await ScriptedChrome.start();
  let setDownloadCalls = 0;
  chrome.handle('Browser.setDownloadBehavior', () => {
    setDownloadCalls++;
  });
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'r1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['b1'],
      },
      {
        nodeId: 'b1',
        parentId: 'r1',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Inspect Me' },
        backendDOMNodeId: 501,
      },
    ],
  }));

  const browser = await chrome.connect();
  if (!browser.tabs.length) await browser.defaultContext.newTab('about:blank', { timeout: 1000 });
  const initialTabs = browser.tabs.length;

  let connectCalls = 0;
  let launchCalls = 0;
  t.mock.method(Browser, 'connect', async () => {
    connectCalls++;
    return browser;
  });
  t.mock.method(Browser, 'launch', async () => {
    launchCalls++;
    throw new Error('inspect mode must not launch Chrome');
  });

  // 1. Cold-start browser_tabs connects lazily to external browser and lists existing tabs without creating new ones.
  const manager1 = new BrowserSessionManager({
    readOnly: true,
    downloadDir: dlDir,
    connect: { endpoint: 'http://127.0.0.1:9222' },
    exposeExistingTabs: true,
  });
  const lease1 = manager1.create('alice');
  const server1 = createBrowserMcpServer(
    {},
    { manager: manager1, principal: 'alice', leaseId: lease1.id },
  );
  const client1 = new Client(
    { name: 'inspect-cold-1', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a1, b1] = InMemoryTransport.createLinkedPair();
  await server1.connect(b1);
  await client1.connect(a1);
  t.after(async () => {
    await client1.close().catch(() => {});
    await server1.close().catch(() => {});
    await manager1.close().catch(() => {});
  });

  const tabsReply = (await client1.callTool({
    name: 'browser_tabs',
    arguments: {},
  })) as CallToolResult;
  assert.equal(tabsReply.isError, undefined, JSON.stringify(tabsReply.content));
  assert.equal(connectCalls, 1);
  assert.equal(launchCalls, 0);
  assert.equal(
    setDownloadCalls,
    0,
    'read-only inspect must never call Browser.setDownloadBehavior',
  );
  assert.equal(reported(tabsReply).connected, true);
  assert.equal(reported(tabsReply).tabs.length, initialTabs);
  assert.equal(browser.tabs.length, initialTabs, 'must not create extra tabs');

  // 2. Cold-start browser_snapshot directly on a fresh inspect+connect server connects lazily and reads the page.
  const manager2 = new BrowserSessionManager({
    toolset: 'inspect',
    connect: { endpoint: 'http://127.0.0.1:9222' },
    exposeExistingTabs: true,
  });
  const lease2 = manager2.create('bob');
  const server2 = createBrowserMcpServer(
    {},
    { manager: manager2, principal: 'bob', leaseId: lease2.id },
  );
  const client2 = new Client(
    { name: 'inspect-cold-2', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a2, b2] = InMemoryTransport.createLinkedPair();
  await server2.connect(b2);
  await client2.connect(a2);
  t.after(async () => {
    await client2.close().catch(() => {});
    await server2.close().catch(() => {});
    await manager2.close().catch(() => {});
  });

  const snapReply = (await client2.callTool({
    name: 'browser_snapshot',
    arguments: {},
  })) as CallToolResult;
  assert.equal(snapReply.isError, undefined, JSON.stringify(snapReply.content));
  assert.match(replyText(snapReply), /Inspect Me/);
  assert.equal(setDownloadCalls, 0);

  // 3. inspect WITHOUT connect does NOT launch Chrome on browser_tabs, and reports inspect-accurate message on empty tabs.
  const localInspect = createBrowserMcpServer({ toolset: 'inspect' });
  const localClient = new Client(
    { name: 'inspect-local', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  const [a3, b3] = InMemoryTransport.createLinkedPair();
  await localInspect.connect(b3);
  await localClient.connect(a3);
  t.after(async () => {
    await localClient.close().catch(() => {});
    await localInspect.close().catch(() => {});
    await browser.close().catch(() => {});
    await chrome.close().catch(() => {});
  });

  const localTabs = (await localClient.callTool({
    name: 'browser_tabs',
    arguments: {},
  })) as CallToolResult;
  assert.equal(localTabs.isError, undefined);
  assert.equal(reported(localTabs).connected, false);
  assert.equal(launchCalls, 0);

  const emptySnap = (await localClient.callTool({
    name: 'browser_snapshot',
    arguments: {},
  })) as CallToolResult;
  assert.equal(emptySnap.isError, true);
  assert.match(String(reported(emptySnap).message), /read-only inspect mode/);
  assert.doesNotMatch(String(reported(emptySnap).message), /browser_navigate/);
});

test('round-2 P1-2: pure wait batch postWait timeout omits dispatch:sent with zero input events', async (t) => {
  const f = await agentFixture(t);
  let keyEvents = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keyEvents++;
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const waitTimeout = await f.tool('browser_act', {
    tabId,
    steps: [{ action: 'wait', ms: 5 }],
    waitFor: 'load',
    timeout: 90,
  });
  assert.equal(waitTimeout.isError, true);
  const err = reported(waitTimeout);
  assert.equal(err.error, 'TimeoutError');
  assert.equal(err.failedPhase, 'wait');
  assert.equal(err.failedStepAction, 'wait');
  assert.equal(err.actionCompleted, true);
  assert.equal(err.completedSteps, 1);
  assert.equal(err.dispatch, undefined, 'pure wait batch must never report dispatch="sent"');
  assert.equal(keyEvents, 0);
});

test('round-2 P2-1 & polish: per-dialog text budget, expect.modal scoped fallback beyond 12 lines, screenshot annotations, and Blob.size pre-check', async (t) => {
  // 1. Per-dialog text budget: 12 text lines in dialog 0 must NOT starve dialog 1!
  const axNodes: Protocol.Accessibility.AXNode[] = [];
  for (let i = 0; i < 2; i++) {
    const nodeId = `d${i}`;
    const count = i === 0 ? 12 : 2;
    const childIds = Array.from({ length: count }, (_, j) => `${nodeId}-${j}`);
    axNodes.push({
      nodeId,
      role: { type: 'role', value: 'dialog' },
      name: { type: 'computedString', value: `dialog ${i}` },
      ignored: false,
      childIds,
    });
    for (const id of childIds) {
      axNodes.push({
        nodeId: id,
        parentId: nodeId,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: id },
        ignored: false,
      });
    }
  }
  const picked = selectNodes(axNodes, { interactiveOnly: true }).selected.map((s) =>
    String(s.node.name?.value ?? ''),
  );
  assert.equal(picked.filter((n) => n.startsWith('d0-')).length, 12);
  assert.equal(picked.filter((n) => n.startsWith('d1-')).length, 2);

  // 2. expect.modal bounded scoped-root fallback matches text beyond the 12-line interactive display cap.
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-r2-polish-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const f = await agentFixture(t, { downloadDir: dlDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const longDialogChildren = Array.from({ length: 15 }, (_, idx) => `line-${idx + 1}`);
  f.chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['dlg'],
      },
      {
        nodeId: 'dlg',
        parentId: 'root',
        ignored: false,
        role: { type: 'role', value: 'dialog' },
        name: { type: 'computedString', value: '' },
        backendDOMNodeId: 900,
        childIds: longDialogChildren,
      },
      ...longDialogChildren.map(
        (id, idx) =>
          ({
            nodeId: id,
            parentId: 'dlg',
            ignored: false,
            role: { type: 'role', value: 'StaticText' },
            name: {
              type: 'computedString',
              value: idx === 14 ? 'LINE_15_CONFIRM_ORDER' : `Paragraph line ${idx + 1}`,
            },
            backendDOMNodeId: 901 + idx,
          }) as Protocol.Accessibility.AXNode,
      ),
    ],
  }));

  const modalHit = await f.tool('browser_act', {
    tabId,
    timeout: 600,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'LINE_15_CONFIRM_ORDER' } },
  });
  assert.equal(modalHit.isError, undefined, JSON.stringify(modalHit.content));
  assert.equal(reported(modalHit).expectation, 'met');

  // 3. browser_screenshot annotations reflect write capability when saveAs is exposed vs read-only otherwise.
  const writableTools = (await f.client.listTools()).tools;
  const writableShot = writableTools.find((tool) => tool.name === 'browser_screenshot');
  assert.equal(writableShot?.annotations?.readOnlyHint, false);

  const noDlFixture = await agentFixture(t, { extensions: [] });
  const noDlShot = (await noDlFixture.client.listTools()).tools.find(
    (tool) => tool.name === 'browser_screenshot',
  );
  assert.equal(noDlShot?.annotations?.readOnlyHint, true);

  // 4. evaluateScript checks Blob.size before invoking value.arrayBuffer().
  let evalExpr = '';
  f.chrome.handle('Runtime.evaluate', (params) => {
    evalExpr = String(params.expression ?? '');
    return { result: { type: 'object', value: { type: 'json', json: '{"ok":true}' } } };
  });
  const saveRes = await f.tool('browser_evaluate', {
    tabId,
    script: 'return { ok: true };',
    saveAs: { name: 'probe.json' },
  });
  assert.equal(saveRes.isError, undefined, JSON.stringify(saveRes.content));
  const sizeIdx = evalExpr.indexOf('value.size');
  const bufIdx = evalExpr.indexOf('value.arrayBuffer()');
  assert.ok(sizeIdx > 0 && bufIdx > sizeIdx, 'Blob.size check must precede value.arrayBuffer()');
});

test('round-3 P1-1, P2-1, P2-2: single-capture expect.modal (no cross-snapshot race, un-truncated text) and alertdialog/aria-live/global text budgets', async (t) => {
  // 1. P2-1: alertdialog and aria-live dialogs respect the 12-per-dialog / 48-total budget while standalone alert preserves feedback text.
  const makeDialogTree = (
    role: string,
    lines: number,
    extraProps?: Protocol.Accessibility.AXProperty[],
  ): Protocol.Accessibility.AXNode[] => {
    const ids = Array.from({ length: lines }, (_, i) => `ln-${i}`);
    return [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: ['d0', 'toast'],
      },
      {
        nodeId: 'd0',
        parentId: 'root',
        role: { type: 'role', value: role },
        name: { type: 'computedString', value: 'Modal' },
        ignored: false,
        ...(extraProps ? { properties: extraProps } : {}),
        childIds: ids,
      },
      ...ids.map(
        (id) =>
          ({
            nodeId: id,
            parentId: 'd0',
            role: { type: 'role', value: 'StaticText' },
            name: { type: 'computedString', value: id },
            ignored: false,
          }) as Protocol.Accessibility.AXNode,
      ),
      {
        nodeId: 'toast',
        parentId: 'root',
        role: { type: 'role', value: 'alert' },
        ignored: false,
        childIds: ['toast-txt'],
      },
      {
        nodeId: 'toast-txt',
        parentId: 'toast',
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Saved toast' },
        ignored: false,
      },
    ];
  };

  for (const [label, nodes] of [
    ['dialog', makeDialogTree('dialog', 70)],
    ['alertdialog', makeDialogTree('alertdialog', 70)],
    [
      'aria-live dialog',
      makeDialogTree('dialog', 70, [{ name: 'live', value: { type: 'token', value: 'polite' } }]),
    ],
  ] as const) {
    const picked = selectNodes(nodes, { interactiveOnly: true }).selected;
    const dialogTexts = picked.filter(
      (s) => s.node.role?.value === 'StaticText' && String(s.node.name?.value).startsWith('ln-'),
    );
    const toastTexts = picked.filter((s) => s.node.name?.value === 'Saved toast');
    assert.equal(dialogTexts.length, 12, `${label} must cap StaticText at 12`);
    assert.equal(toastTexts.length, 1, `${label} must keep standalone alert feedback text`);
  }

  // Global cap across 5 dialogs (5 * 12 = 60 -> capped at 48 total).
  const multiDialogNodes: Protocol.Accessibility.AXNode[] = [
    {
      nodeId: 'root',
      role: { type: 'role', value: 'RootWebArea' },
      ignored: false,
      childIds: ['d0', 'd1', 'd2', 'd3', 'd4'],
    },
  ];
  for (let d = 0; d < 5; d++) {
    const childIds = Array.from({ length: 12 }, (_, j) => `d${d}-t${j}`);
    multiDialogNodes.push({
      nodeId: `d${d}`,
      parentId: 'root',
      role: { type: 'role', value: 'alertdialog' },
      name: { type: 'computedString', value: `Dialog ${d}` },
      ignored: false,
      childIds,
    });
    for (const cid of childIds) {
      multiDialogNodes.push({
        nodeId: cid,
        parentId: `d${d}`,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: cid },
        ignored: false,
      });
    }
  }
  const totalKept = selectNodes(multiDialogNodes, { interactiveOnly: true }).selected.filter(
    (s) => s.node.role?.value === 'StaticText',
  ).length;
  assert.equal(totalKept, 48, 'multi-dialog total StaticText must be capped at 48');

  // 2. P1-1 & P2-2: single-capture expect.modal handles dynamic dialog switch, >300-char text, and dialog->region mutation!
  const f = await agentFixture(t);
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const buildDynamicTree = (
    role: string,
    showB: boolean,
    tailText: string,
  ): Protocol.Accessibility.AXNode[] => {
    const ids = Array.from({ length: 15 }, (_, i) => `line-${i}`);
    return [
      {
        nodeId: 'root',
        role: { type: 'role', value: 'RootWebArea' },
        ignored: false,
        childIds: showB ? ['a', 'b'] : ['a'],
      },
      {
        nodeId: 'a',
        parentId: 'root',
        role: { type: 'role', value: role },
        ignored: false,
        name: { type: 'computedString', value: 'Original A' },
        backendDOMNodeId: 101,
        childIds: ids,
      },
      ...ids.map(
        (id, i) =>
          ({
            nodeId: id,
            parentId: 'a',
            role: { type: 'role', value: 'StaticText' },
            ignored: false,
            name: { type: 'computedString', value: i === 14 ? tailText : `paragraph-${i}` },
            backendDOMNodeId: 300 + i,
          }) as Protocol.Accessibility.AXNode,
      ),
      ...(showB
        ? ([
            {
              nodeId: 'b',
              parentId: 'root',
              role: { type: 'role', value: 'dialog' },
              ignored: false,
              name: { type: 'computedString', value: 'Target B' },
              backendDOMNodeId: 102,
              childIds: [],
            },
          ] as Protocol.Accessibility.AXNode[])
        : []),
    ];
  };

  let scenario = 0;
  let axReads = 0;
  f.chrome.handle('Accessibility.getFullAXTree', () => {
    axReads++;
    return {
      nodes: buildDynamicTree(
        axReads > 1 && scenario === 3 ? 'region' : 'dialog',
        axReads > 1 && scenario === 1,
        scenario === 2
          ? `${'x'.repeat(310)}Target B`
          : scenario === 0 || (scenario === 3 && axReads > 1)
            ? 'Target B'
            : 'plain',
      ),
    };
  });

  // Scenario 0: line 15 of dialog A matches in a single AX read.
  scenario = 0;
  axReads = 0;
  const r0 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r0.isError, undefined, JSON.stringify(r0.content));
  assert.equal(reported(r0).expectation, 'met');
  assert.equal(reported(r0).activeDialog.name, 'Original A');
  assert.equal(axReads, 1);

  // Scenario 1: dialog B becomes active on poll 2 -> MUST return B (not A!).
  scenario = 1;
  axReads = 0;
  const r1 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r1.isError, undefined, JSON.stringify(r1.content));
  assert.equal(reported(r1).expectation, 'met');
  assert.equal(reported(r1).activeDialog.name, 'Target B');
  assert.equal(axReads, 2);

  // Scenario 2: target text beyond char 310 in a single StaticText node matches in 1 AX read!
  scenario = 2;
  axReads = 0;
  const r2 = await f.tool('browser_act', {
    tabId,
    timeout: 500,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r2.isError, undefined, JSON.stringify(r2.content));
  assert.equal(reported(r2).expectation, 'met');
  assert.equal(reported(r2).activeDialog.name, 'Original A');
  assert.equal(axReads, 1);

  // Scenario 3: dialog A turns into a plain region with target text -> MUST time out (never falsely return A!).
  scenario = 3;
  axReads = 0;
  const r3 = await f.tool('browser_act', {
    tabId,
    timeout: 220,
    steps: [{ action: 'wait', ms: 1 }],
    expect: { modal: { name: 'Target B' } },
  });
  assert.equal(r3.isError, true);
  assert.equal(reported(r3).error, 'TimeoutError');
  assert.equal(reported(r3).failedPhase, 'expect');
});

test('round-4 P1: findActiveModal re-validates subframe generation and preserves timeout during frameViewportClip', async (t) => {
  for (const scenario of [
    'stable',
    'navigate-during-clip',
    'timeout-during-clip',
    'timeout-during-scroll-probe',
  ] as const) {
    const chrome = await ScriptedChrome.start();
    const manager = new BrowserSessionManager({
      connect: { endpoint: chrome.endpoint },
      exposeExistingTabs: true,
    });
    const { id } = manager.create('r4');
    const server = createBrowserMcpServer({}, { manager, principal: 'r4', leaseId: id });
    const client = new Client(
      { name: `r4-${scenario}`, version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await manager.close().catch(() => {});
      await chrome.close().catch(() => {});
    });
    await server.connect(b);
    await client.connect(a);

    const session = manager.session('r4', id);
    await session.getBrowser(new AbortController().signal);
    const tab = session.tabs()[0]!;
    const tabId = session.tabAlias(tab.id);
    const frameId = 'child-r4';
    chrome.emit('Page.frameAttached', { frameId, parentFrameId: tab.mainFrame.id }, tab.session.id);
    const navChild = (path: string) =>
      chrome.commitNavigation(tab.session.id!, `https://fixture.test/${path}`, {
        frameId,
        parentId: tab.mainFrame.id,
      });
    navChild('first');
    await tab.session.send('Page.getFrameTree');
    const frame = tab.frames.find((fr) => fr.id === frameId)!;
    const frameAlias = session.frameAlias(frame.id);
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Page.getLayoutMetrics', () => layoutMetrics);
    chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    chrome.handle('DOM.getBoxModel', () => ({
      model: {
        content: [5, 5, 605, 5, 605, 405, 5, 405],
        padding: [5, 5, 605, 5, 605, 405, 5, 405],
        border: [5, 5, 605, 5, 605, 405, 5, 405],
        margin: [5, 5, 605, 5, 605, 405, 5, 405],
        width: 600,
        height: 400,
      },
    }));

    const originalGen = frame.generation;
    let ownerCalls = 0;
    chrome.handle('DOM.getFrameOwner', async () => {
      ownerCalls++;
      if (scenario === 'navigate-during-clip' && ownerCalls === 2) navChild('second');
      if (scenario === 'timeout-during-clip' && ownerCalls === 2) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return { backendNodeId: 151 };
    });
    if (scenario === 'timeout-during-scroll-probe') {
      chrome.handle('Page.createIsolatedWorld', async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { executionContextId: 1 };
      });
    }
    chrome.handle('Accessibility.getFullAXTree', (params) => ({
      nodes:
        params?.frameId === frameId && frame.generation === originalGen
          ? [
              {
                nodeId: 'dlg',
                role: { type: 'role', value: 'dialog' },
                ignored: false,
                name: { type: 'computedString', value: 'First document only' },
                backendDOMNodeId: 202,
                childIds: [],
              },
            ]
          : [],
    }));

    const res = (await client.callTool({
      name: 'browser_act',
      arguments: {
        tabId,
        steps: [{ action: 'wait', ms: 1 }],
        expect: { modal: { frameId: frameAlias, name: 'First document only' } },
        timeout: 240,
      },
    })) as CallToolResult;

    if (scenario === 'stable') {
      assert.equal(res.isError, undefined, JSON.stringify(res.content));
      assert.equal(reported(res).expectation, 'met');
      assert.equal(reported(res).activeDialog.name, 'First document only');
      session.element(tabId, reported(res).activeDialog.ref as string).assertValid();
    } else {
      assert.equal(res.isError, true, `${scenario} must time out instead of returning stale ref`);
      assert.equal(reported(res).error, 'TimeoutError');
      assert.equal(reported(res).failedPhase, 'expect');
    }
  }
});
