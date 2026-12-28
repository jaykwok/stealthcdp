import { parseJsonObjectFlag, parseNumberFlag, takeStringFlag } from '../parse.ts';
import {
  hasAnyFrameTarget,
  takeFrameFlags,
  takeLocatorFlags,
  type FrameTargetArgs,
} from './locator.ts';

export const NAV_WAIT_VALUE = [
  '--wait-text',
  '--wait-css',
  '--wait-frame-name',
  '--wait-frame-url',
] as const;

export const NAV_WAIT_HELP_OPTIONS = [
  '--wait-text <text>          shorthand expect: wait until visible text appears',
  '--wait-css <selector>       shorthand expect: wait until CSS selector matches',
  '--wait-frame-name <name>    child iframe name for --wait-text/--wait-css',
  '--wait-frame-url <pat>      child iframe URL glob/substring for --wait-text/--wait-css',
] as const;

/** Shared condition object constructor used by both `wait` and navigation shorthand `--wait-*`. */
function buildTargetCondition(
  target: Record<string, unknown>,
  frameOpts: FrameTargetArgs,
  state?: string,
): Record<string, unknown> {
  return {
    target,
    ...(state !== undefined ? { state } : {}),
    ...frameOpts,
  };
}

/**
 * Parses `--expect <json>` or JSON-free `--wait-text`/`--wait-css` (optionally scoped by
 * `--wait-frame-name`/`--wait-frame-url`) for navigation commands, compiling to `toolArgs.expect`.
 */
export function applyNavExpectFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
  cmd: string,
): void {
  const expectRaw = takeStringFlag(flags, '--expect');
  const waitText = takeStringFlag(flags, '--wait-text');
  const waitCss = takeStringFlag(flags, '--wait-css');
  const waitFrameName = takeStringFlag(flags, '--wait-frame-name');
  const waitFrameUrl = takeStringFlag(flags, '--wait-frame-url');

  const hasWaitTarget = waitText !== undefined || waitCss !== undefined;
  const hasWaitFrame = waitFrameName !== undefined || waitFrameUrl !== undefined;

  if (expectRaw !== undefined && (hasWaitTarget || hasWaitFrame)) {
    throw new TypeError(
      `Cannot combine --expect with --wait-text/--wait-css/--wait-frame-* in stealthcdp ${cmd}`,
    );
  }
  if (waitText !== undefined && waitCss !== undefined) {
    throw new TypeError(`Specify at most one of --wait-text or --wait-css in stealthcdp ${cmd}`);
  }
  if (hasWaitFrame && !hasWaitTarget) {
    throw new TypeError(
      `Option --wait-frame-name/--wait-frame-url requires --wait-text or --wait-css in stealthcdp ${cmd}`,
    );
  }

  if (expectRaw !== undefined) {
    toolArgs.expect = parseJsonObjectFlag('--expect', expectRaw);
    return;
  }
  if (hasWaitTarget) {
    const target = waitText !== undefined ? { text: waitText } : { css: waitCss! };
    const frameOpts: FrameTargetArgs = hasWaitFrame
      ? {
          frame: {
            ...(waitFrameName !== undefined ? { name: waitFrameName } : {}),
            ...(waitFrameUrl !== undefined ? { url: waitFrameUrl } : {}),
          },
        }
      : {};
    toolArgs.expect = buildTargetCondition(target, frameOpts);
  }
}

/** Parses `stealthcdp wait` delay and condition flags into `browser_wait` tool arguments. */
export function applyWaitCommandFlags(
  flags: Map<string, string | boolean>,
  positionals: readonly string[],
  toolArgs: Record<string, unknown>,
): void {
  const msVal = takeStringFlag(flags, '--ms');
  if (msVal !== undefined) {
    toolArgs.ms = parseNumberFlag('--ms', msVal);
  }
  const frameOpts = takeFrameFlags(flags);
  const stateVal = takeStringFlag(flags, '--state');
  const stateOpt = stateVal !== undefined ? { state: stateVal } : {};
  const loc = takeLocatorFlags(flags, 'wait', {
    ...(positionals.length > 0 ? { positionalCss: positionals[0] } : {}),
  });
  const condCandidates: Array<Record<string, unknown>> = [];
  const refVal = takeStringFlag(flags, '--ref');
  const urlVal = takeStringFlag(flags, '--url');
  const textGoneVal = takeStringFlag(flags, '--text-gone');
  const loadStateVal = takeStringFlag(flags, '--load-state');
  const hasElementTarget = loc.target !== undefined || refVal !== undefined;
  if (stateVal !== undefined && !hasElementTarget) {
    throw new TypeError(
      'Option --state applies only with --role, --xpath, --css, --text, or --ref in stealthcdp wait',
    );
  }
  if (loc.target !== undefined) {
    condCandidates.push(buildTargetCondition(loc.target, frameOpts, stateVal));
  }
  if (refVal !== undefined) {
    condCandidates.push({ ref: refVal, ...stateOpt, ...frameOpts });
  }
  if (urlVal !== undefined) {
    condCandidates.push({ url: urlVal, ...frameOpts });
  }
  if (textGoneVal !== undefined) {
    condCandidates.push({ textGone: textGoneVal, ...frameOpts });
  }
  if (loadStateVal !== undefined) {
    condCandidates.push({ loadState: loadStateVal, ...frameOpts });
  }
  if (condCandidates.length > 1) {
    throw new TypeError('Specify only one wait condition per stealthcdp wait invocation');
  }
  if (condCandidates.length === 0 && hasAnyFrameTarget(frameOpts)) {
    throw new TypeError(
      'Option --frame-id/--frame-name/--frame-url requires a wait condition in stealthcdp wait',
    );
  }
  if (msVal === undefined && condCandidates.length === 0) {
    throw new TypeError(
      'Usage: stealthcdp wait [css] | --ms <n> | --ref <e> | --text <t> | --text-gone <t> | --url <pat> | --load-state <s>',
    );
  }
  if (condCandidates.length === 1) {
    toolArgs.condition = condCandidates[0];
  }
}
