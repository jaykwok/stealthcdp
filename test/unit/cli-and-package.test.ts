import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expect } from '../fixtures/expect.ts';
import { Browser } from '../../src/browser/browser.ts';
import { Download, sanitizeDownloadFilename } from '../../src/browser/download.ts';
import { isEncryptedState, decryptState } from '../../src/browser/state-crypto.ts';
import {
  parseServerArgs,
  resolveDaemonExtensionFlags,
  validateDaemonStartFlags,
} from '../../src/daemon/server-args.ts';
import { resolveAgentToolNames } from '../../src/mcp/agent-tools.ts';
import { runCliSubcommand } from '../../src/cli/index.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { readState } from '../../src/runtime/state.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { removeTree } from '../../src/utils.ts';
import { PACKAGE } from '../../src/version.ts';
import type { Protocol } from 'devtools-protocol';
import { BrowserSessionManager } from '../../src/runtime/manager.ts';
import { renderNpmReadme } from '../../scripts/npm-readme.ts';
import { layoutMetrics, makeAxButton, makeLayoutSnapshot } from '../fixtures/mcp-scripted.ts';

const ROOT = resolve(import.meta.dirname, '../..');

test('every external package imported by src/ is declared in package.json dependencies', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const prodDeps = new Set(Object.keys(pkg.dependencies ?? {}));
  const missing: string[] = [];

  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith('.ts')) {
        const source = await readFile(full, 'utf8');
        for (const match of source.matchAll(/\b(?:from|import)\s+['"]([^'"./][^'"]*)['"]/g)) {
          const spec = match[1]!;
          if (spec.startsWith('node:')) continue;
          const pkgName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0]!;
          if (!prodDeps.has(pkgName)) missing.push(`${pkgName} (imported in ${full})`);
        }
      }
    }
  }

  await walk(join(ROOT, 'src'));
  assert.deepEqual(missing, []);
});

test('CLI executes main() when invoked through a symlink (npm bin layout)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-link-'));
  t.after(() => removeTree(dir));
  const target = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const linkPath = join(dir, 'stealthcdp-bin.ts');
  try {
    await symlink(target, linkPath, 'file');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Windows symlink creation requires Developer Mode or elevated privileges');
      return;
    }
    throw error;
  }
  const result = spawnSync(process.execPath, [linkPath, '--version'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), PACKAGE.version);
});

test('CLI close honors --tab-id without closing the whole browser and supports close browser', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = 'd'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-close-user' },
    browser: { extensions: ['admin'] },
  });
  t.after(() => socketServer.close());

  const conn = { path: socketServer.path, token, leaseId: 'cli-close-test' };
  const open1 = await runCliSubcommand(['open', '--json'], conn);
  const open2 = await runCliSubcommand(['open', '--json'], conn);
  const tab1 = (JSON.parse(open1.stdout) as { tabId: string }).tabId;
  const tab2 = (JSON.parse(open2.stdout) as { tabId: string }).tabId;
  assert.notEqual(tab1, tab2);

  // `close --tab-id <id>` closes ONLY the targeted tab, keeping the browser and other tab open.
  const closeTabOut = await runCliSubcommand(['close', '--tab-id', tab1, '--json'], conn);
  assert.equal(closeTabOut.exitCode, 0, closeTabOut.stderr);
  const tabsAfter = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    connected: boolean;
    tabs: Array<{ tabId: string }>;
  };
  assert.equal(tabsAfter.connected, true);
  assert.deepEqual(
    tabsAfter.tabs.map((x) => x.tabId),
    [tab2],
  );

  // Bare `close`, unused options, and conflicting targets fail explicitly without closing the session.
  await expect(runCliSubcommand(['close'], conn)).rejects.toThrow(/Usage: stealthcdp close/);
  await expect(runCliSubcommand(['close', '--filter', 'reports'], conn)).rejects.toThrow(
    /Option --filter is not supported by stealthcdp close/,
  );
  await expect(runCliSubcommand(['close', '--ref', tab2], conn)).rejects.toThrow(
    /Option --ref is not supported by stealthcdp close/,
  );
  await expect(runCliSubcommand(['close', 'browser', '--tab-id', tab2], conn)).rejects.toThrow(
    TypeError,
  );
  await expect(runCliSubcommand(['close', '--bogus'], conn)).rejects.toThrow(/Unknown option/);
  // Invalid CLI combinations fail BEFORE touching the socket/daemon connection.
  const deadConn = { path: join(tmpdir(), `stealthcdp-nonexistent-${randomUUID()}.sock`), token };
  await expect(runCliSubcommand(['close', '--filter', 'reports'], deadConn)).rejects.toThrow(
    /Option --filter is not supported by stealthcdp close/,
  );
  // Duplicate flags, extra positionals, bare dialog, and invalid locator/wait combos fail BEFORE connecting.
  await expect(runCliSubcommand(['daemon', 'stop', '--help'], deadConn)).rejects.toThrow(
    /does not accept extra arguments/,
  );
  await expect(
    runCliSubcommand(['daemon', 'stop', '--socket-path', 'ignored'], deadConn),
  ).rejects.toThrow(/does not accept extra arguments/);
  await expect(runCliSubcommand(['daemon', 'status', '--bogus'], deadConn)).rejects.toThrow(
    /does not accept extra arguments/,
  );
  await expect(
    runCliSubcommand(['close', '--tab-id', tab2, '--tab-id', 't99'], deadConn),
  ).rejects.toThrow(/Duplicate option: --tab-id/);
  await expect(runCliSubcommand(['dialog'], deadConn)).rejects.toThrow(
    /Usage: stealthcdp dialog <accept\|dismiss>/,
  );
  await expect(runCliSubcommand(['click', 'e1', 'e2'], deadConn)).rejects.toThrow(
    /Usage: stealthcdp click/,
  );
  await expect(
    runCliSubcommand(['find', '--role', 'button', '--css', '#next'], deadConn),
  ).rejects.toThrow(/Specify only one locator/);
  await expect(runCliSubcommand(['find', '--css', '.go', '--exact'], deadConn)).rejects.toThrow(
    /Option --exact requires --role or --text/,
  );
  await expect(
    runCliSubcommand(['wait', '--url', 'https://example.test', '--state', 'hidden'], deadConn),
  ).rejects.toThrow(/Option --state applies only/);
  await expect(runCliSubcommand(['tabs', '--tab-id', tab2], deadConn)).rejects.toThrow(
    /Option --tab-id is not supported by stealthcdp tabs/,
  );
  await expect(runCliSubcommand(['net', 'body'], deadConn)).rejects.toThrow(
    /Usage: stealthcdp net body --request-id/,
  );
  await expect(runCliSubcommand(['downloads', 'get'], deadConn)).rejects.toThrow(
    /Usage: stealthcdp downloads get --id/,
  );
  await expect(runCliSubcommand(['snap', '--limit', 'xyz'], deadConn)).rejects.toThrow(
    /Invalid numeric value for --limit/,
  );
  await expect(runCliSubcommand(['close', 'active'], deadConn)).rejects.toThrow(/not "active"/);
  await expect(runCliSubcommand(['close', 't1', '--tab-id', 't1'], deadConn)).rejects.toThrow(
    /Pass either a positional tabId or --tab-id <id>, not both/,
  );
  await expect(runCliSubcommand(['tabs', '--timeout', '1000'], deadConn)).rejects.toThrow(
    /Option --timeout is not supported by stealthcdp tabs/,
  );
  await expect(runCliSubcommand(['net', 'read', '--timeout', '1'], deadConn)).rejects.toThrow(
    /Option --timeout is not supported by stealthcdp net read/,
  );
  await expect(runCliSubcommand(['console', 'read', '--timeout', '1'], deadConn)).rejects.toThrow(
    /Option --timeout is not supported by stealthcdp console read/,
  );
  const tabsStillOpen = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    connected: boolean;
    tabs: Array<{ tabId: string }>;
  };
  assert.equal(tabsStillOpen.connected, true);
  assert.deepEqual(
    tabsStillOpen.tabs.map((x) => x.tabId),
    [tab2],
  );

  // `close browser` closes the entire browser.
  const closeAllOut = await runCliSubcommand(['close', 'browser'], conn);
  assert.equal(closeAllOut.exitCode, 0, closeAllOut.stderr);
  const tabsFinal = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    connected: boolean;
  };
  assert.equal(tabsFinal.connected, false);
});

test('CLI action subcommands dispatch canonical browser_act steps batches', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Input.dispatchKeyEvent', () => {});
  chrome.handle('Input.dispatchMouseEvent', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = 'e'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-act-user' },
  });
  t.after(() => socketServer.close());

  const conn = { path: socketServer.path, token, leaseId: 'cli-act-test' };
  const { tabId } = JSON.parse((await runCliSubcommand(['open', '--json'], conn)).stdout) as {
    tabId: string;
  };
  const pressed = await runCliSubcommand(['press', 'Enter', '--tab-id', tabId, '--json'], conn);
  assert.equal(pressed.exitCode, 0, pressed.stderr);
  assert.deepEqual((pressed.data as { stepResults: unknown[] }).stepResults, [
    { index: 0, action: 'press_key', pressed: 'Enter' },
  ]);
  const clicked = await runCliSubcommand(['click', '12,34', '--tab-id', tabId, '--json'], conn);
  assert.equal(clicked.exitCode, 0, clicked.stderr);
  assert.deepEqual((clicked.data as { stepResults: unknown[] }).stepResults, [
    { index: 0, action: 'click_at', point: { x: 12, y: 34 } },
  ]);
});

test('CLI daemon start serializes concurrent launches and daemon stop uses authenticated shutdown without killing recycled PIDs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-daemon-test-'));
  const stateFile = join(dir, 'nested', 'daemon.json');
  const prevState = process.env.STEALTHCDP_CLI_STATE;
  process.env.STEALTHCDP_CLI_STATE = stateFile;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (prevState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = prevState;
    await removeTree(dir);
  });

  // 1. Concurrent `daemon start` calls must converge to a single daemon PID.
  const [r1, r2] = await Promise.all([
    runCliSubcommand(['daemon', 'start']),
    runCliSubcommand(['daemon', 'start']),
  ]);
  assert.equal(r1.exitCode, 0, r1.stderr);
  assert.equal(r2.exitCode, 0, r2.stderr);
  const d1 = JSON.parse(r1.stdout) as { running: boolean; pid: number; path: string };
  const d2 = JSON.parse(r2.stdout) as { running: boolean; pid: number; path: string };
  assert.equal(d1.running, true);
  assert.equal(d1.pid, d2.pid);
  assert.equal(d1.path, d2.path);

  const statusRunning = JSON.parse((await runCliSubcommand(['daemon', 'status'])).stdout) as {
    running: boolean;
    pid: number;
  };
  assert.equal(statusRunning.running, true);
  assert.equal(statusRunning.pid, d1.pid);

  // 2. `daemon stop` shuts down the daemon gracefully via authenticated socket shutdown.
  const stopOut = await runCliSubcommand(['daemon', 'stop']);
  assert.equal(stopOut.exitCode, 0, stopOut.stderr);
  assert.deepEqual(JSON.parse(stopOut.stdout), { stopped: true });

  const statusStopped = JSON.parse((await runCliSubcommand(['daemon', 'status'])).stdout) as {
    running: boolean;
  };
  assert.equal(statusStopped.running, false);

  // 3. Recycled PID safety: state pointing to our own live PID with a dead socket must NOT kill us.
  const deadPath =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\stealthcdp-cli-nonexistent-pid-test'
      : join(dir, 'nonexistent.sock');
  await writeFile(
    stateFile,
    JSON.stringify({
      pid: process.pid,
      path: deadPath,
      token: 'z'.repeat(40),
      startedAt: Date.now(),
    }),
  );
  const staleStop = await runCliSubcommand(['daemon', 'stop']);
  assert.equal(staleStop.exitCode, 0);
  assert.deepEqual(JSON.parse(staleStop.stdout), { stopped: false });
});

test('encrypted state uses SCDPSTA1 magic header and rejects unknown headers with upgrade hint', async (t) => {
  const unknownMagic = Buffer.concat([Buffer.from('LEGACY01', 'latin1'), Buffer.alloc(64)]);
  assert.equal(isEncryptedState(unknownMagic), false);
  await assert.rejects(decryptState(unknownMagic, new Uint8Array(32)), (error: unknown) => {
    assert.ok(error instanceof TypeError);
    assert.match(error.message, /SCDPSTA1/);
    return true;
  });

  // MCP readState() also surfaces the unified SCDPSTA1 upgrade hint for non-JSON unknown headers,
  // while still distinguishing plain JSON state files as "not encrypted".
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-state-magic-'));
  t.after(() => removeTree(dir));
  const aliceDir = join(dir, 'alice');
  await mkdir(aliceDir, { mode: 0o700 });
  await writeFile(join(aliceDir, 'legacy.json'), unknownMagic, { mode: 0o600 });
  await writeFile(join(aliceDir, 'plain.json'), '{"cookies":[],"origins":[]}', { mode: 0o600 });
  await assert.rejects(readState(dir, 'alice', 'legacy', new Uint8Array(32)), /SCDPSTA1/);
  await assert.rejects(readState(dir, 'alice', 'plain', new Uint8Array(32)), /not encrypted/);
});

test('CLI daemon stop refuses to signal an unverified PID and preserves lock/directory invariants', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-hardening-'));
  const prevState = process.env.STEALTHCDP_CLI_STATE;
  t.after(async () => {
    if (prevState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = prevState;
    await removeTree(dir);
  });

  // 1. Existing caller-owned directory permissions (0755 on Unix) must not be modified by stop.
  const sharedDir = join(dir, 'shared');
  await mkdir(sharedDir, { mode: 0o755 });
  if (process.platform !== 'win32') await chmod(sharedDir, 0o755);
  const stateA = join(sharedDir, 'a.json');
  process.env.STEALTHCDP_CLI_STATE = stateA;
  const noopStop = await runCliSubcommand(['daemon', 'stop']);
  assert.equal(noopStop.exitCode, 0);
  assert.deepEqual(JSON.parse(noopStop.stdout), { stopped: false });
  if (process.platform !== 'win32') {
    const modeAfter = (await lstat(sharedDir)).mode & 0o777;
    assert.equal(modeAfter, 0o755);
  }

  // 2. Live authenticated socket WITHOUT onShutdown: daemon stop must fail diagnostically and
  // NEVER send an OS kill signal to the cached PID (our own process.pid!).
  const token = 'h'.repeat(40);
  const sockServer = await startBrowserMcpSocketServer({ tokens: { [token]: 'cli' } });
  t.after(async () => {
    await sockServer.close();
  });
  await writeFile(
    stateA,
    JSON.stringify({
      pid: process.pid,
      path: sockServer.path,
      token,
      startedAt: Date.now(),
    }),
  );
  const refusedStop = await runCliSubcommand(['daemon', 'stop']);
  assert.equal(refusedStop.exitCode, 1);
  assert.match(refusedStop.stderr ?? '', /did not accept authenticated shutdown/i);

  // 3. Newly-created empty lock file must NOT be deleted immediately as stale, and a live
  // .reclaim lock owned by an active PID must NOT be removed by another competitor.
  const lockState = join(dir, 'lock-state.json');
  process.env.STEALTHCDP_CLI_STATE = lockState;
  const lockFile = `${lockState}.lock`;
  const reclaimFile = `${lockFile}.reclaim`;
  await writeFile(lockFile, '');
  const releaseEmptyTimer = setTimeout(async () => {
    await writeFile(lockFile, '999999\n0\nexpired-token\n');
    await utimes(lockFile, new Date(0), new Date(0));
  }, 250);
  const t0 = Date.now();
  const afterEmpty = await runCliSubcommand(['daemon', 'stop']);
  clearTimeout(releaseEmptyTimer);
  assert.equal(afterEmpty.exitCode, 0);
  assert.ok(
    Date.now() - t0 >= 200,
    'freshly created empty lock file must be respected until written or grace expires',
  );

  // Live reclaim lock blocks stale-lock deletion until the reclaim owner finishes.
  await writeFile(lockFile, '999999\n0\nexpired-token\n');
  const liveReclaimToken = `${process.pid}\n${Date.now()}\nkeep-me\n`;
  await writeFile(reclaimFile, liveReclaimToken);
  const releaseReclaimTimer = setTimeout(async () => {
    const stillThere = await readFile(reclaimFile, 'utf8').catch(() => '');
    assert.equal(stillThere, liveReclaimToken);
    await removeTree(reclaimFile);
  }, 250);
  const t1 = Date.now();
  const afterReclaim = await runCliSubcommand(['daemon', 'stop']);
  clearTimeout(releaseReclaimTimer);
  assert.equal(afterReclaim.exitCode, 0);
  assert.ok(Date.now() - t1 >= 200, 'live .reclaim lock must not be deleted by a competitor');

  // 4. Directory in place of .lock file must fail fast instead of looping past the 10s deadline.
  const dirLockState = join(dir, 'dir-lock-state.json');
  process.env.STEALTHCDP_CLI_STATE = dirLockState;
  await mkdir(`${dirLockState}.lock`);
  const tDirLock = Date.now();
  await assert.rejects(runCliSubcommand(['daemon', 'stop']), /expected regular file/i);
  assert.ok(Date.now() - tDirLock < 2000, 'non-file lock path must fail immediately');

  // 5. Unresponsive live endpoint (accepts connection, never replies): daemon stop must preserve
  // the state file for retry and return exitCode 1 instead of deleting credentials.
  const silentSockets = new Set<Socket>();
  const silentServer = createServer((sock) => {
    silentSockets.add(sock);
    sock.on('close', () => silentSockets.delete(sock));
  });
  const silentPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-silent-${randomUUID().slice(0, 8)}`
      : join(dir, 'silent.sock');
  await new Promise<void>((done, fail) => {
    silentServer.once('error', fail);
    silentServer.listen(silentPath, () => done());
  });
  t.after(async () => {
    for (const s of silentSockets) s.destroy();
    await new Promise<void>((done) => silentServer.close(() => done()));
  });
  const silentState = join(dir, 'silent-state.json');
  process.env.STEALTHCDP_CLI_STATE = silentState;
  const silentPayload = JSON.stringify({
    pid: process.pid,
    path: silentPath,
    token: 's'.repeat(40),
    startedAt: Date.now(),
  });
  await writeFile(silentState, silentPayload);
  const timedOutStop = await runCliSubcommand(['daemon', 'stop']);
  assert.equal(timedOutStop.exitCode, 1);
  assert.match(timedOutStop.stderr ?? '', /did not respond before timeout/i);
  assert.equal(await readFile(silentState, 'utf8'), silentPayload);

  // 6. Two custom state files in the same directory on Unix get distinct sockets and do not touch
  // existing regular files or weaken/tighten shared directory permissions.
  if (process.platform !== 'win32') {
    const decoySock = join(sharedDir, 'cli.sock');
    await writeFile(decoySock, 'user-owned-regular-file');
    const stateB = join(sharedDir, 'b.json');
    process.env.STEALTHCDP_CLI_STATE = stateA;
    await removeTree(stateA);
    const s1 = await runCliSubcommand(['daemon', 'start']);
    assert.equal(s1.exitCode, 0, s1.stderr);
    const info1 = JSON.parse(s1.stdout) as { pid: number; path: string };
    process.env.STEALTHCDP_CLI_STATE = stateB;
    const s2 = await runCliSubcommand(['daemon', 'start']);
    assert.equal(s2.exitCode, 0, s2.stderr);
    const info2 = JSON.parse(s2.stdout) as { pid: number; path: string };
    try {
      assert.notEqual(info1.path, info2.path);
      assert.notEqual(info1.pid, info2.pid);
      assert.equal(await readFile(decoySock, 'utf8'), 'user-owned-regular-file');
      assert.equal((await lstat(sharedDir)).mode & 0o777, 0o755);
    } finally {
      process.env.STEALTHCDP_CLI_STATE = stateA;
      await runCliSubcommand(['daemon', 'stop']);
      process.env.STEALTHCDP_CLI_STATE = stateB;
      await runCliSubcommand(['daemon', 'stop']);
    }
  }
});

test('parseServerArgs defaults CLI downloadDir to ~/Downloads/stealthcdp and forwards HTTP session flags', () => {
  const defaultStdio = parseServerArgs([]);
  assert.equal(defaultStdio.browser.downloadDir, join(homedir(), 'Downloads', 'stealthcdp'));
  assert.equal(defaultStdio.maxSessionsPerLease, undefined);
  assert.equal(defaultStdio.sessionIdleMs, undefined);

  const withProfile = parseServerArgs(['--user-data-dir', '/custom/profile']);
  assert.equal(withProfile.browser.downloadDir, join(homedir(), 'Downloads', 'stealthcdp'));

  const attached = parseServerArgs(['--endpoint', 'http://127.0.0.1:9222']);
  assert.equal(attached.browser.downloadDir, undefined);

  const attachedExplicit = parseServerArgs([
    '--endpoint',
    'http://127.0.0.1:9222',
    '--download-dir',
    '/custom/downloads',
  ]);
  assert.equal(attachedExplicit.browser.downloadDir, '/custom/downloads');

  const readOnly = parseServerArgs(['--read-only']);
  assert.equal(readOnly.browser.downloadDir, undefined);

  const disabled = parseServerArgs(['--no-download-dir']);
  assert.equal(disabled.browser.downloadDir, undefined);

  const customDir = parseServerArgs(['--download-dir', '/custom/downloads']);
  assert.equal(customDir.browser.downloadDir, '/custom/downloads');

  assert.throws(
    () => parseServerArgs(['--download-dir', '/custom/downloads', '--no-download-dir']),
    /cannot be combined/,
  );

  const httpParsed = parseServerArgs([
    '--http',
    '--max-sessions-per-lease',
    '24',
    '--session-idle-ms',
    '120000',
  ]);
  assert.equal(httpParsed.transport, 'http');
  assert.equal(httpParsed.maxSessionsPerLease, 24);
  assert.equal(httpParsed.sessionIdleMs, 120000);

  assert.throws(
    () => parseServerArgs(['--max-sessions-per-lease', '24']),
    /--max-sessions-per-lease requires --mcp-transport http/,
  );
  assert.throws(
    () => parseServerArgs(['--session-idle-ms', '120000']),
    /--session-idle-ms requires --mcp-transport http/,
  );
  assert.throws(() => parseServerArgs(['--http', '--max-sessions-per-lease', '0']), RangeError);
  assert.throws(() => parseServerArgs(['--http', '--session-idle-ms', '0']), RangeError);
  assert.throws(() => parseServerArgs(['--http', '--session-idle-ms', '2147483648']), RangeError);
});

test('Download sanitizes suggestedFilename and deduplicates completed files without overwriting', async (t) => {
  assert.equal(sanitizeDownloadFilename('../../etc/passwd', 'g1'), 'passwd');
  assert.equal(sanitizeDownloadFilename('C:\\Users\\victim\\evil.exe', 'g2'), 'evil.exe');
  assert.equal(sanitizeDownloadFilename('report:2026*final?.pdf ', 'g3'), 'report_2026_final_.pdf');
  assert.equal(sanitizeDownloadFilename('CON.txt', 'g4'), '_CON.txt');
  assert.equal(sanitizeDownloadFilename('CON.tar.gz', 'g4b'), '_CON.tar.gz');
  assert.equal(sanitizeDownloadFilename('LPT¹.txt', 'g4c'), '_LPT¹.txt');
  assert.equal(sanitizeDownloadFilename(`CON${' '.repeat(215)}sample.txt`, 'g4d'), '_CON.txt');
  assert.equal(sanitizeDownloadFilename('...', 'g5'), 'g5');
  assert.equal(sanitizeDownloadFilename('', 'g6'), 'g6');
  const longCjk = sanitizeDownloadFilename(`${'测'.repeat(100)}.pdf`, 'g7');
  assert.ok(longCjk.endsWith('.pdf'));
  assert.ok(Buffer.byteLength(longCjk, 'utf8') <= 220);

  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-dl-name-'));
  t.after(() => removeTree(dir));
  const waitEvent = (hub: { on(fn: () => void): () => void }, done: () => boolean) =>
    new Promise<void>((res) => {
      if (done()) return res();
      const off = hub.on(() => {
        if (done()) {
          off();
          res();
        }
      });
    });
  const fakeContext = {
    browser: { reportError: () => {}, waitEvent },
  } as any;

  await writeFile(join(dir, 'guid-1'), 'first');
  await writeFile(join(dir, 'guid-2'), 'second');
  const d1 = new Download(fakeContext, 'guid-1', 'https://a.test/r.pdf', '../报告.pdf', dir);
  const d2 = new Download(fakeContext, 'guid-2', 'https://a.test/r.pdf', '报告.pdf', dir);
  const p1Promise = d1.path();
  const p2Promise = d2.path();
  d1.progress('completed');
  d2.progress('completed');
  const [p1, p2] = await Promise.all([p1Promise, p2Promise]);
  assert.deepEqual([d1.filename, d2.filename].sort(), ['报告 (1).pdf', '报告.pdf']);
  assert.deepEqual([await readFile(p1, 'utf8'), await readFile(p2, 'utf8')].sort(), [
    'first',
    'second',
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ['报告 (1).pdf', '报告.pdf']);

  // Missing source file (e.g. offline mocked CDP download) cleanly keeps the GUID.
  const d3 = new Download(fakeContext, 'guid-missing', 'https://a.test/x.bin', 'x.bin', dir);
  const p3Promise = d3.path();
  d3.progress('completed');
  assert.equal(await p3Promise, join(dir, 'guid-missing'));
  assert.equal(d3.filename, 'guid-missing');
});

test('CLI snap --since preserves --full/--viewport mode and net/console read forward --limit while downloads rejects --limit', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Browser.setDownloadBehavior', () => {});
  chrome.handle('Network.enable', () => {});
  chrome.handle('Network.disable', () => {});
  chrome.handle('Log.enable', () => {});
  chrome.handle('Log.disable', () => {});
  chrome.handle('Page.getLayoutMetrics', () => ({
    cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
    cssVisualViewport: {
      clientWidth: 1280,
      clientHeight: 720,
      pageX: 0,
      pageY: 0,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
    },
    cssContentSize: { width: 1280, height: 720, x: 0, y: 0 },
    layoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
    visualViewport: {} as never,
    contentSize: {} as never,
  }));
  let buttonName = 'Alpha';
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['2', '3'],
      },
      {
        nodeId: '2',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 10,
        role: { type: 'role', value: 'heading' },
        name: { type: 'computedString', value: 'Overview' },
      },
      {
        nodeId: '3',
        ignored: false,
        parentId: '1',
        backendDOMNodeId: 11,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: buttonName },
      },
    ],
  }));
  let mainFrameId = '';
  chrome.handle(
    'DOMSnapshot.captureSnapshot',
    () =>
      ({
        strings: [mainFrameId],
        documents: [
          {
            frameId: 0,
            nodes: { backendNodeId: [10, 11] },
            layout: {
              nodeIndex: [0, 1],
              bounds: [
                [10, 10, 200, 30],
                [10, 50, 100, 30],
              ],
            },
          },
        ],
      }) as never,
  );
  const browser = await chrome.connect();
  t.mock.method(Browser, 'launch', async () => browser);
  t.after(() => browser.close().catch(() => {}));

  const dlDir = await mkdtemp(join(tmpdir(), 'stealthcdp-cli-since-'));
  t.after(() => removeTree(dlDir));
  const token = 't'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: {
      downloadDir: dlDir,
      extensions: ['downloads', 'evaluate', 'network', 'console', 'admin'],
    },
  });
  t.after(() => socketServer.close());
  const conn = { path: socketServer.path, token, leaseId: 'cli-since-test' };

  const opened = await runCliSubcommand(['open', '--json'], conn);
  assert.equal(opened.exitCode, 0, opened.stderr);
  const { tabId } = JSON.parse(opened.stdout) as { tabId: string };
  const lease = socketServer.manager.resolve('cli-user', 'cli-since-test', false);
  const session = socketServer.manager.session('cli-user', lease.id);
  const tab = session.tab(tabId);
  mainFrameId = tab.mainFrame.id;

  // Full and viewport snapshots keep their own mode when `--since` is passed (never forced into mode="diff").
  const fullBase = JSON.parse(
    (await runCliSubcommand(['snap', '--mode', 'full', '--tab-id', tabId, '--json'], conn)).stdout,
  ) as { snapshotId: string };
  const vpBase = JSON.parse(
    (await runCliSubcommand(['snap', '--mode', 'viewport', '--tab-id', tabId, '--json'], conn))
      .stdout,
  ) as { snapshotId: string };

  buttonName = 'Beta';
  const fullDiff = JSON.parse(
    (
      await runCliSubcommand(
        ['snap', '--mode', 'full', '--since', fullBase.snapshotId, '--tab-id', tabId, '--json'],
        conn,
      )
    ).stdout,
  ) as {
    diff?: { baselineSnapshotId: string; changed: Array<{ node: { name: string } }> };
    sinceExpired?: boolean;
  };
  assert.equal(fullDiff.sinceExpired, undefined);
  assert.equal(fullDiff.diff?.baselineSnapshotId, fullBase.snapshotId);
  assert.equal(fullDiff.diff?.changed[0]?.node.name, 'Beta');

  const vpDiff = JSON.parse(
    (
      await runCliSubcommand(
        ['snap', '--mode', 'viewport', '--since', vpBase.snapshotId, '--tab-id', tabId, '--json'],
        conn,
      )
    ).stdout,
  ) as {
    diff?: { baselineSnapshotId: string; changed: Array<{ node: { name: string } }> };
    sinceExpired?: boolean;
  };
  assert.equal(vpDiff.sinceExpired, undefined);
  assert.equal(vpDiff.diff?.baselineSnapshotId, vpBase.snapshotId);
  assert.equal(vpDiff.diff?.changed[0]?.node.name, 'Beta');

  // Duplicate --mode fails fast.
  await expect(
    runCliSubcommand(['snap', '--mode', 'diff', '--mode', 'full'], conn),
  ).rejects.toThrow(/Duplicate option: --mode/);

  // `net read --limit` and `console read --limit` forward `limit`; `downloads list --limit` is rejected.
  await runCliSubcommand(['net', 'start', '--tab-id', tabId, '--json'], conn);
  for (let i = 1; i <= 4; i++) {
    chrome.emit(
      'Network.requestWillBeSent',
      {
        requestId: `req-${i}`,
        loaderId: 'l1',
        documentURL: 'about:blank',
        request: { url: `https://api.test/item/${i}`, method: 'GET', headers: {} },
        timestamp: i,
        wallTime: 1000 + i,
        initiator: { type: 'script' },
        redirectHasExtraInfo: false,
        type: 'Fetch',
      } as never,
      tab.session.id,
    );
    chrome.emit(
      'Network.responseReceived',
      {
        requestId: `req-${i}`,
        loaderId: 'l1',
        timestamp: i + 0.1,
        type: 'Fetch',
        hasExtraInfo: false,
        response: {
          url: `https://api.test/item/${i}`,
          status: 200,
          statusText: 'OK',
          headers: {},
          mimeType: 'application/json',
        },
      } as never,
      tab.session.id,
    );
  }
  await browser.cdp.send('Browser.getVersion');
  const netRead = JSON.parse(
    (await runCliSubcommand(['net', 'read', '--tab-id', tabId, '--limit', '2', '--json'], conn))
      .stdout,
  ) as { total: number; entries: unknown[] };
  assert.equal(netRead.total, 4);
  assert.equal(netRead.entries.length, 2);

  await runCliSubcommand(['console', 'start', '--tab-id', tabId, '--json'], conn);
  for (let i = 1; i <= 4; i++) {
    chrome.emit(
      'Log.entryAdded',
      { entry: { source: 'javascript', level: 'warning', timestamp: i, text: `msg-${i}` } },
      tab.session.id,
    );
  }
  await browser.cdp.send('Browser.getVersion');
  const conRead = JSON.parse(
    (await runCliSubcommand(['console', 'read', '--tab-id', tabId, '--limit', '2', '--json'], conn))
      .stdout,
  ) as { total: number; entries: unknown[] };
  assert.equal(conRead.total, 4);
  assert.equal(conRead.entries.length, 2);

  await expect(runCliSubcommand(['downloads', 'list', '--limit', '3'], conn)).rejects.toThrow(
    /Option --limit is not supported by stealthcdp downloads/,
  );
});

test('stealthcdp zero-token CLI subcommands communicate over local socket daemon', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: '1',
        ignored: false,
        role: { type: 'role', value: 'button' },
        name: { type: 'computedString', value: 'Continue' },
        backendDOMNodeId: 10,
      },
    ],
  }));
  chrome.handle('Runtime.evaluate', () => ({
    result: {
      type: 'object',
      value: { visible: true, focused: true },
    },
  }));

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = 'c'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-user' },
    browser: { extensions: ['admin'] },
  });
  t.after(() => socketServer.close());

  const conn = { path: socketServer.path, token, leaseId: 'cli-test' };
  const openOut = await runCliSubcommand(['open', '--json'], conn);
  expect(openOut.exitCode).toBe(0);
  expect(JSON.parse(openOut.stdout)).toMatchObject({ tabId: 't1' });

  const tabsOut = await runCliSubcommand(['tabs', '--json'], conn);
  expect(tabsOut.exitCode).toBe(0);
  expect(JSON.parse(tabsOut.stdout)).toMatchObject({ connected: true, activeTabId: 't1' });

  const snapOut = await runCliSubcommand(['snap', '--tab-id', 't1'], conn);
  expect(snapOut.exitCode).toBe(0);
  expect(snapOut.stdout).toContain('button "Continue" [e1]');

  const closeOut = await runCliSubcommand(['close', 'browser', '--json'], conn);
  expect(closeOut.exitCode).toBe(0);
  expect(JSON.parse(closeOut.stdout)).toEqual({ connected: false });
});

test('CLI thin client supports act --stdin (BOM + chunked UTF-8) with --snapshot and rejects removed batch & invalid combos', async () => {
  await assert.rejects(
    () => runCliSubcommand(['click', 'e1', '--stdin']),
    /Option --stdin is not supported by stealthcdp click/,
  );
  await assert.rejects(
    () => runCliSubcommand(['tabs', '--snapshot', 'true']),
    /Option --snapshot is not supported by stealthcdp tabs/,
  );
  const dummy = { path: 'unused.sock', token: 'x'.repeat(32) };
  await assert.rejects(
    () => runCliSubcommand(['batch', '[]'], dummy),
    /Unknown CLI subcommand: batch/,
  );
  await assert.rejects(
    () => runCliSubcommand(['act', '{}', '--stdin'], dummy, '{}'),
    /at most one JSON input source/,
  );
  await assert.rejects(
    () => runCliSubcommand(['act', '--stdin'], dummy, '\uFEFF   '),
    /No JSON received on stdin/,
  );
  await assert.rejects(
    () => runCliSubcommand(['act', '--stdin'], dummy, '[]'),
    /stealthcdp act expects a JSON object/,
  );
  await assert.rejects(
    () => runCliSubcommand(['dialog', 'dismis'], dummy),
    /Usage: stealthcdp dialog <accept\|dismiss>/,
  );

  const chrome = await ScriptedChrome.start();
  const token = randomBytes(24).toString('hex');
  const manager = new BrowserSessionManager({ connect: { endpoint: chrome.endpoint } });
  const server = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'cli-test' },
  });
  try {
    chrome.handle('Accessibility.getFullAXTree', () => ({ nodes: [] }));
    chrome.handle('Page.bringToFront', () => {});
    chrome.handle('Input.dispatchMouseEvent', () => {});
    chrome.handle('DOMSnapshot.captureSnapshot', () => ({ documents: [], strings: [] }));
    chrome.handle(
      'Page.getLayoutMetrics',
      () =>
        ({
          cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 },
          cssContentSize: { width: 1280, height: 720, x: 0, y: 0 },
        }) as unknown as Protocol.Page.GetLayoutMetricsResponse,
    );
    const conn = { path: server.path, token };
    const opened = await runCliSubcommand(['open', '--snapshot', 'true', '--json'], conn);
    assert.equal(opened.exitCode, 0, opened.stderr);
    const payloadBuf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ steps: [{ action: 'wait', ms: 1 }] }), 'utf8'),
    ]);
    async function* splitChunks() {
      yield payloadBuf.subarray(0, 2);
      yield payloadBuf.subarray(2, 10);
      yield payloadBuf.subarray(10);
    }
    const acted = await runCliSubcommand(
      ['act', '--stdin', '--snapshot', '{"mode":"diff"}', '--json'],
      conn,
      splitChunks(),
    );
    assert.equal(acted.exitCode, 0, acted.stderr);
    const parsed = JSON.parse(acted.stdout) as {
      completedSteps: number;
      snapshotDiff?: unknown;
    };
    assert.equal(parsed.completedSteps, 1);
    assert.ok(
      parsed.snapshotDiff,
      'expected incremental snapshotDiff when --snapshot diff follows --snapshot true',
    );
    const hovered = await runCliSubcommand(
      [
        'act',
        '{"steps":[{"action":"hover","x":10,"y":10}]}',
        '--snapshot',
        '{"mode":"diff"}',
        '--json',
      ],
      conn,
    );
    assert.equal(hovered.exitCode, 0, hovered.stderr);
  } finally {
    await server.close();
    await manager.close();
    await chrome.close();
  }
});

test('CLI thin client supports snap --offset, find --frame/--limit, wait --ms/--frame, and snapshot size stays compact', async (t) => {
  const chrome = await ScriptedChrome.start();
  chrome.handle('Page.bringToFront', () => {});
  chrome.handle('Page.createIsolatedWorld', () => ({ executionContextId: 1 }));
  chrome.handle('Runtime.releaseObjectGroup', () => {});
  chrome.handle('DOM.resolveNode', (params) => ({
    object: { type: 'object', objectId: `obj-${params?.backendNodeId ?? 0}` },
  }));
  chrome.handle('Runtime.callFunctionOn', (params) => {
    if (params.functionDeclaration === 'function(){return this.isConnected}') {
      return { result: { type: 'boolean', value: true } };
    }
    const ids = (params.arguments ?? [])
      .slice(1)
      .map((a: any) => Number(String(a.objectId ?? '').replace('obj-', '')));
    return {
      result: {
        type: 'object',
        value: ids.map((id) => ({
          ok: true,
          value: {
            tag: 'button',
            text: `Action ${id - 200}`,
            visible: true,
            enabled: true,
            box: { x: 10, y: 10, width: 120, height: 30 },
          },
        })),
      },
    };
  });
  chrome.handle('Page.getLayoutMetrics', () => layoutMetrics(800, 600, 600));
  const buttons = [1, 2, 3].map((i) => makeAxButton(`b${i}`, 200 + i, `Action ${i}`));
  chrome.handle('Accessibility.getFullAXTree', () => ({
    nodes: [
      {
        nodeId: 'root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        childIds: ['t1', ...buttons.map((b) => b.nodeId)],
      },
      {
        nodeId: 't1',
        ignored: false,
        role: { type: 'role', value: 'StaticText' },
        name: { type: 'computedString', value: 'Long explanatory text '.repeat(8) },
      },
      ...buttons,
    ],
  }));
  const browser = await chrome.connect();
  chrome.handle('DOMSnapshot.captureSnapshot', () =>
    makeLayoutSnapshot([browser.tabs[0]!.mainFrame.id], [[201, 202, 203]]),
  );
  t.mock.method(Browser, 'launch', async () => browser);

  const token = randomBytes(24).toString('hex');
  const manager = new BrowserSessionManager();
  const socketServer = await startBrowserMcpSocketServer({
    manager,
    tokens: { [token]: 'cli-user' },
  });
  t.after(async () => {
    await socketServer.close();
    await manager.close();
    await browser.close().catch(() => {});
    await chrome.close();
  });

  const conn = { path: socketServer.path, token };
  const opened = await runCliSubcommand(['open', 'about:blank', '--json'], conn);
  assert.equal(opened.exitCode, 0);

  // snap --limit 1 --offset 1 paginates cleanly without Unknown option error.
  const page1 = await runCliSubcommand(['snap', '--limit', '1', '--offset', '0', '--json'], conn);
  assert.equal(page1.exitCode, 0);
  const page2 = await runCliSubcommand(['snap', '--limit', '1', '--offset', '1', '--json'], conn);
  assert.equal(page2.exitCode, 0);
  assert.equal((page2.data as { offset: number; nodes: Array<{ name: string }> }).offset, 1);
  assert.equal((page2.data as { nodes: Array<{ name: string }> }).nodes[0]?.name, 'Action 2');

  // Snapshot efficiency sanity: interactive < full, and unchanged diff < interactive.
  const fullSnap = await runCliSubcommand(['snap', '--mode', 'full'], conn);
  const interactiveSnap = await runCliSubcommand(['snap'], conn);
  const diffSnap = await runCliSubcommand(['snap', '--mode', 'diff'], conn);
  assert.equal(fullSnap.exitCode, 0);
  assert.equal(interactiveSnap.exitCode, 0);
  assert.equal(diffSnap.exitCode, 0);
  assert.ok(interactiveSnap.stdout.length < fullSnap.stdout.length);
  assert.ok(diffSnap.stdout.length < interactiveSnap.stdout.length);

  // wait --ms and --frame-id/--url work via CLI.
  const waitMs = await runCliSubcommand(['wait', '--ms', '5', '--json'], conn);
  assert.equal(waitMs.exitCode, 0);
  assert.equal((waitMs.data as { matched: boolean }).matched, true);

  const waitUrl = await runCliSubcommand(
    ['wait', '--url', 'about:blank', '--frame-id', 'f1', '--json'],
    conn,
  );
  assert.equal(waitUrl.exitCode, 0);
  assert.equal((waitUrl.data as { matched: boolean }).matched, true);

  // find --role --frame-id --limit works via CLI.
  const found = await runCliSubcommand(
    ['find', '--role', 'button', '--frame-id', 'f1', '--limit', '1', '--json'],
    conn,
  );
  assert.equal(found.exitCode, 0);
  assert.equal((found.data as { elements: unknown[] }).elements.length, 1);
});

test('daemon start rejects managed flags, preserves explicit run_script opt-in, and refuses config-bearing reuse', async (t) => {
  // 1. Daemon-managed transport/socket/token/HTTP flags are rejected before touching daemon state.
  for (const bad of [
    ['--http'],
    ['--mcp-transport', 'stdio'],
    ['--socket-path', '/tmp/custom.sock'],
    ['--socket-path=/tmp/custom.sock'],
    ['--token-env', 'MY_TOKEN'],
    ['--port', '3200'],
    ['--session-idle-ms', '5000'],
    ['--remote-handoff'],
  ]) {
    assert.throws(() => validateDaemonStartFlags(bad), /managed by stealthcdp daemon/);
  }
  assert.throws(() => validateDaemonStartFlags(['--read-only', '--toolset', 'agent']), TypeError);

  // 2. --script-dir alone never auto-enables browser_run_script; explicit --extensions run_script does.
  const scriptDirDefault = validateDaemonStartFlags([
    '--script-dir',
    '/tmp/scripts',
    '--disable-tool',
    'browser_evaluate',
  ]);
  const defaultTools = resolveAgentToolNames('agent', scriptDirDefault.browser, false);
  assert.equal(defaultTools.includes('browser_run_script'), false);
  assert.equal(defaultTools.includes('browser_evaluate'), false);
  assert.deepEqual(resolveDaemonExtensionFlags(['--script-dir', '/tmp/scripts']), [
    '--extensions',
    'downloads,evaluate,fetch,network,console,admin',
  ]);

  const scriptDirExplicit = validateDaemonStartFlags([
    '--script-dir',
    '/tmp/scripts',
    '--extensions',
    'run_script',
  ]);
  const explicitTools = resolveAgentToolNames('agent', scriptDirExplicit.browser, false);
  assert.equal(explicitTools.includes('browser_run_script'), true);
  assert.equal(explicitTools.includes('browser_evaluate'), false);

  // 3. Live daemon refuses explicit-option reuse (both fast path and concurrent race), while no-arg reuses.
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-daemon-conflict-'));
  const stateFile = join(dir, 'daemon.json');
  const prevState = process.env.STEALTHCDP_CLI_STATE;
  process.env.STEALTHCDP_CLI_STATE = stateFile;
  t.after(async () => {
    await runCliSubcommand(['daemon', 'stop']).catch(() => {});
    if (prevState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = prevState;
    await removeTree(dir);
  });

  const started = await runCliSubcommand(['daemon', 'start']);
  const first = JSON.parse(started.stdout) as { running: boolean; pid: number; path: string };
  assert.equal(first.running, true);

  // No-arg daemon start reuses the running daemon.
  const reused = JSON.parse((await runCliSubcommand(['daemon', 'start'])).stdout) as {
    pid: number;
  };
  assert.equal(reused.pid, first.pid);

  // Explicit --read-only (or any flag) MUST fail instead of silently reusing the writable daemon.
  await assert.rejects(
    () => runCliSubcommand(['daemon', 'start', '--read-only']),
    new RegExp(
      `already running \\(pid ${first.pid}\\).*stealthcdp daemon stop.*STEALTHCDP_CLI_STATE`,
    ),
  );
  await assert.rejects(
    () => runCliSubcommand(['daemon', 'start', '--headful']),
    /explicit startup options are not applied/,
  );

  // Existing daemon stays alive and untouched.
  const stillRunning = JSON.parse((await runCliSubcommand(['daemon', 'status'])).stdout) as {
    running: boolean;
    pid: number;
  };
  assert.equal(stillRunning.running, true);
  assert.equal(stillRunning.pid, first.pid);

  // Stop and test concurrent no-arg vs explicit-flag launch: both must never silently reuse with mismatched flags.
  await runCliSubcommand(['daemon', 'stop']);
  const results = await Promise.allSettled([
    runCliSubcommand(['daemon', 'start']),
    runCliSubcommand(['daemon', 'start', '--read-only']),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  // Either no-arg won and --read-only rejected (1 fulfilled, 1 rejected),
  // OR --read-only won first and no-arg legitimately reused it (2 fulfilled with same PID).
  assert.ok(fulfilled.length >= 1);
  if (rejected.length === 1) {
    assert.equal(results[1]!.status, 'rejected');
    assert.match(String((results[1] as PromiseRejectedResult).reason), /already running/);
  } else {
    assert.equal(fulfilled.length, 2);
    const p0 = JSON.parse(
      (results[0] as PromiseFulfilledResult<{ stdout: string }>).value.stdout,
    ) as {
      pid: number;
    };
    const p1 = JSON.parse(
      (results[1] as PromiseFulfilledResult<{ stdout: string }>).value.stdout,
    ) as {
      pid: number;
    };
    assert.equal(p0.pid, p1.pid);
  }
});

test('act --stdin keeps 1 MiB raw JSON read guard while rejecting >256 KiB wire frames with actionable error', async (t) => {
  const token = 'f'.repeat(40);
  const server = await startBrowserMcpSocketServer({ tokens: { [token]: 'cli-size-user' } });
  t.after(() => server.close());
  const conn = { path: server.path, token, leaseId: 'cli-size-test' };

  // 1. Pretty-printed JSON > 256 KiB raw (under 1 MiB) that compacts well under 256 KiB succeeds.
  const paddedAct = { steps: Array.from({ length: 10 }, () => ({ action: 'wait', ms: 1 })) };
  const prettyPayload = JSON.stringify(paddedAct, null, 2) + ' '.repeat(270_000);
  assert.ok(Buffer.byteLength(prettyPayload, 'utf8') > 256 * 1024);
  const prettyRes = await runCliSubcommand(['act', '--stdin', '--json'], conn, prettyPayload);
  // Reaches server cleanly (fails only because no browser is open, not frame/size error).
  assert.equal(prettyRes.exitCode, 1);
  assert.match(prettyRes.stderr ?? '', /No browser yet|browser_navigate/i);

  // 2. Compacted payload > 256 KiB wire frame fails with explicit RangeError (not "Connection closed").
  const hugeAct = JSON.stringify({
    steps: [
      { action: 'fill', ref: 'e1', text: 'x'.repeat(90_000) },
      { action: 'fill', ref: 'e1', text: 'y'.repeat(90_000) },
      { action: 'fill', ref: 'e1', text: 'z'.repeat(90_000) },
    ],
  });
  await assert.rejects(
    () => runCliSubcommand(['act', '--stdin', '--json'], conn, hugeAct),
    (err: unknown) => {
      assert.ok(err instanceof RangeError);
      assert.match(err.message, /exceeds the 262144-byte limit/);
      assert.match(err.message, /textFile/);
      return true;
    },
  );
});

test('CLI HTTP startup log prints effective leaseIdleMs, sessionIdleMs, source, and maxSessionsPerLease', async (t) => {
  const { spawn } = await import('node:child_process');
  const cliEntry = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  const token = 'l'.repeat(40);
  const child = spawn(
    process.execPath,
    [cliEntry, '--http', '--port', '0', '--lease-idle-ms', '28800000'],
    {
      env: { ...process.env, STEALTHCDP_MCP_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  let stderr = '';
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(
      () => rejectUrl(new Error(`Timed out waiting for HTTP startup: ${stderr}`)),
      10_000,
    );
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      const m = /Local HTTP listening at (http:\/\/[^\s/]+)\/mcp/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]!);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`CLI exited early (${code}): ${stderr}`));
    });
  });
  assert.match(stderr, /leaseIdleMs=28800000ms/);
  assert.match(stderr, /sessionIdleMs=28800000ms \(lease\)/);
  assert.match(stderr, /maxSessionsPerLease=16/);

  const shutdownRes = await fetch(`${url}/admin/shutdown`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(shutdownRes.status, 202);
  await new Promise<void>((done) => child.once('exit', () => done()));
});

test('npm packaging keeps Mermaid on GitHub while shipping English Mermaid-free README with GitHub URLs to npm', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
    files?: string[];
  };
  assert.ok(pkg.files?.includes('README.md'));
  assert.equal(pkg.files?.includes('README.zh-CN.md'), false);

  const githubReadme = await readFile(join(ROOT, 'README.md'), 'utf8');
  assert.match(githubReadme, /^```mermaid\b/m);

  const npmReadme = renderNpmReadme(githubReadme);
  assert.doesNotMatch(npmReadme, /^```mermaid\b/m);
  assert.match(npmReadme, /\| Layer \| Package \/ Binary \| Responsibility \|/);
  assert.match(
    npmReadme,
    /\[简体中文\]\(https:\/\/github\.com\/jaykwok\/stealthcdp\/blob\/main\/README\.zh-CN\.md\)/,
  );
  assert.match(
    npmReadme,
    /\[Core API\]\(https:\/\/github\.com\/jaykwok\/stealthcdp\/blob\/main\/docs\/api\.md\)/,
  );
  assert.match(
    npmReadme,
    /\[CHANGELOG\.md\]\(https:\/\/github\.com\/jaykwok\/stealthcdp\/blob\/main\/CHANGELOG\.md\)/,
  );
  assert.match(npmReadme, /await using browser = await Browser\.launch/);
});
