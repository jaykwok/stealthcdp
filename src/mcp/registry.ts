import type { Tab } from '../page/tab.ts';
import type { Element } from '../dom/element.ts';
import { StaleElementError } from '../errors.ts';
import type { Snapshot, SnapshotOptions } from './snapshot.ts';

const MAX_REFS = 2000;
const MAX_FRAME_ALIASES = 2000;

export interface RefMeta {
  readonly role?: string;
  readonly name?: string;
  readonly tag?: string;
}

export interface StoredRef {
  element: Element;
  key: string;
  meta?: RefMeta;
}

/**
 * Per-session short-ID registry (`t1` tabs, `f1` frames, `e1` element refs), passive title/opener
 * tracking scoped strictly to owned tabs, and generation-bound snapshot diff cache.
 */
export class McpRegistry {
  private refs = new Map<string, StoredRef>();
  private refKeys = new Map<string, string>();
  private refCounter = 0;
  private tabAliases = new Map<string, string>();
  private tabByAlias = new Map<string, string>();
  private tabCounter = 0;
  private frameAliases = new Map<string, string>();
  private frameByAlias = new Map<string, string>();
  private frameCounter = 0;
  readonly titles = new Map<string, string>();
  readonly openers = new Map<string, string>();
  readonly lastSnapshots = new Map<string, Snapshot>();

  get retainedRefs(): number {
    return this.refs.size;
  }

  get retainedTabAliases(): number {
    return this.tabAliases.size;
  }

  hasTabAlias(rawId: string): boolean {
    return this.tabAliases.has(rawId);
  }

  peekTabAlias(rawId: string): string | undefined {
    return this.tabAliases.get(rawId);
  }

  tabAlias(rawId: string): string {
    let alias = this.tabAliases.get(rawId);
    if (!alias) {
      alias = `t${++this.tabCounter}`;
      this.tabAliases.set(rawId, alias);
      this.tabByAlias.set(alias, rawId);
    }
    return alias;
  }

  resolveTabAlias(id: string): string {
    return this.tabByAlias.get(id) ?? id;
  }

  frameAlias(rawId: string, liveTabs?: () => readonly Tab[]): string {
    let alias = this.frameAliases.get(rawId);
    if (!alias) {
      if (this.frameAliases.size >= MAX_FRAME_ALIASES && liveTabs) {
        this.pruneFrameAliases(liveTabs());
      }
      alias = `f${++this.frameCounter}`;
      this.frameAliases.set(rawId, alias);
      this.frameByAlias.set(alias, rawId);
    }
    return alias;
  }

  resolveFrameId(id: string): string {
    return this.frameByAlias.get(id) ?? id;
  }

  pruneFrameAliases(tabs: readonly Tab[]): void {
    const live = new Set<string>();
    for (const tab of tabs) for (const frame of tab.frames) live.add(frame.id);
    for (const [rawId, alias] of this.frameAliases) {
      if (!live.has(rawId)) {
        this.frameAliases.delete(rawId);
        this.frameByAlias.delete(alias);
      }
    }
  }

  tabTitle(tab: Tab): string | undefined {
    const raw = this.titles.get(tab.id) ?? tab.browser?.targetInfo?.get(tab.id)?.title;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed ? trimmed.slice(0, 500) : undefined;
  }

  addRef(element: Element, meta?: RefMeta): string {
    const key = `${element.frame.tab.id}|${element.frame.id}|${element.session.id ?? ''}|${element.generation}|${element.backendNodeId}`;
    const existing = this.refKeys.get(key);
    if (existing && this.touch(existing, meta)) return existing;
    if (this.refs.size >= MAX_REFS) this.pruneRefs();
    while (this.refs.size >= MAX_REFS) {
      const [oldest, record] = this.refs.entries().next().value!;
      this.refs.delete(oldest);
      this.refKeys.delete(record.key);
    }
    const ref = `e${++this.refCounter}`;
    this.refs.set(ref, { element, key, ...(meta ? { meta } : {}) });
    this.refKeys.set(key, ref);
    return ref;
  }

  getRefMeta(ref: string): RefMeta | undefined {
    return this.refs.get(ref)?.meta;
  }

  lookupRef(tab: Tab, ref: string): StoredRef {
    const stored = this.refs.get(ref);
    if (!stored || stored.element.frame.tab.id !== tab.id)
      throw new StaleElementError('Unknown or expired ref; take a fresh snapshot or find');
    this.touch(ref);
    return stored;
  }

  private touch(ref: string, nextMeta?: RefMeta): boolean {
    const record = this.refs.get(ref);
    if (!record) return false;
    if (nextMeta && (nextMeta.role || nextMeta.name || nextMeta.tag)) {
      record.meta = { ...record.meta, ...nextMeta };
    }
    this.refs.delete(ref);
    this.refs.set(ref, record);
    return true;
  }

  pruneRefs(): void {
    for (const [ref, { element, key }] of this.refs) {
      try {
        element.assertValid();
      } catch {
        this.refs.delete(ref);
        this.refKeys.delete(key);
      }
    }
  }

  snapshotCacheKey(
    tabId: string,
    frameId: string,
    options: Pick<SnapshotOptions, 'interactiveOnly' | 'viewportOnly' | 'includeBoxes' | 'limit'>,
  ): string {
    const boxes = options.includeBoxes !== false ? 1 : 0;
    return `${tabId}|${frameId}|${options.interactiveOnly ? 1 : 0}|${options.viewportOnly ? 1 : 0}|${boxes}|${options.limit}`;
  }

  clearFrameSnapshots(tabId: string, frameId: string): void {
    const prefix = `${tabId}|${frameId}|`;
    for (const key of this.lastSnapshots.keys()) {
      if (key.startsWith(prefix)) this.lastSnapshots.delete(key);
    }
  }

  onTabClosed(tabId: string, remainingTabs: readonly Tab[], pinnedTabIds?: Iterable<string>): void {
    this.titles.delete(tabId);
    this.openers.delete(tabId);
    for (const [ref, { element, key }] of this.refs) {
      if (element.frame.tab.id === tabId) {
        this.refs.delete(ref);
        this.refKeys.delete(key);
      }
    }
    for (const key of this.lastSnapshots.keys()) {
      if (key.startsWith(`${tabId}|`)) this.lastSnapshots.delete(key);
    }
    const keepTabs = new Set<string>();
    for (const tab of remainingTabs) keepTabs.add(tab.id);
    for (const [childId, openerId] of this.openers) {
      if (!keepTabs.has(childId)) {
        this.openers.delete(childId);
      } else {
        keepTabs.add(openerId);
      }
    }
    if (pinnedTabIds) {
      for (const id of pinnedTabIds) keepTabs.add(id);
    }
    for (const [rawId, alias] of this.tabAliases) {
      if (!keepTabs.has(rawId)) {
        this.tabAliases.delete(rawId);
        this.tabByAlias.delete(alias);
      }
    }
    this.pruneFrameAliases(remainingTabs);
  }

  clear(): void {
    this.refs.clear();
    this.refKeys.clear();
    this.tabAliases.clear();
    this.tabByAlias.clear();
    this.frameAliases.clear();
    this.frameByAlias.clear();
    this.titles.clear();
    this.openers.clear();
    this.lastSnapshots.clear();
  }
}
