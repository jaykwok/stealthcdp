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
