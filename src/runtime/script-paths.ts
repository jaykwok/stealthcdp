// Pure filesystem-path validation helpers shared by CLI pre-validation, policy startup checks,
// artifacts, and script sandboxing (zero browser/CDP/Zod/MCP imports).
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';

export function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrInside(root: string, target: string): boolean {
  const rel = relative(normalizePathForCompare(root), normalizePathForCompare(target));
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || isAbsolute(rel)) return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  return true;
}

export function isStrictlyInside(realRoot: string, target: string): boolean {
  const rel = relative(normalizePathForCompare(realRoot), normalizePathForCompare(target));
  if (!rel || rel === '.' || rel === '..' || isAbsolute(rel)) return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  return true;
}

/**
 * Resolves `dir` through symlinks even when trailing segments do not exist yet, by walking up to
 * the nearest existing ancestor, resolving its realpath, and re-appending the remaining segments.
 */
function resolvePathWithAncestorRealpathSync(dir: string): string {
  let current = resolve(dir);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') return resolve(dir);
      const parent = dirname(current);
      if (parent === current) return resolve(dir);
      tail.push(basename(current));
      current = parent;
    }
  }
}

export async function resolvePathWithAncestorRealpath(dir: string): Promise<string> {
  let current = resolve(dir);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') return resolve(dir);
      const parent = dirname(current);
      if (parent === current) return resolve(dir);
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Returns true if two directory paths are identical or one is nested inside the other
 * (comparing both logical `resolve()` paths and ancestor-resolved `realpathSync()` paths).
 */
function directoriesOverlap(dirA: string, dirB: string): boolean {
  const resA = resolve(dirA);
  const resB = resolve(dirB);
  if (isSameOrInside(resA, resB) || isSameOrInside(resB, resA)) return true;
  const realA = resolvePathWithAncestorRealpathSync(resA);
  const realB = resolvePathWithAncestorRealpathSync(resB);
  return isSameOrInside(realA, realB) || isSameOrInside(realB, realA);
}

/** Validates at startup that `scriptDir` does not overlap any agent-writable directory. */
export function validateScriptDirIsolation(options: {
  scriptDir?: string;
  downloadDir?: string;
  stateDir?: string;
}): void {
  if (!options.scriptDir) return;
  for (const [label, writableDir] of [
    ['downloadDir', options.downloadDir],
    ['stateDir', options.stateDir],
  ] as const) {
    if (writableDir && directoriesOverlap(options.scriptDir, writableDir)) {
      throw new TypeError(
        `scriptDir must not overlap writable ${label}; isolate trusted scripts from agent-writable directories`,
      );
    }
  }
}

/**
 * Validates the static relative path syntax of `scriptFile` without touching the filesystem.
 * Shared between CLI pre-validation and server-side `resolveScriptFile()`.
 */
export function validateScriptFilePath(scriptFile: string): string[] {
  if (
    !scriptFile ||
    scriptFile.length > 500 ||
    // eslint-disable-next-line no-control-regex -- intentionally reject control chars in relative file paths
    /[\x00-\x1f\x7f]/.test(scriptFile) ||
    isAbsolute(scriptFile) ||
    scriptFile.startsWith('/') ||
    scriptFile.startsWith('\\') ||
    /^[A-Za-z]:/.test(scriptFile)
  ) {
    throw new TypeError('scriptFile must be a relative .js or .mjs path inside scriptDir');
  }
  const segments = scriptFile.split(/[\\/]/);
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw new TypeError('scriptFile must not contain empty, ".", or ".." path segments');
  }
  const ext = extname(scriptFile).toLowerCase();
  if (ext !== '.js' && ext !== '.mjs') {
    throw new TypeError('scriptFile must end with .js or .mjs');
  }
  return segments;
}
