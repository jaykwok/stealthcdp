import { Browser } from '../browser/browser.ts';
import type { BrowserContext } from '../browser/context.ts';
import { DisconnectedError } from '../errors.ts';
import { ProxyForwarder } from '../optional/proxy.ts';
import type { Tab } from '../page/tab.ts';
import { abortReason, bounded } from '../utils.ts';
import { defaultMcpLaunchOptions } from './auth.ts';
import type { DevtoolsCaptureManager } from './devtools-capture.ts';
import type { DownloadTracker } from './downloads.ts';
import type { SessionOptions } from './policy.ts';
import type { BrowserAllocation } from './pool.ts';
import type { McpRegistry } from './registry.ts';
import type { BrowserScheduler } from './scheduler.ts';
import type { ClientScopeTracker } from './scope.ts';
import type { TabLifecycleTracker } from './tab-lifecycle.ts';

export interface AcquiredBrowserHandle {
  readonly browser: Browser;
  readonly allocation?: BrowserAllocation;
  readonly proxyForwarder?: ProxyForwarder;
}

/** Acquires a pooled browser or launches a dedicated one (including authenticated proxy forwarding and download context setup). */
export async function acquireOrLaunchBrowser(params: {
  options: SessionOptions;
  effectiveReadOnly: boolean;
  downloadTracker: DownloadTracker;
  signal: AbortSignal;
}): Promise<AcquiredBrowserHandle> {
  const { options, effectiveReadOnly, downloadTracker, signal } = params;
  let allocation: BrowserAllocation | undefined;
  let browser: Browser | undefined;
  let forwarder: ProxyForwarder | undefined;
  try {
    if (options.acquire) {
      allocation = await options.acquire(signal);
      browser = allocation.browser;
    } else {
      const launch = defaultMcpLaunchOptions(options.launch);
      if (options.proxy && !launch.proxyServer) {
        const parsed = new URL(options.proxy);
        if (parsed.username || parsed.password) {
          const creatingForwarder = ProxyForwarder.create(options.proxy);
          let adopted = false;
          try {
            forwarder = await bounded(creatingForwarder, { signal }, 'Starting proxy forwarder');
            adopted = true;
          } finally {
            if (!adopted) {
              void creatingForwarder.then(
                (late) => {
                  if (late !== forwarder) return late.close().catch(() => {});
                },
                () => {},
              );
            }
          }
          launch.proxyServer = forwarder.url;
        } else {
          launch.proxyServer = options.proxy;
        }
      }
      browser = await Browser.launch({
        ...launch,
        signal,
      });
    }
    if (signal.aborted) throw abortReason(signal);
    if (options.downloadDir && !effectiveReadOnly) {
      const contexts = new Set<BrowserContext>();
      if (allocation?.context) {
        contexts.add(allocation.context);
      } else {
        for (const tab of browser.tabs) if (tab.context) contexts.add(tab.context);
      }
      for (const context of contexts) {
        await bounded(
          downloadTracker.prepareContext(context),
          { signal },
          'Preparing download context',
        );
      }
      if (signal.aborted) throw abortReason(signal);
    }
    return { browser, allocation, proxyForwarder: forwarder };
  } catch (error) {
    if (allocation) await allocation.release().catch(() => {});
    else await browser?.close().catch(() => {});
    if (forwarder) await forwarder.close().catch(() => {});
    throw error;
  }
}

export interface BrowserWatcherHost {
  readonly browser: Browser;
  readonly allocation?: BrowserAllocation;
  readonly scheduler: BrowserScheduler;
  readonly allocGen: number;
  readonly options: SessionOptions;
  readonly registry: McpRegistry;
  readonly scopes: ClientScopeTracker;
  readonly tabLifecycle: TabLifecycleTracker;
  readonly downloadTracker: DownloadTracker;
  readonly devtools: DevtoolsCaptureManager;
  readonly dialogs: Map<string, { type: string; message: string; defaultPrompt: string }>;
  readonly dialogFrames: Map<string, string>;
  getBrowserGeneration(): number;
  tabs(): Tab[];
  tabAlias(rawId: string): string;
  rawOpenerId(tab: Tab): string | undefined;
  changed(type: string, tabId?: string, error?: string): void;
  recordEvent(type: string, displayTabId?: string, error?: string): void;
  track<T>(task: Promise<T>): Promise<T>;
  clearLastActiveTabIf(rawTabId: string): void;
}

/** Attaches tab lifecycle, dialog, download, and target metadata watchers for one browser generation. */
export function attachBrowserWatchers(host: BrowserWatcherHost): () => void {
  const {
    browser: opened,
    allocation,
    scheduler: openedScheduler,
    allocGen,
    options,
    registry,
    scopes,
    tabLifecycle,
    downloadTracker,
    devtools,
    dialogs,
    dialogFrames,
  } = host;
  const isCurrentGen = () => host.getBrowserGeneration() === allocGen;

  const watch = (tab: Tab) => {
    if (!isCurrentGen()) return;
    if (allocation?.context && tab.context !== allocation.context) return;
    host.tabAlias(tab.id);
    const info = opened.targetInfo?.get(tab.id);
    const knownTitle = info?.title?.trim();
    if (knownTitle) registry.titles.set(tab.id, knownTitle.slice(0, 500));
    if (info?.openerId && registry.hasTabAlias(info.openerId)) {
      registry.openers.set(tab.id, info.openerId);
    }
    tab.framesManager.retired?.on((frame) => {
      if (!isCurrentGen()) return;
      registry.clearFrameSnapshots(tab.id, frame.id);
    });
    tab.framesManager.changes.on((event) => {
      if (!isCurrentGen()) return;
      if (event && !event.sameDocument && event.frame === tab.mainFrame)
        registry.titles.delete(tab.id);
      if (event && !event.sameDocument) registry.clearFrameSnapshots(tab.id, event.frame.id);
      host.changed('navigation', tab.id);
    });
    tab.session.on('Page.javascriptDialogOpening', (event) => {
      if (!isCurrentGen()) return;
      dialogs.set(tab.id, {
        type: event.type,
        message: event.message.slice(0, 2000),
        defaultPrompt: event.defaultPrompt ?? '',
      });
      if (event.frameId) dialogFrames.set(tab.id, event.frameId);
      else dialogFrames.delete(tab.id);
      host.changed('dialog', tab.id);
    });
    tab.session.on('Page.javascriptDialogClosed', () => {
      if (!isCurrentGen()) return;
      dialogs.delete(tab.id);
      dialogFrames.delete(tab.id);
      host.changed('dialog-closed', tab.id);
    });
    tab.session.disconnected.on(() => {
      openedScheduler.retireTab(tab.id, new DisconnectedError('Tab closed'));
      if (!isCurrentGen()) return;
      const closedAlias = registry.peekTabAlias(tab.id);
      scopes.unbindTab(tab.id);
      tabLifecycle.onTabClosed(tab.id);
      dialogs.delete(tab.id);
      dialogFrames.delete(tab.id);
      host.clearLastActiveTabIf(tab.id);
      downloadTracker.onTabClosed(tab.id);
      registry.onTabClosed(
        tab.id,
        host.tabs().filter((t) => t.id !== tab.id),
        downloadTracker.activeTabIds(allocGen),
      );
      devtools.onTabClosed(tab.id);
      host.recordEvent('tab-closed', closedAlias);
    });
    tab.downloads.on((download) => {
      if (!isCurrentGen()) return;
      downloadTracker.record(tab, download, allocGen, {
        getGeneration: () => host.getBrowserGeneration(),
        tabAlias: (id) => host.tabAlias(id),
        track: (task) => host.track(task),
        onChange: (id) => host.changed('download', id),
      });
    });
    if (options.inputPolicy) tab.setInputPolicy(options.inputPolicy);
    if (tabLifecycle.onTabAttached(tab, host.rawOpenerId(tab))) {
      host.changed('tab-opened', tab.id);
    }
  };

  for (const tab of opened.tabs) watch(tab);
  const offCreated = opened.tabCreated.on(watch);
  const offTargetInfo = opened.cdp?.on?.('Target.targetInfoChanged', ({ targetInfo }) => {
    if (!isCurrentGen()) return;
    if (targetInfo.type !== 'page') return;
    if (!registry.hasTabAlias(targetInfo.targetId)) return;
    const title = targetInfo.title.trim();
    if (title) registry.titles.set(targetInfo.targetId, title.slice(0, 500));
    else registry.titles.delete(targetInfo.targetId);
    if (targetInfo.openerId && registry.hasTabAlias(targetInfo.openerId))
      registry.openers.set(targetInfo.targetId, targetInfo.openerId);
  });
  const offTargetDestroyed = opened.cdp?.on?.('Target.targetDestroyed', ({ targetId }) => {
    if (!isCurrentGen()) return;
    tabLifecycle.onTabClosed(targetId);
  });
  return () => {
    offCreated();
    offTargetInfo?.();
    offTargetDestroyed?.();
  };
}
