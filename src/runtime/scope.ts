/**
 * Tracks tabs whose lifetime is bound to an active persistent client connection (`ClientScope`).
 * When a connection disconnects (gracefully or after a crash/SIGKILL), all tabs bound to that
 * scope can be deterministically taken and closed without timers or TTL guesswork.
 */
export class ClientScopeTracker {
  private readonly tabToScope = new Map<string, string>();
  private readonly scopeToTabs = new Map<string, Set<string>>();

  /** Binds `rawTabId` to `scopeId`, replacing any prior scope binding for that tab. */
  bind(scopeId: string, rawTabId: string): void {
    const prev = this.tabToScope.get(rawTabId);
    if (prev === scopeId) return;
    if (prev !== undefined) this.unbindTab(rawTabId);
    this.tabToScope.set(rawTabId, scopeId);
    let set = this.scopeToTabs.get(scopeId);
    if (!set) {
      set = new Set();
      this.scopeToTabs.set(scopeId, set);
    }
    set.add(rawTabId);
  }

  /** Returns the owning `scopeId` for `rawTabId`, or `undefined` if persistent. */
  scopeOf(rawTabId: string): string | undefined {
    return this.tabToScope.get(rawTabId);
  }

  /** Removes a tab from scope tracking (e.g. when manually closed or destroyed). */
  unbindTab(rawTabId: string): void {
    const scopeId = this.tabToScope.get(rawTabId);
    if (scopeId === undefined) return;
    this.tabToScope.delete(rawTabId);
    const set = this.scopeToTabs.get(scopeId);
    if (!set) return;
    set.delete(rawTabId);
    if (set.size === 0) this.scopeToTabs.delete(scopeId);
  }

  /** Returns a snapshot of all raw tab IDs currently bound to `scopeId` without removing them. */
  tabsOf(scopeId: string): string[] {
    const set = this.scopeToTabs.get(scopeId);
    return set && set.size > 0 ? [...set] : [];
  }

  /** Atomically removes and returns all raw tab IDs currently bound to `scopeId`. */
  takeScopeTabs(scopeId: string): string[] {
    const set = this.scopeToTabs.get(scopeId);
    if (!set || set.size === 0) return [];
    const tabs = [...set];
    this.scopeToTabs.delete(scopeId);
    for (const tabId of tabs) {
      if (this.tabToScope.get(tabId) === scopeId) {
        this.tabToScope.delete(tabId);
      }
    }
    return tabs;
  }

  /** Number of tracked ephemeral tabs across all active scopes. */
  get size(): number {
    return this.tabToScope.size;
  }

  /** Clears all bindings (e.g. on browser session release/reset). */
  clear(): void {
    this.tabToScope.clear();
    this.scopeToTabs.clear();
  }
}
