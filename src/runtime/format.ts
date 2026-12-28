import type { ConsoleEntry, NetworkEntry } from './devtools-capture.ts';
import type { ElementDescription, ReadRefItem } from './policy.ts';

const quote = (text: string) => JSON.stringify(text);

/** Compact model-friendly text rendering for `find` results. */
export function renderFindElements(
  tabId: string,
  elements: readonly Partial<ElementDescription>[],
): string {
  if (!elements.length) return `Found 0 elements in tab ${tabId}.`;
  const lines = [
    `Found ${elements.length} element${elements.length === 1 ? '' : 's'} in tab ${tabId}:`,
  ];
  for (const el of elements) {
    if (!el.ref) {
      lines.push(`- ${JSON.stringify(el)}`);
      continue;
    }
    const frame = el.frameId ? ` (${el.frameId})` : '';
    const role = el.role || el.tag || 'element';
    const name = el.name ? ` ${quote(el.name)}` : '';
    const tag = el.tag && el.tag !== el.role ? ` <${el.tag}>` : '';
    const flags: string[] = [];
    if (el.visible === false) flags.push('hidden');
    if (el.enabled === false) flags.push('disabled');
    if (el.visible !== false && el.inViewport === false) flags.push('offscreen');
    const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
    const excerpt = el.text && el.text !== el.name ? ` — ${quote(el.text.slice(0, 100))}` : '';
    lines.push(`- [${el.ref}]${frame} ${role}${name}${tag}${flagText}${excerpt}`);
  }
  return lines.join('\n');
}

/** Compact model-friendly text rendering for `browser_read` results. */
export function renderReadItems(tabId: string, items: readonly ReadRefItem[]): string {
  if (!items.length) return `Read 0 elements in tab ${tabId}.`;
  const lines = [`Read ${items.length} element${items.length === 1 ? '' : 's'} in tab ${tabId}:`];
  for (const item of items) {
    if (!item.found) {
      lines.push(`- [${item.ref}] <not found: ${item.reason ?? 'stale'}>`);
      continue;
    }
    const frame = item.frameId ? ` (${item.frameId})` : '';
    const role = item.role || item.tag || 'element';
    const name = item.name ? ` ${quote(item.name)}` : '';
    const attrs: string[] = [];
    if (item.value !== undefined) {
      const trunc =
        item.valueTruncated && item.valueLength !== undefined
          ? ` [truncated ${item.value.length}/${item.valueLength}]`
          : '';
      attrs.push(`value=${quote(item.value)}${trunc}`);
    }
    if (item.checked !== undefined) attrs.push(`checked=${item.checked}`);
    if (item.selectedText !== undefined) attrs.push(`selected=${quote(item.selectedText)}`);
    else if (item.selectedIndex !== undefined) attrs.push(`selectedIndex=${item.selectedIndex}`);
    else if (item.selected !== undefined) attrs.push(`selected=${item.selected}`);
    if (item.href !== undefined) attrs.push(`href=${quote(item.href)}`);
    const flags: string[] = [];
    if (item.visible === false) flags.push('hidden');
    if (item.disabled === true || item.enabled === false) flags.push('disabled');
    if (item.readonly === true) flags.push('readonly');
    const attrText = attrs.length ? ` ${attrs.join(' ')}` : '';
    const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
    const text =
      item.text && item.text !== item.name && item.text !== item.value
        ? ` — ${quote(item.text.slice(0, 120))}`
        : '';
    lines.push(`- [${item.ref}]${frame} ${role}${name}${attrText}${flagText}${text}`);
  }
  return lines.join('\n');
}

/** Compact model-friendly text rendering for network entries. */
export function renderNetworkEntries(data: {
  capturing: boolean;
  total: number;
  entries: readonly NetworkEntry[];
}): string {
  const { entries, total } = data;
  if (!entries.length) return `Network (0/${total} matching entries).`;
  const lines = [`Network (${entries.length} of ${total} matching entries):`];
  for (const entry of entries) {
    const id = entry.requestId ? `[${entry.requestId}] ` : '';
    const method = entry.method ? `${entry.method} ` : '';
    const outcome = entry.failed
      ? `FAILED(${entry.errorText ?? 'error'}${entry.canceled ? ', canceled' : ''})`
      : String(entry.status);
    const cache = entry.fromCache ? ' (cached)' : '';
    const dur = entry.durationMs !== undefined ? ` ${entry.durationMs}ms` : '';
    const mime = entry.mimeType ? ` ${entry.mimeType}` : '';
    lines.push(`- ${id}${method}${outcome}${dur} ${entry.type}${mime}${cache} ${entry.url}`);
  }
  return lines.join('\n');
}

/** Compact model-friendly text rendering for console entries. */
export function renderConsoleEntries(data: {
  capturing: boolean;
  runtimeEnabled: boolean;
  total: number;
  entries: readonly ConsoleEntry[];
}): string {
  const { entries, total, runtimeEnabled } = data;
  const rt = runtimeEnabled ? 'runtime=on' : 'runtime=off';
  if (!entries.length) return `Console (0/${total} matching entries, ${rt}).`;
  const lines = [`Console (${entries.length} of ${total} matching entries, ${rt}):`];
  for (const entry of entries) {
    const src = entry.origin && entry.origin !== entry.level ? `/${entry.origin}` : '';
    const loc = entry.url
      ? ` (${entry.url}${entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ''})`
      : '';
    lines.push(`- [${entry.level}${src}] ${entry.text}${loc}`);
  }
  return lines.join('\n');
}
