import { constants, copyFile, link, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { EventHub, type WaitOptions } from '../utils.ts';
import { StealthCdpError } from '../errors.ts';
import { removeTempFile } from '../fs-utils.ts';
import type { BrowserContext } from './context.ts';

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
const MAX_FILENAME_BYTES = 220;
const MAX_EXT_BYTES = 32;
const MAX_DEDUP_ATTEMPTS = 1000;
/** @internal Errno codes indicating hard-linking is unsupported on the target filesystem. */
export const HARDLINK_UNSUPPORTED = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EXDEV',
  'EACCES',
]);

function splitFilename(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  const ext = name.slice(dot);
  if (Buffer.byteLength(ext, 'utf8') > MAX_EXT_BYTES) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext };
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out.replace(/[\s.]+$/g, '');
}

/**
 * Produces a safe single-segment basename from a browser-supplied `suggestedFilename`, falling
 * back to `fallback` (typically the download GUID) when empty or unsafe.
 */
export function sanitizeDownloadFilename(suggestedFilename: string, fallback: string): string {
  const tail = suggestedFilename.split(/[\\/]+/).pop() ?? '';
  const cleaned = tail
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .replace(/^\s+/, '')
    .replace(/[\s.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  let { stem, ext } = splitFilename(cleaned);
  stem = stem.replace(/[\s.]+$/g, '');
  if (!stem || stem === '.' || stem === '..') return fallback;
  const budget = Math.max(16, MAX_FILENAME_BYTES - 1 - Buffer.byteLength(ext, 'utf8'));
  stem = truncateUtf8(stem, budget);
  if (!stem || stem === '.' || stem === '..') return fallback;
  if (WINDOWS_RESERVED_RE.test((stem.split('.')[0] ?? '').replace(/\s+$/g, ''))) stem = `_${stem}`;
  return `${stem}${ext}`;
}

export class Download {
  private state: 'inProgress' | 'completed' | 'canceled' = 'inProgress';
  private finalFilename: string;
  private finalizing?: Promise<void>;
  /** Emits on every state report from the browser; read `status` for the new state. */
  readonly updates: EventHub<void>;
  readonly context: BrowserContext;
  readonly guid: string;
  readonly url: string;
  readonly suggestedFilename: string;
  readonly directory: string;
  constructor(
    context: BrowserContext,
    guid: string,
    url: string,
    suggestedFilename: string,
    directory: string,
  ) {
    this.context = context;
    this.updates = new EventHub<void>((error) => context.browser.reportError(error));
    this.guid = guid;
    this.finalFilename = guid;
    this.url = url;
    this.suggestedFilename = suggestedFilename;
    this.directory = directory;
  }
  get status(): 'inProgress' | 'completed' | 'canceled' {
    return this.state;
  }
  /** Final sanitized basename inside `directory` (equals `guid` until completion rename succeeds). */
  get filename(): string {
    return this.finalFilename;
  }
  private async materializeFilename(): Promise<string> {
    const baseName = sanitizeDownloadFilename(this.suggestedFilename, this.guid);
    if (baseName === this.guid) return this.guid;
    const source = join(this.directory, this.guid);
    try {
      await lstat(source);
    } catch {
      return this.guid;
    }
    const { stem, ext } = splitFilename(baseName);
    const candidateFor = (attempt: number) =>
      attempt === 0 ? baseName : `${stem} (${attempt})${ext}`;
    let useCopyFallback = false;
    const moveExclusive = async (dest: string): Promise<'ok' | 'exists' | 'abort'> => {
      if (!useCopyFallback) {
        try {
          await link(source, dest);
          await removeTempFile(source);
          return 'ok';
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') return 'exists';
          if (code && HARDLINK_UNSUPPORTED.has(code)) useCopyFallback = true;
          else return 'abort';
        }
      }
      try {
        await copyFile(source, dest, constants.COPYFILE_EXCL);
        await removeTempFile(source);
        return 'ok';
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'abort';
      }
    };
    for (let attempt = 0; attempt < MAX_DEDUP_ATTEMPTS; attempt++) {
      const candidate = candidateFor(attempt);
      const outcome = await moveExclusive(join(this.directory, candidate));
      if (outcome === 'ok') return candidate;
      if (outcome === 'abort') return this.guid;
    }
    const suffixed = `${stem}-${this.guid.slice(0, 8)}${ext}`;
    return (await moveExclusive(join(this.directory, suffixed))) === 'ok' ? suffixed : this.guid;
  }
  /** @internal */
  progress(state: 'inProgress' | 'completed' | 'canceled'): void {
    if (this.state !== 'inProgress' || this.finalizing) return;
    if (state === 'completed') {
      this.finalizing = this.materializeFilename()
        .then((filename) => {
          this.finalFilename = filename;
        })
        .catch(() => {
          this.finalFilename = this.guid;
        })
        .finally(() => {
          this.state = 'completed';
          this.updates.emit();
        });
      return;
    }
    this.state = state;
    this.updates.emit();
  }
  async path(options: WaitOptions = {}): Promise<string> {
    if (this.state === 'inProgress')
      await this.context.browser.waitEvent(
        this.updates,
        () => this.state !== 'inProgress',
        options,
        'download completion',
      );
    if (this.state === 'canceled') throw new StealthCdpError(`Download canceled: ${this.guid}`);
    return join(this.directory, this.finalFilename);
  }
  async saveAs(path: string, options: WaitOptions = {}): Promise<void> {
    await copyFile(await this.path(options), resolve(path));
  }
  async cancel(): Promise<void> {
    await this.context.browser.cdp.send('Browser.cancelDownload', {
      guid: this.guid,
      browserContextId: this.context.id,
    });
  }
}
