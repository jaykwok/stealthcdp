import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { TimeoutError, StealthCdpError, UnsupportedError } from '../errors.ts';
import { abortReason, bounded, timeoutValue, type WaitOptions } from '../utils.ts';

/**
 * @internal True when signalling an owned process group indicates no live member remains.
 * macOS reports `EPERM` rather than `ESRCH` when only zombies remain in our own group.
 */
export function isGroupGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ESRCH' || (code === 'EPERM' && process.platform === 'darwin');
}
const exitHooks = new Set<() => void>();
const runExitHooks = (): void => {
  for (const hook of exitHooks) {
    try {
      hook();
    } catch {}
  }
};
/** @internal Registers a synchronous process `exit` hook via one shared listener; returns an unsubscribe callback. */
export function onProcessExit(fn: () => void): () => void {
  if (!exitHooks.size) process.on('exit', runExitHooks);
  exitHooks.add(fn);
  return () => {
    if (exitHooks.delete(fn) && !exitHooks.size) process.off('exit', runExitHooks);
  };
}

export interface XvfbOptions {
  /** `WIDTHxHEIGHTxDEPTH`; 1920x1080x24 by default. */
  screen?: string;
  /** How long Xvfb may take to report its display; 10 s by default. */
  timeout?: number;
  /** Path or name of the Xvfb program; `Xvfb` on PATH by default. */
  executable?: string;
}
export interface XvfbStartOptions extends XvfbOptions, WaitOptions {
  /** Ends the server when this process exits. On by default. */
  bound?: boolean;
}

const COOKIE_NAME = 'MIT-MAGIC-COOKIE-1';
const FAMILY_WILD = 0xffff;
const STOP_GRACE = 2_000;

/** Throws when these options cannot start a server on this platform. */
export function checkXvfbOptions(options: XvfbOptions): void {
  if (process.platform !== 'linux')
    throw new UnsupportedError('virtualDisplay is only supported on Linux');
  if (options.screen !== undefined && !/^\d{2,5}x\d{2,5}x(8|16|24)$/.test(options.screen))
    throw new RangeError('screen must look like 1920x1080x24');
  if (options.timeout !== undefined) {
    timeoutValue(options.timeout);
    if (options.timeout <= 0) throw new RangeError('timeout must be a positive number');
  }
}

/** One record of an Xauthority file, for any host. An empty `display` matches every display. */
export function xauthRecord(display: string, cookie: Uint8Array): Buffer {
  const field = (bytes: Uint8Array) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(FAMILY_WILD);
  return Buffer.concat([
    family,
    field(Buffer.alloc(0)),
    field(Buffer.from(display, 'latin1')),
    field(Buffer.from(COOKIE_NAME, 'latin1')),
    field(cookie),
  ]);
}

/**
 * An Xvfb server on a display it picks itself, reported through -displayfd so that no number is
 * guessed. Clients need the cookie in the file named by `env.XAUTHORITY`; TCP is off.
 */
export class XvfbSession {
  readonly display: string;
  readonly env: { DISPLAY: string; XAUTHORITY: string };
  private readonly child: ChildProcess;
  private readonly directory: string;
  private readonly exited: Promise<void>;
  private unbindExit?: () => void;
  private stopping?: Promise<void>;
  private constructor(
    child: ChildProcess,
    directory: string,
    number: string,
    exited: Promise<void>,
  ) {
    this.child = child;
    this.directory = directory;
    this.exited = exited;
    this.display = `:${number}`;
    this.env = { DISPLAY: this.display, XAUTHORITY: join(directory, 'client') };
  }
  static async start(options: XvfbStartOptions = {}): Promise<XvfbSession> {
    checkXvfbOptions(options);
    if (options.signal?.aborted) throw abortReason(options.signal);
    const directory = await mkdtemp(join(tmpdir(), 'stealthcdp-xvfb-'));
    const log = join(directory, 'log');
    let child: ChildProcess | undefined;
    try {
      const cookie = randomBytes(16);
      const serverAuth = join(directory, 'server');
      await writeFile(serverAuth, xauthRecord('', cookie), { mode: 0o600 });
      // A file, not a pipe: the server may outlive this process and must not get SIGPIPE.
      // Nothing may yield between spawn() and the listeners below: a failed spawn reports on the
      // next tick, and with nobody listening that is an uncaught exception.
      const output = openSync(log, 'a', 0o600);
      try {
        child = spawn(
          options.executable ?? 'Xvfb',
          [
            '-displayfd',
            '3',
            '-nolisten',
            'tcp',
            '-auth',
            serverAuth,
            '-screen',
            '0',
            options.screen ?? '1920x1080x24',
          ],
          { stdio: ['ignore', 'ignore', output, 'pipe'], detached: true },
        );
      } finally {
        closeSync(output);
      }
      const started = child;
      const exited = new Promise<void>((resolve) => {
        started.once('close', () => resolve());
        started.once('error', () => resolve());
      });
      const number = await readDisplay(started, options, log);
      await writeFile(join(directory, 'client'), xauthRecord(number, cookie), { mode: 0o600 });
      const session = new XvfbSession(started, directory, number, exited);
      if (options.bound !== false) session.bind();
      else started.unref();
      return session;
    } catch (error) {
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const failed = child;
        const gone = new Promise<void>((resolve) => failed.once('close', () => resolve()));
        killGroup(failed, 'SIGKILL');
        await gone;
      }
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  private bind(): void {
    this.unbindExit ??= onProcessExit(() => this.endNow());
  }
  private unbind(): void {
    this.unbindExit?.();
    this.unbindExit = undefined;
  }
  /** @internal For process exit, where nothing can be awaited. */
  endNow(): void {
    try {
      killGroup(this.child, 'SIGKILL');
    } catch {}
    try {
      rmSync(this.directory, { recursive: true, force: true });
    } catch {}
  }
  /** Ends the server and removes its files. */
  stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      this.unbind();
      killGroup(this.child, 'SIGTERM');
      let timer!: NodeJS.Timeout;
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            killGroup(this.child, 'SIGKILL');
            resolve(this.exited);
          }, STOP_GRACE);
        }),
      ]);
      clearTimeout(timer);
      await rm(this.directory, { recursive: true, force: true });
    })().catch((error: unknown) => {
      this.stopping = undefined;
      throw error;
    }));
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  // Once it has exited its ID can be reused.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isGroupGone(error)) throw error;
  }
}

function readDisplay(child: ChildProcess, options: XvfbStartOptions, log: string): Promise<string> {
  const timeout = timeoutValue(options.timeout ?? 10_000);
  const pipe = child.stdio[3] as Readable;
  let text = '';
  let failed!: (error: Error) => void;
  let closed!: (code: number | null, signal: NodeJS.Signals | null) => void;
  let data!: (chunk: Buffer) => void;
  const reading = new Promise<string>((resolve, reject) => {
    failed = reject;
    closed = (code, signal) => {
      void readFile(log, 'utf8')
        .catch(() => '')
        .then((output) =>
          reject(
            new StealthCdpError(
              `Xvfb exited (${signal ?? code}) before reporting a display: ${output.slice(-2000)}`,
            ),
          ),
        );
    };
    data = (chunk: Buffer) => {
      text += chunk.toString('latin1');
      const end = text.indexOf('\n');
      if (end < 0) return;
      const number = text.slice(0, end).trim();
      if (/^\d+$/.test(number)) resolve(number);
      else reject(new StealthCdpError('Xvfb reported an invalid display'));
    };
    child.once('error', failed);
    child.once('close', closed);
    pipe.on('data', data);
  });
  return bounded(reading, { timeout, signal: options.signal }, 'Xvfb display startup')
    .catch((error: unknown) => {
      if (!options.signal?.aborted && error instanceof TimeoutError)
        throw new TimeoutError(`Xvfb did not report a display within ${timeout}ms`);
      throw error;
    })
    .finally(() => {
      child.off('error', failed);
      child.off('close', closed);
      pipe.off('data', data);
      // Nothing more comes, and an open pipe would keep this process alive.
      pipe.destroy();
    });
}
