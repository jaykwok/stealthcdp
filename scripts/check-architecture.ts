// Architecture boundary guard (`npm run check`): enforces clean layering between
// `src/runtime/`, `src/daemon/`, `src/client/`, `src/mcp/`, and `src/cli/` (including transitive
// runtime dependency graph verification for `stealthcdp/client`), verifies RuntimeConfig secret
// redaction, and ensures Operation Registry completeness.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { BrowserSessionManager } from '../src/mcp/manager.ts';
import { AGENT_EXTENSION_TOOLS, AGENT_MCP_TOOLS } from '../src/mcp/policy.ts';
import { diffEffectiveConfigs, summarizeEffectiveConfig } from '../src/runtime/config.ts';
import { createRuntimeOperations } from '../src/runtime/operations.ts';
import { createRuntimeExecutionRunner } from '../src/runtime/runner.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Strips line/block comments outside quoted strings so import matching never sees commented code. */
function stripComments(source: string): string {
  return source.replace(
    /(['"`])(?:\\.|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match, quote) => (quote ? match : ''),
  );
}

function isPureTypeNamedClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return false;
  const items = inner
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

/** Extracts direct import/export specifiers from TS source; `runtimeOnly` skips type-only edges. */
function extractImportSpecifiers(filePath: string, runtimeOnly: boolean): string[] {
  const source = stripComments(readFileSync(filePath, 'utf8'));
  const specs: string[] = [];

  // Static import/re-export statements (with optional `from` clause for side-effect imports).
  const staticRe =
    /(?:^|[;\n])\s*(import|export)\s+(?:(type)\s+)?(?:([^;'"]+?\s+from\s+))?['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = staticRe.exec(source)) !== null) {
    const typeKeyword = m[2];
    const bindingPart = m[3]?.replace(/\s+from\s+$/, '').trim();
    const spec = m[4]!;
    if (runtimeOnly) {
      if (typeKeyword) continue;
      if (bindingPart && isPureTypeNamedClause(bindingPart)) continue;
    }
    specs.push(spec);
  }

  // Dynamic `import('...')` calls.
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynamicRe.exec(source)) !== null) {
    specs.push(m[1]!);
  }

  return specs;
}

function resolveRelativeTs(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, join(base, 'index.ts')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const failures: string[] = [];

function checkFiles(
  files: readonly string[],
  ruleName: string,
  isForbidden: (specifier: string, relFile: string) => boolean,
  runtimeOnly = false,
): void {
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    for (const spec of extractImportSpecifiers(file, runtimeOnly)) {
      if (isForbidden(spec, rel)) {
        failures.push(`[${ruleName}] ${rel} must not import "${spec}"`);
      }
    }
  }
}

function checkTransitiveRuntimeGraph(
  entryFile: string,
  ruleName: string,
  isForbiddenEdge: (specifier: string, resolvedRel: string | undefined) => boolean,
): void {
  const visited = new Set<string>();
  const queue: Array<{ file: string; chain: string[] }> = [
    { file: entryFile, chain: [relative(ROOT, entryFile).replaceAll('\\', '/')] },
  ];
  visited.add(entryFile);

  while (queue.length > 0) {
    const { file, chain } = queue.shift()!;
    for (const spec of extractImportSpecifiers(file, true)) {
      const target = resolveRelativeTs(file, spec);
      const targetRel = target ? relative(ROOT, target).replaceAll('\\', '/') : undefined;
      if (isForbiddenEdge(spec, targetRel)) {
        failures.push(
          `[${ruleName}] transitive runtime dependency ${chain.join(' -> ')} -> ${targetRel ?? spec}`,
        );
        continue;
      }
      if (target && !visited.has(target)) {
        visited.add(target);
        queue.push({ file: target, chain: [...chain, targetRel!] });
      }
    }
  }
}

// 1. Direct daemon RPC & typed client MUST NOT couple to MCP client/server transports or HTTP handoff.
checkFiles(
  [...walkTs(join(SRC, 'daemon')), ...walkTs(join(SRC, 'client'))],
  'daemon-client-no-mcp-coupling',
  (spec) =>
    spec.startsWith('@modelcontextprotocol/') ||
    /(?:^|\/)mcp\/(?:socket|server|http|handoff|handoff-tool|agent-tools)\.ts$/.test(spec),
);

// 1b. Transitive runtime import graph of `stealthcdp/client` MUST NOT load MCP packages or MCP server/socket shells.
checkTransitiveRuntimeGraph(
  join(SRC, 'client', 'index.ts'),
  'client-transitive-no-mcp-runtime',
  (spec, resolvedRel) =>
    spec.startsWith('@modelcontextprotocol/') ||
    (resolvedRel !== undefined &&
      /^src\/mcp\/(?:socket|server|http|handoff|handoff-tool|agent-tools)\.ts$/.test(resolvedRel)),
);

// 2. CLI thin-client (excluding server-mode entrypoint `src/cli/main.ts`) MUST NOT import MCP client/server shells.
checkFiles(
  walkTs(join(SRC, 'cli')).filter((f) => !f.endsWith('main.ts')),
  'cli-thin-shell-no-mcp-client',
  (spec, rel) =>
    spec.startsWith('@modelcontextprotocol/') ||
    /(?:^|\/)mcp\/(?:socket|server|http|handoff-tool|agent-tools)\.ts$/.test(spec) ||
    (!rel.endsWith('/server-args.ts') && /(?:^|\/)mcp\/handoff\.ts$/.test(spec)),
);

// 3. Runtime core modules MUST NOT reverse-import CLI or MCP server/HTTP shells.
checkFiles(
  walkTs(join(SRC, 'runtime')),
  'runtime-no-cli-or-mcp-shell-import',
  (spec) =>
    spec.startsWith('@modelcontextprotocol/client') ||
    /(?:^|\/)cli\//.test(spec) ||
    /(?:^|\/)mcp\/(?:server|http|handoff|handoff-tool|agent-tools)\.ts$/.test(spec),
);

// 4. RuntimeConfig secret redaction invariant (including connect endpoint query/creds & invalid URLs).
const secretStateKey = 'SCDP-SECRET-STATE-KEY-987654321';
const secretProxyPass = 'SCDP-SECRET-PROXY-PASS-123456';
const secretProxyUser = 'scdp-proxy-user';
const secretEndpointToken = 'SCDP-ENDPOINT-QUERY-SECRET';
const secretEndpointPass = 'SCDP-ENDPOINT-PASS-1';
const redacted = summarizeEffectiveConfig({
  stateDir: './state',
  stateKey: secretStateKey,
  proxy: `http://${secretProxyUser}:${secretProxyPass}@proxy.internal:8080`,
  connect: {
    endpoint: `ws://admin:${secretEndpointPass}@127.0.0.1:9222/devtools/browser/abc?token=${secretEndpointToken}#frag`,
  },
});
const redactedJson = JSON.stringify(redacted);
for (const secret of [
  secretStateKey,
  secretProxyPass,
  secretProxyUser,
  secretEndpointToken,
  secretEndpointPass,
  '/devtools/browser/abc',
]) {
  if (redactedJson.includes(secret)) {
    failures.push(`[config-redaction] EffectiveRuntimeConfig leaked secret "${secret}"`);
  }
}
const redactedChangedPass = summarizeEffectiveConfig({
  stateDir: './state',
  stateKey: secretStateKey,
  proxy: `http://${secretProxyUser}:${secretProxyPass}@proxy.internal:8080`,
  connect: {
    endpoint: `ws://admin:SCDP-ENDPOINT-PASS-2@127.0.0.1:9222/devtools/browser/abc?token=${secretEndpointToken}#frag`,
  },
});
if (!diffEffectiveConfigs(redacted, redactedChangedPass).browser) {
  failures.push('[config-redaction] Password-only change in connect.endpoint produced empty diff');
}
const invalidRedacted = summarizeEffectiveConfig({
  proxy: 'not-a-valid-proxy?secret=SCDP-INVALID-PROXY',
  connect: { endpoint: 'not-a-valid-endpoint?token=SCDP-INVALID-ENDPOINT' },
});
if (
  JSON.stringify(invalidRedacted).includes('SCDP-INVALID-PROXY') ||
  JSON.stringify(invalidRedacted).includes('SCDP-INVALID-ENDPOINT')
) {
  failures.push('[config-redaction] Invalid proxy/endpoint echoed raw string');
}

// 5. Operation Registry completeness: every non-handoff tool in AGENT_MCP_TOOLS + AGENT_EXTENSION_TOOLS
//    must be registered by `createRuntimeOperations` under full permissions.
const scratchRoot = join(tmpdir(), 'stealthcdp-arch-check');
const manager = new BrowserSessionManager({
  uploadDir: join(scratchRoot, 'uploads'),
  downloadDir: join(scratchRoot, 'downloads'),
  scriptDir: join(scratchRoot, 'scripts'),
  stateDir: join(scratchRoot, 'state'),
  allowNetworkBody: true,
  allowConsoleRuntime: true,
  extensions: ['downloads', 'evaluate', 'fetch', 'run_script', 'network', 'console', 'admin'],
});
try {
  const lease = manager.create('arch-check');
  const runner = createRuntimeExecutionRunner({
    manager,
    principal: 'arch-check',
    leaseId: lease.id,
    connectionId: 'arch-conn',
    handoffAvailable: false,
    compatibleSchemas: true,
  });
  const ops = createRuntimeOperations(runner);
  const opNames = new Set(ops.map((o) => o.name));
  const expected = [...AGENT_MCP_TOOLS, ...AGENT_EXTENSION_TOOLS].filter(
    (name) => name !== 'browser_handoff',
  );
  for (const name of expected) {
    if (!opNames.has(name)) {
      failures.push(`[operations-registry] Missing runtime operation "${name}"`);
    }
  }
  assert.equal(opNames.size, expected.length);
} finally {
  await manager.close();
}

if (failures.length > 0) {
  console.error(`Architecture check failed (${failures.length} issue(s)):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(
  'architecture check ok (layer boundaries, transitive client graph, config redaction, and operation registry verified)',
);
