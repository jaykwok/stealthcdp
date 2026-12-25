import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fsPromises, { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import net, { createServer as createNetServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCliSubcommand } from '../../src/cli/index.ts';
import { main } from '../../src/cli/main.ts';
import { startBrowserMcpSocketServer } from '../../src/mcp/socket.ts';
import { removeTree } from '../../src/utils.ts';

test('daemon status uses zero-lease ping, falls back for legacy daemons without ping, refuses unresponsive replacement, and cleans up failed state writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-daemon-life-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  t.after(async () => {
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    await removeTree(dir);
  });

  // 1. Zero-lease daemon status under maxLeases: 1.
  const state1 = join(dir, 'zero-lease.json');
  process.env.STEALTHCDP_CLI_STATE = state1;
  const token1 = randomBytes(24).toString('hex');
  const server = await startBrowserMcpSocketServer({
    tokens: { [token1]: 'cli' },
    browser: { maxLeases: 1 },
  });
  t.after(() => server.close());
  await writeFile(
    state1,
    JSON.stringify({ pid: process.pid, path: server.path, token: token1, startedAt: Date.now() }),
    { mode: 0o600 },
  );

  const st1 = await runCliSubcommand(['daemon', 'status']);
  assert.equal(st1.exitCode, 0);
  const st1Json = JSON.parse(st1.stdout) as {
    running: boolean;
    pid: number;
    path: string;
    statePath: string;
    version: string;
    config: { maxLeases: number; maxConcurrentTabs: number };
  };
  assert.equal(st1Json.running, true);
  assert.equal(st1Json.pid, process.pid);
  assert.equal(st1Json.path, server.path);
  assert.equal(st1Json.statePath, state1);
  assert.equal(typeof st1Json.version, 'string');
  assert.equal(st1Json.config.maxLeases, 1);
  assert.equal(st1Json.config.maxConcurrentTabs, 4);
  assert.equal(server.manager.stats().leases, 0);

  const toolsOut = await runCliSubcommand(['tools', '--lease', 'work'], {
    path: server.path,
    token: token1,
  });
  assert.equal(toolsOut.exitCode, 0);
  assert.equal(server.manager.stats().leases, 1);

  // Even with the single lease occupied, daemon status still succeeds cleanly.
  const st2 = await runCliSubcommand(['daemon', 'status']);
  assert.equal(st2.exitCode, 0);
  assert.equal((JSON.parse(st2.stdout) as { running: boolean }).running, true);
  assert.equal(server.manager.stats().leases, 1);

  // 2. Legacy daemon fallback: rejects `action: "ping"` by closing, accepts normal MCP handshake.
  const legacyPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-legacy-${randomBytes(6).toString('hex')}`
      : join(dir, 'legacy.sock');
  const legacyToken = randomBytes(24).toString('hex');
  const seenActions: Array<string | undefined> = [];
  const legacyServer = createNetServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const parsed = JSON.parse(line) as {
          type?: string;
          action?: string;
          leaseId?: string;
          id?: number;
          method?: string;
          params?: { protocolVersion?: string };
        };
        if (parsed.type === 'stealthcdp-auth') {
          seenActions.push(parsed.action);
          if (parsed.action === 'ping') {
            sock.end();
            return;
          }
          sock.write(
            JSON.stringify({
              type: 'stealthcdp-auth',
              leaseId: parsed.leaseId ?? 'cli',
              pid: process.pid,
            }) + '\n',
          );
          continue;
        }
        if (parsed.method === 'initialize') {
          sock.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                protocolVersion: parsed.params?.protocolVersion ?? '2025-11-25',
                capabilities: {},
                serverInfo: { name: 'legacy', version: '0.4.0' },
              },
            }) + '\n',
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) => legacyServer.listen(legacyPath, resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
  });
  const state2 = join(dir, 'legacy.json');
  process.env.STEALTHCDP_CLI_STATE = state2;
  await writeFile(
    state2,
    JSON.stringify({
      pid: process.pid,
      path: legacyPath,
      token: legacyToken,
      startedAt: Date.now(),
    }),
    { mode: 0o600 },
  );
  const legacyStatus = await runCliSubcommand(['daemon', 'status']);
  assert.equal(legacyStatus.exitCode, 0);
  assert.equal((JSON.parse(legacyStatus.stdout) as { running: boolean }).running, true);
  assert.equal(seenActions[0], 'ping');
  assert.equal(seenActions[1], undefined);

  // 3. Unresponsive live daemon: refuses to replace socket or overwrite state file.
  const silentPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\stealthcdp-silent-${randomBytes(6).toString('hex')}`
      : join(dir, 'silent.sock');
  const silentToken = randomBytes(24).toString('hex');
  const silentSockets = new Set<import('node:net').Socket>();
  const silentServer = createNetServer((sock) => {
    silentSockets.add(sock);
    sock.once('close', () => silentSockets.delete(sock));
  });
  await new Promise<void>((resolve) => silentServer.listen(silentPath, resolve));
  t.after(async () => {
    for (const sock of silentSockets) sock.destroy();
    await new Promise<void>((resolve) => silentServer.close(() => resolve()));
  });
  const state3 = join(dir, 'silent.json');
  const state3Json = JSON.stringify({
    pid: process.pid,
    path: silentPath,
    token: silentToken,
    startedAt: Date.now(),
  });
  process.env.STEALTHCDP_CLI_STATE = state3;
  await writeFile(state3, state3Json, { mode: 0o600 });
  await assert.rejects(
    runCliSubcommand(['daemon', 'start']),
    /still alive but unresponsive.*retry shortly/,
  );
  assert.equal(await readFile(state3, 'utf8'), state3Json);

  // 4. Non-empty / malformed reply and delayed disconnect must NOT fall back to legacy MCP handshake.
  for (const mode of ['invalid-json', 'delayed-close'] as const) {
    const badPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\stealthcdp-${mode}-${randomBytes(6).toString('hex')}`
        : join(dir, `${mode}.sock`);
    const badToken = randomBytes(24).toString('hex');
    let connections = 0;
    const badServer = createNetServer((sock) => {
      connections++;
      sock.once('data', () => {
        if (mode === 'invalid-json') {
          sock.end('not-json\n');
        } else {
          setTimeout(() => sock.end(), 400);
        }
      });
    });
    await new Promise<void>((resolve) => badServer.listen(badPath, resolve));
    t.after(async () => {
      await new Promise<void>((resolve) => badServer.close(() => resolve()));
    });
    const badState = join(dir, `${mode}.json`);
    const badJson = JSON.stringify({
      pid: process.pid,
      path: badPath,
      token: badToken,
      startedAt: Date.now(),
    });
    process.env.STEALTHCDP_CLI_STATE = badState;
    await writeFile(badState, badJson, { mode: 0o600 });
    await assert.rejects(
      runCliSubcommand(['daemon', 'start']),
      /still alive but unresponsive/,
      `${mode} must not replace live daemon`,
    );
    assert.equal(connections, 1, `${mode} must not fall back to legacy handshake`);
    assert.equal(await readFile(badState, 'utf8'), badJson);
  }

  // 5. EBUSY / non-ENOENT state file read errors must fail cleanly without spawning or deleting state.
  const ebusyState = join(dir, 'ebusy.json');
  const ebusyJson = JSON.stringify({
    pid: process.pid,
    path: server.path,
    token: token1,
    startedAt: Date.now(),
  });
  await writeFile(ebusyState, ebusyJson, { mode: 0o600 });
  process.env.STEALTHCDP_CLI_STATE = ebusyState;
  const origReadFile = fsPromises.readFile;
  let spawnCallsOnBusy = 0;
  const origSpawnBusy = childProcess.spawn;
  const busyReadSpy = t.mock.method(
    fsPromises,
    'readFile',
    async (...args: Parameters<typeof fsPromises.readFile>) => {
      if (String(args[0]) === ebusyState) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return origReadFile(...args);
    },
  );
  const busySpawnSpy = t.mock.method(
    childProcess,
    'spawn',
    (...args: Parameters<typeof childProcess.spawn>) => {
      spawnCallsOnBusy++;
      return origSpawnBusy(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runCliSubcommand(['daemon', 'start']),
      /Failed to read stealthcdp daemon state.*EBUSY/,
    );
    await assert.rejects(
      runCliSubcommand(['daemon', 'stop']),
      /Failed to read stealthcdp daemon state.*EBUSY/,
    );
    await assert.rejects(
      runCliSubcommand(['daemon', 'status']),
      /Failed to read stealthcdp daemon state.*EBUSY/,
    );
  } finally {
    busyReadSpy.mock.restore();
    busySpawnSpy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(spawnCallsOnBusy, 0, 'EBUSY state read error must never spawn a replacement daemon');
  assert.equal(
    await readFile(ebusyState, 'utf8'),
    ebusyJson,
    'EBUSY state read error must preserve daemon state file untouched',
  );

  // 6. Spawned daemon is cleanly shut down if writeDaemonStateAtomically fails after child readiness.
  const state4File = join(dir, 'rename-fail-state.json');
  process.env.STEALTHCDP_CLI_STATE = state4File;
  let spawnedPid: number | undefined;
  const origSpawn = childProcess.spawn;
  const origRename = fsPromises.rename;
  const spawnSpy = t.mock.method(
    childProcess,
    'spawn',
    (...args: Parameters<typeof childProcess.spawn>) => {
      const child = origSpawn(...args);
      spawnedPid = child.pid;
      return child;
    },
  );
  const renameSpy = t.mock.method(
    fsPromises,
    'rename',
    async (...args: Parameters<typeof fsPromises.rename>) => {
      if (String(args[1]) === state4File) {
        throw Object.assign(new Error('EPERM: simulated atomic state commit failure'), {
          code: 'EPERM',
        });
      }
      return origRename(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(runCliSubcommand(['daemon', 'start']), /simulated atomic state commit/);
  } finally {
    spawnSpy.mock.restore();
    renameSpy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(spawnedPid && spawnedPid > 0, 'should have spawned a real daemon child');
  // Child must have been cleaned up and exited promptly.
  const deadline = Date.now() + 4000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(spawnedPid, 0);
    } catch {
      alive = false;
      break;
    }
    await sleep(50);
  }
  assert.equal(alive, false, 'spawned daemon child must exit when state file commit fails');

  // 7. State file with `ping: true` never falls back to legacy handshake even when maxConnections is full.
  const cappedToken = randomBytes(24).toString('hex');
  const cappedServer = await startBrowserMcpSocketServer({
    tokens: { [cappedToken]: 'cli' },
    maxConnections: 2,
    browser: { maxLeases: 1 },
  });
  t.after(() => cappedServer.close());
  const cappedState = join(dir, 'capped.json');
  await writeFile(
    cappedState,
    JSON.stringify({
      pid: process.pid,
      path: cappedServer.path,
      token: cappedToken,
      startedAt: Date.now(),
      ping: true,
    }),
    { mode: 0o600 },
  );
  process.env.STEALTHCDP_CLI_STATE = cappedState;
  const fillers: net.Socket[] = [];
  t.after(() => {
    for (const s of fillers) s.destroy();
  });
  for (let i = 0; i < 2; i++) {
    const s = net.createConnection(cappedServer.path);
    fillers.push(s);
    await once(s, 'connect');
  }
  // Count probe connections explicitly so the test cannot false-pass if a rejected fallback happened.
  const origCapConnect = net.createConnection;
  let probeConnects = 0;
  const capConnectSpy = t.mock.method(
    net,
    'createConnection',
    (...args: Parameters<typeof net.createConnection>) => {
      if (args[0] === cappedServer.path) probeConnects++;
      return origCapConnect(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    setTimeout(() => fillers[0]?.destroy(), 20);
    await runCliSubcommand(['daemon', 'status']);
  } finally {
    capConnectSpy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(
    probeConnects,
    1,
    'saturated ping-capable daemon must attempt only the single ping probe (no fallback)',
  );
  assert.equal(
    cappedServer.manager.stats().leases,
    0,
    'saturated ping-capable daemon must never trigger legacy fallback or occupy a lease',
  );
  for (const s of fillers) s.destroy();
  await sleep(40);
  const workAfterCap = await runCliSubcommand(['tools', '--lease', 'work'], {
    path: cappedServer.path,
    token: cappedToken,
  });
  assert.equal(workAfterCap.exitCode, 0);
  assert.equal(cappedServer.manager.stats().leases, 1);

  // 8. Windows named-pipe busy ENOENT retries while pipe exists (including AppContainer prefixes)
  //    and treats uncertain pipe enumeration (EACCES) as unresponsive rather than dead.
  if (process.platform === 'win32') {
    const busyToken = randomBytes(24).toString('hex');
    const busyServer = await startBrowserMcpSocketServer({
      tokens: { [busyToken]: 'cli' },
      browser: { maxLeases: 1 },
    });
    t.after(() => busyServer.close());
    const busyState = join(dir, 'win-busy.json');
    const busyJson = JSON.stringify({
      pid: process.pid,
      path: busyServer.path,
      token: busyToken,
      startedAt: Date.now(),
      ping: true,
    });
    await writeFile(busyState, busyJson, { mode: 0o600 });
    process.env.STEALTHCDP_CLI_STATE = busyState;

    const origConnect = net.createConnection;
    const origSpawnWin = childProcess.spawn;
    const origReaddir = fsPromises.readdir;
    let failCount = 2;
    let spawnCount = 0;
    let readdirMode: 'real' | 'appcontainer' | 'eacces' = 'real';
    const busyPipeShortName = busyServer.path.slice('\\\\.\\pipe\\'.length);
    const connectSpy = t.mock.method(
      net,
      'createConnection',
      (...args: Parameters<typeof net.createConnection>) => {
        if (args[0] === busyServer.path && failCount > 0) {
          failCount--;
          const fake = new net.Socket();
          queueMicrotask(() =>
            fake.destroy(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' })),
          );
          return fake;
        }
        return origConnect(...args);
      },
    );
    const spawnSpyWin = t.mock.method(
      childProcess,
      'spawn',
      (...args: Parameters<typeof childProcess.spawn>) => {
        spawnCount++;
        return origSpawnWin(...args);
      },
    );
    const readdirSpy = t.mock.method(
      fsPromises,
      'readdir',
      async (...args: Parameters<typeof fsPromises.readdir>) => {
        if (String(args[0]) === '\\\\.\\pipe\\') {
          if (readdirMode === 'appcontainer') {
            return [
              `Sessions\\1\\AppContainerNamedObjects\\S-1-15-2-1234\\${busyPipeShortName}`,
            ] as unknown as Awaited<ReturnType<typeof fsPromises.readdir>>;
          }
          if (readdirMode === 'eacces') {
            throw Object.assign(new Error('EACCES: pipe enum denied'), { code: 'EACCES' });
          }
        }
        return origReaddir(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      // (a) Transient busy ENOENT (2 failures then available): recovers and reuses existing daemon.
      const recovered = await runCliSubcommand(['daemon', 'start']);
      assert.equal(recovered.exitCode, 0);
      assert.equal((JSON.parse(recovered.stdout) as { pid: number }).pid, process.pid);
      assert.equal(spawnCount, 0);

      // (b) AppContainer-namespaced pipe entry: also recovers on transient busy ENOENT.
      readdirMode = 'appcontainer';
      failCount = 2;
      const recoveredAppContainer = await runCliSubcommand(['daemon', 'start']);
      assert.equal(recoveredAppContainer.exitCode, 0);
      assert.equal(spawnCount, 0);

      // (c) Persistent busy ENOENT while pipe still exists: refuses replacement and preserves state.
      readdirMode = 'real';
      failCount = 100;
      await assert.rejects(runCliSubcommand(['daemon', 'start']), /still alive but unresponsive/);
      assert.equal(spawnCount, 0);
      const stopBusy = await runCliSubcommand(['daemon', 'stop']);
      assert.equal(stopBusy.exitCode, 1);
      assert.equal(await readFile(busyState, 'utf8'), busyJson);

      // (d) Pipe enumeration EACCES while PID is alive: stays unresponsive and preserves state.
      readdirMode = 'eacces';
      failCount = 100;
      await assert.rejects(runCliSubcommand(['daemon', 'start']), /still alive but unresponsive/);
      assert.equal(spawnCount, 0);
      const stopEacces = await runCliSubcommand(['daemon', 'stop']);
      assert.equal(stopEacces.exitCode, 1);
      assert.equal(await readFile(busyState, 'utf8'), busyJson);
    } finally {
      connectSpy.mock.restore();
      spawnSpyWin.mock.restore();
      readdirSpy.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('STEALTHCDP_DAEMON_MODE=existing blocks implicit auto-start without side effects while preserving daemon/explicit/unresponsive paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stealthcdp-daemon-mode-'));
  const origState = process.env.STEALTHCDP_CLI_STATE;
  const origMode = process.env.STEALTHCDP_DAEMON_MODE;
  const origToken = process.env.STEALTHCDP_MCP_TOKEN;
  t.after(async () => {
    if (origState === undefined) delete process.env.STEALTHCDP_CLI_STATE;
    else process.env.STEALTHCDP_CLI_STATE = origState;
    if (origMode === undefined) delete process.env.STEALTHCDP_DAEMON_MODE;
    else process.env.STEALTHCDP_DAEMON_MODE = origMode;
    if (origToken === undefined) delete process.env.STEALTHCDP_MCP_TOKEN;
    else process.env.STEALTHCDP_MCP_TOKEN = origToken;
    await removeTree(dir);
  });

  // 1. Invalid STEALTHCDP_DAEMON_MODE rejects fast with TypeError before spawning or touching state.
  const missingDir = join(dir, 'never-created');
  const missingState = join(missingDir, 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = missingState;
  process.env.STEALTHCDP_DAEMON_MODE = 'exisitng';
  const origSpawn = childProcess.spawn;
  let spawnCalls = 0;
  const spawnSpy = t.mock.method(
    childProcess,
    'spawn',
    (...args: Parameters<typeof childProcess.spawn>) => {
      spawnCalls++;
      return origSpawn(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(runCliSubcommand(['tabs']), (err: unknown) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /Invalid STEALTHCDP_DAEMON_MODE="exisitng"/);
      return true;
    });
    assert.equal(spawnCalls, 0);
    await assert.rejects(() => stat(missingDir));

    // 2. STEALTHCDP_DAEMON_MODE=existing with no daemon fails fast without creating state dir, state file, or lock.
    process.env.STEALTHCDP_DAEMON_MODE = 'existing';
    await assert.rejects(
      runCliSubcommand(['tabs']),
      /No running stealthcdp daemon found.*STEALTHCDP_DAEMON_MODE=existing.*stealthcdp daemon start/,
    );
    assert.equal(spawnCalls, 0);
    await assert.rejects(() => stat(missingDir));

    // 3. Dead PID state file fails fast without spawning, creating locks, or modifying/deleting state.
    const deadPidDir = join(dir, 'dead-pid');
    await fsPromises.mkdir(deadPidDir, { recursive: true });
    const deadPidState = join(deadPidDir, 'daemon.json');
    const deadPidJson = JSON.stringify({
      pid: 999_999,
      path:
        process.platform === 'win32'
          ? '\\\\.\\pipe\\stealthcdp-dead-mode'
          : join(deadPidDir, 'dead.sock'),
      token: 'a'.repeat(40),
      startedAt: Date.now(),
      ping: true,
    });
    await writeFile(deadPidState, deadPidJson, { mode: 0o600 });
    process.env.STEALTHCDP_CLI_STATE = deadPidState;
    await assert.rejects(runCliSubcommand(['tabs']), /No running stealthcdp daemon found/);
    assert.equal(spawnCalls, 0);
    assert.equal(await readFile(deadPidState, 'utf8'), deadPidJson);
    assert.deepEqual(await readdir(deadPidDir), ['daemon.json']);

    // 4. Alive PID with dead socket fails fast without spawning, creating locks, or modifying state.
    const deadSockDir = join(dir, 'dead-sock');
    await fsPromises.mkdir(deadSockDir, { recursive: true });
    const deadSockState = join(deadSockDir, 'daemon.json');
    const deadSockJson = JSON.stringify({
      pid: process.pid,
      path:
        process.platform === 'win32'
          ? `\\\\.\\pipe\\stealthcdp-missing-${randomBytes(6).toString('hex')}`
          : join(deadSockDir, 'missing.sock'),
      token: 'b'.repeat(40),
      startedAt: Date.now(),
      ping: true,
    });
    await writeFile(deadSockState, deadSockJson, { mode: 0o600 });
    process.env.STEALTHCDP_CLI_STATE = deadSockState;
    await assert.rejects(runCliSubcommand(['tabs']), /No running stealthcdp daemon found/);
    assert.equal(spawnCalls, 0);
    assert.equal(await readFile(deadSockState, 'utf8'), deadSockJson);
    assert.deepEqual(await readdir(deadSockDir), ['daemon.json']);

    // 5. Unresponsive live daemon keeps existing retryable error and preserves state.
    const silentPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\stealthcdp-existing-silent-${randomBytes(6).toString('hex')}`
        : join(dir, 'existing-silent.sock');
    const silentSockets = new Set<net.Socket>();
    const silentServer = createNetServer((sock) => {
      silentSockets.add(sock);
      sock.once('close', () => silentSockets.delete(sock));
    });
    await new Promise<void>((resolve) => silentServer.listen(silentPath, resolve));
    t.after(async () => {
      for (const s of silentSockets) s.destroy();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    });
    const silentState = join(dir, 'existing-silent.json');
    const silentJson = JSON.stringify({
      pid: process.pid,
      path: silentPath,
      token: 'c'.repeat(40),
      startedAt: Date.now(),
      ping: true,
    });
    await writeFile(silentState, silentJson, { mode: 0o600 });
    process.env.STEALTHCDP_CLI_STATE = silentState;
    await assert.rejects(runCliSubcommand(['tabs']), /still alive but unresponsive/);
    assert.equal(spawnCalls, 0);
    assert.equal(await readFile(silentState, 'utf8'), silentJson);

    // 6. State file EBUSY read error still surfaces explicit I/O error.
    const origReadFile = fsPromises.readFile;
    const busyReadSpy = t.mock.method(
      fsPromises,
      'readFile',
      async (...args: Parameters<typeof fsPromises.readFile>) => {
        if (String(args[0]) === silentState) {
          throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        }
        return origReadFile(...args);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        runCliSubcommand(['tabs']),
        /Failed to read stealthcdp daemon state.*EBUSY/,
      );
      assert.equal(spawnCalls, 0);
    } finally {
      busyReadSpy.mock.restore();
      syncBuiltinESMExports();
    }

    // 7. Live running daemon connects cleanly under STEALTHCDP_DAEMON_MODE=existing,
    //    and explicit --socket-path, daemon status/stop, --help, and --version stay unaffected.
    const liveToken = randomBytes(24).toString('hex');
    const liveServer = await startBrowserMcpSocketServer({
      tokens: { [liveToken]: 'cli' },
      browser: { extensions: [] },
    });
    t.after(() => liveServer.close());
    const liveState = join(dir, 'live.json');
    await writeFile(
      liveState,
      JSON.stringify({
        pid: process.pid,
        path: liveServer.path,
        token: liveToken,
        startedAt: Date.now(),
        ping: true,
      }),
      { mode: 0o600 },
    );
    process.env.STEALTHCDP_CLI_STATE = liveState;
    const tabsLive = await runCliSubcommand(['tabs', '--json']);
    assert.equal(tabsLive.exitCode, 0);
    assert.equal((tabsLive.data as { connected: boolean }).connected, false);
    assert.equal(spawnCalls, 0);

    // Explicit --socket-path bypasses daemon state file even when state points to missing path.
    process.env.STEALTHCDP_CLI_STATE = missingState;
    process.env.STEALTHCDP_MCP_TOKEN = liveToken;
    const explicitSock = await runCliSubcommand([
      'tabs',
      '--socket-path',
      liveServer.path,
      '--json',
    ]);
    assert.equal(explicitSock.exitCode, 0);
    assert.equal(spawnCalls, 0);

    // daemon status, --help, and --version work unaffected under STEALTHCDP_DAEMON_MODE=existing.
    const stMissing = await runCliSubcommand(['daemon', 'status']);
    assert.equal(stMissing.exitCode, 0);
    assert.deepEqual(JSON.parse(stMissing.stdout), { running: false, statePath: missingState });
    const helpOut: string[] = [];
    const logMock = t.mock.method(console, 'log', (m?: unknown) => helpOut.push(String(m ?? '')));
    try {
      await main(['--help']);
      await main(['--version']);
    } finally {
      logMock.mock.restore();
    }
    assert.equal(helpOut.length, 2);
    assert.equal(spawnCalls, 0);
  } finally {
    spawnSpy.mock.restore();
    syncBuiltinESMExports();
  }

  // 8. Explicit `daemon start` and `daemon stop` still work normally when STEALTHCDP_DAEMON_MODE=existing,
  //    and `STEALTHCDP_DAEMON_MODE=""` or `auto` behaves as default auto mode.
  const startedState = join(dir, 'explicit-start', 'daemon.json');
  process.env.STEALTHCDP_CLI_STATE = startedState;
  process.env.STEALTHCDP_DAEMON_MODE = 'existing';
  const started = await runCliSubcommand(['daemon', 'start']);
  assert.equal(started.exitCode, 0);
  try {
    const tabsViaStarted = await runCliSubcommand(['tabs', '--json']);
    assert.equal(tabsViaStarted.exitCode, 0);
    process.env.STEALTHCDP_DAEMON_MODE = 'auto';
    const tabsAuto = await runCliSubcommand(['tabs', '--json']);
    assert.equal(tabsAuto.exitCode, 0);
    process.env.STEALTHCDP_DAEMON_MODE = '';
    const tabsEmpty = await runCliSubcommand(['tabs', '--json']);
    assert.equal(tabsEmpty.exitCode, 0);
  } finally {
    const stopped = await runCliSubcommand(['daemon', 'stop']);
    assert.equal(stopped.exitCode, 0);
  }
});
