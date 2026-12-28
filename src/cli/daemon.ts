import {
  daemonStatePath,
  ensureDaemonWithConfig,
  getDaemonStatus,
  resolveDaemonConnection,
  startOrReuseDaemon,
  stopLocalDaemon,
  type DaemonConnectionFlags,
  type DaemonConnectionOverride,
  type DaemonEnsureResult,
} from '../daemon/lifecycle.ts';

export type CliConnectionOverride = DaemonConnectionOverride;
export type CliConnectionFlags = DaemonConnectionFlags;
export type { DaemonEnsureResult };
export { daemonStatePath, ensureDaemonWithConfig, resolveDaemonConnection as resolveCliConnection };

export interface CliOutput {
  exitCode: number;
  stdout: string;
  stderr?: string;
  data?: unknown;
}

function stripOptionalJsonFlag(args: readonly string[], subcommand: string): string[] {
  const rest: string[] = [];
  let sawJson = false;
  for (const arg of args) {
    if (arg === '--json') {
      if (sawJson)
        throw new TypeError(`Duplicate option --json in stealthcdp daemon ${subcommand}`);
      sawJson = true;
      continue;
    }
    rest.push(arg);
  }
  return rest;
}

export async function handleDaemonCommand(
  rest: readonly string[],
  signal?: AbortSignal,
): Promise<CliOutput> {
  signal?.throwIfAborted();
  const sub = rest[0] ?? 'status';
  const statePath = daemonStatePath();
  if (sub === 'status') {
    const extra = stripOptionalJsonFlag(rest.slice(1), 'status');
    if (extra.length > 0) {
      throw new TypeError(
        `stealthcdp daemon status does not accept extra arguments: ${extra.join(' ')}`,
      );
    }
    const info = await getDaemonStatus(signal);
    return { exitCode: 0, stdout: JSON.stringify(info), data: info };
  }
  if (sub === 'stop') {
    const extra = stripOptionalJsonFlag(rest.slice(1), 'stop');
    if (extra.length > 0) {
      throw new TypeError(
        `stealthcdp daemon stop does not accept extra arguments: ${extra.join(' ')}`,
      );
    }
    const outcome = await stopLocalDaemon(signal);
    if (!outcome.ok) {
      return { exitCode: 1, stdout: '', stderr: outcome.error };
    }
    const data = { stopped: outcome.stopped };
    return { exitCode: 0, stdout: JSON.stringify(data), data };
  }
  if (sub === 'start') {
    const launchFlags = stripOptionalJsonFlag(rest.slice(1), 'start');
    const { record, probe } = await startOrReuseDaemon(launchFlags, { signal });
    const info = {
      running: true,
      pid: record.pid,
      path: record.path,
      statePath,
      ...(probe.version !== undefined ? { version: probe.version } : {}),
      ...(probe.config !== undefined ? { config: probe.config } : {}),
      ...(probe.concurrency !== undefined ? { concurrency: probe.concurrency } : {}),
    };
    return { exitCode: 0, stdout: JSON.stringify(info), data: info };
  }
  if (sub === 'ensure') {
    let restartOnMismatch = false;
    const rawFlags = stripOptionalJsonFlag(rest.slice(1), 'ensure');
    const launchFlags: string[] = [];
    for (const arg of rawFlags) {
      if (arg === '--restart-on-mismatch') {
        if (restartOnMismatch) {
          throw new TypeError('Duplicate option --restart-on-mismatch in stealthcdp daemon ensure');
        }
        restartOnMismatch = true;
        continue;
      }
      launchFlags.push(arg);
    }
    const { result: ensured } = await ensureDaemonWithConfig(launchFlags, {
      restartOnMismatch,
      signal,
    });
    const rendered = JSON.stringify(ensured);
    const ok = ensured.action !== 'mismatch';
    return {
      exitCode: ok ? 0 : 1,
      stdout: ok ? rendered : '',
      ...(ok ? {} : { stderr: rendered }),
      data: ensured,
    };
  }
  throw new TypeError(`Unknown daemon subcommand: ${sub} (use start|ensure|stop|status)`);
}
