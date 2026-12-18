import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser, Element } from '../../src/index.ts';
import { parseServerArgs } from '../../src/cli/server-args.ts';
import { runCliSubcommand } from '../../src/cli/index.ts';
import {
  AGENT_MCP_TOOLS,
  BrowserSessionManager,
  createBrowserMcpServer,
  INSPECT_MCP_TOOLS,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/mcp/session.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import {
  createAgentFixture,
  createLaunchedMcpFixture,
  layoutMetrics,
  reported,
  textOf as replyText,
} from '../fixtures/mcp-scripted.ts';

const launchedFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(t, options);
const endpointFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options, { preRegisterDefaults: false });
const defaultLayout = layoutMetrics(1280, 720, 2400);

test('dynamic MCP instructions reflect registered tools and stay aligned with tools/list', async (t) => {
  // Default headless server (10 agent tools + browser_evaluate, no browser_handoff)
  const standard = await launchedFixture(t);
  const standardToolObjs = (await standard.client.listTools()).tools;
  const standardTools = standardToolObjs.map((tool) => tool.name);
  const standardInstructions = standard.client.getInstructions() ?? '';
  assert.deepEqual(standardTools, [
    'browser_tabs',
    'browser_snapshot',
    'browser_find',
    'browser_read',
    'browser_wait',
    'browser_screenshot',
    'browser_navigate',
    'browser_act',
    'browser_dialog',
    'browser_close_tab',
    'browser_evaluate',
  ]);
  for (const name of standardTools) assert.match(standardInstructions, new RegExp(name));
  assert.doesNotMatch(standardInstructions, /browser_handoff|browser_admin|browser_capture/);
  assert.match(standardInstructions, /browser_navigate\(action="open", snapshot=true\)/);
  assert.match(standardInstructions, /browser_snapshot/);

  // readOnly server exposes strictly the 6 inspect tools (and only read-only network/console when explicitly requested)
  const readOnly = await launchedFixture(t, { readOnly: true });
  const roToolObjs = (await readOnly.client.listTools()).tools;
  const roTools = roToolObjs.map((tool) => tool.name);
  const roInstructions = readOnly.client.getInstructions() ?? '';
  assert.deepEqual(roTools, [
    'browser_tabs',
    'browser_snapshot',
    'browser_find',
    'browser_read',
    'browser_wait',
    'browser_screenshot',
  ]);
  for (const name of roTools) assert.match(roInstructions, new RegExp(name));
  assert.doesNotMatch(
    roInstructions,
    /browser_navigate|browser_act|browser_dialog|browser_close_tab|browser_evaluate|browser_handoff/,
  );

  const roWithExt = await launchedFixture(t, {
    readOnly: true,
    extensions: ['network', 'console', 'evaluate', 'admin', 'handoff'],
  });
  assert.deepEqual(
    (await roWithExt.client.listTools()).tools.map((tool) => tool.name),
    [
      'browser_tabs',
      'browser_snapshot',
      'browser_find',
      'browser_read',
      'browser_wait',
      'browser_screenshot',
      'browser_network',
      'browser_console',
    ],
  );

  // Trimmed configuration via disabledTools removes tools from both tools/list and instructions
  const core = await launchedFixture(t, {
    disabledTools: [
      'browser_evaluate',
      'browser_find',
      'browser_read',
      'browser_wait',
      'browser_screenshot',
      'browser_dialog',
      'browser_close_tab',
      'browser_handoff',
    ],
  });
  const coreTools = (await core.client.listTools()).tools;
  const coreInstructions = core.client.getInstructions() ?? '';
  assert.deepEqual(
    coreTools.map((tool) => tool.name),
    ['browser_tabs', 'browser_snapshot', 'browser_navigate', 'browser_act'],
  );
  assert.doesNotMatch(
    coreInstructions,
    /browser_evaluate|browser_find|browser_read|browser_wait|browser_screenshot|browser_dialog|browser_close_tab|browser_handoff/,
  );

  // Local handoff enabled -> includes browser_handoff; remoteHandoff without HTTP origin does not register browser_handoff
  const noOriginRemote = await launchedFixture(t, { remoteHandoff: true });
  assert.ok(
    !(await noOriginRemote.client.listTools()).tools.some(
      (tool) => tool.name === 'browser_handoff',
    ),
  );
  const handoff = await launchedFixture(t, { humanInteraction: true });
  const handoffTools = (await handoff.client.listTools()).tools.map((tool) => tool.name);
  const handoffInstructions = handoff.client.getInstructions() ?? '';
  assert.ok(handoffTools.includes('browser_handoff'));
  assert.match(handoffInstructions, /browser_handoff/);

  // Lightweight schema-size efficiency regression guard (ceiling, not brittle exact equality)
  const standardBytes = Buffer.byteLength(JSON.stringify(standardToolObjs), 'utf8');
  const roBytes = Buffer.byteLength(JSON.stringify(roToolObjs), 'utf8');
  const coreBytes = Buffer.byteLength(JSON.stringify(coreTools), 'utf8');
  assert.ok(standardBytes < 40_000, `standard tools schema unexpectedly large: ${standardBytes} B`);
  assert.ok(roBytes < 16_000, `inspect tools schema unexpectedly large: ${roBytes} B`);
  assert.ok(
    coreBytes <= standardBytes * 0.75,
    `trimmed core (${coreBytes} B) should save >=25% vs standard (${standardBytes} B)`,
  );
});

test('default toolset is agent (10 core + slim opt-in extensions); readOnly/inspect are strictly read-only; instructions stay aligned', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stealthcdp-toolset-'));
  const scriptDir = join(root, 'scripts');
  const downloadDir = join(root, 'downloads');
  await mkdir(scriptDir, { recursive: true });
  await mkdir(downloadDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Default agent toolset with extensions: [] exposes ONLY the 10 core tools.
  const coreOnly = await launchedFixture(t, { extensions: [] });
  const coreListed = (await coreOnly.client.listTools()).tools;
  assert.deepEqual(
    coreListed.map((tool) => tool.name),
    [...AGENT_MCP_TOOLS],
  );
  const coreInstructions = coreOnly.client.getInstructions() ?? '';
  assert.match(coreInstructions, /browser_snapshot/);
  assert.doesNotMatch(coreInstructions, /browser_evaluate|browser_devtools|browser_admin/);

  // 2. Default agent toolset WITHOUT explicit extensions omits admin/network/console (opt-in!).
  const defaultAgent = await launchedFixture(t, { downloadDir });
  const defaultNames = (await defaultAgent.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(defaultNames.includes('browser_downloads'));
  assert.ok(defaultNames.includes('browser_evaluate'));
  assert.ok(!defaultNames.includes('browser_admin'), 'browser_admin must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_network'), 'browser_network must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_console'), 'browser_console must be opt-in by default');
  assert.ok(!defaultNames.includes('browser_capture'), 'browser_capture must be opt-in by default');

  // 3. readOnly: true auto-selects inspect (strict 6 read-only tools, no saveAs, no write tools).
  const ro = await launchedFixture(t, { readOnly: true, downloadDir });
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
  const plainInspect = await launchedFixture(t, { toolset: 'inspect', downloadDir });
  assert.deepEqual(
    (await plainInspect.client.listTools()).tools.map((tool) => tool.name),
    [...INSPECT_MCP_TOOLS],
  );
  const strictInspect = await launchedFixture(t, {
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
  const curated = await launchedFixture(t, {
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
  const f = await launchedFixture(t, { extensions: ['admin'] });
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

test('consistency guard: no removed legacy tool names leak into schemas, instructions, or capture errors', async (t) => {
  const f = await launchedFixture(t, {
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
  const inspectNet = await launchedFixture(t, {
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

  const noCapture = await launchedFixture(t, {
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
  const noTabsRead = await launchedFixture(t, { disabledTools: ['browser_tabs', 'browser_read'] });
  const ntrInstructions = noTabsRead.client.getInstructions() ?? '';
  assert.doesNotMatch(ntrInstructions, /browser_tabs|browser_read/);

  const noNavTabs = await launchedFixture(t, {
    disabledTools: ['browser_navigate', 'browser_tabs'],
  });
  assert.doesNotMatch(noNavTabs.client.getInstructions() ?? '', /browser_navigate|browser_tabs/);
  const noTabSnap = await noNavTabs.tool('browser_snapshot', {});
  assert.equal(noTabSnap.isError, true);
  assert.doesNotMatch(String(reported(noTabSnap).message), /browser_navigate|browser_tabs/);

  const inspectTrimmed = await launchedFixture(t, {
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

  const noSnapFind = await launchedFixture(t, {
    disabledTools: ['browser_snapshot', 'browser_find'],
  });
  assert.doesNotMatch(
    JSON.stringify((await noSnapFind.client.listTools()).tools),
    /browser_snapshot|browser_find/,
  );

  // Tool descriptions must match actually enabled host capabilities (scriptDir, downloadDir, single-channel capture).
  const bareAgent = await launchedFixture(t, { extensions: ['evaluate', 'network'] });
  const bareTools = (await bareAgent.client.listTools()).tools;
  const evalDesc = bareTools.find((tool) => tool.name === 'browser_evaluate')?.description ?? '';
  assert.doesNotMatch(evalDesc, /scriptFile|saveAs/);
  const actDesc = bareTools.find((tool) => tool.name === 'browser_act')?.description ?? '';
  assert.doesNotMatch(actDesc, /download/);
  assert.match(actDesc, /dispatched a target command/);
  const netOnlyCap = bareTools.find((tool) => tool.name === 'browser_capture');
  assert.ok(netOnlyCap);
  assert.match(netOnlyCap.description ?? '', /network/);
  assert.doesNotMatch(netOnlyCap.description ?? '', /console/);
  assert.equal(
    'includeRuntime' in
      ((netOnlyCap.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
    false,
  );

  const consoleOnlyCap = await launchedFixture(t, { extensions: ['console'] });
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
  const consoleRuntimeCap = await launchedFixture(t, {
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
  const scriptOnly = await launchedFixture(t, {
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
  const preflight = await launchedFixture(t, { uploadDir, extensions: ['admin'] });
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

  const localOnlyHandoff = await launchedFixture(t, { humanInteraction: true });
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
  const closeFixture = await launchedFixture(t, {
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

test('browser_read batch-reads element states with password masking and per-ref stale reporting', async (t) => {
  const f = await launchedFixture(t);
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
  const f = await launchedFixture(t, {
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

test('inspect mode lazily connects to external browser without creating tabs or setting download behavior', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-inspect-connect-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  const chrome = await ScriptedChrome.start();
  let setDownloadCalls = 0;
  chrome.handle('Browser.setDownloadBehavior', () => {
    setDownloadCalls++;
  });
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Page.getLayoutMetrics', () => defaultLayout);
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

test('background:true tab open preserves frontTab & lastActiveTabId, rejects non-open, and CLI flags merge order-independently', async (t) => {
  const f = await endpointFixture(t);
  f.chrome.handle('Page.bringToFront', () => undefined);

  // Open foreground tab t1 and bring it to front.
  const t1 = reported(await f.tool('browser_navigate', { action: 'open' }));
  const rawT1 = f.session.tab(t1.tabId);
  await rawT1.bringToFront();
  assert.equal(rawT1.browser.frontTab, rawT1);

  // Open background tab t2 -> sends background:true, keeps frontTab === rawT1, keeps lastActiveTabId === t1!
  const t2 = reported(await f.tool('browser_navigate', { action: 'open', background: true }));
  assert.notEqual(t2.tabId, t1.tabId);
  const createCalls = f.chrome.commands.filter((m) => m.method === 'Target.createTarget');
  assert.equal(
    (createCalls.at(-1)?.params as Record<string, unknown> | undefined)?.background,
    true,
  );
  assert.equal(rawT1.browser.frontTab, rawT1, 'background tab open must not clear frontTab');

  // Verify omitted tabId still resolves to foreground t1 (not background t2).
  const resolved = await f.session.resolveTab(undefined);
  assert.equal(f.session.tabAlias(resolved.id), t1.tabId);

  // background on goto is rejected cleanly.
  const badBg = await f.tool('browser_navigate', {
    action: 'goto',
    tabId: t1.tabId,
    url: 'https://example.com',
    background: true,
  });
  assert.equal(badBg.isError, true);
  assert.match(String(reported(badBg).message ?? ''), /only supported with action="open"/);

  // browser_tabs compact vs verbose.
  const compactTabs = reported(await f.tool('browser_tabs'));
  assert.equal(compactTabs.tabs[0].inputPolicy, undefined);
  assert.equal(compactTabs.tabs[0].lastInput, undefined);
  const verboseTabs = reported(await f.tool('browser_tabs', { verbose: true }));
  assert.ok(verboseTabs.tabs[0].inputPolicy);

  // CLI flag merge order independence (--input-mode + --input-activate-tab).
  const orderA = parseServerArgs(['--input-mode', 'human', '--input-activate-tab', 'never']);
  const orderB = parseServerArgs(['--input-activate-tab', 'never', '--input-mode', 'human']);
  assert.deepEqual(orderA.browser.inputPolicy, { mode: 'human', activateTab: 'never' });
  assert.deepEqual(orderB.browser.inputPolicy, { mode: 'human', activateTab: 'never' });
  assert.throws(() => parseServerArgs(['--input-activate-tab', 'always']), TypeError);

  // CLI thin-client end-to-end dispatch over real local socket server for open --background and tabs --verbose.
  const cliToken = 'c'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [cliToken]: f.principal },
    manager: f.manager,
  });
  t.after(() => socketServer.close());
  const existingLeaseId = f.leaseId;
  const conn = { path: socketServer.path, token: cliToken, leaseId: existingLeaseId };
  const cliOpen = await runCliSubcommand(['open', '--background', '--json'], conn);
  assert.equal(cliOpen.exitCode, 0, cliOpen.stderr);
  assert.equal(
    (
      f.chrome.commands.filter((m) => m.method === 'Target.createTarget').at(-1)?.params as
        Record<string, unknown> | undefined
    )?.background,
    true,
  );
  const cliTabsDefault = await runCliSubcommand(['tabs', '--json'], conn);
  assert.equal(cliTabsDefault.exitCode, 0, cliTabsDefault.stderr);
  assert.equal((cliTabsDefault.data as any).tabs[0].inputPolicy, undefined);
  const cliTabsVerbose = await runCliSubcommand(['tabs', '--verbose', '--json'], conn);
  assert.equal(cliTabsVerbose.exitCode, 0, cliTabsVerbose.stderr);
  assert.ok((cliTabsVerbose.data as any).tabs[0].inputPolicy);
});
