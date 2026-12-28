import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { Element } from '../../src/dom/element.ts';
import { TimeoutError } from '../../src/errors.ts';
import { removeTempFile } from '../../src/fs-utils.ts';
import { poll } from '../../src/utils.ts';
import {
  MAX_ARTIFACT_BYTES,
  MAX_STREAM_ARTIFACT_BYTES,
  resolveScriptFile,
  saveArtifactStream,
  saveEvaluateArtifact,
  STREAM_BINARY_CHUNK_BYTES,
} from '../../src/runtime/scripts.ts';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  type BrowserSessionManagerOptions,
} from '../../src/mcp/server.ts';
import { BrowserMcpSession } from '../../src/runtime/session.ts';
import {
  type AgentFixtureOptions,
  createAgentFixture,
  createLaunchedMcpFixture,
  mkNav,
  mockSimpleDomSurface,
  reported,
  textOf,
  tick,
} from '../fixtures/mcp-scripted.ts';

const launchedFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createLaunchedMcpFixture(t, options);
const bareAgentFixture = (t: TestContext, options: BrowserSessionManagerOptions = {}) =>
  createAgentFixture(t, options, { preRegisterDefaults: false });
const agentFixture = (t: TestContext, options: AgentFixtureOptions = {}) =>
  createAgentFixture(t, options);

test('scriptDir isolation, post-realpath extension, scriptSha256 audit, and saveAs pre-validation & post-eval failure honesty', async (t) => {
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
  const f = await launchedFixture(t, {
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

test('chunked binary saveAs: single execution, multi-chunk streaming, dedup/overwrite, and clean failure/nav/release handling', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await bareAgentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // Build a 7 MiB deterministic binary buffer (3 chunks at 3 MiB each) simulated as a streamed Blob >12 MiB.
  const payload = Buffer.allocUnsafe(7 * 1024 * 1024 + 17);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 19 + 5) & 0xff;
  const expectedSha = createHash('sha256').update(payload).digest('hex');

  let evalCalls = 0;
  let chunkReads = 0;
  let releasedIds: string[] = [];
  let mode: 'ok' | 'mismatch' | 'timeout-chunk2' | 'navigate-chunk2' | 'oversized' = 'ok';
  let lastExpr = '';

  f.chrome.handle('Runtime.evaluate', (params) => {
    evalCalls++;
    lastExpr = String(params?.expression ?? '');
    if (mode === 'oversized') {
      return {
        result: { type: 'object', subtype: 'error' },
        exceptionDetails: {
          exceptionId: 1,
          text: 'Uncaught',
          lineNumber: 0,
          columnNumber: 0,
          exception: {
            type: 'object',
            subtype: 'error',
            description: `RangeError: Binary result exceeds ${MAX_STREAM_ARTIFACT_BYTES} bytes saveAs streaming limit; use browser_downloads for larger files`,
          },
        },
      };
    }
    assert.equal(params?.returnByValue, false, 'saveAs must request RemoteObject handle');
    return {
      result: { type: 'object', objectId: `stream-obj-${evalCalls}` },
    };
  });

  f.chrome.handle('Runtime.releaseObject', (params) => {
    if (typeof params?.objectId === 'string') releasedIds.push(params.objectId);
    return undefined;
  });

  f.chrome.handle('Runtime.callFunctionOn', async (params) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (fn.includes("this.type === 'stream'")) {
      return {
        result: {
          type: 'object',
          value: {
            type: 'stream',
            kind: 'blob',
            size: payload.byteLength,
            mediaType: 'application/pdf',
          },
        },
      };
    }
    chunkReads++;
    const start = Number((params?.arguments as Array<{ value: number }>)[0]?.value ?? 0);
    const end = Number((params?.arguments as Array<{ value: number }>)[1]?.value ?? 0);
    assert.ok(end - start <= STREAM_BINARY_CHUNK_BYTES);
    if (mode === 'mismatch' && chunkReads === 1) {
      return { result: { type: 'string', value: Buffer.from('short').toString('base64') } };
    }
    if (mode === 'timeout-chunk2' && chunkReads === 2) {
      await new Promise((r) => setTimeout(r, 350));
    }
    if (mode === 'navigate-chunk2' && chunkReads === 2) {
      f.session.tab(tabId).mainFrame.invalidate();
    }
    return {
      result: { type: 'string', value: payload.subarray(start, end).toString('base64') },
    };
  });

  // 1. Happy path: 1 Runtime.evaluate call, 3 chunk reads, exact bytes & SHA-256, remote handle released.
  const saved1 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf' },
  });
  assert.equal(saved1.isError, undefined, JSON.stringify(saved1.content));
  assert.equal(evalCalls, 1, 'script must execute exactly once');
  assert.equal(chunkReads, 3);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.deepEqual(releasedIds, ['stream-obj-1']);
  assert.ok(
    lastExpr.includes(`blobSize > ${MAX_STREAM_ARTIFACT_BYTES}`),
    'Blob.size streaming limit check must be present before arrayBuffer()',
  );
  const info1 = reported(saved1);
  assert.equal(info1.saved, true);
  assert.equal(info1.file, 'report.pdf');
  assert.equal(info1.sizeBytes, payload.byteLength);
  assert.equal(info1.sha256, expectedSha);
  assert.equal(info1.mediaType, 'application/pdf');
  assert.equal(
    createHash('sha256')
      .update(await readFile(join(dlDir, 'report.pdf')))
      .digest('hex'),
    expectedSha,
  );

  // 2. Non-overwrite deduplicates cleanly to "report (1).pdf" and overwrite replaces atomically.
  const saved2 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf' },
  });
  assert.equal(saved2.isError, undefined);
  assert.equal(reported(saved2).file, 'report (1).pdf');

  const saved3 = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'report.pdf', overwrite: true },
  });
  assert.equal(saved3.isError, undefined);
  assert.equal(reported(saved3).file, 'report.pdf');

  // 3. Mid-stream chunk size mismatch rejects honestly as save-phase error & leaves zero .tmp files.
  mode = 'mismatch';
  chunkReads = 0;
  releasedIds = [];
  const badChunk = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'corrupt.pdf' },
  });
  assert.equal(badChunk.isError, true);
  assert.equal(reported(badChunk).failedPhase, 'save');
  assert.equal(reported(badChunk).scriptCompleted, true);
  assert.equal(reported(badChunk).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 4. Mid-stream timeout cleans up temp file, releases RemoteObject, and reports failedPhase="save".
  mode = 'timeout-chunk2';
  chunkReads = 0;
  releasedIds = [];
  const timedOut = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'slow.pdf' },
    timeout: 120,
  });
  assert.equal(timedOut.isError, true);
  assert.equal(reported(timedOut).error, 'TimeoutError');
  assert.equal(reported(timedOut).failedPhase, 'save');
  assert.equal(reported(timedOut).scriptCompleted, true);
  assert.equal(reported(timedOut).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 5. Mid-stream frame navigation fails cleanly with zero temp files left behind.
  mode = 'navigate-chunk2';
  chunkReads = 0;
  releasedIds = [];
  const navigated = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob([]);',
    saveAs: { name: 'nav.pdf' },
  });
  assert.equal(navigated.isError, true);
  assert.equal(reported(navigated).error, 'StaleElementError');
  assert.equal(reported(navigated).failedPhase, 'save');
  assert.equal(reported(navigated).scriptCompleted, true);
  assert.equal(reported(navigated).retryable, false);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(releasedIds.includes(`stream-obj-${evalCalls}`));

  // 6. Oversized (>100 MiB) error points callers to browser_downloads.
  mode = 'oversized';
  const tooBig = await f.tool('browser_evaluate', {
    tabId,
    script: 'return hugeBlob;',
    saveAs: { name: 'huge.bin' },
  });
  assert.equal(tooBig.isError, true);
  assert.match(textOf(tooBig), /browser_downloads/);

  // Verify zero leftover .tmp or failed output files on disk (poll briefly so Step 4's
  // async post-timeout handle close + staging temp cleanup settles on slower Windows I/O).
  const files = await poll(
    async () => {
      const entries = (await readdir(dlDir)).sort();
      return entries.some((name) => name.endsWith('.tmp')) ? undefined : entries;
    },
    { timeout: 2000 },
    'staging .tmp cleanup',
  );
  assert.deepEqual(files, ['report (1).pdf', 'report.pdf']);
});

test('saveAs streaming works with world="main" + element ref (zero globalThis writes) and inline small binary skips chunk loop', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-main-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await bareAgentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  f.chrome.handle('Runtime.evaluate', (params) => {
    const expr = String(params?.expression ?? '');
    if (expr.includes('document')) {
      return { result: { type: 'object', objectId: '1.1.1' } };
    }
    return { result: { type: 'object', objectId: 'small-bin-obj' } };
  });
  f.chrome.handle('DOM.describeNode', () => ({
    node: {
      nodeId: 77,
      backendNodeId: 77,
      nodeType: 1,
      nodeName: 'DIV',
      localName: 'div',
      nodeValue: '',
    },
  }));
  f.chrome.handle('DOM.requestNode', () => ({ nodeId: 77 }));
  f.chrome.handle('DOM.resolveNode', () => ({
    object: { type: 'object', objectId: '1.2.3' },
  }));
  f.chrome.handle('Runtime.releaseObject', () => undefined);
  f.chrome.handle('Runtime.releaseObjectGroup', () => undefined);

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const elRef = f.session.addRef(
    new Element(tab.mainFrame, 77, tab.mainFrame.generation, tab.session),
    { role: 'generic', name: 'host' },
  );

  const chunkData = Buffer.from('hello-streamed-main-world-bytes-1234567890');
  const expectedSha = createHash('sha256').update(chunkData).digest('hex');
  let mainCalls = 0;
  let chunkCalls = 0;
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (fn.includes('rawArg')) {
      mainCalls++;
      assert.equal(params?.returnByValue, false, 'main+ref saveAs must return RemoteObject');
      assert.ok(!fn.includes('globalThis['), 'main world must not write to globalThis');
      return { result: { type: 'object', objectId: 'main-stream-res' } };
    }
    if (fn.includes("this.type === 'stream'")) {
      if (params?.objectId === 'small-bin-obj') {
        return {
          result: {
            type: 'object',
            value: {
              type: 'binary',
              base64: Buffer.from('tiny-inline').toString('base64'),
              mediaType: 'text/plain',
            },
          },
        };
      }
      return {
        result: {
          type: 'object',
          value: { type: 'stream', kind: 'buffer', size: chunkData.byteLength, mediaType: '' },
        },
      };
    }
    if (fn.includes('this.data.slice')) {
      chunkCalls++;
      const start = Number((params?.arguments as Array<{ value: number }>)[0]?.value ?? 0);
      const end = Number((params?.arguments as Array<{ value: number }>)[1]?.value ?? 0);
      return {
        result: { type: 'string', value: chunkData.subarray(start, end).toString('base64') },
      };
    }
    if (fn.includes('isConnected')) {
      return { result: { type: 'boolean', value: true } };
    }
    return { result: { type: 'object', objectId: '1.2.9' } };
  });

  // 1. world="main" + ref + saveAs streams via objectGroup without touching globalThis.
  const mainSaved = await f.tool('browser_evaluate', {
    tabId,
    ref: elRef,
    world: 'main',
    script: 'return new Uint8Array([1,2,3]);',
    saveAs: { name: 'main-bin.bin' },
  });
  assert.equal(mainSaved.isError, undefined, JSON.stringify(mainSaved.content));
  assert.equal(mainCalls, 1);
  assert.equal(chunkCalls, 1);
  assert.equal(reported(mainSaved).sha256, expectedSha);
  assert.equal(reported(mainSaved).sizeBytes, chunkData.byteLength);

  // 2. Small inline binary returned inside RemoteObject skips chunk loop completely (0 new chunkCalls).
  const smallSaved = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob(["tiny-inline"]);',
    saveAs: { name: 'tiny.txt' },
  });
  assert.equal(smallSaved.isError, undefined, JSON.stringify(smallSaved.content));
  assert.equal(chunkCalls, 1, 'small inline binary must not enter chunk loop');
  assert.equal(await readFile(join(dlDir, 'tiny.txt'), 'utf8'), 'tiny-inline');
});

test('saveAs streaming handles metadata timeout, pre-commit abort/nav, 12 MiB threshold, mutable ArrayBuffer snapshot, and temp-file ownership', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v032-audit-stream-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }).catch(() => {}));

  const f = await bareAgentFixture(t, { downloadDir: dlDir });
  f.chrome.handle('Browser.setDownloadBehavior', () => undefined);
  f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  const released: string[] = [];
  f.chrome.handle('Runtime.releaseObject', (params) => {
    if (typeof params?.objectId === 'string') released.push(params.objectId);
    return undefined;
  });

  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  const handles = new Map<string, unknown>();
  let nextHandle = 0;
  let sharedMutable: Uint8Array | undefined;
  let failMetaTimeout = false;
  let onLastChunk: (() => void) | undefined;

  f.chrome.handle('Runtime.evaluate', async (params) => {
    const expr = String(params?.expression ?? '');
    const ctx = vm.createContext({
      Blob,
      Uint8Array,
      ArrayBuffer,
      btoa,
      Buffer,
      RangeError,
      TypeError,
      JSON,
      String,
      Number,
      Math,
      setShared: (u: Uint8Array) => {
        sharedMutable = u;
      },
    });
    const val = await vm.runInContext(expr, ctx);
    const id = `vm-h-${++nextHandle}`;
    handles.set(id, val);
    return { result: { type: 'object', objectId: id } };
  });

  f.chrome.handle('Runtime.callFunctionOn', async (params) => {
    const obj = handles.get(String(params?.objectId ?? ''));
    const fnSrc = String(params?.functionDeclaration ?? '');
    if (fnSrc.includes("this.type === 'stream'")) {
      if (failMetaTimeout) {
        await new Promise((r) => setTimeout(r, 300));
      }
      const fn = vm.runInNewContext(`(${fnSrc})`, { Blob, Uint8Array, ArrayBuffer, btoa });
      const res = await fn.call(obj);
      return { result: { type: 'object', value: res } };
    }
    const args = ((params?.arguments as Array<{ value: unknown }>) ?? []).map((a) => a.value);
    const fn = vm.runInNewContext(`(${fnSrc})`, { Blob, Uint8Array, ArrayBuffer, btoa });
    const res = await fn.call(obj, ...args);
    if (sharedMutable && args[0] === 0) {
      sharedMutable.fill(6);
    }
    const totalSize = (obj as { size?: number } | undefined)?.size ?? 0;
    if (onLastChunk && Number(args[1]) === totalSize) {
      onLastChunk();
    }
    return { result: { type: 'string', value: res } };
  });

  // 1. Exact 12 MiB stays inline (0 chunk reads).
  const callsBefore12 = f.chrome.commands.filter(
    (c) => c.method === 'Runtime.callFunctionOn',
  ).length;
  const exact12 = await f.tool('browser_evaluate', {
    tabId,
    script: `const u = new Uint8Array(${MAX_ARTIFACT_BYTES}); u.fill(5); return u;`,
    saveAs: { name: 'exact12.bin' },
  });
  assert.equal(exact12.isError, undefined, JSON.stringify(exact12.content));
  assert.equal(reported(exact12).sizeBytes, MAX_ARTIFACT_BYTES);
  const callsFor12 =
    f.chrome.commands.filter((c) => c.method === 'Runtime.callFunctionOn').length - callsBefore12;
  assert.equal(callsFor12, 1, 'exact 12 MiB must use single unwrap call and 0 chunk calls');

  // 2. P1-3: 12 MiB + 1 B mutable offset Uint8Array mutated after chunk 1 MUST still save immutable all-5 snapshot!
  sharedMutable = undefined;
  const over12 = MAX_ARTIFACT_BYTES + 1;
  const mutableRes = await f.tool('browser_evaluate', {
    tabId,
    script: `const raw = new Uint8Array(${over12} + 16); raw.fill(9); const view = new Uint8Array(raw.buffer, 8, ${over12}); view.fill(5); setShared(view); return view;`,
    saveAs: { name: 'mutable.bin' },
  });
  assert.equal(mutableRes.isError, undefined, JSON.stringify(mutableRes.content));
  assert.equal(reported(mutableRes).sizeBytes, over12);
  const savedBuf = await readFile(join(dlDir, 'mutable.bin'));
  assert.equal(savedBuf[0], 5);
  assert.equal(savedBuf[savedBuf.length - 1], 5, 'tail byte must stay 5 despite page mutation');

  // 3. P1-1: Metadata read timeout after script already ran MUST report failedPhase="save", scriptCompleted=true, retryable=false.
  failMetaTimeout = true;
  const metaErr = await f.tool('browser_evaluate', {
    tabId,
    script: 'return { ok: true };',
    saveAs: { name: 'meta-fail.json' },
    timeout: 80,
  });
  failMetaTimeout = false;
  assert.equal(metaErr.isError, true);
  assert.equal(reported(metaErr).failedPhase, 'save');
  assert.equal(reported(metaErr).scriptCompleted, true);
  assert.equal(reported(metaErr).retryable, false);

  // 4. P1-2: Navigation during final chunk MUST NOT overwrite pre-existing target file!
  const targetPath = join(dlDir, 'protected.bin');
  await writeFile(targetPath, 'original', 'utf8');
  onLastChunk = () => {
    f.session.tab(tabId).mainFrame.invalidate();
  };
  const navAtEnd = await f.tool('browser_evaluate', {
    tabId,
    script: `const u = new Uint8Array(${over12}); u.fill(7); return new Blob([u]);`,
    saveAs: { name: 'protected.bin', overwrite: true },
  });
  onLastChunk = undefined;
  assert.equal(navAtEnd.isError, true);
  assert.equal(reported(navAtEnd).failedPhase, 'save');
  assert.equal(reported(navAtEnd).scriptCompleted, true);
  assert.equal(reported(navAtEnd).retryable, false);
  assert.equal(
    await readFile(targetPath, 'utf8'),
    'original',
    'original file must remain untouched',
  );

  // 5. P1-2 (direct saveArtifactStream): assertCurrent throwing before rename/link preserves existing file and leaves zero temp files.
  let throwOnCommit = false;
  await assert.rejects(
    saveArtifactStream(
      dlDir,
      false,
      { name: 'protected.bin', overwrite: true },
      { size: 4 },
      async (writeChunk) => {
        await writeChunk(Buffer.from('XXXX'));
        throwOnCommit = true;
      },
      MAX_STREAM_ARTIFACT_BYTES,
      () => {
        if (throwOnCommit) throw new Error('aborted before commit');
      },
    ),
    /aborted before commit/,
  );
  assert.equal(await readFile(targetPath, 'utf8'), 'original');
  const leftoverTmps = (await readdir(dlDir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmps, []);
  await f.session.tab(tabId).cdp.send('Browser.getVersion');
  assert.ok(released.length >= 3);
});

test('evaluate & run_script report preflight/exec/save phases and mark exec timeouts non-retryable (including late replies)', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v040-p0-'));
  const scriptDir = join(workDir, 'scripts');
  const dlDir = join(workDir, 'downloads');
  t.after(() => rm(workDir, { recursive: true, force: true }));
  await mkdir(scriptDir, { recursive: true });
  await mkdir(dlDir, { recursive: true });
  await writeFile(join(scriptDir, 'submit.js'), 'return { ok: true };', 'utf8');

  const f = await agentFixture(t, {
    scriptDir,
    downloadDir: dlDir,
    extensions: ['evaluate', 'run_script', 'downloads'],
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  let evalCalls = 0;
  f.chrome.handle('Runtime.evaluate', async () => {
    evalCalls++;
    await new Promise((r) => setTimeout(r, 220));
    return { result: { type: 'object', value: { type: 'json', json: '{"late":true}' } } };
  });

  // 1. Preflight failure (missing scriptFile & invalid saveAs bounds): zero Runtime.evaluate dispatched.
  const missing = await f.tool('browser_run_script', { tabId, scriptFile: 'missing.js' });
  assert.equal(missing.isError, true);
  assert.equal(reported(missing).failedPhase, 'preflight');
  assert.equal(reported(missing).scriptCompleted, false);
  assert.equal(evalCalls, 0);

  const badBounds = await f.tool('browser_evaluate', {
    tabId,
    script: 'return "ok";',
    saveAs: { name: 'out.txt', minBytes: 200, expectedBytes: 100 },
  });
  assert.equal(badBounds.isError, true);
  assert.equal(reported(badBounds).failedPhase, 'preflight');
  assert.equal(reported(badBounds).scriptCompleted, false);
  assert.equal(evalCalls, 0);

  // 2. Execution timeout on browser_evaluate -> failedPhase='exec', retryable=false, scriptCompleted omitted (unknown).
  const evalTimeout = await f.tool('browser_evaluate', {
    tabId,
    script: 'return await fetch("/approve", { method: "POST" });',
    timeout: 60,
  });
  assert.equal(evalTimeout.isError, true);
  assert.equal(reported(evalTimeout).error, 'TimeoutError');
  assert.equal(reported(evalTimeout).failedPhase, 'exec');
  assert.equal(reported(evalTimeout).retryable, false);
  assert.equal(reported(evalTimeout).scriptCompleted, undefined);
  assert.match(String(reported(evalTimeout).hint), /duplicate side effects|inspect/i);
  assert.equal(evalCalls, 1);

  // 3. Execution timeout on browser_run_script -> same non-retryable exec phase; wait for late reply cleanly.
  const scriptTimeout = await f.tool('browser_run_script', {
    tabId,
    scriptFile: 'submit.js',
    timeout: 60,
  });
  assert.equal(scriptTimeout.isError, true);
  assert.equal(reported(scriptTimeout).failedPhase, 'exec');
  assert.equal(reported(scriptTimeout).retryable, false);
  assert.equal(reported(scriptTimeout).scriptCompleted, undefined);
  assert.equal(evalCalls, 2);

  // Wait past late Chrome reply to verify no unhandled rejection or session corruption.
  await tick(260);

  // 4. Downloads wait timeout distinguishes wait_start vs in_progress with explicit non-retrigger hint.
  const waitStart = await f.tool('browser_downloads', {
    action: 'wait',
    tabId,
    timeout: 50,
  });
  assert.equal(waitStart.isError, true);
  assert.equal(reported(waitStart).failedPhase, 'wait_start');
  assert.equal(reported(waitStart).retryable, true);

  const tab = f.session.tab(tabId);
  f.chrome.emit('Browser.downloadWillBegin', {
    frameId: tab.mainFrame.id,
    guid: 'dl-inprog-1',
    url: 'https://example.com/report.pdf',
    suggestedFilename: 'report.pdf',
  });
  await tick(25);
  const waitInProg = await f.tool('browser_downloads', {
    action: 'wait',
    tabId,
    timeout: 60,
  });
  assert.equal(waitInProg.isError, true);
  assert.equal(reported(waitInProg).failedPhase, 'in_progress');
  assert.equal(reported(waitInProg).retryable, true);
  assert.equal(reported(waitInProg).download?.guid, 'dl-inprog-1');
  assert.match(String(reported(waitInProg).hint), /without re-triggering/i);
});

test('saveAs minBytes & expectedBytes guard both inline and streaming paths without clobbering existing files', async (t) => {
  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v040-bounds-'));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const existingPath = join(dlDir, 'report.bin');
  await writeFile(existingPath, 'ORIGINAL-DATA', 'utf8');

  const f = await agentFixture(t, { downloadDir: dlDir, extensions: ['evaluate'] });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));

  // 1. Inline saveAs below minBytes fails in save phase and preserves existing file even with overwrite:true.
  const smallPayload = Buffer.from('tiny', 'utf8');
  f.chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'obj-inline-1' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', () => ({
    result: {
      type: 'object',
      value: {
        type: 'binary',
        base64: smallPayload.toString('base64'),
        mediaType: 'application/pdf',
      },
    },
  }));
  const inlineFail = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob(["tiny"]);',
    saveAs: { name: 'report.bin', overwrite: true, minBytes: 100 },
  });
  assert.equal(inlineFail.isError, true);
  assert.equal(reported(inlineFail).failedPhase, 'save');
  assert.equal(reported(inlineFail).scriptCompleted, true);
  assert.equal(reported(inlineFail).retryable, false);
  assert.equal(await readFile(existingPath, 'utf8'), 'ORIGINAL-DATA');

  // 2. Inline expectedBytes mismatch also fails cleanly; exact match succeeds with mediaType.
  const expectedFail = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob(["tiny"]);',
    saveAs: { name: 'report.bin', overwrite: true, expectedBytes: 5 },
  });
  assert.equal(expectedFail.isError, true);
  assert.equal(reported(expectedFail).failedPhase, 'save');
  assert.equal(await readFile(existingPath, 'utf8'), 'ORIGINAL-DATA');

  const inlineOk = await f.tool('browser_evaluate', {
    tabId,
    script: 'return new Blob(["tiny"]);',
    saveAs: { name: 'exact.bin', minBytes: 4, expectedBytes: 4 },
  });
  assert.equal(inlineOk.isError, undefined, JSON.stringify(inlineOk.content));
  assert.equal(reported(inlineOk).sizeBytes, 4);
  assert.equal(reported(inlineOk).mediaType, 'application/pdf');

  // 3. Streaming (> 12 MiB) failing expectedBytes rejects before committing & cleans up temp files.
  const streamSize = MAX_ARTIFACT_BYTES + 1;
  f.chrome.handle('Runtime.evaluate', () => ({
    result: { type: 'object', objectId: 'obj-stream-1' },
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes("this.type === 'stream'")) {
      return {
        result: {
          type: 'object',
          value: {
            type: 'stream',
            kind: 'blob',
            size: streamSize,
            mediaType: 'application/octet-stream',
          },
        },
      };
    }
    const args = (params as { arguments?: Array<{ value?: number }> }).arguments ?? [];
    const start = args[0]?.value ?? 0;
    const end = args[1]?.value ?? 0;
    const chunk = Buffer.alloc(Math.min(end - start, STREAM_BINARY_CHUNK_BYTES), 0x41);
    return { result: { type: 'string', value: chunk.toString('base64') } };
  });
  const streamFail = await f.tool('browser_evaluate', {
    tabId,
    script: 'return bigBlob;',
    saveAs: { name: 'report.bin', overwrite: true, expectedBytes: streamSize + 10 },
  });
  assert.equal(streamFail.isError, true);
  assert.equal(reported(streamFail).failedPhase, 'save');
  assert.equal(reported(streamFail).scriptCompleted, true);
  assert.equal(await readFile(existingPath, 'utf8'), 'ORIGINAL-DATA');
  assert.equal(
    (await readdir(dlDir)).some((n) => n.endsWith('.tmp')),
    false,
  );
});

test('downloads wait_start/in_progress diagnostics, mainFrame newDocument continuation, and textFile uploadDir gating', async (t) => {
  const downloadDir = await mkdtemp(join(tmpdir(), 'stealthcdp-v040-dl-'));
  t.after(() => rm(downloadDir, { recursive: true, force: true }));

  const f = await agentFixture(t, { downloadDir });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);

  // 1) downloads wait timeout before any download starts -> failedPhase: 'wait_start'.
  const waitStart = await f.tool('browser_downloads', {
    action: 'wait',
    tabId,
    timeout: 80,
  });
  assert.equal(waitStart.isError, true);
  const waitStartData = reported(waitStart);
  assert.equal(waitStartData.failedPhase, 'wait_start');
  assert.equal(waitStartData.retryable, true);
  assert.equal(waitStartData.download, undefined);

  // 2) downloads wait timeout while download is already in_progress -> failedPhase: 'in_progress' + receipt.
  f.chrome.emit('Browser.downloadWillBegin', {
    frameId: tab.mainFrame.id,
    guid: 'dl-slow-1',
    url: 'https://example.com/slow.xlsx',
    suggestedFilename: 'slow.xlsx',
  });
  await tick(15);
  const waitProgress = await f.tool('browser_downloads', {
    action: 'wait',
    tabId,
    timeout: 80,
  });
  assert.equal(waitProgress.isError, true);
  const waitProgressData = reported(waitProgress);
  assert.equal(waitProgressData.failedPhase, 'in_progress');
  assert.equal(waitProgressData.retryable, true);
  assert.equal((waitProgressData.download as { guid: string }).guid, 'dl-slow-1');
  assert.match(String(waitProgressData.hint ?? ''), /without re-triggering/i);

  // 3) mainFrame [click -> navigates, wait({ newDocument: true }), click({ target })] continues cleanly.
  let navFired = false;
  let clickCount = 0;
  mockSimpleDomSurface(f.chrome, () => [
    { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, childIds: ['2'] },
    {
      nodeId: '2',
      backendDOMNodeId: navFired ? 202 : 201,
      role: { type: 'role', value: 'button' },
      name: { type: 'computedString', value: navFired ? 'Confirm' : 'Next' },
    },
  ]);
  f.chrome.handle('DOM.resolveNode', (params) => ({
    object: {
      type: 'object',
      objectId: `btn-${(params as { backendNodeId: number }).backendNodeId}`,
    },
  }));
  f.chrome.handle('DOM.scrollIntoViewIfNeeded', () => undefined);
  f.chrome.handle('DOM.getContentQuads', () => ({
    quads: [[10, 10, 90, 10, 90, 40, 10, 40]],
  }));
  f.chrome.handle('DOM.getNodeForLocation', () => ({
    backendNodeId: navFired ? 202 : 201,
    frameId: tab.mainFrame.id,
  }));
  f.chrome.handle('Runtime.callFunctionOn', (params) => {
    const fn = String((params as { functionDeclaration?: string }).functionDeclaration ?? '');
    if (fn.includes('spec.visible')) {
      return {
        result: {
          type: 'object',
          value: [
            {
              ok: true,
              value: { visible: true, enabled: true, text: navFired ? 'Confirm' : 'Next' },
            },
          ],
        },
      };
    }
    if (fn.includes('w: innerWidth')) {
      return { result: { type: 'object', value: { x: 50, y: 25, w: 1280, h: 800 } } };
    }
    if (fn.includes('valid:') || fn.includes('closedShadowHitCheck')) {
      return {
        result: {
          type: 'object',
          value: {
            valid: true,
            closedShadowHitCheck: false,
            fragmentIndex: 0,
            hitX: 50,
            hitY: 25,
            u: 0.5,
            v: 0.5,
          },
        },
      };
    }
    return { result: { type: 'boolean', value: true } };
  });
  f.chrome.handle('Input.dispatchMouseEvent', (params) => {
    const p = params as { type?: string };
    if (p.type === 'mouseReleased') {
      clickCount++;
      if (clickCount === 1) {
        navFired = true;
        setTimeout(() => {
          f.chrome.emit(
            'Page.frameNavigated',
            mkNav({
              id: tab.mainFrame.id,
              loaderId: 'loader-page-2',
              url: 'https://example.com/step2',
            }),
            tab.session.id,
          );
        }, 15);
      }
    }
  });

  const flowRes = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'click', target: { role: 'button', name: 'Next' } },
      { action: 'wait', newDocument: true },
      { action: 'click', target: { role: 'button', name: 'Confirm' } },
    ],
    timeout: 3000,
  });
  assert.equal(flowRes.isError, undefined, JSON.stringify(flowRes));
  const flowData = reported(flowRes);
  assert.equal(flowData.completedSteps, 3);
  assert.equal(flowData.stoppedEarly, undefined);
  assert.equal(clickCount, 2);

  // 4) Without uploadDir, browser_act omits textFile from schema and rejects textFile with 0 input events.
  const tools = await f.client.listTools();
  const actTool = tools.tools.find((tool) => tool.name === 'browser_act');
  assert.ok(actTool);
  assert.doesNotMatch(JSON.stringify(actTool.inputSchema), /"textFile"/);
  let keyDispatches = 0;
  f.chrome.handle('Input.dispatchKeyEvent', () => {
    keyDispatches++;
  });
  const rejected = await f.tool('browser_act', {
    tabId,
    steps: [
      { action: 'press_key', key: 'Enter' },
      { action: 'fill', target: { role: 'button', name: 'Confirm' }, textFile: 'secret.txt' },
    ],
  });
  assert.equal(rejected.isError, true);
  assert.equal(keyDispatches, 0, 'textFile rejection must dispatch 0 keyboard events');
});

test('browser_evaluate re-verifies DocumentPin and logical frame uniqueness after beforeAction', async (t) => {
  let hookBefore: ((action: string) => Promise<void>) | undefined;
  const f = await agentFixture(t, {
    beforeAction: async (ctx) => {
      await hookBefore?.(ctx.action);
    },
  });
  const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
  const tab = f.session.tab(tabId);
  const emitNav = async (id: string, name: string, loaderId: string) => {
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({ id, parentId: tab.mainFrame.id, name, loaderId, url: `https://oa.test/${loaderId}` }),
      tab.session.id,
    );
    for (let n = 0; n < 50; n++) {
      if (tab.frames.find((fr) => fr.id === id)?.loaderId === loaderId) return;
      await tick(5);
    }
    assert.fail('frame did not commit');
  };
  let evalRuns = 0;
  f.chrome.handle('Runtime.evaluate', () => {
    evalRuns++;
    return { result: { type: 'object', value: { type: 'json', json: '42' } } };
  });

  // Navigation during beforeAction aborts in preflight before any page code runs.
  await emitNav('child-eval-nav', 'approver', 'approved-doc');
  hookBefore = async (action) => {
    if (action === 'evaluate') {
      hookBefore = undefined;
      await emitNav('child-eval-nav', 'approver', 'changed-doc');
    }
  };
  const navRes = await f.tool('browser_evaluate', {
    tabId,
    frame: { url: '*approved-doc' },
    script: 'return 42;',
  });
  assert.equal(navRes.isError, true);
  assert.equal(reported(navRes).failedPhase, 'preflight');
  assert.equal(reported(navRes).scriptCompleted, false);
  assert.equal(evalRuns, 0);

  // Second same-named iframe appearing during beforeAction fails with ActionabilityError in preflight.
  await emitNav('child-uniq', 'dup_slot', 'slot-1');
  hookBefore = async (action) => {
    if (action === 'evaluate') {
      hookBefore = undefined;
      await emitNav('child-uniq-2', 'dup_slot', 'slot-2');
    }
  };
  const ambigRes = await f.tool('browser_evaluate', {
    tabId,
    frame: { name: 'dup_slot' },
    script: 'return 42;',
  });
  assert.equal(ambigRes.isError, true);
  assert.equal(reported(ambigRes).error, 'ActionabilityError');
  assert.equal(reported(ambigRes).failedPhase, 'preflight');
  assert.equal(evalRuns, 0);
});

test('browser_evaluate and browser_run_script enforce pre-dispatch DocumentPin across plain, streaming saveAs, and bound main/isolated element paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scdp-g2-eval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptDir = join(dir, 'scripts');
  const downloadDir = join(dir, 'downloads');
  await mkdir(scriptDir, { recursive: true });
  await mkdir(downloadDir, { recursive: true });
  await writeFile(join(scriptDir, 'probe.js'), 'return 42;', 'utf8');

  const driftChild = async (f: Awaited<ReturnType<typeof agentFixture>>, tab: any, child: any) => {
    f.chrome.emit(
      'Page.navigatedWithinDocument',
      { frameId: child.id, url: 'https://example.org/other', navigationType: 'historyApi' },
      tab.session.id,
    );
    for (let i = 0; i < 60 && !child.url.endsWith('/other'); i++) await tick(5);
    assert.equal(child.url.endsWith('/other'), true);
  };

  // 1. Plain browser_evaluate & browser_run_script: drift during Page.createIsolatedWorld -> preflight, 0 user scripts.
  for (const tool of ['browser_evaluate', 'browser_run_script'] as const) {
    for (const drift of [true, false]) {
      const f = await agentFixture(t, {
        extensions: ['evaluate', 'run_script'],
        scriptDir,
        downloadDir,
      });
      const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab = f.session.tab(tabId);
      f.chrome.emit(
        'Page.frameNavigated',
        mkNav({
          id: 'child-g2',
          parentId: tab.mainFrame.id,
          name: 'workflow',
          loaderId: 'old',
          url: 'https://example.org/old',
        }),
        tab.session.id,
      );
      for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g2'); i++) await tick(5);
      const child = tab.frames.find((fr) => fr.id === 'child-g2')!;
      f.chrome.handle('Page.createIsolatedWorld', async (p) => {
        if (p.frameId === 'child-g2' && drift) await driftChild(f, tab, child);
        return { executionContextId: 12 };
      });
      let userEvalSent = 0;
      f.chrome.handle('Runtime.evaluate', (p) => {
        if (String(p.expression ?? '').includes('return 42;')) userEvalSent++;
        return { result: { type: 'object', value: { type: 'json', json: '42' } } };
      });
      const res = await f.tool(tool, {
        tabId,
        frame: { url: '*/old' },
        world: 'isolated',
        ...(tool === 'browser_evaluate' ? { script: 'return 42;' } : { scriptFile: 'probe.js' }),
      });
      assert.equal(userEvalSent, drift ? 0 : 1);
      if (drift) {
        assert.equal(res.isError, true);
        assert.equal(reported(res).failedPhase, 'preflight');
        assert.equal(reported(res).scriptCompleted, false);
      } else {
        assert.equal(res.isError, undefined);
        assert.equal(reported(res).value, 42);
      }
    }
  }

  // 2. Streaming saveAs (evaluateHandle path): drift during Page.createIsolatedWorld -> preflight, 0 scripts, 0 files.
  {
    const f = await agentFixture(t, { extensions: ['evaluate'], downloadDir });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g2-stream',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g2-stream'); i++) {
      await tick(5);
    }
    const child = tab.frames.find((fr) => fr.id === 'child-g2-stream')!;
    f.chrome.handle('Page.createIsolatedWorld', async (p) => {
      if (p.frameId === 'child-g2-stream') await driftChild(f, tab, child);
      return { executionContextId: 13 };
    });
    let userEvalSent = 0;
    f.chrome.handle('Runtime.evaluate', () => {
      userEvalSent++;
      return { result: { type: 'object', objectId: 'stream-handle' } };
    });
    const res = await f.tool('browser_evaluate', {
      tabId,
      frame: { url: '*/old' },
      world: 'isolated',
      script: 'return new Blob(["abc"]);',
      saveAs: { name: 'should-not-write.bin' },
    });
    assert.equal(res.isError, true);
    assert.equal(reported(res).failedPhase, 'preflight');
    assert.equal(reported(res).scriptCompleted, false);
    assert.equal(userEvalSent, 0);
    assert.deepEqual(await readdir(downloadDir), []);
  }

  // 3. Bound element in main world: complete main-world context resolution, verify drift during
  // DOM.resolveNode aborts in preflight with StaleElementError + objectGroup cleanup, plus happy-path control.
  for (const drift of [true, false]) {
    const f = await agentFixture(t, { extensions: ['evaluate'] });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g2-main',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g2-main'); i++) {
      await tick(5);
    }
    const child = tab.frames.find((fr) => fr.id === 'child-g2-main')!;
    const ref = f.session.addRef(new Element(child, 801, child.generation, child.session));
    let targetGroup: string | undefined;
    let resolvedTargetNode = false;
    let userScriptCalled = 0;
    const releasedGroups: string[] = [];
    f.chrome.handle('DOM.describeNode', () => ({
      node: {
        nodeId: 1,
        backendNodeId: 987,
        nodeType: 9,
        nodeName: '#document',
        localName: '',
        nodeValue: '',
      },
    }));
    f.chrome.handle('DOM.resolveNode', async (p) => {
      if (p?.backendNodeId === 801) {
        resolvedTargetNode = true;
        targetGroup = p.objectGroup;
        if (drift) await driftChild(f, tab, child);
      }
      return { object: { type: 'object', objectId: `1.${p?.executionContextId ?? 3}.7` } };
    });
    f.chrome.handle('Runtime.releaseObjectGroup', (p) => {
      if (p?.objectGroup) releasedGroups.push(p.objectGroup);
    });
    f.chrome.handle('Runtime.evaluate', (p) => {
      if (p?.expression === 'this.document') {
        return { result: { type: 'object', objectId: `1.${p.contextId}.1` } };
      }
      return { result: { type: 'undefined' } };
    });
    f.chrome.handle('Runtime.callFunctionOn', (p) => {
      const fn = String(p?.functionDeclaration ?? '');
      if (fn.includes('this.isConnected') && !fn.includes('return el.id;')) {
        return { result: { type: 'boolean', value: true } };
      }
      if (fn.includes('return el.id;')) {
        userScriptCalled++;
        return { result: { type: 'object', value: { type: 'json', json: '"ok"' } } };
      }
      return { result: { type: 'undefined' } };
    });
    const res = await f.tool('browser_evaluate', {
      tabId,
      ref,
      frame: { url: '*/old' },
      world: 'main',
      script: 'return el.id;',
    });
    assert.equal(resolvedTargetNode, true, 'must reach DOM.resolveNode for target element');
    assert.ok(targetGroup, 'target element resolution must bind an objectGroup');
    assert.ok(
      releasedGroups.includes(targetGroup),
      'exact target objectGroup must be released after main-world evaluation',
    );
    assert.equal(child.url.endsWith('/other'), drift);
    assert.equal(userScriptCalled, drift ? 0 : 1);
    if (drift) {
      assert.equal(res.isError, true);
      assert.equal(reported(res).error, 'StaleElementError');
      assert.equal(reported(res).failedPhase, 'preflight');
      assert.equal(reported(res).scriptCompleted, false);
    } else {
      assert.equal(res.isError, undefined);
      assert.equal(reported(res).value, 'ok');
    }
  }

  // 4. Bound element in isolated world: drift during temporary globalThis getter setup -> preflight,
  // 0 user scripts, AND both temporary getter deletion + objectGroup release execute!
  {
    const f = await agentFixture(t, { extensions: ['evaluate'] });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    const tab = f.session.tab(tabId);
    f.chrome.emit(
      'Page.frameNavigated',
      mkNav({
        id: 'child-g2-iso',
        parentId: tab.mainFrame.id,
        name: 'workflow',
        loaderId: 'old',
        url: 'https://example.org/old',
      }),
      tab.session.id,
    );
    for (let i = 0; i < 80 && !tab.frames.some((fr) => fr.id === 'child-g2-iso'); i++) {
      await tick(5);
    }
    const child = tab.frames.find((fr) => fr.id === 'child-g2-iso')!;
    const ref = f.session.addRef(new Element(child, 802, child.generation, child.session));
    f.chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 14 }));
    f.chrome.handle('DOM.resolveNode', () => ({
      object: { type: 'object', objectId: 'iso-el-802' },
    }));
    let getterSetupCalled = false;
    let cleanupDeletedGetter = false;
    let userScriptExecuted = false;
    let releasedGroups = 0;
    f.chrome.handle('Runtime.releaseObjectGroup', () => {
      releasedGroups++;
    });
    f.chrome.handle('Runtime.callFunctionOn', async (p) => {
      const fn = String(p.functionDeclaration ?? '');
      if (fn === 'function(){return this.isConnected}')
        return { result: { type: 'boolean', value: true } };
      if (fn.includes('Object.defineProperty(globalThis')) {
        getterSetupCalled = true;
        await driftChild(f, tab, child);
        return { result: { type: 'undefined' } };
      }
      return { result: { type: 'undefined' } };
    });
    f.chrome.handle('Runtime.evaluate', (p) => {
      const expr = String(p.expression ?? '');
      if (expr.startsWith('try { delete globalThis[')) {
        cleanupDeletedGetter = true;
        return { result: { type: 'undefined' } };
      }
      if (expr.includes('return el.tagName;')) userScriptExecuted = true;
      return { result: { type: 'object', value: { type: 'json', json: '"DIV"' } } };
    });
    const res = await f.tool('browser_evaluate', {
      tabId,
      ref,
      frame: { url: '*/old' },
      world: 'isolated',
      script: 'return el.tagName;',
    });
    await tick(20);
    assert.equal(res.isError, true);
    assert.equal(reported(res).failedPhase, 'preflight');
    assert.equal(reported(res).scriptCompleted, false);
    assert.equal(getterSetupCalled, true);
    assert.equal(userScriptExecuted, false);
    assert.equal(cleanupDeletedGetter, true, 'temporary globalThis binding must be disarmed');
    assert.ok(releasedGroups >= 1, 'objectGroup must be released on isolated preflight abort');
  }
});

test('browser_evaluate classifies connect.beforeSend rejection as preflight (scriptCompleted:false) and post-dispatch failure as exec', async (t) => {
  for (const deny of [true, false]) {
    let checked = 0;
    const f = await agentFixture(t, {
      connect: {
        beforeSend: (method, params) => {
          if (
            method === 'Runtime.evaluate' &&
            String((params as { expression?: string } | undefined)?.expression ?? '').includes(
              'return 741;',
            )
          ) {
            checked++;
            if (deny) throw new Error('Denied before sending');
          }
        },
      },
    });
    const { tabId } = reported(await f.tool('browser_navigate', { action: 'open' }));
    f.chrome.handle('Runtime.evaluate', () => {
      throw new Error('Post-dispatch failure');
    });

    const res = await f.tool('browser_evaluate', {
      tabId,
      world: 'isolated',
      script: 'return 741;',
    });
    const data = reported(res);
    const sent = f.chrome.commands.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String((c.params as { expression?: string } | undefined)?.expression ?? '').includes(
          'return 741;',
        ),
    );
    assert.equal(checked, 1);
    assert.equal(sent, !deny);
    assert.equal(res.isError, true);
    assert.equal(data.failedPhase, deny ? 'preflight' : 'exec');
    assert.equal(data.scriptCompleted, deny ? false : undefined);
    assert.equal(data.retryable, false);
  }
});

test('browser_evaluate and browser_run_script enforce one shared deadline across scriptFile read, tab resolution, approval, and final preflight check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-eval-budget-'));
  await writeFile(join(dir, 'probe.js'), 'return "SCRIPT_OK";');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const timeout = 95;
  const probeMs = 65;
  for (const toolName of ['browser_evaluate', 'browser_run_script'] as const) {
    for (const mode of ['ok', 'approval', 'tabs', 'shared', 'postApprovalExpiry'] as const) {
      // ToolExecution measures the remaining budget with performance.now(), while
      // boundedSignal uses timers. Advance both at the actual preflight boundaries.
      let elapsed = 0;
      const advance = (ms: number) => {
        elapsed += ms;
        t.mock.timers.tick(ms);
      };
      let probed = false;
      let approvalSignal: AbortSignal | undefined;
      const f = await agentFixture(t, {
        scriptDir: dir,
        extensions: ['evaluate', 'run_script'],
        beforeAction: async (ctx) => {
          if (ctx.action !== 'evaluate') return;
          approvalSignal = ctx.signal;
          if (mode === 'approval' || mode === 'shared') {
            const remaining = mode === 'shared' ? timeout - probeMs : timeout;
            advance(remaining - 1);
            assert.equal(approvalSignal?.aborted, false);
            advance(1);
          }
        },
      });
      await f.tool('browser_navigate', { action: 'open' });
      const { tabId: tab2Id } = reported(await f.tool('browser_navigate', { action: 'open' }));
      const tab2 = f.session.tab(tab2Id);
      let ref: string | undefined;
      if (mode === 'postApprovalExpiry') {
        const el = new Element(tab2.mainFrame, 812, tab2.mainFrame.generation, tab2.session);
        const origAssert = el.assertValid.bind(el);
        el.assertValid = () => {
          origAssert();
          // Synchronous validation crosses the deadline before timers can run.
          if (approvalSignal) elapsed = timeout;
        };
        ref = f.session.addRef(el);
      }

      let scriptDispatched = 0;
      f.chrome.handle('Runtime.evaluate', async (p, cmd) => {
        const expr = String((p as { expression?: string }).expression ?? '');
        if (expr.includes('hasFocus')) {
          // Both tabs are probed in parallel, so charge this interval only once.
          if (!probed) {
            probed = true;
            if (mode === 'tabs') advance(timeout);
            else if (mode === 'shared') advance(probeMs);
          }
          return {
            result: {
              type: 'object',
              value: {
                visible: cmd.sessionId === tab2.session.id,
                focused: cmd.sessionId === tab2.session.id,
                readyState: 'complete',
              },
            },
          };
        }
        if (expr.includes('SCRIPT_OK')) {
          scriptDispatched++;
          return { result: { type: 'object', value: { type: 'json', json: '"SCRIPT_OK"' } } };
        }
        return { result: { type: 'undefined' } };
      });

      const args: Record<string, unknown> =
        toolName === 'browser_evaluate'
          ? { script: 'return "SCRIPT_OK";', world: 'isolated', timeout }
          : { scriptFile: 'probe.js', world: 'isolated', timeout };
      if (mode === 'postApprovalExpiry') {
        args.tabId = tab2Id;
        args.ref = ref;
      }

      const clock = t.mock.method(performance, 'now', () => elapsed);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const res = await f.tool(toolName, args).finally(() => {
        t.mock.timers.reset();
        clock.mock.restore();
      });
      const r = reported(res);
      const evidence = `${toolName} ${mode}: ${JSON.stringify({ scriptDispatched, aborted: approvalSignal?.aborted, r })}`;
      if (mode === 'shared' || mode === 'tabs') assert.equal(probed, true, evidence);
      if (mode === 'tabs') assert.equal(approvalSignal, undefined, evidence);
      if (mode === 'postApprovalExpiry') assert.equal(approvalSignal?.aborted, false, evidence);
      if (mode === 'ok') {
        assert.equal(res.isError, undefined, evidence);
        assert.equal(scriptDispatched, 1, evidence);
        assert.equal(r.value, 'SCRIPT_OK', evidence);
      } else {
        assert.equal(res.isError, true, evidence);
        assert.equal(r.error, 'TimeoutError', evidence);
        assert.equal(r.failedPhase, 'preflight', evidence);
        assert.equal(r.scriptCompleted, false, evidence);
        assert.equal(r.retryable, true, evidence);
        assert.equal(scriptDispatched, 0, evidence);
        if (mode === 'approval' || mode === 'shared') {
          assert.equal(approvalSignal?.aborted, true, evidence);
          assert.equal(approvalSignal?.reason instanceof TimeoutError, true, evidence);
        }
      }
    }
  }
});

test('resolveScriptFile enforces 64 KiB + 1 byte bounded reads, supports AbortSignal cancellation, and propagates boundedSignal timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-script-bounded-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const exactScript = join(dir, 'exact-64k.js');
  const exactPrefix = 'return "';
  const exactSuffix = '";';
  const exactBody = `${exactPrefix}${'x'.repeat(65_536 - exactPrefix.length - exactSuffix.length)}${exactSuffix}`;
  await writeFile(exactScript, exactBody, 'utf8');
  assert.equal((await resolveScriptFile(dir, 'exact-64k.js')).length, 65_536);

  const growScript = join(dir, 'grow.js');
  await writeFile(growScript, 'return 1;', 'utf8');

  const origOpen = fsPromises.open;
  let totalRead = 0;
  let calls = 0;
  let closed = false;
  let abortCtrl: AbortController | undefined;
  const openSpy = t.mock.method(
    fsPromises,
    'open',
    async (...args: Parameters<typeof fsPromises.open>) => {
      const realHandle = await origOpen(...args);
      const huge = Buffer.alloc(120_000, 0x61);
      totalRead = 0;
      calls = 0;
      closed = false;
      return {
        stat: async () => ({ isFile: () => true, size: 9 }),
        read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
          calls++;
          if (abortCtrl && calls === 1) abortCtrl.abort(new Error('script-read-abort'));
          const pos = position ?? totalRead;
          const count = Math.min(length, Math.max(0, huge.length - pos));
          huge.copy(buf, offset, pos, pos + count);
          totalRead += count;
          return { bytesRead: count, buffer: buf };
        },
        close: async () => {
          closed = true;
          await realHandle.close();
        },
      } as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(resolveScriptFile(dir, 'grow.js'), /Script file exceeds 65536 bytes/);
    assert.equal(totalRead, 65_537, 'resolveScriptFile must stop reading at 64 KiB + 1 byte');
    assert.equal(closed, true);

    abortCtrl = new AbortController();
    await assert.rejects(
      resolveScriptFile(dir, 'grow.js', [], { signal: abortCtrl.signal }),
      /script-read-abort/,
    );
    assert.equal(calls, 1);
    assert.equal(closed, true);
  } finally {
    abortCtrl = undefined;
    openSpy.mock.restore();
    syncBuiltinESMExports();
  }

  // Real MCP boundedSignal timeout propagation: slow first chunk times out before chunk 2 and closes handle.
  const scriptDir = join(dir, 'scripts-sub');
  const uploadDir = join(dir, 'uploads-sub');
  await mkdir(scriptDir);
  await mkdir(uploadDir);
  await writeFile(join(scriptDir, 'slow.js'), 'return 1;', 'utf8');
  await writeFile(join(uploadDir, 'slow.txt'), 'hello', 'utf8');
  const f = await agentFixture(t, {
    scriptDir,
    uploadDir,
    extensions: ['evaluate', 'run_script'],
  });
  await f.tool('browser_navigate', { action: 'open' });

  let slowReadCalls = 0;
  let slowClosed = false;
  const slowOpenSpy = t.mock.method(
    fsPromises,
    'open',
    async (...args: Parameters<typeof fsPromises.open>) => {
      const realHandle = await origOpen(...args);
      const payload = Buffer.alloc(65_000, 0x61);
      slowReadCalls = 0;
      slowClosed = false;
      return {
        stat: async () => ({ isFile: () => true, size: 65_000 }),
        read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
          slowReadCalls++;
          await tick(140);
          const pos = position ?? 0;
          const count = Math.min(length, 32_768, Math.max(0, payload.length - pos));
          payload.copy(buf, offset, pos, pos + count);
          return { bytesRead: count, buffer: buf };
        },
        close: async () => {
          slowClosed = true;
          await realHandle.close();
        },
      } as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
    },
  );
  syncBuiltinESMExports();
  try {
    // (a) browser_run_script times out in preflight, stops after chunk 1, and closes handle.
    const runRes = await f.tool('browser_run_script', { scriptFile: 'slow.js', timeout: 55 });
    const runData = reported(runRes);
    assert.equal(runRes.isError, true);
    assert.equal(runData.error, 'TimeoutError');
    assert.equal(runData.failedPhase, 'preflight');
    assert.equal(runData.scriptCompleted, false);
    assert.equal(runData.retryable, true);
    await tick(160);
    assert.equal(slowReadCalls, 1);
    assert.equal(slowClosed, true);

    // (b) browser_act textFile also times out before step 0, stops after chunk 1, and closes handle.
    const actRes = await f.tool('browser_act', {
      steps: [{ action: 'fill', target: { css: '#q' }, textFile: 'slow.txt' }],
      timeout: 55,
    });
    const actData = reported(actRes);
    assert.equal(actRes.isError, true);
    assert.equal(actData.error, 'TimeoutError');
    assert.equal(actData.completedSteps, 0);
    assert.equal(actData.retryable, true);
    await tick(160);
    assert.equal(slowReadCalls, 1);
    assert.equal(slowClosed, true);
  } finally {
    slowOpenSpy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('removeTempFile retries transient EBUSY/EPERM unlink errors and removes the staging file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-rm-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));

  const target = join(dir, '.stealthcdp-staging.tmp');
  await writeFile(target, 'temp-data');

  const origRm = fsPromises.rm;
  let attempts = 0;
  const rmSpy = t.mock.method(
    fsPromises,
    'rm',
    async (...args: Parameters<typeof fsPromises.rm>) => {
      if (args[0] === target) {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        if (attempts === 2) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
      }
      return origRm(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await removeTempFile(target);
  } finally {
    rmSpy.mock.restore();
    syncBuiltinESMExports();
  }

  assert.equal(attempts, 3);
  assert.deepEqual(await readdir(dir), []);
});
