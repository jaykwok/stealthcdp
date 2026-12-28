import { ActionBlockedError, DisconnectedError } from '../errors.ts';
import { cloneInputPolicy } from '../input/behavior.ts';
import type { Tab } from '../page/tab.ts';
import type { BrowserMcpToolset, TabInfo, TabInfoDetail } from './policy.ts';
import type { McpRegistry, TabMeta } from './registry.ts';
import { EnrichedStepError } from './targets.ts';

export interface UniqueTagHost {
  readonly sessionId: string;
  readonly registry: McpRegistry;
  tabs(): Tab[];
  tabAlias(rawId: string): string;
  resolveTabId(id: string): string;
}

/**
 * Synchronously verifies strict CAS preconditions for `uniqueTag: true` without mutating state.
 * Rejects session mismatch, unexpected/multiple conflicts, protected conflict tabs, or stale
 * `expectedPreviousTabId`.
 */
export function checkSessionUniqueTag(
  host: UniqueTagHost,
  options: {
    action: 'open' | 'tab_meta';
    tag: string;
    targetRawTabId?: string;
    expectedPreviousTabId?: string;
    expectedSessionId?: string;
  },
): { migrateFromRawId?: string; migrateFromAlias?: string } {
  const { action, tag, targetRawTabId, expectedPreviousTabId, expectedSessionId } = options;
  if (expectedSessionId !== undefined && host.sessionId !== expectedSessionId) {
    throw new ActionBlockedError(
      `Session mismatch (expected "${expectedSessionId}", current "${host.sessionId}"); refusing unique tag "${tag}"`,
      {
        action,
        reason: 'session-mismatch',
        hint: 'Re-list tabs via browser_tabs; the browser session was recreated.',
      },
    );
  }
  const liveRawIds = new Set(host.tabs().map((t) => t.id));
  const conflicts = host.registry.findTabsByTag(tag, liveRawIds, targetRawTabId);
  const conflictAliases = conflicts.map((c) => host.tabAlias(c.rawId));
  if (conflicts.length === 0) {
    if (expectedPreviousTabId !== undefined) {
      throw new ActionBlockedError(
        `Expected previous holder "${expectedPreviousTabId}" no longer holds tag ${JSON.stringify(tag)}; refusing unique tag migration`,
        {
          action,
          reason: 'tag-conflict',
          hint: 'Re-list tabs via browser_tabs; the previous tab closed or its tag changed.',
        },
      );
    }
    return {};
  }
  if (conflicts.length > 1) {
    throw new EnrichedStepError(
      new ActionBlockedError(
        `Multiple tabs (${conflictAliases.join(', ')}) currently hold tag ${JSON.stringify(tag)}; refusing unique tag migration`,
        {
          action,
          reason: 'tag-conflict',
          hint: 'Clear duplicate tags via tab_meta first before assigning a unique tag.',
        },
      ),
      { conflictTabIds: conflictAliases },
    );
  }
  const holder = conflicts[0]!;
  const holderAlias = conflictAliases[0]!;
  if (expectedPreviousTabId === undefined) {
    throw new EnrichedStepError(
      new ActionBlockedError(
        `Tag ${JSON.stringify(tag)} is already held by tab "${holderAlias}"; pass expectedPreviousTabId="${holderAlias}" to migrate it`,
        {
          action,
          reason: 'tag-conflict',
          hint: `Inspect tab "${holderAlias}" and pass expectedPreviousTabId="${holderAlias}" if you intend to migrate the tag.`,
        },
      ),
      { conflictTabIds: [holderAlias] },
    );
  }
  const expectedRawId = host.resolveTabId(expectedPreviousTabId);
  if (expectedRawId !== holder.rawId) {
    throw new EnrichedStepError(
      new ActionBlockedError(
        `Tag ${JSON.stringify(tag)} is held by tab "${holderAlias}", not expectedPreviousTabId "${expectedPreviousTabId}"; refusing migration`,
        {
          action,
          reason: 'tag-conflict',
          hint: 'Re-list tabs via browser_tabs; tag ownership changed concurrently.',
        },
      ),
      { conflictTabIds: [holderAlias] },
    );
  }
  if (holder.meta.protected) {
    throw new EnrichedStepError(
      new ActionBlockedError(
        `Tab "${holderAlias}" holds tag ${JSON.stringify(tag)} and is protected; unprotect it before migrating`,
        {
          action,
          reason: 'tab-protected',
          hint: `Unprotect tab "${holderAlias}" via browser_navigate(action="tab_meta", protected=false) before migrating its tag.`,
        },
      ),
      { conflictTabIds: [holderAlias] },
    );
  }
  return { migrateFromRawId: holder.rawId, migrateFromAlias: holderAlias };
}

/**
 * Synchronous critical section for strict CAS `uniqueTag`: re-verifies preconditions, clears the
 * sole expected previous holder's tag (preserving its `protected`, `owned`, and creator metadata),
 * and applies `patch` to `targetRawTabId` with zero `await` in between.
 */
export function commitSessionUniqueTag(
  host: UniqueTagHost,
  targetRawTabId: string,
  patch: {
    tag: string;
    protected?: boolean;
    owned?: boolean;
    creatorConnectionId?: string;
  },
  options: {
    action: 'open' | 'tab_meta';
    expectedPreviousTabId?: string;
    expectedSessionId?: string;
  },
): { meta: TabMeta; clearedTagFrom?: string[] } {
  const targetTab = host.tabs().find((t) => t.id === targetRawTabId);
  if (!targetTab || targetTab.closed) {
    throw new DisconnectedError(
      `Target tab "${host.tabAlias(targetRawTabId)}" closed before committing unique tag`,
    );
  }
  const checked = checkSessionUniqueTag(host, {
    action: options.action,
    tag: patch.tag,
    targetRawTabId,
    expectedPreviousTabId: options.expectedPreviousTabId,
    expectedSessionId: options.expectedSessionId,
  });
  if (checked.migrateFromRawId !== undefined) {
    host.registry.setTabMeta(checked.migrateFromRawId, { tag: null });
  }
  const meta = host.registry.setTabMeta(targetRawTabId, patch);
  return {
    meta,
    ...(checked.migrateFromAlias ? { clearedTagFrom: [checked.migrateFromAlias] } : {}),
  };
}

export interface TabActivityProbe {
  readonly tab: Tab;
  readonly visible: boolean | undefined;
  readonly focused: boolean | undefined;
  readonly readyState: 'loading' | 'interactive' | 'complete' | undefined;
}

/** Probes visibility, focus, and readyState across live tabs and picks the active tab. */
export async function probeTabsActivity(
  liveTabs: readonly Tab[],
  options: {
    hasDialog: (rawTabId: string) => boolean;
    fallbackActiveTab: (candidates: readonly Tab[]) => Tab | undefined;
    signal?: AbortSignal;
  },
): Promise<{
  probes: TabActivityProbe[];
  activeTab: Tab | undefined;
  shouldRememberActive: boolean;
}> {
  const probes: TabActivityProbe[] = await Promise.all(
    liveTabs.map(async (tab) => {
      if (tab.closed || tab.crashed || options.hasDialog(tab.id)) {
        return {
          tab,
          visible: undefined,
          focused: undefined,
          readyState: undefined,
        };
      }
      try {
        const res = await tab.mainFrame.evaluate<{
          visible: boolean;
          focused: boolean;
          readyState?: string;
        }>(
          '({ visible: document.visibilityState === "visible", focused: typeof document.hasFocus === "function" ? document.hasFocus() : false, readyState: document.readyState })',
          undefined,
          { world: 'isolated', timeout: 150, signal: options.signal },
        );
        if (
          res &&
          typeof res === 'object' &&
          typeof res.visible === 'boolean' &&
          typeof res.focused === 'boolean'
        ) {
          const readyState: 'loading' | 'interactive' | 'complete' | undefined =
            res.readyState === 'loading' ||
            res.readyState === 'interactive' ||
            res.readyState === 'complete'
              ? res.readyState
              : undefined;
          return { tab, visible: res.visible, focused: res.focused, readyState };
        }
      } catch {}
      return {
        tab,
        visible: undefined,
        focused: undefined,
        readyState: undefined,
      };
    }),
  );
  const focusedTab = probes.find((p) => p.focused)?.tab;
  const visibleTabs = probes.filter((p) => p.visible).map((p) => p.tab);
  let activeTab: Tab | undefined = focusedTab;
  if (!activeTab && visibleTabs.length === 1) {
    activeTab = visibleTabs[0];
  } else if (!activeTab && visibleTabs.length > 1) {
    activeTab = options.fallbackActiveTab(visibleTabs);
  }
  activeTab ??= options.fallbackActiveTab(liveTabs);
  return {
    probes,
    activeTab,
    shouldRememberActive: Boolean(focusedTab || visibleTabs.length > 0),
  };
}

export function formatNoOpenTabsMessage(
  toolset: BrowserMcpToolset,
  toolDisabled: (name: string) => boolean,
): string {
  const hasTabs = !toolDisabled('browser_tabs');
  if (toolset === 'inspect') {
    return hasTabs
      ? 'No accessible open tabs in read-only inspect mode; connect to a browser with an open tab (with exposeExistingTabs enabled) or check browser_tabs'
      : 'No accessible open tabs in read-only inspect mode; connect to a browser with an open tab (with exposeExistingTabs enabled)';
  }
  const hasNavigate = !toolDisabled('browser_navigate');
  if (hasNavigate && hasTabs) {
    return 'No open tabs; call browser_navigate({ action: "open" }) or browser_tabs';
  }
  if (hasNavigate) return 'No open tabs; call browser_navigate({ action: "open" })';
  if (hasTabs) return 'No open tabs; check browser_tabs';
  return 'No open tabs are available in this session';
}

export function formatTabInfo(params: {
  tab: Tab;
  detail: TabInfoDetail;
  tabAlias: string;
  title?: string;
  openerTabId?: string;
  meta: TabMeta;
  isEphemeral: boolean;
  dialog: { type: string; message: string; defaultPrompt: string } | null;
  frameAlias: (rawId: string) => string;
}): TabInfo {
  const { tab, detail, tabAlias, title, openerTabId, meta, isEphemeral, dialog, frameAlias } =
    params;
  const input = tab.inputBehavior.lastReport;
  return {
    tabId: tabAlias,
    url: tab.url,
    ...(title ? { title } : {}),
    ...(openerTabId ? { openerTabId } : {}),
    ...(meta.tag !== undefined ? { tag: meta.tag } : {}),
    protected: meta.protected,
    owned: meta.owned,
    ...(isEphemeral ? { ephemeral: 'connection' as const } : {}),
    ...(detail === 'full'
      ? {
          inputPolicy: cloneInputPolicy(tab.inputBehavior.policy),
          lastInput: input && {
            action: input.action,
            status: input.status,
            events: input.events,
            completedSegments: input.completedSegments,
            cleanup: input.cleanup,
          },
        }
      : {}),
    dialog,
    frames: tab.frames.map((f) => ({
      frameId: frameAlias(f.id),
      parentId: f.parentId ? frameAlias(f.parentId) : null,
      ...(f.name ? { name: f.name } : {}),
      url: f.url,
      generation: f.generation,
    })),
  };
}
