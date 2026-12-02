import type { Protocol } from 'devtools-protocol';
import type { Frame } from '../page/frames.ts';
import { checkException } from '../page/frames.ts';
import { releaseObjectGroup } from '../page/runtime.ts';
import type { Session } from '../protocol/connection.ts';
import { isNodeGone } from '../protocol/errors.ts';
import { batchProbeFilterChunks, Element } from './element.ts';
import { isElementEnabled, isElementVisible } from './browser-runtime.ts';
import { StaleElementError } from '../errors.ts';
import { budget, normalizeText, type WaitOptions } from '../utils.ts';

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
  /** The document and its shadow roots, when some of them are closed. */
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

function documentFor(node: Protocol.DOM.Node, frameId: string): Protocol.DOM.Node | undefined {
  if (node.nodeType === 9 && node.frameId === frameId) return node;
  if (node.contentDocument) {
    if (node.frameId === frameId || node.contentDocument.frameId === frameId)
      return node.contentDocument;
    const found = documentFor(node.contentDocument, frameId);
    if (found) return found;
  }
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const found = documentFor(child, frameId);
    if (found) return found;
  }
  return undefined;
}

/** The frame's document in a tree from DOM.getDocument of the frame's session. */
function frameDocument(
  root: Protocol.DOM.Node,
  frame: Frame,
  session: Session,
): Protocol.DOM.Node | undefined {
  return (
    documentFor(root, frame.id) ??
    (frame === frame.manager.mainFrame || frame.parent?.session !== session ? root : undefined)
  );
}

function hasClosedShadow(node: Protocol.DOM.Node): boolean {
  // contentDocument belongs to a separate Frame API, even when in the same process.
  for (const shadow of node.shadowRoots ?? [])
    if (shadow.shadowRootType === 'closed' || hasClosedShadow(shadow)) return true;
  return (node.children ?? []).some(hasClosedShadow);
}

/** `node` and every open or closed shadow root below it, in document order. */
function shadowRoots(node: Protocol.DOM.Node): Protocol.DOM.BackendNodeId[] {
  const roots = [node.backendNodeId];
  const visit = (cur: Protocol.DOM.Node) => {
    for (const shadow of cur.shadowRoots ?? []) {
      if (shadow.shadowRootType !== 'user-agent') roots.push(shadow.backendNodeId);
      visit(shadow);
    }
    for (const child of cur.children ?? []) visit(child);
  };
  visit(node);
  return roots;
}

const ROLE_ALIASES: Record<string, readonly string[]> = {
  option: ['option', 'menulistoption', 'listboxoption'],
  combobox: ['combobox', 'popupbutton'],
};

function roleMatches(nodeRole: string, targetRole: string): boolean {
  if (nodeRole === targetRole) return true;
  const aliases = ROLE_ALIASES[targetRole];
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
          const clickable = hitsText && getComputedStyle(e).pointerEvents !== 'none';
          if (clickable) matched.add(e);
          // A disabled control with pointer-events: none still owns its text and must block outer
          // non-disabled wrapper elements from being selected as a fallback.
          const blockedByDisabled = hitsText && !enabled(e);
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

/**
 * The frame document and its shadow roots when some of them are closed, which only a CDP DOM scan
 * can reach; undefined when there are none. DOM.getDocument is costly on large pages: a negative
 * result is reused briefly, a positive one until the DOM structure changes.
 */
async function closedShadowRoots(
  frame: Frame,
  session: Session,
  step: () => WaitOptions,
): Promise<Protocol.DOM.BackendNodeId[] | undefined> {
  const revision = domRevision(session).value;
  const cached = scans.get(frame);
  if (
    cached &&
    cached.session === session &&
    cached.revision === revision &&
    cached.generation === frame.generation &&
    (cached.roots || performance.now() - cached.at < CLOSED_SHADOW_SCAN_TTL)
  )
    return cached.roots;
  const generation = frame.generation;
  const { root } = await session.sendWith('DOM.getDocument', step(), { depth: -1, pierce: true });
  const document = frameDocument(root, frame, session);
  const roots = document && hasClosedShadow(document) ? shadowRoots(document) : undefined;
  if (generation === frame.generation && revision === domRevision(session).value)
    scans.set(frame, { session, generation, revision, at: performance.now(), roots });
  return roots;
}

async function queryByRole(
  frame: Frame,
  spec: RoleSelector,
  options: QueryOptions,
  step: () => WaitOptions,
  scope?: Protocol.DOM.BackendNodeId,
  filter?: { visible?: boolean; enabled?: boolean },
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
  if (frame.detached)
    throw new StaleElementError('Frame detached during query', { reason: 'frame-detached' });
  if (generation !== frame.generation || session !== frame.session)
    throw new StaleElementError('Document changed during query', { reason: 'context-gone' });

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
  const needFilter =
    options.visible !== undefined ||
    options.enabled !== undefined ||
    filter?.visible !== undefined ||
    filter?.enabled !== undefined;

  for (const ax of nodes) {
    if (allowedSubtree && !allowedSubtree.has(ax.nodeId)) continue;
    if (ax.ignored) continue;
    const rawRole = typeof ax.role?.value === 'string' ? ax.role.value.trim().toLowerCase() : '';
    if (!rawRole || !roleMatches(rawRole, targetRole)) continue;
    const backendId = ax.backendDOMNodeId;
    if (typeof backendId !== 'number' || backendId <= 0 || seenBackendIds.has(backendId)) continue;
    if (wantName !== undefined) {
      const rawName = typeof ax.name?.value === 'string' ? normalizeText(ax.name.value) : '';
      const matched = wantExact
        ? rawName === wantName
        : rawName.toLowerCase().includes(wantName.toLowerCase());
      if (!matched) continue;
    }
    seenBackendIds.add(backendId);
    candidates.push(new Element(frame, backendId, generation, session));
    if (!needFilter && candidates.length >= limit) break;
  }

  if (!candidates.length || !needFilter) return candidates.slice(0, limit);

  const wantVisible = filter?.visible ?? options.visible;
  const wantEnabled = filter?.enabled ?? options.enabled;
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
      if (matched.length >= limit) return matched;
    }
  }
  return matched;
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
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1))
    throw new RangeError('limit must be a positive integer');
  const session = frame.session;
  const generation = frame.generation;
  const step = budget(options, 'query');
  const normalized = typeof selector === 'string' ? { css: selector } : selector;
  if ('role' in normalized) {
    return queryByRole(frame, normalized, options, step, scope, filter);
  }
  const context = await frame.context('isolated', step());
  const pierce = options.pierce !== false && !('xpath' in normalized);
  const group = `scdp-query-${++queryId}`;
  const effectiveFilter =
    filter || options.enabled !== undefined
      ? {
          visible: filter?.visible ?? options.visible,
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
    let result: Protocol.Runtime.CallFunctionOnResponse;
    const closed = pierce ? await closedShadowRoots(frame, session, step) : undefined;
    if (!closed) {
      // Fast path: one call in the isolated world over the document and its open shadow roots.
      let objectId: string | undefined;
      if (scope) {
        try {
          objectId = (
            await session.sendWith('DOM.resolveNode', step(), {
              backendNodeId: scope,
              executionContextId: context,
              objectGroup: group,
            })
          ).object.objectId;
        } catch (error) {
          if (isNodeGone(error))
            throw new StaleElementError('Scope node no longer exists', {
              cause: error,
              reason: 'node-detached',
            });
          throw error;
        }
        if (!objectId)
          throw new StaleElementError('Scope node no longer exists', { reason: 'node-detached' });
      }
      result = await session.sendWith('Runtime.callFunctionOn', step(), {
        ...(objectId ? { objectId } : { executionContextId: context }),
        objectGroup: group,
        functionDeclaration: SEARCH,
        arguments: args(pierce, !objectId),
      });
    } else {
      // Closed shadow roots exist: resolve every root CDP reports and search them in one call.
      let roots: Protocol.DOM.BackendNodeId[];
      if (scope) {
        try {
          roots = shadowRoots(
            (
              await session.sendWith('DOM.describeNode', step(), {
                backendNodeId: scope,
                depth: -1,
                pierce: true,
              })
            ).node,
          );
        } catch (error) {
          if (isNodeGone(error))
            throw new StaleElementError('Scope node no longer exists', {
              cause: error,
              reason: 'node-detached',
            });
          throw error;
        }
      } else roots = closed;
      const resolved = await Promise.all(
        roots.map(async (backendNodeId, index) => {
          try {
            const { object } = await session.sendWith('DOM.resolveNode', step(), {
              backendNodeId,
              executionContextId: context,
              objectGroup: group,
            });
            if (!object.objectId) {
              if (index > 0) return undefined;
              throw new StaleElementError('Node no longer exists', { reason: 'node-detached' });
            }
            return object.objectId;
          } catch (error) {
            if (isNodeGone(error)) {
              if (index > 0) return undefined;
              throw new StaleElementError('Node no longer exists', {
                cause: error,
                reason: 'node-detached',
              });
            }
            throw error;
          }
        }),
      );
      const objects = resolved.filter((id): id is string => Boolean(id));
      result = await session.sendWith('Runtime.callFunctionOn', step(), {
        objectId: objects[0]!,
        objectGroup: group,
        functionDeclaration: SEARCH,
        arguments: [...args(false, false), ...objects.slice(1).map((objectId) => ({ objectId }))],
      });
    }
    checkException(result);
    const matches: Element[] = [];
    if (result.result.objectId) {
      const { result: properties } = await session.sendWith('Runtime.getProperties', step(), {
        objectId: result.result.objectId,
        ownProperties: true,
      });
      const items = properties
        .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
        .sort((a, b) => Number(a.name) - Number(b.name));
      // One budget for the batch: a step() that throws midway would orphan sent requests.
      const wait = step();
      const nodes = await Promise.all(
        items.map((p) =>
          session.sendWith('DOM.describeNode', wait, { objectId: p.value!.objectId! }),
        ),
      );
      for (const { node } of nodes)
        matches.push(new Element(frame, node.backendNodeId, generation, session));
    }
    if (frame.detached)
      throw new StaleElementError('Frame detached during query', { reason: 'frame-detached' });
    if (generation !== frame.generation || session !== frame.session)
      throw new StaleElementError('Document changed during query', { reason: 'context-gone' });
    return options.limit ? matches.slice(0, options.limit) : matches;
  } finally {
    void releaseObjectGroup(session, group);
  }
}
