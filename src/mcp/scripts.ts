import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { realpath, type FileHandle } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep, dirname, basename } from 'node:path';
import { sanitizeDownloadFilename } from '../browser/download.ts';
import {
  decodeStrictBase64,
  readBoundedRegularFile,
  removeTempFile,
  writeFileAtomic,
} from '../fs-utils.ts';
import {
  assertDirectDownloadDest,
  commitStagedFile,
  openStagingFile,
  resolveContainedDownloadDir,
  writeStagingFile,
} from './artifacts.ts';

const MAX_SCRIPT_FILE_BYTES = 64 * 1024;
/** Raw decoded byte limit for inline `saveAs` artifacts (matches the 16 MiB base64/JSON wire cap). */
export const MAX_ARTIFACT_BYTES = 12 * 1024 * 1024;
/** Max raw byte limit for chunked binary (`Blob` / `ArrayBuffer`) streaming `saveAs` artifacts. */
export const MAX_STREAM_ARTIFACT_BYTES = 100 * 1024 * 1024;
/** Exact multiple of 3 bytes (3 MiB -> 4 MiB base64) used per CDP chunk when streaming binary `saveAs`. */
export const STREAM_BINARY_CHUNK_BYTES = 3 * 1024 * 1024;

/** Wraps a save-phase failure that occurred after the page script already finished executing. */
export class ArtifactSaveError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArtifactSaveError';
  }
}

export interface SavedArtifact {
  file: string;
  path: string;
  sizeBytes: number;
  sha256: string;
  mediaType: string;
}

export interface SaveArtifactOptions {
  name: string;
  overwrite?: boolean;
  encoding?: 'auto' | 'utf8' | 'base64';
  minBytes?: number;
  expectedBytes?: number;
}

const MEDIA_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.zip': 'application/zip',
  '.bin': 'application/octet-stream',
};

function normalizeForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(root: string, target: string): boolean {
  const rel = relative(normalizeForCompare(root), normalizeForCompare(target));
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || isAbsolute(rel)) return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false;
  return true;
}

function isStrictlyInside(realRoot: string, target: string): boolean {
  const rel = relative(normalizeForCompare(realRoot), normalizeForCompare(target));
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

async function resolvePathWithAncestorRealpath(dir: string): Promise<string> {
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

/** Validates static `saveAs` arguments before executing any page script. */
export function validateSaveArtifactOptions(
  downloadDir: string | undefined,
  effectiveReadOnly: boolean | undefined,
  options: SaveArtifactOptions,
): void {
  if (!downloadDir || effectiveReadOnly) {
    throw new Error('Saving artifacts requires downloadDir and non-readOnly mode');
  }
  if (!options.name || sanitizeDownloadFilename(options.name, '') !== options.name) {
    throw new TypeError('saveAs.name must be a plain file name without path separators');
  }
  if (
    options.encoding !== undefined &&
    options.encoding !== 'auto' &&
    options.encoding !== 'utf8' &&
    options.encoding !== 'base64'
  ) {
    throw new TypeError(`Invalid saveAs.encoding: ${String(options.encoding)}`);
  }
  if (
    options.minBytes !== undefined &&
    (!Number.isSafeInteger(options.minBytes) ||
      options.minBytes < 0 ||
      options.minBytes > MAX_STREAM_ARTIFACT_BYTES)
  ) {
    throw new RangeError(
      `saveAs.minBytes must be an integer between 0 and ${MAX_STREAM_ARTIFACT_BYTES}`,
    );
  }
  if (
    options.expectedBytes !== undefined &&
    (!Number.isSafeInteger(options.expectedBytes) ||
      options.expectedBytes < 0 ||
      options.expectedBytes > MAX_STREAM_ARTIFACT_BYTES)
  ) {
    throw new RangeError(
      `saveAs.expectedBytes must be an integer between 0 and ${MAX_STREAM_ARTIFACT_BYTES}`,
    );
  }
  if (
    options.minBytes !== undefined &&
    options.expectedBytes !== undefined &&
    options.minBytes > options.expectedBytes
  ) {
    throw new TypeError('saveAs.minBytes cannot exceed saveAs.expectedBytes');
  }
}

function assertArtifactSizeBounds(actualBytes: number, options: SaveArtifactOptions): void {
  if (options.expectedBytes !== undefined && actualBytes !== options.expectedBytes) {
    throw new RangeError(
      `Artifact size (${actualBytes} bytes) does not match expectedBytes (${options.expectedBytes})`,
    );
  }
  if (options.minBytes !== undefined && actualBytes < options.minBytes) {
    throw new RangeError(
      `Artifact size (${actualBytes} bytes) is below minBytes (${options.minBytes})`,
    );
  }
}

function inferMediaType(filename: string, fallback: string): string {
  const ext = extname(filename).toLowerCase();
  return MEDIA_TYPES[ext] ?? fallback;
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

/**
 * Resolves and reads a `.js` or `.mjs` script file strictly inside the host-configured `scriptDir`.
 * Rejects path traversal, absolute paths, symlink escapes, writable-directory overlaps,
 * non-regular files, non-JS realpath targets, and oversized files.
 */
export async function resolveScriptFile(
  scriptDir: string | undefined,
  scriptFile: string,
  forbiddenDirs: ReadonlyArray<string | undefined> = [],
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  if (!scriptDir) {
    throw new Error('Running script files requires the host to configure scriptDir');
  }
  const segments = validateScriptFilePath(scriptFile);

  let realDir: string;
  try {
    realDir = await realpath(resolve(scriptDir));
  } catch {
    throw new Error('Configured scriptDir does not exist or is unreadable');
  }

  for (const forbidden of forbiddenDirs) {
    if (!forbidden) continue;
    const realForbidden = await resolvePathWithAncestorRealpath(forbidden);
    if (isSameOrInside(realForbidden, realDir) || isSameOrInside(realDir, realForbidden)) {
      throw new TypeError('scriptDir overlaps an agent-writable directory');
    }
  }

  const candidate = resolve(realDir, ...segments);
  if (!isStrictlyInside(realDir, candidate)) {
    throw new TypeError('scriptFile escapes scriptDir');
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw new Error(`Script file not found: ${scriptFile}`);
  }
  if (!isStrictlyInside(realDir, realTarget)) {
    throw new TypeError('scriptFile resolves outside scriptDir');
  }
  const realExt = extname(realTarget).toLowerCase();
  if (realExt !== '.js' && realExt !== '.mjs') {
    throw new TypeError('Resolved scriptFile target must end with .js or .mjs');
  }
  for (const forbidden of forbiddenDirs) {
    if (!forbidden) continue;
    const realForbidden = await resolvePathWithAncestorRealpath(forbidden);
    if (isSameOrInside(realForbidden, realTarget)) {
      throw new TypeError('Resolved scriptFile lies inside an agent-writable directory');
    }
  }

  const raw = await readBoundedRegularFile(realTarget, {
    maxBytes: MAX_SCRIPT_FILE_BYTES,
    signal: options.signal,
    onNotRegular: () => new TypeError('scriptFile must be a regular file'),
    onExceed: () => new RangeError(`Script file exceeds ${MAX_SCRIPT_FILE_BYTES} bytes`),
  });
  const source = raw.toString('utf8');
  if (!source.trim()) {
    throw new TypeError('Script file is empty');
  }
  return source;
}

export interface ArtifactCommitOptions {
  signal?: AbortSignal;
  onCommitStart?: (commit: Promise<void>) => void;
}

/**
 * Encodes an evaluated value (JSON, UTF-8 string, base64 string, or binary packet) into bytes
 * and saves it strictly inside `downloadDir` with atomic/exclusive creation and SHA-256 metadata.
 */
export async function saveEvaluateArtifact(
  downloadDir: string | undefined,
  effectiveReadOnly: boolean | undefined,
  evaluated:
    | { type: 'undefined' }
    | { type: 'json'; value: unknown }
    | { type: 'binary'; base64: string; mediaType?: string },
  options: SaveArtifactOptions,
  commit?: ArtifactCommitOptions,
): Promise<SavedArtifact> {
  validateSaveArtifactOptions(downloadDir, effectiveReadOnly, options);

  let bytes: Buffer;
  let mediaType: string;
  const encoding = options.encoding ?? 'auto';

  if (evaluated.type === 'binary') {
    bytes = Buffer.from(evaluated.base64, 'base64');
    mediaType = evaluated.mediaType || inferMediaType(options.name, 'application/octet-stream');
  } else if (evaluated.type === 'undefined') {
    throw new TypeError('Script returned undefined; return data to save with saveAs');
  } else {
    const val = evaluated.value;
    if (encoding === 'base64') {
      if (typeof val !== 'string') {
        throw new TypeError('saveAs encoding="base64" requires the script to return a string');
      }
      const decoded = decodeStrictBase64(val, { stripWhitespace: true });
      if (!decoded) {
        throw new TypeError('Script did not return valid base64 text');
      }
      bytes = decoded;
      mediaType = inferMediaType(options.name, 'application/octet-stream');
    } else if (encoding === 'utf8') {
      if (typeof val !== 'string') {
        throw new TypeError('saveAs encoding="utf8" requires the script to return a string');
      }
      bytes = Buffer.from(val, 'utf8');
      mediaType = inferMediaType(options.name, 'text/plain; charset=utf-8');
    } else if (typeof val === 'string') {
      bytes = Buffer.from(val, 'utf8');
      mediaType = inferMediaType(options.name, 'text/plain; charset=utf-8');
    } else {
      bytes = Buffer.from(JSON.stringify(val, null, 2), 'utf8');
      mediaType = inferMediaType(options.name, 'application/json; charset=utf-8');
    }
  }

  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new RangeError(
      `Artifact exceeds ${MAX_ARTIFACT_BYTES} bytes inline limit; return a Blob/ArrayBuffer (up to ${MAX_STREAM_ARTIFACT_BYTES} bytes) or use browser_downloads for larger files`,
    );
  }
  assertArtifactSizeBounds(bytes.byteLength, options);

  const checkAbort = () => commit?.signal?.throwIfAborted();
  const realDir = await resolveContainedDownloadDir(downloadDir!, checkAbort);

  let finalName = options.name;
  let finalPath = assertDirectDownloadDest(realDir, finalName);

  if (options.overwrite) {
    await writeFileAtomic(finalPath, bytes, 0o600, commit);
  } else {
    let tempPath: string | undefined;
    let committed = false;
    try {
      tempPath = await writeStagingFile(realDir, bytes, 0o600, checkAbort);
      ({ file: finalName, path: finalPath } = await commitStagedFile(
        tempPath,
        realDir,
        options,
        checkAbort,
        commit?.onCommitStart,
      ));
      committed = true;
    } finally {
      if (tempPath && !committed) await removeTempFile(tempPath);
    }
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    file: finalName,
    path: finalPath,
    sizeBytes: bytes.byteLength,
    sha256,
    mediaType,
  };
}

/**
 * Streams a binary artifact chunk-by-chunk into an exclusive sibling temp file inside `downloadDir`,
 * computes incremental SHA-256, and commits into the target path (atomic `rename` when
 * `overwrite: true`, atomic exclusive `link` when `overwrite: false`, with exclusive `COPYFILE_EXCL`
 * fallback only if hard links are unsupported), removing any temp file it created on error.
 */
export async function saveArtifactStream(
  downloadDir: string | undefined,
  effectiveReadOnly: boolean | undefined,
  options: SaveArtifactOptions,
  meta: { size: number; mediaType?: string },
  pump: (writeChunk: (chunk: Buffer) => Promise<void>) => Promise<void>,
  maxBytes = MAX_STREAM_ARTIFACT_BYTES,
  assertCurrent?: () => void,
  onCommitStart?: (commit: Promise<void>) => void,
): Promise<SavedArtifact> {
  validateSaveArtifactOptions(downloadDir, effectiveReadOnly, options);
  if (!Number.isInteger(meta.size) || meta.size < 0 || meta.size > maxBytes) {
    throw new RangeError(
      `Binary artifact size (${meta.size}) exceeds ${maxBytes} bytes saveAs streaming limit; use browser_downloads for larger files`,
    );
  }
  assertArtifactSizeBounds(meta.size, options);

  const realDir = await resolveContainedDownloadDir(downloadDir!, assertCurrent);

  // Validate destination path before creating staging file.
  assertDirectDownloadDest(realDir, options.name);

  let tempPath: string | undefined;
  let handle: FileHandle | undefined;
  let committed = false;
  const hash = createHash('sha256');
  let sizeBytes = 0;

  try {
    ({ tempPath, handle } = await openStagingFile(realDir, 0o600, assertCurrent));
    await pump(async (chunk) => {
      if (sizeBytes + chunk.byteLength > maxBytes) {
        throw new RangeError(
          `Binary artifact exceeds ${maxBytes} bytes saveAs streaming limit; use browser_downloads for larger files`,
        );
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle!.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error('Short write while saving streamed artifact');
        offset += bytesWritten;
      }
      hash.update(chunk);
      sizeBytes += chunk.byteLength;
    });
    assertCurrent?.();
    if (sizeBytes !== meta.size) {
      throw new Error(
        `Streamed binary size mismatch: expected ${meta.size} bytes, received ${sizeBytes} bytes`,
      );
    }
    assertArtifactSizeBounds(sizeBytes, options);
    await handle.close();
    handle = undefined;
    assertCurrent?.();

    const { file: finalName, path: finalPath } = await commitStagedFile(
      tempPath,
      realDir,
      options,
      () => {
        assertCurrent?.();
      },
      onCommitStart,
    );
    committed = true;

    const mediaType = meta.mediaType || inferMediaType(options.name, 'application/octet-stream');
    return {
      file: finalName,
      path: finalPath,
      sizeBytes,
      sha256: hash.digest('hex'),
      mediaType,
    };
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (!committed && tempPath) await removeTempFile(tempPath);
  }
}
