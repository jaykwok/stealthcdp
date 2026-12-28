import { frameViewportClip, intersectBox, type Box } from './geometry.ts';
import type { SnapshotNode } from './snapshot/types.ts';
import { decodePng, encodePng, type Image } from './png.ts';
import type { BrowserMcpSession } from './session.ts';
import { bounded, scaleForMaxWidth } from '../utils.ts';

/** 5x7 glyphs for the characters of a ref: "e" and the digits. Each row is five bits. */
const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const GLYPH_STRIDE = 6;
const GLYPHS: Record<string, number[]> = {
  e: [0b00000, 0b00000, 0b01110, 0b10001, 0b11111, 0b10000, 0b01111],
  0: [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  1: [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  2: [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  3: [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
  4: [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  5: [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  6: [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  7: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  8: [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  9: [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
};
const BADGE_BORDER: [number, number, number] = [15, 23, 42];
/** Saturated colors that stay readable behind white text. */
const COLORS: Array<[number, number, number]> = [
  [220, 38, 38],
  [37, 99, 235],
  [22, 163, 74],
  [147, 51, 234],
  [234, 88, 12],
  [8, 145, 178],
  [219, 39, 119],
  [101, 163, 13],
];

export interface Mark {
  label: string;
  /** In image pixels. */
  box: Box;
}

function fill(
  image: Image,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  [r, g, b]: [number, number, number],
) {
  const left = Math.max(0, Math.floor(x0)),
    top = Math.max(0, Math.floor(y0));
  const right = Math.min(image.width, Math.ceil(x1)),
    bottom = Math.min(image.height, Math.ceil(y1));
  for (let y = top; y < bottom; y++)
    for (let x = left, o = (y * image.width + left) * 4; x < right; x++, o += 4) {
      image.data[o] = r;
      image.data[o + 1] = g;
      image.data[o + 2] = b;
      image.data[o + 3] = 255;
    }
}

function rectOverlapArea(a: Box, b: Box): number {
  const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

function placeTag(
  image: Image,
  box: Box,
  tagWidth: number,
  tagHeight: number,
  placed: readonly Box[],
  gap: number,
): { left: number; top: number } {
  const maxLeft = Math.max(0, image.width - tagWidth);
  const maxTop = Math.max(0, image.height - tagHeight);
  const clamp = (x: number, y: number): Box => ({
    x: Math.min(Math.max(0, Math.round(x)), maxLeft),
    y: Math.min(Math.max(0, Math.round(y)), maxTop),
    width: tagWidth,
    height: tagHeight,
  });

  const rawCandidates: Array<[number, number]> = [];
  if (box.y - tagHeight >= 0) {
    rawCandidates.push([box.x, box.y - tagHeight]);
    rawCandidates.push([box.x + box.width - tagWidth, box.y - tagHeight]);
  }
  rawCandidates.push(
    [box.x, box.y],
    [box.x + box.width - tagWidth, box.y],
    [box.x, box.y + box.height],
    [box.x, box.y + box.height - tagHeight],
    [box.x + box.width - tagWidth, box.y + box.height],
    [box.x + box.width, box.y],
  );

  const candidates = rawCandidates.map(([cx, cy]) => clamp(cx, cy));
  const first = candidates[0]!;
  const firstBlocker = placed.find((p) => rectOverlapArea(first, p) > 0);
  if (firstBlocker) {
    candidates.push(
      clamp(firstBlocker.x + firstBlocker.width + gap, first.y),
      clamp(first.x, firstBlocker.y + firstBlocker.height + gap),
      clamp(firstBlocker.x - tagWidth - gap, first.y),
      clamp(first.x, firstBlocker.y - tagHeight - gap),
    );
  }

  let best = first;
  let bestOverlap = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    let overlap = 0;
    for (const prev of placed) overlap += rectOverlapArea(candidate, prev);
    if (overlap === 0) return { left: candidate.x, top: candidate.y };
    if (overlap < bestOverlap) {
      bestOverlap = overlap;
      best = candidate;
    }
  }
  return { left: best.x, top: best.y };
}

/**
 * Draws an outline around each box, then places its label on a high-contrast 5x7 badge anchored
 * near the box with lightweight greedy collision avoidance. Sizes follow `scale`, the image
 * pixels per CSS pixel.
 */
export function drawMarks(image: Image, marks: Mark[], scale: number): void {
  const line = Math.max(1, Math.round(2 * scale));
  const dot = Math.max(1, Math.round(2 * scale));
  const border = Math.max(1, Math.round(scale));
  const pad = Math.max(1, Math.round(scale));
  const inset = border + pad;

  // Pass 1: draw all box outlines first so later outlines never slice through earlier label text.
  marks.forEach(({ box }, index) => {
    const color = COLORS[index % COLORS.length]!;
    const { x, y, width, height } = box;
    fill(image, x, y, x + width, y + line, color);
    fill(image, x, y + height - line, x + width, y + height, color);
    fill(image, x, y, x + line, y + height, color);
    fill(image, x + width - line, y, x + width, y + height, color);
  });

  // Pass 2: place and draw label badges avoiding overlap with already-placed badges.
  const placed: Box[] = [];
  marks.forEach(({ label, box }, index) => {
    const color = COLORS[index % COLORS.length]!;
    const glyphs = [...label].map((c) => GLYPHS[c]).filter((g) => g !== undefined);
    if (glyphs.length === 0) return;
    const textWidth = (glyphs.length * GLYPH_STRIDE - 1) * dot;
    const tagWidth = textWidth + 2 * inset;
    const tagHeight = GLYPH_HEIGHT * dot + 2 * inset;
    const { left, top } = placeTag(image, box, tagWidth, tagHeight, placed, border);
    placed.push({ x: left, y: top, width: tagWidth, height: tagHeight });

    fill(image, left, top, left + tagWidth, top + tagHeight, BADGE_BORDER);
    fill(
      image,
      left + border,
      top + border,
      left + tagWidth - border,
      top + tagHeight - border,
      color,
    );
    glyphs.forEach((rows, i) => {
      rows.forEach((bits, row) => {
        for (let column = 0; column < GLYPH_WIDTH; column++)
          if (bits & (16 >> column)) {
            const px = left + inset + (i * GLYPH_STRIDE + column) * dot;
            const py = top + inset + row * dot;
            fill(image, px, py, px + dot, py + dot, [255, 255, 255]);
          }
      });
    });
  });
}

export interface LegendEntry {
  ref: string;
  /** Short frame alias (such as `"f2"`), present when `includeFrames: true`. */
  frameId?: string;
  role: string;
  name: string;
  /** CSS pixels of the tab viewport (clipped to ancestor iframe viewports when `includeFrames: true`). */
  box: Box;
}

export interface MarkedScreenshotOptions {
  /** Explicit output scale (mutually exclusive with `maxWidth`). */
  scale?: number;
  /** Cap output image width in pixels when `scale` is omitted. Defaults to `1280`; pass `null` to disable capping. */
  maxWidth?: number | null;
  /** Also label visible elements inside iframes, clipped to each ancestor iframe viewport. */
  includeFrames?: boolean;
}

const DEFAULT_MARKS_MAX_WIDTH = 1280;
const MAX_MARKS = 500;

function appendLegendNodes(
  legend: LegendEntry[],
  nodes: readonly SnapshotNode[],
  clip: Box,
  frameId: string | undefined,
): boolean {
  let truncated = false;
  for (const node of nodes) {
    if (!node.ref || !node.box) continue;
    if (legend.length >= MAX_MARKS) {
      truncated = true;
      break;
    }
    const clipped = intersectBox(node.box, clip);
    if (!clipped) continue;
    legend.push({
      ref: node.ref,
      ...(frameId !== undefined ? { frameId } : {}),
      role: node.role,
      name: node.name,
      box: clipped,
    });
  }
  return truncated;
}

/** Compact single-line text legend for marked screenshots (smaller than JSON). */
export function renderMarksLegend(
  tabId: string,
  legend: readonly LegendEntry[],
  truncated: boolean,
): string {
  const lines = [`Tab ${tabId} marks (${legend.length} visible${truncated ? ', truncated' : ''}):`];
  for (const entry of legend) {
    const frame = entry.frameId ? ` (${entry.frameId})` : '';
    const name = entry.name ? ` ${JSON.stringify(entry.name)}` : '';
    const { x, y, width, height } = entry.box;
    lines.push(
      `[${entry.ref}]${frame} ${entry.role || 'node'}${name} @${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`,
    );
  }
  return lines.join('\n');
}

/**
 * Captures the viewport as PNG with the refs of the visible nodes drawn on it. The snapshot is
 * read first, so a page that changes in between can shift marks. When `scale` is omitted, the
 * screenshot is capped to `maxWidth` (default 1280 px) so HiDPI screens avoid 4x PNG overhead.
 */
export async function markedScreenshot(
  session: BrowserMcpSession,
  tabId: string,
  marks: 'interactive' | 'all',
  options: MarkedScreenshotOptions = {},
  signal: AbortSignal,
): Promise<{ image: Buffer; legend: LegendEntry[]; truncated: boolean }> {
  const tab = session.tab(tabId);
  const snapshot = await session.snapshot(
    tabId,
    { interactiveOnly: marks === 'interactive', viewportOnly: true, limit: MAX_MARKS },
    { signal },
    false,
  );
  const viewport = snapshot.viewport!;
  const viewportBox: Box = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const legend: LegendEntry[] = [];
  let truncated = snapshot.truncated;
  if (
    appendLegendNodes(
      legend,
      snapshot.nodes,
      viewportBox,
      options.includeFrames ? snapshot.frameId : undefined,
    )
  ) {
    truncated = true;
  }
  if (options.includeFrames) {
    for (const child of tab.frames) {
      if (child === tab.mainFrame || child.detached) continue;
      if (legend.length >= MAX_MARKS) {
        truncated = true;
        break;
      }
      const clip = await frameViewportClip(child, viewport, () => ({ signal })).catch((err) => {
        if (signal.aborted) throw err;
        return null;
      });
      if (!clip) continue;
      const childSnapshot = await session
        .snapshot(
          tabId,
          {
            frameId: child.id,
            interactiveOnly: marks === 'interactive',
            viewportOnly: true,
            limit: MAX_MARKS - legend.length,
          },
          { signal },
          false,
        )
        .catch((err) => {
          if (signal.aborted) throw err;
          return undefined;
        });
      if (!childSnapshot) continue;
      if (childSnapshot.truncated) truncated = true;
      if (appendLegendNodes(legend, childSnapshot.nodes, clip, childSnapshot.frameId)) {
        truncated = true;
      }
    }
  }
  let effectiveScale = options.scale;
  if (effectiveScale === undefined) {
    const maxWidth =
      options.maxWidth === null ? undefined : (options.maxWidth ?? DEFAULT_MARKS_MAX_WIDTH);
    if (maxWidth !== undefined) {
      const metricsOrDpr =
        snapshot.deviceScaleFactor ??
        (await bounded(
          tab.mainFrame.session.sendWith('Page.getLayoutMetrics', { signal }),
          { signal },
          'Screenshot',
        ).catch((err) => {
          if (signal.aborted) throw err;
          return undefined;
        }));
      effectiveScale = scaleForMaxWidth(viewport.width, metricsOrDpr, maxWidth) ?? 1;
    } else {
      effectiveScale = 1;
    }
  }
  // Always with a scale, hence a clip: without one the capture includes scrollbars, which the
  // viewport size does not, and the factor below would be off.
  const bytes = await tab.screenshot({ format: 'png', scale: effectiveScale, signal });
  const image = decodePng(bytes);
  if (!(viewport.width > 0) || !(viewport.height > 0)) {
    throw new RangeError('Cannot draw marks on a zero-sized viewport');
  }
  // Image pixels per CSS pixel: covers the device scale factor and `scale` alike.
  const factor = image.width / viewport.width;
  drawMarks(
    image,
    legend.map(({ ref, box }) => ({
      label: ref,
      box: {
        x: box.x * factor,
        y: box.y * factor,
        width: box.width * factor,
        height: box.height * factor,
      },
    })),
    factor,
  );
  return { image: encodePng(image), legend, truncated };
}
