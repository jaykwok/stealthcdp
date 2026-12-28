import type { Protocol } from 'devtools-protocol';

export type AXNode = Protocol.Accessibility.AXNode;

export const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);

const HIDDEN_IGNORED_REASONS = new Set([
  'ariaHiddenElement',
  'ariaHiddenSubtree',
  'notRendered',
  'notVisible',
  'inertElement',
  'inertSubtree',
]);

export const axProperty = (node: AXNode, name: string) =>
  node.properties?.find((p) => p.name === name)?.value.value;

export function isHiddenIgnored(node: AXNode): boolean {
  return node.ignoredReasons?.some((r) => HIDDEN_IGNORED_REASONS.has(r.name)) === true;
}
