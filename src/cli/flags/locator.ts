import { takeBoolFlag, takeStringFlag } from '../parse.ts';

export const FRAME_VALUE = ['--frame', '--frame-name', '--frame-url'] as const;
export const LOCATOR_BOOL = ['--exact'] as const;
export const LOCATOR_VALUE = ['--role', '--name', '--text', '--css', '--xpath'] as const;

export const LOCATOR_HELP_OPTIONS = [
  '--css / --role / --text / --xpath   dynamic target locator (--name <n> with --role; --exact with --role or --text)',
] as const;

export const FRAME_HELP_OPTIONS = [
  '--frame / --frame-name / --frame-url  child frame scope (with dynamic locator / condition)',
] as const;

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

interface LocatorParseResult {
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
