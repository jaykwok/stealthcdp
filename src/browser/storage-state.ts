import type { Protocol } from 'devtools-protocol';
import { StealthCdpError, TimeoutError } from '../errors.ts';
import { writeFileAtomic } from '../fs-utils.ts';
import type { Frame } from '../page/frames.ts';
import type { Tab } from '../page/tab.ts';
import { budget, httpOrigin, positiveInt, type WaitOptions } from '../utils.ts';
import type { BrowserContext } from './context.ts';
import {
  blockedDatabase,
  exportIndexedDB,
  importIndexedDB,
  type IndexedDBDatabase,
} from './indexeddb.ts';

export interface StorageState {
  version: 2;
  cookies: Protocol.Network.CookieParam[];
  origins: Array<{
    origin: string;
    localStorage: Record<string, string>;
    indexedDB?: IndexedDBDatabase[];
  }>;
  sessionStorage?: Array<{ origin: string; values: Record<string, string> }>;
}

/** A state to restore; files saved before the format had a version have none. */
export type SavedStorageState = Omit<StorageState, 'version'> & { version?: 2 };

export interface StorageStateOptions extends WaitOptions {
  /** Also export these; cookies and localStorage always are. */
  include?: Array<'sessionStorage' | 'indexedDB'>;
  /** Fails the export when its JSON would be larger; 64 MiB by default. */
  maxBytes?: number;
  /** Also writes the state to this file. */
  path?: string;
}

export interface RestoreStorageOptions extends WaitOptions {
  /** Receives the state's sessionStorage, and is left on about:blank. */
  sessionStorageTab?: Tab;
}

export interface StorageStateHost {
  readonly context: BrowserContext;
  readonly tabs: Tab[];
  readonly origins: readonly string[];
  assertOpen(): void;
  cookies(options?: WaitOptions): Promise<Protocol.Network.Cookie[]>;
  setCookies(cookies: Protocol.Network.CookieParam[], options?: WaitOptions): Promise<void>;
  atOrigins(
    origins: Iterable<string>,
    fn: (frame: Frame, origin: string) => Promise<void>,
    step?: () => WaitOptions,
  ): Promise<void>;
  visitOrigins(
    tab: Tab,
    origins: string[],
    fn: (frame: Frame, origin: string) => Promise<void>,
    step?: () => WaitOptions,
  ): Promise<void>;
}

const DEFAULT_STATE_BYTES = 64 * 1024 * 1024;

export async function exportContextStorageState(
  host: StorageStateHost,
  options: StorageStateOptions = {},
): Promise<StorageState> {
  host.assertOpen();
  if (!options || typeof options !== 'object')
    throw new TypeError('storageState() takes options; use { path } to write a file');
  const maxBytes = positiveInt(options.maxBytes ?? DEFAULT_STATE_BYTES, 'maxBytes');
  const include = new Set(options.include);
  const step = budget(options, 'Saving storage state');
  const origins = new Map<string, Record<string, string>>();
  const databases = new Map<string, IndexedDBDatabase[]>();
  const byteBudget = { left: maxBytes };
  const pending = new Set(host.origins);
  const all = [...pending];
  const sessionStorage = new Map<string, Record<string, string>>();
  // Live top-level documents hold their origin's first-party storage; read them in place.
  for (const tab of host.tabs) {
    step();
    const origin = httpOrigin(tab.url);
    if (!origin || tab.crashed) continue;
    if (include.has('sessionStorage') && !sessionStorage.has(origin))
      try {
        sessionStorage.set(origin, await tab.mainFrame.storage('session', origin, step()));
      } catch (error) {
        if (error instanceof TimeoutError || options.signal?.aborted) throw error;
        step();
        // Navigated, sandboxed or closed meanwhile: no document holds this tab's storage now.
      }
    if (origins.has(origin)) continue;
    try {
      origins.set(origin, await tab.mainFrame.storage('local', origin, step()));
      pending.delete(origin);
    } catch (error) {
      if (error instanceof TimeoutError || options.signal?.aborted) throw error;
      step();
      // Navigated, sandboxed or closed meanwhile: read it from the temporary tab instead.
    }
  }
  step();
  await host.atOrigins(
    include.has('indexedDB') ? all : pending,
    async (frame, origin) => {
      step();
      if (pending.has(origin)) origins.set(origin, await frame.storage('local', origin, step()));
      if (!include.has('indexedDB')) return;
      step();
      const found = await exportIndexedDB(frame, origin, byteBudget, step());
      if (found.length) databases.set(origin, found);
    },
    step,
  );
  for (const [origin, values] of origins)
    if (!Object.keys(values).length && !databases.has(origin)) origins.delete(origin);
  step();
  const cookies = (await host.cookies(step())).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    expires: c.session ? undefined : c.expires,
    partitionKey: c.partitionKey,
  }));
  const state: StorageState = {
    version: 2,
    cookies,
    origins: [...origins].map(([origin, localStorage]) => {
      const stored = databases.get(origin);
      return { origin, localStorage, ...(stored ? { indexedDB: stored } : {}) };
    }),
  };
  if (include.has('sessionStorage'))
    state.sessionStorage = [...sessionStorage]
      .filter(([, values]) => Object.keys(values).length)
      .map(([origin, values]) => ({ origin, values }));
  const text = JSON.stringify(state, null, 2);
  if (Buffer.byteLength(text) > maxBytes)
    throw new RangeError(`Storage state exceeds maxBytes (${maxBytes})`);
  if (options.path) {
    step();
    await writeFileAtomic(options.path, text, 0o600, { signal: options.signal });
  }
  return state;
}

export async function restoreContextStorageState(
  host: StorageStateHost,
  state: SavedStorageState,
  options: RestoreStorageOptions = {},
): Promise<void> {
  host.assertOpen();
  const step = budget(options, 'Restoring storage state');
  step();
  if (state.version !== undefined && state.version !== 2)
    throw new TypeError(`Unsupported storage state version: ${String(state.version)}`);
  const entries = new Map<string, Record<string, string>>();
  const databases = new Map<string, IndexedDBDatabase[]>();
  for (const entry of state.origins) {
    const origin = httpOrigin(entry.origin);
    if (!origin) throw new TypeError('Storage restore requires HTTP(S) origins');
    entries.set(origin, entry.localStorage);
    if (entry.indexedDB?.length) databases.set(origin, entry.indexedDB);
  }
  const session = new Map<string, Record<string, string>>();
  for (const entry of state.sessionStorage ?? []) {
    const origin = httpOrigin(entry.origin);
    if (!origin) throw new TypeError('Storage restore requires HTTP(S) origins');
    session.set(origin, entry.values);
  }
  const target = options.sessionStorageTab;
  if (session.size && !target)
    throw new TypeError('This state has sessionStorage; pass sessionStorageTab to receive it');
  if (target && target.context !== host.context)
    throw new TypeError('sessionStorageTab must belong to this context');
  const holders = host.tabs.filter((tab) =>
    tab.frames.some((frame) => databases.has(httpOrigin(frame.url) ?? '')),
  );
  if (holders.length)
    throw new StealthCdpError(
      `Pages of these origins may hold their IndexedDB databases open; close them before restoring: ${holders.map((tab) => tab.url).join(', ')}`,
    );
  await host.setCookies(state.cookies, step());
  step();
  // Write through a live top-level document of the origin where one exists: a write from the
  // temporary tab reaches other renderers asynchronously, after this method has returned.
  for (const tab of host.tabs) {
    step();
    const origin = httpOrigin(tab.url);
    const values = origin && entries.get(origin);
    if (!origin || !values || tab.crashed) continue;
    try {
      await tab.mainFrame.setStorage(values, 'local', true, origin, step());
      entries.delete(origin);
    } catch (error) {
      if (error instanceof TimeoutError || options.signal?.aborted) throw error;
      step();
      // Navigated, sandboxed or closed meanwhile: write it from the temporary tab instead.
    }
  }
  const visits = new Set([...entries.keys(), ...databases.keys()]);
  step();
  await host.atOrigins(
    visits,
    async (frame, origin) => {
      step();
      const values = entries.get(origin);
      if (values) await frame.setStorage(values, 'local', true, origin, step());
      const stored = databases.get(origin);
      if (!stored) return;
      step();
      await importIndexedDB(frame, origin, stored, step()).catch((error: unknown) => {
        const name = blockedDatabase(error);
        throw name === undefined
          ? error
          : new StealthCdpError(
              `Another page or worker of ${origin} keeps IndexedDB database ${name} open; it was not restored, and is deleted when that connection closes`,
              { cause: error },
            );
      });
    },
    step,
  );
  if (target && session.size) {
    step();
    await host.visitOrigins(
      target,
      [...session.keys()],
      (frame, origin) => {
        step();
        return frame.setStorage(session.get(origin)!, 'session', true, origin, step());
      },
      step,
    );
  }
}
