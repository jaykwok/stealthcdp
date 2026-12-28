import type { Protocol } from 'devtools-protocol';
import type { Box } from '../geometry.ts';

export type { Box };

export type SnapshotMode = 'interactive' | 'viewport' | 'full' | 'diff';

export interface SnapshotRoleRoot {
  readonly role: string;
  readonly name?: string;
  readonly exact?: boolean;
}

export type SnapshotRootInput = string | SnapshotRoleRoot;

export type SnapshotRoot =
  | { readonly kind: 'ref'; readonly ref: string }
  | { readonly kind: 'css'; readonly css: string }
  | {
      readonly kind: 'role';
      readonly role: string;
      readonly name?: string;
      readonly exact?: boolean;
    }
  | { readonly kind: 'activeDialog' };

export interface SnapshotFrameTarget {
  readonly frameId?: string;
  readonly frame?: { readonly name?: string; readonly url?: string };
}

export interface SnapshotPagination {
  readonly limit: number;
  readonly offset: number;
}

export interface SnapshotFilters {
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  /** Omit nodes confirmed outside the viewport while keeping nodes without layout boxes. */
  excludeOffscreen?: boolean;
  /** Maximum UTF-16 characters retained in `node.value` preview (`0..10000`, default `500`). */
  maxValueLength?: number;
  /** Whitelist of ARIA roles (case-insensitive); mutually exclusive with `excludeRoles`. */
  roles?: readonly string[];
  /** Blacklist of ARIA roles (case-insensitive); mutually exclusive with `roles`. */
  excludeRoles?: readonly string[];
}

export interface NormalizedFilterOverrides {
  readonly excludeDisabled?: boolean;
  readonly excludeReadonly?: boolean;
  readonly excludeOffscreen?: boolean;
  readonly maxValueLength?: number;
  readonly roles?: readonly string[];
  readonly excludeRoles?: readonly string[];
}

export interface NormalizedSnapshotFilters {
  readonly excludeDisabled: boolean;
  readonly excludeReadonly: boolean;
  readonly excludeOffscreen: boolean;
  readonly maxValueLength?: number;
  readonly roles?: readonly string[];
  readonly excludeRoles?: readonly string[];
}

/** Unified internal query model shared by standalone snapshots, attached snapshots, and diffs. */
export interface SnapshotQuery {
  readonly frameTarget?: SnapshotFrameTarget;
  readonly root?: SnapshotRoot;
  readonly filters: NormalizedSnapshotFilters;
  readonly pagination: SnapshotPagination;
  readonly interactiveOnly: boolean;
  readonly viewportOnly: boolean;
  readonly includeBoxes: boolean;
  readonly includeFrameList: boolean;
  readonly since?: string;
  readonly includeViewportChurn?: boolean;
  readonly requireActiveDialogRoot?: boolean;
}

export interface SnapshotOptions extends SnapshotFilters {
  frameId?: string;
  /** Logical child frame matcher (`name` and/or `*` glob `url`), mutually exclusive with `frameId`. */
  frame?: { name?: string; url?: string };
  limit: number;
  offset?: number;
  interactiveOnly?: boolean;
  /** Explicit prior `snapshotId` baseline for `mode: 'diff'`. */
  since?: string;
  /** Include pure `offscreen` <-> `in-viewport` scroll churn in diff output (default `false`). */
  includeViewportChurn?: boolean;
  /** Only nodes whose box intersects the tab viewport. */
  viewportOnly?: boolean;
  /** Include layout boxes (`@x,y WxH` and `node.box`). Defaults to `true`. */
  includeBoxes?: boolean;
  /** Include tab-level `frames` directory metadata and `Other frames:` summary (defaults to `true`). */
  includeFrameList?: boolean;
  /** Ref (`"e12"`), `"activeDialog"`, or unique ARIA `{ role, name?, exact? }` subtree root. */
  root?: SnapshotRootInput;
  /** CSS selector (supports `>>>` shadow piercing) matching a unique container root inside the target frame. */
  rootCss?: string;
}

export interface InteractiveDiffScope {
  readonly generation: number;
  readonly excludeDisabled: boolean;
  readonly excludeReadonly: boolean;
  readonly excludeOffscreen: boolean;
  readonly maxValueLength?: number;
  readonly roles?: readonly string[];
  readonly excludeRoles?: readonly string[];
  readonly limit: number;
  readonly includeBoxes: boolean;
}

export interface SnapshotHistoryScope extends InteractiveDiffScope {
  readonly tabId: string;
  readonly frameId: string;
  readonly interactiveOnly: boolean;
  readonly viewportOnly: boolean;
}

export interface SnapshotScroll {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotNode {
  ref: string | null;
  role: string;
  name: string;
  depth: number;
  states: Record<string, unknown>;
  value?: string;
  /** Present and `true` when `value` was truncated to fit snapshot display bounds. */
  valueTruncated?: boolean;
  /** Full UTF-16 character length of `value` when `valueTruncated` is `true`. */
  valueLength?: number;
  placeholder?: string;
  description?: string;
  url?: string;
  /** Child frame alias (`f2`) when this node is an `<iframe>` hosting a tracked frame. */
  childFrameId?: string;
  /** Compact metadata for a tracked child iframe (`WxH`, stripped URL path, name, loading). */
  childFrame?: {
    url?: string;
    name?: string;
    width?: number;
    height?: number;
    loading?: boolean;
  };
  /** Layout box; null for nodes without layout (such as hidden elements) or when `includeBoxes: false`. */
  box: Box | null;
  /** Present and `true` whenever a node has a layout box outside the viewport. */
  offscreen?: boolean;
}

export interface SnapshotLandmark {
  ref: string | null;
  role: string;
  name: string;
  offscreen?: boolean;
}

export interface ModalButtonSummary {
  ref: string | null;
  name: string;
  focused: boolean;
  disabled?: boolean;
}

export interface ActiveModalSummary extends SnapshotLandmark {
  text?: string;
  buttons?: ModalButtonSummary[];
}

export type Snapshot = {
  /** Monotonic snapshot identifier usable as `since` on later `mode: 'diff'` requests. */
  snapshotId?: string;
  /** Set when an explicit `since` baseline was unknown, expired, or from another document/frame. */
  sinceExpired?: boolean;
  tabId: string;
  url: string;
  title?: string;
  dialog: { type: string; message: string; defaultPrompt: string } | null;
  frames?: Array<{
    frameId: string;
    parentId?: string | null;
    name?: string;
    url: string;
    generation?: number;
  }>;
  frameId: string;
  generation: number;
  /** Size of the tab viewport in CSS pixels; null when Chrome did not report layout. */
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics, when available. */
  deviceScaleFactor?: number;
  /** Document scroll offset and scrollable content size in CSS pixels, when available. */
  scroll?: SnapshotScroll | null;
  includeBoxes?: boolean;
  /** Topmost visible ARIA `dialog`/`alertdialog` in the frame, when present (`root` scoping target). */
  activeDialog?: SnapshotLandmark;
  /** Index inside `nodes` where pinned trailing dialog/footer nodes begin when the middle was omitted. */
  pinnedTailStart?: number;
  /** Number of omitted nodes excluded before/around the pinned trailing dialog/footer section. */
  omittedBeforeTail?: number;
  /** Top-level semantic landmarks across the full frame when the node list is truncated. */
  landmarks?: SnapshotLandmark[];
  nodes: SnapshotNode[];
  offset: number;
  truncated: boolean;
  nextOffset: number | null;
  totalNodes: number;
  capped: boolean;
};

export interface SnapshotDiff {
  snapshotId?: string;
  baselineSnapshotId?: string;
  tabId: string;
  frameId: string;
  url: string;
  title?: string;
  generation: number;
  dialog: Snapshot['dialog'];
  activeDialog?: SnapshotLandmark;
  viewport: Snapshot['viewport'];
  scroll?: SnapshotScroll | null;
  baselineNodes: number;
  currentNodes: number;
  unchangedCount: number;
  totalNodes?: number;
  capped?: boolean;
  truncated?: boolean;
  nextOffset?: number | null;
  reordered?: boolean;
  added: SnapshotNode[];
  changed: Array<{ node: SnapshotNode; changes: string[] }>;
  removed: Array<{ ref: string | null; role: string; name: string }>;
}

export interface FrameGeometry {
  boxes: Map<number, Box>;
  viewport: { width: number; height: number } | null;
  /** Physical pixels per CSS pixel derived from layout metrics (defaults to `1`). */
  deviceScaleFactor?: number;
  scroll: SnapshotScroll | null;
  title: string | null;
  snapshotInputTypes?: Map<number, string | null>;
  snapshotPlaceholders?: Map<number, string>;
  snapshotTags?: Map<number, string>;
  snapshotFrameIds?: Map<number, string>;
  clickableNodes?: Set<number>;
  pointerCursorNodes?: Set<number>;
  wrappedPickerInputs?: Set<number>;
  editableNodes?: Set<number>;
  selectedNodes?: Set<number>;
  nonElementNodes?: Set<number>;
}

export interface SelectNodesOptions {
  root?: number;
  rootNodeId?: string;
  interactiveOnly?: boolean;
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  roles?: readonly string[] | ReadonlySet<string>;
  excludeRoles?: readonly string[] | ReadonlySet<string>;
  domHints?: Pick<
    FrameGeometry,
    | 'boxes'
    | 'clickableNodes'
    | 'pointerCursorNodes'
    | 'wrappedPickerInputs'
    | 'editableNodes'
    | 'selectedNodes'
  >;
}

export interface SelectedAXNode {
  node: Protocol.Accessibility.AXNode;
  depth: number;
  syntheticName?: string;
  clickable?: boolean;
  selected?: boolean;
  noRef?: boolean;
  inDialog?: boolean;
  inFooter?: boolean;
}
