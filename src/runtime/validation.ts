// Pure zero-dependency validation constants and helpers shared by CLI, runtime schemas,
// screenshot options, and fetch operations (zero browser/DOM/CDP/Zod/MCP imports).

export const DEFAULT_MAX_CONCURRENT_TABS = 4;
export const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;

export const MAX_SCRIPT_LENGTH = 32_768;
export const MAX_ARGUMENT_LENGTH = 32_768;
export const MAX_REJECT_CONTENT_TYPES = 20;

export const WAIT_UNTIL_VALUES = ['commit', 'domcontentloaded', 'load', 'networkidle'] as const;
export const WAIT_FOR_VALUES = ['none', 'auto', 'settle', 'load'] as const;
export const LOAD_STATE_VALUES = [
  'interactive',
  'complete',
  'domcontentloaded',
  'load',
  'networkidle',
] as const;

export interface FrameLocator {
  name?: string;
  url?: string;
}

export interface FrameTarget {
  frameId?: string;
  frame?: FrameLocator;
}

export interface LocatorInput {
  role?: string;
  name?: string;
  exact?: boolean;
  css?: string;
  text?: string;
  xpath?: string;
}

export type NormalizedLocator =
  | { kind: 'role'; role: string; name?: string; exact?: boolean }
  | { kind: 'css'; css: string }
  | { kind: 'text'; text: string; exact?: boolean }
  | { kind: 'xpath'; xpath: string };

export function hasExplicitFrameTarget(target: FrameTarget): boolean {
  return target.frameId !== undefined || target.frame !== undefined;
}

export function describeFrameTarget(target: FrameTarget): string {
  if (target.frame) return `frame ${JSON.stringify(target.frame)}`;
  if (target.frameId) return `frame ${target.frameId}`;
  return 'main frame';
}

/** Validates mutually exclusive `frameId` vs logical `frame` inputs before execution. */
export function validateFrameTarget(
  frameId: string | undefined,
  frame: FrameLocator | undefined,
  label = 'frame',
): FrameTarget {
  if (frameId !== undefined && frame !== undefined) {
    throw new TypeError(`Give either "frameId" or "frame", not both (${label})`);
  }
  if (frame !== undefined && frame.name === undefined && frame.url === undefined) {
    throw new TypeError(`"${label}" requires at least one of "name" or "url"`);
  }
  return {
    ...(frameId !== undefined ? { frameId } : {}),
    ...(frame !== undefined ? { frame } : {}),
  };
}

/** Normalizes a flat `LocatorInput` into a strict internal discriminated union. */
export function normalizeLocator(input: LocatorInput, label = 'target'): NormalizedLocator {
  const kinds = [
    input.role !== undefined,
    input.css !== undefined,
    input.text !== undefined,
    input.xpath !== undefined,
  ].filter(Boolean).length;
  if (kinds !== 1) {
    throw new TypeError(`${label} requires exactly one of "role", "css", "text", or "xpath"`);
  }
  if (input.name !== undefined && input.role === undefined) {
    throw new TypeError(`"name" in ${label} applies only with "role"`);
  }
  if (input.exact !== undefined && input.role === undefined && input.text === undefined) {
    throw new TypeError(`"exact" in ${label} applies only with "role" or "text"`);
  }
  if (input.role !== undefined) {
    const trimmedRole = input.role.trim();
    if (!trimmedRole) {
      throw new TypeError(`${label}.role requires a non-empty role`);
    }
    return {
      kind: 'role',
      role: trimmedRole,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.exact !== undefined ? { exact: input.exact } : {}),
    };
  }
  if (input.css !== undefined) {
    if (!input.css.trim()) throw new TypeError(`${label}.css requires a non-empty selector`);
    return { kind: 'css', css: input.css };
  }
  if (input.text !== undefined) {
    if (!input.text.trim()) throw new TypeError(`${label}.text requires non-empty text`);
    return {
      kind: 'text',
      text: input.text,
      ...(input.exact !== undefined ? { exact: input.exact } : {}),
    };
  }
  if (!input.xpath!.trim()) throw new TypeError(`${label}.xpath requires a non-empty expression`);
  return { kind: 'xpath', xpath: input.xpath! };
}

const MIME_PATTERN_RE = /^[a-z0-9!#$&^_.+-]+\/(?:\*|[a-z0-9!#$&^_.+-]+)$/;

/**
 * Validates and normalizes `rejectContentTypes` entries to deduplicated lowercase MIME types
 * (`type/subtype` or `type/*`).
 */
export function normalizeRejectContentTypes(
  input: readonly string[] | undefined,
): readonly string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError('rejectContentTypes must contain at least one MIME type');
  }
  if (input.length > MAX_REJECT_CONTENT_TYPES) {
    throw new RangeError(
      `rejectContentTypes supports at most ${MAX_REJECT_CONTENT_TYPES} MIME types`,
    );
  }
  const unique = new Set<string>();
  for (const raw of input) {
    const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!base || !MIME_PATTERN_RE.test(base) || raw.includes(';')) {
      throw new TypeError(
        `Invalid MIME pattern in rejectContentTypes: ${JSON.stringify(raw)} (use "type/subtype" or "type/*")`,
      );
    }
    unique.add(base);
  }
  return [...unique];
}

export function isJsonValue(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object': {
      if (seen.has(value)) return false;
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.every((item) => isJsonValue(item, seen));
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return false;
        return Object.values(value as Record<string, unknown>).every((item) =>
          isJsonValue(item, seen),
        );
      } finally {
        seen.delete(value);
      }
    }
    default:
      return false;
  }
}

export function validateScriptArgValue(value: unknown): unknown {
  try {
    if (isJsonValue(value)) {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined && serialized.length <= MAX_ARGUMENT_LENGTH) {
        return value;
      }
    }
  } catch {}
  throw new RangeError(`arg must be JSON data within ${MAX_ARGUMENT_LENGTH} JSON characters`);
}

export function validateScriptSourceValue(script: string): string {
  if (!script) {
    throw new RangeError('Script must be non-empty');
  }
  if (script.length > MAX_SCRIPT_LENGTH) {
    throw new RangeError(
      `Script length (${script.length}) exceeds maximum of ${MAX_SCRIPT_LENGTH} characters`,
    );
  }
  return script;
}
