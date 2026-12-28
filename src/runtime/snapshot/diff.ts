import type { Snapshot, SnapshotDiff, SnapshotNode } from './types.ts';
import { getTruncatedValueDigest } from './values.ts';

const quote = (text: string) => JSON.stringify(text);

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
    if (old.value !== node.value) {
      changes.push(`value:${quote(old.value ?? '')}->${quote(node.value ?? '')}`);
    } else if (
      Boolean(old.valueTruncated) !== Boolean(node.valueTruncated) ||
      old.valueLength !== node.valueLength
    ) {
      const prevLen = old.valueLength ?? old.value?.length ?? 0;
      const nextLen = node.valueLength ?? node.value?.length ?? 0;
      changes.push(`value changed beyond preview (${prevLen}->${nextLen} chars)`);
    } else {
      const oldDigest = getTruncatedValueDigest(old);
      const nextDigest = getTruncatedValueDigest(node);
      if (oldDigest !== nextDigest) {
        changes.push('value changed beyond preview');
      }
    }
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
