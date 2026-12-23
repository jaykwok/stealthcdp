import type { Protocol } from 'devtools-protocol';
import { ActionabilityError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';

export type Point = { x: number; y: number };

export interface AncestorLayer {
  root: Frame;
  parent: Frame;
  backendNodeId: Protocol.DOM.BackendNodeId;
  ownerQuad: number[];
  size: { width: number; height: number };
}

interface QuadHomography {
  x0: number;
  y0: number;
  a: number;
  b: number;
  d: number;
  e: number;
  g: number;
  h: number;
}

function quadHomography(
  q: number[],
  width: number,
  height: number,
): QuadHomography | 'invalid' | 'degenerate' {
  if (q.length !== 8 || width <= 0 || height <= 0) return 'invalid';
  const [x0, y0, x1, y1, x2, y2, x3, y3] = q as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const dx1 = x1 - x2,
    dx2 = x3 - x2,
    dx3 = x0 - x1 + x2 - x3,
    dy1 = y1 - y2,
    dy2 = y3 - y2,
    dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return 'degenerate';
  const affine = Math.abs(dx3) + Math.abs(dy3) < 1e-8;
  const g = affine ? 0 : (dx3 * dy2 - dx2 * dy3) / det;
  const h = affine ? 0 : (dx1 * dy3 - dx3 * dy1) / det;
  return {
    x0,
    y0,
    a: x1 - x0 + g * x1,
    b: x3 - x0 + h * x3,
    d: y1 - y0 + g * y1,
    e: y3 - y0 + h * y3,
    g,
    h,
  };
}

/** @internal Walks up in-process ancestors to the root frame sharing `frame.session`. */
export function sessionRoot(frame: Frame): Frame {
  let current = frame;
  while (current.parent?.session === current.session) current = current.parent;
  return current;
}

/** Maps viewport coordinates through a perspective transformed iframe content quad. */
export function project(point: Point, width: number, height: number, q: number[]): Point {
  const m = quadHomography(q, width, height);
  if (m === 'invalid') throw new ActionabilityError('Invalid frame geometry');
  if (m === 'degenerate') throw new ActionabilityError('Degenerate frame transform');
  const u = point.x / width,
    v = point.y / height,
    z = m.g * u + m.h * v + 1;
  const result = {
    x: (m.a * u + m.b * v + m.x0) / z,
    y: (m.d * u + m.e * v + m.y0) / z,
  };
  if (!Number.isFinite(result.x) || !Number.isFinite(result.y))
    throw new ActionabilityError('Degenerate frame transform');
  return result;
}

/** Inverse of `project()`: maps parent viewport coordinates back into an iframe's viewport. */
export function unproject(
  point: Point,
  width: number,
  height: number,
  q: number[],
): Point | undefined {
  const m = quadHomography(q, width, height);
  if (typeof m === 'string') return undefined;
  const m00 = m.a - m.g * point.x,
    m01 = m.b - m.h * point.x,
    m10 = m.d - m.g * point.y,
    m11 = m.e - m.h * point.y;
  const invDet = m00 * m11 - m01 * m10;
  if (!Number.isFinite(invDet) || Math.abs(invDet) < 1e-12) return undefined;
  const rx = point.x - m.x0,
    ry = point.y - m.y0;
  const u = (rx * m11 - m01 * ry) / invDet,
    v = (m00 * ry - rx * m10) / invDet;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return undefined;
  return { x: u * width, y: v * height };
}
