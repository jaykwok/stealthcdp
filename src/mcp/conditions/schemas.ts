import { z } from 'zod';
import type { EditableChildTarget } from '../../dom/browser-runtime.ts';
import type { Element } from '../../dom/element.ts';
import type { Frame } from '../../page/frames.ts';
import type { DispatchLedger } from '../execution.ts';
import type {
  DownloadEntry,
  FrameLocator,
  FrameTarget,
  NewTabAttributionScope,
} from '../policy.ts';
import type { ActiveModalSummary } from '../snapshot/types.ts';
import {
  frameIdSchema,
  frameLocatorSchema,
  locatorSchema,
  refSchema,
  type LocatorInput,
  type NormalizedLocator,
} from '../targets.ts';

export type ElementWaitState = 'attached' | 'visible' | 'enabled' | 'hidden' | 'detached';
export type PageLoadState =
  'interactive' | 'complete' | 'domcontentloaded' | 'load' | 'networkidle';

const waitStateSchema = z.enum(['attached', 'visible', 'enabled', 'hidden', 'detached']);
export const loadStateSchema = z.enum([
  'interactive',
  'complete',
  'domcontentloaded',
  'load',
  'networkidle',
]);

const modalObjectSchema = z.strictObject({
  name: z.string().min(1).max(500).optional(),
});

const modalExpectSchema = z.union([z.literal(true), modalObjectSchema]);

const downloadExpectSchema = z.union([
  z.literal(true),
  z.strictObject({ filter: z.string().min(1).max(500).optional() }),
]);

const newTabExpectSchema = z.union([
  z.literal(true),
  z.strictObject({ url: z.string().min(1).max(8192).optional() }),
]);

/** Flat strict schema for `browser_wait.condition` and `browser_navigate.expect`. */
export const conditionSchema = z.strictObject({
  target: locatorSchema.optional(),
  ref: refSchema.optional(),
  state: waitStateSchema.optional(),
  url: z.string().min(1).max(8192).optional(),
  textGone: z.string().min(1).max(1000).optional(),
  loadState: loadStateSchema.optional(),
  frameId: frameIdSchema,
  frame: frameLocatorSchema.optional(),
});
export type ConditionInput = z.infer<typeof conditionSchema>;

/** Flat strict fields for `browser_act` `wait` steps. */
export const waitStepSchema = z.strictObject({
  action: z.literal('wait'),
  ms: z.number().int().min(1).max(30_000).optional(),
  target: locatorSchema.optional(),
  ref: refSchema.optional(),
  state: waitStateSchema.optional(),
  url: z.string().min(1).max(8192).optional(),
  textGone: z.string().min(1).max(1000).optional(),
  loadState: loadStateSchema.optional(),
  newDocument: z.boolean().optional(),
  value: z.string().max(100_000).optional(),
  matchStepIndex: z.number().int().min(0).max(19).optional(),
  stableMs: z.number().int().min(0).max(5_000).optional(),
  frameId: frameIdSchema,
  frame: frameLocatorSchema.optional(),
});
export type WaitStepInput = z.infer<typeof waitStepSchema>;

export interface ActExpectBranchInput {
  target?: LocatorInput;
  ref?: string;
  state?: ElementWaitState;
  url?: string;
  textGone?: string;
  modal?: true | { name?: string };
  modalGone?: true;
  newTab?: true | { url?: string };
  download?: true | { filter?: string };
  frameId?: string;
  frame?: FrameLocator;
}

export interface ActExpectInput extends ActExpectBranchInput {
  loadState?: PageLoadState;
  value?: string;
  matchStepIndex?: number;
  stableMs?: number;
  anyOf?: ActExpectBranchInput[];
}

function buildExpectBranchSchema(allowDownload: boolean) {
  return z.strictObject({
    target: locatorSchema.optional(),
    ref: refSchema.optional(),
    state: waitStateSchema.optional(),
    url: z.string().min(1).max(8192).optional(),
    textGone: z.string().min(1).max(1000).optional(),
    modal: modalExpectSchema.optional(),
    modalGone: z.literal(true).optional(),
    newTab: newTabExpectSchema.optional(),
    ...(allowDownload ? { download: downloadExpectSchema.optional() } : {}),
    frameId: frameIdSchema,
    frame: frameLocatorSchema.optional(),
  });
}

/** Builds a flat strict `expect` schema tailored to whether `downloadDir` is configured. */
export function buildActExpectSchema(allowDownload: boolean): z.ZodType<ActExpectInput> {
  const branchSchema = buildExpectBranchSchema(allowDownload);
  return z.strictObject({
    target: locatorSchema.optional(),
    ref: refSchema.optional(),
    state: waitStateSchema.optional(),
    url: z.string().min(1).max(8192).optional(),
    textGone: z.string().min(1).max(1000).optional(),
    loadState: loadStateSchema.optional(),
    modal: modalExpectSchema.optional(),
    modalGone: z.literal(true).optional(),
    newTab: newTabExpectSchema.optional(),
    ...(allowDownload ? { download: downloadExpectSchema.optional() } : {}),
    value: z.string().max(100_000).optional(),
    matchStepIndex: z.number().int().min(0).max(19).optional(),
    stableMs: z.number().int().min(0).max(5_000).optional(),
    frameId: frameIdSchema,
    frame: frameLocatorSchema.optional(),
    anyOf: z.array(branchSchema).min(2).max(5).optional(),
  }) as z.ZodType<ActExpectInput>;
}

/** Minimal structural view of prior steps needed for `matchStepIndex` validation (no circular import). */
export interface MatchStepCandidate {
  readonly action: string;
  readonly ref?: unknown;
  readonly target?: unknown;
  readonly replace?: unknown;
  readonly optional?: unknown;
}

export interface FrameCommitBaseline {
  readonly frame: Frame;
  readonly documentCommit: number;
}

export type NavigationBaseline =
  | { readonly kind: 'dispatched'; readonly commits: Map<string, FrameCommitBaseline> }
  | { readonly kind: 'not-dispatched'; readonly reason: string }
  | { readonly kind: 'unavailable' };

export interface BatchStepInputRecord {
  readonly sourceElement: Element;
  readonly editedElement: Element;
  readonly childTarget?: EditableChildTarget;
  readonly childIdentityLost?: boolean;
  readonly proxyTextarea?: boolean;
  readonly ref?: string;
  readonly text: string;
  readonly fromFile: boolean;
}

export interface BatchExecutionState {
  readonly steps: readonly MatchStepCandidate[];
  readonly stepInputs: Map<number, BatchStepInputRecord>;
  readonly preloadedTextFiles?: ReadonlyMap<number, string>;
  /** Single source of truth for per-batch genuine browser dispatch and retry semantics. */
  readonly ledger: DispatchLedger;
  navigationBaseline?: NavigationBaseline;
}

/** Strict internal discriminated union for single-document conditions. */
export interface NormalizedDocumentCondition {
  readonly kind: 'document';
  readonly frameTarget: FrameTarget;
  readonly newDocument?: true;
  readonly url?: string;
  readonly loadState?: PageLoadState;
  readonly target?: NormalizedLocator;
  readonly ref?: string;
  readonly state: ElementWaitState;
  readonly textGone?: string;
}

export type NormalizedValueCheck =
  | {
      readonly kind: 'value';
      readonly ref: string;
      readonly value: string;
      readonly stableMs: number;
    }
  | {
      readonly kind: 'matchStep';
      readonly ref?: string;
      readonly matchStepIndex: number;
      readonly stableMs: number;
    };

export type NormalizedWaitStep =
  | { readonly kind: 'delay'; readonly ms: number }
  | NormalizedValueCheck
  | (NormalizedDocumentCondition & { readonly delayMs?: number });

export type NormalizedExpectBranch =
  | NormalizedDocumentCondition
  | { readonly kind: 'modal'; readonly name?: string; readonly frameTarget: FrameTarget }
  | { readonly kind: 'modalGone'; readonly frameTarget: FrameTarget }
  | { readonly kind: 'newTab'; readonly url?: string }
  | { readonly kind: 'download'; readonly filter?: string };

export type NormalizedActExpect =
  | NormalizedExpectBranch
  | NormalizedValueCheck
  | { readonly kind: 'anyOf'; readonly branches: readonly NormalizedExpectBranch[] };

export interface ArmedExpectation {
  readonly beforeTabIds: Set<string>;
  readonly beforeDownloadSeq: number;
  /** Last observed live `Frame` instance per explicit `modalGone` frame target key. */
  readonly seenModalFrames?: Map<string, Frame>;
  /** Concurrency-safe `newTabs` attribution window shared with `session.act` and `opActSteps`. */
  readonly newTabScope?: NewTabAttributionScope;
}

export interface ValueStabilityResult {
  matched: boolean;
  interruptedByDialog?: boolean;
  dialog?: { type: string; message: string; defaultPrompt: string };
  ref?: string;
  value?: string;
  valueMasked?: boolean;
  valueLength?: number;
  stableMs: number;
  frameId?: string;
}

export interface ExpectationVerification {
  matched: boolean;
  kind: 'condition' | 'modal' | 'modalGone' | 'newTab' | 'download' | 'value' | 'anyOf';
  matchedIndex?: number;
  verification?: ExpectationVerification;
  interruptedByDialog?: boolean;
  dialog?: { type: string; message: string; defaultPrompt: string };
  detail?: Record<string, unknown>;
  modal?: ActiveModalSummary;
  frameId?: string;
  newTab?: { tabId: string; url: string };
  download?: DownloadEntry;
  ref?: string;
  value?: string;
  valueMasked?: boolean;
  valueLength?: number;
  stableMs?: number;
}
