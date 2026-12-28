import { validateScriptArgValue } from '../../runtime/validation.ts';
import {
  isPlainObject,
  parseNumberFlag,
  pickFlags,
  readBoundedUtf8File,
  readJsonInput,
  takeBoolFlag,
  takeMultiStringFlag,
  takeStringFlag,
  type CliStdin,
} from '../parse.ts';
import { CONN_BOOL, CONN_VALUE, TAB_TIMEOUT_VALUE } from './connection.ts';
import { FRAME_VALUE, takeFrameFlags } from './locator.ts';
import { POST_SNAP_VALUE, takePostSnapshotFlags } from './snapshot.ts';

const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Generous UTF-8 byte ceiling before checking the 32,768 UTF-16 JSON char `scriptArgSchema` cap. */
const MAX_ARG_TEXT_FILE_BYTES = 131_072;

export const SCRIPT_BOOL = [...CONN_BOOL, '--overwrite', '--arg-stdin'] as const;

export const SCRIPT_VALUE = [
  ...CONN_VALUE,
  ...TAB_TIMEOUT_VALUE,
  ...FRAME_VALUE,
  '--ref',
  '--arg',
  '--arg-file',
  '--world',
  '--save-as',
  '--encoding',
  '--min-bytes',
  '--expected-bytes',
  ...POST_SNAP_VALUE,
] as const;

export const SCRIPT_MULTI = ['--arg-kv', '--arg-text'] as const;

export function applySaveAsFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
  options: { allowEncoding?: boolean } = {},
): void {
  const allowEncoding = options.allowEncoding ?? true;
  const saveAsName = takeStringFlag(flags, '--save-as');
  const overwrite = takeBoolFlag(flags, '--overwrite');
  const encoding = allowEncoding ? takeStringFlag(flags, '--encoding') : undefined;
  const minBytesRaw = takeStringFlag(flags, '--min-bytes');
  const expectedBytesRaw = takeStringFlag(flags, '--expected-bytes');
  if (
    (overwrite !== undefined ||
      encoding !== undefined ||
      minBytesRaw !== undefined ||
      expectedBytesRaw !== undefined) &&
    saveAsName === undefined
  ) {
    throw new TypeError(
      allowEncoding
        ? '--overwrite, --encoding, --min-bytes, and --expected-bytes require --save-as <name>'
        : '--overwrite, --min-bytes, and --expected-bytes require --save-as <name>',
    );
  }
  if (saveAsName !== undefined) {
    const saveAs: Record<string, unknown> = { name: saveAsName };
    if (overwrite === true) saveAs.overwrite = true;
    else if (overwrite === false) saveAs.overwrite = false;
    if (encoding !== undefined) saveAs.encoding = encoding;
    if (minBytesRaw !== undefined) saveAs.minBytes = parseNumberFlag('--min-bytes', minBytesRaw);
    if (expectedBytesRaw !== undefined) {
      saveAs.expectedBytes = parseNumberFlag('--expected-bytes', expectedBytesRaw);
    }
    toolArgs.saveAs = saveAs;
  }
}

function parseKeyPair(flag: '--arg-kv' | '--arg-text', raw: string): [key: string, value: string] {
  const eq = raw.indexOf('=');
  if (eq <= 0) {
    throw new TypeError(`Option ${flag} expects <key=value>, got: ${raw}`);
  }
  const key = raw.slice(0, eq);
  const value = raw.slice(eq + 1);
  if (FORBIDDEN_ARG_KEYS.has(key)) {
    throw new TypeError(`Forbidden script argument key in ${flag}: "${key}"`);
  }
  return [key, value];
}

export async function applyScriptExecutionFlags(
  flags: Map<string, string | boolean>,
  multiFlags: Map<string, string[]>,
  toolArgs: Record<string, unknown>,
  cmd: 'eval' | 'run',
  assertNoRemainingFlags: (label?: string) => void,
  stdin: CliStdin,
  signal?: AbortSignal,
): Promise<void> {
  Object.assign(toolArgs, takeFrameFlags(flags));
  pickFlags(flags, toolArgs, { '--ref': 'ref' });
  const inlineArg = takeStringFlag(flags, '--arg');
  const argFile = takeStringFlag(flags, '--arg-file');
  const argFromStdin = takeBoolFlag(flags, '--arg-stdin') === true;
  const rawKv = takeMultiStringFlag(multiFlags, '--arg-kv');
  const rawText = takeMultiStringFlag(multiFlags, '--arg-text');
  const world = takeStringFlag(flags, '--world');
  if (world !== undefined) {
    if (world !== 'isolated' && world !== 'main') {
      throw new TypeError(
        `Invalid --world value ${JSON.stringify(world)} in stealthcdp ${cmd} (expected isolated or main)`,
      );
    }
    toolArgs.world = world;
  }
  applySaveAsFlags(flags, toolArgs);
  const snapshot = takePostSnapshotFlags(flags);
  if (snapshot !== undefined) toolArgs.snapshot = snapshot;
  assertNoRemainingFlags(cmd);

  // Pre-validate repeatable shortcut entries BEFORE touching stdin or disk files.
  const seenKeys = new Set<string>();
  const kvEntries: Array<[string, string]> = [];
  for (const raw of rawKv) {
    const [key, value] = parseKeyPair('--arg-kv', raw);
    if (seenKeys.has(key)) {
      throw new TypeError(`Duplicate script argument key "${key}" in stealthcdp ${cmd}`);
    }
    seenKeys.add(key);
    kvEntries.push([key, value]);
  }
  const textEntries: Array<[string, string]> = [];
  for (const raw of rawText) {
    const [key, filePath] = parseKeyPair('--arg-text', raw);
    if (!filePath.trim()) {
      throw new TypeError(`Option --arg-text requires a non-empty file path for key "${key}"`);
    }
    if (seenKeys.has(key)) {
      throw new TypeError(`Duplicate script argument key "${key}" in stealthcdp ${cmd}`);
    }
    seenKeys.add(key);
    textEntries.push([key, filePath]);
  }

  const parsedArg = await readJsonInput({
    inline: inlineArg,
    fromStdin: argFromStdin,
    filePath: argFile,
    stdin,
    label: cmd,
    required: false,
    signal,
    flags: { inline: '--arg', stdin: '--arg-stdin', file: '--arg-file' },
  });

  const hasShortcuts = kvEntries.length > 0 || textEntries.length > 0;
  let finalArg: unknown = parsedArg;

  if (hasShortcuts) {
    if (parsedArg !== undefined && !isPlainObject(parsedArg)) {
      throw new TypeError(
        `Cannot combine --arg-kv/--arg-text with a non-object base argument in stealthcdp ${cmd}`,
      );
    }
    const merged: Record<string, unknown> = parsedArg ? { ...parsedArg } : {};
    for (const [key, value] of kvEntries) {
      merged[key] = value;
    }
    for (const [key, filePath] of textEntries) {
      merged[key] = await readBoundedUtf8File(
        filePath,
        cmd,
        '--arg-text',
        MAX_ARG_TEXT_FILE_BYTES,
        signal,
      );
    }
    finalArg = merged;
  }

  if (finalArg !== undefined) {
    toolArgs.arg = validateScriptArgValue(finalArg);
  }
}
