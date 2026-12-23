import { parseSnapshotRoot, type SnapshotMode } from '../../mcp/snapshot/index.ts';
import {
  parseJsonFlag,
  pickFlags,
  takeBoolFlag,
  takeStringFlag,
  takeTriStateBool,
} from '../parse.ts';
import { takeFrameFlags } from './locator.ts';

export const POST_SNAP_BOOL = ['--snap', '--diff'] as const;
export const POST_SNAP_VALUE = ['--snapshot'] as const;

export const SNAP_BOOL = [
  '--full',
  '--viewport',
  '--diff',
  '--boxes',
  '--no-boxes',
  '--exclude-disabled',
  '--exclude-readonly',
  '--include-viewport-churn',
] as const;

export const SNAP_VALUE = [
  '--since',
  '--root',
  '--root-css',
  '--roles',
  '--exclude-roles',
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
  const wantDiff = takeBoolFlag(flags, '--diff') === true;
  const wantFull = takeBoolFlag(flags, '--full') === true;
  const wantViewport = takeBoolFlag(flags, '--viewport') === true;
  if ([wantDiff, wantFull, wantViewport].filter(Boolean).length > 1) {
    throw new TypeError('Specify at most one of --diff, --full, or --viewport in snap');
  }
  const explicitMode: SnapshotMode | undefined = wantDiff
    ? 'diff'
    : wantFull
      ? 'full'
      : wantViewport
        ? 'viewport'
        : undefined;
  const boxes = takeTriStateBool(flags, '--boxes', '--no-boxes');
  if (boxes !== undefined) toolArgs.includeBoxes = boxes;
  Object.assign(toolArgs, takeFrameFlags(flags));
  pickFlags(flags, toolArgs, {
    '--exclude-disabled': ['excludeDisabled', 'bool'],
    '--exclude-readonly': ['excludeReadonly', 'bool'],
    '--include-viewport-churn': ['includeViewportChurn', 'bool'],
    '--since': 'since',
    '--root': 'root',
    '--root-css': 'rootCss',
    '--roles': ['roles', 'csv'],
    '--exclude-roles': ['excludeRoles', 'csv'],
    '--limit': ['limit', 'number'],
    '--offset': ['offset', 'number'],
  });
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
