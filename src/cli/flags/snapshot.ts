import { parseSnapshotRoot } from '../../runtime/snapshot/query.ts';
import type { SnapshotMode, SnapshotRootInput } from '../../runtime/snapshot/types.ts';
import { MAX_SNAPSHOT_VALUE_CHARS } from '../../runtime/snapshot/values.ts';
import { parseJsonFlag, pickFlags, takeBoolFlag, takeStringFlag } from '../parse.ts';
import { takeFrameFlags } from './locator.ts';

const VALID_SNAP_MODES = new Set<string>(['interactive', 'viewport', 'full', 'diff']);

export const POST_SNAP_VALUE = ['--snapshot'] as const;

export const SNAP_BOOL = [
  '--root-exact',
  '--include-boxes',
  '--include-frame-list',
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
  '--root-role',
  '--root-name',
  '--roles',
  '--exclude-roles',
  '--max-value-length',
  '--limit',
  '--offset',
] as const;

/** Parses `--snapshot <true|false|json>` post-action option. */
export function takePostSnapshotFlags(flags: Map<string, string | boolean>): unknown | undefined {
  const snapshotRaw = takeStringFlag(flags, '--snapshot');
  if (snapshotRaw === undefined) return undefined;
  const parsed = parseJsonFlag('--snapshot', snapshotRaw);
  if (
    typeof parsed !== 'boolean' &&
    (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
  ) {
    throw new TypeError('Option --snapshot requires a JSON boolean or object');
  }
  return parsed;
}

/** Parses `stealthcdp snap` options into `browser_snapshot` arguments with static conflict checks. */
export function applySnapFlags(
  flags: Map<string, string | boolean>,
  toolArgs: Record<string, unknown>,
): void {
  const rawMode = takeStringFlag(flags, '--mode');
  let explicitMode: SnapshotMode | undefined;
  if (rawMode !== undefined) {
    if (!VALID_SNAP_MODES.has(rawMode)) {
      throw new TypeError(
        `Invalid --mode value ${JSON.stringify(rawMode)} in snap (expected interactive, viewport, full, or diff)`,
      );
    }
    explicitMode = rawMode as SnapshotMode;
  }
  Object.assign(toolArgs, takeFrameFlags(flags));
  const rootRef = takeStringFlag(flags, '--root');
  const rootCss = takeStringFlag(flags, '--root-css');
  const rootRole = takeStringFlag(flags, '--root-role');
  const rootName = takeStringFlag(flags, '--root-name');
  const rootExact = takeBoolFlag(flags, '--root-exact');
  if (rootName !== undefined && rootRole === undefined) {
    throw new TypeError('Option --root-name requires --root-role in stealthcdp snap');
  }
  if (rootExact !== undefined && rootRole === undefined) {
    throw new TypeError('Option --root-exact requires --root-role in stealthcdp snap');
  }
  const rootSelectors = [
    rootRef !== undefined,
    rootCss !== undefined,
    rootRole !== undefined,
  ].filter(Boolean).length;
  if (rootSelectors > 1) {
    throw new TypeError(
      'Specify at most one of --root, --root-css, or --root-role in stealthcdp snap',
    );
  }
  if (rootRef !== undefined) {
    toolArgs.root = rootRef;
  } else if (rootRole !== undefined) {
    toolArgs.root = {
      role: rootRole,
      ...(rootName !== undefined ? { name: rootName } : {}),
      ...(rootExact !== undefined ? { exact: rootExact } : {}),
    };
  }
  if (rootCss !== undefined) {
    toolArgs.rootCss = rootCss;
  }
  pickFlags(flags, toolArgs, {
    '--include-boxes': ['includeBoxes', 'bool'],
    '--include-frame-list': ['includeFrameList', 'bool'],
    '--exclude-disabled': ['excludeDisabled', 'bool'],
    '--exclude-readonly': ['excludeReadonly', 'bool'],
    '--exclude-offscreen': ['excludeOffscreen', 'bool'],
    '--include-viewport-churn': ['includeViewportChurn', 'bool'],
    '--since': 'since',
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
  parseSnapshotRoot(
    {
      root: toolArgs.root as SnapshotRootInput | undefined,
      rootCss: toolArgs.rootCss as string | undefined,
      mode: toolArgs.mode as SnapshotMode | undefined,
      since: toolArgs.since as string | undefined,
      offset: toolArgs.offset as number | undefined,
    },
    'snap',
  );
}
