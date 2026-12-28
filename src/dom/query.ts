import type { Protocol } from 'devtools-protocol';
import type { Frame } from '../page/frames.ts';
import {
  lateGroupRelease,
  releaseObjectGroup,
  resolveBackendNode,
  resolveBackendNodes,
  throwEvaluationException,
  type ReleaseGroupRef,
  type ResolveNodeSend,
} from '../page/runtime.ts';
import type { Session } from '../protocol/connection.ts';
import { isNodeGone, isObjectGone } from '../protocol/errors.ts';
import {
  collectShadowRootEntries,
  discoverFrameClosedShadowRoots,
  type ClosedShadowRootEntry,
  type ClosedShadowSend,
} from './closed-shadow.ts';
import { batchProbeFilterChunks } from './batch.ts';
import { Element } from './element.ts';
import { isElementEnabled, isElementVisible } from './browser-runtime.ts';
import { ProtocolError, StaleElementError } from '../errors.ts';
import { budget, normalizeText, positiveInt, type WaitOptions } from '../utils.ts';

export interface RoleSelector {
  readonly role: string;
  readonly name?: string;
  readonly exact?: boolean;
}

export type Selector =
  | string
  | { readonly css: string }
  | { readonly xpath: string }
  | { readonly text: string; readonly exact?: boolean }
  | RoleSelector;

/** `timeout` and `signal` bound the whole query, including every CDP request it makes. */
export interface QueryOptions extends WaitOptions {
  pierce?: boolean;
  /** Require matches to be visible (`true`). Pass `false` to include hidden matches (disabling `{ text }`'s default visible filter). */
  visible?: boolean;
  /** Filter matches by enabled state (`isElementEnabled()`). */
  enabled?: boolean;
  /** At most this many matches; 10,000 by default. */
  limit?: number;
}

let queryId = 0;

/** How long a "no closed shadow roots" DOM scan is trusted for the same document generation. */
const CLOSED_SHADOW_SCAN_TTL = 1000;

interface Scan {
  session: Session;
  generation: number;
  revision: number;
  at: number;
  /** Author shadow root IDs when the frame contains at least one closed shadow root. */
  roots?: Protocol.DOM.BackendNodeId[];
}

const scans = new WeakMap<Frame, Scan>();
const revisions = new WeakMap<Session, { value: number }>();
const STRUCTURAL_EVENTS = new Set([
  'DOM.documentUpdated',
  'DOM.setChildNodes',
  'DOM.childNodeInserted',
  'DOM.childNodeRemoved',
  'DOM.shadowRootPushed',
  'DOM.shadowRootPopped',
]);

function domRevision(session: Session): { value: number } {
  let revision = revisions.get(session);
  if (!revision) {
    revision = { value: 0 };
    revisions.set(session, revision);
    const current = revision;
    session.onAny((event) => {
      if (STRUCTURAL_EVENTS.has(event.method)) current.value++;
    });
  }
  return revision;
}

function assertFrameCurrent(frame: Frame, generation: number, session: Session): void {
  if (frame.detached)
    throw new StaleElementError('Frame detached during query', { reason: 'frame-detached' });
  if (generation !== frame.generation || session !== frame.session)
    throw new StaleElementError('Document changed during query', { reason: 'context-gone' });
}

const ROLE_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ['option', ['option', 'menulistoption', 'listboxoption']],
  ['combobox', ['combobox', 'popupbutton']],
]);

/** Matches a lowercased AX role against a target role (including Blink ARIA aliases), immune to prototype lookups. */
export function matchesAriaRole(nodeRole: string, targetRole: string): boolean {
  if (nodeRole === targetRole) return true;
  const aliases = ROLE_ALIASES.get(targetRole);
  return aliases ? aliases.includes(nodeRole) : false;
}

// Runs in the isolated world. `roots` are searched in order; with `walk`, open shadow roots below
// them are added too (the isolated world never sees closed roots, which are passed in `extra`).
// Supports `>>>` deep shadow-piercing CSS combinators (e.g. `my-dialog >>> button.confirm`).
const SEARCH = `function(spec, visible, limit, walk, useDocument, ...extra) {
  const closedByHost = new Map();
  const rootList = [useDocument ? document : this];
  for (const item of extra) {
    if (!item) continue;
    rootList.push(item);
    if (item.nodeType === 11 && item.host) closedByHost.set(item.host, item);
  }
  const collectSubRoots = (base, includeOpen) => {
    const out = [base];
    if (!includeOpen) return out;
    const visit = (r) => {
      if (!r) return;
      const ownSr = r.shadowRoot || closedByHost.get(r);
      if (ownSr && !out.includes(ownSr)) { out.push(ownSr); visit(ownSr); }
      if (typeof r.querySelectorAll === 'function') {
        for (const e of r.querySelectorAll('*')) {
          const sr = e.shadowRoot || closedByHost.get(e);
          if (sr && !out.includes(sr)) { out.push(sr); visit(sr); }
        }
      }
    };
    visit(base);
    return out;
  };
  const roots = walk ? collectSubRoots(rootList[0], true) : rootList;
  for (let i = 1; i < rootList.length; i++) {
    if (!roots.includes(rootList[i])) roots.push(rootList[i]);
  }
  const norm = ${normalizeText.toString()};
  const shown = ${isElementVisible.toString()};
  const enabled = ${isElementEnabled.toString()};
  const texts = new Map();
  const textOf = e => { let t = texts.get(e); if (t === undefined) { t = norm(e.textContent || ''); texts.set(e, t); } return t; };
  const queryDeepCss = (css, initialRoots) => {
    const segments = css.includes('>>>') ? css.split('>>>').map(s => s.trim()).filter(Boolean) : [css];
    if (!segments.length) return [];
    let currentRoots = initialRoots;
    let currentMatches = [];
    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      const nextMatches = [];
      const seen = new Set();
      for (const r of currentRoots) {
        if (!r || (r.nodeType === 11 && 'host' in r && (!r.host || !r.host.isConnected))) continue;
        if (typeof r.querySelectorAll !== 'function') continue;
        for (const el of r.querySelectorAll(seg)) {
          if (!seen.has(el)) { seen.add(el); nextMatches.push(el); }
        }
      }
      currentMatches = nextMatches;
      if (s < segments.length - 1) {
        const nextRoots = [];
        for (const m of currentMatches) {
          for (const sub of collectSubRoots(m, true)) {
            if (!nextRoots.includes(sub)) nextRoots.push(sub);
          }
        }
        currentRoots = nextRoots;
      }
    }
    return currentMatches;
  };
  let items = [];
  if (spec.css !== undefined && spec.css.includes('>>>')) {
    items = queryDeepCss(spec.css, roots);
  } else {
    for (const root of roots) {
      if (!root || (root.nodeType === 11 && 'host' in root && (!root.host || !root.host.isConnected))) continue;
      if (spec.css !== undefined) { for (const el of root.querySelectorAll(spec.css)) items.push(el); }
      else if (spec.xpath !== undefined) {
        const doc = root.ownerDocument || root;
        const results = doc.evaluate(spec.xpath, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE);
        for (let i = 0; i < results.snapshotLength; i++) { const e = results.snapshotItem(i); if (e.nodeType === 1) items.push(e); }
      } else {
        const text = norm(spec.text);
        const textMatch = e => {
          if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(e.tagName)) return false;
          const t = textOf(e);
          return spec.exact ? t === text : t.includes(text);
        };
        const all = Array.from(root.querySelectorAll('*'));
        const matched = new Set();
        const hasDescendant = new Set();
        for (let i = all.length - 1; i >= 0; i--) {
          const e = all[i];
          const hitsText = textMatch(e);
          const visOk = spec.matchVisible !== undefined ? shown(e) === spec.matchVisible : !visible || shown(e);
          const clickable = hitsText && visOk && getComputedStyle(e).pointerEvents !== 'none';
          if (clickable) matched.add(e);
          // A visible disabled control with pointer-events: none still owns its text and must block
          // outer non-disabled wrapper elements from being selected as a fallback.
          const blockedByDisabled = hitsText && visOk && !enabled(e);
          if (matched.has(e) || hasDescendant.has(e) || blockedByDisabled) {
            const p = e.parentNode;
            if (p && p !== root) hasDescendant.add(p);
          }
        }
        for (const e of all) if (matched.has(e) && !hasDescendant.has(e)) items.push(e);
      }
      if (spec.text === undefined && !visible && spec.matchVisible === undefined && spec.matchEnabled === undefined && items.length >= limit) break;
    }
  }
  if (spec.text !== undefined) items.sort((a, b) => textOf(a).length - textOf(b).length);
  const selected = [];
  for (const e of items) {
    if (selected.length >= limit) break;
    if (spec.matchVisible !== undefined ? shown(e) !== spec.matchVisible : visible && !shown(e)) continue;
    if (spec.matchEnabled !== undefined && enabled(e) !== spec.matchEnabled) continue;
    selected.push(e);
  }
  return selected;
}`;

function sameRoots(
  a: readonly Protocol.DOM.BackendNodeId[] | undefined,
  b: readonly Protocol.DOM.BackendNodeId[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Author shadow roots in the frame when at least one is closed (which only a CDP DOM scan can
 * reach); `undefined` when there are none. Positive entries expire on `CLOSED_SHADOW_SCAN_TTL`
 * while `revision === 0` (when DOM mutation events are not enabled) and stay valid until the next
 * structural DOM event once events are flowing.
 */
async function closedShadowRoots(
  frame: Frame,
  session: Session,
  executionContextId: Protocol.Runtime.ExecutionContextId,
  group: ReleaseGroupRef,
  step: () => WaitOptions,
  forceRefresh = false,
): Promise<{ roots: Protocol.DOM.BackendNodeId[] | undefined; fromCache: boolean }> {
  const revision = domRevision(session).value;
  const cached = scans.get(frame);
  if (
    !forceRefresh &&
    cached &&
    cached.session === session &&
    cached.revision === revision &&
    cached.generation === frame.generation &&
    ((cached.roots && revision > 0) || performance.now() - cached.at < CLOSED_SHADOW_SCAN_TTL)
  )
    return { roots: cached.roots, fromCache: true };
  const generation = frame.generation;
  const send: ClosedShadowSend = (method, ...params) => {
    const wait =
      method === 'Runtime.callFunctionOn'
        ? lateGroupRelease(step(), session, group, (reply) =>
            Boolean(
              (reply as Protocol.Runtime.CallFunctionOnResponse | undefined)?.result?.objectId,
            ),
          )
        : step();
    return session.sendWith(method, wait, ...params);
  };
  let entries: ClosedShadowRootEntry[];
  try {
    entries = await discoverFrameClosedShadowRoots(
      send,
      { executionContextId, objectGroup: group.name },
      { includeOpen: true },
    );
  } catch (error) {
    if ((error instanceof ProtocolError && error.code === -32601) || isNodeGone(error))
      return { roots: undefined, fromCache: false };
    throw error;
  }
  const roots = entries.some((entry) => entry.shadowRootType === 'closed')
    ? entries.map((entry) => entry.shadowRootBackendNodeId)
    : undefined;
  if (generation === frame.generation && revision === domRevision(session).value)
    scans.set(frame, { session, generation, revision, at: performance.now(), roots });
  return { roots, fromCache: false };
}

/** @internal */
export async function queryByRole(
  frame: Frame,
  spec: RoleSelector,
  options: QueryOptions,
  step: () => WaitOptions,
  scope?: Protocol.DOM.BackendNodeId,
  filter?: { visible?: boolean; enabled?: boolean },
  axOut?: Map<Element, { role: string; name: string }>,
): Promise<Element[]> {
  const session = frame.session;
  const generation = frame.generation;
  const limit = options.limit ?? 10_000;
  const targetRole = spec.role.trim().toLowerCase();
  if (!targetRole) throw new TypeError('role selector requires a non-empty role');
  const wantName = spec.name !== undefined ? normalizeText(spec.name) : undefined;
  const wantExact = spec.exact === true;

  const { nodes } = await session.sendWith('Accessibility.getFullAXTree', step(), {
    frameId: frame.id,
  });
  assertFrameCurrent(frame, generation, session);

  let allowedSubtree: Set<string> | undefined;
  if (scope !== undefined) {
    const byId = new Map<string, Protocol.Accessibility.AXNode>();
    const roots: string[] = [];
    for (const ax of nodes) {
      byId.set(ax.nodeId, ax);
      if (ax.backendDOMNodeId === scope) roots.push(ax.nodeId);
    }
    if (!roots.length) return [];
    allowedSubtree = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (allowedSubtree.has(id)) continue;
      allowedSubtree.add(id);
      const item = byId.get(id);
      if (item?.childIds) {
        for (const childId of item.childIds) stack.push(childId);
      }
    }
  }

  const seenBackendIds = new Set<number>();
  const candidates: Element[] = [];
  const candidateAx = axOut ? new Map<Element, { role: string; name: string }>() : undefined;
  const wantVisible = filter?.visible ?? (options.visible === true ? true : undefined);
  const wantEnabled = filter?.enabled ?? options.enabled;
  const needFilter = wantVisible !== undefined || wantEnabled !== undefined;

  for (const ax of nodes) {
    if (allowedSubtree && !allowedSubtree.has(ax.nodeId)) continue;
    if (ax.ignored) continue;
    const origRole = typeof ax.role?.value === 'string' ? ax.role.value : '';
    const rawRole = origRole.trim().toLowerCase();
    if (!rawRole || !matchesAriaRole(rawRole, targetRole)) continue;
    const backendId = ax.backendDOMNodeId;
    if (typeof backendId !== 'number' || backendId <= 0 || seenBackendIds.has(backendId)) continue;
    const origName = typeof ax.name?.value === 'string' ? ax.name.value : '';
    if (wantName !== undefined) {
      const rawName = normalizeText(origName);
      const matched = wantExact
        ? rawName === wantName
        : rawName.toLowerCase().includes(wantName.toLowerCase());
      if (!matched) continue;
    }
    seenBackendIds.add(backendId);
    const element = new Element(frame, backendId, generation, session);
    candidates.push(element);
    candidateAx?.set(element, { role: origRole, name: origName });
    if (!needFilter && candidates.length >= limit) break;
  }

  const emit = (items: Element[]): Element[] => {
    if (axOut && candidateAx) {
      for (const el of items) {
        const meta = candidateAx.get(el);
        if (meta) axOut.set(el, meta);
      }
    }
    return items;
  };

  if (!candidates.length || !needFilter) return emit(candidates.slice(0, limit));

  const matched: Element[] = [];
  for await (const { offset, results } of batchProbeFilterChunks(
    candidates,
    { text: false, visible: wantVisible !== undefined, enabled: wantEnabled !== undefined },
    step(),
  )) {
    for (let i = 0; i < results.length; i++) {
      const probe = results[i]!;
      if (!probe.ok) continue;
      if (wantVisible !== undefined && probe.value.visible !== wantVisible) continue;
      if (wantEnabled !== undefined && probe.value.enabled !== wantEnabled) continue;
      matched.push(candidates[offset + i]!);
      if (matched.length >= limit) return emit(matched);
    }
  }
  return emit(matched);
}

export async function query(
  frame: Frame,
  selector: Selector,
  options: QueryOptions = {},
  scope?: Protocol.DOM.BackendNodeId,
  filter?: { visible?: boolean; enabled?: boolean },
): Promise<Element[]> {
  if (frame.detached)
    throw new StaleElementError('Cannot query detached frame', { reason: 'frame-detached' });
  if (options.limit !== undefined) positiveInt(options.limit, 'limit');
  const session = frame.session;
  const generation = frame.generation;
  const step = budget(options, 'query');
  const normalized = typeof selector === 'string' ? { css: selector } : selector;
  if ('role' in normalized) {
    return queryByRole(frame, normalized, options, step, scope, filter);
  }
  const context = await frame.context('isolated', step());
  const pierce = options.pierce !== false && !('xpath' in normalized);
  const group: ReleaseGroupRef & { released: boolean } = {
    name: `scdp-query-${++queryId}`,
    released: false,
  };
  const effectiveFilter =
    filter || options.enabled !== undefined
      ? {
          visible: filter?.visible,
          enabled: filter?.enabled ?? options.enabled,
        }
      : undefined;
  const args = (walk: boolean, useDocument: boolean) => [
    {
      value: effectiveFilter
        ? {
            ...normalized,
            matchVisible: effectiveFilter.visible,
            matchEnabled: effectiveFilter.enabled,
          }
        : normalized,
    },
    { value: options.visible ?? 'text' in normalized },
    { value: options.limit ?? 10_000 },
    { value: walk },
    { value: useDocument },
  ];
  try {
    const resolveSend: ResolveNodeSend = (params, opts) =>
      session.sendWith('DOM.resolveNode', opts, params);
    let scopeObjectId: string | undefined;
    const executeSearch = async (
      closed: readonly Protocol.DOM.BackendNodeId[] | undefined,
    ): Promise<{ matches: Element[]; missingExtra: boolean }> => {
      let extraBackendIds: readonly Protocol.DOM.BackendNodeId[] = [];
      if (closed) {
        if (scope !== undefined) {
          try {
            const { node } = await session.sendWith('DOM.describeNode', step(), {
              backendNodeId: scope,
              depth: -1,
              pierce: true,
            });
            extraBackendIds = collectShadowRootEntries(node, true).map(
              (entry) => entry.shadowRootBackendNodeId,
            );
          } catch (error) {
            if (isNodeGone(error))
              throw new StaleElementError('Scope node no longer exists', {
                cause: error,
                reason: 'node-detached',
              });
            throw error;
          }
        } else {
          extraBackendIds = closed;
        }
      }
      const needScope = scope !== undefined && scopeObjectId === undefined;
      const resolveWait = needScope || extraBackendIds.length ? step() : undefined;
      const [resolvedScope, extraResolved] = await Promise.all([
        needScope
          ? resolveBackendNode(resolveSend, scope, {
              session,
              wait: resolveWait!,
              group,
              objectGroup: group.name,
              executionContextId: context,
              required: true,
              missingMessage: 'Scope node no longer exists',
            })
          : Promise.resolve(scopeObjectId),
        extraBackendIds.length
          ? resolveBackendNodes(resolveSend, extraBackendIds, {
              session,
              wait: resolveWait!,
              group,
              objectGroup: group.name,
              executionContextId: context,
            })
          : Promise.resolve([]),
      ]);
      scopeObjectId = resolvedScope;
      const callWait = lateGroupRelease(step(), session, group, (reply) =>
        Boolean((reply as Protocol.Runtime.CallFunctionOnResponse | undefined)?.result?.objectId),
      );
      const result = await session.sendWith('Runtime.callFunctionOn', callWait, {
        ...(scopeObjectId ? { objectId: scopeObjectId } : { executionContextId: context }),
        objectGroup: group.name,
        functionDeclaration: SEARCH,
        arguments: [
          ...args(closed ? false : pierce, !scopeObjectId),
          ...extraResolved
            .filter((id): id is string => Boolean(id))
            .map((objectId) => ({ objectId })),
        ],
      });
      throwEvaluationException(result);
      const matches: Element[] = [];
      if (result.result.objectId) {
        const propsWait = lateGroupRelease(step(), session, group);
        const { result: properties } = await session.sendWith('Runtime.getProperties', propsWait, {
          objectId: result.result.objectId,
          ownProperties: true,
        });
        const items = properties
          .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
          .sort((a, b) => Number(a.name) - Number(b.name));
        // Describe in bounded chunks so large matches never flood CDP, and skip transiently detached
        // nodes instead of aborting the whole query/waitForSelector.
        const DESCRIBE_CHUNK = 64;
        for (let i = 0; i < items.length; i += DESCRIBE_CHUNK) {
          const wait = step();
          const slice = items.slice(i, i + DESCRIBE_CHUNK);
          const described = await Promise.all(
            slice.map((p) =>
              session
                .sendWith('DOM.describeNode', wait, { objectId: p.value!.objectId! })
                .catch((error: unknown) => {
                  if (isNodeGone(error) || isObjectGone(error)) return undefined;
                  throw error;
                }),
            ),
          );
          for (const item of described) {
            if (item)
              matches.push(new Element(frame, item.node.backendNodeId, generation, session));
          }
        }
      }
      return { matches, missingExtra: extraResolved.some((id) => !id) };
    };
    const scan = pierce ? await closedShadowRoots(frame, session, context, group, step) : undefined;
    let { matches, missingExtra } = await executeSearch(scan?.roots);
    if (
      pierce &&
      scan?.fromCache &&
      domRevision(session).value === 0 &&
      (missingExtra || matches.length === 0)
    ) {
      const refreshed = await closedShadowRoots(frame, session, context, group, step, true);
      if (!sameRoots(refreshed.roots, scan.roots)) {
        ({ matches } = await executeSearch(refreshed.roots));
      }
    }
    assertFrameCurrent(frame, generation, session);
    return options.limit ? matches.slice(0, options.limit) : matches;
  } finally {
    group.released = true;
    void releaseObjectGroup(session, group.name);
  }
}
