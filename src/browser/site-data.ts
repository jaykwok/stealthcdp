import type { Protocol } from 'devtools-protocol';
import { ClearSiteDataError, StealthCdpError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import { isTargetGone } from '../protocol/errors.ts';
import { bounded, budget, httpOrigin, type WaitOptions } from '../utils.ts';
import type { Browser } from './browser.ts';

export type SiteDataType =
  'cookies' | 'localStorage' | 'sessionStorage' | 'indexedDB' | 'cacheStorage' | 'serviceWorkers';

export interface ClearSiteDataOptions extends WaitOptions {
  /** Hosts whose data is cleared together with their subdomains, such as `example.com`. */
  domains?: string[];
  /** Exact HTTP(S) origins: their pages and storage, and the cookies of their host. */
  origins?: string[];
  /**
   * When `true`, clears every known origin in this context (and all cookies when `types` includes
   * `'cookies'`), minus anything matched by `excludeDomains` or `excludeOrigins`. Requires explicit
   * opt-in so omitting `domains` and `origins` cannot wipe the context by accident.
   */
  allKnown?: boolean;
  /**
   * Hosts (and their subdomains) excluded from clearing, taking precedence over `domains`,
   * `origins`, and `allKnown`. Cookies on excluded hosts or partitioned under them are also kept.
   */
  excludeDomains?: string[];
  /**
   * Exact HTTP(S) origins excluded from clearing, taking precedence over `domains`, `origins`, and
   * `allKnown`. Cookies on an excluded origin's host or partitioned under it are also kept.
   */
  excludeOrigins?: string[];
  /** Defaults to every type. */
  types?: SiteDataType[];
  /**
   * Tabs that show a matching origin could write its data back, and tabs that have shown one
   * keep its sessionStorage. "fail" (default) refuses before clearing anything, "close" closes
   * them, and "blank" clears their sessionStorage of matching origins and leaves them on
   * about:blank. Matching pages this client has not attached can only be closed. The call covers
   * the pages open when it starts, attached or not, and not pages that open during it.
   */
  openTabs?: 'fail' | 'close' | 'blank';
  /**
   * One deadline for the whole call, without one by default; each command keeps the connection's
   * command timeout. Restoring a tab after a visit has its own 5 s deadline per step, and a
   * temporary tab still open at the deadline closes after the call returns.
   */
  timeout?: number;
}

export interface ClearSiteDataResult {
  /** Deleted cookies, without their values. */
  cookies: Array<Pick<Protocol.Network.Cookie, 'name' | 'domain' | 'path' | 'partitionKey'>>;
  /** Origins whose storage was cleared. */
  origins: string[];
  /** Target IDs of the tabs and pages that were closed or blanked. */
  tabs: string[];
}

export interface SiteDataHost {
  readonly id?: string;
  readonly browser: Browser;
  readonly tabs: Tab[];
  readonly usedOrigins: ReadonlySet<string>;
  assertOpen(): void;
  forgetOrigin(origin: string): void;
  inContext(
    pages: Protocol.Target.TargetInfo[],
    options: WaitOptions,
  ): Promise<Protocol.Target.TargetInfo[]>;
  visitOrigins(
    tab: Tab,
    origins: string[],
    fn: (frame: Frame, origin: string) => Promise<void>,
    step?: () => WaitOptions,
  ): Promise<void>;
  withPageSession<T>(fn: (session: Session) => Promise<T>, step: () => WaitOptions): Promise<T>;
}

const STORAGE_TYPES: Partial<Record<SiteDataType, string>> = {
  localStorage: 'local_storage',
  indexedDB: 'indexeddb',
  cacheStorage: 'cache_storage',
  serviceWorkers: 'service_workers',
};

export async function clearContextSiteData(
  host: SiteDataHost,
  options: ClearSiteDataOptions,
): Promise<ClearSiteDataResult> {
  host.assertOpen();
  if (!options || typeof options !== 'object')
    throw new TypeError('clearSiteData requires an options object');
  const parseDomain = (domain: string) => {
    const cleaned = domain.toLowerCase().replace(/^\./, '');
    if (
      !cleaned ||
      !URL.canParse(`http://${cleaned}/`) ||
      new URL(`http://${cleaned}/`).hostname !== cleaned
    )
      throw new TypeError(`Not a domain: ${domain}`);
    return cleaned;
  };
  const parseOrigin = (origin: string) => {
    const normalized = httpOrigin(origin);
    if (!normalized) throw new TypeError(`Not an HTTP(S) origin: ${origin}`);
    return normalized;
  };
  const domains = (options.domains ?? []).map(parseDomain);
  const origins = new Set((options.origins ?? []).map(parseOrigin));
  const excludeDomains = (options.excludeDomains ?? []).map(parseDomain);
  const excludeOrigins = new Set((options.excludeOrigins ?? []).map(parseOrigin));
  if (options.allKnown !== undefined && typeof options.allKnown !== 'boolean')
    throw new TypeError('allKnown must be a boolean');
  const allKnown = options.allKnown === true;
  if (!domains.length && !origins.size && !allKnown)
    throw new TypeError('clearSiteData requires domains, origins, or allKnown: true');
  const types = new Set(options.types ?? (Object.keys(STORAGE_TYPES) as SiteDataType[]));
  if (!options.types) types.add('cookies').add('sessionStorage');
  for (const type of types)
    if (!['cookies', 'sessionStorage', ...Object.keys(STORAGE_TYPES)].includes(type))
      throw new TypeError(`Unknown site data type: ${type}`);
  const openTabs = options.openTabs ?? 'fail';
  if (!['fail', 'close', 'blank'].includes(openTabs))
    throw new TypeError('openTabs must be fail, close or blank');

  const hostUnder = (h: string, list: string[]) =>
    list.some((domain) => h === domain || h.endsWith(`.${domain}`));
  const under = (h: string) => hostUnder(h, domains);
  const underExcluded = (h: string) => hostUnder(h, excludeDomains);
  const originExcluded = (origin: string) =>
    excludeOrigins.has(origin) || underExcluded(new URL(origin).hostname);
  const originMatches = (url: string) => {
    const origin = httpOrigin(url);
    if (origin === undefined || originExcluded(origin)) return false;
    return allKnown || origins.has(origin) || under(new URL(origin).hostname);
  };
  const originHosts = new Set([...origins].map((origin) => new URL(origin).hostname));
  const excludeOriginHosts = new Set([...excludeOrigins].map((origin) => new URL(origin).hostname));
  const hostIncluded = (h: string) => allKnown || originHosts.has(h) || under(h);
  const hostExcluded = (h: string) => excludeOriginHosts.has(h) || underExcluded(h);
  const cookieMatches = (cookie: Protocol.Network.Cookie) => {
    const domainHost = cookie.domain.replace(/^\./, '').toLowerCase();
    const key = cookie.partitionKey as Protocol.Network.CookiePartitionKey | string | undefined;
    const site = typeof key === 'string' ? key : key?.topLevelSite;
    const partitionHost =
      site && URL.canParse(site) ? new URL(site).hostname.toLowerCase() : undefined;
    if (hostExcluded(domainHost) || (partitionHost !== undefined && hostExcluded(partitionHost)))
      return false;
    return hostIncluded(domainHost) || (partitionHost !== undefined && hostIncluded(partitionHost));
  };

  const step = budget(options, 'clearSiteData');
  // Filled in as steps complete, so that a call that stops reports what it did.
  const result: ClearSiteDataResult = { cookies: [], origins: [], tabs: [] };
  let refusal: StealthCdpError | undefined;
  try {
    // The call covers the pages of this context open when it starts, attached or not, fixed here
    // before the first wait. Pages that open during the call are left alone.
    const live = new Set(host.browser.tabs.map((tab) => tab.id));
    const pages = new Set(host.tabs.map((tab) => tab.id));
    const unattached = host.browser.pageTargets.filter((info) => !live.has(info.targetId));
    const known = new Set(host.usedOrigins);
    for (const info of await host.inContext(unattached, step())) {
      pages.add(info.targetId);
      const origin = httpOrigin(info.url);
      if (origin) known.add(origin);
    }
    // Collect every origin before any page changes: closing or blanking a tab loses its frames.
    // A page still being attached is waited for, and one attached meanwhile is read as a tab.
    const held = new Map<string, string[]>();
    // Reattaching keeps the target ID but replaces the Tab and its session.
    const collected = new Set<Tab>();
    for (;;) {
      const attaching = [...pages].flatMap((id) => host.browser.attachInProgress(id) ?? []);
      if (attaching.length) {
        await bounded(Promise.allSettled(attaching), step(), 'clearSiteData');
        continue;
      }
      const unread = host.tabs.filter((tab) => pages.has(tab.id) && !collected.has(tab));
      if (!unread.length) break;
      for (const tab of unread) {
        const committed = new Set(tab.origins);
        // History also names origins the tab committed before this client attached it.
        const history = await tab.cdp
          .sendWith('Page.getNavigationHistory', step())
          .catch(() => undefined);
        step();
        for (const entry of history?.entries ?? []) {
          const origin = httpOrigin(entry.url);
          if (origin) committed.add(origin);
        }
        const matching = new Set(held.get(tab.id));
        for (const origin of committed) {
          known.add(origin);
          if (originMatches(origin)) matching.add(origin);
        }
        held.set(tab.id, [...matching]);
        collected.add(tab);
      }
    }

    // Each page is handled by whether this client has it attached now, with no wait since the
    // last check above.
    const session = types.has('sessionStorage');
    const holds = (id: string) => session && !!held.get(id)?.length;
    const tabs = host.tabs.filter(
      (tab) =>
        pages.has(tab.id) &&
        (holds(tab.id) || tab.frames.some((frame) => originMatches(frame.url))),
    );
    const attached = new Set(host.tabs.map((tab) => tab.id));
    // Pages this client has not attached, or no longer has, are known by their target info.
    const foreign = [...pages].flatMap((id) => {
      const info = host.browser.targetInfo.get(id);
      return info && !attached.has(id) && (holds(id) || originMatches(info.url)) ? [info] : [];
    });
    for (const info of foreign) {
      const origin = httpOrigin(info.url);
      if (origin) known.add(origin);
    }
    if (openTabs === 'fail' && (tabs.length || foreign.length))
      throw (refusal = new StealthCdpError(
        `Tabs show these sites or hold their sessionStorage, and could keep or write their data back: ${[...tabs.map((tab) => tab.url), ...foreign.map((info) => info.url)].join(', ')}; pass openTabs: 'close' or 'blank'`,
      ));
    if (openTabs === 'blank' && foreign.length)
      throw (refusal = new StealthCdpError(
        `Pages this client has not attached show these sites or hold their sessionStorage: ${foreign.map((info) => info.url).join(', ')}; attach them with attachTarget() or pass openTabs: 'close'`,
      ));
    // By target ID, as a page attached or detached meanwhile is closed differently. A page that
    // closed by itself needs no closing.
    const close = async (targetId: string) => {
      try {
        // The budget is checked before the page is closed, not after.
        const wait = step();
        const tab = host.tabs.find((t) => t.id === targetId);
        if (tab) await bounded(tab.close(), wait, 'clearSiteData');
        else await host.browser.cdp.sendWith('Target.closeTarget', wait, { targetId });
      } catch (error) {
        if (host.browser.targetInfo.has(targetId) && !isTargetGone(error)) throw error;
      }
      result.tabs.push(targetId);
    };
    const clearSession = (frame: Frame, origin: string) => {
      const wait = step();
      return frame.setStorage({}, 'session', true, origin, wait);
    };
    for (const info of foreign) await close(info.targetId);
    for (const tab of tabs) {
      if (openTabs === 'close') {
        // Closing a tab also discards all of its sessionStorage.
        await close(tab.id);
        continue;
      }
      if (session)
        for (const frame of tab.frames) {
          const origin = httpOrigin(frame.url);
          if (origin && originMatches(origin)) await clearSession(frame, origin);
        }
      await tab.goto('about:blank', step());
      // A tab keeps an origin's sessionStorage after leaving it, and shows it again on return.
      // Suppress origin recording so visiting cleared origins does not re-add them to known origins.
      const tabHeld = held.get(tab.id) ?? [];
      if (session)
        await tab.withoutRecordingOrigins(() =>
          host.visitOrigins(tab, tabHeld, clearSession, step),
        );
      if (session) {
        for (const origin of tabHeld) tab.forgetOrigin(origin);
        for (const origin of tab.origins) if (originMatches(origin)) tab.forgetOrigin(origin);
      }
      result.tabs.push(tab.id);
    }

    const storageTypes = [...types].flatMap((type) => STORAGE_TYPES[type] ?? []).join(',');
    const cleared = new Set<string>();
    if (storageTypes) {
      for (const origin of origins) if (!originExcluded(origin)) cleared.add(origin);
      for (const domain of domains)
        for (const candidate of [`https://${domain}`, `http://${domain}`])
          if (!originExcluded(candidate)) cleared.add(candidate);
      for (const origin of known) if (originMatches(origin)) cleared.add(origin);
    }
    // Only forget an origin from context.origins once every origin-scoped persistent storage
    // type has been cleared; partial clears keep it so a later allKnown clear does not miss
    // remaining cacheStorage or serviceWorkers.
    const forgetsContextOrigins = (Object.keys(STORAGE_TYPES) as SiteDataType[]).every((type) =>
      types.has(type),
    );
    const jar = async () =>
      (
        await host.browser.cdp.sendWith('Storage.getCookies', step(), {
          browserContextId: host.id,
        })
      ).cookies.filter(cookieMatches);
    await host.withPageSession(async (pageSession) => {
      if (storageTypes)
        for (const origin of cleared) {
          await pageSession.sendWith('Storage.clearDataForOrigin', step(), {
            origin,
            storageTypes,
          });
          result.origins.push(origin);
          if (forgetsContextOrigins) host.forgetOrigin(origin);
        }
      if (!types.has('cookies')) return;
      for (const { name, domain, path, partitionKey } of await jar()) {
        await pageSession.sendWith('Network.deleteCookies', step(), {
          name,
          domain,
          path,
          partitionKey,
        });
        result.cookies.push(
          partitionKey ? { name, domain, path, partitionKey } : { name, domain, path },
        );
      }
    }, step);
    if (types.has('cookies')) {
      const remaining = await jar();
      if (remaining.length)
        throw new ClearSiteDataError(
          `Cookies were set again while clearing: ${remaining.map((c) => `${c.name} (${c.domain})`).join(', ')}`,
          result,
        );
    }
    return result;
  } catch (error) {
    if (error === refusal || error instanceof ClearSiteDataError) throw error;
    throw new ClearSiteDataError(
      `clearSiteData stopped: ${error instanceof Error ? error.message : String(error)}`,
      result,
      { cause: error },
    );
  }
}
