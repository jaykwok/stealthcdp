import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  access,
  open,
  mkdir,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir, homedir, hostname } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { WebSocketTransport } from '../transport/websocket.ts';
import { PipeTransport } from '../transport/pipe.ts';
import type { Transport } from '../transport/transport.ts';
import type { ConnectionOptions } from '../protocol/connection.ts';
import type { AttachPolicy } from './browser.ts';
import type { InputPolicy } from '../input/behavior.ts';
import {
  consumeStartupTracker,
  StartupTracker,
  type StartupProcessDiagnostics,
} from './startup.ts';
import { Guardian, ReleaseUncertainError } from './guardian.ts';
import {
  checkXvfbOptions,
  isGroupGone,
  onProcessExit,
  XvfbSession,
  type XvfbOptions,
} from '../optional/xvfb.ts';
import {
  nativeEnvironment,
  nativeVariables,
  checkNativeHost,
  type NativeEnvironment,
} from '../optional/native-environment.ts';
import { updateProfileSettings, type ProfileSettings } from './profile.ts';
import {
  DisconnectedError,
  StealthCdpError,
  ProfileInUseError,
  TimeoutError,
  UnsupportedError,
} from '../errors.ts';
import { createExclusiveFile, isPidAlive } from '../fs-utils.ts';
import {
  bounded,
  budget,
  CONNECT_TIMEOUT,
  poll,
  removeTree,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
/** What `prepareProfile` is called with besides the profile directory. */
export interface ProfilePreparation extends WaitOptions {
  /** A temporary profile the library created for this launch and deletes on close. */
  temporary: boolean;
  /**
   * The profile holds nothing from before this launch: always true for a temporary profile; for a
   * userDataDir, true when the directory was missing or held only the library's lock files,
   * `.stealthcdp.lock` and `.stealthcdp.lock.reclaim`.
   */
  empty: boolean;
}
export type BrowserChannel = 'chrome' | 'edge' | 'chromium';
export interface FindExecutableOptions {
  executablePath?: string;
  /**
   * Ordered browser channel preference when `executablePath` is omitted.
   * When set explicitly, channel preference takes precedence over `CHROME_PATH` unless
   * `respectEnv: true` is passed.
   */
  prefer?: readonly BrowserChannel[];
  /**
   * When `true`, `CHROME_PATH` takes precedence over `prefer` (resolution order:
   * `executablePath > CHROME_PATH > prefer > auto-detect`). Defaults to `false` so channel
   * pinning is preserved unless explicitly relaxed.
   */
  respectEnv?: boolean;
}
export interface LaunchOptions extends WaitOptions, ConnectionOptions {
  executablePath?: string;
  /**
   * Browser channel or preference order passed to `findExecutable()` when `executablePath` is
   * omitted. Useful with persistent `userDataDir` profiles to avoid switching browser engines.
   */
  channel?: BrowserChannel | readonly BrowserChannel[];
  /**
   * Forwarded to `findExecutable({ respectEnv })`. When `true`, `CHROME_PATH` takes precedence
   * over `channel` when `executablePath` is omitted. Defaults to `false`.
   */
  respectEnv?: boolean;
  /** False by default. Set true when running without a graphical desktop. */
  headless?: boolean;
  /** False by default. True preserves Chromium's native automation flag. */
  automationControlled?: boolean;
  userDataDir?: string;
  /**
   * Called with the profile directory before Chrome starts, to write or check files such as
   * `Local State` (see updateProfileSettings()): for a temporary profile after the library has
   * prepared it, for a userDataDir while this process holds its lock. `options` says which kind
   * of profile it is and whether it holds data from before this launch. Bounded by the launch
   * timeout; its signal also aborts at that deadline, so stop writing when it does. Preferences
   * of `webRtcIPHandlingPolicy` and `nativeEnvironment` are merged after it returns.
   */
  prepareProfile?: (directory: string, options: ProfilePreparation) => void | Promise<void>;
  args?: string[];
  /** Defaults to 'pipe' unless detached is true (which defaults to 'websocket'). */
  transport?: 'websocket' | 'pipe';
  /** Defaults to all. none discovers targets without constructing Tab/Frame models. */
  attach?: AttachPolicy;
  /** Input policy of every tab, including the startup tab and popups; see setDefaultInputPolicy(). */
  inputPolicy?: InputPolicy;
  /**
   * Allow release() to leave Chrome running independently, including on Windows.
   * Requires WebSocket; stderr is discarded so no parent-owned pipe survives handoff.
   * A host crash before release can leave Chrome running. Defaults to false.
   */
  detached?: boolean;
  /**
   * Supervise Chrome until explicit release, including host hard exit, and capture bounded
   * stderr in an independent helper. Requires detached: true and WebSocket. Windows 10+
   * uses a Job Object; macOS/Linux use a process group (helper must remain alive).
   */
  supervised?: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Linux process timezone and locale for a temporary or empty profile, checked in documents and
   * Workers before launch returns. Nothing is emulated per target or patched in JavaScript.
   */
  nativeEnvironment?: NativeEnvironment;
  /**
   * Runs headful Chrome on its own Xvfb server, ended with the browser, for Linux machines without
   * a display. Cannot be combined with headless: true.
   */
  virtualDisplay?: boolean | XvfbOptions;
  handleSignals?: boolean;
  proxyServer?: string;
  proxyBypassList?: string;
  /** Explicit Chromium routing policy. Unset leaves native WebRTC behavior. */
  webRtcIPHandlingPolicy?:
    | 'default'
    | 'default_public_interface_only'
    | 'default_public_and_private_interfaces'
    | 'disable_non_proxied_udp';
  /** Startup UA string (`--user-agent`); does not synthesize matching UA Client Hints. */
  userAgent?: string;
  /** Chromium language switch (`--lang`); verify Intl, navigator and HTTP values on the host. */
  lang?: string;
  /** Initial window size (`--window-size`). */
  windowSize?: { width: number; height: number };
  /**
   * In headless mode, replaces "HeadlessChrome" in the UA string and UA-CH brands of every page,
   * Dedicated Worker, SharedWorker and ServiceWorker session. Opt-in (`false` by default).
   */
  maskHeadless?: boolean;
  /**
   * "agent" adds flags that remove first-run UI, background throttling and, on Linux, keyring
   * prompts; see AGENT_ARGS.
   */
  preset?: 'default' | 'agent';
}
/**
 * Flags added by preset "agent": no first-run dialogs or bubbles, no background or timer
 * throttling, and `--password-store=basic`, with which Chrome on Linux encrypts saved passwords
 * and cookies with its built-in key instead of the system keyring.
 */
export const AGENT_ARGS = [
  '--disable-search-engine-choice-screen',
  '--password-store=basic',
  '--hide-crash-restore-bubble',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
] as const;
function executableOnPath(names: string[]): Promise<string | undefined> {
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  function* candidates() {
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean))
      for (const name of names) for (const ext of extensions) yield resolve(dir, name + ext);
  }
  return firstExisting(candidates());
}
function flagName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq < 0 ? arg : arg.slice(0, eq);
}
function parseActivePort(contents: string): { port: string; path: string } | undefined {
  const [port, path] = contents.trim().split(/\r?\n/);
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return undefined;
  const numeric = Number(port);
  if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > 65535) return undefined;
  return { port, path };
}
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
/** For each signal, the launched processes that close Chrome on it, with their error handlers. */
const signalOwners = new Map<NodeJS.Signals, Map<BrowserProcess, (error: unknown) => void>>();
const signalListeners = new Map<NodeJS.Signals, () => void>();
/**
 * Closes Chrome when the host receives SIGINT or SIGTERM. One listener per signal serves every
 * launched process: the host is terminated only once all of them have closed, and only if no
 * other handler of the host takes the signal.
 */
function watchSignals(owner: BrowserProcess, onError: (error: unknown) => void): void {
  for (const signal of SIGNALS) {
    let owners = signalOwners.get(signal);
    if (!owners) {
      signalOwners.set(signal, (owners = new Map()));
      const listener = () => {
        // Decided before the host's handlers run: one registered with once() is gone afterwards.
        const hosted = process.listenerCount(signal) > 1;
        const closing = [...(signalOwners.get(signal) ?? [])].map(([owner, onError]) =>
          owner.close().catch((error: unknown) => onError(error)),
        );
        void Promise.allSettled(closing).then(() => {
          // Restore default termination once Chrome is gone, unless the host handles the signal.
          if (!hosted && process.listenerCount(signal) === 0) process.kill(process.pid, signal);
        });
      };
      signalListeners.set(signal, listener);
      process.prependListener(signal, listener);
    }
    owners.set(owner, onError);
  }
}
function unwatchSignals(owner: BrowserProcess): void {
  for (const [signal, owners] of signalOwners) {
    owners.delete(owner);
    if (owners.size) continue;
    process.off(signal, signalListeners.get(signal)!);
    signalOwners.delete(signal);
    signalListeners.delete(signal);
  }
}
const DEFAULT_BROWSER_CHANNELS: readonly BrowserChannel[] = ['chrome', 'chromium', 'edge'];
const BROWSER_CHANNELS = new Set<BrowserChannel>(DEFAULT_BROWSER_CHANNELS);

function normalizeChannels(
  prefer: readonly BrowserChannel[],
  optionName = 'prefer',
): BrowserChannel[] {
  if (!Array.isArray(prefer) || prefer.length === 0)
    throw new TypeError(`${optionName} must be a non-empty array of browser channels`);
  const seen = new Set<BrowserChannel>();
  const result: BrowserChannel[] = [];
  for (const channel of prefer) {
    if (typeof channel !== 'string' || !BROWSER_CHANNELS.has(channel as BrowserChannel))
      throw new TypeError(`Invalid browser channel: ${String(channel)}`);
    const valid = channel as BrowserChannel;
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }
  return result;
}

interface ChannelCandidates {
  stablePaths: string[];
  previewPaths: string[];
  pathNames: string[];
}
const LINUX_CHANNELS: Record<BrowserChannel, ChannelCandidates> = {
  chrome: {
    stablePaths: [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
    ],
    previewPaths: [],
    pathNames: ['google-chrome', 'google-chrome-stable'],
  },
  chromium: {
    stablePaths: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
    previewPaths: [],
    pathNames: ['chromium', 'chromium-browser'],
  },
  edge: {
    stablePaths: [
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge',
    ],
    previewPaths: [],
    pathNames: ['microsoft-edge', 'microsoft-edge-stable'],
  },
};
function channelCandidates(channel: BrowserChannel): ChannelCandidates {
  if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES ?? 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local');
    const win = (
      roots: string[],
      rel: string,
      pathName: string,
      previewRel?: string,
    ): ChannelCandidates => ({
      stablePaths: roots.map((root) => join(root, rel)),
      previewPaths: previewRel ? [join(local, previewRel)] : [],
      pathNames: [pathName],
    });
    return {
      chrome: win(
        [pf, pf86, local],
        'Google/Chrome/Application/chrome.exe',
        'chrome',
        'Google/Chrome SxS/Application/chrome.exe',
      ),
      chromium: win([pf, local], 'Chromium/Application/chrome.exe', 'chromium'),
      edge: win([pf, pf86, local], 'Microsoft/Edge/Application/msedge.exe', 'msedge'),
    }[channel];
  }
  if (process.platform === 'darwin') {
    const bin = (app: string) => `Applications/${app}.app/Contents/MacOS/${app}`;
    const mac = (app: string, pathNames: string[], previewApp?: string): ChannelCandidates => ({
      stablePaths: [`/${bin(app)}`, join(homedir(), bin(app))],
      previewPaths: previewApp ? [`/${bin(previewApp)}`] : [],
      pathNames,
    });
    return {
      chrome: mac(
        'Google Chrome',
        ['google-chrome', 'google-chrome-stable'],
        'Google Chrome Canary',
      ),
      chromium: mac('Chromium', ['chromium', 'chromium-browser']),
      edge: mac('Microsoft Edge', ['microsoft-edge']),
    }[channel];
  }
  return LINUX_CHANNELS[channel];
}

async function firstExisting(paths: Iterable<string>): Promise<string | undefined> {
  for (const path of paths) {
    try {
      await access(path);
      return path;
    } catch {}
  }
  return undefined;
}

export async function findExecutable(options?: string | FindExecutableOptions): Promise<string> {
  const explicit = typeof options === 'string' ? options : options?.executablePath;
  const prefer =
    typeof options === 'object' && options?.prefer !== undefined
      ? normalizeChannels(options.prefer, 'prefer')
      : undefined;
  const respectEnv = typeof options === 'object' ? options?.respectEnv === true : false;
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !explicit.trim())
      throw new TypeError('executablePath must be a non-empty string');
    await access(explicit);
    return resolve(explicit);
  }
  const envPath = process.env.CHROME_PATH;
  if ((!prefer || respectEnv) && envPath) {
    await access(envPath);
    return resolve(envPath);
  }
  if (prefer) {
    for (const channel of prefer) {
      const { stablePaths, previewPaths, pathNames } = channelCandidates(channel);
      const installed = await firstExisting([...stablePaths, ...previewPaths]);
      if (installed) return installed;
      const onPath = await executableOnPath(pathNames);
      if (onPath) return onPath;
    }
    throw new StealthCdpError(
      respectEnv
        ? `Browser executable not found for channel(s): ${prefer.join(', ')}; set executablePath or CHROME_PATH`
        : `Browser executable not found for channel(s): ${prefer.join(', ')}; set executablePath, pass respectEnv: true to allow CHROME_PATH, or omit channel/prefer`,
    );
  }
  // Preserve legacy default priority: all stable installs across Chrome, Chromium and Edge
  // before preview builds (Canary/SxS) and PATH lookup.
  const allCandidates = DEFAULT_BROWSER_CHANNELS.map((channel) => channelCandidates(channel));
  const stable = await firstExisting(allCandidates.flatMap(({ stablePaths }) => stablePaths));
  if (stable) return stable;
  const preview = await firstExisting(allCandidates.flatMap(({ previewPaths }) => previewPaths));
  if (preview) return preview;
  const found = await executableOnPath([
    ...new Set(allCandidates.flatMap(({ pathNames }) => pathNames)),
  ]);
  if (found) return found;
  throw new StealthCdpError('Chrome not found; set executablePath or CHROME_PATH');
}
export class BrowserProcess {
  /**
   * Owned Chrome launched without `detached` on macOS and Linux, where Chrome runs in a process
   * group of its own that would outlive the host. On Windows, Node ends such a child with the host.
   */
  private static bound = new Set<BrowserProcess>();
  private static unbindExit?: () => void;
  private static readonly endBound = (): void => {
    for (const owner of BrowserProcess.bound)
      try {
        // Node's synchronous 'exit' hook cannot escalate after a grace window; terminate
        // disposable profiles immediately with SIGKILL while keeping SIGTERM for persistent ones.
        process.kill(-owner.child.pid!, owner.temporary ? 'SIGKILL' : 'SIGTERM');
      } catch {}
  };
  private closing?: Promise<void>;
  private closeStarted = false;
  private releasing?: Promise<void>;
  private handedOff = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private stderr = '';
  readonly child: ChildProcess;
  readonly profile: string;
  readonly temporary: boolean;
  readonly detached: boolean;
  /** Chrome runs on an Xvfb server of its own, here or under the guardian. */
  readonly virtualDisplay: boolean;
  private lock?: FileHandle;
  private lockFilePending: boolean;
  private cleanedUp = false;
  private readonly guardian?: Guardian;
  private readonly display?: XvfbSession;
  private constructor(
    child: ChildProcess,
    profile: string,
    temporary: boolean,
    detached: boolean,
    virtualDisplay: boolean,
    lock?: FileHandle,
    guardian?: Guardian,
    display?: XvfbSession,
  ) {
    this.display = display;
    this.child = child;
    this.profile = profile;
    this.temporary = temporary;
    this.detached = detached;
    this.virtualDisplay = virtualDisplay;
    this.lock = lock;
    this.lockFilePending = Boolean(lock);
    this.guardian = guardian;
    if (guardian) return;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-16_384);
    });
    child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.bind(false);
      // Chrome's helpers can outlive their leader, and once the group is empty its ID can be
      // reused: the group is signalled now, never after.
      if (process.platform !== 'win32' && !this.handedOff)
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {}
    });
    child.on('error', (e) => {
      this.stderr = (this.stderr + e.message).slice(-16_384);
      this.exited = true;
      this.bind(false);
    });
    if (process.platform !== 'win32' && !detached) this.bind(true);
  }
  private bind(bound: boolean): void {
    const owners = BrowserProcess.bound;
    if (bound) {
      if (!owners.size) BrowserProcess.unbindExit = onProcessExit(BrowserProcess.endBound);
      owners.add(this);
    } else if (owners.delete(this) && !owners.size) {
      BrowserProcess.unbindExit?.();
      BrowserProcess.unbindExit = undefined;
    }
  }
  get pid(): number | undefined {
    return this.guardian ? this.guardian.diagnostics.pid : this.child.pid;
  }
  /** Exit status and recent stderr, for launch failure messages. */
  get diagnostics(): StartupProcessDiagnostics {
    if (this.guardian) return this.guardian.diagnostics;
    return {
      pid: this.pid,
      exited: this.exited,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      stderr: this.stderr,
      stderrStatus: this.detached ? 'discarded' : this.child.stderr ? 'captured' : 'unavailable',
    };
  }
  /** @internal Refresh helper-owned or exiting child stderr before taking a startup failure snapshot. */
  async captureDiagnostics(): Promise<void> {
    if (this.guardian) {
      await this.guardian.snapshot();
      return;
    }
    const waitBriefly = (
      emitter: {
        once(event: string, fn: () => void): unknown;
        off(event: string, fn: () => void): unknown;
      },
      events: readonly string[],
      ms: number,
    ) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          for (const event of events) emitter.off(event, done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref();
        for (const event of events) emitter.once(event, done);
      });
    if (!this.exited) await waitBriefly(this.child, ['exit', 'close'], 150);
    if (this.exited && this.child.stderr && !this.child.stderr.readableEnded)
      await waitBriefly(this.child.stderr, ['end', 'close'], 50);
  }
  static async start(options: LaunchOptions = {}): Promise<{
    process: BrowserProcess;
    transport: Transport;
    endpoint?: string;
    nativeEnvironment?: NativeEnvironment;
  }> {
    const startup = consumeStartupTracker(options) ?? new StartupTracker(options.signal);
    const step = budget(
      { timeout: options.timeout ?? CONNECT_TIMEOUT, signal: options.signal },
      'Chrome launch',
    );
    let validatedNative: NativeEnvironment | undefined;
    if (options.nativeEnvironment) {
      if (options.attach === 'none')
        throw new TypeError('Native environment requires page attachment for startup verification');
      validatedNative = nativeEnvironment(options.nativeEnvironment);
      if (
        options.maskHeadless ||
        options.lang ||
        options.args?.some((a) => ['--lang', '--accept-lang'].includes(flagName(a))) ||
        ['TZ', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_MESSAGES'].some(
          (k) => options.env?.[k] !== undefined,
        )
      )
        throw new TypeError(
          'Native environment conflicts with language, timezone or maskHeadless overrides',
        );
    }
    if (options.supervised && (!options.detached || options.transport === 'pipe'))
      throw new TypeError('supervised requires detached: true and WebSocket transport');
    if (options.supervised && !['win32', 'darwin', 'linux'].includes(process.platform))
      throw new UnsupportedError('supervised supports Windows, macOS and Linux');
    if (options.detached && options.transport === 'pipe')
      throw new TypeError(
        'detached requires WebSocket transport; Chrome exits when CDP pipes close',
      );
    const virtualDisplay =
      options.virtualDisplay === true ? {} : options.virtualDisplay || undefined;
    if (virtualDisplay) {
      if (options.headless === true)
        throw new TypeError('virtualDisplay runs headful Chrome; do not set headless: true');
      checkXvfbOptions(virtualDisplay);
    }
    const prefer =
      options.channel === undefined
        ? undefined
        : normalizeChannels(
            Array.isArray(options.channel) ? options.channel : [options.channel],
            'channel',
          );
    const executable = await findExecutable({
      executablePath: options.executablePath,
      ...(prefer !== undefined ? { prefer } : {}),
      ...(options.respectEnv !== undefined ? { respectEnv: options.respectEnv } : {}),
    });
    if (
      options.webRtcIPHandlingPolicy &&
      ![
        'default',
        'default_public_interface_only',
        'default_public_and_private_interfaces',
        'disable_non_proxied_udp',
      ].includes(options.webRtcIPHandlingPolicy)
    )
      throw new TypeError('Invalid WebRTC IP handling policy');
    if (
      options.webRtcIPHandlingPolicy &&
      options.args?.some((a) => flagName(a) === '--force-webrtc-ip-handling-policy')
    )
      throw new TypeError('Use one WebRTC policy source');
    if (
      options.args?.some(
        (a) => a.startsWith('--remote-debugging-') || flagName(a) === '--user-data-dir',
      )
    ) {
      throw new TypeError(
        'Use transport/userDataDir options instead of overriding lifecycle flags',
      );
    }
    const temporary = !options.userDataDir;
    if (options.lang) new Intl.Locale(options.lang);
    if (options.windowSize) {
      const { width, height } = options.windowSize;
      if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384))
        throw new RangeError('Invalid windowSize');
    }
    const extraArgs = [...(options.args ?? [])];
    if (options.automationControlled !== true) {
      const disabled = new Set(['AutomationControlled']);
      for (let i = extraArgs.length - 1; i >= 0; i--) {
        const arg = extraArgs[i]!;
        if (arg.startsWith('--disable-blink-features=')) {
          for (const feature of arg.slice('--disable-blink-features='.length).split(','))
            if (feature) disabled.add(feature);
          extraArgs.splice(i, 1);
        } else if (
          arg.startsWith('--enable-blink-features=') &&
          arg.slice('--enable-blink-features='.length).split(',').includes('AutomationControlled')
        ) {
          throw new TypeError('Use automationControlled: true to enable AutomationControlled');
        }
      }
      extraArgs.push(`--disable-blink-features=${[...disabled].join(',')}`);
    }
    if (validatedNative) {
      // The host is consulted only once every option is known to be valid.
      startup.enter('environment-configuration');
      await checkNativeHost(validatedNative, step());
      options = {
        ...options,
        nativeEnvironment: validatedNative,
        lang: validatedNative.locale,
        env: { ...options.env, ...nativeVariables(validatedNative) },
      };
    }
    startup.enter('profile-preparation');
    const profile = temporary
      ? await mkdtemp(join(tmpdir(), 'stealthcdp-'))
      : resolve(options.userDataDir!);
    let lock: FileHandle | undefined;
    let processHandle: BrowserProcess | undefined;
    let display: XvfbSession | undefined;
    let empty = temporary;
    try {
      if (!temporary) {
        await mkdir(profile, { recursive: true });
        lock = await acquireProfileLock(profile);
        // Read under the lock, before anything in the profile changes.
        empty = (await readdir(profile)).every((name) => name === LOCK || name === RECLAIM);
        // Never accidentally connect to a different Chrome already using this profile.
        await removeStaleActivePort(profile);
        await checkNativeProfileLock(profile);
      }
      if (!empty && options.webRtcIPHandlingPolicy)
        throw new TypeError(
          'WebRTC policy preparation requires a new or empty profile; existing persistent profiles must be configured by their owner',
        );
      if (options.nativeEnvironment && !empty)
        throw new TypeError('Native environment requires a new or empty profile');
      if (options.webRtcIPHandlingPolicy) {
        await updateProfileSettings(profile, {
          preferences: {
            webrtc: { ip_handling_policy: options.webRtcIPHandlingPolicy },
          },
        });
      }
      if (options.prepareProfile) {
        const wait = step();
        const timeout = wait.timeout!;
        const { signal } = withSignal(wait, AbortSignal.timeout(timeout));
        await bounded(
          Promise.resolve().then(() =>
            options.prepareProfile!(profile, { timeout, signal, temporary, empty }),
          ),
          wait,
          'Profile preparation',
        );
      }
      // Library-owned preferences follow the hook. The WebRTC policy, which the hook can inspect,
      // is merged again so that the hook cannot drop it.
      const preferences: ProfileSettings = {};
      if (options.webRtcIPHandlingPolicy && options.prepareProfile)
        preferences.webrtc = { ip_handling_policy: options.webRtcIPHandlingPolicy };
      if (options.nativeEnvironment)
        preferences.intl = {
          accept_languages: options.nativeEnvironment.locale,
          selected_languages: options.nativeEnvironment.locale,
        };
      if (Object.keys(preferences).length) await updateProfileSettings(profile, { preferences });
      const args = ['--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`];
      if (options.headless === true) args.push('--headless=new');
      if (options.preset === 'agent')
        for (const flag of AGENT_ARGS)
          if (!extraArgs.some((a) => flagName(a) === flagName(flag))) args.push(flag);
      if (options.userAgent) args.push(`--user-agent=${options.userAgent}`);
      if (options.lang) args.push(`--lang=${options.lang}`);
      if (options.windowSize)
        args.push(`--window-size=${options.windowSize.width},${options.windowSize.height}`);
      if (options.proxyServer) args.push(`--proxy-server=${options.proxyServer}`);
      if (options.proxyBypassList) args.push(`--proxy-bypass-list=${options.proxyBypassList}`);
      const pipe = (options.transport ?? (options.detached ? 'websocket' : 'pipe')) === 'pipe';
      args.push(
        ...(pipe
          ? ['--remote-debugging-pipe']
          : ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']),
      );
      args.push(...extraArgs, 'about:blank');
      startup.enter('process-launch');
      // Under a guardian the display belongs to it, so that it ends even if this process dies.
      display =
        virtualDisplay && !options.supervised
          ? await XvfbSession.start({
              ...virtualDisplay,
              signal: options.signal,
              bound: options.detached !== true,
            })
          : undefined;
      const guardian = options.supervised
        ? await Guardian.create(
            executable,
            args,
            options.env ? { ...process.env, ...options.env } : process.env,
            step(),
            virtualDisplay,
          )
        : undefined;
      const child =
        guardian?.child ??
        spawn(executable, args, {
          stdio: pipe
            ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
            : ['ignore', 'ignore', options.detached ? 'ignore' : 'pipe'],
          env: { ...process.env, ...options.env, ...display?.env },
          windowsHide: options.headless === true,
          detached: options.detached === true || process.platform !== 'win32',
        });
      processHandle = new BrowserProcess(
        child,
        profile,
        temporary,
        options.detached === true,
        virtualDisplay !== undefined,
        lock,
        guardian,
        display,
      );
      startup.process = () => processHandle!.diagnostics;
      if (guardian) await guardian.waitReady(step());
      else
        await new Promise<void>((resolve, reject) => {
          const spawned = () => {
            child.off('error', failed);
            resolve();
          };
          const failed = (error: Error) => {
            child.off('spawn', spawned);
            reject(error);
          };
          child.once('spawn', spawned);
          child.once('error', failed);
        });
      if (options.handleSignals) watchSignals(processHandle, options.onError ?? (() => {}));
      if (pipe) {
        const transport = new PipeTransport(child.stdio[4] as Readable, child.stdio[3] as Writable);
        return { process: processHandle, transport, nativeEnvironment: options.nativeEnvironment };
      }
      const owner = processHandle;
      startup.enter('port-file');
      const endpoint = await poll(
        async () => {
          if (owner.diagnostics.exited)
            throw new StealthCdpError(
              `Chrome exited (${owner.diagnostics.exitCode}) before CDP was ready`,
            );
          try {
            const parsed = parseActivePort(
              await readFile(join(profile, 'DevToolsActivePort'), 'utf8'),
            );
            if (parsed) return `ws://127.0.0.1:${parsed.port}${parsed.path}`;
          } catch (e) {
            if (
              !['ENOENT', 'EBUSY', 'EACCES', 'EPERM'].includes(
                (e as NodeJS.ErrnoException).code ?? '',
              )
            )
              throw e;
          }
          return undefined;
        },
        step(),
        'Chrome CDP endpoint',
      );
      startup.enter('websocket-connect');
      const transport = await WebSocketTransport.connect(endpoint, step());
      return { process: owner, transport, endpoint, nativeEnvironment: options.nativeEnvironment };
    } catch (e) {
      await processHandle?.captureDiagnostics();
      startup.fail(e);
      // Cleanup failures must not replace the startup error and its diagnostics.
      if (processHandle) await processHandle.close().catch(() => {});
      else {
        await display?.stop().catch(() => {});
        if (lock) await releaseLock(profile, lock, { bestEffort: true });
        if (temporary) await removeTree(profile).catch(() => {});
      }
      throw e;
    }
  }
  waitForExit(ms: number, signal?: AbortSignal): Promise<boolean> {
    return poll(
      async () => (this.diagnostics.exited ? true : undefined),
      { timeout: Math.max(0, ms), ...(signal ? { signal } : {}) },
      'Chrome exit',
      25,
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError && !signal?.aborted) return this.diagnostics.exited;
      throw error;
    });
  }
  close(): Promise<void> {
    if (this.releasing)
      return this.releasing
        .catch(() => {})
        .then(() => {
          if (!this.handedOff) return this.closeOnce();
        });
    return this.closeOnce();
  }
  /** A failed close is not cached, so a later close() can retry the shutdown. */
  private closeOnce(): Promise<void> {
    this.closeStarted = true;
    return (this.closing ??= this.closeOwned().catch((e: unknown) => {
      this.closing = undefined;
      throw e;
    }));
  }
  get released(): boolean {
    return this.handedOff;
  }
  /** @internal True until owned process exit, profile lock unlink, and profile cleanup all finish. */
  get needsClose(): boolean {
    return !this.handedOff && (!this.diagnostics.exited || this.lockFilePending || !this.cleanedUp);
  }
  /** @internal Throws if this process is not eligible to be handed off via `release()`. */
  assertReleasable(): void {
    if (this.closeStarted) throw new StealthCdpError('Chrome is already closing');
    if (!this.detached) throw new StealthCdpError('release() requires launch({ detached: true })');
    // Nothing would end the server once a handed-off Chrome exits.
    if (this.virtualDisplay)
      throw new StealthCdpError(
        'release() cannot hand off a virtual display; launch with the env of your own XvfbSession',
      );
    if (this.diagnostics.exited)
      throw new StealthCdpError('Chrome has exited; there is nothing to release');
  }
  /** Relinquish process/profile ownership without terminating Chrome or deleting its profile. */
  release(): Promise<void> {
    if (this.releasing) return this.releasing;
    try {
      this.assertReleasable();
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.guardian) return (this.releasing = this.releaseGuardian(this.guardian));
    // Commit before any await: signal cleanup and close() must never kill a handed-off child.
    this.handedOff = true;
    unwatchSignals(this);
    this.child.unref();
    return (this.releasing = this.unlock());
  }
  private async releaseGuardian(guardian: Guardian): Promise<void> {
    // From here a lost reply is ambiguous. The helper decides whether EOF kills or leaves
    // Chrome; the former owner must never issue a kill after a possibly committed release.
    this.handedOff = true;
    let finalize = true;
    try {
      await guardian.release();
    } catch (error) {
      if (!(error instanceof ReleaseUncertainError)) {
        // The helper did not release Chrome, which stays owned.
        this.handedOff = false;
        this.releasing = undefined;
        finalize = false;
      }
      throw error;
    } finally {
      if (finalize) {
        unwatchSignals(this);
        await this.unlock();
      }
    }
  }
  private async unlock(): Promise<void> {
    if (!this.lock && !this.lockFilePending) return;
    await releaseLock(this.profile, this.lock, {
      onClosed: () => {
        this.lock = undefined;
      },
      onRemoved: () => {
        this.lockFilePending = false;
      },
    });
  }
  private signalGroup(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.pid!, signal);
    } catch (e) {
      if (!isGroupGone(e)) throw e;
    }
  }
  private async groupRunning(): Promise<boolean> {
    try {
      process.kill(-this.pid!, 0);
    } catch (e) {
      if (isGroupGone(e)) return false;
      throw e;
    }
    if (process.platform !== 'linux') return true;
    // A dead leader does not imply its renderers have exited. Linux may also
    // retain adopted zombies in the group; those cannot write to the profile
    // and cannot be reaped by this controller.
    const processes = await readdir('/proc');
    const active = await Promise.all(
      processes
        .filter((pid) => /^\d+$/.test(pid))
        .map(async (pid) => {
          try {
            const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
            const fields = stat
              .slice(stat.lastIndexOf(')') + 2)
              .trim()
              .split(/\s+/);
            return Number(fields[2]) === this.pid && fields[0] !== 'Z' && fields[0] !== 'X';
          } catch (e) {
            if (['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '')) return false;
            throw e;
          }
        }),
    );
    return active.some(Boolean);
  }
  private waitForGroupExit(ms: number): Promise<boolean> {
    return poll(
      async () => ((await this.groupRunning()) ? undefined : true),
      { timeout: Math.max(0, ms) },
      'Chrome process group exit',
      25,
    ).catch((error: unknown) => {
      if (error instanceof TimeoutError) return this.groupRunning().then((running) => !running);
      throw error;
    });
  }
  private async closeOwned(): Promise<void> {
    unwatchSignals(this);
    if (this.guardian) await this.guardian.close();
    else if (this.pid) {
      if (process.platform === 'win32' && !this.exited) {
        // Terminated directly: starting a process such as taskkill can take seconds on a busy
        // host. Chrome's other processes exit on their own once the browser process is gone.
        this.child.kill();
      } else if (process.platform !== 'win32') {
        // Once the leader has exited, its exit handler has signalled the group.
        if (!this.exited) this.signalGroup('SIGTERM');
        if (!(await this.waitForGroupExit(1500)) && !this.exited) this.signalGroup('SIGKILL');
        if (!(await this.waitForGroupExit(5000)))
          throw new DisconnectedError(`Owned Chrome process group ${this.pid} did not exit`);
      }
      // Windows can take seconds to tear down a terminated process.
      if (!(await this.waitForExit(15_000)))
        throw new DisconnectedError(`Owned Chrome PID ${this.pid} did not exit`);
    }
    await this.display?.stop();
    if (this.temporary) {
      await this.unlock();
      await removeTree(this.profile);
    } else {
      // Remove DevToolsActivePort before unlocking so a retry after lock release can never delete
      // a newer owner's endpoint file.
      if (this.lock) await rm(join(this.profile, 'DevToolsActivePort'), { force: true });
      await this.unlock();
    }
    this.cleanedUp = true;
  }
}

/**
 * Rejects while a Chrome still serves the endpoint recorded in the profile's DevToolsActivePort.
 * Removes the file when nothing answers there: a Chrome killed before a clean shutdown (for
 * example together with an MCP server its host terminated) leaves it behind.
 */
async function removeStaleActivePort(profile: string): Promise<void> {
  const path = join(profile, 'DevToolsActivePort');
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const parsed = parseActivePort(contents);
  if (!parsed) {
    await rm(path, { force: true });
    return;
  }
  const { port, path: browserPath } = parsed;
  const live = await fetch(`http://127.0.0.1:${Number(port)}/json/version`, {
    signal: AbortSignal.timeout(1000),
  })
    .then(
      async (response) =>
        (
          (await response.json()) as { webSocketDebuggerUrl?: string }
        ).webSocketDebuggerUrl?.endsWith(browserPath) === true,
    )
    // Nothing answering there, or something other than Chrome's DevTools endpoint.
    .catch(() => false);
  if (live)
    throw new ProfileInUseError(
      profile,
      `Chrome is serving this profile on port ${port}; use connect(), or close that Chrome first`,
    );
  await rm(path, { force: true });
}

/**
 * Windows Chrome holds lockfile with exclusive sharing. Node reports EBUSY for the sharing
 * violation. Mere existence (including an unlocked file left after a crash) is not ownership.
 * Do not classify EACCES/EPERM as an owner: they can be filesystem permissions.
 * Unix SingletonLock/SingletonSocket need separate platform-specific validation.
 */
async function checkNativeProfileLock(profile: string): Promise<void> {
  if (process.platform !== 'win32') return;
  let handle: FileHandle;
  try {
    handle = await open(join(profile, 'lockfile'), 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if ((error as NodeJS.ErrnoException).code === 'EBUSY')
      throw new ProfileInUseError(
        profile,
        'Chrome holds this profile lock; connect to its debugging endpoint, or close that Chrome first',
      );
    throw error;
  }
  await handle.close();
}

const LOCK = '.stealthcdp.lock';
/** Exists while a process checks whether the lock's owner has exited. */
const RECLAIM = `${LOCK}.reclaim`;
/** Tells this process from an earlier one with the same PID. */
const INSTANCE = String(performance.timeOrigin);
function writeLockFile(filePath: string): Promise<FileHandle> {
  return createExclusiveFile(filePath, `${process.pid}\n${hostname()}\n${INSTANCE}\n`);
}
function inspectLockOwner(contents: string): {
  owner: number;
  host: string;
  localValid: boolean;
  live: boolean;
} {
  const [pid, host = '', instance] = contents.split('\n');
  const owner = Number(pid);
  const localValid = host === hostname() && Number.isSafeInteger(owner) && owner > 0;
  // This PID with another start time was an exited process whose PID this one reuses, as
  // happens to PID 1 when a container restarts.
  const live =
    localValid &&
    !(owner === process.pid && instance && instance !== INSTANCE) &&
    isPidAlive(owner);
  return { owner, host, localValid, live };
}
async function releaseLock(
  profile: string,
  lock: FileHandle | undefined,
  options: { bestEffort?: boolean; onClosed?: () => void; onRemoved?: () => void } = {},
): Promise<void> {
  if (lock) {
    await (options.bestEffort ? lock.close().catch(() => {}) : lock.close());
    options.onClosed?.();
  }
  const lockPath = join(profile, LOCK);
  if (!lock) {
    // Retrying unlink after our handle closed: verify we still own the lock file before removing it.
    try {
      const content = await readFile(lockPath, 'utf8');
      const [pid, host = '', instance = ''] = content.split('\n');
      if (Number(pid) !== process.pid || host !== hostname() || instance !== INSTANCE) {
        options.onRemoved?.();
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        options.onRemoved?.();
        return;
      }
      if (!options.bestEffort) throw error;
      return;
    }
  }
  const remove = rm(lockPath, { force: true });
  if (options.bestEffort) {
    await remove.catch(() => {});
    options.onRemoved?.();
  } else {
    await remove;
    options.onRemoved?.();
  }
}
/**
 * Exclusive profile lock containing "pid\nhostname\nstart time". A lock left by a dead local
 * process (crash, kill -9) is replaced; locks held by live processes or other hosts are respected.
 */
export async function acquireProfileLock(profile: string): Promise<FileHandle> {
  const path = join(profile, LOCK);
  try {
    return await writeLockFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  // A contender that needed no recovery can still create the lock first.
  const claim = async () => {
    try {
      return await writeLockFile(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      throw new ProfileInUseError(profile, 'Another process acquired the profile lock first');
    }
  };
  // Serialize stale-lock deletion. Checking a PID and then unlinking without this guard lets
  // two contenders both read the stale owner and one delete the other's newly acquired lock.
  const recoveryPath = join(profile, RECLAIM);
  const recoveryBusy = () =>
    new StealthCdpError(
      `Profile lock recovery is in progress; if interrupted, remove ${recoveryPath} only after confirming the recorded owner has exited`,
    );
  const openRecovery = async (): Promise<FileHandle> => {
    try {
      return await writeLockFile(recoveryPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // If a previous recovery process crashed/exited before removing `.stealthcdp.lock.reclaim`,
      // reclaim it safely instead of wedging the persistent profile forever.
      let reclaimContents = '';
      try {
        reclaimContents = await readFile(recoveryPath, 'utf8');
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT')
          return await writeLockFile(recoveryPath);
        throw recoveryBusy();
      }
      if (reclaimContents) {
        const info = inspectLockOwner(reclaimContents);
        if (info.localValid && !info.live) {
          await rm(recoveryPath, { force: true });
          return await writeLockFile(recoveryPath);
        }
      }
      throw recoveryBusy();
    }
  };
  let recovery: FileHandle;
  try {
    recovery = await openRecovery();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw recoveryBusy();
  }
  try {
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return await claim();
    }
    const info = inspectLockOwner(contents);
    if (!info.localValid || info.live) {
      const message = `Profile is locked by ${info.owner > 0 ? `PID ${info.owner} on ${info.host || 'an unknown host'}` : 'another process'}; remove ${path} only after confirming it has exited`;
      if (info.localValid && info.live) throw new ProfileInUseError(profile, message);
      throw new StealthCdpError(message);
    }
    await rm(path, { force: true });
    return await claim();
  } finally {
    await recovery.close();
    await rm(recoveryPath, { force: true });
  }
}
