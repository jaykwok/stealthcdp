import type {
  InteractiveDiffScope,
  NormalizedFilterOverrides,
  NormalizedSnapshotFilters,
  SnapshotFilters,
  SnapshotFrameTarget,
  SnapshotMode,
  SnapshotOptions,
  SnapshotQuery,
  SnapshotRoot,
  SnapshotRootInput,
} from './types.ts';
import { DEFAULT_SNAPSHOT_MAX_VALUE_CHARS, MAX_SNAPSHOT_VALUE_CHARS } from './values.ts';

export const MAX_ROLE_FILTERS = 32;
const MAX_ROLE_NAME_LENGTH = 100;

/**
 * Normalizes a role filter list to lowercase, trimmed, deduplicated, and sorted values so
 * equivalent role sets always produce identical filter behavior and diff cache keys.
 */
function normalizeRoleList(
  roles: readonly string[] | undefined,
  label: string,
): readonly string[] | undefined {
  if (roles === undefined) return undefined;
  if (roles.length === 0) {
    throw new TypeError(`${label} must contain at least one role`);
  }
  if (roles.length > MAX_ROLE_FILTERS) {
    throw new RangeError(`${label} supports at most ${MAX_ROLE_FILTERS} roles`);
  }
  const unique = new Set<string>();
  for (const raw of roles) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) {
      throw new TypeError(`${label} entries must be non-empty role names`);
    }
    if (/[,\s]/.test(trimmed)) {
      throw new TypeError(
        `${label} role name must not contain commas or whitespace: ${JSON.stringify(raw)}`,
      );
    }
    if (trimmed.length > MAX_ROLE_NAME_LENGTH) {
      throw new RangeError(`${label} role name exceeds ${MAX_ROLE_NAME_LENGTH} characters`);
    }
    unique.add(trimmed);
  }
  return [...unique].sort();
}

/**
 * Validates and normalizes raw `SnapshotFilters` once at the request boundary, preserving
 * tri-state `undefined` flags so diff requests can inherit omitted filters without re-parsing.
 */
export function parseSnapshotFilterOverrides(
  input: SnapshotFilters | undefined,
  label = 'snapshot',
): NormalizedFilterOverrides {
  if (!input) return {};
  if (input.roles !== undefined && input.excludeRoles !== undefined) {
    throw new TypeError(`Give either "${label}.roles" or "${label}.excludeRoles", not both`);
  }
  if (
    input.maxValueLength !== undefined &&
    (!Number.isSafeInteger(input.maxValueLength) ||
      input.maxValueLength < 0 ||
      input.maxValueLength > MAX_SNAPSHOT_VALUE_CHARS)
  ) {
    throw new RangeError(
      `${label}.maxValueLength must be an integer between 0 and ${MAX_SNAPSHOT_VALUE_CHARS}`,
    );
  }
  const roles = normalizeRoleList(input.roles, `${label}.roles`);
  const excludeRoles = normalizeRoleList(input.excludeRoles, `${label}.excludeRoles`);
  return {
    ...(input.excludeDisabled !== undefined ? { excludeDisabled: input.excludeDisabled } : {}),
    ...(input.excludeReadonly !== undefined ? { excludeReadonly: input.excludeReadonly } : {}),
    ...(input.excludeOffscreen !== undefined ? { excludeOffscreen: input.excludeOffscreen } : {}),
    ...(input.maxValueLength !== undefined ? { maxValueLength: input.maxValueLength } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(excludeRoles !== undefined ? { excludeRoles } : {}),
  };
}

/**
 * Resolves already-normalized filter overrides against an optional inherited diff scope without
 * re-validating or re-normalizing role lists.
 */
function resolveSnapshotFilters(
  explicit: NormalizedFilterOverrides | undefined,
  inherited?: InteractiveDiffScope,
): NormalizedSnapshotFilters {
  const excludeDisabled = explicit?.excludeDisabled ?? inherited?.excludeDisabled ?? false;
  const excludeReadonly = explicit?.excludeReadonly ?? inherited?.excludeReadonly ?? false;
  const excludeOffscreen = explicit?.excludeOffscreen ?? inherited?.excludeOffscreen ?? false;
  const maxValueLength = explicit?.maxValueLength ?? inherited?.maxValueLength;
  const hasExplicitRoleFilter =
    explicit?.roles !== undefined || explicit?.excludeRoles !== undefined;
  const roles = hasExplicitRoleFilter ? explicit?.roles : inherited?.roles;
  const excludeRoles = hasExplicitRoleFilter ? explicit?.excludeRoles : inherited?.excludeRoles;
  return {
    excludeDisabled,
    excludeReadonly,
    excludeOffscreen,
    ...(maxValueLength !== undefined ? { maxValueLength } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(excludeRoles !== undefined ? { excludeRoles } : {}),
  };
}

/**
 * Validates mutual exclusions (`root` vs `rootCss`, root vs `diff`/`since`, `diff`/`since` vs
 * non-zero `offset`) and parses raw root fields into a `SnapshotRoot` in a single pass.
 */
export function parseSnapshotRoot(
  options: {
    root?: SnapshotRootInput;
    rootCss?: string;
    mode?: SnapshotMode;
    since?: string;
    offset?: number;
  },
  label = 'snapshot',
): SnapshotRoot | undefined {
  if (options.root !== undefined && options.rootCss !== undefined) {
    throw new TypeError(`Give either "${label}.root" or "${label}.rootCss", not both`);
  }
  if (options.rootCss !== undefined && !options.rootCss.trim()) {
    throw new TypeError(`${label}.rootCss requires a non-empty CSS selector`);
  }
  const rootField =
    options.root !== undefined ? 'root' : options.rootCss !== undefined ? 'rootCss' : undefined;
  const useDiff = options.mode === 'diff' || options.since !== undefined;
  if (rootField && useDiff) {
    throw new TypeError(
      `${label}.${rootField} cannot be combined with mode="diff" or "since"; use mode="interactive" (default), "viewport", or "full"`,
    );
  }
  if (useDiff && (options.offset ?? 0) > 0) {
    throw new TypeError('"diff" / "since" cannot be combined with non-zero "offset"');
  }
  if (options.root !== undefined) {
    if (typeof options.root === 'string') {
      return options.root === 'activeDialog'
        ? { kind: 'activeDialog' }
        : { kind: 'ref', ref: options.root };
    }
    const role =
      typeof options.root.role === 'string' ? options.root.role.trim().toLowerCase() : '';
    if (!role) {
      throw new TypeError(`${label}.root.role must be a non-empty ARIA role name`);
    }
    if (/[,\s]/.test(role)) {
      throw new TypeError(
        `${label}.root.role must not contain commas or whitespace: ${JSON.stringify(options.root.role)}`,
      );
    }
    if (role.length > MAX_ROLE_NAME_LENGTH) {
      throw new RangeError(`${label}.root.role exceeds ${MAX_ROLE_NAME_LENGTH} characters`);
    }
    if (options.root.name !== undefined && typeof options.root.name !== 'string') {
      throw new TypeError(`${label}.root.name must be a string`);
    }
    if (options.root.exact !== undefined && typeof options.root.exact !== 'boolean') {
      throw new TypeError(`${label}.root.exact must be a boolean`);
    }
    return {
      kind: 'role',
      role,
      ...(options.root.name !== undefined ? { name: options.root.name } : {}),
      ...(options.root.exact !== undefined ? { exact: options.root.exact } : {}),
    };
  }
  if (options.rootCss !== undefined) {
    return { kind: 'css', css: options.rootCss };
  }
  return undefined;
}

export interface FinalizeSnapshotQueryInput {
  readonly mode: SnapshotMode;
  readonly frameTarget?: SnapshotFrameTarget;
  readonly root?: SnapshotRoot;
  readonly filters?: NormalizedFilterOverrides;
  readonly inheritedScope?: InteractiveDiffScope;
  readonly defaultIncludeBoxes?: boolean;
  readonly includeBoxes?: boolean;
  readonly includeFrameList?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly since?: string;
  readonly includeViewportChurn?: boolean;
  readonly requireActiveDialogRoot?: boolean;
}

/**
 * Finalizes an executable `SnapshotQuery` from already-validated root/filter/frame parts plus
 * optional diff-scope inheritance, performing zero redundant validation or role normalization.
 */
export function finalizeSnapshotQuery(input: FinalizeSnapshotQueryInput): SnapshotQuery {
  const filters = resolveSnapshotFilters(input.filters, input.inheritedScope);
  const interactiveOnly = input.mode === 'interactive' || input.mode === 'diff';
  const viewportOnly = input.mode === 'viewport';
  const includeBoxes =
    input.includeBoxes ??
    input.inheritedScope?.includeBoxes ??
    (interactiveOnly ? false : (input.defaultIncludeBoxes ?? true));
  const includeFrameList = input.includeFrameList !== false;
  const limit = input.limit ?? input.inheritedScope?.limit ?? 200;
  const offset = input.offset ?? 0;
  const hasFrameTarget =
    input.frameTarget?.frameId !== undefined || input.frameTarget?.frame !== undefined;
  return {
    ...(hasFrameTarget ? { frameTarget: input.frameTarget } : {}),
    ...(input.root ? { root: input.root } : {}),
    filters,
    pagination: { limit, offset },
    interactiveOnly,
    viewportOnly,
    includeBoxes,
    includeFrameList,
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.includeViewportChurn !== undefined
      ? { includeViewportChurn: input.includeViewportChurn }
      : {}),
    ...(input.requireActiveDialogRoot ? { requireActiveDialogRoot: true } : {}),
  };
}

/** Converts public `SnapshotOptions` (used by `BrowserMcpSession.snapshot/snapshotDiff`) to `SnapshotQuery`. */
export function snapshotQueryFromOptions(
  options: SnapshotOptions,
  label = 'snapshot',
): SnapshotQuery {
  if (options.frameId !== undefined && options.frame !== undefined) {
    throw new TypeError('Give either "frameId" or "frame", not both');
  }
  const root = parseSnapshotRoot(
    {
      root: options.root,
      rootCss: options.rootCss,
      since: options.since,
      offset: options.offset,
    },
    label,
  );
  const filters = resolveSnapshotFilters(parseSnapshotFilterOverrides(options, label));
  const interactiveOnly = Boolean(options.interactiveOnly);
  const viewportOnly = Boolean(options.viewportOnly);
  const hasFrameTarget = options.frameId !== undefined || options.frame !== undefined;
  return {
    ...(hasFrameTarget
      ? {
          frameTarget: {
            ...(options.frameId !== undefined ? { frameId: options.frameId } : {}),
            ...(options.frame !== undefined ? { frame: options.frame } : {}),
          },
        }
      : {}),
    ...(root ? { root } : {}),
    filters,
    pagination: { limit: options.limit, offset: options.offset ?? 0 },
    interactiveOnly,
    viewportOnly,
    includeBoxes: options.includeBoxes !== false,
    includeFrameList: options.includeFrameList !== false,
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.includeViewportChurn !== undefined
      ? { includeViewportChurn: options.includeViewportChurn }
      : {}),
  };
}

function serializeSnapshotCacheKey(
  tabId: string,
  frameId: string,
  params: {
    interactiveOnly: boolean;
    excludeDisabled: boolean;
    excludeReadonly: boolean;
    excludeOffscreen: boolean;
    maxValueLength?: number;
    roles?: readonly string[];
    excludeRoles?: readonly string[];
    viewportOnly: boolean;
    includeBoxes: boolean;
    limit: number;
  },
): string {
  const filterKey = JSON.stringify([
    params.interactiveOnly ? 1 : 0,
    params.excludeDisabled ? 1 : 0,
    params.excludeReadonly ? 1 : 0,
    params.excludeOffscreen ? 1 : 0,
    params.maxValueLength ?? DEFAULT_SNAPSHOT_MAX_VALUE_CHARS,
    params.roles ?? null,
    params.excludeRoles ?? null,
    params.viewportOnly ? 1 : 0,
    params.includeBoxes ? 1 : 0,
    params.limit,
  ]);
  return `${tabId}|${frameId}|${filterKey}`;
}

/** Builds a canonical cache key for snapshot diff baselines from a normalized `SnapshotQuery`. */
export function snapshotCacheKeyFromQuery(
  tabId: string,
  frameId: string,
  query: SnapshotQuery,
): string {
  return serializeSnapshotCacheKey(tabId, frameId, {
    interactiveOnly: query.interactiveOnly,
    excludeDisabled: query.filters.excludeDisabled,
    excludeReadonly: query.filters.excludeReadonly,
    excludeOffscreen: query.filters.excludeOffscreen,
    maxValueLength: query.filters.maxValueLength,
    roles: query.filters.roles,
    excludeRoles: query.filters.excludeRoles,
    viewportOnly: query.viewportOnly,
    includeBoxes: query.includeBoxes,
    limit: query.pagination.limit,
  });
}

/** Builds a canonical cache key for snapshot diff baselines from public `SnapshotOptions`. */
export function snapshotCacheKeyFromOptions(
  tabId: string,
  frameId: string,
  options: Pick<
    SnapshotOptions,
    | 'interactiveOnly'
    | 'excludeDisabled'
    | 'excludeReadonly'
    | 'excludeOffscreen'
    | 'maxValueLength'
    | 'roles'
    | 'excludeRoles'
    | 'viewportOnly'
    | 'includeBoxes'
    | 'limit'
  >,
): string {
  const filters = resolveSnapshotFilters(parseSnapshotFilterOverrides(options, 'snapshot'));
  return serializeSnapshotCacheKey(tabId, frameId, {
    interactiveOnly: Boolean(options.interactiveOnly),
    excludeDisabled: filters.excludeDisabled,
    excludeReadonly: filters.excludeReadonly,
    excludeOffscreen: filters.excludeOffscreen,
    maxValueLength: filters.maxValueLength,
    roles: filters.roles,
    excludeRoles: filters.excludeRoles,
    viewportOnly: Boolean(options.viewportOnly),
    includeBoxes: options.includeBoxes !== false,
    limit: options.limit,
  });
}
