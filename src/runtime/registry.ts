import { randomUUID } from 'node:crypto';
import type { Tab } from '../page/tab.ts';
import type { Frame } from '../page/frames.ts';
import type { Element } from '../dom/element.ts';
import { StaleElementError } from '../errors.ts';
import { snapshotCacheKeyFromOptions } from './snapshot/query.ts';
import type {
  InteractiveDiffScope,
  Snapshot,
  SnapshotHistoryScope,
  SnapshotOptions,
} from './snapshot/types.ts';
export type { InteractiveDiffScope, SnapshotHistoryScope } from './snapshot/types.ts';

const MAX_REFS = 2000;
const MAX_FRAME_ALIASES = 2000;
const MAX_SNAPSHOT_HISTORY = 32;
const MAX_LAST_SNAPSHOTS = 64;

export interface RefMeta {
  readonly role?: string;
  readonly name?: string;
  readonly tag?: string;
}

export interface TabMeta {
  readonly tag?: string;
  readonly protected: boolean;
  readonly owned: boolean;
  /** Internal connection ID that explicitly created this tab via `open` (never serialized publicly). */
  readonly creatorConnectionId?: string;
}

export interface StoredRef {
  element: Element;
  key: string;
  meta?: RefMeta;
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
  private _sessionId = randomUUID();
  private refs = new Map<string, StoredRef>();
  private refKeys = new Map<string, string>();
  private refCounter = 0;
  private tabs = new AliasMap('t');
  private frames = new AliasMap('f');
  private readonly tabMetaMap = new Map<string, TabMeta>();
  readonly titles = new Map<string, string>();
  readonly openers = new Map<string, string>();
  readonly lastSnapshots = new Map<string, Snapshot>();
  private readonly lastInteractiveScopes = new Map<string, InteractiveDiffScope>();
  private snapshotCounter = 0;
  private snapshotHistory = new Map<
    string,
    { cacheKey: string; snapshot: Snapshot; scope?: SnapshotHistoryScope }
  >();
  private static readonly MAX_SENSITIVE_DOCS_PER_TAB = 32;
  /**
   * Nodes written via `textFile`, scoped to the owning `Tab` (`WeakMap<object, Map<docKey, Set<backendNodeId>>>`).
   * - When `loaderId` is present, keys by `(sessionId, frameId, loaderId)` so redaction survives
   *   same-document context loss, ref LRU eviction, AND BFCache restore of both main and recreated
   *   child `Frame` objects (bounded to 32 recent documents per tab).
   * - When `loaderId` is empty, keys by `(sessionId, frameInstanceId, documentCommit)` so a new
   *   `Frame` object starting at `documentCommit = 0` never collides with a retired frame.
   */
  private sensitiveNodes = new WeakMap<object, Map<string, Set<number>>>();
  private frameInstanceIds = new WeakMap<Frame, number>();
  private frameInstanceCounter = 0;

  get sessionId(): string {
    return this._sessionId;
  }

  get retainedRefs(): number {
    return this.refs.size;
  }

  getTabMeta(rawId: string): TabMeta {
    return this.tabMetaMap.get(rawId) ?? { protected: false, owned: false };
  }

  setTabMeta(
    rawId: string,
    patch: {
      tag?: string | null;
      protected?: boolean;
      owned?: boolean;
      creatorConnectionId?: string;
    },
  ): TabMeta {
    const prev = this.getTabMeta(rawId);
    const nextTag = patch.tag === null ? undefined : (patch.tag ?? prev.tag);
    const nextProtected = patch.protected ?? prev.protected;
    const nextOwned = patch.owned ?? prev.owned;
    const nextCreator = patch.creatorConnectionId ?? prev.creatorConnectionId;
    const next: TabMeta = {
      ...(nextTag !== undefined ? { tag: nextTag } : {}),
      protected: nextProtected,
      owned: nextOwned,
      ...(nextCreator !== undefined ? { creatorConnectionId: nextCreator } : {}),
    };
    if (
      next.tag === undefined &&
      !next.protected &&
      !next.owned &&
      next.creatorConnectionId === undefined
    ) {
      this.tabMetaMap.delete(rawId);
    } else {
      this.tabMetaMap.set(rawId, next);
    }
    return next;
  }

  /** Synchronously finds all live tabs holding exact `tag`, excluding `excludeRawId` when provided. */
  findTabsByTag(
    tag: string,
    liveRawIds: ReadonlySet<string>,
    excludeRawId?: string,
  ): Array<{ rawId: string; meta: TabMeta }> {
    const matches: Array<{ rawId: string; meta: TabMeta }> = [];
    for (const [rawId, meta] of this.tabMetaMap) {
      if (rawId === excludeRawId || !liveRawIds.has(rawId)) continue;
      if (meta.tag === tag) matches.push({ rawId, meta });
    }
    return matches;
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
    const key = `${element.frame.tab.id}|${element.frame.id}|I:${this.frameInstanceId(element.frame)}|${element.session.id ?? ''}|${element.generation}|${element.backendNodeId}`;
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

  private frameInstanceId(frame: Frame): number {
    let id = this.frameInstanceIds.get(frame);
    if (id === undefined) {
      id = ++this.frameInstanceCounter;
      this.frameInstanceIds.set(frame, id);
    }
    return id;
  }

  private sensitiveOwner(element: Element): object {
    try {
      return element.frame.tab ?? element.frame;
    } catch {
      return element.frame;
    }
  }

  private frameDocKey(frame: Frame): string {
    const sessionPrefix = frame.session.id ?? '';
    return frame.loaderId
      ? `${sessionPrefix}|F:${frame.id}|L:${frame.loaderId}`
      : `${sessionPrefix}|I:${this.frameInstanceId(frame)}|C:${frame.documentCommit}`;
  }

  private sensitiveDocKey(element: Element): string {
    const sessionPrefix = element.session.id ?? '';
    return element.loaderId
      ? `${sessionPrefix}|F:${element.frame.id}|L:${element.loaderId}`
      : `${sessionPrefix}|I:${this.frameInstanceId(element.frame)}|C:${element.documentCommit}`;
  }

  private liveSensitiveDocKeys(owner: object): Set<string> {
    const keys = new Set<string>();
    const maybeTab = owner as { closed?: boolean; frames?: readonly Frame[] };
    if (maybeTab.closed || !Array.isArray(maybeTab.frames)) return keys;
    for (const frame of maybeTab.frames) {
      if (!frame.detached) keys.add(this.frameDocKey(frame));
    }
    return keys;
  }

  /** Marks a DOM node identity (`tab`, frame/document identity, `backendNodeId`) as holding sensitive `textFile` input. */
  markSensitiveElement(element: Element): void {
    const owner = this.sensitiveOwner(element);
    let byDoc = this.sensitiveNodes.get(owner);
    if (!byDoc) {
      byDoc = new Map();
      this.sensitiveNodes.set(owner, byDoc);
    }
    const docKey = this.sensitiveDocKey(element);
    let nodes = byDoc.get(docKey);
    if (!nodes) {
      nodes = new Set();
    } else {
      byDoc.delete(docKey);
    }
    byDoc.set(docKey, nodes);
    if (byDoc.size > McpRegistry.MAX_SENSITIVE_DOCS_PER_TAB) {
      // Evict idle historical/BFCache entries ahead of currently mounted live documents;
      // only fall back to strict LRU across live documents when >32 live frames hold textFile data.
      const liveKeys = this.liveSensitiveDocKeys(owner);
      while (byDoc.size > McpRegistry.MAX_SENSITIVE_DOCS_PER_TAB) {
        let victim: string | undefined;
        for (const key of byDoc.keys()) {
          if (!liveKeys.has(key)) {
            victim = key;
            break;
          }
        }
        victim ??= byDoc.keys().next().value;
        if (victim === undefined) break;
        byDoc.delete(victim);
      }
    }
    nodes.add(element.backendNodeId);
  }

  /** Returns true if this DOM node identity was written via `textFile` in the same document (including after context loss or bounded main/child BFCache restore). */
  isSensitiveElement(element: Element): boolean {
    const byDoc = this.sensitiveNodes.get(this.sensitiveOwner(element));
    if (!byDoc) return false;
    const docKey = this.sensitiveDocKey(element);
    const nodes = byDoc.get(docKey);
    if (!nodes?.has(element.backendNodeId)) return false;
    // Refresh LRU recency on read hits so actively verified forms outlive stale history.
    byDoc.delete(docKey);
    byDoc.set(docKey, nodes);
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
      | 'interactiveOnly'
      | 'excludeDisabled'
      | 'excludeReadonly'
      | 'excludeOffscreen'
      | 'maxValueLength'
      | 'roles'
      | 'excludeRoles'
      | 'viewportOnly'
      | 'includeBoxes'
      | 'limit'
    >,
  ): string {
    return snapshotCacheKeyFromOptions(tabId, frameId, options);
  }

  recordSnapshot(
    cacheKey: string,
    snapshot: Snapshot,
    historyScope?: SnapshotHistoryScope,
  ): string {
    const id = `s${++this.snapshotCounter}`;
    snapshot.snapshotId = id;
    this.lastSnapshots.delete(cacheKey);
    this.lastSnapshots.set(cacheKey, snapshot);
    while (this.lastSnapshots.size > MAX_LAST_SNAPSHOTS) {
      const oldest = this.lastSnapshots.keys().next().value;
      if (!oldest) break;
      this.lastSnapshots.delete(oldest);
    }
    if (historyScope && historyScope.interactiveOnly && !historyScope.viewportOnly) {
      this.lastInteractiveScopes.set(`${historyScope.tabId}|${historyScope.frameId}`, {
        generation: historyScope.generation,
        excludeDisabled: historyScope.excludeDisabled,
        excludeReadonly: historyScope.excludeReadonly,
        excludeOffscreen: historyScope.excludeOffscreen,
        ...(historyScope.maxValueLength !== undefined
          ? { maxValueLength: historyScope.maxValueLength }
          : {}),
        ...(historyScope.roles ? { roles: historyScope.roles } : {}),
        ...(historyScope.excludeRoles ? { excludeRoles: historyScope.excludeRoles } : {}),
        limit: historyScope.limit,
        includeBoxes: historyScope.includeBoxes,
      });
    }
    this.snapshotHistory.set(id, {
      cacheKey,
      snapshot,
      ...(historyScope ? { scope: historyScope } : {}),
    });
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

  lookupSnapshotScope(
    snapshotId: string,
    tabId: string,
    frameId: string,
    generation: number,
  ): SnapshotHistoryScope | undefined {
    const scope = this.snapshotHistory.get(snapshotId)?.scope;
    if (!scope) return undefined;
    if (scope.tabId !== tabId || scope.frameId !== frameId || scope.generation !== generation) {
      return undefined;
    }
    return scope;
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
    this.tabMetaMap.delete(tabId);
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
    this._sessionId = randomUUID();
    this.refs.clear();
    this.refKeys.clear();
    this.tabs.clear();
    this.frames.clear();
    this.tabMetaMap.clear();
    this.titles.clear();
    this.openers.clear();
    this.lastSnapshots.clear();
    this.lastInteractiveScopes.clear();
    this.snapshotHistory.clear();
    this.sensitiveNodes = new WeakMap();
  }
}
