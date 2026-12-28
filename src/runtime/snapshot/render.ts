import type {
  Snapshot,
  SnapshotDiff,
  SnapshotLandmark,
  SnapshotNode,
  SnapshotScroll,
} from './types.ts';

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
  if (node.value !== undefined) {
    line += ` value=${quote(node.value)}`;
    if (node.valueTruncated && node.valueLength !== undefined) {
      line += ` [truncated ${node.value.length}/${node.valueLength}]`;
    }
  } else if (node.placeholder) {
    line += ` placeholder=${quote(node.placeholder)}`;
  }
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
  const others = (snapshot.frames ?? []).filter((f) => f.frameId !== snapshot.frameId);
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
