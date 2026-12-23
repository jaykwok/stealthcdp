import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  type FileHandle,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HARDLINK_UNSUPPORTED } from '../browser/download.ts';
import { readBoundedRegularFile, removeTempFile, writeExclusiveFile } from '../fs-utils.ts';

const MAX_TEXT_FILE_CHARS = 100_000;
const MAX_TEXT_FILE_BYTES = 400_000;

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Ensures `dir` exists and returns its canonical realpath, checking `checkAbort` between syscalls. */
export async function resolveContainedDownloadDir(
  dir: string,
  checkAbort?: () => void,
): Promise<string> {
  checkAbort?.();
  const resolvedDir = resolve(dir);
  await mkdir(resolvedDir, { recursive: true });
  checkAbort?.();
  const realDir = await realpath(resolvedDir);
  checkAbort?.();
  return realDir;
}

/** Verifies that `fileName` resolves to a direct child inside `realDir` with zero path traversal. */
export function assertDirectDownloadDest(
  realDir: string,
  fileName: string,
  errorMessage = 'saveAs.name must stay directly inside downloadDir',
): string {
  const dest = resolve(realDir, fileName);
  const rel = relative(normalizePathForCompare(realDir), normalizePathForCompare(dest));
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.includes('/') ||
    rel.includes('\\') ||
    rel.includes(sep) ||
    isAbsolute(rel)
  ) {
    throw new TypeError(errorMessage);
  }
  return dest;
}

/** Allocates an exclusive empty sibling `.tmp` file handle inside `realDir`. */
export async function openStagingFile(
  realDir: string,
  mode = 0o600,
  checkAbort?: () => void,
): Promise<{ tempPath: string; handle: FileHandle }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    checkAbort?.();
    const candidate = resolve(realDir, `.stealthcdp-${process.pid}-${randomUUID()}.tmp`);
    try {
      const handle = await open(candidate, 'wx', mode);
      return { tempPath: candidate, handle };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error('Could not allocate exclusive temporary staging file');
}

/** Writes `bytes` to a unique exclusive sibling `.tmp` file inside `realDir`. */
export async function writeStagingFile(
  realDir: string,
  bytes: Uint8Array,
  mode = 0o600,
  checkAbort?: () => void,
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    checkAbort?.();
    const candidate = resolve(realDir, `.stealthcdp-${process.pid}-${randomUUID()}.tmp`);
    try {
      await writeExclusiveFile(candidate, bytes, mode);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error('Could not allocate exclusive temporary staging file');
}

function splitStemExt(filename: string): { stem: string; ext: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { stem: filename, ext: '' };
  return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

/**
 * Commits a staged temp file into `realDir`: atomic `rename` when `overwrite: true`, or atomic
 * exclusive `link` (falling back to `COPYFILE_EXCL` only when hard links are unsupported) with
 * `stem (N).ext` deduplication when `overwrite` is falsy.
 */
export async function commitStagedFile(
  tempPath: string,
  realDir: string,
  options: { name: string; overwrite?: boolean },
  checkBeforeCommit: () => void,
  onCommitStart?: (commit: Promise<void>) => void,
): Promise<{ file: string; path: string }> {
  let finalName = options.name;
  let finalPath = assertDirectDownloadDest(realDir, finalName);

  if (options.overwrite) {
    checkBeforeCommit();
    const committing = rename(tempPath, finalPath);
    onCommitStart?.(committing);
    await committing;
    return { file: finalName, path: finalPath };
  }

  const { stem, ext } = splitStemExt(options.name);
  let written = false;
  for (let attempt = 0; attempt <= 1000; attempt++) {
    checkBeforeCommit();
    finalName = attempt === 0 ? options.name : `${stem} (${attempt})${ext}`;
    finalPath = assertDirectDownloadDest(realDir, finalName);
    try {
      const linking = link(tempPath, finalPath);
      onCommitStart?.(linking);
      await linking;
      written = true;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code && HARDLINK_UNSUPPORTED.has(code)) {
        checkBeforeCommit();
        try {
          const copying = copyFile(tempPath, finalPath, fsConstants.COPYFILE_EXCL);
          onCommitStart?.(copying);
          await copying;
          written = true;
          break;
        } catch (copyErr) {
          if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw copyErr;
        }
      }
      throw error;
    }
  }
  if (!written) {
    throw new Error(`Could not allocate unique file name for ${options.name}`);
  }
  await removeTempFile(tempPath);
  return { file: finalName, path: finalPath };
}

/** Resolves and validates relative file paths strictly inside the host-configured `uploadDir`. */
export async function resolveUploadPaths(
  uploadDir: string | undefined,
  files: readonly string[],
): Promise<string[]> {
  if (!uploadDir) {
    throw new Error('Uploads are disabled; the host must configure an upload directory');
  }
  const root = await realpath(resolve(uploadDir)).catch((cause: unknown) => {
    throw new Error('The upload directory is not available', { cause });
  });
  const outside = (path: string) => {
    const inside = relative(root, path);
    return !inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  };
  return Promise.all(
    files.map(async (file) => {
      if (isAbsolute(file)) {
        throw new TypeError('Use a file name relative to the upload directory');
      }
      const path = join(root, file);
      if (outside(path)) throw new TypeError(`File is outside the upload directory: ${file}`);
      const real = await realpath(path).catch((cause: unknown) => {
        throw new Error(`Cannot read upload file: ${file}`, { cause });
      });
      if (outside(real)) throw new TypeError(`File is outside the upload directory: ${file}`);
      const info = await lstat(real).catch((cause: unknown) => {
        throw new Error(`Cannot read upload file: ${file}`, { cause });
      });
      if (!info.isFile() || info.nlink !== 1) {
        throw new TypeError(`Upload file must be a regular file without hard links: ${file}`);
      }
      return real;
    }),
  );
}

/**
 * Reads a strict UTF-8 text file inside the host-configured `uploadDir` for `fill`/`type`
 * `textFile` inputs, enforcing realpath containment, regular file, single link, byte/char limits.
 */
export async function readTextFileInDir(
  uploadDir: string | undefined,
  file: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  const [real] = await resolveUploadPaths(uploadDir, [file]);
  const raw = await readBoundedRegularFile(real!, {
    maxBytes: MAX_TEXT_FILE_BYTES,
    signal: options.signal,
    onNotRegular: () => new TypeError(`Text file must be a regular file: ${file}`),
    onExceed: (bytes) =>
      new RangeError(
        `Text file exceeds ${MAX_TEXT_FILE_BYTES} bytes limit (${bytes} bytes): ${file}`,
      ),
  });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new TypeError(`Text file is not valid UTF-8: ${file}`);
  }
  if (text.length > MAX_TEXT_FILE_CHARS) {
    throw new RangeError(
      `Text file exceeds ${MAX_TEXT_FILE_CHARS} characters limit (${text.length} chars): ${file}`,
    );
  }
  return text;
}
