import { normalizeText } from '../../utils.ts';
import { axProperty, DIALOG_ROLES, isHiddenIgnored, type AXNode } from './ax-utils.ts';
import type { Box } from './types.ts';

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
