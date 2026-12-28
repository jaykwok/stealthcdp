import { sessionRoot } from '../dom/geometry.ts';
import { hitTestPoint, inspectScrollContext, type ScrollContextInfo } from '../dom/hit-test.ts';
import { TimeoutError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';
import type { WaitOptions } from '../utils.ts';

/** CSS pixels in the coordinates of the tab viewport; x and y are the top-left corner. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Whether a box overlaps the viewport by any area. */
export function inViewport(box: Box, viewport: { width: number; height: number }): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.x < viewport.width &&
    box.y < viewport.height &&
    box.x + box.width > 0 &&
    box.y + box.height > 0
  );
}

/** Intersection of two boxes in the same coordinate space, or `null` when disjoint. */
export function intersectBox(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Computes the top-left CSS pixel origin of `frame` relative to its tab viewport. */
export async function frameOrigin(
  frame: Frame,
  step: () => WaitOptions,
): Promise<{ x: number; y: number }> {
  let x = 0;
  let y = 0;
  for (
    let current = frame, parent = frame.parent;
    parent;
    current = parent, parent = parent.parent
  ) {
    if (current !== frame && current.session === parent.session) continue;
    const { backendNodeId } = await parent.session.sendWith('DOM.getFrameOwner', step(), {
      frameId: current.id,
    });
    const { model } = await parent.session.sendWith('DOM.getBoxModel', step(), { backendNodeId });
    x += model.content[0] ?? 0;
    y += model.content[1] ?? 0;
  }
  return { x, y };
}

/** Computes the visible clipping box of a child frame projected through ancestor frame owners and scroll clips. */
export async function frameViewportClip(
  frame: Frame,
  viewport: { width: number; height: number },
  step: () => WaitOptions,
): Promise<Box | null> {
  let clip: Box | null = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const chain: Frame[] = [];
  for (let cur: Frame | undefined = frame; cur?.parent; cur = cur.parent) chain.push(cur);
  chain.reverse();
  const sessionOrigin = new Map<unknown, { x: number; y: number }>();
  sessionOrigin.set(frame.tab.mainFrame.session, { x: 0, y: 0 });
  for (const child of chain) {
    const parent = child.parent!;
    const { backendNodeId } = await parent.session.sendWith('DOM.getFrameOwner', step(), {
      frameId: child.id,
    });
    const { model } = await parent.session.sendWith('DOM.getBoxModel', step(), { backendNodeId });
    const q = model.content;
    const xs = [q[0] ?? 0, q[2] ?? 0, q[4] ?? 0, q[6] ?? 0];
    const ys = [q[1] ?? 0, q[3] ?? 0, q[5] ?? 0, q[7] ?? 0];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const rootOrigin = sessionOrigin.get(parent.session) ?? { x: 0, y: 0 };
    const contentBox: Box = {
      x: rootOrigin.x + minX,
      y: rootOrigin.y + minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    };
    if (child.session !== parent.session)
      sessionOrigin.set(child.session, { x: contentBox.x, y: contentBox.y });
    clip = clip ? intersectBox(clip, contentBox) : null;
    if (!clip) return null;
    const scrollWait = step();
    const parentScroll = await inspectScrollContext(
      parent.session,
      { backendNodeId, frameId: parent.id },
      { includeClosedShadow: true, ...scrollWait },
    ).catch((error: unknown) => {
      if (scrollWait.signal?.aborted || error instanceof TimeoutError) throw error;
      return undefined;
    });
    if (parentScroll) {
      const { tabOffset } = await scrollClipOrigins(parent, parentScroll, step);
      const parentBox: Box = {
        x: tabOffset.x + parentScroll.viewportClip.x,
        y: tabOffset.y + parentScroll.viewportClip.y,
        width: parentScroll.viewportClip.width,
        height: parentScroll.viewportClip.height,
      };
      clip = intersectBox(clip, parentBox);
      if (!clip) return null;
    }
  }
  return clip;
}

/** Resolves tab-space and session-space offsets for a `ScrollContextInfo.viewportClip`. */
export async function scrollClipOrigins(
  frame: Frame,
  ctx: ScrollContextInfo,
  step: () => WaitOptions,
) {
  let clipFrame = frame;
  for (let hop = 0; hop < ctx.projectedAncestors && clipFrame.parent; hop++)
    clipFrame = clipFrame.parent;
  const root = sessionRoot(frame);
  const tabOffset = ctx.reachedTopViewport ? { x: 0, y: 0 } : await frameOrigin(clipFrame, step);
  const rootOffset =
    root === clipFrame && !ctx.reachedTopViewport ? tabOffset : await frameOrigin(root, step);
  return {
    tabOffset,
    sessionOffset: { x: tabOffset.x - rootOffset.x, y: tabOffset.y - rootOffset.y },
  };
}

/** Verifies that `point` (in tab viewport coordinates) hits every ancestor OOPIF frame owner cleanly. */
export async function hitsFrameOwners(
  frame: Frame,
  point: { x: number; y: number },
  step: () => WaitOptions,
): Promise<boolean> {
  let root = sessionRoot(frame);
  while (root.parent) {
    const parent = root.parent;
    const owner = await parent.session.sendWith('DOM.getFrameOwner', step(), { frameId: root.id });
    root = sessionRoot(parent);
    const origin = await frameOrigin(root, step);
    const hit = await hitTestPoint(parent.session, point.x - origin.x, point.y - origin.y, {
      describe: false,
      ...step(),
    });
    if (!hit || hit.backendNodeId !== owner.backendNodeId) return false;
  }
  return root === frame.tab.mainFrame;
}
