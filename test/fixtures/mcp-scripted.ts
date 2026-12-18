import type { TestContext } from 'node:test';
import type { Protocol } from 'devtools-protocol';
import { Client, type CallToolResult } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Browser } from '../../src/browser/browser.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  MCP_PROTOCOL_VERSION,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';

export function reported(res: CallToolResult): Record<string, any> {
  return (res.structuredContent ?? {}) as Record<string, any>;
}

export function textOf(res: CallToolResult): string {
  return res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

export function layoutMetrics(
  width = 1280,
  height = 800,
  contentHeight = 1200,
): Protocol.Page.GetLayoutMetricsResponse {
  return {
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: width, clientHeight: height },
    visualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: width,
      clientHeight: height,
      scale: 1,
      zoom: 1,
    },
    contentSize: { x: 0, y: 0, width, height: contentHeight },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: width, clientHeight: height },
    cssVisualViewport: {
      offsetX: 0,
      offsetY: 0,
      pageX: 0,
      pageY: 0,
      clientWidth: width,
      clientHeight: height,
      scale: 1,
      zoom: 1,
    },
    cssContentSize: { x: 0, y: 0, width, height: contentHeight },
  };
}

export function mockLayoutMetrics(
  chrome: ScriptedChrome,
  width = 1280,
  height = 800,
  contentHeight = 1200,
): void {
  const metrics = layoutMetrics(width, height, contentHeight);
  chrome.handle('Page.getLayoutMetrics', () => metrics);
}

export function mkFrame(
  fields: Pick<Protocol.Page.Frame, 'id' | 'loaderId' | 'url'> &
    Partial<Pick<Protocol.Page.Frame, 'parentId' | 'name'>>,
): Protocol.Page.Frame {
  return {
    domainAndRegistry: 'example.com',
    securityOrigin: fields.url.startsWith('http') ? new URL(fields.url).origin : 'null',
    mimeType: 'text/html',
    secureContextType: 'Secure',
    crossOriginIsolatedContextType: 'NotIsolated',
    gatedAPIFeatures: [],
    ...fields,
  };
}

export function mkNav(
  fields: Pick<Protocol.Page.Frame, 'id' | 'loaderId' | 'url'> &
    Partial<Pick<Protocol.Page.Frame, 'parentId' | 'name'>>,
): Protocol.Page.FrameNavigatedEvent {
  return { frame: mkFrame(fields), type: 'Navigation' };
}

export function mkDomNode(
  fields: Partial<Protocol.DOM.Node> & { backendNodeId?: number; nodeName?: string },
): Protocol.DOM.Node {
  return {
    nodeId: fields.nodeId ?? 1,
    backendNodeId: fields.backendNodeId ?? 1,
    nodeType: fields.nodeType ?? 1,
    nodeName: fields.nodeName ?? 'DIV',
    localName: (fields.nodeName ?? 'div').toLowerCase(),
    nodeValue: '',
    ...fields,
  };
}

export function makeAxNode(
  nodeId: string,
  role: string,
  backendDOMNodeId: number,
  name: string,
): Protocol.Accessibility.AXNode {
  return {
    nodeId,
    ignored: false,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    backendDOMNodeId,
  };
}

export function makeAxButton(
  nodeId: string,
  backendDOMNodeId: number,
  name: string,
): Protocol.Accessibility.AXNode {
  return makeAxNode(nodeId, 'button', backendDOMNodeId, name);
}

export function fakeFrame(
  id: string,
  loaderId: string,
  url: string,
  parentId?: string,
): Protocol.Page.Frame {
  return mkFrame({ id, loaderId, url, ...(parentId ? { parentId } : {}) });
}

export function mockSnapshotSurface(
  chrome: ScriptedChrome,
  getNodes: (frameId?: string) => Protocol.Accessibility.AXNode[],
): void {
  chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
  mockLayoutMetrics(chrome, 1280, 800, 1200);
  chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes: getNodes(typeof params?.frameId === 'string' ? params.frameId : undefined),
  }));
}

export function makeLayoutSnapshot(
  frameIds: readonly string[],
  backendIdsByFrame: readonly (readonly number[])[],
): Protocol.DOMSnapshot.CaptureSnapshotResponse {
  return {
    strings: [...frameIds],
    documents: frameIds.map((_, docIdx) => {
      const backendIds = backendIdsByFrame[docIdx] ?? [];
      return {
        frameId: docIdx,
        nodes: { backendNodeId: [...backendIds] },
        layout: {
          nodeIndex: backendIds.map((_, i) => i),
          bounds: backendIds.map((_, i) => [10, 10 + i * 40, 120, 30]),
        },
      };
    }),
  } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
}

export function mockSimpleDomSurface(
  chrome: ScriptedChrome,
  getNodes: (
    frameId?: string,
  ) => Array<Partial<Protocol.Accessibility.AXNode> & { nodeId: string }>,
  getDomSnapshot?: () => Protocol.DOMSnapshot.CaptureSnapshotResponse,
): void {
  mockLayoutMetrics(chrome);
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    getDomSnapshot ? getDomSnapshot() : { documents: [], strings: [] },
  );
  chrome.handle('Accessibility.getFullAXTree', (params) => ({
    nodes: getNodes((params as { frameId?: string } | undefined)?.frameId).map((n) => ({
      ignored: false,
      ...n,
    })),
  }));
}

export type AgentFixtureOptions = Omit<BrowserSessionManagerOptions, 'connect'> & {
  connect?: Partial<NonNullable<BrowserSessionManagerOptions['connect']>>;
};

/** Connects an MCP agent server directly to `ScriptedChrome` via `connect: { endpoint }`. */
export async function createAgentFixture(
  t: TestContext,
  options: AgentFixtureOptions = {},
  opts: { preRegisterDefaults?: boolean; principal?: string } = {},
) {
  const chrome = await ScriptedChrome.start();
  let manager: BrowserSessionManager | undefined;
  let server: ReturnType<typeof createBrowserMcpServer> | undefined;
  let client: Client | undefined;
  t.after(async () => {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    await manager?.close().catch(() => {});
    await chrome.close().catch(() => {});
  });
  if (opts.preRegisterDefaults !== false) {
    chrome.handle('Browser.setDownloadBehavior', () => undefined);
    chrome.handle('Page.bringToFront', () => undefined);
    chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
    chrome.handle('Runtime.releaseObject', () => undefined);
    chrome.handle('Runtime.releaseObjectGroup', () => undefined);
  }
  const principal = opts.principal ?? 'agent-test';
  manager = new BrowserSessionManager({
    ...options,
    connect: { endpoint: chrome.endpoint, ...options.connect },
  });
  const { id } = manager.create(principal);
  server = createBrowserMcpServer({}, { manager, principal, leaseId: id });
  client = new Client(
    { name: 'mcp-unit-test', version: '1' },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    chrome,
    manager,
    principal,
    leaseId: id,
    session: manager.session(principal, id),
    client,
    server,
    tool: (name: string, args: Record<string, unknown> = {}) =>
      client!.callTool({ name, arguments: args }) as Promise<CallToolResult>,
  };
}

/** Connects an MCP agent server via mocked `Browser.launch` (for tests inspecting `Browser` or launch behavior). */
export async function createLaunchedMcpFixture(
  t: TestContext,
  options: BrowserSessionManagerOptions = {},
  viewport: { width?: number; height?: number; contentHeight?: number } = {},
) {
  const chrome = await ScriptedChrome.start();
  let browser: Browser | undefined;
  let manager: BrowserSessionManager | undefined;
  let server: ReturnType<typeof createBrowserMcpServer> | undefined;
  let client: Client | undefined;
  t.after(async () => {
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    await manager?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await chrome.close().catch(() => {});
  });
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.insertText', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('Runtime.releaseObject', () => {});
  mockLayoutMetrics(
    chrome,
    viewport.width ?? 1280,
    viewport.height ?? 720,
    viewport.contentHeight ?? 2400,
  );
  chrome.handle('Browser.setDownloadBehavior', () => undefined);
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});
  chrome.handle('Log.enable', () => {});
  chrome.handle('Log.disable', () => {});
  browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser!);
  manager = new BrowserSessionManager(options);
  const { id } = manager.create('alice');
  server = createBrowserMcpServer({}, { manager, principal: 'alice', leaseId: id });
  client = new Client(
    { name: 'mcp-launched-test', version: '1' },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return {
    chrome,
    browser,
    manager,
    session: manager.session('alice', id),
    client,
    server,
    tool: (name: string, args: Record<string, unknown> = {}) =>
      client!.callTool({ name, arguments: args }) as Promise<CallToolResult>,
  };
}
