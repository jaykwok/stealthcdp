// Build-artifact check (`npm run test:dist`): verifies that all published `.d.ts` entry points
// compile cleanly under strict TypeScript settings with `skipLibCheck: false`.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

function collectDeclarations(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectDeclarations(full, out);
    else if (entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const declarations = collectDeclarations(DIST);
if (declarations.length === 0) {
  console.error('No .d.ts files found under dist/. Run `npm run build` first.');
  process.exit(1);
}

const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(
  process.execPath,
  [
    tscBin,
    '--ignoreConfig',
    '--noEmit',
    '--target',
    'ES2023',
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--lib',
    'ES2023,DOM,DOM.Iterable,ESNext.Disposable',
    '--types',
    'node',
    '--strict',
    '--skipLibCheck',
    'false',
    ...declarations,
  ],
  { stdio: 'inherit' },
);

console.log(`check-dist-types passed: ${declarations.length} declaration files verified strictly.`);
