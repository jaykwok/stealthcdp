import type { Tab } from '../page/tab.ts';
import type { Element } from '../dom/element.ts';
import { StaleElementError } from '../errors.ts';
import type { Snapshot, SnapshotOptions } from './snapshot.ts';

const MAX_REFS = 2000;
const MAX_FRAME_ALIASES = 2000;
const MAX_SNAPSHOT_HISTORY = 32;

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

export interface InteractiveDiffScope {
  readonly generation: number;
  readonly excludeDisabled: boolean;
  readonly limit: number;
  readonly includeBoxes: boolean;
}

class AliasMap {
  private readonly forward = new Map<string, string>();
  private readonly reverse = new Map<string, string>();
  private counter = 0;
  private readonly prefix: string;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  get size(): number {
    return this.forward.size;
  }

  has(rawId: string): boolean {
    return this.forward.has(rawId);
  }

  peek(rawId: string): string | undefined {
    return this.forward.get(rawId);
  }

  getOrCreate(rawId: string, beforeCreate?: () => void): string {
    let alias = this.forward.get(rawId);
    if (!alias) {
      beforeCreate?.();
      alias = `${this.prefix}${++this.counter}`;
      this.forward.set(rawId, alias);
      this.reverse.set(alias, rawId);
    }
    return alias;
  }

  resolve(id: string): string {
    return this.reverse.get(id) ?? id;
  }

  retain(keep: ReadonlySet<string>): void {
    for (const [rawId, alias] of this.forward) {
      if (!keep.has(rawId)) {
        this.forward.delete(rawId);
        this.reverse.delete(alias);
      }
    }
  }

  clear(): void {
    this.forward.clear();
    this.reverse.clear();
  }
}

/**
 * Per-session short-ID registry (`t1` tabs, `f1` frames, `e1` element refs), passive title/opener
 * tracking scoped strictly to owned tabs, and generation-bound snapshot diff cache.
 */
export class McpRegistry {
  private refs = new Map<string, StoredRef>();
  private refKeys = new Map<string, string>();
  private refCounter = 0;
  private tabs = new AliasMap('t');
  private frames = new AliasMap('f');
  readonly titles = new Map<string, string>();
  readonly openers = new Map<string, string>();
  readonly lastSnapshots = new Map<string, Snapshot>();
  private readonly lastInteractiveScopes = new Map<string, InteractiveDiffScope>();
  private snapshotCounter = 0;
  private snapshotHistory = new Map<string, { cacheKey: string; snapshot: Snapshot }>();

  get retainedRefs(): number {
    return this.refs.size;
  }

  get retainedTabAliases(): number {
    return this.tabs.size;
  }

  hasTabAlias(rawId: string): boolean {
    return this.tabs.has(rawId);
  }

  peekTabAlias(rawId: string): string | undefined {
    return this.tabs.peek(rawId);
  }

  tabAlias(rawId: string): string {
    return this.tabs.getOrCreate(rawId);
  }

  resolveTabAlias(id: string): string {
    return this.tabs.resolve(id);
  }

  frameAlias(rawId: string, liveTabs?: () => readonly Tab[]): string {
    return this.frames.getOrCreate(rawId, () => {
      if (this.frames.size >= MAX_FRAME_ALIASES && liveTabs) {
        this.pruneFrameAliases(liveTabs());
      }
    });
  }

  resolveFrameId(id: string): string {
    return this.frames.resolve(id);
  }

  pruneFrameAliases(tabs: readonly Tab[]): void {
    const live = new Set<string>();
    for (const tab of tabs) for (const frame of tab.frames) live.add(frame.id);
    this.frames.retain(live);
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

  /** Read-only check that `ref` exists and belongs to `tab` without modifying LRU order or validating DOM liveness. */
  hasRef(tab: Tab, ref: string): boolean {
    const stored = this.refs.get(ref);
    return stored !== undefined && stored.element.frame.tab.id === tab.id;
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
    options: Pick<
      SnapshotOptions,
      'interactiveOnly' | 'excludeDisabled' | 'viewportOnly' | 'includeBoxes' | 'limit'
    >,
  ): string {
    const boxes = options.includeBoxes !== false ? 1 : 0;
    return `${tabId}|${frameId}|${options.interactiveOnly ? 1 : 0}|${options.excludeDisabled ? 1 : 0}|${options.viewportOnly ? 1 : 0}|${boxes}|${options.limit}`;
  }

  recordSnapshot(
    cacheKey: string,
    snapshot: Snapshot,
    interactiveScope?: { tabId: string; frameId: string; scope: InteractiveDiffScope },
  ): string {
    const id = `s${++this.snapshotCounter}`;
    snapshot.snapshotId = id;
    this.lastSnapshots.set(cacheKey, snapshot);
    if (interactiveScope) {
      this.lastInteractiveScopes.set(
        `${interactiveScope.tabId}|${interactiveScope.frameId}`,
        interactiveScope.scope,
      );
    }
    this.snapshotHistory.set(id, { cacheKey, snapshot });
    while (this.snapshotHistory.size > MAX_SNAPSHOT_HISTORY) {
      const oldest = this.snapshotHistory.keys().next().value;
      if (!oldest) break;
      this.snapshotHistory.delete(oldest);
    }
    return id;
  }

  latestInteractiveScope(
    tabId: string,
    frameId: string,
    generation: number,
  ): InteractiveDiffScope | undefined {
    const entry = this.lastInteractiveScopes.get(`${tabId}|${frameId}`);
    return entry && entry.generation === generation ? entry : undefined;
  }

  lookupSnapshot(snapshotId: string, cacheKey: string): Snapshot | undefined {
    const entry = this.snapshotHistory.get(snapshotId);
    if (!entry || entry.cacheKey !== cacheKey) return undefined;
    return entry.snapshot;
  }

  clearFrameSnapshots(tabId: string, frameId: string): void {
    const prefix = `${tabId}|${frameId}|`;
    this.lastInteractiveScopes.delete(`${tabId}|${frameId}`);
    for (const key of this.lastSnapshots.keys()) {
      if (key.startsWith(prefix)) this.lastSnapshots.delete(key);
    }
    for (const [id, entry] of this.snapshotHistory) {
      if (entry.cacheKey.startsWith(prefix)) this.snapshotHistory.delete(id);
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
    for (const key of this.lastInteractiveScopes.keys()) {
      if (key.startsWith(`${tabId}|`)) this.lastInteractiveScopes.delete(key);
    }
    for (const key of this.lastSnapshots.keys()) {
      if (key.startsWith(`${tabId}|`)) this.lastSnapshots.delete(key);
    }
    for (const [id, entry] of this.snapshotHistory) {
      if (entry.cacheKey.startsWith(`${tabId}|`)) this.snapshotHistory.delete(id);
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
    this.tabs.retain(keepTabs);
    this.pruneFrameAliases(remainingTabs);
  }

  clear(): void {
    this.refs.clear();
    this.refKeys.clear();
    this.tabs.clear();
    this.frames.clear();
    this.titles.clear();
    this.openers.clear();
    this.lastSnapshots.clear();
    this.lastInteractiveScopes.clear();
    this.snapshotHistory.clear();
  }
}
