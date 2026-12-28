import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { readBoundedRegularFile } from '../fs-utils.ts';

const MAX_CLI_JSON_INPUT_BYTES = 1_048_576;

/** Pure CLI operational switches that do not accept `--no-<flag>` negation. */
const NON_NEGATABLE_BOOL_FLAGS = new Set<string>([
  '--json',
  '--stdin',
  '--arg-stdin',
  '--clear-tag',
]);

function isNegatableBool(set: ReadonlySet<string> | undefined, positiveName: string): boolean {
  return Boolean(set?.has(positiveName)) && !NON_NEGATABLE_BOOL_FLAGS.has(positiveName);
}

interface ParsedArgv {
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
  positionals: string[];
}

export type CliStdin = AsyncIterable<Uint8Array | string> | string;

interface ParseOptionsSpec {
  readonly boolFlags: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  /** Repeatable value flags whose values are collected in invocation order. */
  readonly multiValueFlags?: ReadonlySet<string>;
  /** All known flags across CLI commands so unsupported-vs-unknown error wording stays accurate. */
  readonly knownBoolFlags?: ReadonlySet<string>;
  readonly knownValueFlags?: ReadonlySet<string>;
  readonly knownMultiValueFlags?: ReadonlySet<string>;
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
 * uniform `--no-<bool>` negation for all negatable boolean flags, repeatable multi-value
 * flags, strict duplicate/conflict rejection for single-value/bool flags, and missing-value
 * detection (preventing `--text --json` swallowing).
 */
export function parseArgv(args: readonly string[], spec: ParseOptionsSpec): ParsedArgv {
  const flags = new Map<string, string | boolean>();
  const negatedFlags = new Set<string>();
  const multiFlags = new Map<string, string[]>();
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
    const isAllowedMulti = spec.multiValueFlags?.has(name) === true;

    if (!isAllowedBool && !isAllowedValue && !isAllowedMulti) {
      if (name.startsWith('--no-') && name.length > 5) {
        const positiveName = `--${name.slice(5)}`;
        if (isNegatableBool(spec.boolFlags, positiveName)) {
          if (hasInlineValue) {
            throw new TypeError(
              `Option ${name} does not accept a value (use ${positiveName}=true|false or ${name})`,
            );
          }
          const nextAfterNeg = args[i + 1];
          if (nextAfterNeg === 'true' || nextAfterNeg === 'false') {
            throw new TypeError(
              `Option ${name} does not accept a value "${nextAfterNeg}" (use ${positiveName}=true|false, ${name}, or "-- ${nextAfterNeg}" for a positional argument)`,
            );
          }
          if (flags.has(positiveName)) {
            if (negatedFlags.has(positiveName)) {
              throw new TypeError(`Duplicate option: ${name}`);
            }
            throw new TypeError(`Specify either ${positiveName} or ${name}, not both`);
          }
          flags.set(positiveName, false);
          negatedFlags.add(positiveName);
          continue;
        }
        if (isNegatableBool(spec.knownBoolFlags, positiveName)) {
          throw new TypeError(`Option ${name} is not supported by stealthcdp ${spec.commandLabel}`);
        }
      }
      const isKnownElsewhere =
        Boolean(spec.knownBoolFlags?.has(name)) ||
        Boolean(spec.knownValueFlags?.has(name)) ||
        Boolean(spec.knownMultiValueFlags?.has(name));
      if (isKnownElsewhere) {
        throw new TypeError(`Option ${name} is not supported by stealthcdp ${spec.commandLabel}`);
      }
      throw new TypeError(`Unknown option: ${name}`);
    }

    if (!isAllowedMulti && flags.has(name)) {
      if (isAllowedBool && negatedFlags.has(name)) {
        throw new TypeError(`Specify either ${name} or --no-${name.slice(2)}, not both`);
      }
      throw new TypeError(`Duplicate option: ${name}`);
    }

    if (isAllowedBool) {
      if (hasInlineValue && NON_NEGATABLE_BOOL_FLAGS.has(name)) {
        throw new TypeError(`Option ${name} does not accept a value`);
      }
      if (!hasInlineValue) {
        const nextAfterBool = args[i + 1];
        if (nextAfterBool === 'true' || nextAfterBool === 'false') {
          if (NON_NEGATABLE_BOOL_FLAGS.has(name)) {
            throw new TypeError(
              `Option ${name} does not accept a value "${nextAfterBool}" (use "-- ${nextAfterBool}" for a positional argument)`,
            );
          }
          throw new TypeError(
            `Option ${name} does not accept a space-separated value "${nextAfterBool}" (use ${name}=${nextAfterBool}, --no-${name.slice(2)}, or "-- ${nextAfterBool}" for a positional argument)`,
          );
        }
      }
      flags.set(name, hasInlineValue ? parseBoolLiteral(name, inlineValue!) : true);
      continue;
    }

    let val: string;
    if (hasInlineValue) {
      val = inlineValue!;
    } else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new TypeError(
          `Missing value for ${name}${next !== undefined ? ` (use ${name}=<value> if the value starts with "--")` : ''}`,
        );
      }
      val = next;
    }

    if (isAllowedMulti) {
      let list = multiFlags.get(name);
      if (!list) {
        list = [];
        multiFlags.set(name, list);
      }
      list.push(val);
    } else {
      flags.set(name, val);
    }
  }

  return { flags, multiFlags, positionals };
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

export function takeMultiStringFlag(multiFlags: Map<string, string[]>, name: string): string[] {
  const list = multiFlags.get(name);
  if (list !== undefined) multiFlags.delete(name);
  return list ?? [];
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

export function parseJsonObjectFlag(flag: string, raw: string): Record<string, unknown> {
  const parsed = parseJsonFlag(flag, raw);
  if (!isPlainObject(parsed)) {
    throw new TypeError(`Option ${flag} requires a JSON object`);
  }
  return parsed;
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

type FlagSpec = string | readonly [key: string, kind: 'bool' | 'number' | 'csv'];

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

export function parseEndpointArg(raw: string): { ref: string } | { x: number; y: number } {
  if (/^e\d+$/.test(raw)) return { ref: raw };
  const coords = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (coords) return { x: Number(coords[1]), y: Number(coords[2]) };
  throw new TypeError(`Expected element ref (e.g. e12) or x,y coordinates, got: ${raw}`);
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

/** Reads a local UTF-8 regular file with strict byte limit, fatal UTF-8 decoding, and AbortSignal support. */
export async function readBoundedUtf8File(
  filePath: string,
  label: string,
  fileFlag: string,
  maxBytes = MAX_CLI_JSON_INPUT_BYTES,
  signal?: AbortSignal,
  options: { ignoreBOM?: boolean } = {},
): Promise<string> {
  const raw = await readBoundedRegularFile(resolve(filePath), {
    maxBytes,
    signal,
    onNotRegular: () => new TypeError(`${label} ${fileFlag} must be a regular file: ${filePath}`),
    onExceed: () => new RangeError(`${label} ${fileFlag} input exceeds ${maxBytes} bytes`),
    onAbort: (abortSignal) => cancelledInputError(label, abortSignal),
  });
  try {
    return new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: options.ignoreBOM === true,
    }).decode(raw);
  } catch {
    throw new TypeError(`${label} ${fileFlag} is not valid UTF-8: ${filePath}`);
  }
}

interface JsonInputFlagNames {
  inline: string;
  stdin: string;
  file: string;
}

interface JsonInputSource {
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
    text = await readBoundedUtf8File(
      source.filePath,
      source.label,
      fileFlag,
      MAX_CLI_JSON_INPUT_BYTES,
      source.signal,
      { ignoreBOM: true },
    );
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
