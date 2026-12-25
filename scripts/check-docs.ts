import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, posix, relative, resolve } from 'node:path';
import * as clientApi from '../src/client/index.ts';
import * as mcpApi from '../src/mcp/server.ts';
import * as mcpHttpApi from '../src/mcp/http.ts';
import * as mcpSocketApi from '../src/mcp/socket.ts';
import * as rootApi from '../src/index.ts';
import * as rawApi from '../src/raw/index.ts';
import * as testingApi from '../src/testing/index.ts';

const INTERNAL_MCP_EXPORTS = new Set([
  'debounceSessionChanges',
  'serveBrowserMcpDualEra',
  'isOwnerOnlyRealDir',
  'socketAuthExchange',
]);

const ROOT = resolve(import.meta.dirname, '..');
const EXPECTED_GUIDES = [
  'api.md',
  'benchmarks.md',
  'environment.md',
  'input.md',
  'mcp.md',
  'raw-sessions.md',
];

function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

interface ParsedMarkdown {
  headings: Array<{ level: number; text: string; slug: string }>;
  slugs: Set<string>;
  codeFenceCount: number;
  links: Array<{ line: number; target: string }>;
}

function parseMarkdown(content: string): ParsedMarkdown {
  const lines = content.split(/\r?\n/);
  const headings: Array<{ level: number; text: string; slug: string }> = [];
  const slugs = new Set<string>();
  const slugCounts = new Map<string, number>();
  const links: Array<{ line: number; target: string }> = [];
  let inFence = false;
  let codeFenceCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!inFence) codeFenceCount++;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!;
      const baseSlug = githubSlug(text);
      const seen = slugCounts.get(baseSlug) ?? 0;
      slugCounts.set(baseSlug, seen + 1);
      const slug = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
      headings.push({ level, text, slug });
      slugs.add(slug);
    }

    // Strip inline code spans before scanning Markdown links
    const withoutCode = line.replace(/`[^`]*`/g, '');
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(withoutCode)) !== null) {
      links.push({ line: i + 1, target: m[1]! });
    }
  }

  return { headings, slugs, codeFenceCount, links };
}

async function collectTextFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === 'dev' ||
      entry.name === 'test-results'
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectTextFiles(full, out);
    } else if (
      ['.ts', '.mjs', '.js', '.cs', '.md', '.json', '.yml'].includes(extname(entry.name))
    ) {
      out.push(full);
    }
  }
  return out;
}

const errors: string[] = [];

// 1. Check zero U+FFFD replacement characters across all tracked text files
const allFiles = await collectTextFiles(ROOT);
for (const file of allFiles) {
  const text = await readFile(file, 'utf8');
  if (text.includes('\uFFFD')) {
    errors.push(`${relative(ROOT, file)}: contains U+FFFD replacement character`);
  }
}

// 2. Check exact guide list & EN/zh-CN structural parity
const enDir = join(ROOT, 'docs');
const zhDir = join(ROOT, 'docs', 'zh-CN');
const enGuides = (await readdir(enDir)).filter((f) => f.endsWith('.md')).sort();
const zhGuides = (await readdir(zhDir)).filter((f) => f.endsWith('.md')).sort();

if (JSON.stringify(enGuides) !== JSON.stringify(EXPECTED_GUIDES)) {
  errors.push(
    `docs/*.md mismatch: expected ${EXPECTED_GUIDES.join(', ')}, got ${enGuides.join(', ')}`,
  );
}
if (JSON.stringify(zhGuides) !== JSON.stringify(EXPECTED_GUIDES)) {
  errors.push(
    `docs/zh-CN/*.md mismatch: expected ${EXPECTED_GUIDES.join(', ')}, got ${zhGuides.join(', ')}`,
  );
}

const bilingualPairs: Array<[string, string]> = [
  [join(ROOT, 'README.md'), join(ROOT, 'README.zh-CN.md')],
  ...EXPECTED_GUIDES.map((name): [string, string] => [join(enDir, name), join(zhDir, name)]),
];

const parsedCache = new Map<string, ParsedMarkdown>();
async function getParsed(filePath: string): Promise<ParsedMarkdown> {
  let cached = parsedCache.get(filePath);
  if (!cached) {
    cached = parseMarkdown(await readFile(filePath, 'utf8'));
    parsedCache.set(filePath, cached);
  }
  return cached;
}

for (const [enPath, zhPath] of bilingualPairs) {
  const [enDoc, zhDoc] = await Promise.all([getParsed(enPath), getParsed(zhPath)]);
  const enLevels = enDoc.headings.map((h) => h.level);
  const zhLevels = zhDoc.headings.map((h) => h.level);
  if (JSON.stringify(enLevels) !== JSON.stringify(zhLevels)) {
    errors.push(
      `Heading structure mismatch between ${relative(ROOT, enPath)} ([${enLevels.join(',')}]) and ${relative(ROOT, zhPath)} ([${zhLevels.join(',')}])`,
    );
  }
  if (enDoc.codeFenceCount !== zhDoc.codeFenceCount) {
    errors.push(
      `Fenced code block count mismatch between ${relative(ROOT, enPath)} (${enDoc.codeFenceCount}) and ${relative(ROOT, zhPath)} (${zhDoc.codeFenceCount})`,
    );
  }
}

// 3. Validate relative links & anchors in all published Markdown files
const publishedMarkdown = [
  join(ROOT, 'README.md'),
  join(ROOT, 'README.zh-CN.md'),
  join(ROOT, 'CHANGELOG.md'),
  ...EXPECTED_GUIDES.map((g) => join(enDir, g)),
  ...EXPECTED_GUIDES.map((g) => join(zhDir, g)),
];

const publishedFiles = new Set<string>([
  ...publishedMarkdown.map((p) => relative(ROOT, p).replace(/\\/g, '/')),
  'LICENSE',
]);

for (const mdFile of publishedMarkdown) {
  const doc = await getParsed(mdFile);
  const relSource = relative(ROOT, mdFile).replace(/\\/g, '/');
  for (const { line, target } of doc.links) {
    if (/^(https?:|mailto:|data:)/i.test(target)) continue;
    const hashIdx = target.indexOf('#');
    const rawPath = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
    const anchor = hashIdx >= 0 ? decodeURIComponent(target.slice(hashIdx + 1)).toLowerCase() : '';
    const resolvedPath = rawPath
      ? posix.normalize(posix.join(dirname(relSource), rawPath))
      : relSource;

    if (!publishedFiles.has(resolvedPath)) {
      const existsOnDisk = await stat(join(ROOT, resolvedPath)).then(
        () => true,
        () => false,
      );
      errors.push(
        `${relSource}:${line}: relative link "${target}" resolves to "${resolvedPath}", which is ${
          existsOnDisk ? 'excluded from published npm files' : 'missing'
        }`,
      );
      continue;
    }

    if (anchor && resolvedPath.endsWith('.md')) {
      // Validate heading anchors in target Markdown files
      const targetDoc = await getParsed(join(ROOT, resolvedPath));
      if (!targetDoc.slugs.has(anchor)) {
        errors.push(
          `${relSource}:${line}: broken heading anchor "#${anchor}" in "${resolvedPath}" (available: ${[...targetDoc.slugs].join(', ')})`,
        );
      }
    }
  }
}

// 4. Verify runtime exports and MCP tool names are documented in both EN and zh-CN docs
const enCorpus = (
  await Promise.all([
    readFile(join(ROOT, 'README.md'), 'utf8'),
    ...EXPECTED_GUIDES.map((g) => readFile(join(enDir, g), 'utf8')),
  ])
).join('\n');
const zhCorpus = (
  await Promise.all([
    readFile(join(ROOT, 'README.zh-CN.md'), 'utf8'),
    ...EXPECTED_GUIDES.map((g) => readFile(join(zhDir, g), 'utf8')),
  ])
).join('\n');

const requiredSymbols = new Set<string>([
  ...Object.keys(rootApi),
  ...Object.keys(rawApi),
  ...Object.keys(testingApi),
  ...Object.keys(clientApi),
  ...Object.keys(mcpApi).filter((k) => !INTERNAL_MCP_EXPORTS.has(k)),
  ...Object.keys(mcpHttpApi).filter((k) => !INTERNAL_MCP_EXPORTS.has(k)),
  ...Object.keys(mcpSocketApi).filter((k) => !INTERNAL_MCP_EXPORTS.has(k)),
  ...mcpApi.BROWSER_MCP_TOOLS,
]);

for (const sym of requiredSymbols) {
  if (!enCorpus.includes(sym)) {
    errors.push(`Exported identifier "${sym}" is undocumented in English README/docs`);
  }
  if (!zhCorpus.includes(sym)) {
    errors.push(`Exported identifier "${sym}" is undocumented in zh-CN README/docs`);
  }
}

// 5. Type-check all fenced TypeScript snippets across README and bilingual guides in one tsc pass
const snippetFiles = [
  join(ROOT, 'README.md'),
  join(ROOT, 'README.zh-CN.md'),
  ...EXPECTED_GUIDES.map((g) => join(enDir, g)),
  ...EXPECTED_GUIDES.map((g) => join(zhDir, g)),
];
const snippetDir = await mkdtemp(join(tmpdir(), 'stealthcdp-doc-snippets-'));
let snippetCount = 0;
try {
  await writeFile(join(snippetDir, 'package.json'), JSON.stringify({ type: 'module' }));
  const mapToSource = new Map<string, string>();
  for (const mdPath of snippetFiles) {
    const rel = relative(ROOT, mdPath).replace(/\\/g, '/');
    const lines = (await readFile(mdPath, 'utf8')).split(/\r?\n/);
    let inTs = false;
    let startLine = 0;
    let buf: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!inTs && /^```(?:ts|typescript)\s*$/.test(line)) {
        inTs = true;
        startLine = i + 2;
        buf = [];
      } else if (inTs && /^```\s*$/.test(line)) {
        inTs = false;
        snippetCount++;
        const code = buf.join('\n');
        const prelude = [
          `import type { Browser as _Browser, Tab as _Tab } from 'stealthcdp';`,
          `import type { TargetSession as _TargetSession } from 'stealthcdp/raw';`,
          `declare const browser: _Browser;`,
          `declare const tab: _Tab;`,
          `declare const session: _TargetSession;`,
          `declare const frameId: string;`,
        ]
          .filter((l) => {
            if (l.includes('const browser:') && /\b(?:const|let|using)\s+browser\b/.test(code))
              return false;
            if (l.includes('const tab:') && /\b(?:const|let|using)\s+tab\b/.test(code))
              return false;
            if (l.includes('const session:') && /\b(?:const|let|using)\s+session\b/.test(code))
              return false;
            return true;
          })
          .join('\n');
        const fileName = `snippet_${String(snippetCount).padStart(2, '0')}.ts`;
        mapToSource.set(fileName, `${rel}:${startLine}`);
        await writeFile(join(snippetDir, fileName), `${prelude}\n${code}\nexport {};\n`);
      } else if (inTs) {
        buf.push(line);
      }
    }
  }
  const tsconfigPath = join(snippetDir, 'tsconfig.json');
  await writeFile(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2023', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
        typeRoots: [join(ROOT, 'node_modules', '@types')],
        types: ['node'],
        strict: true,
        allowImportingTsExtensions: true,
        noEmit: true,
        skipLibCheck: true,
        paths: {
          stealthcdp: [join(ROOT, 'src', 'index.ts')],
          'stealthcdp/raw': [join(ROOT, 'src', 'raw', 'index.ts')],
          'stealthcdp/testing': [join(ROOT, 'src', 'testing', 'index.ts')],
          'stealthcdp/client': [join(ROOT, 'src', 'client', 'index.ts')],
          'stealthcdp/mcp': [join(ROOT, 'src', 'mcp', 'server.ts')],
          'stealthcdp/mcp/http': [join(ROOT, 'src', 'mcp', 'http.ts')],
          'stealthcdp/mcp/socket': [join(ROOT, 'src', 'mcp', 'socket.ts')],
        },
      },
      include: ['snippet_*.ts'],
    }),
  );
  const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    execFileSync(process.execPath, [tscBin, '-p', tsconfigPath], { encoding: 'utf8' });
  } catch (err) {
    const out = String(
      (err as { stdout?: string; stderr?: string }).stdout ||
        (err as { stderr?: string }).stderr ||
        err,
    );
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const m = /(snippet_\d+\.ts)\((\d+),(\d+)\): (.+)/.exec(line);
      if (m) {
        errors.push(`Doc TS snippet ${mapToSource.get(m[1]!) ?? m[1]}: ${m[4]}`);
      } else {
        errors.push(`Doc TS snippet check: ${line}`);
      }
    }
  }
} finally {
  await rm(snippetDir, { recursive: true, force: true }).catch(() => {});
}

if (errors.length > 0) {
  console.error(`Documentation check failed (${errors.length} issue(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `check-docs passed: ${EXPECTED_GUIDES.length} bilingual guide pairs, ${requiredSymbols.size} exported symbols, ${snippetCount} TS snippets verified, zero broken links or U+FFFD.`,
);
