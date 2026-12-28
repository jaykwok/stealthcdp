import { TimeoutError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import { parseDOMSnapshot, type DOMSnapshotNodeView } from '../../dom/snapshot.ts';
import { budget, deviceScaleFactorFromMetrics, type WaitOptions } from '../../utils.ts';
import { frameOrigin, frameViewportClip, intersectBox, inViewport, type Box } from '../geometry.ts';
import type { FrameGeometry, SnapshotScroll } from './types.ts';

interface FrameGeometryOptions {
  selectedClassPattern?: RegExp | false;
  excludeReadonly?: boolean;
}

const SNAPSHOT_COMPUTED_STYLES = ['cursor', 'pointer-events'] as const;
const NEGATED_SELECTED_TOKEN_RE =
  /(?:^|[-_])(?:un|in|de|not|non|no)[-_]?(?:selected|checked|active|current)(?:$|[-_])/i;
const DEFAULT_SELECTED_CLASS_PATTERN =
  /^(?:(?:is|has|state)[-_])?(?:selected|checked|active|current)$|[-_](?:selected|checked|active|current)$|^(?:selected|checked)[-_]/i;
const SELECTED_DATA_STATES = new Set(['checked', 'selected', 'active']);
const TRUE_DATA_VALUES = new Set(['', 'true']);
const TRUE_CURRENT_VALUES = new Set(['', 'true', 'page', 'step', 'location', 'date', 'time']);
const DOM_SELECTED_ATTRS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['data-state', SELECTED_DATA_STATES],
  ['data-selected', TRUE_DATA_VALUES],
  ['data-checked', TRUE_DATA_VALUES],
  ['data-active', TRUE_DATA_VALUES],
  ['data-current', TRUE_CURRENT_VALUES],
];
const NATIVE_INTERACTIVE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'option',
]);
const ROOT_OR_NON_INTERACTIVE_TAGS = new Set([
  'html',
  'body',
  'head',
  'script',
  'style',
  'noscript',
  'template',
  'meta',
  'link',
  'title',
]);
const CONTAINER_TAGS = new Set([
  'ul',
  'ol',
  'form',
  'section',
  'main',
  'nav',
  'article',
  'aside',
  'header',
  'footer',
  'dialog',
  'table',
  'tbody',
]);
const PICKER_BOUNDARIES = new Set([
  ...CONTAINER_TAGS,
  ...NATIVE_INTERACTIVE_TAGS,
  'label',
  'fieldset',
  'tr',
  'td',
  'th',
  'li',
]);
const MAX_PICKER_ANCESTORS = 16;

function normalizeSelectedPattern(pattern: RegExp | false | undefined): RegExp | false | undefined {
  if (!(pattern instanceof RegExp)) return pattern;
  return pattern.global || pattern.sticky
    ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    : pattern;
}

function matchesSelectedClass(classAttr: string, pattern: RegExp | false | undefined): boolean {
  if (pattern === false) return false;
  const trimmed = classAttr.trim();
  if (!trimmed) return false;
  if (pattern instanceof RegExp) {
    if (pattern.test(trimmed)) return true;
    return trimmed.split(/\s+/).some((tok) => tok.length > 0 && pattern.test(tok));
  }
  for (const token of trimmed.split(/\s+/)) {
    if (!token || token.includes(':')) continue;
    if (NEGATED_SELECTED_TOKEN_RE.test(token)) continue;
    if (DEFAULT_SELECTED_CLASS_PATTERN.test(token)) return true;
  }
  return false;
}

function hasDomSelectedSignal(
  node: { attribute(name: string): string | undefined },
  pattern: RegExp | false | undefined,
): boolean {
  if (pattern === false) return false;
  for (const [attr, allowed] of DOM_SELECTED_ATTRS) {
    const value = node.attribute(attr);
    if (value !== undefined && allowed.has(value.trim().toLowerCase())) return true;
  }
  const cls = node.attribute('class');
  return Boolean(cls && matchesSelectedClass(cls, pattern));
}

// Blink marks enabled inputs and their labels clickable by default. A wrapper
// can also just forward focus. Require a pointer cursor on both the field and
// its clickable wrapper, and count all visible fields to reject shared wrappers.
function recordPickerWrappers(
  wrappers: Map<number, number | null>,
  node: DOMSnapshotNodeView,
  id: number,
): void {
  const candidate = node.style('cursor') === 'pointer' && node.style('pointer-events') !== 'none';
  let parent = node.parent;
  for (let depth = 1; parent && depth <= MAX_PICKER_ANCESTORS; depth++, parent = parent.parent) {
    const tag = parent.tag;
    if (ROOT_OR_NON_INTERACTIVE_TAGS.has(tag) || PICKER_BOUNDARIES.has(tag)) break;
    if (
      !parent.isClickable ||
      parent.style('cursor') !== 'pointer' ||
      parent.style('pointer-events') === 'none'
    )
      continue;
    const key = parent.nodeIndex;
    wrappers.set(key, candidate && !wrappers.has(key) ? id : null);
  }
}

export function extractDocumentLayout(
  parsed: ReturnType<typeof parseDOMSnapshot> | undefined,
  document: ReturnType<ReturnType<typeof parseDOMSnapshot>['documentByFrameId']>,
  origin: { x: number; y: number },
  scroll?: { x: number; y: number },
  selectedClassPattern?: RegExp | false,
  collectPickerHints = true,
): {
  boxes: Map<number, Box>;
  snapshotInputTypes?: Map<number, string | null>;
  snapshotPlaceholders?: Map<number, string>;
  snapshotTags?: Map<number, string>;
  snapshotFrameIds?: Map<number, string>;
  clickableNodes?: Set<number>;
  pointerCursorNodes?: Set<number>;
  wrappedPickerInputs?: Set<number>;
  editableNodes?: Set<number>;
  selectedNodes?: Set<number>;
  nonElementNodes?: Set<number>;
} {
  const boxes = new Map<number, Box>();
  if (!document) return { boxes };
  const dx = origin.x - (scroll?.x ?? document.scrollOffsetX);
  const dy = origin.y - (scroll?.y ?? document.scrollOffsetY);
  const rawAttributes = document.raw.nodes.attributes;
  const snapshotInputTypes = Array.isArray(rawAttributes)
    ? new Map<number, string | null>()
    : undefined;
  const snapshotPlaceholders = new Map<number, string>();
  const snapshotTags = new Map<number, string>();
  const snapshotFrameIds = new Map<number, string>();
  const clickableNodes = new Set<number>();
  const pointerCursorNodes = new Set<number>();
  const pickerWrappers =
    collectPickerHints && document.raw.nodes.isClickable?.index.length
      ? new Map<number, number | null>()
      : undefined;
  const editableNodes = new Set<number>();
  const normalizedPattern = normalizeSelectedPattern(selectedClassPattern);
  const selectedNodes = normalizedPattern !== false ? new Set<number>() : undefined;
  const nonElementNodes = new Set<number>();

  for (const node of document.nodes()) {
    const id = node.backendNodeId;
    if (id === undefined) continue;
    if (!boxes.has(id)) {
      const rect = node.bounds;
      if (rect)
        boxes.set(id, {
          x: rect.x + dx,
          y: rect.y + dy,
          width: rect.width,
          height: rect.height,
        });
    }
    if (
      snapshotInputTypes &&
      !snapshotInputTypes.has(id) &&
      node.nodeIndex < rawAttributes!.length
    ) {
      const typeAttr = node.attribute('type');
      snapshotInputTypes.set(id, typeAttr !== undefined ? typeAttr.toLowerCase() : null);
      const placeholderAttr = node.attribute('placeholder')?.trim();
      if (placeholderAttr) snapshotPlaceholders.set(id, placeholderAttr.slice(0, 200));
    }
    const nodeType = node.nodeType;
    if (nodeType !== 0 && nodeType !== 1) {
      nonElementNodes.add(id);
      continue;
    }
    const tag = node.tag;
    if (tag) snapshotTags.set(id, tag);
    if (parsed) {
      const childFrameId = node.childDocument?.frameId;
      if (childFrameId) snapshotFrameIds.set(id, childFrameId);
    }
    const ce = node.attribute('contenteditable');
    if (ce !== undefined && ce.toLowerCase() !== 'false') {
      editableNodes.add(id);
    }
    if (ROOT_OR_NON_INTERACTIVE_TAGS.has(tag)) continue;
    if (pickerWrappers && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
      const box = boxes.get(id);
      if (box && box.width > 0 && box.height > 0) recordPickerWrappers(pickerWrappers, node, id);
    }
    let isPointer = false;
    let isDomClick = false;
    if (node.style('pointer-events') !== 'none') {
      if (node.style('cursor') === 'pointer') {
        let ancestor = node.parent;
        for (let hops = 0; hops < 16 && ancestor && !ancestor.hasLayout; hops++)
          ancestor = ancestor.parent;
        const inheritedFromParent =
          ancestor !== undefined &&
          ancestor.style('cursor') === 'pointer' &&
          ancestor.style('pointer-events') !== 'none';
        if (!inheritedFromParent) {
          pointerCursorNodes.add(id);
          isPointer = true;
        }
      }
      if (node.isClickable) {
        // Avoid promoting static table cells solely from an ancestor table/row delegated listener.
        let delegatedTableCell = false;
        if (tag === 'td' || tag === 'th') {
          let ancestor = node.parent;
          for (let hops = 0; hops < 4 && ancestor; hops++, ancestor = ancestor.parent) {
            const aTag = ancestor.tag;
            if (
              aTag === 'tr' ||
              aTag === 'tbody' ||
              aTag === 'thead' ||
              aTag === 'tfoot' ||
              aTag === 'table'
            ) {
              if (ancestor.isClickable) {
                delegatedTableCell = true;
                break;
              }
            } else {
              break;
            }
          }
        }
        if (!delegatedTableCell) {
          clickableNodes.add(id);
          isDomClick = true;
        }
      }
    }
    if (selectedNodes && hasDomSelectedSignal(node, normalizedPattern)) {
      selectedNodes.add(id);
      if (!isPointer && !isDomClick && !NATIVE_INTERACTIVE_TAGS.has(tag)) {
        let ancestor = node.parent;
        for (let hops = 0; hops < 3 && ancestor; hops++, ancestor = ancestor.parent) {
          const aTag = ancestor.tag;
          if (ROOT_OR_NON_INTERACTIVE_TAGS.has(aTag) || CONTAINER_TAGS.has(aTag)) {
            break;
          }
          const aId = ancestor.backendNodeId;
          if (
            aId !== undefined &&
            (pointerCursorNodes.has(aId) ||
              clickableNodes.has(aId) ||
              NATIVE_INTERACTIVE_TAGS.has(aTag))
          ) {
            selectedNodes.add(aId);
            break;
          }
        }
      }
    }
  }
  const wrappedPickerInputs = new Set<number>();
  if (pickerWrappers) {
    for (const id of pickerWrappers.values()) {
      if (id !== null) wrappedPickerInputs.add(id);
    }
  }
  return {
    boxes,
    snapshotInputTypes,
    ...(snapshotPlaceholders.size ? { snapshotPlaceholders } : {}),
    ...(snapshotTags.size ? { snapshotTags } : {}),
    ...(snapshotFrameIds.size ? { snapshotFrameIds } : {}),
    ...(clickableNodes.size ? { clickableNodes } : {}),
    ...(pointerCursorNodes.size ? { pointerCursorNodes } : {}),
    ...(wrappedPickerInputs.size ? { wrappedPickerInputs } : {}),
    ...(editableNodes.size ? { editableNodes } : {}),
    ...(selectedNodes?.size ? { selectedNodes } : {}),
    ...(nonElementNodes.size ? { nonElementNodes } : {}),
  };
}

export async function frameGeometry(
  frame: Frame,
  wait: WaitOptions,
  options?: FrameGeometryOptions,
): Promise<FrameGeometry> {
  const step = budget(wait, 'Frame geometry');
  const main = frame.tab.mainFrame;
  const callWait = step();
  const [capture, metrics, origin] = await Promise.all([
    frame.session.sendWith('DOMSnapshot.captureSnapshot', callWait, {
      computedStyles: [...SNAPSHOT_COMPUTED_STYLES],
    }),
    main.session.sendWith('Page.getLayoutMetrics', callWait),
    frameOrigin(frame, step),
  ]);
  const visual = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
  const viewport = visual ? { width: visual.clientWidth, height: visual.clientHeight } : null;
  const deviceScaleFactor = deviceScaleFactorFromMetrics(metrics);
  const parsed = capture.documents
    ? parseDOMSnapshot(capture, {
        computedStyles: SNAPSHOT_COMPUTED_STYLES,
        omitEmptyStyles: true,
      })
    : undefined;
  const doc = parsed?.documentByFrameId(frame.id);
  const scrollOverride =
    frame === main && metrics.cssVisualViewport
      ? { x: metrics.cssVisualViewport.pageX, y: metrics.cssVisualViewport.pageY }
      : undefined;
  const layout = extractDocumentLayout(
    parsed,
    doc,
    origin,
    scrollOverride,
    options?.selectedClassPattern,
    options?.excludeReadonly === true,
  );
  let scroll: SnapshotScroll | null = null;
  if (frame === main) {
    const width = metrics.cssContentSize?.width ?? doc?.contentWidth;
    const height = metrics.cssContentSize?.height ?? doc?.contentHeight;
    if (typeof width === 'number' && typeof height === 'number') {
      scroll = {
        x:
          metrics.cssVisualViewport?.pageX ??
          metrics.cssLayoutViewport?.pageX ??
          doc?.scrollOffsetX ??
          0,
        y:
          metrics.cssVisualViewport?.pageY ??
          metrics.cssLayoutViewport?.pageY ??
          doc?.scrollOffsetY ??
          0,
        width,
        height,
      };
    }
  } else if (doc && typeof doc.contentWidth === 'number' && typeof doc.contentHeight === 'number') {
    scroll = {
      x: doc.scrollOffsetX,
      y: doc.scrollOffsetY,
      width: doc.contentWidth,
      height: doc.contentHeight,
    };
  }
  const title = doc?.title ? doc.title.slice(0, 500) : null;
  return {
    viewport,
    deviceScaleFactor,
    scroll,
    title,
    ...layout,
  };
}

/**
 * Resolves the effective subframe viewport clip (when `frame` is a child iframe) and returns a
 * box-in-viewport predicate shared by `executeSnapshot` and `probeActiveModal`.
 */
export async function createViewportBoxTester(
  frame: Frame,
  viewport: { width: number; height: number } | null,
  step: () => WaitOptions,
  signal: AbortSignal | undefined,
  assertCurrent: () => void,
): Promise<(b: Box, vp: { width: number; height: number }) => boolean> {
  let subframeClip: Box | null | undefined;
  if (viewport && frame !== frame.tab.mainFrame) {
    subframeClip = await frameViewportClip(frame, viewport, step).catch((error: unknown) => {
      if (signal?.aborted || error instanceof TimeoutError) throw error;
      return { x: 0, y: 0, width: viewport.width, height: viewport.height };
    });
    assertCurrent();
  }
  return (b: Box, vp: { width: number; height: number }): boolean =>
    subframeClip !== undefined
      ? subframeClip !== null && intersectBox(b, subframeClip) !== null
      : inViewport(b, vp);
}
