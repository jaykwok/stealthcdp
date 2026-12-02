import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expect } from '../fixtures/expect.ts';
import { Browser } from '../../src/browser/browser.ts';
import { isEncryptedState, decryptState } from '../../src/browser/state-crypto.ts';
import { runCliSubcommand } from '../../src/mcp/cli-client.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { ScriptedChrome } from '../../src/testing/index.ts';
import { removeTree } from '../../src/utils.ts';
import { PACKAGE } from '../../src/version.ts';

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
  const target = fileURLToPath(new URL('../../src/mcp/cli.ts', import.meta.url));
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

test('CLI close honors --tab without closing the whole browser and supports --all', async (t) => {
  const chrome = await ScriptedChrome.start();
  t.after(() => chrome.close());
  chrome.handle('Page.bringToFront', () => {});

  const browser = await chrome.connect();
  t.after(() => browser.close().catch(() => {}));
  t.mock.method(Browser, 'launch', async () => browser);

  const token = 'd'.repeat(40);
  const socketServer = await startBrowserMcpSocketServer({
    tokens: { [token]: 'cli-close-user' },
  });
  t.after(() => socketServer.close());

  const conn = { path: socketServer.path, token, leaseId: 'cli-close-test' };
  const open1 = await runCliSubcommand(['open', '--json'], conn);
  const open2 = await runCliSubcommand(['open', '--json'], conn);
  const tab1 = (JSON.parse(open1.stdout) as { tabId: string }).tabId;
  const tab2 = (JSON.parse(open2.stdout) as { tabId: string }).tabId;
  assert.notEqual(tab1, tab2);

  // `close --tab <id>` closes ONLY the targeted tab, keeping the browser and other tab open.
  const closeTabOut = await runCliSubcommand(['close', '--tab', tab1, '--json'], conn);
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

  // Conflicting arguments fail explicitly.
  await expect(runCliSubcommand(['close', '--all', '--tab', tab2], conn)).rejects.toThrow(
    TypeError,
  );
  await expect(runCliSubcommand(['close', '--bogus'], conn)).rejects.toThrow(/Unknown option/);

  // `close --all` works both standalone and with `--json`.
  const closeAllOut = await runCliSubcommand(['close', '--all'], conn);
  assert.equal(closeAllOut.exitCode, 0, closeAllOut.stderr);
  const tabsFinal = JSON.parse((await runCliSubcommand(['tabs', '--json'], conn)).stdout) as {
    connected: boolean;
  };
  assert.equal(tabsFinal.connected, false);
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

test('encrypted state uses SCDPSTA1 magic header and rejects unknown headers', async () => {
  const unknownMagic = Buffer.concat([Buffer.from('LEGACY01', 'latin1'), Buffer.alloc(64)]);
  assert.equal(isEncryptedState(unknownMagic), false);
  await assert.rejects(decryptState(unknownMagic, new Uint8Array(32)), TypeError);
});
