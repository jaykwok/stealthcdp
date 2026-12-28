import type { Protocol } from 'devtools-protocol';
import { Element } from '../../dom/element.ts';
import { decodeAttributes } from '../../dom/hit-test.ts';
import { query as queryElements } from '../../dom/query.ts';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import type { Session } from '../../protocol/connection.ts';
import { budget, normalizeText, type WaitOptions } from '../../utils.ts';
import { frameViewportClip, inViewport, intersectBox, type Box } from '../geometry.ts';
import type { McpRegistry, RefMeta } from '../registry.ts';
import { frameGeometry } from './capture.ts';
import { diffSnapshots } from './diff.ts';
import { sliceWithFocus } from './paginate.ts';
import { snapshotCacheKeyFromQuery } from './query.ts';
import {
  axProperty,
  findUniqueRoleRootNode,
  LANDMARK_ROLES,
  selectActiveDialogNode,
  selectNodes,
} from './select.ts';
import type {
  FrameGeometry,
  Snapshot,
  SnapshotDiff,
  SnapshotFrameTarget,
  SnapshotLandmark,
  SnapshotNode,
  SnapshotQuery,
} from './types.ts';
import { applySnapshotNodeValue } from './values.ts';

const STATES = [
  'disabled',
  'focused',
  'checked',
  'selected',
  'expanded',
  'pressed',
  'required',
  'readonly',
  'invalid',
  'multiselectable',
  'level',
];
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

function compactFrameUrl(parentUrl: string, childUrl: string): string {
  if (!childUrl || childUrl === 'about:blank') return 'about:blank';
  try {
    const child = new URL(childUrl);
    if (child.protocol === 'http:' || child.protocol === 'https:') {
      let sameOrigin = false;
      try {
        sameOrigin = Boolean(parentUrl) && new URL(parentUrl).origin === child.origin;
      } catch {}
      const raw = sameOrigin ? child.pathname : `${child.origin}${child.pathname}`;
      return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
    }
    const stripped = `${child.protocol}${child.pathname}`.split('?')[0] ?? child.protocol;
    return stripped.length > 60 ? `${stripped.slice(0, 59)}…` : stripped;
  } catch {
    const stripped = childUrl.split(/[?#]/)[0] ?? childUrl;
    return stripped.length > 120 ? `${stripped.slice(0, 119)}…` : stripped;
  }
}

export interface SnapshotHost {
  readonly registry: McpRegistry;
  readonly selectedClassPattern?: RegExp | false;
  element(tabId: string, ref: string): Element;
  frame(tabId: string, frameId?: string): Frame;
  resolveFrameTarget(tabId: string, target: SnapshotFrameTarget): Frame;
  assertLogicalFrameMatches(
    frame: Frame,
    locator: { readonly name?: string; readonly url?: string },
    context: string,
  ): void;
  frameAlias(frameId: string): string;
  addRef(element: Element, meta: RefMeta): string;
  compactTabInfo(tab: Tab): Pick<Snapshot, 'tabId' | 'url' | 'title' | 'dialog' | 'frames'>;
}

interface ResolvedSnapshotScope {
  readonly frame: Frame;
  readonly session: Session;
  readonly generation: number;
  readonly rootElement?: Element;
  readonly rootBackendNodeId?: number;
  readonly hasExplicitRoot: boolean;
  assertCurrent(): void;
}

async function resolveSnapshotScope(
  host: SnapshotHost,
  tabId: string,
  query: SnapshotQuery,
  step: () => WaitOptions,
): Promise<ResolvedSnapshotScope> {
  if (query.root?.kind === 'activeDialog') {
    throw new TypeError('snapshot.root="activeDialog" must be resolved to a modal ref first');
  }
  const rootElement = query.root?.kind === 'ref' ? host.element(tabId, query.root.ref) : undefined;
  const frameTarget = query.frameTarget;
  const explicitFrame =
    frameTarget && (frameTarget.frameId !== undefined || frameTarget.frame !== undefined)
      ? host.resolveFrameTarget(tabId, frameTarget)
      : undefined;
  if (rootElement && explicitFrame && rootElement.frame.id !== explicitFrame.id) {
    throw new StaleElementError('root ref belongs to a different frame');
  }
  const frame = rootElement?.frame ?? explicitFrame ?? host.frame(tabId, undefined);
  const session = frame.session;
  const generation = frame.generation;
  const assertCurrent = () => {
    if (frame.detached || frame.session !== session || frame.generation !== generation) {
      throw new StaleElementError('Frame changed while taking snapshot', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    }
    if (frameTarget?.frame) {
      host.assertLogicalFrameMatches(frame, frameTarget.frame, 'while taking snapshot');
    }
  };

  let rootBackendNodeId = rootElement?.backendNodeId;
  if (query.root?.kind === 'css') {
    const matches = await queryElements(frame, { css: query.root.css }, { limit: 2, ...step() });
    assertCurrent();
    if (matches.length === 0) {
      throw new ActionabilityError(
        `Snapshot rootCss ${JSON.stringify(query.root.css)} matched no elements`,
      );
    }
    if (matches.length > 1) {
      throw new ActionabilityError(
        `Ambiguous snapshot rootCss ${JSON.stringify(query.root.css)} matched multiple elements; narrow the selector`,
      );
    }
    rootBackendNodeId = matches[0]!.backendNodeId;
  }

  return {
    frame,
    session,
    generation,
    ...(rootElement ? { rootElement } : {}),
    ...(rootBackendNodeId !== undefined ? { rootBackendNodeId } : {}),
    hasExplicitRoot: rootBackendNodeId !== undefined || query.root?.kind === 'role',
    assertCurrent,
  };
}

/** Executes a normalized `SnapshotQuery` through scope resolution, AX+DOM capture, filtering, pagination, and baseline recording. */
export async function executeSnapshot(
  host: SnapshotHost,
  tabId: string,
  query: SnapshotQuery,
  wait: WaitOptions,
  updateDiffBaseline = true,
): Promise<Snapshot> {
  const step = budget(wait, 'Snapshot');
  const scope = await resolveSnapshotScope(host, tabId, query, step);
  const { frame, session, generation, rootElement, rootBackendNodeId, hasExplicitRoot } = scope;
  const { filters, pagination } = query;

  const [{ nodes }, geometry] = await Promise.all([
    session.sendWith('Accessibility.getFullAXTree', step(), { frameId: frame.id }),
    frameGeometry(frame, step(), {
      selectedClassPattern: host.selectedClassPattern,
      excludeReadonly: filters.excludeReadonly,
    }).catch((error: unknown): FrameGeometry => {
      if (wait.signal?.aborted || error instanceof TimeoutError || query.viewportOnly) throw error;
      return {
        boxes: new Map<number, Box>(),
        viewport: null,
        scroll: null,
        title: null,
        snapshotInputTypes: undefined,
      };
    }),
  ]);
  scope.assertCurrent();
  if (geometry.title && frame === frame.tab.mainFrame) {
    host.registry.titles.set(frame.tab.id, geometry.title);
  }

  let rootNodeId: string | undefined;
  if (query.root?.kind === 'role') {
    const roleMatch = findUniqueRoleRootNode(nodes, query.root);
    if (roleMatch.status === 'missing') {
      throw new ActionabilityError(
        `Snapshot root ${JSON.stringify({
          role: query.root.role,
          ...(query.root.name !== undefined ? { name: query.root.name } : {}),
          ...(query.root.exact !== undefined ? { exact: query.root.exact } : {}),
        })} matched no elements`,
        { reason: 'target-not-found' },
      );
    }
    if (roleMatch.status === 'ambiguous') {
      throw new ActionabilityError(
        `Ambiguous snapshot root ${JSON.stringify({
          role: query.root.role,
          ...(query.root.name !== undefined ? { name: query.root.name } : {}),
          ...(query.root.exact !== undefined ? { exact: query.root.exact } : {}),
        })} matched ${roleMatch.count} elements; narrow role/name or set exact: true`,
        { reason: 'target-ambiguous' },
      );
    }
    rootNodeId = roleMatch.node.nodeId;
  }

  const { selected, capped, rootFound } = selectNodes(nodes, {
    root: rootBackendNodeId,
    rootNodeId,
    interactiveOnly: query.interactiveOnly,
    excludeDisabled: filters.excludeDisabled,
    excludeReadonly: filters.excludeReadonly,
    roles: filters.roles ? new Set(filters.roles) : undefined,
    excludeRoles: filters.excludeRoles ? new Set(filters.excludeRoles) : undefined,
    domHints: geometry,
  });
  if (hasExplicitRoot && !rootFound) {
    throw new StaleElementError(
      query.root?.kind === 'css'
        ? `rootCss ${JSON.stringify(query.root.css)} matched an element not in the accessibility tree`
        : 'root ref is not in the accessibility tree',
    );
  }

  const box = (node: Protocol.Accessibility.AXNode) =>
    (node.backendDOMNodeId !== undefined && geometry.boxes.get(node.backendDOMNodeId)) || null;
  let subframeClip: Box | null | undefined;
  if (geometry.viewport && frame !== frame.tab.mainFrame) {
    subframeClip = await frameViewportClip(frame, geometry.viewport, step).catch(
      (error: unknown) => {
        if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
        return {
          x: 0,
          y: 0,
          width: geometry.viewport!.width,
          height: geometry.viewport!.height,
        };
      },
    );
    scope.assertCurrent();
  }
  const isBoxInViewport = (b: Box, viewport: { width: number; height: number }): boolean => {
    if (subframeClip !== undefined) {
      return subframeClip !== null && intersectBox(b, subframeClip) !== null;
    }
    return inViewport(b, viewport);
  };

  const hasBoxes = geometry.boxes.size > 0;
  const pickedDialog = selectActiveDialogNode(
    nodes,
    hasBoxes,
    box,
    geometry.viewport,
    isBoxInViewport,
  );
  if (
    query.requireActiveDialogRoot &&
    rootElement &&
    pickedDialog?.node.backendDOMNodeId !== rootElement.backendNodeId
  ) {
    throw new StaleElementError('Active modal dialog changed or closed during snapshot', {
      reason: 'node-detached',
    });
  }

  let out = selected;
  if (query.viewportOnly) {
    const viewport = geometry.viewport;
    if (!viewport) throw new Error('Chrome did not report the viewport; omit viewportOnly');
    out = out.filter(({ node }) => {
      const b = box(node);
      return !!b && isBoxInViewport(b, viewport);
    });
  } else if (filters.excludeOffscreen && geometry.viewport) {
    const viewport = geometry.viewport;
    out = out.filter(({ node }) => {
      const b = box(node);
      return !b || isBoxInViewport(b, viewport);
    });
  }

  const { page, nextOffset, pinnedTailStart, omittedBeforeTail } = sliceWithFocus(
    out,
    pagination.offset,
    pagination.limit,
    !hasExplicitRoot,
  );
  const childFrames = frame.children;
  const items: SnapshotNode[] = await Promise.all(
    page.map(async ({ node, depth, syntheticName, clickable, selected, noRef: foldedNoRef }) => {
      const role = String(node.role?.value ?? '').slice(0, 100);
      const name = (syntheticName ?? String(node.name?.value ?? '')).slice(0, 300);
      const rawBox = box(node);
      const backendId = node.backendDOMNodeId;
      const noRef =
        Boolean(foldedNoRef) ||
        role === 'StaticText' ||
        role === 'InlineTextBox' ||
        role === 'LineBreak' ||
        (backendId !== undefined && geometry.nonElementNodes?.has(backendId) === true);
      const states: Record<string, unknown> = Object.fromEntries(
        (node.properties ?? [])
          .filter((p) => STATES.includes(p.name))
          .map((p) => [p.name, p.value.value]),
      );
      if (clickable) states.clickable = true;
      if (
        selected &&
        !('selected' in states) &&
        !('checked' in states) &&
        !('pressed' in states) &&
        axProperty(node, 'current') === undefined
      ) {
        states.selected = true;
      }
      const tag = backendId !== undefined ? geometry.snapshotTags?.get(backendId) : undefined;
      const isOffscreen = Boolean(
        rawBox && geometry.viewport && !isBoxInViewport(rawBox, geometry.viewport),
      );
      let childFrameAlias: string | undefined;
      let resolvedChildFrame: Frame | undefined;
      if ((role === 'Iframe' || tag === 'iframe') && backendId !== undefined) {
        const directId = geometry.snapshotFrameIds?.get(backendId);
        if (directId) {
          resolvedChildFrame = frame.tab.frames.find((f) => f.id === directId);
        } else if (childFrames.length === 1) {
          resolvedChildFrame = childFrames[0];
        } else if (childFrames.length > 1) {
          const desc = await session
            .sendWith('DOM.describeNode', step(), { backendNodeId: backendId })
            .catch((error: unknown) => {
              if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
              return undefined;
            });
          if (desc?.node.frameId) {
            resolvedChildFrame = frame.tab.frames.find((f) => f.id === desc.node.frameId);
          }
        }
        if (resolvedChildFrame) {
          childFrameAlias = host.frameAlias(resolvedChildFrame.id);
        }
      }
      const childFrameMeta = resolvedChildFrame
        ? {
            url: compactFrameUrl(frame.url, resolvedChildFrame.url),
            ...(resolvedChildFrame.name ? { name: resolvedChildFrame.name.slice(0, 120) } : {}),
            ...(rawBox !== null ? { width: rawBox.width, height: rawBox.height } : {}),
            ...(resolvedChildFrame.loading ? { loading: true } : {}),
          }
        : undefined;
      const item: SnapshotNode = {
        ref:
          backendId && !noRef
            ? host.addRef(new Element(frame, backendId, generation, session), {
                role,
                name,
                ...(tag ? { tag } : {}),
              })
            : null,
        role,
        name,
        depth,
        states,
        ...(childFrameAlias ? { childFrameId: childFrameAlias } : {}),
        ...(childFrameMeta ? { childFrame: childFrameMeta } : {}),
        box: query.includeBoxes ? rawBox : null,
        ...(isOffscreen ? { offscreen: true } : {}),
      };
      const url = axProperty(node, 'url');
      if (typeof url === 'string' && url) item.url = url.slice(0, 2000);
      const description = normalizeText(String(node.description?.value ?? ''));
      if (description && description !== name) item.description = description.slice(0, 200);
      const value = node.value?.value;
      if (VALUED.has(role) && backendId) {
        if (value !== undefined && value !== '') {
          let secret: boolean;
          if (geometry.snapshotInputTypes?.has(backendId)) {
            secret = geometry.snapshotInputTypes.get(backendId) === 'password';
          } else {
            const { node: dom } = await session
              .sendWith('DOM.describeNode', step(), { backendNodeId: backendId })
              .catch((error: unknown) => {
                if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
                return { node: undefined };
              });
            const type = decodeAttributes(dom?.attributes).type?.toLowerCase();
            secret = !dom || type === 'password';
          }
          applySnapshotNodeValue(item, value, secret, filters.maxValueLength);
        } else {
          const placeholder =
            geometry.snapshotPlaceholders?.get(backendId) ??
            (typeof axProperty(node, 'placeholder') === 'string'
              ? String(axProperty(node, 'placeholder')).trim()
              : '');
          if (placeholder && placeholder !== name) {
            item.placeholder = placeholder.slice(0, 200);
          }
        }
      }
      return item;
    }),
  );
  scope.assertCurrent();

  const truncated = nextOffset !== null || capped;
  const activeDialogNode = pickedDialog?.node;
  const activeDialogOffscreen = pickedDialog?.offscreen ?? false;
  let activeDialog: SnapshotLandmark | undefined;
  if (
    activeDialogNode &&
    (rootBackendNodeId === undefined || activeDialogNode.backendDOMNodeId !== rootBackendNodeId)
  ) {
    const role = String(activeDialogNode.role?.value ?? '');
    const dlgName = String(activeDialogNode.name?.value ?? '').slice(0, 200);
    activeDialog = {
      ref: activeDialogNode.backendDOMNodeId
        ? host.addRef(new Element(frame, activeDialogNode.backendDOMNodeId, generation, session), {
            role,
            name: dlgName,
          })
        : null,
      role,
      name: dlgName,
      ...(activeDialogOffscreen ? { offscreen: true } : {}),
    };
  }

  let landmarks: SnapshotLandmark[] | undefined;
  if (truncated && !hasExplicitRoot) {
    const foundLandmarks: SnapshotLandmark[] = [];
    for (const { node } of selected) {
      if (foundLandmarks.length >= 16) break;
      const role = String(node.role?.value ?? '');
      if (!LANDMARK_ROLES.has(role)) continue;
      const rawBox = box(node);
      const lmName = String(node.name?.value ?? '').slice(0, 200);
      foundLandmarks.push({
        ref: node.backendDOMNodeId
          ? host.addRef(new Element(frame, node.backendDOMNodeId, generation, session), {
              role,
              name: lmName,
            })
          : null,
        role,
        name: lmName,
        ...(rawBox && geometry.viewport && !isBoxInViewport(rawBox, geometry.viewport)
          ? { offscreen: true }
          : {}),
      });
    }
    if (foundLandmarks.length) landmarks = foundLandmarks;
  }

  step();
  scope.assertCurrent();
  const { frames: tabFrames, ...restInfo } = host.compactTabInfo(frame.tab);
  const title = geometry.title ?? restInfo.title;
  const built: Snapshot = {
    ...restInfo,
    ...(query.includeFrameList && tabFrames ? { frames: tabFrames } : {}),
    ...(title ? { title } : {}),
    frameId: host.frameAlias(frame.id),
    generation,
    viewport: geometry.viewport,
    ...(geometry.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: geometry.deviceScaleFactor }
      : {}),
    ...(geometry.scroll ? { scroll: geometry.scroll } : {}),
    ...(query.includeBoxes ? {} : { includeBoxes: false }),
    ...(activeDialog ? { activeDialog } : {}),
    ...(pinnedTailStart !== undefined ? { pinnedTailStart, omittedBeforeTail } : {}),
    ...(landmarks ? { landmarks } : {}),
    nodes: items,
    offset: pagination.offset,
    truncated,
    nextOffset,
    totalNodes: out.length,
    capped,
  };

  if (pagination.offset === 0 && !hasExplicitRoot && updateDiffBaseline) {
    host.registry.recordSnapshot(snapshotCacheKeyFromQuery(frame.tab.id, frame.id, query), built, {
      tabId: frame.tab.id,
      frameId: frame.id,
      generation,
      interactiveOnly: query.interactiveOnly,
      viewportOnly: query.viewportOnly,
      excludeDisabled: filters.excludeDisabled,
      excludeReadonly: filters.excludeReadonly,
      excludeOffscreen: filters.excludeOffscreen,
      ...(filters.maxValueLength !== undefined ? { maxValueLength: filters.maxValueLength } : {}),
      ...(filters.roles ? { roles: filters.roles } : {}),
      ...(filters.excludeRoles ? { excludeRoles: filters.excludeRoles } : {}),
      limit: pagination.limit,
      includeBoxes: query.includeBoxes,
    });
  }
  return built;
}

/** Captures a snapshot from `query` and diffs it against the matching prior baseline when available. */
export async function executeSnapshotDiff(
  host: SnapshotHost,
  tabId: string,
  query: SnapshotQuery,
  wait: WaitOptions,
): Promise<
  { isDiff: true; diff: SnapshotDiff; snapshot: Snapshot } | { isDiff: false; snapshot: Snapshot }
> {
  const resolvedFrame =
    query.root?.kind === 'ref'
      ? host.element(tabId, query.root.ref).frame
      : host.resolveFrameTarget(tabId, query.frameTarget ?? {});
  const cacheKey = snapshotCacheKeyFromQuery(resolvedFrame.tab.id, resolvedFrame.id, query);
  const explicitSince = query.since;
  const hasExplicitRoot = query.root !== undefined;
  const prev =
    !hasExplicitRoot && query.pagination.offset === 0
      ? explicitSince
        ? host.registry.lookupSnapshot(explicitSince, cacheKey)
        : host.registry.lastSnapshots.get(cacheKey)
      : undefined;
  const current = await executeSnapshot(host, tabId, query, wait);
  if (
    prev &&
    prev.tabId === current.tabId &&
    prev.frameId === current.frameId &&
    prev.generation === current.generation
  ) {
    return {
      isDiff: true,
      diff: diffSnapshots(prev, current, { includeViewportChurn: query.includeViewportChurn }),
      snapshot: current,
    };
  }
  if (explicitSince) {
    return { isDiff: false, snapshot: { ...current, sinceExpired: true } };
  }
  return { isDiff: false, snapshot: current };
}
