import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { readBoundedRegularFile } from '../fs-utils.ts';

const MAX_CLI_JSON_INPUT_BYTES = 1_048_576;

export interface ParsedArgv {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

export type CliStdin = AsyncIterable<Uint8Array | string> | string;

export interface ParseOptionsSpec {
  readonly boolFlags: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  /** All known flags across CLI commands so unsupported-vs-unknown error wording stays accurate. */
  readonly knownBoolFlags?: ReadonlySet<string>;
  readonly knownValueFlags?: ReadonlySet<string>;
  /** Command label for unsupported-option errors (e.g. "close", "call", "act"). */
  readonly commandLabel: string;
}

function parseBoolLiteral(flag: string, raw: string): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new TypeError(`Invalid boolean value for ${flag}: expected true or false`);
}

/**
 * Parses CLI subcommand tokens with support for `--` end-of-options, `--key=value`,
 * strict duplicate rejection, and missing-value detection (preventing `--text --json` swallowing).
 */
export function parseArgv(args: readonly string[], spec: ParseOptionsSpec): ParsedArgv {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const hasInlineValue = eqIdx > 2;
    const name = hasInlineValue ? arg.slice(0, eqIdx) : arg;
    const inlineValue = hasInlineValue ? arg.slice(eqIdx + 1) : undefined;

    const isAllowedBool = spec.boolFlags.has(name);
    const isAllowedValue = spec.valueFlags.has(name);

    if (!isAllowedBool && !isAllowedValue) {
      const isKnownElsewhere =
        Boolean(spec.knownBoolFlags?.has(name)) || Boolean(spec.knownValueFlags?.has(name));
      if (isKnownElsewhere) {
        throw new TypeError(`Option ${name} is not supported by stealthcdp ${spec.commandLabel}`);
      }
      throw new TypeError(`Unknown option: ${name}`);
    }

    if (flags.has(name)) {
      throw new TypeError(`Duplicate option: ${name}`);
    }

    if (isAllowedBool) {
      flags.set(name, hasInlineValue ? parseBoolLiteral(name, inlineValue!) : true);
      continue;
    }

    if (hasInlineValue) {
      flags.set(name, inlineValue!);
      continue;
    }

    const next = args[++i];
    if (next === undefined || next.startsWith('--')) {
      throw new TypeError(
        `Missing value for ${name}${next !== undefined ? ` (use ${name}=<value> if the value starts with "--")` : ''}`,
      );
    }
    flags.set(name, next);
  }

  return { flags, positionals };
}

function takeFlag(
  flags: Map<string, string | boolean>,
  name: string,
): string | boolean | undefined {
  const value = flags.get(name);
  if (value !== undefined) flags.delete(name);
  return value;
}

export function takeStringFlag(
  flags: Map<string, string | boolean>,
  name: string,
): string | undefined {
  const value = takeFlag(flags, name);
  return typeof value === 'string' ? value : undefined;
}

export function takeBoolFlag(
  flags: Map<string, string | boolean>,
  name: string,
): boolean | undefined {
  const value = takeFlag(flags, name);
  return typeof value === 'boolean' ? value : undefined;
}

export function parseNumberFlag(flag: string, raw: string): number {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (!trimmed || !Number.isFinite(num)) {
    throw new TypeError(`Invalid numeric value for ${flag}: ${raw}`);
  }
  return num;
}

export function parseJsonFlag(flag: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new TypeError(`Invalid JSON value for ${flag}`);
  }
}

function parseCsvListFlag(flag: string, raw: string): string[] {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) {
    throw new TypeError(`Expected a non-empty comma-separated list for ${flag}`);
  }
  return parts;
}

export type FlagSpec = string | readonly [key: string, kind: 'bool' | 'number' | 'csv'];

export function pickFlags(
  flags: Map<string, string | boolean>,
  target: Record<string, unknown>,
  map: Record<string, FlagSpec>,
): void {
  for (const [flag, spec] of Object.entries(map)) {
    const value = flags.get(flag);
    if (value === undefined) continue;
    flags.delete(flag);
    if (typeof spec === 'string') {
      if (typeof value === 'string') target[spec] = value;
      continue;
    }
    const [key, kind] = spec;
    if (kind === 'bool') {
      if (typeof value === 'boolean') target[key] = value;
    } else if (typeof value === 'string') {
      if (kind === 'number') target[key] = parseNumberFlag(flag, value);
      else target[key] = parseCsvListFlag(flag, value);
    }
  }
}

/**
 * Parses a tri-state boolean flag pair such as (`--visible` / `--no-visible`) or
 * (`--enabled` / `--disabled`), supporting `--positive=true|false` and rejecting conflicts.
 */
export function takeTriStateBool(
  flags: Map<string, string | boolean>,
  positiveFlag: string,
  negativeFlag: string,
): boolean | undefined {
  const pos = takeBoolFlag(flags, positiveFlag);
  const neg = takeBoolFlag(flags, negativeFlag);
  if (pos !== undefined && neg !== undefined) {
    throw new TypeError(`Specify either ${positiveFlag} or ${negativeFlag}, not both`);
  }
  if (neg === true) return false;
  if (neg === false) return true;
  return pos;
}

export function parseEndpointArg(raw: string): { ref: string } | { x: number; y: number } {
  if (/^e\d+$/.test(raw)) return { ref: raw };
  const coords = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (coords) return { x: Number(coords[1]), y: Number(coords[2]) };
  throw new TypeError(`Expected element ref (e.g. e12) or x,y coordinates, got: ${raw}`);
}

export interface FrameTargetArgs {
  frameId?: string;
  frame?: { name?: string; url?: string };
}

/** Parses mutually exclusive `--frame` (frameId) vs `--frame-name` / `--frame-url` (logical frame). */
export function takeFrameFlags(flags: Map<string, string | boolean>): FrameTargetArgs {
  const frameId = takeStringFlag(flags, '--frame');
  const frameName = takeStringFlag(flags, '--frame-name');
  const frameUrl = takeStringFlag(flags, '--frame-url');
  const hasLogical = frameName !== undefined || frameUrl !== undefined;
  if (frameId !== undefined && hasLogical) {
    throw new TypeError('Specify either --frame (frameId) or --frame-name/--frame-url, not both');
  }
  if (frameId !== undefined) return { frameId };
  if (hasLogical) {
    return {
      frame: {
        ...(frameName !== undefined ? { name: frameName } : {}),
        ...(frameUrl !== undefined ? { url: frameUrl } : {}),
      },
    };
  }
  return {};
}

export function hasAnyFrameTarget(frame: FrameTargetArgs): boolean {
  return frame.frameId !== undefined || frame.frame !== undefined;
}

export interface LocatorParseResult {
  target?: Record<string, unknown>;
}

/**
 * Parses structured locator flags (`--role`, `--name`, `--text`, `--css`, `--xpath`, `--exact`).
 * When `positionalCss` is provided, a positional CSS selector participates in exclusivity checks.
 */
export function takeLocatorFlags(
  flags: Map<string, string | boolean>,
  cmd: string,
  options: { positionalCss?: string } = {},
): LocatorParseResult {
  const roleVal = takeStringFlag(flags, '--role');
  const nameVal = takeStringFlag(flags, '--name');
  const xpathVal = takeStringFlag(flags, '--xpath');
  const textVal = takeStringFlag(flags, '--text');
  const cssVal = takeStringFlag(flags, '--css');
  const exactVal = takeBoolFlag(flags, '--exact');
  const exactOpt = exactVal === true ? { exact: true } : exactVal === false ? { exact: false } : {};

  const positionalCss = options.positionalCss;
  const primaryCount = [roleVal, xpathVal, textVal, cssVal, positionalCss].filter(
    (v) => v !== undefined,
  ).length;

  if (primaryCount > 1) {
    throw new TypeError(`Specify only one locator in stealthcdp ${cmd}`);
  }
  if (nameVal !== undefined && roleVal === undefined) {
    throw new TypeError(`Option --name requires --role in stealthcdp ${cmd}`);
  }
  if (exactVal !== undefined && roleVal === undefined && textVal === undefined) {
    throw new TypeError(`Option --exact requires --role or --text in stealthcdp ${cmd}`);
  }
  if (primaryCount === 0) return {};

  if (roleVal !== undefined) {
    return {
      target: {
        role: roleVal,
        ...(nameVal !== undefined ? { name: nameVal } : {}),
        ...exactOpt,
      },
    };
  }
  if (xpathVal !== undefined) return { target: { xpath: xpathVal } };
  if (textVal !== undefined) return { target: { text: textVal, ...exactOpt } };
  if (cssVal !== undefined) return { target: { css: cssVal } };
  return { target: { css: positionalCss } };
}

/** Parses mutually exclusive `--snap`, `--diff`, and `--snapshot <json>` post-action options. */
export function takePostSnapshotFlags(flags: Map<string, string | boolean>): unknown | undefined {
  const snapVal = takeBoolFlag(flags, '--snap');
  const diffVal = takeBoolFlag(flags, '--diff');
  const snapshotRaw = takeStringFlag(flags, '--snapshot');
  const count = [snapVal !== undefined, diffVal !== undefined, snapshotRaw !== undefined].filter(
    Boolean,
  ).length;
  if (count > 1) {
    throw new TypeError('Specify at most one of --snap, --diff, or --snapshot');
  }
  if (diffVal !== undefined) {
    return diffVal ? { mode: 'diff' } : false;
  }
  if (snapVal !== undefined) {
    return snapVal;
  }
  if (snapshotRaw !== undefined) {
    const parsed = parseJsonFlag('--snapshot', snapshotRaw);
    if (
      typeof parsed !== 'boolean' &&
      (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    ) {
      throw new TypeError('Option --snapshot requires a JSON boolean or object');
    }
    return parsed;
  }
  return undefined;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cancelledInputError(label: string, signal: AbortSignal): Error {
  const cause = signal.reason instanceof Error ? signal.reason : undefined;
  return new Error(`CLI input cancelled while reading stealthcdp ${label}`, { cause });
}

/**
 * Reads raw UTF-8 text from stdin (bounded by `MAX_CLI_JSON_INPUT_BYTES`, fatal UTF-8, preserves BOM).
 * Releases the CLI's stdin on early exit without destroying caller-owned streams.
 */
async function readBoundedStdin(
  source: CliStdin,
  label: string,
  signal?: AbortSignal,
  stdinFlag = '--stdin',
): Promise<string> {
  if (signal?.aborted) throw cancelledInputError(label, signal);
  if (typeof source === 'string') {
    if (Buffer.byteLength(source, 'utf8') > MAX_CLI_JSON_INPUT_BYTES) {
      throw new RangeError(`${label} ${stdinFlag} input exceeds ${MAX_CLI_JSON_INPUT_BYTES} bytes`);
    }
    return source;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let pendingHighSurrogate = '';
  const pushBytes = (buf: Buffer): void => {
    total += buf.length;
    if (total > MAX_CLI_JSON_INPUT_BYTES) {
      throw new RangeError(`${label} ${stdinFlag} input exceeds ${MAX_CLI_JSON_INPUT_BYTES} bytes`);
    }
    if (buf.length > 0) chunks.push(buf);
  };
  const iter =
    source instanceof Readable
      ? source.iterator({ destroyOnReturn: false })
      : source[Symbol.asyncIterator]();
  let completedEof = false;
  let cleanupAbort: (() => void) | undefined;
  const abortRace = signal
    ? new Promise<never>((_, reject) => {
        const onAbort = () => reject(cancelledInputError(label, signal));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      })
    : undefined;
  try {
    while (true) {
      const nextPromise = iter.next();
      const step = abortRace ? await Promise.race([nextPromise, abortRace]) : await nextPromise;
      if (step.done) {
        if (pendingHighSurrogate) {
          pushBytes(Buffer.from(pendingHighSurrogate, 'utf8'));
          pendingHighSurrogate = '';
        }
        completedEof = true;
        break;
      }
      const chunk = step.value;
      if (typeof chunk === 'string') {
        let str = pendingHighSurrogate + chunk;
        pendingHighSurrogate = '';
        if (str.length > 0) {
          const last = str.charCodeAt(str.length - 1);
          if (last >= 0xd800 && last <= 0xdbff) {
            pendingHighSurrogate = str.slice(-1);
            str = str.slice(0, -1);
          }
        }
        if (str.length > 0) pushBytes(Buffer.from(str, 'utf8'));
      } else {
        if (chunk.byteLength === 0) continue;
        if (pendingHighSurrogate) {
          pushBytes(Buffer.from(pendingHighSurrogate, 'utf8'));
          pendingHighSurrogate = '';
        }
        pushBytes(Buffer.from(chunk));
      }
    }
  } finally {
    cleanupAbort?.();
    if (!completedEof) {
      const pausable = source as { pause?: () => void };
      if (typeof pausable.pause === 'function') pausable.pause();
      // return() may wait behind a pending next() while the producer keeps the pipe open.
      void iter.return?.().catch(() => {});
      if (source === process.stdin) process.stdin.destroy();
    }
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

/** Reads raw UTF-8 text from a local JSON file (bounded by `MAX_CLI_JSON_INPUT_BYTES`, fatal UTF-8, preserves BOM). */
async function readBoundedJsonFile(
  filePath: string,
  label: string,
  signal?: AbortSignal,
  fileFlag = '--file',
): Promise<string> {
  const raw = await readBoundedRegularFile(resolve(filePath), {
    maxBytes: MAX_CLI_JSON_INPUT_BYTES,
    signal,
    onNotRegular: () => new TypeError(`${label} ${fileFlag} must be a regular file: ${filePath}`),
    onExceed: () =>
      new RangeError(`${label} ${fileFlag} input exceeds ${MAX_CLI_JSON_INPUT_BYTES} bytes`),
    onAbort: (abortSignal) => cancelledInputError(label, abortSignal),
  });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
}

interface JsonInputFlagNames {
  inline: string;
  stdin: string;
  file: string;
}

export interface JsonInputSource {
  inline?: string;
  fromStdin: boolean;
  filePath?: string;
  stdin: CliStdin;
  label: string;
  required: boolean;
  signal?: AbortSignal;
  flags?: JsonInputFlagNames;
}

/**
 * Reads a JSON value from mutually exclusive inline / stdin / file input sources.
 * Returns `undefined` when `required` is false and no source was provided.
 */
export async function readJsonInput(source: JsonInputSource): Promise<unknown> {
  const inlineFlag = source.flags?.inline ?? 'inline JSON';
  const stdinFlag = source.flags?.stdin ?? '--stdin';
  const fileFlag = source.flags?.file ?? '--file';
  const count = [
    source.inline !== undefined,
    source.fromStdin,
    source.filePath !== undefined,
  ].filter(Boolean).length;
  if (count > 1) {
    throw new TypeError(
      `Specify at most one JSON input source (${inlineFlag}, ${stdinFlag}, or ${fileFlag}) for stealthcdp ${source.label}`,
    );
  }
  if (count === 0) {
    if (source.required) {
      throw new TypeError(
        `stealthcdp ${source.label} requires a JSON object (inline argument, ${stdinFlag}, or ${fileFlag} <path>)`,
      );
    }
    return undefined;
  }

  let text: string;
  let emptyError: TypeError;
  if (source.fromStdin) {
    text = await readBoundedStdin(source.stdin, source.label, source.signal, stdinFlag);
    emptyError = new TypeError(`No JSON received on stdin for stealthcdp ${source.label}`);
  } else if (source.filePath !== undefined) {
    if (!source.filePath.trim()) {
      throw new TypeError(
        `Option ${fileFlag} requires a non-empty path in stealthcdp ${source.label}`,
      );
    }
    text = await readBoundedJsonFile(source.filePath, source.label, source.signal, fileFlag);
    emptyError = new TypeError(`Empty JSON file for stealthcdp ${source.label}`);
  } else {
    if (Buffer.byteLength(source.inline!, 'utf8') > MAX_CLI_JSON_INPUT_BYTES) {
      throw new RangeError(
        `${source.label} ${inlineFlag} exceeds ${MAX_CLI_JSON_INPUT_BYTES} bytes`,
      );
    }
    text = source.inline!;
    emptyError = new TypeError(`Empty JSON argument for stealthcdp ${source.label}`);
  }

  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }
  if (!/[^ \t\r\n]/.test(text)) {
    throw emptyError;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new TypeError(`Invalid JSON input for stealthcdp ${source.label}`);
  }
}
