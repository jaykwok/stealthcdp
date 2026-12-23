import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { StealthCdpError } from '../errors.ts';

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

const DEFAULT_BROWSER_CHANNELS: readonly BrowserChannel[] = ['chrome', 'chromium', 'edge'];
const BROWSER_CHANNELS = new Set<BrowserChannel>(DEFAULT_BROWSER_CHANNELS);

export function normalizeChannels(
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

function executableOnPath(names: string[]): Promise<string | undefined> {
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  function* candidates() {
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean))
      for (const name of names) for (const ext of extensions) yield resolve(dir, name + ext);
  }
  return firstExisting(candidates());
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
