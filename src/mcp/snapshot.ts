import type { Protocol } from 'devtools-protocol';
import type { Frame } from '../page/frames.ts';
import { sessionRoot } from '../dom/element.ts';
import { hitTestPoint, inspectScrollContext, type ScrollContextInfo } from '../dom/hit-test.ts';
import { parseDOMSnapshot } from '../dom/snapshot.ts';
import { TimeoutError } from '../errors.ts';
import { budget, normalizeText, type WaitOptions } from '../utils.ts';

export interface SnapshotOptions {
  frameId?: string;
  /** Logical child frame matcher (`name` and/or `*` glob `url`), mutually exclusive with `frameId`. */
  frame?: { name?: string; url?: string };
  limit: number;
  offset?: number;
  interactiveOnly?: boolean;
  /** Skip disabled controls in `interactiveOnly` mode to keep actionable fields in budget. */
  excludeDisabled?: boolean;
  /** Skip readonly controls in `interactiveOnly` mode while keeping dialogs and feedback text. */
  excludeReadonly?: boolean;
  /** Explicit prior `snapshotId` baseline for `mode: 'diff'`. */
  since?: string;
  /** Include pure `offscreen` <-> `in-viewport` scroll churn in diff output (default `false`). */
  includeViewportChurn?: boolean;
  /** Only nodes whose box intersects the tab viewport. */
  viewportOnly?: boolean;
  /** Include layout boxes (`@x,y WxH` and `node.box`). Defaults to `true`. */
  includeBoxes?: boolean;
  /** Ref of an element whose subtree is returned instead of the whole frame. */
  root?: string;
  /** @internal Require `root` to match the active dialog selected in the same AX tree capture. */
  requireActiveDialogRoot?: boolean;
}
/** CSS pixels in the coordinates of the tab viewport; x and y are the top-left corner. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SnapshotScroll {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SnapshotNode {
  ref: string | null;
  role: string;
  name: string;
  depth: number;
  states: Record<string, unknown>;
  value?: string;
  placeholder?: string;
  description?: string;
  url?: string;
  /** Child frame alias (`f2`) when this node is an `<iframe>` hosting a tracked frame. */
  childFrameId?: string;
  /** Compact metadata for a tracked child iframe (`WxH`, stripped URL path, name, loading). */
  childFrame?: {
    url?: string;
    name?: string;
    width?: number;
    height?: number;
    loading?: boolean;
  };
  /** Layout box; null for nodes without layout (such as hidden elements) or when `includeBoxes: false`. */
  box: Box | null;
  /** Present and `true` whenever a node has a layout box outside the viewport. */
  offscreen?: boolean;
}
export interface SnapshotLandmark {
  ref: string | null;
  role: string;
  name: string;
  offscreen?: boolean;
}
export type Snapshot = {
  /** Monotonic snapshot identifier usable as `since` on later `mode: 'diff'` requests. */
  snapshotId?: string;
  /** Set when an explicit `since` baseline was unknown, expired, or from another document/frame. */
  sinceExpired?: boolean;
  tabId: string;
  url: string;
  title?: string;
  dialog: { type: string; message: string; defaultPrompt: string } | null;
  frames: Array<{
    frameId: string;
    parentId?: string | null;
    name?: string;
    url: string;
    generation?: number;
  }>;
  frameId: string;
  generation: number;
  /** Size of the tab viewport in CSS pixels; null when Chrome did not report layout. */
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics, when available. */
  deviceScaleFactor?: number;
  /** Document scroll offset and scrollable content size in CSS pixels, when available. */
  scroll?: SnapshotScroll | null;
  includeBoxes?: boolean;
  /** Topmost visible ARIA `dialog`/`alertdialog` in the frame, when present (`root` scoping target). */
  activeDialog?: SnapshotLandmark;
  /** Index inside `nodes` where pinned trailing dialog/footer nodes begin when the middle was omitted. */
  pinnedTailStart?: number;
  /** Number of omitted nodes excluded before/around the pinned trailing dialog/footer section. */
  omittedBeforeTail?: number;
  /** Top-level semantic landmarks across the full frame when the node list is truncated. */
  landmarks?: SnapshotLandmark[];
  nodes: SnapshotNode[];
  offset: number;
  truncated: boolean;
  nextOffset: number | null;
  totalNodes: number;
  capped: boolean;
};
export interface SnapshotDiff {
  snapshotId?: string;
  baselineSnapshotId?: string;
  tabId: string;
  frameId: string;
  url: string;
  title?: string;
  generation: number;
  dialog: Snapshot['dialog'];
  activeDialog?: SnapshotLandmark;
  viewport: Snapshot['viewport'];
  scroll?: SnapshotScroll | null;
  baselineNodes: number;
  currentNodes: number;
  unchangedCount: number;
  totalNodes?: number;
  capped?: boolean;
  truncated?: boolean;
  nextOffset?: number | null;
  reordered?: boolean;
  added: SnapshotNode[];
  changed: Array<{ node: SnapshotNode; changes: string[] }>;
  removed: Array<{ ref: string | null; role: string; name: string }>;
}

export interface FrameGeometry {
  boxes: Map<number, Box>;
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics (defaults to `1`). */
  deviceScaleFactor?: number;
  scroll: SnapshotScroll | null;
  title: string | null;
  snapshotInputTypes?: Map<number, string | null>;
  snapshotPlaceholders?: Map<number, string>;
  snapshotTags?: Map<number, string>;
  snapshotFrameIds?: Map<number, string>;
  clickableNodes?: Set<number>;
  pointerCursorNodes?: Set<number>;
  editableNodes?: Set<number>;
  selectedNodes?: Set<number>;
  nonElementNodes?: Set<number>;
}

interface FrameGeometryOptions {
  selectedClassPattern?: RegExp | false;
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
const SELECTABLE_NATIVE_ROLES = new Set([
  'button',
  'tab',
  'option',
  'menuitem',
  'treeitem',
  'ListBoxOption',
  'MenuListOption',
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
const NON_CLICKABLE_ROLES = new Set([
  'StaticText',
  'InlineTextBox',
  'LineBreak',
  'RootWebArea',
  'document',
  'banner',
  'navigation',
  'main',
  'complementary',
  'contentinfo',
  'search',
  'form',
  'region',
  'dialog',
  'alertdialog',
]);
const VISUAL_CLICKABLE_ROLES = new Set(['image', 'img', 'graphics-symbol', 'graphics-object']);
const MAX_SYNTHETIC_NAME = 160;
const MAX_FOLDED_TEXT = 300;
const HIDDEN_IGNORED_REASONS = new Set([
  'ariaHiddenElement',
  'ariaHiddenSubtree',
  'notRendered',
  'notVisible',
  'inertElement',
  'inertSubtree',
]);
const MATH_ROOT_ROLES = new Set(['MathMLMath', 'math']);

type AXNode = Protocol.Accessibility.AXNode;

export function isHiddenIgnored(node: AXNode): boolean {
  return node.ignoredReasons?.some((r) => HIDDEN_IGNORED_REASONS.has(r.name)) === true;
}

function tightenDelimiters(text: string): string {
  return text
    .replace(/([A-Za-z0-9\])])\s+\(/g, '$1(')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s+([,.;:!?])/g, '$1');
}

function foldMathText(root: AXNode, byId: ReadonlyMap<string, AXNode>): string {
  const normalizeMath = (s: string) =>
    normalizeText(s.replace(/[\u{1D400}-\u{1D7FF}]/gu, (ch) => ch.normalize('NFKC')));
  const direct = tightenDelimiters(normalizeMath(String(root.name?.value ?? '')));
  if (direct) {
    return direct.length > MAX_FOLDED_TEXT
      ? `${direct.slice(0, MAX_FOLDED_TEXT - 1).trimEnd()}…`
      : direct;
  }
  const seen = new Set<string>();
  const wrapCompound = (s: string) =>
    s.length > 1 && /[\s+\-*/=^_]/.test(s) && !(s.startsWith('(') && s.endsWith(')'))
      ? `(${s})`
      : s;
  const render = (cur: AXNode, depth: number): string => {
    if (depth > 32 || seen.has(cur.nodeId) || (cur.ignored && isHiddenIgnored(cur))) return '';
    seen.add(cur.nodeId);
    const role = String(cur.role?.value ?? '');
    if (!cur.ignored && role === 'StaticText') {
      return normalizeMath(String(cur.name?.value ?? ''));
    }
    const childNodes = (cur.childIds ?? [])
      .map((id) => byId.get(id))
      .filter((c): c is AXNode => Boolean(c) && !(c!.ignored && isHiddenIgnored(c!)));
    const childTexts = childNodes.map((c) => render(c, depth + 1)).filter(Boolean);
    if (!childTexts.length) return '';
    if (role === 'MathMLSup' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}^${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSub' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}_${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSubSup' && childTexts.length === 3) {
      return `${wrapCompound(childTexts[0]!)}_${wrapCompound(childTexts[1]!)}^${wrapCompound(childTexts[2]!)}`;
    }
    if (role === 'MathMLFraction' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}/${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSquareRoot') {
      return `sqrt(${tightenDelimiters(childTexts.join(' '))})`;
    }
    if (role === 'MathMLRoot' && childTexts.length === 2) {
      return `root(${childTexts[1]!}, ${childTexts[0]!})`;
    }
    return tightenDelimiters(normalizeText(childTexts.join(' ')));
  };
  const joined = tightenDelimiters(normalizeText(render(root, 0)));
  return joined.length > MAX_FOLDED_TEXT
    ? `${joined.slice(0, MAX_FOLDED_TEXT - 1).trimEnd()}…`
    : joined;
}

const INTERACTIVE = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'listbox',
  'treeitem',
  'ListBoxOption',
  'MenuListOption',
  'PopUpButton',
]);
export const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const FEEDBACK_ROLES = new Set(['alert', 'alertdialog', 'status']);
export const LANDMARK_ROLES = new Set([
  'banner',
  'navigation',
  'main',
  'complementary',
  'contentinfo',
  'search',
  'form',
  'region',
  'dialog',
  'alertdialog',
]);
const MAX_SNAPSHOT_NODES = 20_000;
export const axProperty = (node: AXNode, name: string) =>
  node.properties?.find((p) => p.name === name)?.value.value;

interface SelectNodesOptions {
  root?: number;
  interactiveOnly?: boolean;
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  domHints?: Pick<
    FrameGeometry,
    'boxes' | 'clickableNodes' | 'pointerCursorNodes' | 'editableNodes' | 'selectedNodes'
  >;
}

export interface SelectedAXNode {
  node: AXNode;
  depth: number;
  syntheticName?: string;
  clickable?: boolean;
  selected?: boolean;
  noRef?: boolean;
  inDialog?: boolean;
  inFooter?: boolean;
}

export function selectNodes(
  nodes: AXNode[],
  options: SelectNodesOptions,
): { selected: SelectedAXNode[]; capped: boolean; rootFound: boolean } {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const starts =
    options.root !== undefined
      ? nodes.filter((n) => n.backendDOMNodeId === options.root).slice(0, 1)
      : nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const hints = options.domHints;
  const hasBoxes = Boolean(hints?.boxes && hints.boxes.size > 0);
  const hasNonEmptyBox = (id: number): boolean => {
    if (!hasBoxes) return true;
    const b = hints!.boxes.get(id);
    return b !== undefined && b.width > 0 && b.height > 0;
  };
  const isControlInteractive = (node: AXNode): boolean => {
    const role = String(node.role?.value ?? '');
    if (INTERACTIVE.has(role)) return true;
    if (NON_CLICKABLE_ROLES.has(role)) return false;
    if (
      node.backendDOMNodeId !== undefined &&
      hints?.editableNodes?.has(node.backendDOMNodeId) === true
    ) {
      return true;
    }
    if (!hints?.editableNodes) {
      const editable = axProperty(node, 'editable');
      if (editable && editable !== 'false') return true;
    }
    return false;
  };
  const isHintCandidate = (node: AXNode, set: ReadonlySet<number> | undefined): boolean => {
    if (node.ignored || node.backendDOMNodeId === undefined) return false;
    if (NON_CLICKABLE_ROLES.has(String(node.role?.value ?? ''))) return false;
    return set?.has(node.backendDOMNodeId) === true && hasNonEmptyBox(node.backendDOMNodeId);
  };
  const isPointerCandidate = (node: AXNode) => isHintCandidate(node, hints?.pointerCursorNodes);
  const isDomClickableCandidate = (node: AXNode) => isHintCandidate(node, hints?.clickableNodes);

  const promoted = new Set<string>();
  const syntheticNames = new Map<string, string>();
  const truncatedNames = new Set<string>();
  const nodeSelected = new Set<string>();
  const foldedMath = new Map<string, string>();
  const hasMathNodes = nodes.some(
    (n) => !n.ignored && MATH_ROOT_ROLES.has(String(n.role?.value ?? '')),
  );
  if (
    hasMathNodes ||
    hints?.pointerCursorNodes?.size ||
    hints?.clickableNodes?.size ||
    hints?.selectedNodes?.size
  ) {
    const order: AXNode[] = [];
    const visited = new Set<string>();
    const preStack = [...starts].reverse();
    for (let cur = preStack.pop(); cur; cur = preStack.pop()) {
      if (visited.has(cur.nodeId)) continue;
      visited.add(cur.nodeId);
      order.push(cur);
      const children = cur.childIds ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        const child = byId.get(children[i]!);
        if (child && !visited.has(child.nodeId)) preStack.push(child);
      }
    }
    const subInteractive = new Set<string>();
    const subPointer = new Set<string>();
    const subDomClickable = new Set<string>();
    const subSelected = new Set<string>();
    const subText = new Map<string, string>();
    const subTextTruncated = new Set<string>();
    for (let i = order.length - 1; i >= 0; i--) {
      const node = order[i]!;
      const role = String(node.role?.value ?? '');
      const rawName = String(node.name?.value ?? '');
      const hiddenIgnored = node.ignored && isHiddenIgnored(node);
      let hasIntDesc = false;
      let hasPtrDesc = false;
      let hasDomDesc = false;
      let hasSelDesc = false;
      const parts: string[] = [];
      let textLen = 0;
      let textCut = false;
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (!child) continue;
        const childInt = !child.ignored && isControlInteractive(child);
        if (childInt || subInteractive.has(childId)) hasIntDesc = true;
        if (isPointerCandidate(child) || subPointer.has(childId)) hasPtrDesc = true;
        if (isDomClickableCandidate(child) || subDomClickable.has(childId)) hasDomDesc = true;
        if (
          !childInt &&
          !promoted.has(childId) &&
          !(child.ignored && isHiddenIgnored(child)) &&
          ((child.backendDOMNodeId !== undefined &&
            hints?.selectedNodes?.has(child.backendDOMNodeId) === true) ||
            subSelected.has(childId))
        )
          hasSelDesc = true;
        if (subTextTruncated.has(childId)) textCut = true;
        const ct = subText.get(childId);
        if (ct) {
          if (textLen <= MAX_SYNTHETIC_NAME + 1) {
            parts.push(ct);
            textLen += (parts.length > 1 ? 1 : 0) + ct.length;
          } else {
            textCut = true;
          }
        }
      }
      if (hasIntDesc) subInteractive.add(node.nodeId);
      if (hasPtrDesc) subPointer.add(node.nodeId);
      if (hasDomDesc) subDomClickable.add(node.nodeId);
      let ownText = '';
      if (!node.ignored && MATH_ROOT_ROLES.has(role) && !hasIntDesc && !hasPtrDesc && !hasDomDesc) {
        const folded = foldMathText(node, byId);
        if (folded) {
          foldedMath.set(node.nodeId, folded);
          ownText = folded;
          textCut = folded.endsWith('…');
        }
      } else if (node.ignored) {
        if (!hiddenIgnored && parts.length) {
          ownText = tightenDelimiters(normalizeText(parts.join(' ')));
        }
      } else if (role === 'StaticText') {
        ownText = normalizeText(rawName);
      } else if (parts.length) {
        ownText = tightenDelimiters(normalizeText(parts.join(' ')));
      } else if (rawName.trim()) {
        ownText = normalizeText(rawName);
      }
      if (ownText.length > MAX_SYNTHETIC_NAME) {
        textCut = true;
        ownText = `${ownText.slice(0, MAX_SYNTHETIC_NAME - 1).trimEnd()}…`;
      }
      if (ownText) subText.set(node.nodeId, ownText);
      if (textCut) subTextTruncated.add(node.nodeId);

      if (!node.ignored && !isControlInteractive(node)) {
        const ptr = isPointerCandidate(node);
        const domClick = !ptr && isDomClickableCandidate(node);
        if (ptr && !hasIntDesc && !hasPtrDesc) {
          promoted.add(node.nodeId);
          if (!rawName.trim() && ownText) {
            syntheticNames.set(node.nodeId, ownText);
            if (textCut) truncatedNames.add(node.nodeId);
          }
        } else if (
          domClick &&
          !hasIntDesc &&
          !hasPtrDesc &&
          !hasDomDesc &&
          (((rawName.trim() || ownText) && !textCut) || VISUAL_CLICKABLE_ROLES.has(role))
        ) {
          promoted.add(node.nodeId);
          if (!rawName.trim() && ownText) {
            syntheticNames.set(node.nodeId, ownText);
          }
        }
      }

      const ownSelected =
        !hiddenIgnored &&
        node.backendDOMNodeId !== undefined &&
        hints?.selectedNodes?.has(node.backendDOMNodeId) === true;
      if (ownSelected || hasSelDesc) {
        if (promoted.has(node.nodeId) || (!node.ignored && SELECTABLE_NATIVE_ROLES.has(role))) {
          nodeSelected.add(node.nodeId);
        } else if (!isControlInteractive(node) && !hiddenIgnored) {
          subSelected.add(node.nodeId);
        }
      }
    }
  }

  const selected: SelectedAXNode[] = [];
  const seen = new Set<string>();
  let capped = false;
  const dialogTextCounts = new Map<string, number>();
  let totalDialogTextCount = 0;
  const MAX_DIALOG_TEXT_NODES = 12;
  const MAX_TOTAL_DIALOG_TEXT_NODES = 48;
  const stack = starts
    .map((node) => ({
      node,
      depth: 0,
      parentName: '',
      inFeedback: false,
      inInteractive: false,
      inEditable: false,
      dialogId: undefined as string | undefined,
      inFooter: false,
      suppressStaticText: false,
    }))
    .reverse();
  for (let item = stack.pop(); item; item = stack.pop()) {
    const {
      node,
      depth,
      parentName,
      inFeedback,
      inInteractive,
      inEditable,
      dialogId,
      inFooter,
      suppressStaticText,
    } = item;
    if (seen.has(node.nodeId)) continue;
    if (selected.length >= MAX_SNAPSHOT_NODES) {
      capped = true;
      continue;
    }
    seen.add(node.nodeId);
    const role = String(node.role?.value ?? '');
    const rawName = String(node.name?.value ?? '');
    const live = axProperty(node, 'live');
    const entersFeedback = FEEDBACK_ROLES.has(role) || live === 'polite' || live === 'assertive';
    const nextInFeedback = inFeedback || entersFeedback;
    const nextDialogId = DIALOG_ROLES.has(role) ? node.nodeId : dialogId;
    const nextInFooter = inFooter || role === 'contentinfo';
    const axEditable = axProperty(node, 'editable');
    const isEditingHost =
      !inEditable &&
      !node.ignored &&
      !NON_CLICKABLE_ROLES.has(role) &&
      ((node.backendDOMNodeId !== undefined &&
        hints?.editableNodes?.has(node.backendDOMNodeId) === true) ||
        (Boolean(axEditable) && axEditable !== 'false'));
    const controlInteractive = !node.ignored && (INTERACTIVE.has(role) || isEditingHost);
    const focusableInteractive =
      !node.ignored &&
      role !== 'RootWebArea' &&
      role !== 'document' &&
      axProperty(node, 'focusable') === true;
    const promotedClickable = !inInteractive && !node.ignored && promoted.has(node.nodeId);
    const mathFoldedText = !node.ignored ? foldedMath.get(node.nodeId) : undefined;
    const isFoldedMath = mathFoldedText !== undefined;
    const syntheticName = promotedClickable
      ? syntheticNames.get(node.nodeId)
      : isFoldedMath
        ? mathFoldedText
        : undefined;
    const effectiveName = rawName || syntheticName || '';
    let include = !node.ignored && role !== 'InlineTextBox';
    if (
      include &&
      ['generic', 'none', 'presentation', 'LineBreak'].includes(role) &&
      !effectiveName &&
      !promotedClickable &&
      !isEditingHost
    )
      include = false;
    if (
      include &&
      role === 'StaticText' &&
      (!rawName.trim() || rawName === parentName || suppressStaticText)
    )
      include = false;
    if (include && isFoldedMath && !promotedClickable && (suppressStaticText || !effectiveName))
      include = false;
    if (include && options.interactiveOnly) {
      const perDialogCount = dialogId ? (dialogTextCounts.get(dialogId) ?? 0) : 0;
      const isTextLike =
        (role === 'StaticText' && Boolean(rawName.trim())) ||
        (isFoldedMath && Boolean(effectiveName));
      const isDialogText =
        Boolean(dialogId) &&
        perDialogCount < MAX_DIALOG_TEXT_NODES &&
        totalDialogTextCount < MAX_TOTAL_DIALOG_TEXT_NODES &&
        isTextLike;
      const isFeedbackText = inFeedback && !dialogId && isTextLike;
      include =
        controlInteractive ||
        focusableInteractive ||
        promotedClickable ||
        role === 'Iframe' ||
        DIALOG_ROLES.has(role) ||
        entersFeedback ||
        isDialogText ||
        isFeedbackText;
      if (
        include &&
        options.excludeDisabled &&
        !DIALOG_ROLES.has(role) &&
        !entersFeedback &&
        axProperty(node, 'disabled') === true
      ) {
        include = false;
      }
      if (
        include &&
        options.excludeReadonly &&
        !DIALOG_ROLES.has(role) &&
        !entersFeedback &&
        role !== 'Iframe' &&
        axProperty(node, 'readonly') === true
      ) {
        include = false;
      }
      if (
        include &&
        isDialogText &&
        dialogId &&
        !controlInteractive &&
        !focusableInteractive &&
        !promotedClickable
      ) {
        dialogTextCounts.set(dialogId, perDialogCount + 1);
        totalDialogTextCount++;
      }
    }
    if (include) {
      const domSelected =
        (promotedClickable || SELECTABLE_NATIVE_ROLES.has(role)) && nodeSelected.has(node.nodeId);
      selected.push({
        node,
        depth,
        ...(syntheticName ? { syntheticName } : {}),
        ...(promotedClickable ? { clickable: true } : {}),
        ...(domSelected ? { selected: true } : {}),
        ...(isFoldedMath && !promotedClickable ? { noRef: true } : {}),
        ...(nextDialogId ? { inDialog: true } : {}),
        ...(nextInFooter ? { inFooter: true } : {}),
      });
    }
    if (isFoldedMath) continue;
    const nextInInteractive = inInteractive || controlInteractive || promotedClickable;
    const nextInEditable =
      inEditable ||
      isEditingHost ||
      (!node.ignored &&
        (role === 'textbox' ||
          role === 'searchbox' ||
          role === 'spinbutton' ||
          role === 'combobox'));
    const nextSuppressStaticText =
      suppressStaticText ||
      (promotedClickable && Boolean(syntheticName) && !truncatedNames.has(node.nodeId));
    const children = node.childIds ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = byId.get(children[i]!);
      if (child)
        stack.push({
          node: child,
          depth: include ? depth + 1 : depth,
          parentName: include ? effectiveName : parentName,
          inFeedback: nextInFeedback,
          inInteractive: nextInInteractive,
          inEditable: nextInEditable,
          dialogId: nextDialogId,
          inFooter: nextInFooter,
          suppressStaticText: nextSuppressStaticText,
        });
    }
  }
  return { selected, capped, rootFound: starts.length > 0 };
}

/**
 * Selects the single most prominent active `dialog`/`alertdialog` AX node from a single AX tree
 * capture, prioritizing visible boxes, in-viewport bounds, focus containment, `modal: true`, and
 * document order. Shared between `snapshot()` and `expect.modal` so both agree on the active modal.
 */
export function selectActiveDialogNode(
  nodes: readonly AXNode[],
  hasBoxes: boolean,
  box: (node: AXNode) => Box | null,
  viewport: { width: number; height: number } | null,
  isBoxInViewport: (b: Box, vp: { width: number; height: number }) => boolean,
): { node: AXNode; offscreen: boolean; nodesById: Map<string, AXNode> } | undefined {
  const nodesById = new Map(nodes.map((n) => [n.nodeId, n]));
  const focusedAncestors = new Set<string>();
  for (const candidate of nodes) {
    if (candidate.ignored || axProperty(candidate, 'focused') !== true) continue;
    for (
      let cur: AXNode | undefined = candidate;
      cur && !focusedAncestors.has(cur.nodeId);
      cur = cur.parentId ? nodesById.get(cur.parentId) : undefined
    ) {
      focusedAncestors.add(cur.nodeId);
    }
  }
  const dialogDescendantVisibility = (root: AXNode): { visible: boolean; inViewport: boolean } => {
    const seen = new Set<string>([root.nodeId]);
    const stack = [...(root.childIds ?? [])];
    let visible = false;
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const child = nodesById.get(id);
      if (!child || isHiddenIgnored(child)) continue;
      if (!child.ignored && child.backendDOMNodeId !== undefined) {
        const cb = box(child);
        if (cb && cb.width > 0 && cb.height > 0) {
          visible = true;
          if (!viewport || isBoxInViewport(cb, viewport)) {
            return { visible: true, inViewport: true };
          }
        }
      }
      if (child.childIds?.length) stack.push(...child.childIds);
    }
    return { visible, inViewport: false };
  };
  let activeDialogNode: AXNode | undefined;
  let activeDialogOffscreen = false;
  let bestDialogScore = -1;
  for (const candidate of nodes) {
    if (candidate.ignored || isHiddenIgnored(candidate)) continue;
    const role = String(candidate.role?.value ?? '');
    if (!DIALOG_ROLES.has(role)) continue;
    const b = hasBoxes && candidate.backendDOMNodeId !== undefined ? box(candidate) : null;
    const isFocused = focusedAncestors.has(candidate.nodeId);
    const zeroOwnBox = b !== null && (b.width <= 0 || b.height <= 0);
    const desc = zeroOwnBox ? dialogDescendantVisibility(candidate) : undefined;
    if (zeroOwnBox && !desc!.visible && !isFocused) continue;
    const hasVisibleBox =
      !hasBoxes ||
      candidate.backendDOMNodeId === undefined ||
      (zeroOwnBox ? desc!.visible : Boolean(b && b.width > 0 && b.height > 0));
    const inVp =
      hasVisibleBox &&
      (zeroOwnBox ? desc!.inViewport : !b || !viewport || isBoxInViewport(b, viewport));
    const score =
      (hasVisibleBox ? 8 : 0) +
      (inVp ? 4 : 0) +
      (isFocused ? 2 : 0) +
      (axProperty(candidate, 'modal') === true ? 1 : 0);
    if (score >= bestDialogScore) {
      bestDialogScore = score;
      activeDialogNode = candidate;
      activeDialogOffscreen = hasVisibleBox && !inVp;
    }
  }
  return activeDialogNode
    ? { node: activeDialogNode, offscreen: activeDialogOffscreen, nodesById }
    : undefined;
}

/**
 * Bounded substring match over a dialog AX node and its non-hidden descendants without display
 * truncation (`300`-char name limit or `12`-line interactive display cap).
 */
export function axSubtreeContainsText(
  nodesById: ReadonlyMap<string, AXNode>,
  root: AXNode,
  needleLower: string,
  maxNodes = 2_000,
  maxChars = 65_536,
): boolean {
  const seen = new Set<string>();
  const stack: AXNode[] = [root];
  let visited = 0;
  let scannedChars = 0;
  while (stack.length > 0 && visited < maxNodes && scannedChars < maxChars) {
    const cur = stack.pop()!;
    if (seen.has(cur.nodeId)) continue;
    seen.add(cur.nodeId);
    if (isHiddenIgnored(cur)) continue;
    visited++;
    if (!cur.ignored) {
      const role = String(cur.role?.value ?? '');
      if (role !== 'InlineTextBox') {
        const name = String(cur.name?.value ?? '');
        if (name) {
          const slice = name.slice(0, maxChars - scannedChars);
          scannedChars += slice.length;
          if (slice.toLowerCase().includes(needleLower)) return true;
        }
        const desc = String(cur.description?.value ?? '');
        if (desc && scannedChars < maxChars) {
          const slice = desc.slice(0, maxChars - scannedChars);
          scannedChars += slice.length;
          if (slice.toLowerCase().includes(needleLower)) return true;
        }
      }
    }
    const children = cur.childIds ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = nodesById.get(children[i]!);
      if (child && !seen.has(child.nodeId)) stack.push(child);
    }
  }
  return false;
}

/**
 * Slices `out` for a snapshot page. On an unscoped first page (`offset === 0`) that overflows
 * `limit`, reserves up to 30% (max 48 nodes) of the budget to pin trailing `dialog`/`alertdialog`
 * (and remaining `contentinfo` footer) nodes into view without mutating order or losing access to
 * omitted rows via `nextOffset`.
 */
export function sliceWithFocus<T extends { inDialog?: boolean; inFooter?: boolean }>(
  out: readonly T[],
  offset: number,
  limit: number,
  preserveFocus: boolean,
): {
  page: T[];
  nextOffset: number | null;
  pinnedTailStart?: number;
  omittedBeforeTail?: number;
} {
  if (!preserveFocus || offset !== 0 || out.length <= limit || limit < 8) {
    const page = out.slice(offset, offset + limit);
    const next = offset + page.length;
    return { page, nextOffset: next < out.length ? next : null };
  }
  let hasTailFocus = false;
  for (let i = limit; i < out.length; i++) {
    if (out[i]!.inDialog || out[i]!.inFooter) {
      hasTailFocus = true;
      break;
    }
  }
  if (!hasTailFocus) {
    return { page: out.slice(0, limit), nextOffset: limit };
  }
  const tailBudget = Math.min(48, Math.floor(limit * 0.3));
  const tailZone = Math.max(0, limit - tailBudget);
  const dialogIndices: number[] = [];
  const footerIndices: number[] = [];
  for (let i = tailZone; i < out.length; i++) {
    const entry = out[i]!;
    if (entry.inDialog) dialogIndices.push(i);
    else if (entry.inFooter) footerIndices.push(i);
  }
  const pickedDialogs = dialogIndices.slice(-tailBudget);
  const remaining = tailBudget - pickedDialogs.length;
  const pickedFooters = remaining > 0 ? footerIndices.slice(-remaining) : [];
  const pinnedSet = new Set<number>([...pickedDialogs, ...pickedFooters]);
  let headCount = limit - pinnedSet.size;
  const sorted = [...pinnedSet].sort((a, b) => a - b);
  for (const idx of sorted) {
    if (idx <= headCount) {
      pinnedSet.delete(idx);
      headCount++;
    } else {
      break;
    }
  }
  if (pinnedSet.size === 0) {
    return { page: out.slice(0, limit), nextOffset: limit };
  }
  const tailIndices = sorted.filter((i) => pinnedSet.has(i));
  const page = [...out.slice(0, headCount), ...tailIndices.map((i) => out[i]!)];
  const omittedBeforeTail = out.length - page.length;
  return {
    page,
    nextOffset: headCount,
    pinnedTailStart: headCount,
    omittedBeforeTail,
  };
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

const SELECTED_PROPAGATION_STOP_TAGS = new Set([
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

function matchesSelectedClass(classAttr: string, pattern: RegExp | false | undefined): boolean {
  if (pattern === false) return false;
  const trimmed = classAttr.trim();
  if (!trimmed) return false;
  if (pattern instanceof RegExp) {
    const safe =
      pattern.global || pattern.sticky
        ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
        : pattern;
    if (safe.test(trimmed)) return true;
    return trimmed.split(/\s+/).some((tok) => tok.length > 0 && safe.test(tok));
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

export function extractDocumentLayout(
  parsed: ReturnType<typeof parseDOMSnapshot> | undefined,
  document: ReturnType<ReturnType<typeof parseDOMSnapshot>['documentByFrameId']>,
  origin: { x: number; y: number },
  scroll?: { x: number; y: number },
  selectedClassPattern?: RegExp | false,
): {
  boxes: Map<number, Box>;
  snapshotInputTypes?: Map<number, string | null>;
  snapshotPlaceholders?: Map<number, string>;
  snapshotTags?: Map<number, string>;
  snapshotFrameIds?: Map<number, string>;
  clickableNodes?: Set<number>;
  pointerCursorNodes?: Set<number>;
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
  const editableNodes = new Set<number>();
  const selectedNodes = selectedClassPattern !== false ? new Set<number>() : undefined;
  const nonElementNodes = new Set<number>();
  const contentDocIdx = document.raw.nodes.contentDocumentIndex;
  const contentDocMap =
    contentDocIdx && Array.isArray(contentDocIdx.index) && Array.isArray(contentDocIdx.value)
      ? new Map(contentDocIdx.index.map((nodeIdx, i) => [nodeIdx, contentDocIdx.value[i]!]))
      : undefined;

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
    if (contentDocMap && parsed) {
      const childDocIdx = contentDocMap.get(node.nodeIndex);
      if (childDocIdx !== undefined) {
        const childDoc = parsed.documents[childDocIdx];
        if (childDoc?.frameId) snapshotFrameIds.set(id, childDoc.frameId);
      }
    }
    const ce = node.attribute('contenteditable');
    if (ce !== undefined && ce.toLowerCase() !== 'false') {
      editableNodes.add(id);
    }
    if (ROOT_OR_NON_INTERACTIVE_TAGS.has(tag)) continue;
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
    if (selectedNodes && hasDomSelectedSignal(node, selectedClassPattern)) {
      selectedNodes.add(id);
      if (!isPointer && !isDomClick && !NATIVE_INTERACTIVE_TAGS.has(tag)) {
        let ancestor = node.parent;
        for (let hops = 0; hops < 3 && ancestor; hops++, ancestor = ancestor.parent) {
          const aTag = ancestor.tag;
          if (ROOT_OR_NON_INTERACTIVE_TAGS.has(aTag) || SELECTED_PROPAGATION_STOP_TAGS.has(aTag)) {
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
  return {
    boxes,
    snapshotInputTypes,
    ...(snapshotPlaceholders.size ? { snapshotPlaceholders } : {}),
    ...(snapshotTags.size ? { snapshotTags } : {}),
    ...(snapshotFrameIds.size ? { snapshotFrameIds } : {}),
    ...(clickableNodes.size ? { clickableNodes } : {}),
    ...(pointerCursorNodes.size ? { pointerCursorNodes } : {}),
    ...(editableNodes.size ? { editableNodes } : {}),
    ...(selectedNodes?.size ? { selectedNodes } : {}),
    ...(nonElementNodes.size ? { nonElementNodes } : {}),
  };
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

async function frameOrigin(
  frame: Frame,
  step: () => WaitOptions,
): Promise<{ x: number; y: number }> {
  let x = 0,
    y = 0;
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

export async function hitsFrameOwners(
  frame: Frame,
  point: { x: number; y: number },
  step: () => WaitOptions,
) {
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

type ViewportWidthMetrics = {
  cssVisualViewport?: { clientWidth: number };
  cssLayoutViewport?: { clientWidth: number };
  layoutViewport?: { clientWidth: number };
};

/** @internal Derives physical-pixels-per-CSS-pixel scale from `Page.getLayoutMetrics`. */
export function deviceScaleFactorFromMetrics(
  metrics: ViewportWidthMetrics | undefined,
  preferVisual = false,
): number {
  const cssW = preferVisual
    ? (metrics?.cssVisualViewport?.clientWidth ?? metrics?.cssLayoutViewport?.clientWidth)
    : metrics?.cssLayoutViewport?.clientWidth;
  const rawW = metrics?.layoutViewport?.clientWidth;
  return cssW && rawW && cssW > 0 && rawW > 0 && Number.isFinite(rawW / cssW) ? rawW / cssW : 1;
}

/** @internal Returns a screenshot scale factor capping width to `maxWidth` physical pixels, or undefined when already within budget. */
export function scaleForMaxWidth(
  cssWidth: number,
  metricsOrDpr: ViewportWidthMetrics | number | undefined,
  maxWidth: number,
  preferVisual = false,
): number | undefined {
  const dpr =
    typeof metricsOrDpr === 'number'
      ? metricsOrDpr
      : deviceScaleFactorFromMetrics(metricsOrDpr, preferVisual);
  const naturalWidth = cssWidth * dpr;
  return cssWidth > 0 && naturalWidth > maxWidth ? maxWidth / naturalWidth : undefined;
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

const quote = (text: string) => JSON.stringify(text);
const round = (value: number) => Math.round(value);

function formatNodeLine(
  prefix: string,
  node: SnapshotNode,
  options?: { showBox?: boolean; includeUrl?: boolean; suffix?: string },
): string {
  let line = `${prefix} ${node.role || 'node'}`;
  if (node.name) line += ` ${quote(node.name)}`;
  if (node.ref) line += ` [${node.ref}]`;
  if (node.childFrameId) line += ` [frame=${node.childFrameId}]`;
  if (node.childFrame) {
    if (
      !(options?.showBox && node.box) &&
      node.childFrame.width !== undefined &&
      node.childFrame.height !== undefined
    ) {
      line += ` ${round(node.childFrame.width)}x${round(node.childFrame.height)}`;
    }
    if (node.childFrame.name) line += ` frameName=${quote(node.childFrame.name)}`;
    if (node.childFrame.url) line += ` ${node.childFrame.url}`;
    if (node.childFrame.loading) line += ' loading';
  }
  if (options?.showBox && node.box) {
    const { x, y, width, height } = node.box;
    line += ` @${round(x)},${round(y)} ${round(width)}x${round(height)}`;
  }
  if (node.offscreen) line += ' offscreen';
  for (const [name, value] of Object.entries(node.states))
    if (value === true || value === 'true') line += ` ${name}`;
    else if (value !== false && value !== 'false' && value !== undefined && value !== '')
      line += ` ${name}=${String(value)}`;
  if (node.value !== undefined) line += ` value=${quote(node.value)}`;
  else if (node.placeholder) line += ` placeholder=${quote(node.placeholder)}`;
  if (node.description) line += ` desc=${quote(node.description)}`;
  if (options?.includeUrl && node.url) line += ` url=${node.url}`;
  if (options?.suffix) line += ` (${options.suffix})`;
  return line;
}

function formatScrollSummary(
  viewport: { width: number; height: number } | null | undefined,
  scroll: SnapshotScroll | null | undefined,
): string {
  if (!viewport || !scroll) return '';
  const maxY = Math.max(0, scroll.height - viewport.height);
  const maxX = Math.max(0, scroll.width - viewport.width);
  const hasY = maxY > 0 || scroll.y > 0;
  const hasX = maxX > 0 || scroll.x > 0;
  if (!hasY && !hasX) return '';
  const parts: string[] = [];
  if (hasY) {
    const pct = maxY > 0 ? Math.min(100, Math.max(0, Math.round((scroll.y / maxY) * 100))) : 100;
    parts.push(`y=${round(scroll.y)}/${round(scroll.height)} (${pct}%)`);
  }
  if (hasX) parts.push(`x=${round(scroll.x)}/${round(scroll.width)}`);
  return ` | Scroll ${parts.join(' ')}`;
}

function formatActiveDialogLine(dialog: SnapshotLandmark): string {
  const name = dialog.name ? ` ${quote(dialog.name)}` : '';
  const ref = dialog.ref
    ? ` [${dialog.ref}] (snapshot with root=${quote(dialog.ref)} to scope)`
    : '';
  return `Active dialog: ${dialog.role}${name}${ref}`;
}

function continuationLine(
  nextOffset: number,
  pageSize: number,
  total: number,
  capped = false,
): string {
  // Pinned rows can only occur on page zero and do not advance the contiguous offset.
  const pinned = pageSize > nextOffset ? ` (+${pageSize - nextOffset} pinned)` : '';
  return `[${nextOffset} of ${total}${capped ? '+' : ''} nodes${pinned}; continue with offset=${nextOffset}]`;
}

function compressFrameIds(ids: readonly string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < ids.length) {
    const id = ids[i]!;
    const match = /^f(\d+)$/.exec(id);
    if (!match) {
      out.push(id);
      i++;
      continue;
    }
    const start = Number(match[1]);
    let end = start;
    let j = i + 1;
    while (j < ids.length) {
      const next = /^f(\d+)$/.exec(ids[j]!);
      if (!next || Number(next[1]) !== end + 1) break;
      end++;
      j++;
    }
    const span = end - start + 1;
    if (span >= 3) {
      out.push(`f${start}-f${end}`);
    } else {
      for (let k = i; k < j; k++) out.push(ids[k]!);
    }
    i = j;
  }
  return out.join(',');
}

function formatOtherFrames(others: readonly { frameId: string; url: string }[]): string {
  const nonBlank: string[] = [];
  const blankIds: string[] = [];
  for (const frame of others) {
    if (!frame.url || frame.url === 'about:blank') {
      blankIds.push(frame.frameId);
    } else {
      nonBlank.push(`${frame.frameId} ${frame.url}`);
    }
  }
  if (blankIds.length === 1) {
    nonBlank.push(`${blankIds[0]} about:blank`);
  } else if (blankIds.length >= 2) {
    nonBlank.push(`about:blank × ${blankIds.length} [${compressFrameIds(blankIds)}]`);
  }
  return `Other frames (snapshot with frameId): ${nonBlank.join('; ')}`;
}

/** Indented, model-friendly rendering of a snapshot, one node per line. */
export function renderSnapshot(snapshot: Snapshot): string {
  const title = snapshot.title ? ` (${quote(snapshot.title)})` : '';
  const snapTag = snapshot.snapshotId ? ` [${snapshot.snapshotId}]` : '';
  const lines = [
    `Tab ${snapshot.tabId} frame ${snapshot.frameId}${snapTag}: ${snapshot.url}${title}`,
  ];
  if (snapshot.sinceExpired) {
    lines.push(
      'Note: requested "since" snapshot baseline expired or mismatched; returning full snapshot.',
    );
  }
  if (snapshot.viewport) {
    lines.push(
      `Viewport ${round(snapshot.viewport.width)}x${round(snapshot.viewport.height)}${formatScrollSummary(snapshot.viewport, snapshot.scroll)}`,
    );
  }
  if (snapshot.dialog)
    lines.push(`Dialog open (${snapshot.dialog.type}): ${quote(snapshot.dialog.message)}`);
  if (snapshot.activeDialog) lines.push(formatActiveDialogLine(snapshot.activeDialog));
  const showBoxes = snapshot.includeBoxes !== false;
  for (let i = 0; i < snapshot.nodes.length; i++) {
    if (
      snapshot.pinnedTailStart !== undefined &&
      snapshot.omittedBeforeTail &&
      i === snapshot.pinnedTailStart
    ) {
      lines.push(
        `  [...${snapshot.omittedBeforeTail} total omitted nodes; pinned dialog/footer below — continue with offset=${snapshot.nextOffset}]`,
      );
    }
    const node = snapshot.nodes[i]!;
    lines.push(
      formatNodeLine(`${'  '.repeat(Math.min(node.depth, 40))}-`, node, {
        showBox: showBoxes,
        includeUrl: true,
      }),
    );
  }
  const others = snapshot.frames.filter((f) => f.frameId !== snapshot.frameId);
  if (snapshot.landmarks?.length && !snapshot.offset) {
    const parts = snapshot.landmarks.map((lm) => {
      const name = lm.name ? ` ${quote(lm.name)}` : '';
      const ref = lm.ref ? ` [${lm.ref}]` : '';
      const off = lm.offscreen ? ' offscreen' : '';
      return `${lm.role}${name}${ref}${off}`;
    });
    lines.push(`Landmarks: ${parts.join('; ')}`);
  }
  if (others.length && !snapshot.offset) lines.push(formatOtherFrames(others));
  if (snapshot.nextOffset !== null)
    lines.push(
      continuationLine(
        snapshot.nextOffset,
        snapshot.nodes.length,
        snapshot.totalNodes,
        snapshot.capped,
      ),
    );
  if (snapshot.totalNodes > 0 && snapshot.offset >= snapshot.totalNodes)
    lines.push(
      `[offset=${snapshot.offset} is outside the ${snapshot.totalNodes} available nodes; retry with offset=0]`,
    );
  if (snapshot.nextOffset === null && snapshot.capped)
    lines.push(
      `[Stopped at the limit of ${snapshot.totalNodes} nodes; snapshot a root element or another frame for the rest]`,
    );
  return lines.join('\n');
}

function nodeKey(node: SnapshotNode, unreffedCounts: Map<string, number>): string {
  if (node.ref) return `ref:${node.ref}`;
  const sig = `${node.role}|${node.name}|${node.depth}`;
  const seq = (unreffedCounts.get(sig) ?? 0) + 1;
  unreffedCounts.set(sig, seq);
  return `anon:${sig}#${seq}`;
}

/** Computes a structural delta between two snapshots of the same document generation. */
export function diffSnapshots(
  prev: Snapshot,
  next: Snapshot,
  options?: { includeViewportChurn?: boolean },
): SnapshotDiff {
  const includeViewportChurn = options?.includeViewportChurn === true;
  const prevCounts = new Map<string, number>();
  const prevByKey = new Map<string, SnapshotNode>();
  const prevOrder = new Map<string, number>();
  for (let i = 0; i < prev.nodes.length; i++) {
    const node = prev.nodes[i]!;
    const key = nodeKey(node, prevCounts);
    prevByKey.set(key, node);
    prevOrder.set(key, i);
  }

  const nextCounts = new Map<string, number>();
  const seenKeys = new Set<string>();
  const added: SnapshotNode[] = [];
  const changed: Array<{ node: SnapshotNode; changes: string[] }> = [];
  let unchangedCount = 0;
  let lastCommonPrevIdx = -1;
  let reordered = false;

  for (const node of next.nodes) {
    const key = nodeKey(node, nextCounts);
    seenKeys.add(key);
    const old = prevByKey.get(key);
    if (!old) {
      added.push(node);
      continue;
    }
    const prevIdx = prevOrder.get(key)!;
    if (prevIdx < lastCommonPrevIdx) reordered = true;
    else lastCommonPrevIdx = prevIdx;
    const changes: string[] = [];
    if (old.role !== node.role) changes.push(`role:${old.role}->${node.role}`);
    if (old.depth !== node.depth) changes.push(`depth:${old.depth}->${node.depth}`);
    if (old.childFrameId !== node.childFrameId) changes.push('frame');
    if (old.childFrame?.url !== node.childFrame?.url) changes.push('frame-url');
    if (old.childFrame?.name !== node.childFrame?.name) changes.push('frame-name');
    if (Boolean(old.childFrame?.loading) !== Boolean(node.childFrame?.loading))
      changes.push('frame-loading');
    if (old.name !== node.name) changes.push(`name:${quote(old.name)}->${quote(node.name)}`);
    if (old.value !== node.value)
      changes.push(`value:${quote(old.value ?? '')}->${quote(node.value ?? '')}`);
    if (old.placeholder !== node.placeholder) changes.push('placeholder');
    if (old.description !== node.description) changes.push('description');
    if (old.url !== node.url) changes.push('url');
    if (includeViewportChurn && Boolean(old.offscreen) !== Boolean(node.offscreen))
      changes.push(node.offscreen ? 'offscreen' : 'in-viewport');
    const oldStates = old.states ?? {};
    const nextStates = node.states ?? {};
    const allStates = new Set([...Object.keys(oldStates), ...Object.keys(nextStates)]);
    for (const s of allStates) {
      if (oldStates[s] !== nextStates[s]) changes.push(`state:${s}`);
    }
    if (changes.length) changed.push({ node, changes });
    else unchangedCount++;
  }

  const removed: Array<{ ref: string | null; role: string; name: string }> = [];
  for (const [key, old] of prevByKey) {
    if (!seenKeys.has(key)) removed.push({ ref: old.ref, role: old.role, name: old.name });
  }

  return {
    ...(next.snapshotId ? { snapshotId: next.snapshotId } : {}),
    ...(prev.snapshotId ? { baselineSnapshotId: prev.snapshotId } : {}),
    tabId: next.tabId,
    frameId: next.frameId,
    url: next.url,
    ...(next.title ? { title: next.title } : {}),
    generation: next.generation,
    dialog: next.dialog,
    ...(next.activeDialog ? { activeDialog: next.activeDialog } : {}),
    viewport: next.viewport,
    ...(next.scroll !== undefined ? { scroll: next.scroll } : {}),
    baselineNodes: prev.nodes.length,
    currentNodes: next.nodes.length,
    unchangedCount,
    totalNodes: next.totalNodes,
    ...(next.capped ? { capped: true } : {}),
    truncated: next.truncated,
    nextOffset: next.nextOffset,
    ...(reordered ? { reordered: true } : {}),
    added,
    changed,
    removed,
  };
}

function renderDiffNodeLine(prefix: '+' | '~', node: SnapshotNode, suffix = ''): string {
  return formatNodeLine(`  ${prefix}`, node, suffix ? { suffix } : undefined);
}

/** Compact model-friendly rendering of an incremental snapshot diff. */
export function renderSnapshotDiff(diff: SnapshotDiff): string {
  const title = diff.title ? ` (${quote(diff.title)})` : '';
  const snapTag = diff.snapshotId
    ? ` [${diff.baselineSnapshotId ? `${diff.baselineSnapshotId}->` : ''}${diff.snapshotId}]`
    : '';
  const reorderedTag = diff.reordered ? ', reordered' : '';
  const lines = [
    `Tab ${diff.tabId} frame ${diff.frameId}${snapTag} diff: ${diff.url}${title}`,
    `Summary: +${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed, =${diff.unchangedCount} unchanged${reorderedTag}${formatScrollSummary(diff.viewport, diff.scroll)}`,
  ];
  if (diff.dialog) lines.push(`Dialog open (${diff.dialog.type}): ${quote(diff.dialog.message)}`);
  if (diff.activeDialog) lines.push(formatActiveDialogLine(diff.activeDialog));
  for (const node of diff.added) lines.push(renderDiffNodeLine('+', node));
  for (const { node, changes } of diff.changed)
    lines.push(renderDiffNodeLine('~', node, changes.join(', ')));
  const maxRemoved = 50;
  for (const rem of diff.removed.slice(0, maxRemoved)) {
    const name = rem.name ? ` ${quote(rem.name)}` : '';
    const ref = rem.ref ? ` [${rem.ref}]` : '';
    lines.push(`  - ${rem.role || 'node'}${name}${ref}`);
  }
  if (diff.removed.length > maxRemoved)
    lines.push(`  [...${diff.removed.length - maxRemoved} more removed nodes]`);
  if (diff.nextOffset !== undefined && diff.nextOffset !== null)
    lines.push(
      continuationLine(
        diff.nextOffset,
        diff.currentNodes,
        diff.totalNodes ?? diff.currentNodes,
        diff.capped,
      ),
    );
  else if (diff.truncated)
    lines.push(
      `[Truncated at ${diff.currentNodes} of ${diff.totalNodes ?? diff.currentNodes} nodes; snapshot a root element or another frame for the rest]`,
    );
  return lines.join('\n');
}
