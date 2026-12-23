import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { XvfbOptions } from '../optional/xvfb.ts';
import { access, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  DisconnectedError,
  ReleaseUncertainError,
  StealthCdpError,
  TimeoutError,
} from '../errors.ts';
export { ReleaseUncertainError } from '../errors.ts';
import { abortReason, bounded, type WaitOptions } from '../utils.ts';
import type { StartupProcessDiagnostics } from './startup.ts';
/** Marks a StealthCdpError for a command the helper refused or never received. */
const COMMAND_NOT_PERFORMED = Symbol('COMMAND_NOT_PERFORMED');
function commandNotPerformed(message: string, options?: ErrorOptions): StealthCdpError {
  const error = new StealthCdpError(message, options);
  (error as unknown as Record<symbol, boolean>)[COMMAND_NOT_PERFORMED] = true;
  return error;
}
function isCommandNotPerformed(error: unknown): boolean {
  return (
    error instanceof StealthCdpError &&
    (error as unknown as Record<symbol, boolean>)[COMMAND_NOT_PERFORMED] === true
  );
}

const compiledWindowsHelpers = new Map<string, Promise<string>>();

async function resolveCachedWindowsGuardian(
  sourcePath: string,
  options: WaitOptions,
): Promise<string> {
  const source = await readFile(sourcePath, 'utf8');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const cacheDir = join(process.env.LOCALAPPDATA ?? tmpdir(), 'stealthcdp', 'guardian-cache');
  const cachedExe = join(cacheDir, `guardian-${hash}.exe`);
  try {
    await access(cachedExe);
    return cachedExe;
  } catch {}
  let inflight = compiledWindowsHelpers.get(hash);
  if (!inflight) {
    inflight = (async () => {
      await mkdir(cacheDir, { recursive: true });
      try {
        await access(cachedExe);
        return cachedExe;
      } catch {}
      const tempExe = join(
        cacheDir,
        `guardian-${hash}-${process.pid}-${randomUUID().slice(0, 8)}.exe`,
      );
      try {
        await promisify(execFile)(
          join(
            process.env.SystemRoot ?? 'C:\\Windows',
            'System32/WindowsPowerShell/v1.0/powershell.exe',
          ),
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference='Stop'; Add-Type -Path $env:STEALTHCDP_GUARDIAN_SOURCE -ReferencedAssemblies System.Web.Extensions -OutputAssembly $env:STEALTHCDP_GUARDIAN_OUTPUT -OutputType ConsoleApplication",
          ],
          {
            windowsHide: true,
            timeout: 15000,
            encoding: 'utf8',
            maxBuffer: 16384,
            env: {
              ...process.env,
              STEALTHCDP_GUARDIAN_SOURCE: sourcePath,
              STEALTHCDP_GUARDIAN_OUTPUT: tempExe,
            },
          },
        );
        try {
          await rename(tempExe, cachedExe);
        } catch (err) {
          await rm(tempExe, { force: true }).catch(() => {});
          await access(cachedExe).catch(() => {
            throw err;
          });
        }
        return cachedExe;
      } catch (error) {
        await rm(tempExe, { force: true }).catch(() => {});
        const execError = error as NodeJS.ErrnoException & { killed?: boolean };
        if (execError.killed)
          throw new TimeoutError('Compiling Windows guardian timed out', { cause: error });
        throw new StealthCdpError(
          `Could not compile Windows guardian: ${String(error).slice(-16384)}`,
          { cause: error },
        );
      }
    })();
    compiledWindowsHelpers.set(hash, inflight);
    const clear = () => {
      if (compiledWindowsHelpers.get(hash) === inflight) compiledWindowsHelpers.delete(hash);
    };
    void inflight.then(clear, clear);
  }
  return bounded(inflight, options, 'Windows guardian compilation');
}
/** @internal Chrome never inherits the host's private control pipes. */
export class Guardian {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly stopped: Promise<void>;
  private state: StartupProcessDiagnostics = {
    exited: false,
    exitCode: null,
    signal: null,
    stderr: '',
    stderrStatus: 'captured',
  };
  private sequence = 0;
  private requests = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
  private failure?: Error;
  private released = false;
  private closing?: Promise<void>;
  static async create(
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    options: WaitOptions = {},
    virtualDisplay?: XvfbOptions,
  ): Promise<Guardian> {
    if (options.signal?.aborted) throw abortReason(options.signal);
    const windows = process.platform === 'win32';
    const helper = fileURLToPath(
      new URL(
        windows
          ? './windows-guardian.cs'
          : import.meta.url.endsWith('.ts')
            ? './posix-guardian.ts'
            : './posix-guardian.js',
        import.meta.url,
      ),
    );
    const executableHelper = windows
      ? await resolveCachedWindowsGuardian(helper, options)
      : process.execPath;
    if (options.signal?.aborted) throw abortReason(options.signal);
    // Chrome-specific env overrides must not change helper compilation/runtime configuration,
    // and modules preloaded into the helper must not write into its protocol on stdout.
    const helperEnv = { ...process.env };
    delete helperEnv.NODE_OPTIONS;
    const child = spawn(executableHelper, windows ? [] : [helper], {
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: helperEnv,
    });
    return new Guardian(child, executable, args, env, virtualDisplay);
  }
  private constructor(
    child: ChildProcess,
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    virtualDisplay?: XvfbOptions,
  ) {
    this.child = child;
    let ready!: () => void;
    let failed!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    void this.ready.catch(() => {});
    const fail = (error: Error) => {
      if (this.failure || this.released) return;
      this.failure = error;
      failed(error);
      for (const request of this.requests.values()) request.reject(error);
      this.requests.clear();
    };
    let helperStderr = '';
    let hasChromeStderr = false;
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (text: string) => {
      helperStderr = (helperStderr + text).slice(-16384);
      if (!hasChromeStderr) this.state.stderr = helperStderr;
    });
    this.child.stdin!.on('error', fail);
    this.child.on('error', fail);
    this.stopped = new Promise<void>((resolve) => {
      this.child.once('close', (code) => {
        if (this.released && code === 0) this.state.exited = true;
        const detail = hasChromeStderr ? this.state.stderr : helperStderr;
        if (!hasChromeStderr && helperStderr) this.state.stderr = helperStderr;
        fail(new DisconnectedError(`Browser guardian exited (${code}): ${detail}`));
        resolve();
      });
    });
    const lines = createInterface({ input: this.child.stdout! });
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line) as {
          type: string;
          id?: number;
          pid?: number;
          exitCode?: number | null;
          signal?: NodeJS.Signals | null;
          stderr?: string;
          error?: string;
        };
        if (message.stderr !== undefined) {
          const decoded = Buffer.from(message.stderr, 'base64').toString('utf8').slice(-16384);
          if (decoded) {
            hasChromeStderr = true;
            this.state.stderr = decoded;
          } else if (!hasChromeStderr) {
            this.state.stderr = helperStderr;
          }
        }
        if (message.type === 'started') {
          this.state.pid = message.pid;
          ready();
        } else if (message.type === 'exited') {
          this.state.exited = true;
          this.state.exitCode = message.exitCode ?? null;
          this.state.signal = message.signal ?? null;
        } else if (message.type === 'error' && message.id === undefined)
          // An error that names a command refuses only that command, answered below.
          fail(new StealthCdpError(message.error ?? 'Browser guardian failed'));
        if (message.id !== undefined) {
          const request = this.requests.get(message.id);
          this.requests.delete(message.id);
          if (message.error) request?.reject(commandNotPerformed(message.error));
          else request?.resolve();
        }
      } catch (error) {
        fail(new StealthCdpError('Invalid browser guardian response', { cause: error }));
      }
    });
    this.child.stdin!.write(JSON.stringify({ executable, args, env, virtualDisplay }) + '\n');
  }
  get diagnostics(): StartupProcessDiagnostics {
    return { ...this.state };
  }
  async waitReady(options: WaitOptions): Promise<void> {
    await bounded(this.ready, options, 'Browser guardian startup');
  }
  private async request(command: string, timeout = 5000): Promise<void> {
    if (this.failure)
      throw commandNotPerformed(`Browser guardian ${command} not sent`, {
        cause: this.failure,
      });
    const id = ++this.sequence;
    const response = new Promise<void>((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      this.child.stdin!.write(JSON.stringify({ command, id }) + '\n', (error) => {
        if (error)
          reject(commandNotPerformed(`Browser guardian ${command} not sent`, { cause: error }));
      });
    });
    try {
      await bounded(response, { timeout }, `Browser guardian ${command}`);
    } finally {
      this.requests.delete(id);
    }
  }
  async snapshot(): Promise<void> {
    if (!this.failure && !this.released) await this.request('snapshot', 1000).catch(() => {});
  }
  /**
   * Hands Chrome over. A command the helper refused or never received leaves Chrome supervised;
   * any other failure is uncertain.
   */
  async release(): Promise<void> {
    if (this.state.exited) throw commandNotPerformed('Browser already exited');
    try {
      await this.request('release');
    } catch (error) {
      if (isCommandNotPerformed(error)) throw error;
      // Helpers report an exit only while unreleased. The Windows helper stops reading commands
      // once Chrome exits, so a release that raced the exit ends with the helper unanswered.
      if (this.state.exited) throw commandNotPerformed('Browser already exited', { cause: error });
      // EOF kills an uncommitted browser; committed release survives. Never send terminate.
      this.disconnect();
      throw new ReleaseUncertainError(
        'Guardian release acknowledgement lost; browser may have been released. Reconnect using browser.endpoint to inspect it.',
        { cause: error },
      );
    }
    this.released = true;
    this.disconnect();
  }
  private disconnect(): void {
    this.child.stdin?.destroy();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    this.child.unref();
  }
  /** A failed close is not cached, so a later close() can wait again. */
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      // EOF is the cleanup command (including while Chrome is still spawning).
      this.child.stdin?.end();
      await bounded(this.stopped, { timeout: 15000 }, 'Browser guardian cleanup');
      if (!this.state.exited && this.state.pid) {
        throw new DisconnectedError('Guardian stopped without confirming browser exit');
      }
    })().catch((error: unknown) => {
      this.closing = undefined;
      throw error;
    }));
  }
}
