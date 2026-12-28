import { normalizeText } from '../../utils.ts';
import { axProperty, DIALOG_ROLES, isHiddenIgnored, type AXNode } from './ax-utils.ts';
import { foldMathText, MATH_ROOT_ROLES, tightenDelimiters } from './math.ts';
import type { SelectedAXNode, SelectNodesOptions, SnapshotRoleRoot } from './types.ts';

export { axProperty } from './ax-utils.ts';

const ROLE_ROOT_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ['option', ['option', 'menulistoption', 'listboxoption']],
  ['combobox', ['combobox', 'popupbutton']],
]);

function matchesRoleRootName(nodeRole: string, targetRole: string): boolean {
  if (nodeRole === targetRole) return true;
  const aliases = ROLE_ROOT_ALIASES.get(targetRole);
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
