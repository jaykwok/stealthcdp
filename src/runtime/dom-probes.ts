import type { Protocol } from 'devtools-protocol';
import {
  describeElement,
  diagnoseObstructionInFrame,
  readElementStateInPage,
} from '../dom/browser-runtime.ts';
import { batchEvaluateIsolated } from '../dom/batch.ts';
import { Element } from '../dom/element.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { query, queryByRole } from '../dom/query.ts';
import { StaleElementError, TimeoutError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';
import { createProbeWorld } from '../page/isolated-world.ts';
import type { Tab } from '../page/tab.ts';
import { budget, type WaitOptions } from '../utils.ts';
import {
  frameViewportClip,
  intersectBox,
  inViewport,
  scrollClipOrigins,
  type Box,
} from './geometry.ts';
import type {
  ElementDescription,
  FrameLocator,
  FrameTarget,
  ObstructionDiagnostic,
  ReadRefItem,
  RoleQuery,
} from './policy.ts';
import type { RefMeta } from './registry.ts';
import {
  axSubtreeContainsText,
  extractActiveModalDetails,
  frameGeometry,
  selectActiveDialogNode,
  type ActiveModalSummary,
  type FrameGeometry,
  type ModalButtonSummary,
} from './snapshot/index.ts';

export interface DomProbeHost {
  readonly selectedClassPattern?: RegExp | false;
  addRef(element: Element, meta?: RefMeta): string;
  refMeta(ref: string): RefMeta | undefined;
  element(tabId: string, ref: string): Element;
  frame(tabId: string, frameId?: string): Frame;
  frameAlias(rawId: string): string;
  resolveFrameTarget(tabId: string, target: FrameTarget): Frame;
  assertLogicalFrameMatches(frame: Frame, selector: FrameLocator, context: string): void;
}

/** Best-effort live candidate search when a ref expires after DOM re-render or navigation. */
export async function findStaleCandidates(
  host: DomProbeHost,
  tab: Tab,
  meta: RefMeta | undefined,
  signal: AbortSignal,
): Promise<ElementDescription[]> {
  if (!meta || tab.closed || signal.aborted) return [];
  try {
    const wait: WaitOptions = { timeout: 300, signal };
    let found: Element[] = [];
    if (meta.role && meta.role !== 'generic') {
      found = await query(
        tab.mainFrame,
        { role: meta.role, ...(meta.name ? { name: meta.name } : {}) },
        { limit: 3, visible: true, ...wait },
      );
    } else if (meta.name) {
      found = await query(tab.mainFrame, { text: meta.name }, { limit: 3, visible: true, ...wait });
    } else if (meta.tag) {
      found = await query(tab.mainFrame, meta.tag, { limit: 3, visible: true, ...wait });
    }
    if (!found.length) return [];
    return await describeElements(host, found, wait);
  } catch {
    return [];
  }
}

export async function describeElements(
  host: DomProbeHost,
  elements: readonly Element[],
  wait: WaitOptions = {},
  preKnownAx?: ReadonlyMap<Element, { role: string; name: string }>,
): Promise<ElementDescription[]> {
  if (!elements.length) return [];
  const step = budget(wait, 'Describing elements');
  const byFrame = new Map<Frame, Array<{ index: number; element: Element }>>();
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index]!;
    let list = byFrame.get(element.frame);
    if (!list) {
      list = [];
      byFrame.set(element.frame, list);
    }
    list.push({ index, element });
  }
  const output = new Array<ElementDescription | undefined>(elements.length);
  for (const [frame, group] of byFrame) {
    if (frame.detached) continue;
    let probes;
    try {
      probes = await batchEvaluateIsolated(
        group.map((g) => g.element),
        describeElement,
        undefined,
        step(),
      );
    } catch (error) {
      if (error instanceof StaleElementError) continue;
      throw error;
    }
    const live: Array<{
      index: number;
      element: Element;
      dom: {
        tag: string;
        text: string;
        visible: boolean;
        enabled: boolean;
        inViewport: boolean;
      };
    }> = [];
    for (let i = 0; i < group.length; i++) {
      const probe = probes[i];
      if (probe?.ok) live.push({ ...group[i]!, dom: probe.value });
    }
    await Promise.all(
      live.map(async ({ index, element, dom }) => {
        const known = preKnownAx?.get(element);
        let role = known?.role;
        let name = known?.name;
        if (role === undefined || name === undefined) {
          const ax = await element.session
            .sendWith('Accessibility.getPartialAXTree', step(), {
              backendNodeId: element.backendNodeId,
              fetchRelatives: false,
            })
            .catch((error: unknown) => {
              if (error instanceof TimeoutError || wait.signal?.aborted) throw error;
              return undefined;
            });
          const node =
            ax?.nodes.find((n) => n.backendDOMNodeId === element.backendNodeId) ?? ax?.nodes[0];
          role ??= String(node?.role?.value ?? '');
          name ??= String(node?.name?.value ?? '');
        }
        const cleanRole = role.slice(0, 100);
        const cleanName = name.slice(0, 300);
        output[index] = {
          ref: host.addRef(element, { role: cleanRole, name: cleanName, tag: dom.tag }),
          frameId: host.frameAlias(element.frame.id),
          role: cleanRole,
          name: cleanName,
          ...dom,
        };
      }),
    );
  }
  return output.filter((item): item is ElementDescription => item !== undefined);
}

/** Finds elements in a frame by ARIA role (and optional accessible name) via the AX tree. */
export async function findElementsByRole(
  frame: Frame,
  roleQuery: RoleQuery,
  wait: WaitOptions = {},
  options: { limit?: number; visible?: boolean; enabled?: boolean } = {},
): Promise<Array<{ element: Element; role: string; name: string }>> {
  const axOut = new Map<Element, { role: string; name: string }>();
  const step = budget(wait, 'Querying role');
  const elements = await queryByRole(frame, roleQuery, options, step, undefined, undefined, axOut);
  return elements.map((element) => {
    const meta = axOut.get(element);
    return {
      element,
      role: (meta?.role ?? '').slice(0, 100),
      name: (meta?.name ?? '').slice(0, 300),
    };
  });
}

export async function diagnoseElementObstruction(
  host: DomProbeHost,
  element: Element,
  signal: AbortSignal,
): Promise<ObstructionDiagnostic | undefined> {
  if (signal.aborted) return undefined;
  try {
    element.assertValid();
    const step = budget({ timeout: 500, signal }, 'Obstruction diagnostic');
    const ctx = await inspectScrollContext(
      element.session,
      { backendNodeId: element.backendNodeId, frameId: element.frame.id },
      { includeClosedShadow: true, ...step() },
    );
    if (!ctx.inViewport) return { clippedOutOfViewport: true };
    const { sessionOffset } = await scrollClipOrigins(element.frame, ctx, step);
    const cx = sessionOffset.x + ctx.viewportClip.x + ctx.viewportClip.width / 2;
    const cy = sessionOffset.y + ctx.viewportClip.y + ctx.viewportClip.height / 2;
    const hit = await hitTestPoint(element.session, cx, cy, {
      includeClosedShadow: true,
      ...step(),
    });
    if (!hit) return undefined;
    if (hit.opaqueHost) return { opaqueHost: true, tag: hit.tag ?? 'iframe' };
    if (!hit.backendNodeId) return undefined;
    const hitFrame = element.frame.tab.frames.find((f) => f.id === hit.frameId) ?? element.frame;
    if (hitFrame === element.frame && hit.backendNodeId === element.backendNodeId) return undefined;
    const sameFrame = hitFrame === element.frame;
    const world = createProbeWorld(hitFrame.session, hitFrame.id);
    let info;
    try {
      info = await world.withClosedShadowRoots(
        diagnoseObstructionInFrame,
        { sameFrame },
        {
          nodeBackendIds: sameFrame
            ? [hit.backendNodeId, element.backendNodeId]
            : [hit.backendNodeId],
          ...step(),
        },
      );
    } finally {
      world.dispose();
    }
    if (!info) return undefined;
    const blocker = new Element(hitFrame, hit.backendNodeId, hitFrame.generation, hitFrame.session);
    return {
      ref: host.addRef(blocker, { role: info.role, name: info.name, tag: info.tag }),
      frameId: host.frameAlias(hitFrame.id),
      ...info,
    };
  } catch {
    return undefined;
  }
}

/**
 * Single-capture active modal probe used by `expect.modal`: selects the active dialog and checks
 * any requested text against its un-truncated AX subtree within the same AX tree capture.
 */
export async function probeActiveModal(
  host: DomProbeHost,
  tabId: string,
  frameTarget: string | FrameTarget | undefined,
  needleLower: string | undefined,
  wait: WaitOptions,
): Promise<{ modal: ActiveModalSummary; frameId: string } | undefined> {
  const frame =
    typeof frameTarget === 'string'
      ? host.frame(tabId, frameTarget)
      : frameTarget
        ? host.resolveFrameTarget(tabId, frameTarget)
        : host.frame(tabId, undefined);
  const logicalFrame = typeof frameTarget === 'object' ? frameTarget.frame : undefined;
  const session = frame.session;
  const generation = frame.generation;
  const step = budget(wait, 'Active modal probe');
  const assertCurrent = () => {
    if (frame.detached || frame.session !== session || frame.generation !== generation) {
      throw new StaleElementError('Frame changed while checking active modal', {
        reason: frame.detached ? 'frame-detached' : 'context-gone',
      });
    }
    if (logicalFrame) {
      host.assertLogicalFrameMatches(frame, logicalFrame, 'while checking active modal');
    }
  };
  const captureWait = step();
  const [{ nodes }, geometry] = await Promise.all([
    session.sendWith('Accessibility.getFullAXTree', captureWait, { frameId: frame.id }),
    frameGeometry(frame, captureWait, {
      selectedClassPattern: host.selectedClassPattern,
    }).catch((error: unknown): FrameGeometry => {
      if (wait.signal?.aborted || error instanceof TimeoutError) throw error;
      return {
        boxes: new Map<number, Box>(),
        viewport: null,
        scroll: null,
        title: null,
        snapshotInputTypes: undefined,
      };
    }),
  ]);
  assertCurrent();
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
    assertCurrent();
  }
  const isBoxInViewport = (b: Box, vp: { width: number; height: number }): boolean =>
    subframeClip !== undefined
      ? subframeClip !== null && intersectBox(b, subframeClip) !== null
      : inViewport(b, vp);
  const picked = selectActiveDialogNode(
    nodes,
    geometry.boxes.size > 0,
    box,
    geometry.viewport,
    isBoxInViewport,
  );
  if (!picked) return undefined;
  if (needleLower && !axSubtreeContainsText(picked.nodesById, picked.node, needleLower)) {
    return undefined;
  }
  step();
  const role = String(picked.node.role?.value ?? '');
  const dlgName = String(picked.node.name?.value ?? '').slice(0, 200);
  const details = extractActiveModalDetails(picked.nodesById, picked.node);
  const buttons: ModalButtonSummary[] = details.buttons.map((btn) => ({
    ref: btn.node.backendDOMNodeId
      ? host.addRef(new Element(frame, btn.node.backendDOMNodeId, generation, session), {
          role: 'button',
          name: btn.name,
        })
      : null,
    name: btn.name,
    focused: btn.focused,
    ...(btn.disabled ? { disabled: true } : {}),
  }));
  const modal: ActiveModalSummary = {
    ref: picked.node.backendDOMNodeId
      ? host.addRef(new Element(frame, picked.node.backendDOMNodeId, generation, session), {
          role,
          name: dlgName,
        })
      : null,
    role,
    name: dlgName,
    ...(picked.offscreen ? { offscreen: true } : {}),
    ...(details.text ? { text: details.text } : {}),
    buttons,
  };
  return { modal, frameId: host.frameAlias(frame.id) };
}

export async function readRefStates(
  host: DomProbeHost,
  tabId: string,
  refs: readonly string[],
  wait: WaitOptions,
): Promise<ReadRefItem[]> {
  const step = budget(wait, 'Reading refs');
  const results: ReadRefItem[] = [];
  for (const ref of refs) {
    let element: Element;
    try {
      element = host.element(tabId, ref);
      element.assertValid();
    } catch (error) {
      if (error instanceof StaleElementError) {
        results.push({ ref, found: false, reason: 'stale' });
        continue;
      }
      throw error;
    }
    const meta = host.refMeta(ref);
    try {
      const state = await element.evaluate(readElementStateInPage, undefined, {
        world: 'isolated',
        ...step(),
      });
      if (!state || typeof state !== 'object') {
        results.push({ ref, found: false, reason: 'stale' });
        continue;
      }
      results.push({
        ref,
        found: true,
        frameId: host.frameAlias(element.frame.id),
        ...(meta?.role ? { role: meta.role } : {}),
        ...(meta?.name ? { name: meta.name } : {}),
        ...state,
      });
    } catch (error) {
      if (error instanceof StaleElementError) {
        results.push({ ref, found: false, reason: 'stale' });
        continue;
      }
      throw error;
    }
  }
  return results;
}
