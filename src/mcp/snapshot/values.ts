import { createHash } from 'node:crypto';
import type { SnapshotNode } from './types.ts';

/** Maximum UTF-16 character preview retained in `SnapshotNode.value`. */
const SNAPSHOT_MAX_VALUE_CHARS = 500;

/**
 * In-memory SHA-256 digests of full non-sensitive control values that exceeded
 * `SNAPSHOT_MAX_VALUE_CHARS`. Never serialized into MCP responses, logs, or persistence, and
 * automatically garbage-collected when the owning `SnapshotNode` leaves snapshot history.
 */
const truncatedValueDigests = new WeakMap<SnapshotNode, string>();

/** Returns the internal full-value digest for a truncated non-sensitive `SnapshotNode`, if any. */
export function getTruncatedValueDigest(node: SnapshotNode): string | undefined {
  return truncatedValueDigests.get(node);
}

/**
 * Populates `value` (and `valueTruncated` / `valueLength` when truncated) on a `SnapshotNode`.
 * Secret/password values are masked without exposing length or storing any digest.
 */
export function applySnapshotNodeValue(
  item: SnapshotNode,
  rawValue: unknown,
  secret: boolean,
): void {
  if (secret) {
    item.value = '••••';
    return;
  }
  const str = String(rawValue);
  if (str.length > SNAPSHOT_MAX_VALUE_CHARS) {
    item.value = str.slice(0, SNAPSHOT_MAX_VALUE_CHARS);
    item.valueTruncated = true;
    item.valueLength = str.length;
    truncatedValueDigests.set(item, createHash('sha256').update(str, 'utf8').digest('hex'));
  } else {
    item.value = str;
  }
}
