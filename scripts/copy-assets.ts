import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const target = resolve(ROOT, 'dist/browser/windows-guardian.cs');
mkdirSync(dirname(target), { recursive: true });
copyFileSync(resolve(ROOT, 'src/browser/windows-guardian.cs'), target);
