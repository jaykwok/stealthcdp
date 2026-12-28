import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const README_PATH = resolve(ROOT, 'README.md');
const README_ZH_PATH = resolve(ROOT, 'README.zh-CN.md');
const BACKUP_PATH = resolve(ROOT, '.npm-readme.bak');
const BACKUP_ZH_PATH = resolve(ROOT, '.npm-readme-zh.bak');
const DEFAULT_REPO_BLOB_BASE = 'https://github.com/jaykwok/stealthcdp/blob/main';

const ARCHITECTURE_TABLE = [
  '| Layer | Package / Binary | Responsibility |',
  '| --- | --- | --- |',
  '| **High-level SDK** | `stealthcdp` | `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `Element`, `Locator` |',
  '| **Daemon Client & CLI** | `stealthcdp/client` · `stealthcdp` | Persistent multiplexed `DaemonClient` IPC SDK and zero-token direct-RPC CLI |',
  '| **MCP & Runtime Kernel** | `stealthcdp-mcp` · `stealthcdp/mcp*` | Unified multi-tab runtime kernel plus dual-era MCP server (`stdio`, HTTP `/mcp`, local `socket`) |',
  "| **Raw Protocol** | `stealthcdp/raw` | Unmanaged `attach: 'none'`, `TargetSession`, `IsolatedWorld`, `InputScope`, `Composition` |",
  '| **Input & Transport** | Input & CDP connection layers | Serialized input queue, actionability checks, cleanup, session routing, deadlines, and drain over Pipe / WebSocket |',
  '| **Browser Targets** | Chrome · Chromium · Edge | Pages, same-process & cross-process iframes (OOPIFs), and Dedicated / Shared / Service Workers |',
].join('\n');

const MERMAID_BLOCK_RE = /^```mermaid[ \t]*\r?\n[\s\S]*?^```[ \t]*$/gm;

function rewriteRelativeLinksInLine(line: string, repoBlobBase: string): string {
  // Preserve inline code spans verbatim while rewriting Markdown links outside backticks.
  const segments = line.split(/(`[^`]*`)/g);
  const base = repoBlobBase.replace(/\/+$/, '');
  return segments
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment.replace(
        /(!?\[[^\]]*\]\()([^)\s]+)(\s+"[^"]*")?(\))/g,
        (match, open, target, title, close) => {
          if (/^(https?:|mailto:|data:|#)/i.test(target)) return match;
          const clean = target.replace(/^\.\//, '');
          return `${open}${base}/${clean}${title ?? ''}${close}`;
        },
      );
    })
    .join('');
}

/**
 * Renders an npmjs.com-compatible README from the repository's GitHub `README.md`:
 * - replaces Mermaid diagram blocks (which npmjs.com cannot render) with a standard Markdown table;
 * - rewrites relative repository links to absolute GitHub URLs so every link works on npmjs.com.
 */
export function renderNpmReadme(markdown: string, repoBlobBase = DEFAULT_REPO_BLOB_BASE): string {
  const withoutMermaid = markdown.replace(MERMAID_BLOCK_RE, ARCHITECTURE_TABLE);
  const lines = withoutMermaid.split(/\r?\n/);
  let inFence = false;
  const rewritten = lines.map((line) => {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    return rewriteRelativeLinksInLine(line, repoBlobBase);
  });
  return rewritten.join('\n');
}

function prepare(): void {
  const original = existsSync(BACKUP_PATH)
    ? readFileSync(BACKUP_PATH, 'utf8')
    : readFileSync(README_PATH, 'utf8');
  if (!existsSync(BACKUP_PATH)) {
    writeFileSync(BACKUP_PATH, original, 'utf8');
  }
  // npm-packlist always includes every root `README*` file regardless of `package.json#files`,
  // and npm picks the last alphabetical match (`README.zh-CN.md`) as the package homepage.
  // Stash `README.zh-CN.md` during packing so the tarball ships only the English `README.md`.
  if (!existsSync(BACKUP_ZH_PATH) && existsSync(README_ZH_PATH)) {
    renameSync(README_ZH_PATH, BACKUP_ZH_PATH);
  }
  const rendered = renderNpmReadme(original);
  if (/^```mermaid\b/m.test(rendered)) {
    throw new Error('npm README still contains a Mermaid block after rendering');
  }
  writeFileSync(README_PATH, rendered, 'utf8');
}

function restore(): void {
  if (existsSync(BACKUP_PATH)) {
    const original = readFileSync(BACKUP_PATH, 'utf8');
    writeFileSync(README_PATH, original, 'utf8');
    unlinkSync(BACKUP_PATH);
  }
  if (existsSync(BACKUP_ZH_PATH)) {
    renameSync(BACKUP_ZH_PATH, README_ZH_PATH);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const command = process.argv[2];
  if (command === 'prepare') {
    prepare();
  } else if (command === 'restore') {
    restore();
  } else {
    throw new TypeError(
      `Usage: node scripts/npm-readme.ts <prepare|restore> (got ${String(command)})`,
    );
  }
}
