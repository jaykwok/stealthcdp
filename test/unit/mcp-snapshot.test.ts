import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { Protocol } from 'devtools-protocol';
import { expect } from '../fixtures/expect.ts';
import { layoutMetrics, makeAxButton, makeLayoutSnapshot } from '../fixtures/mcp-scripted.ts';
import { Browser } from '../../src/browser/browser.ts';
import { Element } from '../../src/dom/element.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { buildAgentMcpInstructions } from '../../src/mcp/agent-tools.ts';
import { prepareBatch } from '../../src/mcp/ops/index.ts';
import { BrowserScheduler } from '../../src/mcp/scheduler.ts';
import { createBrowserMcpServer } from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/mcp/session.ts';
import { buildSingleStepSchema } from '../../src/mcp/steps/index.ts';
import { decodePng, encodePng, MAX_PIXELS } from '../../src/mcp/png.ts';
import {
  MAX_INLINE_SCREENSHOT_BYTES,
  parseImageDimensions,
  resolveScreenshotOptions,
} from '../../src/mcp/screenshot.ts';
import { drawMarks, markedScreenshot } from '../../src/mcp/marks.ts';
import { parseDOMSnapshot } from '../../src/dom/snapshot.ts';
import {
  diffSnapshots,
  extractDocumentLayout,
  frameGeometry,
  renderSnapshot,
} from '../../src/mcp/snapshot/index.ts';

function pixels(width: number, height: number) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37 + (i >> 7)) & 255;
  return { width, height, data };
}
/** A PNG built by hand, with one filter type per row, in RGB. */
function rgbPng(width: number, rows: Array<{ filter: number; bytes: number[] }>) {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(rows.length, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.from(rows.flatMap((row) => [row.filter, ...row.bytes]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('PNG encoding round-trips RGBA pixels', () => {
  for (const [width, height] of [
    [1, 1],
    [7, 3],
    [64, 40],
  ] as const) {
    const image = pixels(width, height);
    const decoded = decodePng(encodePng(image));
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(Buffer.from(decoded.data).equals(Buffer.from(image.data))).toBe(true);
  }
});

test('PNG decoding undoes every filter type and fills alpha for RGB', () => {
  // Two pixels per row; each filtered row decodes to the same values as the row above plus one.
  const png = rgbPng(2, [
    { filter: 0, bytes: [10, 20, 30, 40, 50, 60] },
    { filter: 2, bytes: [1, 1, 1, 1, 1, 1] },
    { filter: 1, bytes: [12, 22, 32, 30, 30, 30] },
    { filter: 3, bytes: [7, 12, 17, 1, 1, 1] },
    { filter: 4, bytes: [1, 1, 1, 31, 31, 31] },
  ]);
  const { data } = decodePng(png);
  const row = (y: number) => [...data.subarray(y * 8, y * 8 + 8)];
  expect(row(0)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
  expect(row(1)).toEqual([11, 21, 31, 255, 41, 51, 61, 255]);
  expect(row(2)).toEqual([12, 22, 32, 255, 42, 52, 62, 255]);
  // Average: floor((left + up) / 2) + x; for the first pixel left is 0.
  expect(row(3)).toEqual([13, 23, 33, 255, 28, 38, 48, 255]);
  // Paeth picks up for both pixels: 0 + 13 - 0 is nearest 13, 14 + 28 - 13 is nearest 28.
  expect(row(4)).toEqual([14, 24, 34, 255, 59, 69, 79, 255]);
});

test('PNG decoding refuses unsupported, damaged and oversized images', () => {
  expect(() => decodePng(Buffer.from('not a png'))).toThrow('Not a PNG image');
  const good = encodePng(pixels(2, 2));
  const damaged = Buffer.from(good);
  damaged[20]! ^= 1;
  expect(() => decodePng(damaged)).toThrow('fails its CRC');
  const sixteen = rgbPng(1, [{ filter: 0, bytes: [1, 2, 3] }]);
  sixteen[24] = 16;
  sixteen.writeUInt32BE(crc32(sixteen.subarray(12, 29)), 29);
  expect(() => decodePng(sixteen)).toThrow('Only 8-bit');
  const huge = Buffer.from(good);
  huge.writeUInt32BE(8192, 16);
  huge.writeUInt32BE(MAX_PIXELS / 8192 + 1, 20);
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
  expect(() => decodePng(huge)).toThrow('exceeds');
});

test('marks outline a box and draw its label on a tag above it', () => {
  const image = { width: 60, height: 40, data: new Uint8Array(60 * 40 * 4) };
  drawMarks(image, [{ label: 'e18', box: { x: 10, y: 20, width: 30, height: 15 } }], 1);
  const at = (x: number, y: number) => [
    ...image.data.subarray((y * 60 + x) * 4, (y * 60 + x) * 4 + 4),
  ];
  const red = [220, 38, 38, 255];
  const border = [15, 23, 42, 255];
  expect(at(10, 20)).toEqual(red);
  expect(at(39, 34)).toEqual(red);
  expect(at(25, 27)).toEqual([0, 0, 0, 0]);
  // The 5x7 tag at scale=1 is 7 * 2 + 2 * (1 border + 1 pad) = 18 pixels high, directly above the box (y=2..20).
  expect(at(10, 2)).toEqual(border);
  expect(at(11, 3)).toEqual(red);
  expect(at(10, 1)).toEqual([0, 0, 0, 0]);
  // Lowercase "e" has its top curve on row 2 (y = 2 + 2 + 2*2 = 8), column 1 (x = 10 + 2 + 1*2 = 14).
  expect(at(14, 8)).toEqual([255, 255, 255, 255]);
});

test('marks collision avoidance separates overlapping badges on tightly stacked boxes', () => {
  const image = { width: 120, height: 80, data: new Uint8Array(120 * 80 * 4) };
  // Two identical-position/stacked boxes whose default above-box badges would collide completely.
  drawMarks(
    image,
    [
      { label: 'e1', box: { x: 10, y: 24, width: 40, height: 18 } },
      { label: 'e2', box: { x: 10, y: 24, width: 40, height: 18 } },
    ],
    1,
  );
  const countColor = ([r, g, b]: [number, number, number]) => {
    let n = 0;
    for (let i = 0; i < image.data.length; i += 4) {
      if (image.data[i] === r && image.data[i + 1] === g && image.data[i + 2] === b) n++;
    }
    return n;
  };
  assert.ok(
    countColor([220, 38, 38]) > 150,
    'first badge red fill must remain visible after second badge placement',
  );
  assert.ok(
    countColor([37, 99, 235]) > 150,
    'second badge blue fill must be placed without colliding over the first badge',
  );
});

test('layout boxes move by the frame origin and the document scroll', () => {
  const capture = {
    strings: ['main', 'child'],
    documents: [
      {
        frameId: 0,
        nodes: { backendNodeId: [1, 2] },
        layout: {
          nodeIndex: [0, 1],
          bounds: [
            [0, 0, 800, 2000],
            [100, 900, 50, 20],
          ],
        },
        scrollOffsetX: 0,
        scrollOffsetY: 800,
      },
      {
        frameId: 1,
        nodes: { backendNodeId: [5] },
        layout: { nodeIndex: [0], bounds: [[10, 30, 5, 5]] },
        scrollOffsetY: 20,
      },
    ],
  } as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse;
  const parsed = parseDOMSnapshot(capture);
  const boxesFor = (
    frameId: string,
    origin: { x: number; y: number },
    scroll?: { x: number; y: number },
  ) =>
    extractDocumentLayout(parsed, parsed.documentByFrameId(frameId), origin, scroll, false).boxes;
  expect(boxesFor('main', { x: 0, y: 0 }).get(2)).toEqual({
    x: 100,
    y: 100,
    width: 50,
    height: 20,
  });
  expect(boxesFor('main', { x: 0, y: 0 }, { x: 0, y: 850 }).get(2)!.y).toBe(50);
  expect(boxesFor('child', { x: 200, y: 300 }).get(5)).toEqual({
    x: 210,
    y: 310,
    width: 5,
    height: 5,
  });
  expect(boxesFor('other', { x: 0, y: 0 }).size).toBe(0);
});

const frameTemplate = {
  loaderId: 'loader',
  url: 'https://child.test/',
  domainAndRegistry: '',
  securityOrigin: 'https://child.test',
  mimeType: 'text/html',
  secureContextType: 'Secure',
  crossOriginIsolatedContextType: 'NotIsolated',
  gatedAPIFeatures: [],
} satisfies Omit<Protocol.Page.Frame, 'id'>;

/** A page with a button scrolled 300 px into view and an iframe holding a link. */
function scriptPage(chrome: ScriptedChrome, mainId: () => string) {
  chrome.handle('Page.getLayoutMetrics', () => ({
    cssVisualViewport: {
      pageX: 0,
      pageY: 300,
      clientWidth: 800,
      clientHeight: 600,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssLayoutViewport: { pageX: 0, pageY: 300, clientWidth: 800, clientHeight: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 3000 },
    layoutViewport: { pageX: 0, pageY: 300, clientWidth: 1600, clientHeight: 1200 },
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [mainId(), 'child'],
        documents: [
          {
            frameId: 0,
            nodes: { backendNodeId: [1, 2, 3] },
            layout: {
              nodeIndex: [0, 1, 2],
              bounds: [
                [0, 0, 800, 3000],
                [40, 400, 100, 30],
                [20, 2000, 50, 20],
              ],
            },
            scrollOffsetY: 300,
          },
          {
            frameId: 1,
            nodes: { backendNodeId: [9] },
            layout: { nodeIndex: [0], bounds: [[5, 15, 60, 10]] },
          },
        ],
      }) as unknown as Protocol.DOMSnapshot.CaptureSnapshotResponse,
  );
  chrome.handle('DOM.getFrameOwner', () => ({ backendNodeId: 8 }));
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      content: [300, 200, 500, 200, 500, 400, 300, 400],
      padding: [],
      border: [],
      margin: [],
      width: 200,
      height: 200,
    },
  }));
  chrome.handle(
    'Accessibility.getFullAXTree',
    (params) =>
      ({
        nodes:
          params?.frameId === 'child'
            ? [
                {
                  nodeId: 'c',
                  ignored: false,
                  role: { type: 'role', value: 'link' },
                  name: { type: 'computedString', value: 'More' },
                  backendDOMNodeId: 9,
                },
              ]
            : [
                {
                  nodeId: 'r',
                  ignored: false,
                  role: { type: 'role', value: 'RootWebArea' },
                  name: { type: 'computedString', value: 'Page' },
                  backendDOMNodeId: 1,
                  childIds: ['b', 'f'],
                },
                {
                  nodeId: 'b',
                  parentId: 'r',
                  ignored: false,
                  role: { type: 'role', value: 'button' },
                  name: { type: 'computedString', value: 'Send' },
                  backendDOMNodeId: 2,
                },
                {
                  nodeId: 'f',
                  parentId: 'r',
                  ignored: false,
                  role: { type: 'role', value: 'link' },
                  name: { type: 'computedString', value: 'Footer' },
                  backendDOMNodeId: 3,
                },
              ],
      }) as Protocol.Accessibility.GetFullAXTreeResponse,
  );
}

async function scriptedSession() {
  const chrome = await ScriptedChrome.start();
  const browser = await chrome.connect();
  const tab = browser.tabs[0]!;
  scriptPage(chrome, () => tab.mainFrame.id);
  const received = tab.session.waitFor('Page.frameNavigated');
  chrome.emit(
    'Page.frameNavigated',
    { frame: { ...frameTemplate, id: 'child', parentId: tab.mainFrame.id }, type: 'Navigation' },
    tab.session.id,
  );
  await received;
  const session = new BrowserMcpSession({
    acquire: async () => ({ browser, scheduler: new BrowserScheduler(), release: async () => {} }),
  });
  await session.run(new AbortController().signal, async () => {}, true);
  return {
    chrome,
    browser,
    tab,
    session,
    async [Symbol.asyncDispose]() {
      await session.dispose();
      await browser.close();
      await chrome.close();
    },
  };
}

test('snapshot boxes are in tab viewport coordinates, for the main frame and an iframe', async () => {
  await using f = await scriptedSession();
  const main = await f.session.snapshot(f.tab.id, { limit: 50 }, {});
  expect(main.viewport).toEqual({ width: 800, height: 600 });
  expect(main.nodes.map((n) => [n.name, n.box])).toEqual([
    ['Page', { x: 0, y: -300, width: 800, height: 3000 }],
    ['Send', { x: 40, y: 100, width: 100, height: 30 }],
    ['Footer', { x: 20, y: 1700, width: 50, height: 20 }],
  ]);
  const text = renderSnapshot(main);
  expect(text).toContain('- button "Send" [');
  expect(text).toMatch(/- button "Send" \[e\d+\] @40,100 100x30\n/);
  expect(text).toMatch(/- link "Footer" \[e\d+\] @20,1700 50x20 offscreen/);

  const visible = await f.session.snapshot(f.tab.id, { limit: 50, viewportOnly: true }, {});
  expect(visible.nodes.map((n) => n.name)).toEqual(['Page', 'Send']);
  expect(visible.totalNodes).toBe(2);

  const child = await f.session.snapshot(f.tab.id, { limit: 50, frameId: 'child' }, {});
  // The iframe content box starts at 300,200; the child document is not scrolled.
  expect(child.nodes[0]!.box).toEqual({ x: 305, y: 215, width: 60, height: 10 });
  const owner = f.chrome.commands.find((c) => c.method === 'DOM.getFrameOwner')!;
  expect(owner.params).toEqual({ frameId: 'child' });
  expect(owner.sessionId).toBe(f.tab.session.id);
});

test('a frame geometry failure leaves boxes empty unless viewportOnly needs them', async () => {
  await using f = await scriptedSession();
  f.chrome.handle('DOMSnapshot.captureSnapshot', () => {
    throw new Error('DOMSnapshot unavailable');
  });
  const snapshot = await f.session.snapshot(f.tab.id, { limit: 50 }, {});
  expect(snapshot.viewport).toBeNull();
  expect(snapshot.nodes.every((n) => n.box === null)).toBe(true);
  expect(renderSnapshot(snapshot)).not.toContain('@');
  await expect(f.session.snapshot(f.tab.id, { limit: 50, viewportOnly: true }, {})).rejects.toThrow(
    'DOMSnapshot unavailable',
  );
  await expect(frameGeometry(f.tab.mainFrame, {})).rejects.toThrow('DOMSnapshot unavailable');
});

test('a marked screenshot labels the visible refs at device pixel positions', async () => {
  await using f = await scriptedSession();
  // Device scale factor 2: the capture is twice the CSS viewport.
  const shot = encodePng({ width: 1600, height: 1200, data: new Uint8Array(1600 * 1200 * 4) });
  f.chrome.handle('Page.captureScreenshot', () => ({ data: shot.toString('base64') }));
  const { image: png, legend } = await markedScreenshot(
    f.session,
    f.tab.id,
    'interactive',
    undefined,
    new AbortController().signal,
  );
  expect(legend).toEqual([
    {
      ref: expect.stringMatching(/^e\d+$/),
      role: 'button',
      name: 'Send',
      box: { x: 40, y: 100, width: 100, height: 30 },
    },
  ]);
  const image = decodePng(png);
  const at = (x: number, y: number) => [
    ...image.data.subarray((y * 1600 + x) * 4, (y * 1600 + x) * 4 + 4),
  ];
  // The outline is at the box corners in device pixels.
  expect(at(80, 200)).toEqual([220, 38, 38, 255]);
  expect(at(80 + 199, 200 + 59)).toEqual([220, 38, 38, 255]);
  expect(at(120, 230)).toEqual([0, 0, 0, 0]);
});

test('diffSnapshots formats old->new values instead of repeating the old value', () => {
  const base = {
    url: 'https://example.test/',
    title: 'Form',
    nodes: [
      {
        ref: 'e1',
        role: 'textbox',
        name: 'Email',
        value: 'old@example.test',
        depth: 0,
        states: {},
      },
    ],
    total: 1,
    offset: 0,
    truncated: false,
    text: '',
  };
  const next = {
    ...base,
    nodes: [{ ...base.nodes[0]!, value: 'new@example.test' }],
  };
  const diff = diffSnapshots(base as any, next as any);
  expect(diff.changed[0]?.changes).toContain('value:"old@example.test"->"new@example.test"');
});

test('marks screenshots enforce PNG, reject oversized PNG without JPEG fallback, and validate REF_FRAME_EXAMPLES', async (t) => {
  await using chrome = await ScriptedChrome.start();
  const page = chrome.addPage({ url: 'https://example.test/' });
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(1000, 800, 1));
  chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [makeAxButton('1', 1, 'Go')] }));
  chrome.handle('DOMSnapshot.captureSnapshot', () => makeLayoutSnapshot([page], [[1]]));
  const captureParams: Array<Record<string, unknown>> = [];
  chrome.handle('Page.captureScreenshot', (params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    captureParams.push(p);
    if (p.format === 'png') {
      // > 4.5 MB PNG fails inline return with RangeError instead of silently falling back to JPEG.
      return { data: Buffer.alloc(4_600_000, 0x41).toString('base64') };
    }
    return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') };
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createBrowserMcpServer({
    connect: { endpoint: chrome.endpoint },
    exposeExistingTabs: true,
    extensions: ['admin'],
  });
  const client = new Client({ name: 'shot-meta-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const openRes = await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open' },
  });
  assert.equal(openRes.isError, undefined, JSON.stringify(openRes.content));

  // 1. marks + jpeg is rejected cleanly instead of returning image/png.
  const badMarks = await client.callTool({
    name: 'browser_screenshot',
    arguments: { marks: 'interactive', format: 'jpeg', quality: 70 },
  });
  assert.equal(badMarks.isError, true);
  assert.match(
    (badMarks.content as Array<{ text?: string }>)[0]?.text ?? '',
    /\\"marks\\" screenshots only support format: \\"png\\"/,
  );

  // 2. Oversized PNG with explicit format:'png' NEVER silently degrades to JPEG; fails cleanly with RangeError in 1 capture.
  captureParams.length = 0;
  const oversizedPng = await client.callTool({
    name: 'browser_screenshot',
    arguments: { format: 'png', maxWidth: 400 },
  });
  assert.equal(oversizedPng.isError, true);
  assert.equal(captureParams.length, 1, 'must never silently re-shoot as JPEG');
  assert.equal(captureParams[0]!.format, 'png');
  assert.equal((captureParams[0]!.clip as { scale?: number })?.scale, 0.4);
  assert.equal((oversizedPng.structuredContent as { error?: string })?.error, 'RangeError');
  assert.match(
    String((oversizedPng.structuredContent as { message?: string })?.message ?? ''),
    /returnImage: false/,
  );

  // 3. Default preset:'preview' uses JPEG q80 and maxWidth 1280 without triggering oversized PNG path.
  captureParams.length = 0;
  const previewDefault = await client.callTool({
    name: 'browser_screenshot',
    arguments: {},
  });
  assert.equal(previewDefault.isError, undefined, JSON.stringify(previewDefault.content));
  assert.equal(captureParams.length, 1);
  assert.equal(captureParams[0]!.format, 'jpeg');
  assert.equal(captureParams[0]!.quality, 80);

  // 3b. Element screenshot forwards explicit `scale` (e.g. shot --ref e1 --scale 0.5).
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 7 }));
  chrome.handle('DOM.resolveNode', () => ({ object: { objectId: 'obj-1', type: 'object' } }));
  chrome.handle('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: true } }));
  chrome.handle('Runtime.releaseObject', () => {});
  chrome.handle('DOM.getBoxModel', () => ({
    model: {
      border: [10, 10, 90, 10, 90, 40, 10, 40],
      content: [10, 10, 90, 10, 90, 40, 10, 40],
      padding: [10, 10, 90, 10, 90, 40, 10, 40],
      margin: [10, 10, 90, 10, 90, 40, 10, 40],
      width: 80,
      height: 30,
    },
  }));
  const snapRes = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  const ref = (
    (snapRes.structuredContent as { nodes?: Array<{ ref?: string }> } | undefined)?.nodes ?? []
  ).find((n) => n.ref)?.ref;
  assert.ok(ref, 'snapshot must assign a ref to the button');
  captureParams.length = 0;
  const refScaled = await client.callTool({
    name: 'browser_screenshot',
    arguments: { ref, format: 'jpeg', scale: 0.5 },
  });
  assert.equal(refScaled.isError, undefined);
  assert.equal((captureParams[0]?.clip as { scale?: number })?.scale, 0.5);

  // 4. browser_act.timeout schema describes both default and chunked timeout defaults.
  const listed = await client.listTools();
  const actTool = listed.tools.find((item) => item.name === 'browser_act');
  const timeoutDesc =
    (actTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)
      ?.timeout?.description ?? '';
  assert.match(timeoutDesc, /defaults to 10000 \(30000 for multi-step batches or chunked fill\)/);

  // 5. buildAgentMcpInstructions keys "read-only workflow" on effectiveReadOnly, not disabled navigate/act.
  const writableSubset = buildAgentMcpInstructions(
    ['browser_tabs', 'browser_dialog', 'browser_close_tab', 'browser_evaluate'],
    false,
  );
  assert.doesNotMatch(writableSubset, /read-only workflow/);
  const inspectInstructions = buildAgentMcpInstructions(['browser_tabs', 'browser_snapshot'], true);
  assert.match(inspectInstructions, /read-only workflow/);

  // 6. browser_close_tab and browser_admin queue timeout labels reflect their real tool names.
  const tabsBefore = (
    (await client.callTool({ name: 'browser_tabs', arguments: {} })).structuredContent as {
      tabs: Array<{ tabId: string }>;
    }
  ).tabs;
  const blocker = client.callTool({
    name: 'browser_wait',
    arguments: { tabId: tabsBefore[0]!.tabId, ms: 200 },
  });
  const [closeTimedOut, adminTimedOut] = await Promise.all([
    client.callTool({
      name: 'browser_close_tab',
      arguments: { tabId: tabsBefore[0]!.tabId, timeout: 25 },
    }),
    client.callTool({
      name: 'browser_admin',
      arguments: { command: { action: 'close_browser' }, timeout: 25 },
    }),
  ]);
  await blocker;
  assert.equal(closeTimedOut.isError, true);
  assert.match(
    (closeTimedOut.content as Array<{ text?: string }>)[0]?.text ?? '',
    /browser_close_tab/,
  );
  assert.equal(adminTimedOut.isError, true);
  assert.match(
    (adminTimedOut.content as Array<{ text?: string }>)[0]?.text ?? '',
    /browser_admin \(close_browser\)/,
  );

  // 7. All four action-complete REF_FRAME_EXAMPLES in ref+frame errors parse under real schema & prepareBatch.
  const stepSchema = buildSingleStepSchema(true);
  for (const step of [
    { action: 'click', ref: 'e1', frame: { name: 'checkout' } },
    { action: 'fill', ref: 'e1', text: 'hi', frame: { name: 'checkout' } },
    { action: 'select', ref: 'e1', values: ['US'], frame: { name: 'checkout' } },
    { action: 'check', ref: 'e1', checked: true, frame: { name: 'checkout' } },
  ] as const) {
    const prep = prepareBatch([step as never]);
    assert.equal(prep.ok, false);
    const rawContent = (prep.error.content[0] as { text?: string } | undefined)?.text ?? '{}';
    const errMessage = (JSON.parse(rawContent) as { message?: string }).message ?? '';
    const match = errMessage.match(/\(e\.g\. (\{.+?\}) or (\{.+\})\)/);
    assert.ok(match, `expected two JSON examples in error for ${step.action}: ${errMessage}`);
    for (const rawEx of [match[1]!, match[2]!]) {
      const parsed = stepSchema.parse(JSON.parse(rawEx));
      const valid = prepareBatch([parsed]);
      assert.equal(valid.ok, true, `example for ${step.action} must pass prepareBatch`);
    }
  }
  assert.ok(page);
});

test('browser_screenshot supports presets, fullPage+maxWidth, captureBeyondViewport elements, dynamic target, saveAs+returnImage:false, dimensions, and uniform inline cap', async (t) => {
  // 0. Pure header parser unit checks (PNG, JPEG SOF0, WebP VP8/VP8L/VP8X).
  const png4x6 = encodePng({ width: 4, height: 6, data: new Uint8Array(4 * 6 * 4).fill(200) });
  assert.deepEqual(parseImageDimensions(png4x6, 'image/png'), { width: 4, height: 6 });
  const fakeJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03,
    0x20, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  assert.deepEqual(parseImageDimensions(fakeJpeg, 'image/jpeg'), { width: 800, height: 600 });
  const fakeWebpVp8x = Buffer.alloc(30);
  fakeWebpVp8x.write('RIFF', 0, 'ascii');
  fakeWebpVp8x.write('WEBP', 8, 'ascii');
  fakeWebpVp8x.write('VP8X', 12, 'ascii');
  fakeWebpVp8x[24] = 0xff;
  fakeWebpVp8x[25] = 0x04;
  fakeWebpVp8x[26] = 0x00;
  fakeWebpVp8x[27] = 0xcf;
  fakeWebpVp8x[28] = 0x02;
  fakeWebpVp8x[29] = 0x00;
  assert.deepEqual(parseImageDimensions(fakeWebpVp8x, 'image/webp'), { width: 1280, height: 720 });
  assert.equal(parseImageDimensions(Buffer.from('not-an-image'), 'image/png'), undefined);

  // Preset resolution unit checks: preview+png keeps maxWidth 1280 without quality; original disables defaults.
  const previewPng = resolveScreenshotOptions({
    preset: 'preview',
    format: 'png',
    fullPage: false,
    includeFrames: false,
  });
  assert.equal(previewPng.format, 'png');
  assert.equal(previewPng.quality, undefined);
  assert.equal(previewPng.maxWidth, 1280);
  const originalDefault = resolveScreenshotOptions({
    preset: 'original',
    fullPage: false,
    includeFrames: false,
  });
  assert.equal(originalDefault.format, 'png');
  assert.equal(originalDefault.maxWidth, undefined);

  await using chrome = await ScriptedChrome.start();
  const page = chrome.addPage({ url: 'https://example.test/' });
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-shot-v052-'));
  const smallPng = encodePng({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(200) });
  const captureCalls: Array<Record<string, unknown>> = [];
  let nextCaptureBytes: Buffer | undefined;

  let layoutCalls = 0;
  let failNextLayout = false;
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Page.getLayoutMetrics', () => {
    layoutCalls++;
    if (failNextLayout) {
      failNextLayout = false;
      throw new Error('Layout metrics unavailable');
    }
    // Dynamic width: call 1 returns 1600, subsequent call would return 3200 if queried twice.
    const contentW = layoutCalls === 1 ? 1600 : 3200;
    return {
      ...layoutMetrics(800, 600, 1),
      cssContentSize: { x: 0, y: 0, width: contentW, height: 3200 },
      contentSize: { x: 0, y: 0, width: contentW, height: 3200 },
    };
  });
  chrome.handle('Page.captureScreenshot', (params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    captureCalls.push(p);
    if (nextCaptureBytes) {
      const b = nextCaptureBytes;
      nextCaptureBytes = undefined;
      return { data: b.toString('base64') };
    }
    return {
      data: (p.format === 'jpeg' ? fakeJpeg : smallPng).toString('base64'),
    };
  });
  chrome.handle('DOM.describeNode', (params) => {
    const backendNodeId = (params as { backendNodeId?: number }).backendNodeId ?? 77;
    return {
      node: {
        nodeId: backendNodeId,
        backendNodeId,
        nodeType: 1,
        nodeName: 'DIV',
        localName: 'div',
        nodeValue: '',
        attributes: ['id', 'invoice'],
      },
    };
  });
  chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      objectId: `obj-${(params as { backendNodeId?: number }).backendNodeId ?? 77}`,
      type: 'object',
    },
  }));
  chrome.handle('DOM.scrollIntoViewIfNeeded', () => {});
  chrome.handle('DOM.getContentQuads', () => ({
    // Element taller than the 600 px viewport (height 900 px).
    quads: [[10, 20, 310, 20, 310, 920, 10, 920]],
  }));
  chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'arr-1', subtype: 'array' },
  }));
  chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('querySelectorAll')) {
      return {
        result: {
          type: 'object',
          objectId: 'arr-1',
          subtype: 'array',
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  chrome.handle('Runtime.getProperties', () => ({
    result: [
      {
        name: '0',
        value: { type: 'object', objectId: 'obj-77' },
        configurable: true,
        enumerable: true,
      },
    ],
  }));
  chrome.handle('Runtime.releaseObject', () => {});
  chrome.handle('Runtime.releaseObjectGroup', () => {});

  const server = createBrowserMcpServer({
    connect: { endpoint: chrome.endpoint },
    downloadDir: dlDir,
    exposeExistingTabs: true,
  });
  const client = new Client({ name: 'shot-v052', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dlDir, { recursive: true, force: true });
  });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const openRes = await client.callTool({
    name: 'browser_navigate',
    arguments: { action: 'open' },
  });
  assert.equal(openRes.isError, undefined, JSON.stringify(openRes.content));

  // 1. fullPage + maxWidth queries Page.getLayoutMetrics ONCE so clip.width * clip.scale === 800
  // even on dynamic pages, and propagates layout errors instead of silently ignoring maxWidth.
  captureCalls.length = 0;
  layoutCalls = 0;
  const fullScaled = await client.callTool({
    name: 'browser_screenshot',
    arguments: { fullPage: true, maxWidth: 800, format: 'jpeg', quality: 80 },
  });
  assert.equal(fullScaled.isError, undefined, JSON.stringify(fullScaled.content));
  assert.equal(layoutCalls, 1, 'fullPage + maxWidth must use a single Page.getLayoutMetrics call');
  assert.equal(captureCalls.length, 1);
  assert.equal(captureCalls[0]!.captureBeyondViewport, true);
  assert.equal(captureCalls[0]!.format, 'jpeg');
  assert.equal(captureCalls[0]!.quality, 80);
  const fullClip = captureCalls[0]!.clip as { width?: number; scale?: number };
  assert.equal(fullClip.width, 1600);
  assert.equal(fullClip.scale, 0.5);
  assert.equal((fullScaled.structuredContent as { width?: number })?.width, 800);
  assert.equal((fullScaled.structuredContent as { height?: number })?.height, 600);

  captureCalls.length = 0;
  failNextLayout = true;
  const layoutFailed = await client.callTool({
    name: 'browser_screenshot',
    arguments: { maxWidth: 800, format: 'jpeg' },
  });
  assert.equal(
    layoutFailed.isError,
    true,
    'layout query error must not be swallowed when maxWidth is set',
  );
  assert.equal(captureCalls.length, 0);

  // 2. Dynamic target element capture sets captureBeyondViewport: true, returns ref + frameId + dimensions,
  // and supports saveAs + returnImage: false (writes disk file, omits base64 image block).
  captureCalls.length = 0;
  const targetShot = await client.callTool({
    name: 'browser_screenshot',
    arguments: {
      target: { css: '#invoice' },
      format: 'jpeg',
      quality: 85,
      saveAs: 'invoice.jpg',
      returnImage: false,
    },
  });
  assert.equal(targetShot.isError, undefined, JSON.stringify(targetShot.content));
  assert.equal(captureCalls.length, 1);
  assert.equal(captureCalls[0]!.captureBeyondViewport, true);
  assert.equal((captureCalls[0]!.clip as { height?: number })?.height, 900);
  const contentBlocks = targetShot.content as Array<{ type: string }>;
  assert.equal(
    contentBlocks.some((c) => c.type === 'image'),
    false,
    'returnImage:false must omit base64 image block',
  );
  const meta = targetShot.structuredContent as Record<string, unknown>;
  assert.equal(meta.savedAs, 'invoice.jpg');
  assert.equal(meta.returnImage, false);
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.match(String(meta.ref), /^e\d+$/);
  assert.match(String(meta.frameId), /^f\d+$/);
  const savedBytes = await readFile(join(dlDir, 'invoice.jpg'));
  assert.deepEqual(savedBytes, fakeJpeg);

  // 2b. Set-of-Marks also supports saveAs + returnImage: false (writes PNG to disk, returns legend text only).
  chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [makeAxButton('1', 77, 'Pay')] }));
  chrome.handle('DOMSnapshot.captureSnapshot', () => makeLayoutSnapshot([page], [[77]]));
  const marksDiskOnly = await client.callTool({
    name: 'browser_screenshot',
    arguments: { marks: 'interactive', saveAs: 'marks.png', returnImage: false },
  });
  assert.equal(marksDiskOnly.isError, undefined, JSON.stringify(marksDiskOnly.content));
  const marksBlocks = marksDiskOnly.content as Array<{ type: string; text?: string }>;
  assert.equal(
    marksBlocks.some((c) => c.type === 'image'),
    false,
    'marks + returnImage:false must omit base64 image block',
  );
  assert.match(marksBlocks[0]?.text ?? '', /marks/);
  assert.equal((marksDiskOnly.structuredContent as Record<string, unknown>).savedAs, 'marks.png');
  assert.equal((marksDiskOnly.structuredContent as Record<string, unknown>).returnImage, false);
  assert.equal((marksDiskOnly.structuredContent as Record<string, unknown>).width, 4);
  const savedMarks = await readFile(join(dlDir, 'marks.png'));
  assert.equal(savedMarks[0], 0x89); // valid PNG magic byte

  // 2c. 6.4 MB archive succeeds with preset:'original' + saveAs + returnImage:false (bypasses 4.5 MB inline cap),
  // whereas inline (returnImage:true) enforces MAX_INLINE_SCREENSHOT_BYTES uniformly across jpeg & explicit scale.
  const hugeBytes = Buffer.alloc(6_400_000, 0x42);
  smallPng.copy(hugeBytes, 0);
  nextCaptureBytes = hugeBytes;
  const archiveBig = await client.callTool({
    name: 'browser_screenshot',
    arguments: { preset: 'original', saveAs: 'archive.png', returnImage: false },
  });
  assert.equal(archiveBig.isError, undefined, JSON.stringify(archiveBig.content));
  assert.equal((archiveBig.structuredContent as { bytes?: number })?.bytes, 6_400_000);
  assert.equal((archiveBig.structuredContent as { mimeType?: string })?.mimeType, 'image/png');
  assert.equal((await readFile(join(dlDir, 'archive.png'))).byteLength, 6_400_000);

  nextCaptureBytes = Buffer.alloc(MAX_INLINE_SCREENSHOT_BYTES + 1, 0x42);
  const hugeInlineJpeg = await client.callTool({
    name: 'browser_screenshot',
    arguments: { format: 'jpeg', scale: 1 },
  });
  assert.equal(hugeInlineJpeg.isError, true);
  assert.equal((hugeInlineJpeg.structuredContent as { error?: string })?.error, 'RangeError');

  // 3. Invalid combinations fail fast with TypeError.
  for (const [label, args, pattern] of [
    [
      'returnImage:false without saveAs',
      { returnImage: false },
      /"returnImage: false" requires "saveAs"/,
    ],
    ['ref + target', { ref: 'e1', target: { css: '#a' } }, /either "ref" or "target"/],
    ['frame without target', { frame: { name: 'billing' } }, /apply only with "target"/],
    [
      'target + fullPage',
      { target: { css: '#a' }, fullPage: true },
      /"fullPage" with "ref" or "target"/,
    ],
    [
      'target + marks',
      { target: { css: '#a' }, marks: 'interactive' },
      /"marks" cannot be combined/,
    ],
    ['scale + maxWidth', { scale: 0.5, maxWidth: 800 }, /"maxWidth" cannot be combined/],
    ['quality + png', { format: 'png', quality: 80 }, /"quality" applies only/],
    [
      'saveAs extension mismatch',
      { format: 'jpeg', saveAs: 'archive.png' },
      /conflicts with format "jpeg"/,
    ],
    [
      'marks + .jpg extension',
      { marks: 'interactive', saveAs: 'marks.jpg' },
      /conflicts with "marks"/,
    ],
  ] as const) {
    const res = await client.callTool({
      name: 'browser_screenshot',
      arguments: { ...args },
    });
    assert.equal(res.isError, true, `${label} must fail`);
    assert.match(
      String((res.structuredContent as { message?: string } | undefined)?.message ?? ''),
      pattern,
      `${label} error mismatch`,
    );
  }
});

test('Tab.screenshot and Element.screenshot validate maxWidth, clip+fullPage, and clip+maxWidth scaling', async () => {
  await using chrome = await ScriptedChrome.start();
  chrome.addPage({ url: 'https://example.test/' });
  let dpr = 1;
  const capturedClips: Array<Protocol.Page.Viewport | undefined> = [];
  chrome.handle('Page.getLayoutMetrics', () => {
    const base = layoutMetrics(1200, 800, 1200);
    return {
      ...base,
      layoutViewport: { ...base.layoutViewport, clientWidth: 1200 * dpr, clientHeight: 800 * dpr },
    };
  });
  chrome.handle('Page.captureScreenshot', (params) => {
    capturedClips.push((params as { clip?: Protocol.Page.Viewport } | undefined)?.clip);
    return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') };
  });

  await using browser = await Browser.connect({ endpoint: chrome.endpoint });
  const tab = browser.tabs[0]!;
  const cmdCountBefore = chrome.commands.length;

  // Invalid Node API option combinations fail fast before any CDP command.
  await assert.rejects(
    () => tab.screenshot({ maxWidth: 0 }),
    /RangeError|"maxWidth" must be a positive finite number/,
  );
  await assert.rejects(
    () => tab.screenshot({ maxWidth: -100 }),
    /"maxWidth" must be a positive finite number/,
  );
  await assert.rejects(
    () => tab.screenshot({ maxWidth: Number.NaN }),
    /"maxWidth" must be a positive finite number/,
  );
  await assert.rejects(
    () =>
      tab.screenshot({
        fullPage: true,
        clip: { x: 0, y: 0, width: 100, height: 100, scale: 1 },
      }),
    /"fullPage" cannot be combined with "clip"/,
  );
  const el = new Element(tab.mainFrame, 1, 0, tab.session);
  await assert.rejects(
    () => el.screenshot({ maxWidth: 0 }),
    /"maxWidth" must be a positive finite number/,
  );
  await assert.rejects(
    () => el.screenshot({ scale: 0.5, maxWidth: 800 }),
    /"maxWidth" cannot be combined with "scale"/,
  );
  assert.equal(
    chrome.commands.length,
    cmdCountBefore,
    'invalid screenshot options must reject before sending CDP commands',
  );

  // clip + maxWidth caps output physical width at dpr=1, dpr=2, and custom clip.scale > 1.
  await tab.screenshot({
    clip: { x: 10, y: 20, width: 1600, height: 900, scale: 1 },
    maxWidth: 800,
  });
  assert.equal(capturedClips.at(-1)?.scale, 0.5);

  dpr = 2;
  await tab.screenshot({
    clip: { x: 10, y: 20, width: 1600, height: 900, scale: 1 },
    maxWidth: 800,
  });
  assert.equal(capturedClips.at(-1)?.scale, 0.25);

  dpr = 1;
  await tab.screenshot({
    clip: { x: 0, y: 0, width: 600, height: 400, scale: 2 },
    maxWidth: 800,
  });
  assert.ok(Math.abs((capturedClips.at(-1)?.scale ?? 0) - 800 / 600) < 1e-9);
});
