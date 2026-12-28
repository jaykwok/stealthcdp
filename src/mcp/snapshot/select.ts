import type { Protocol } from 'devtools-protocol';
import { normalizeText } from '../../utils.ts';
import type { Box, SelectedAXNode, SelectNodesOptions, SnapshotRoleRoot } from './types.ts';

type AXNode = Protocol.Accessibility.AXNode;

const ROLE_ROOT_ALIASES: Record<string, readonly string[]> = {
  option: ['option', 'menulistoption', 'listboxoption'],
  combobox: ['combobox', 'popupbutton'],
};

function matchesRoleRootName(nodeRole: string, targetRole: string): boolean {
  if (nodeRole === targetRole) return true;
  const aliases = ROLE_ROOT_ALIASES[targetRole];
  return aliases ? aliases.includes(nodeRole) : false;
}

/**
 * Resolves a unique non-ignored AX node matching `{ role, name?, exact? }` directly from an
 * already-captured `Accessibility.getFullAXTree` (zero extra CDP round-trips).
 */
export function findUniqueRoleRootNode(
  nodes: readonly AXNode[],
  spec: SnapshotRoleRoot,
):
  | { status: 'found'; node: AXNode }
  | { status: 'missing' }
  | { status: 'ambiguous'; count: number } {
  const targetRole = spec.role.trim().toLowerCase();
  const targetName = spec.name !== undefined ? normalizeText(spec.name) : undefined;
  const targetNameLower = targetName?.toLowerCase();
  let matched: AXNode | undefined;
  let count = 0;
  for (const node of nodes) {
    if (node.ignored) continue;
    const role = String(node.role?.value ?? '').toLowerCase();
    if (!role || !matchesRoleRootName(role, targetRole)) continue;
    if (targetName !== undefined) {
      const nodeName = normalizeText(String(node.name?.value ?? ''));
      if (spec.exact === true) {
        if (nodeName !== targetName) continue;
      } else if (!nodeName.toLowerCase().includes(targetNameLower!)) {
        continue;
      }
    }
    count++;
    if (count === 1) matched = node;
  }
  if (count === 0) return { status: 'missing' };
  if (count > 1) return { status: 'ambiguous', count };
  return { status: 'found', node: matched! };
}

const SELECTABLE_NATIVE_ROLES = new Set([
  'button',
  'tab',
  'option',
  'menuitem',
  'treeitem',
  'ListBoxOption',
  'MenuListOption',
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
const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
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

function isHiddenIgnored(node: AXNode): boolean {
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

export function selectNodes(
  nodes: AXNode[],
  options: SelectNodesOptions,
): { selected: SelectedAXNode[]; capped: boolean; rootFound: boolean } {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const starts =
    options.rootNodeId !== undefined
      ? nodes.filter((n) => n.nodeId === options.rootNodeId).slice(0, 1)
      : options.root !== undefined
        ? nodes.filter((n) => n.backendDOMNodeId === options.root).slice(0, 1)
        : nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const toRoleSet = (
    input: readonly string[] | ReadonlySet<string> | undefined,
  ): ReadonlySet<string> | undefined => {
    if (!input) return undefined;
    if (input instanceof Set) return input.size > 0 ? input : undefined;
    if (!Array.isArray(input) || input.length === 0) return undefined;
    const set = new Set<string>();
    for (const r of input) {
      const normalized = r.trim().toLowerCase();
      if (normalized) set.add(normalized);
    }
    return set.size > 0 ? set : undefined;
  };
  const includeRoleSet = toRoleSet(options.roles);
  const excludeRoleSet = toRoleSet(options.excludeRoles);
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
  const isReadonlyPicker = (node: AXNode, role: string): boolean => {
    if (axProperty(node, 'disabled') === true) return false;
    const popup = axProperty(node, 'hasPopup');
    if (
      role === 'combobox' ||
      (popup && popup !== 'false') ||
      axProperty(node, 'expanded') !== undefined
    )
      return true;
    return (
      (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') &&
      (isPointerCandidate(node) || isHintCandidate(node, hints?.wrappedPickerInputs))
    );
  };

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
      break;
    }
    seen.add(node.nodeId);
    const role = String(node.role?.value ?? '');
    const roleLower = role.toLowerCase();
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
        isDialogText &&
        dialogId &&
        !controlInteractive &&
        !focusableInteractive &&
        !promotedClickable
      ) {
        // Count dialog text only if not filtered out below.
      }
    }
    if (include) {
      if (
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
        axProperty(node, 'readonly') === true &&
        !isReadonlyPicker(node, role)
      ) {
        include = false;
      }
      if (include && includeRoleSet && !includeRoleSet.has(roleLower)) {
        include = false;
      }
      if (include && excludeRoleSet && excludeRoleSet.has(roleLower)) {
        include = false;
      }
      if (include && options.interactiveOnly) {
        const isTextLike =
          (role === 'StaticText' && Boolean(rawName.trim())) ||
          (isFoldedMath && Boolean(effectiveName));
        if (
          dialogId &&
          isTextLike &&
          !controlInteractive &&
          !focusableInteractive &&
          !promotedClickable
        ) {
          dialogTextCounts.set(dialogId, (dialogTextCounts.get(dialogId) ?? 0) + 1);
          totalDialogTextCount++;
        }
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
      (include && promotedClickable && Boolean(syntheticName) && !truncatedNames.has(node.nodeId));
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

const MODAL_SKIP_VALUE_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'listbox',
  'option',
]);
const MAX_MODAL_SUMMARY_NODES = 500;
const MAX_MODAL_SUMMARY_TEXT = 500;
const MAX_MODAL_SUMMARY_BUTTONS = 12;

/**
 * Bounded in-memory extraction of compact modal body text and button nodes from the same AX tree
 * capture used by `probeActiveModal` (never reads input values or issues extra CDP requests).
 */
export function extractActiveModalDetails(
  nodesById: ReadonlyMap<string, AXNode>,
  root: AXNode,
): {
  text?: string;
  buttons: Array<{ node: AXNode; name: string; focused: boolean; disabled: boolean }>;
} {
  const rootName = normalizeText(String(root.name?.value ?? ''));
  const seen = new Set<string>();
  const stack: AXNode[] = [root];
  const textParts: string[] = [];
  const buttons: Array<{ node: AXNode; name: string; focused: boolean; disabled: boolean }> = [];
  let visited = 0;
  let textLen = 0;

  while (stack.length > 0 && visited < MAX_MODAL_SUMMARY_NODES) {
    const cur = stack.pop()!;
    if (seen.has(cur.nodeId)) continue;
    seen.add(cur.nodeId);
    if (isHiddenIgnored(cur)) continue;
    visited++;

    const role = String(cur.role?.value ?? '');
    if (!cur.ignored) {
      if (MODAL_SKIP_VALUE_ROLES.has(role)) continue;
      if (role === 'button') {
        if (buttons.length < MAX_MODAL_SUMMARY_BUTTONS) {
          buttons.push({
            node: cur,
            name: normalizeText(String(cur.name?.value ?? '')).slice(0, 200),
            focused: axProperty(cur, 'focused') === true,
            disabled: axProperty(cur, 'disabled') === true,
          });
        }
        continue;
      }
      if (role === 'StaticText' && textLen <= MAX_MODAL_SUMMARY_TEXT) {
        const piece = normalizeText(String(cur.name?.value ?? ''));
        if (piece && !(textParts.length === 0 && rootName && piece === rootName)) {
          textParts.push(piece);
          textLen += piece.length + (textParts.length > 1 ? 1 : 0);
        }
      }
    }

    const children = cur.childIds ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = nodesById.get(children[i]!);
      if (child && !seen.has(child.nodeId)) stack.push(child);
    }
  }

  let rawText = normalizeText(textParts.join(' '));
  if (!rawText) {
    const rootDesc = normalizeText(String(root.description?.value ?? ''));
    if (rootDesc && rootDesc !== rootName) rawText = rootDesc;
  }
  const text =
    rawText.length > MAX_MODAL_SUMMARY_TEXT
      ? `${rawText.slice(0, MAX_MODAL_SUMMARY_TEXT - 1).trimEnd()}…`
      : rawText || undefined;
  return { ...(text ? { text } : {}), buttons };
}
