import {
  MAX_SNAPSHOT_VALUE_CHARS,
  parseSnapshotRoot,
  type SnapshotMode,
} from '../../mcp/snapshot/index.ts';
import {
  parseJsonFlag,
  pickFlags,
  takeBoolFlag,
  takeStringFlag,
  takeTriStateBool,
} from '../parse.ts';
import { takeFrameFlags } from './locator.ts';

const VALID_SNAP_MODES = new Set<string>(['interactive', 'viewport', 'full', 'diff']);

export const POST_SNAP_BOOL = ['--snap', '--diff'] as const;
export const POST_SNAP_VALUE = ['--snapshot'] as const;

export const SNAP_BOOL = [
  '--full',
  '--viewport',
  '--diff',
  '--boxes',
  '--no-boxes',
  '--frame-list',
  '--no-frame-list',
  '--exclude-disabled',
  '--exclude-readonly',
  '--exclude-offscreen',
  '--include-viewport-churn',
] as const;

export const SNAP_VALUE = [
  '--mode',
  '--since',
  '--root',
  '--root-css',
  '--roles',
  '--exclude-roles',
  '--max-value-length',
  '--limit',
  '--offset',
] as const;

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

/** Parses `stealthcdp snap` options into `browser_snapshot` arguments with static conflict checks. */
export function applySnapFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
): void {
  const rawMode = takeStringFlag(flags, '--mode');
  const wantDiff = takeBoolFlag(flags, '--diff') === true;
  const wantFull = takeBoolFlag(flags, '--full') === true;
  const wantViewport = takeBoolFlag(flags, '--viewport') === true;
  const modeSelectors = [rawMode !== undefined, wantDiff, wantFull, wantViewport].filter(
    Boolean,
  ).length;
  if (modeSelectors > 1) {
    throw new TypeError(
      rawMode !== undefined
        ? 'Specify at most one of --mode, --diff, --full, or --viewport in snap'
        : 'Specify at most one of --diff, --full, or --viewport in snap',
    );
  }
  let explicitMode: SnapshotMode | undefined;
  if (rawMode !== undefined) {
    if (!VALID_SNAP_MODES.has(rawMode)) {
      throw new TypeError(
        `Invalid --mode value ${JSON.stringify(rawMode)} in snap (expected interactive, viewport, full, or diff)`,
      );
    }
    explicitMode = rawMode as SnapshotMode;
  } else if (wantDiff) {
    explicitMode = 'diff';
  } else if (wantFull) {
    explicitMode = 'full';
  } else if (wantViewport) {
    explicitMode = 'viewport';
  }
  const boxes = takeTriStateBool(flags, '--boxes', '--no-boxes');
  if (boxes !== undefined) toolArgs.includeBoxes = boxes;
  const frameList = takeTriStateBool(flags, '--frame-list', '--no-frame-list');
  if (frameList !== undefined) toolArgs.includeFrameList = frameList;
  Object.assign(toolArgs, takeFrameFlags(flags));
  pickFlags(flags, toolArgs, {
    '--exclude-disabled': ['excludeDisabled', 'bool'],
    '--exclude-readonly': ['excludeReadonly', 'bool'],
    '--exclude-offscreen': ['excludeOffscreen', 'bool'],
    '--include-viewport-churn': ['includeViewportChurn', 'bool'],
    '--since': 'since',
    '--root': 'root',
    '--root-css': 'rootCss',
    '--roles': ['roles', 'csv'],
    '--exclude-roles': ['excludeRoles', 'csv'],
    '--max-value-length': ['maxValueLength', 'number'],
    '--limit': ['limit', 'number'],
    '--offset': ['offset', 'number'],
  });
  if (toolArgs.maxValueLength !== undefined) {
    const n = toolArgs.maxValueLength as number;
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SNAPSHOT_VALUE_CHARS) {
      throw new RangeError(
        `Option --max-value-length must be an integer between 0 and ${MAX_SNAPSHOT_VALUE_CHARS}`,
      );
    }
  }
  if (explicitMode !== undefined) {
    toolArgs.mode = explicitMode;
  } else if (toolArgs.since === undefined) {
    toolArgs.mode = 'interactive';
  }
  if (toolArgs.roles !== undefined && toolArgs.excludeRoles !== undefined) {
    throw new TypeError('Specify either --roles or --exclude-roles in stealthcdp snap, not both');
  }
  if (toolArgs.root !== undefined && toolArgs.rootCss !== undefined) {
    throw new TypeError('Specify either --root or --root-css in stealthcdp snap, not both');
  }
  if (toolArgs.rootCss !== undefined) {
    parseSnapshotRoot(
      {
        root: toolArgs.root as string | undefined,
        rootCss: toolArgs.rootCss as string | undefined,
        mode: toolArgs.mode as SnapshotMode | undefined,
        since: toolArgs.since as string | undefined,
        offset: toolArgs.offset as number | undefined,
      },
      'snap',
    );
  }
}
