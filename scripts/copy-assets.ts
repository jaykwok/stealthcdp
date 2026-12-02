import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const target = resolve('dist/browser/windows-guardian.cs');
mkdirSync(dirname(target), { recursive: true });
copyFileSync(resolve('src/browser/windows-guardian.cs'), target);
