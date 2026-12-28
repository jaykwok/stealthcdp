import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext } from '../browser/context.ts';
import type { Download } from '../browser/download.ts';
import { TimeoutError } from '../errors.ts';
import type { Tab } from '../page/tab.ts';
import type { EventHub, WaitOptions } from '../utils.ts';
import { DownloadWaitTimeoutError, matchesPattern, type DownloadEntry } from './policy.ts';

interface TrackedDownload {
  readonly generation: number;
  readonly rawTabId: string;
  readonly entry: DownloadEntry;
}

async function measureDownloadFile(
  filePath: string,
): Promise<{ sizeBytes: number; sha256: string } | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return undefined;
    const hash = createHash('sha256');
    await new Promise<void>((done, fail) => {
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.once('end', () => done());
      stream.once('error', fail);
    });
    return { sizeBytes: info.size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  }
}

export interface DownloadTrackerConfig {
  readonly downloadDir?: string;
  readonly readOnly: boolean;
}

export interface DownloadRecordHooks {
  readonly getGeneration: () => number;
  readonly tabAlias: (rawTabId: string) => string;
  readonly track: <T>(task: Promise<T>) => Promise<T>;
  readonly onChange: (rawTabId: string) => void;
}

/** Tracks per-session downloads, completion hashing, download directory setup, and per-tab wait cursors. */
export class DownloadTracker {
  private readonly config: DownloadTrackerConfig;
  private entries: TrackedDownload[] = [];
  private sequence = 0;
  private readonly cursors = new Map<string, number>();
  private readonly preparedContexts = new WeakMap<BrowserContext, Promise<void>>();

  constructor(config: DownloadTrackerConfig) {
    this.config = config;
  }

  get latestSequence(): number {
    return this.sequence;
  }

  get cursorCount(): number {
    return this.cursors.size;
  }

  private assertEnabled(): void {
    if (!this.config.downloadDir) {
      throw new Error('Downloads are disabled; the host must configure a download directory');
    }
  }

  prepareContext(context: BrowserContext): Promise<void> {
    const dir = this.config.downloadDir;
    if (!dir || this.config.readOnly) return Promise.resolve();
    const existing = this.preparedContexts.get(context);
    if (existing) return existing;
    const task = context.setDownloadDirectory(dir).catch((error) => {
      if (this.preparedContexts.get(context) === task) this.preparedContexts.delete(context);
      throw error;
    });
    this.preparedContexts.set(context, task);
    return task;
  }

  record(tab: Tab, download: Download, allocGen: number, hooks: DownloadRecordHooks): void {
    const entry: DownloadEntry = {
      guid: download.guid,
      sequence: ++this.sequence,
      tabId: hooks.tabAlias(tab.id),
      url: download.url.slice(0, 2000),
      suggestedFilename: download.suggestedFilename.slice(0, 500),
      state: 'inProgress',
      file: download.filename,
    };
    this.entries.push({ generation: allocGen, rawTabId: tab.id, entry });
    if (this.entries.length > 100) this.entries.shift();
    const off = download.updates.on(() => {
      if (download.status === 'inProgress') return;
      off();
      const finalStatus = download.status;
      const finalFile = download.filename;
      const fullPath = join(download.directory, finalFile);
      if (finalStatus === 'completed') {
        if (hooks.getGeneration() !== allocGen) {
          entry.file = finalFile;
          entry.path = fullPath;
          entry.state = finalStatus;
          return;
        }
        void hooks.track(
          measureDownloadFile(fullPath).then((stats) => {
            entry.file = finalFile;
            entry.path = fullPath;
            if (stats) {
              entry.sizeBytes = stats.sizeBytes;
              entry.sha256 = stats.sha256;
            }
            entry.state = finalStatus;
            if (hooks.getGeneration() === allocGen) hooks.onChange(tab.id);
          }),
        );
        return;
      }
      entry.state = finalStatus;
      entry.file = finalFile;
      if (hooks.getGeneration() === allocGen) hooks.onChange(tab.id);
    });
    hooks.onChange(tab.id);
  }

  onTabClosed(rawTabId: string): void {
    this.cursors.delete(rawTabId);
  }

  clearCursors(): void {
    this.cursors.clear();
  }

  activeTabIds(generation: number): string[] {
    return this.entries.filter((d) => d.generation === generation).map((d) => d.rawTabId);
  }

  since(generation: number, rawTabId: string, afterSequence: number): DownloadEntry[] {
    return this.entries
      .filter(
        (d) =>
          d.generation === generation &&
          d.entry.sequence > afterSequence &&
          d.rawTabId === rawTabId,
      )
      .map((d) => ({ ...d.entry }));
  }

  list(
    options: { rawTabId?: string; filter?: string },
    liveTabIds: ReadonlySet<string>,
    currentGen: number,
  ): DownloadEntry[] {
    this.assertEnabled();
    const { rawTabId, filter } = options;
    return this.entries
      .filter(
        (d) =>
          (d.generation === currentGen && liveTabIds.has(d.rawTabId)) ||
          d.entry.state !== 'inProgress',
      )
      .filter((d) => !rawTabId || (d.generation === currentGen && d.rawTabId === rawTabId))
      .filter(
        (d) =>
          !filter ||
          matchesPattern(d.entry.file, filter) ||
          matchesPattern(d.entry.suggestedFilename, filter),
      )
      .map((d) => ({ ...d.entry }));
  }

  get(id: string, liveTabIds: ReadonlySet<string>, currentGen: number): DownloadEntry | undefined {
    this.assertEnabled();
    const numeric = /^\d+$/.test(id) ? Number(id) : undefined;
    const tracked = this.entries.find(
      (d) =>
        ((d.generation === currentGen && liveTabIds.has(d.rawTabId)) ||
          d.entry.state !== 'inProgress') &&
        (d.entry.guid === id || (numeric !== undefined && d.entry.sequence === numeric)),
    );
    return tracked ? { ...tracked.entry } : undefined;
  }

  async wait(
    tab: Tab,
    after: number | undefined,
    wait: WaitOptions,
    options: { filter?: string; advanceCursor?: boolean },
    waitGen: number,
    getGeneration: () => number,
    changes: EventHub<void>,
  ): Promise<DownloadEntry> {
    this.assertEnabled();
    const { browser, id: rawTabId } = tab;
    const cursor = after ?? this.cursors.get(rawTabId) ?? 0;
    const filter = options.filter;
    const matches = (d: TrackedDownload) =>
      d.generation === waitGen &&
      d.rawTabId === rawTabId &&
      d.entry.sequence > cursor &&
      (!filter ||
        matchesPattern(d.entry.file, filter) ||
        matchesPattern(d.entry.suggestedFilename, filter));
    const next = () => this.entries.find(matches);
    const settled = () => {
      const tracked = next();
      return tracked && tracked.entry.state !== 'inProgress' ? tracked : undefined;
    };
    let tracked = settled();
    if (!tracked) {
      try {
        await browser.waitEvent(changes, () => !!(tracked = settled()), wait, 'download');
      } catch (error) {
        const pending = next();
        if (error instanceof TimeoutError && pending) {
          throw new DownloadWaitTimeoutError(
            `Download ${pending.entry.sequence} (${pending.entry.guid}) is still in progress; retry wait to continue`,
            'in_progress',
            { ...pending.entry },
            { cause: error },
          );
        }
        if (error instanceof TimeoutError) {
          throw new DownloadWaitTimeoutError(error.message, 'wait_start', undefined, {
            cause: error,
          });
        }
        throw error;
      }
    }
    const shouldAdvance = options.advanceCursor ?? (after === undefined && !filter);
    if (shouldAdvance && !tab.closed && !tab.session.closed && getGeneration() === waitGen) {
      this.cursors.set(
        rawTabId,
        Math.max(tracked!.entry.sequence, this.cursors.get(rawTabId) ?? 0),
      );
    }
    return { ...tracked!.entry };
  }
}
