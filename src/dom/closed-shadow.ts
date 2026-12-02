import type { Protocol } from 'devtools-protocol';
import { positiveInt } from '../utils.ts';

/** One discovered author shadow root inside a single frame (never user-agent shadow DOM). */
export interface ClosedShadowRootEntry {
  readonly hostBackendNodeId: Protocol.DOM.BackendNodeId;
  readonly shadowRootBackendNodeId: Protocol.DOM.BackendNodeId;
  readonly shadowRootType: 'closed' | 'open';
  readonly hostTag: string;
  readonly parentShadowRootBackendNodeId?: Protocol.DOM.BackendNodeId;
  readonly depth: number;
}

/** Frame-scoped shadow root discovery result returned by `IsolatedWorld.discoverClosedShadowRoots()`. */
export interface ClosedShadowDiscovery {
  readonly frameId: string;
  readonly entries: readonly ClosedShadowRootEntry[];
}

/**
 * Live read-only closed Shadow DOM lookup passed as the first argument to
 * `IsolatedWorld.withClosedShadowRoots()` callbacks. Never writes to `globalThis` and works
 * identically across `'strict'`, `'guard'` and `'none'` verification modes.
 */
export interface BrowserClosedShadowLookup {
  /** Discovered shadow roots resolved in this isolated world, in document order. */
  readonly roots: readonly ShadowRoot[];
  /** Read-only `WeakMap` mapping each discovered host `Element` to its `ShadowRoot`. */
  readonly hosts: WeakMap<Element, ShadowRoot>;
  /**
   * Read-only `WeakMap` mapping each slotted node (`Element` or `Text`) to its immediate assigned
   * `<slot>` across discovered closed shadow roots (built via non-flattened `slot.assignedNodes()`
   * so nested `<slot>` chains preserve every intermediate slot).
   */
  readonly slots: WeakMap<Node, HTMLSlotElement>;
  /** Returns `el.shadowRoot ?? hosts.get(el) ?? null` (open or closed). */
  shadowRootOf(el: Element | null | undefined): ShadowRoot | null;
  /** Returns `node.assignedSlot ?? slots.get(node) ?? null` (open or closed). */
  assignedSlotOf(node: Node | null | undefined): HTMLSlotElement | null;
  /** Flat-tree composed parent: `assignedSlotOf(node) ?? node.parentNode ?? node.host ?? null`. */
  composedParent(node: Node | null | undefined): Node | null;
  /** True when `target` is `ancestor` or a flat-tree descendant of `ancestor`. */
  isInComposedTree(target: Node | null | undefined, ancestor: Node | null | undefined): boolean;
}

/**
 * @internal Walks a single frame's `DOM.describeNode({ depth: -1, pierce: true })` tree without
 * crossing into `contentDocument` (child iframes belong to separate frames/execution contexts).
 * Always descends into open shadow roots so closed shadow roots nested inside open ones are found.
 */
export function collectShadowRootEntries(
  root: Protocol.DOM.Node | undefined,
  includeOpen = false,
): ClosedShadowRootEntry[] {
  if (!root) return [];
  const entries: ClosedShadowRootEntry[] = [];
  type StackFrame =
    | {
        readonly kind: 'node';
        readonly node: Protocol.DOM.Node;
        readonly parentShadowRoot: Protocol.DOM.BackendNodeId | undefined;
        readonly depth: number;
      }
    | {
        readonly kind: 'shadow';
        readonly hostId: Protocol.DOM.BackendNodeId;
        readonly hostTag: string;
        readonly shadow: Protocol.DOM.Node;
        readonly parentShadowRoot: Protocol.DOM.BackendNodeId | undefined;
        readonly depth: number;
      };
  const stack: StackFrame[] = [{ kind: 'node', node: root, parentShadowRoot: undefined, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'shadow') {
      const { hostId, hostTag, shadow, parentShadowRoot, depth } = frame;
      const type =
        shadow.shadowRootType === 'closed'
          ? 'closed'
          : shadow.shadowRootType === 'open'
            ? 'open'
            : undefined;
      if (type && (type === 'closed' || includeOpen) && hostId > 0 && shadow.backendNodeId > 0) {
        entries.push({
          hostBackendNodeId: hostId,
          shadowRootBackendNodeId: shadow.backendNodeId,
          shadowRootType: type,
          hostTag,
          ...(parentShadowRoot !== undefined
            ? { parentShadowRootBackendNodeId: parentShadowRoot }
            : {}),
          depth,
        });
      }
      const shadowChildren = shadow.children;
      if (shadowChildren?.length) {
        const nextParent = shadow.backendNodeId > 0 ? shadow.backendNodeId : parentShadowRoot;
        for (let i = shadowChildren.length - 1; i >= 0; i--) {
          stack.push({
            kind: 'node',
            node: shadowChildren[i]!,
            parentShadowRoot: nextParent,
            depth: depth + 1,
          });
        }
      }
      continue;
    }
    const { node, parentShadowRoot, depth } = frame;
    const children = node.children;
    if (children?.length) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ kind: 'node', node: children[i]!, parentShadowRoot, depth });
      }
    }
    const shadowRoots = node.shadowRoots;
    if (shadowRoots?.length) {
      const hostId = node.backendNodeId;
      const hostTag = (node.localName || node.nodeName || '').toLowerCase();
      for (let i = shadowRoots.length - 1; i >= 0; i--) {
        const shadow = shadowRoots[i]!;
        if (shadow.shadowRootType === 'user-agent') continue;
        stack.push({ kind: 'shadow', hostId, hostTag, shadow, parentShadowRoot, depth });
      }
    }
  }
  return entries;
}

/**
 * @internal Validates a pre-discovered `ClosedShadowDiscovery` or `ClosedShadowRootEntry` array
 * and returns its entries. When `expectedFrameId` is provided and `discovered` carries a
 * `frameId`, throws `TypeError` on a cross-frame mismatch.
 */
export function normalizeDiscoveredShadowRoots(
  discovered: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[],
  expectedFrameId?: string,
): readonly ClosedShadowRootEntry[] {
  let list: readonly ClosedShadowRootEntry[] | undefined;
  let frameId: string | undefined;
  if (Array.isArray(discovered)) {
    list = discovered;
  } else if (
    discovered &&
    typeof discovered === 'object' &&
    'entries' in discovered &&
    Array.isArray(discovered.entries)
  ) {
    const discovery = discovered as ClosedShadowDiscovery;
    list = discovery.entries;
    if (typeof discovery.frameId === 'string' && discovery.frameId) frameId = discovery.frameId;
  }
  if (!list)
    throw new TypeError(
      'discovered must be a ClosedShadowDiscovery or ClosedShadowRootEntry array',
    );
  if (expectedFrameId && frameId && frameId !== expectedFrameId)
    throw new TypeError(
      `discovered.frameId (${frameId}) does not match target frameId (${expectedFrameId})`,
    );
  for (const item of list) {
    if (!item || typeof item !== 'object')
      throw new TypeError('discovered entries must be objects');
    positiveInt(item.shadowRootBackendNodeId, 'shadowRootBackendNodeId');
  }
  return list;
}

/**
 * @internal Browser-side snippet that builds a frozen `BrowserClosedShadowLookup` from resolved
 * `ShadowRoot` arguments starting at `startIndex` of `__scdp_a`.
 */
export const BUILD_CLOSED_SHADOW_LOOKUP_BODY = `
const __scdp_roots = [];
const __scdp_hosts = new WeakMap();
const __scdp_slots = new WeakMap();
for (let __scdp_i = __scdp_start; __scdp_i < __scdp_a.length; __scdp_i++) {
  const __scdp_sr = __scdp_a[__scdp_i];
  if (!__scdp_sr || __scdp_sr.nodeType !== 11) continue;
  __scdp_roots.push(__scdp_sr);
  if (__scdp_sr.host) __scdp_hosts.set(__scdp_sr.host, __scdp_sr);
  if (typeof __scdp_sr.querySelectorAll === 'function') {
    const __scdp_slotList = __scdp_sr.querySelectorAll('slot');
    for (let __scdp_j = 0; __scdp_j < __scdp_slotList.length; __scdp_j++) {
      const __scdp_slot = __scdp_slotList[__scdp_j];
      if (typeof __scdp_slot.assignedNodes === 'function') {
        const __scdp_assigned = __scdp_slot.assignedNodes();
        for (let __scdp_k = 0; __scdp_k < __scdp_assigned.length; __scdp_k++) {
          __scdp_slots.set(__scdp_assigned[__scdp_k], __scdp_slot);
        }
      }
    }
  }
}
const __scdp_shadowRootOf = (el) => (el ? (el.shadowRoot ?? __scdp_hosts.get(el) ?? null) : null);
const __scdp_assignedSlotOf = (node) => (node ? (node.assignedSlot ?? __scdp_slots.get(node) ?? null) : null);
const __scdp_composedParent = (node) => {
  if (!node) return null;
  const __scdp_slot = __scdp_assignedSlotOf(node);
  if (__scdp_slot) return __scdp_slot;
  const __scdp_parent = node.parentNode;
  if (__scdp_parent) {
    if (__scdp_parent.nodeType === 1) {
      if (__scdp_shadowRootOf(__scdp_parent)) return null;
      if (
        (__scdp_parent.tagName || '').toLowerCase() === 'slot' &&
        typeof __scdp_parent.assignedNodes === 'function' &&
        __scdp_parent.assignedNodes().length > 0
      )
        return null;
    }
    return __scdp_parent;
  }
  return node.host ?? null;
};
const __scdp_isInComposedTree = (target, ancestor) => {
  if (!target || !ancestor) return false;
  for (let __scdp_n = target; __scdp_n; __scdp_n = __scdp_composedParent(__scdp_n)) {
    if (__scdp_n === ancestor) return true;
  }
  return false;
};
const __scdp_lookup = Object.freeze({
  roots: Object.freeze(__scdp_roots),
  hosts: __scdp_hosts,
  slots: __scdp_slots,
  shadowRootOf: __scdp_shadowRootOf,
  assignedSlotOf: __scdp_assignedSlotOf,
  composedParent: __scdp_composedParent,
  isInComposedTree: __scdp_isInComposedTree,
});
`;
