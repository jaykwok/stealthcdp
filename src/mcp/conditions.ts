import { z } from 'zod';
import { ActionabilityError, StaleElementError, StealthCdpError, TimeoutError } from '../errors.ts';
import type { Tab } from '../page/tab.ts';
import type { Frame } from '../page/frames.ts';
import { Element } from '../dom/element.ts';
import { query, type Selector } from '../dom/query.ts';
import {
  checkElementValueInPage,
  checkRefState,
  hasVisibleTextInTree,
  type EditableChildTarget,
  type ElementValueCheck,
} from '../dom/browser-runtime.ts';
import { isContextGone, isFrameGone, isNodeGone } from '../protocol/errors.ts';
import { budget, delay, type WaitOptions } from '../utils.ts';
import type { DispatchLedger } from './execution.ts';
import type {
  BrowserMcpSession,
  DownloadEntry,
  FrameLocator,
  FrameTarget,
  NewTabAttributionScope,
  SnapshotLandmark,
} from './session.ts';
import {
  captureDocumentPin,
  describeFrameTarget,
  EnrichedStepError,
  frameIdSchema,
  frameLocatorSchema,
  hasExplicitFrameTarget,
  isDocumentPinValid,
  locatorSchema,
  matchSingleFrame,
  normalizeLocator,
  refSchema,
  urlPatternMatches,
  validateFrameTarget,
  type DocumentPin,
  type LocatorInput,
  type NormalizedLocator,
} from './targets.ts';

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

const LEGACY_FLAT_SELECTOR_KEYS = new Set(['css', 'xpath', 'role', 'name', 'exact', 'text']);

function conditionMigrationError(
  iss: { code?: string; keys?: readonly string[] },
  contextLabel: string,
): string | undefined {
  if (iss.code !== 'unrecognized_keys' || !iss.keys?.length) return undefined;
  const keys = iss.keys;
  if (keys.includes('visible')) {
    return `Unrecognized key(s) in ${contextLabel}: ${keys.join(', ')}. In v0.4.0, "visible" was removed; use state: "visible" | "attached" | "enabled" | "hidden" | "detached".`;
  }
  const legacyFlat = keys.filter((k) => LEGACY_FLAT_SELECTOR_KEYS.has(k));
  if (legacyFlat.length > 0) {
    return `Unrecognized key(s) in ${contextLabel}: ${keys.join(', ')}. Use target: { role | css | text | xpath } instead of flat selector fields (${legacyFlat.join(', ')}).`;
  }
  return undefined;
}

function modalMigrationError(iss: { code?: string; keys?: readonly string[] }): string | undefined {
  if (iss.code !== 'unrecognized_keys' || !iss.keys?.length) return undefined;
  if (iss.keys.includes('frameId') || iss.keys.includes('frame')) {
    return `Unrecognized key(s) in expect.modal: ${iss.keys.join(', ')}. In v0.4.0, specify "frameId" or "frame" at the top level of expect (or the anyOf branch) instead of inside "modal".`;
  }
  return undefined;
}

const modalObjectSchema = z.strictObject(
  {
    name: z.string().min(1).max(500).optional(),
  },
  { error: (iss) => modalMigrationError(iss as { code?: string; keys?: readonly string[] }) },
);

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
export const conditionSchema = z.strictObject(
  {
    target: locatorSchema.optional(),
    ref: refSchema.optional(),
    state: waitStateSchema.optional(),
    url: z.string().min(1).max(8192).optional(),
    textGone: z.string().min(1).max(1000).optional(),
    loadState: loadStateSchema.optional(),
    frameId: frameIdSchema,
    frame: frameLocatorSchema.optional(),
  },
  {
    error: (iss) =>
      conditionMigrationError(iss as { code?: string; keys?: readonly string[] }, 'condition'),
  },
);
export type ConditionInput = z.infer<typeof conditionSchema>;

/** Flat strict fields for `browser_act` `wait` steps (no legacy flat selectors or `visible`). */
export const waitStepSchema = z.strictObject(
  {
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
  },
  {
    error: (iss) =>
      conditionMigrationError(iss as { code?: string; keys?: readonly string[] }, 'wait step'),
  },
);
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
  const errOpt = {
    error: (iss: unknown) =>
      conditionMigrationError(
        iss as { code?: string; keys?: readonly string[] },
        'expect.anyOf branch',
      ),
  };
  if (allowDownload) {
    return z.strictObject(
      {
        target: locatorSchema.optional(),
        ref: refSchema.optional(),
        state: waitStateSchema.optional(),
        url: z.string().min(1).max(8192).optional(),
        textGone: z.string().min(1).max(1000).optional(),
        modal: modalExpectSchema.optional(),
        modalGone: z.literal(true).optional(),
        newTab: newTabExpectSchema.optional(),
        download: downloadExpectSchema.optional(),
        frameId: frameIdSchema,
        frame: frameLocatorSchema.optional(),
      },
      errOpt,
    );
  }
  return z.strictObject(
    {
      target: locatorSchema.optional(),
      ref: refSchema.optional(),
      state: waitStateSchema.optional(),
      url: z.string().min(1).max(8192).optional(),
      textGone: z.string().min(1).max(1000).optional(),
      modal: modalExpectSchema.optional(),
      modalGone: z.literal(true).optional(),
      newTab: newTabExpectSchema.optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
    },
    errOpt,
  );
}

/** Builds a flat strict `expect` schema tailored to whether `downloadDir` is configured. */
export function buildActExpectSchema(allowDownload: boolean) {
  const branchSchema = buildExpectBranchSchema(allowDownload);
  const errOpt = {
    error: (iss: unknown) =>
      conditionMigrationError(iss as { code?: string; keys?: readonly string[] }, 'expect'),
  };
  if (allowDownload) {
    return z.strictObject(
      {
        target: locatorSchema.optional(),
        ref: refSchema.optional(),
        state: waitStateSchema.optional(),
        url: z.string().min(1).max(8192).optional(),
        textGone: z.string().min(1).max(1000).optional(),
        loadState: loadStateSchema.optional(),
        modal: modalExpectSchema.optional(),
        modalGone: z.literal(true).optional(),
        newTab: newTabExpectSchema.optional(),
        download: downloadExpectSchema.optional(),
        value: z.string().max(100_000).optional(),
        matchStepIndex: z.number().int().min(0).max(19).optional(),
        stableMs: z.number().int().min(0).max(5_000).optional(),
        frameId: frameIdSchema,
        frame: frameLocatorSchema.optional(),
        anyOf: z.array(branchSchema).min(2).max(5).optional(),
      },
      errOpt,
    );
  }
  return z.strictObject(
    {
      target: locatorSchema.optional(),
      ref: refSchema.optional(),
      state: waitStateSchema.optional(),
      url: z.string().min(1).max(8192).optional(),
      textGone: z.string().min(1).max(1000).optional(),
      loadState: loadStateSchema.optional(),
      modal: modalExpectSchema.optional(),
      modalGone: z.literal(true).optional(),
      newTab: newTabExpectSchema.optional(),
      value: z.string().max(100_000).optional(),
      matchStepIndex: z.number().int().min(0).max(19).optional(),
      stableMs: z.number().int().min(0).max(5_000).optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      anyOf: z.array(branchSchema).min(2).max(5).optional(),
    },
    errOpt,
  );
}

/** Minimal structural view of prior steps needed for `matchStepIndex` validation (no circular import). */
export interface MatchStepCandidate {
  readonly action: string;
  readonly ref?: unknown;
  readonly target?: unknown;
  readonly replace?: unknown;
}

export interface FrameCommitBaseline {
  readonly frame: Frame;
  readonly documentCommit: number;
}

export type NavigationBaseline =
  | { readonly kind: 'dispatched'; readonly commits: Map<string, FrameCommitBaseline> }
  | { readonly kind: 'not-dispatched'; readonly reason: string }
  | { readonly kind: 'unavailable' };

function captureCommitBaseline(tab: Tab): Map<string, FrameCommitBaseline> {
  return new Map(tab.frames.map((f) => [f.id, { frame: f, documentCommit: f.documentCommit }]));
}

export function recordDispatchedBaseline(
  batchState: BatchExecutionState | undefined,
  tab: Tab,
): void {
  if (!batchState) return;
  batchState.ledger.markDispatched();
  batchState.navigationBaseline = { kind: 'dispatched', commits: captureCommitBaseline(tab) };
}

export function recordNoOpBaseline(
  batchState: BatchExecutionState | undefined,
  reason: string,
): void {
  if (!batchState) return;
  batchState.navigationBaseline = { kind: 'not-dispatched', reason };
}

function requireDispatchedBaseline(
  baseline: NavigationBaseline | undefined,
): Map<string, FrameCommitBaseline> {
  if (!baseline || baseline.kind === 'unavailable') {
    throw new ActionabilityError(
      'newDocument wait requires a preceding input step that dispatched an action (e.g. click/fill followed by {"action":"wait","newDocument":true,"target":{"css":"#done"}})',
    );
  }
  if (baseline.kind === 'not-dispatched') {
    throw new ActionabilityError(baseline.reason);
  }
  return baseline.commits;
}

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

/** Validates that `matchStepIndex` references an earlier `fill` or `type(replace:true)` step targeting an element. */
function validateMatchStepReference(
  steps: readonly MatchStepCandidate[],
  matchStepIndex: number,
  currentIndex: number,
  explicitRef: string | undefined,
  label: string,
): void {
  if (!Number.isInteger(matchStepIndex) || matchStepIndex < 0 || matchStepIndex >= currentIndex) {
    throw new TypeError(
      `${label} (${matchStepIndex}) must reference an earlier step index (0..${Math.max(0, currentIndex - 1)})`,
    );
  }
  const prior = steps[matchStepIndex];
  if (!prior) {
    throw new TypeError(`${label} (${matchStepIndex}) does not reference a valid step`);
  }
  const isReplaceEdit =
    prior.action === 'fill' ||
    (prior.action === 'type' &&
      prior.replace === true &&
      (prior.ref !== undefined || prior.target !== undefined));
  if (!isReplaceEdit) {
    throw new TypeError(
      `${label} (${matchStepIndex}) must reference an earlier "fill" or "type" (with replace: true and ref) step (e.g. {"action":"wait","matchStepIndex":0,"stableMs":300})`,
    );
  }
  if (explicitRef !== undefined && typeof prior.ref === 'string' && prior.ref !== explicitRef) {
    throw new TypeError(
      `${label} (${matchStepIndex}) targets ref ${prior.ref}, which conflicts with ref ${explicitRef}`,
    );
  }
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

export type NormalizedWaitStep =
  | { readonly kind: 'delay'; readonly ms: number }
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
    }
  | (NormalizedDocumentCondition & { readonly delayMs?: number });

export type NormalizedExpectBranch =
  | NormalizedDocumentCondition
  | { readonly kind: 'modal'; readonly name?: string; readonly frameTarget: FrameTarget }
  | { readonly kind: 'modalGone'; readonly frameTarget: FrameTarget }
  | { readonly kind: 'newTab'; readonly url?: string }
  | { readonly kind: 'download'; readonly filter?: string };

export type NormalizedActExpect =
  | NormalizedExpectBranch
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
    }
  | { readonly kind: 'anyOf'; readonly branches: readonly NormalizedExpectBranch[] };

/** Normalizes `browser_wait.condition` or `browser_navigate.expect` into a strict internal document condition. */
export function normalizeCondition(
  input: ConditionInput,
  label = 'condition',
): NormalizedDocumentCondition {
  const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasLoadState = input.loadState !== undefined;
  const count = [hasTarget, hasRef, hasUrl, hasTextGone, hasLoadState].filter(Boolean).length;
  if (count === 0) {
    throw new TypeError(
      `${label} requires one of "target", "ref", "url", "textGone", or "loadState"`,
    );
  }
  if (count > 1) {
    throw new TypeError(
      `${label} accepts only one condition kind ("target", "ref", "url", "textGone", or "loadState")`,
    );
  }
  if (input.state !== undefined && !hasTarget && !hasRef) {
    throw new TypeError(`"state" in ${label} requires "target" or "ref"`);
  }
  if (hasTarget) {
    return {
      kind: 'document',
      frameTarget,
      target: normalizeLocator(input.target!, `${label}.target`),
      state: input.state ?? 'visible',
    };
  }
  if (hasRef) {
    return {
      kind: 'document',
      frameTarget,
      ref: input.ref!,
      state: input.state ?? 'visible',
    };
  }
  if (hasUrl) {
    return { kind: 'document', frameTarget, url: input.url!, state: 'visible' };
  }
  if (hasTextGone) {
    return { kind: 'document', frameTarget, textGone: input.textGone!, state: 'visible' };
  }
  return { kind: 'document', frameTarget, loadState: input.loadState!, state: 'visible' };
}

/** Normalizes a `browser_act` `wait` step (allowing single-document compound combinations with `newDocument`). */
export function normalizeWaitStep(
  input: WaitStepInput,
  batch?: { steps: readonly MatchStepCandidate[]; stepIndex: number },
): NormalizedWaitStep {
  const label = 'wait step';
  const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  const hasFrame = hasExplicitFrameTarget(frameTarget);
  const hasValue = input.value !== undefined;
  const hasMatchStep = input.matchStepIndex !== undefined;
  const hasStableMs = input.stableMs !== undefined;
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasLoadState = input.loadState !== undefined;
  const hasNewDocument = input.newDocument === true;

  if (hasValue || hasMatchStep || hasStableMs) {
    if (hasValue && hasMatchStep) {
      throw new TypeError(`Give either "value" or "matchStepIndex" in ${label}, not both`);
    }
    if (!hasValue && !hasMatchStep) {
      throw new TypeError(`"stableMs" in ${label} requires "value" or "matchStepIndex"`);
    }
    if (
      input.ms !== undefined ||
      hasTarget ||
      input.state !== undefined ||
      hasUrl ||
      hasTextGone ||
      hasLoadState ||
      hasNewDocument ||
      hasFrame
    ) {
      throw new TypeError(
        `Value stability check ("value"/"matchStepIndex"/"stableMs") cannot be combined with other wait fields in ${label} (put "frame" on the referenced fill step, then use {"action":"wait","matchStepIndex":0,"stableMs":300})`,
      );
    }
    const stableMs = input.stableMs ?? 300;
    if (hasValue) {
      if (!hasRef) throw new TypeError(`"value" in ${label} requires "ref"`);
      return { kind: 'value', ref: input.ref!, value: input.value!, stableMs };
    }
    if (!batch) {
      throw new TypeError(`"matchStepIndex" is only supported in browser_act wait steps`);
    }
    validateMatchStepReference(
      batch.steps,
      input.matchStepIndex!,
      batch.stepIndex,
      input.ref,
      `${label}.matchStepIndex`,
    );
    return {
      kind: 'matchStep',
      ...(hasRef ? { ref: input.ref! } : {}),
      matchStepIndex: input.matchStepIndex!,
      stableMs,
    };
  }

  if (hasNewDocument) {
    if (!batch) {
      throw new TypeError(`"newDocument" is only supported in browser_act wait steps`);
    }
    const hasPrecedingAction = batch.steps
      .slice(0, batch.stepIndex)
      .some((prior) => prior.action !== 'wait');
    if (!hasPrecedingAction) {
      throw new TypeError(
        `"newDocument" in ${label} requires at least one preceding non-wait step that triggers navigation (e.g. click/fill followed by {"action":"wait","newDocument":true,"target":{"css":"#done"}})`,
      );
    }
    if (hasRef) {
      throw new TypeError(
        `"newDocument" cannot be combined with "ref" (refs belong to the previous document); use "target"`,
      );
    }
  }

  if (hasRef && hasTarget) {
    throw new TypeError(`Give either "ref" or "target" in ${label}, not both`);
  }
  if (input.state !== undefined && !hasTarget && !hasRef) {
    throw new TypeError(`"state" in ${label} requires "target" or "ref"`);
  }

  const hasDocCondition =
    hasTarget || hasRef || hasUrl || hasTextGone || hasLoadState || hasNewDocument;
  if (!hasDocCondition) {
    if (input.ms === undefined) {
      throw new TypeError(
        `${label} requires at least one condition ("ms", "target", "ref", "url", "textGone", "loadState", "newDocument", "value", or "matchStepIndex")`,
      );
    }
    if (hasFrame) {
      throw new TypeError(`"frameId"/"frame" in ${label} requires a page condition`);
    }
    return { kind: 'delay', ms: input.ms };
  }

  return {
    kind: 'document',
    frameTarget,
    ...(hasNewDocument ? { newDocument: true } : {}),
    ...(hasUrl ? { url: input.url! } : {}),
    ...(hasLoadState ? { loadState: input.loadState! } : {}),
    ...(hasTarget ? { target: normalizeLocator(input.target!, `${label}.target`) } : {}),
    ...(hasRef ? { ref: input.ref! } : {}),
    state: input.state ?? 'visible',
    ...(hasTextGone ? { textGone: input.textGone! } : {}),
    ...(input.ms !== undefined ? { delayMs: input.ms } : {}),
  };
}

function normalizeExpectBranch(
  input: ActExpectBranchInput,
  options: { allowDownload: boolean; label: string },
): NormalizedExpectBranch {
  const { allowDownload, label } = options;
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasModal = input.modal !== undefined;
  const hasModalGone = input.modalGone !== undefined;
  const hasNewTab = input.newTab !== undefined;
  const hasDownload = input.download !== undefined;

  const kinds = [
    hasTarget,
    hasRef,
    hasUrl,
    hasTextGone,
    hasModal,
    hasModalGone,
    hasNewTab,
    hasDownload,
  ].filter(Boolean).length;
  if (kinds === 0) {
    throw new TypeError(
      `${label} requires one condition ("target", "ref", "url", "textGone", "modal", "modalGone", "newTab"${allowDownload ? ', or "download"' : ''})`,
    );
  }
  if (kinds > 1) {
    throw new TypeError(`${label} accepts only one condition kind`);
  }

  if (hasDownload) {
    if (!allowDownload) {
      throw new TypeError('expect.download requires downloadDir to be configured on the server');
    }
    if (input.state !== undefined || input.frameId !== undefined || input.frame !== undefined) {
      throw new TypeError(
        `${label}.download cannot be combined with "state", "frameId", or "frame"`,
      );
    }
    const filter = typeof input.download === 'object' ? input.download.filter : undefined;
    return { kind: 'download', ...(filter !== undefined ? { filter } : {}) };
  }

  if (hasNewTab) {
    if (input.state !== undefined || input.frameId !== undefined || input.frame !== undefined) {
      throw new TypeError(`${label}.newTab cannot be combined with "state", "frameId", or "frame"`);
    }
    const url = typeof input.newTab === 'object' ? input.newTab.url : undefined;
    return { kind: 'newTab', ...(url !== undefined ? { url } : {}) };
  }

  if (hasModal) {
    if (input.state !== undefined) {
      throw new TypeError(`${label}.modal cannot be combined with "state"`);
    }
    const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
    const name = typeof input.modal === 'object' ? input.modal.name : undefined;
    return {
      kind: 'modal',
      ...(name !== undefined ? { name } : {}),
      frameTarget,
    };
  }

  if (hasModalGone) {
    if (input.state !== undefined) {
      throw new TypeError(`${label}.modalGone cannot be combined with "state"`);
    }
    return {
      kind: 'modalGone',
      frameTarget: validateFrameTarget(input.frameId, input.frame, `${label}.frame`),
    };
  }

  return normalizeCondition(
    {
      ...(hasTarget ? { target: input.target } : {}),
      ...(hasRef ? { ref: input.ref } : {}),
      ...(input.state !== undefined ? { state: input.state } : {}),
      ...(hasUrl ? { url: input.url } : {}),
      ...(hasTextGone ? { textGone: input.textGone } : {}),
      ...(input.frameId !== undefined ? { frameId: input.frameId } : {}),
      ...(input.frame !== undefined ? { frame: input.frame } : {}),
    },
    label,
  );
}

/** Strictly validates and normalizes `browser_act.expect` once during batch preflight. */
export function normalizeActExpect(
  input: ActExpectInput,
  options: { allowDownload: boolean; steps?: readonly MatchStepCandidate[] },
): NormalizedActExpect {
  const { allowDownload, steps } = options;
  if (input.anyOf !== undefined) {
    const otherKeys = Object.entries(input).filter(([k, v]) => k !== 'anyOf' && v !== undefined);
    if (otherKeys.length > 0) {
      throw new TypeError(
        '"anyOf" in expect cannot be combined with other top-level expect fields',
      );
    }
    if (input.anyOf.length < 2 || input.anyOf.length > 5) {
      throw new TypeError('"anyOf" in expect requires 2 to 5 branches');
    }
    return {
      kind: 'anyOf',
      branches: input.anyOf.map((branch, idx) =>
        normalizeExpectBranch(branch, { allowDownload, label: `expect.anyOf[${idx}]` }),
      ),
    };
  }

  const hasValueCheck =
    input.value !== undefined || input.matchStepIndex !== undefined || input.stableMs !== undefined;
  if (hasValueCheck) {
    if (input.value !== undefined && input.matchStepIndex !== undefined) {
      throw new TypeError('Give either "value" or "matchStepIndex" in expect, not both');
    }
    if (input.value === undefined && input.matchStepIndex === undefined) {
      throw new TypeError('"stableMs" in expect requires "value" or "matchStepIndex"');
    }
    if (
      input.target !== undefined ||
      input.state !== undefined ||
      input.url !== undefined ||
      input.textGone !== undefined ||
      input.loadState !== undefined ||
      input.modal !== undefined ||
      input.modalGone !== undefined ||
      input.newTab !== undefined ||
      input.download !== undefined ||
      input.frameId !== undefined ||
      input.frame !== undefined
    ) {
      throw new TypeError(
        'Value stability expect ("value"/"matchStepIndex"/"stableMs") cannot be combined with other expect conditions',
      );
    }
    const stableMs = input.stableMs ?? 300;
    if (input.value !== undefined) {
      if (input.ref === undefined) throw new TypeError('expect "value" requires "ref"');
      return { kind: 'value', ref: input.ref, value: input.value, stableMs };
    }
    if (!steps) {
      throw new TypeError('expect "matchStepIndex" requires browser_act steps');
    }
    validateMatchStepReference(
      steps,
      input.matchStepIndex!,
      steps.length,
      input.ref,
      'expect.matchStepIndex',
    );
    return {
      kind: 'matchStep',
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      matchStepIndex: input.matchStepIndex!,
      stableMs,
    };
  }

  if (input.loadState !== undefined) {
    if (
      input.target !== undefined ||
      input.ref !== undefined ||
      input.state !== undefined ||
      input.url !== undefined ||
      input.textGone !== undefined ||
      input.modal !== undefined ||
      input.modalGone !== undefined ||
      input.newTab !== undefined ||
      input.download !== undefined
    ) {
      throw new TypeError('"loadState" in expect cannot be combined with other conditions');
    }
    return {
      kind: 'document',
      loadState: input.loadState,
      frameTarget: validateFrameTarget(input.frameId, input.frame, 'expect.frame'),
      state: 'visible',
    };
  }

  return normalizeExpectBranch(input, { allowDownload, label: 'expect' });
}

/** Collects all explicit `ref` strings referenced by a normalized `expect` for preflight ownership checks. */
export function collectExpectRefs(normalized: NormalizedActExpect): string[] {
  if (normalized.kind === 'document') return normalized.ref ? [normalized.ref] : [];
  if (normalized.kind === 'value') return [normalized.ref];
  if (normalized.kind === 'matchStep') return normalized.ref ? [normalized.ref] : [];
  if (normalized.kind === 'anyOf') {
    const refs: string[] = [];
    for (const b of normalized.branches) {
      if (b.kind === 'document' && b.ref) refs.push(b.ref);
    }
    return refs;
  }
  return [];
}

export interface ArmedExpectation {
  readonly beforeTabIds: Set<string>;
  readonly beforeDownloadSeq: number;
  /** Last observed live `Frame` instance per explicit `modalGone` frame target key. */
  readonly seenModalFrames?: Map<string, Frame>;
  /** Concurrency-safe `newTabs` attribution window shared with `session.act` and `opActSteps`. */
  readonly newTabScope?: NewTabAttributionScope;
}

function modalGoneFrameKey(frameTarget: FrameTarget): string {
  if (frameTarget.frameId !== undefined) return `id:${frameTarget.frameId}`;
  if (frameTarget.frame !== undefined) {
    return `frame:${frameTarget.frame.name ?? ''}|${frameTarget.frame.url ?? ''}`;
  }
  return 'main';
}

export function armExpectation(
  session: BrowserMcpSession,
  tab?: Tab,
  normalizedExpect?: NormalizedActExpect,
  newTabScope?: NewTabAttributionScope,
): ArmedExpectation {
  const seenModalFrames = new Map<string, Frame>();
  if (tab && normalizedExpect) {
    const recordIfPresent = (branch: NormalizedExpectBranch) => {
      if (branch.kind !== 'modalGone' || !hasExplicitFrameTarget(branch.frameTarget)) return;
      try {
        const matches = session.matchFrames(tab, branch.frameTarget);
        if (matches.length === 1 && !matches[0]!.detached) {
          seenModalFrames.set(modalGoneFrameKey(branch.frameTarget), matches[0]!);
        }
      } catch {}
    };
    if (normalizedExpect.kind === 'anyOf') {
      for (const b of normalizedExpect.branches) recordIfPresent(b);
    } else if (normalizedExpect.kind !== 'value' && normalizedExpect.kind !== 'matchStep') {
      recordIfPresent(normalizedExpect);
    }
  }
  return {
    beforeTabIds: new Set(session.tabs().map((t) => t.id)),
    beforeDownloadSeq: session.latestDownload,
    seenModalFrames,
    ...(newTabScope ? { newTabScope } : {}),
  };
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
  modal?: SnapshotLandmark;
  frameId?: string;
  newTab?: { tabId: string; url: string };
  download?: DownloadEntry;
  ref?: string;
  value?: string;
  valueMasked?: boolean;
  valueLength?: number;
  stableMs?: number;
}

type ProbeSettlement =
  | { readonly status: 'ok' }
  | { readonly status: 'expired' }
  | {
      readonly status: 'dialog';
      readonly dialog: { type: string; message: string; defaultPrompt: string };
    };

/**
 * Shared post-probe settlement gate used by `verifyElementValueStability` and `pollConditions`:
 * re-checks cancellation, deadline expiry, and newly opened native dialogs after an async probe
 * (and its object-group cleanup) completes so late/interrupted matches cannot be reported as met.
 */
function settleProbe(options: {
  signal: AbortSignal;
  deadline: number;
  session: BrowserMcpSession;
  tabId: string;
  checkDialog: boolean;
  dialogAborted?: boolean;
}): ProbeSettlement {
  options.signal.throwIfAborted();
  if (performance.now() >= options.deadline) return { status: 'expired' };
  if (options.checkDialog) {
    const dialog = options.session.dialog(options.tabId);
    if (dialog) return { status: 'dialog', dialog };
    if (options.dialogAborted) {
      return {
        status: 'dialog',
        dialog: { type: 'alert', message: '', defaultPrompt: '' },
      };
    }
  }
  return { status: 'ok' };
}

/**
 * Single source of truth for stable value verification (used by both `wait` steps and `expect`).
 * - Follows `element.lastEditedElement` (`backendNodeId`) when a wrapper resolved an inner control
 *   so same-path DOM replacement fails fast with `StaleElementError`, and falls back to
 *   `element.lastEditableChildTarget` when only a child path is available.
 * - Redacts full values whenever `redactValue` OR node-identity sensitivity (`textFile`) is active.
 */
export async function verifyElementValueStability(options: {
  session: BrowserMcpSession;
  tab: Tab;
  element: Element;
  editedElement?: Element;
  childTarget?: EditableChildTarget;
  childIdentityLost?: boolean;
  proxyTextarea?: boolean;
  ref?: string;
  expectedValue: string;
  stableMs?: number;
  redactValue?: boolean;
  waitOptions: { timeout: number; signal: AbortSignal };
}): Promise<ValueStabilityResult> {
  const { session, tab, element, ref, expectedValue, waitOptions } = options;
  const verifyEl = options.editedElement ?? element.lastEditedElement ?? element;
  const refLabel = ref ? `ref ${ref}` : 'target element';
  if (options.proxyTextarea ?? (verifyEl === element && element.lastEditableWasProxy)) {
    throw new ActionabilityError(
      `Cannot verify full value stability on virtualized proxy textarea ${refLabel}; its buffer only mirrors a local cursor window`,
    );
  }
  const childIdentityLost =
    options.childIdentityLost ??
    (verifyEl === element ? element.lastEditedChildIdentityLost : false);
  if (childIdentityLost) {
    throw new StaleElementError(
      `Unable to verify edited child element identity for ${ref ? `ref ${ref}` : 'target element'}`,
      { reason: 'node-detached' },
    );
  }
  const childTarget =
    options.childTarget !== undefined
      ? options.childTarget
      : verifyEl === element
        ? element.lastEditableChildTarget
        : undefined;
  const redactValue =
    Boolean(options.redactValue) ||
    session.isSensitiveElement(element) ||
    session.isSensitiveElement(verifyEl);
  const stableMs = options.stableMs ?? 300;
  const sampleIntervalMs = stableMs > 0 ? Math.min(50, Math.max(15, Math.floor(stableMs / 4))) : 40;
  const deadline = performance.now() + waitOptions.timeout;
  const frameId = session.frameAlias(verifyEl.frame.id);
  let stableSince: number | undefined;
  let lastCheck: ElementValueCheck | undefined;

  while (true) {
    waitOptions.signal.throwIfAborted();
    const openDialog = session.dialog(tab.id);
    if (openDialog) {
      return {
        matched: false,
        interruptedByDialog: true,
        dialog: openDialog,
        ...(ref ? { ref } : {}),
        stableMs,
        frameId,
      };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;

    if (
      verifyEl.frame.detached ||
      verifyEl.session.closed ||
      verifyEl.frame.generation !== verifyEl.generation ||
      verifyEl.frame.session !== verifyEl.session
    ) {
      throw new StaleElementError(
        `Element expired or document changed while verifying ${refLabel} value stability`,
        { reason: verifyEl.frame.detached ? 'frame-detached' : 'context-gone' },
      );
    }

    // Record the conservative lower-bound sample timestamp before evaluate() so delayed async
    // object-group cleanup can never be counted toward the required stableMs window.
    const sampleStartedAt = performance.now();
    let checked: ElementValueCheck;
    try {
      const checkArg =
        childTarget || redactValue
          ? {
              expected: expectedValue,
              ...(childTarget ? { childTarget } : {}),
              ...(redactValue ? { includePreview: false } : {}),
            }
          : expectedValue;
      checked = await verifyEl.evaluate(checkElementValueInPage, checkArg, {
        world: 'isolated',
        timeout: Math.max(1, Math.min(Math.floor(remaining), 2000)),
        signal: waitOptions.signal,
      });
      // Re-verify document/frame identity after evaluate()'s async object-group release completes
      // so a navigation during cleanup cannot let a stale value pass.
      verifyEl.assertValid();
    } catch (error) {
      if (error instanceof StaleElementError || isNodeGone(error) || isContextGone(error)) {
        const reason =
          error instanceof StaleElementError
            ? error.reason
            : isContextGone(error)
              ? 'context-gone'
              : 'node-detached';
        throw new StaleElementError(
          `Element detached or document changed while verifying ${refLabel} value stability`,
          { cause: error, reason },
        );
      }
      throw error;
    }
    const settled = settleProbe({
      signal: waitOptions.signal,
      deadline,
      session,
      tabId: tab.id,
      checkDialog: true,
    });
    if (settled.status === 'expired') break;
    if (settled.status === 'dialog') {
      return {
        matched: false,
        interruptedByDialog: true,
        dialog: settled.dialog,
        ...(ref ? { ref } : {}),
        stableMs,
        frameId,
      };
    }

    if (!checked.connected) {
      throw new StaleElementError(
        `Element was disconnected or replaced while verifying ${refLabel} value stability`,
        { reason: 'node-detached' },
      );
    }
    if (checked.isProxy) {
      throw new ActionabilityError(
        `Cannot verify full value stability on virtualized proxy textarea ${refLabel}; its buffer only mirrors a local cursor window`,
      );
    }

    lastCheck = checked;
    const now = performance.now();
    if (checked.matches) {
      stableSince ??= now;
      const held = Math.max(0, sampleStartedAt - stableSince);
      if (stableMs === 0 || held >= stableMs) {
        return {
          matched: true,
          ...(ref ? { ref } : {}),
          ...(checked.isPassword
            ? { valueMasked: true }
            : !redactValue && expectedValue.length <= 500
              ? { value: expectedValue }
              : {}),
          valueLength: checked.length,
          stableMs,
          frameId,
        };
      }
      const nextWait = Math.min(sampleIntervalMs, stableMs - held, deadline - now);
      if (nextWait <= 0) continue;
      await delay(Math.ceil(nextWait), waitOptions.signal);
    } else {
      stableSince = undefined;
      const waitLeft = Math.min(sampleIntervalMs, deadline - now);
      if (waitLeft <= 0) break;
      await delay(Math.ceil(waitLeft), waitOptions.signal);
    }
  }

  if (lastCheck?.isPassword) {
    throw new TimeoutError(`Expected password ${refLabel} value to settle for ${stableMs}ms`);
  }
  if (!redactValue && lastCheck?.preview !== undefined && expectedValue.length <= 120) {
    throw new TimeoutError(
      `Expected ${refLabel} value ${JSON.stringify(expectedValue)} to settle for ${stableMs}ms, last observed ${JSON.stringify(lastCheck.preview)}`,
    );
  }
  throw new TimeoutError(
    `Expected ${refLabel} value (length ${expectedValue.length}) to settle for ${stableMs}ms${lastCheck ? `, last observed length ${lastCheck.length}` : ''}`,
  );
}

function resolveValueExpectation(
  session: BrowserMcpSession,
  tab: Tab,
  spec:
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
      },
  batchState: BatchExecutionState | undefined,
  label: string,
): {
  element: Element;
  editedElement: Element;
  childTarget?: EditableChildTarget;
  childIdentityLost: boolean;
  proxyTextarea: boolean;
  ref?: string;
  expectedValue: string;
  redactValue: boolean;
  stableMs: number;
} {
  if (spec.kind === 'matchStep') {
    const record = batchState?.stepInputs.get(spec.matchStepIndex);
    if (!record) {
      throw new StaleElementError(
        `Step ${spec.matchStepIndex} did not resolve a target element for ${label}`,
      );
    }
    if (spec.ref && record.ref && spec.ref !== record.ref) {
      throw new TypeError(
        `${label} (${spec.matchStepIndex}) targeted ref ${record.ref}, which conflicts with ref ${spec.ref}`,
      );
    }
    return {
      element: record.sourceElement,
      editedElement: record.editedElement,
      childTarget: record.childTarget,
      childIdentityLost: Boolean(record.childIdentityLost),
      proxyTextarea: Boolean(record.proxyTextarea),
      ref: record.ref ?? spec.ref,
      expectedValue: record.text,
      redactValue: record.fromFile,
      stableMs: spec.stableMs,
    };
  }
  const element = session.element(tab.id, spec.ref);
  const editedElement = element.lastEditedElement ?? element;
  return {
    element,
    editedElement,
    childTarget: editedElement === element ? element.lastEditableChildTarget : undefined,
    childIdentityLost: editedElement === element ? element.lastEditedChildIdentityLost : false,
    proxyTextarea: element.lastEditableWasProxy,
    ref: spec.ref,
    expectedValue: spec.value,
    redactValue: false,
    stableMs: spec.stableMs,
  };
}

function isRecoverableProbeError(error: unknown): boolean {
  return (
    error instanceof StaleElementError ||
    isFrameGone(error) ||
    isContextGone(error) ||
    isNodeGone(error)
  );
}

/**
 * Single-source visible-text probe piercing open and closed Shadow DOM.
 * NEVER coerces probe exceptions into `false`:
 * - Recoverable navigation/context errors return `'pending'` (retry on next tick).
 * - Permanent errors propagate immediately so `textGone` never treats failure as absence.
 */
async function probeVisibleTextOnce(
  session: BrowserMcpSession,
  frame: Frame,
  needle: string,
  pollStep: () => WaitOptions,
): Promise<boolean | 'pending'> {
  let fast: boolean;
  try {
    fast = Boolean(
      await frame.evaluate(
        `(${hasVisibleTextInTree.toString()})(null, ${JSON.stringify(needle)})`,
        undefined,
        { world: 'isolated', ...pollStep() },
      ),
    );
  } catch (error) {
    if (isRecoverableProbeError(error)) return 'pending';
    throw error;
  }
  if (fast) return true;
  try {
    const closed = await session
      .worldPoolFor(frame.session)
      .world(frame.id)
      .withClosedShadowRoots(hasVisibleTextInTree, needle, pollStep());
    return Boolean(closed);
  } catch (error) {
    if (isRecoverableProbeError(error)) return 'pending';
    throw error;
  }
}

type ProbeOutcome =
  | { status: 'matched'; verification: ExpectationVerification; matchedFrame?: Frame }
  | { status: 'pending' };

interface ProbeContext {
  readonly session: BrowserMcpSession;
  readonly tab: Tab;
  readonly tabAlias: string;
  readonly armed?: ArmedExpectation;
  readonly commitBaseline?: Map<string, FrameCommitBaseline>;
  readonly inAnyOf?: boolean;
}

function isCommittedNewDocument(
  frame: Frame,
  commitBaseline: Map<string, FrameCommitBaseline>,
): boolean {
  const entry = commitBaseline.get(frame.id);
  if (entry && entry.frame === frame) return frame.documentCommit > entry.documentCommit;
  // Newly attached or recreated Frame instance (including same-frameId BFCache restoration)
  // must have committed a document, not merely attached.
  return frame.documentCommit > 0 || Boolean(frame.loaderId);
}

function isDocumentGoneForElement(element: Element): boolean {
  return (
    element.frame.detached ||
    element.session.closed ||
    element.frame.session !== element.session ||
    element.frame.documentCommit !== element.documentCommit
  );
}

function isConfirmedAbsentError(error: unknown, element: Element): boolean {
  if (isDocumentGoneForElement(element)) return true;
  if (isNodeGone(error)) return true;
  return (
    error instanceof StaleElementError &&
    (error.reason === 'node-detached' || error.reason === 'frame-detached')
  );
}

/**
 * Single-source ref state probe using `browser-runtime.ts` `checkRefState`.
 * Negative states (`hidden` / `detached`) follow strict 3-state semantics (`present` / `absent` /
 * `unknown`): only confirmed absence (element hidden/removed, `node-detached`, or real document
 * navigation/detach) satisfies them; transient same-document context errors stay `unknown` (`pending`).
 */
async function probeRefState(
  session: BrowserMcpSession,
  tab: Tab,
  ref: string,
  desired: ElementWaitState,
  expectedFrame: Frame | undefined,
  pollStep: () => WaitOptions,
): Promise<
  | { matched: false }
  | { matched: true; frame: Frame; elementDesc?: Record<string, unknown>; stillLive: boolean }
> {
  const { element } = session.lookupRef(tab.id, ref);
  if (expectedFrame && element.frame.id !== expectedFrame.id) {
    throw new StaleElementError('ref belongs to a different frame');
  }
  const docGone = isDocumentGoneForElement(element);
  if (desired === 'detached' || desired === 'hidden') {
    if (docGone) return { matched: true, frame: element.frame, stillLive: false };
    // If a same-document context invalidation bumped `frame.generation`, re-probe the same
    // backendNodeId on the rebuilt isolated world instead of assuming disappearance.
    const probeEl =
      element.frame.generation === element.generation
        ? element
        : new Element(
            element.frame,
            element.backendNodeId,
            element.frame.generation,
            element.session,
          );
    try {
      const ok = await probeEl.evaluate(checkRefState, desired, {
        world: 'isolated',
        ...pollStep(),
      });
      if (!ok) return { matched: false };
      return { matched: true, frame: element.frame, stillLive: true };
    } catch (error) {
      if (isConfirmedAbsentError(error, element)) {
        return { matched: true, frame: element.frame, stillLive: false };
      }
      if (isRecoverableProbeError(error)) {
        return { matched: false };
      }
      throw error;
    }
  }
  if (docGone || element.frame.generation !== element.generation) return { matched: false };
  try {
    const ok = await element.evaluate(checkRefState, desired, { world: 'isolated', ...pollStep() });
    if (!ok) return { matched: false };
    const desc = await session.describe(element, pollStep());
    element.assertValid();
    return {
      matched: true,
      frame: element.frame,
      elementDesc: desc as unknown as Record<string, unknown>,
      stillLive: true,
    };
  } catch (error) {
    if (isRecoverableProbeError(error)) return { matched: false };
    throw error;
  }
}

function dialogMatchesFrame(
  session: BrowserMcpSession,
  tab: Tab,
  frameTarget: FrameTarget,
  dialogFrameId: string | undefined,
): Frame | 'unscoped' | undefined {
  if (!hasExplicitFrameTarget(frameTarget)) return 'unscoped';
  if (!dialogFrameId) return undefined;
  const matched = matchSingleFrame(session, tab, frameTarget);
  return matched && matched.id === dialogFrameId ? matched : undefined;
}

/** Shared post-async-probe pin confirmation for every document/frame-scoped branch in `probeConditionOnce`. */
function isProbePinStillValid(
  session: BrowserMcpSession,
  tab: Tab,
  pin: DocumentPin | undefined,
  allowDetached = false,
): boolean {
  if (!pin) return true;
  if (allowDetached && pin.frame.detached) return true;
  return isDocumentPinValid(session, tab, pin);
}

/**
 * Single-source atomic single-tick condition probe used by ALL 5 wait/expect entry points:
 * `browser_wait`, `browser_navigate.expect`, `browser_act` wait steps, `browser_act.expect`,
 * and `browser_act.expect.anyOf`.
 *
 * For document-scoped conditions, pins `(frame, session, generation, documentCommit)` across all
 * sub-checks and re-verifies the pin and URL before returning `matched`, preventing cross-document
 * stitching across rapid navigations.
 */
async function probeConditionOnce(
  branch: NormalizedExpectBranch,
  ctx: ProbeContext,
  pollStep: () => WaitOptions,
): Promise<ProbeOutcome> {
  const { session, tab, tabAlias, armed, commitBaseline, inAnyOf } = ctx;

  if (branch.kind === 'newTab') {
    const candidates = armed?.newTabScope
      ? session.attributedNewTabs(armed.newTabScope)
      : session.tabs().filter((candidate) => !armed?.beforeTabIds.has(candidate.id));
    for (const candidate of candidates) {
      if (candidate.closed) continue;
      if (branch.url && !urlPatternMatches(branch.url, candidate.url)) continue;
      return {
        status: 'matched',
        verification: {
          matched: true,
          kind: 'newTab',
          newTab: { tabId: session.tabAlias(candidate.id), url: candidate.url },
        },
      };
    }
    return { status: 'pending' };
  }

  if (branch.kind === 'download') {
    const beforeSeq = armed?.beforeDownloadSeq ?? 0;
    const list = session.downloadList({
      tabId: tabAlias,
      ...(branch.filter ? { filter: branch.filter } : {}),
    });
    const completed = list.find((d) => d.sequence > beforeSeq && d.state === 'completed');
    if (completed) {
      return {
        status: 'matched',
        verification: { matched: true, kind: 'download', download: completed },
      };
    }
    if (!inAnyOf) {
      const terminated = list.find(
        (d) => d.sequence > beforeSeq && d.state !== 'inProgress' && d.state !== 'completed',
      );
      if (terminated) {
        throw new EnrichedStepError(
          new Error(
            `Expected completed download, got state="${terminated.state}" (${terminated.file || terminated.suggestedFilename})`,
          ),
          { download: terminated },
        );
      }
    }
    return { status: 'pending' };
  }

  if (branch.kind === 'modal') {
    const needle = branch.name?.toLowerCase();
    const native = session.dialog(tab.id);
    if (native && (!needle || native.message.toLowerCase().includes(needle))) {
      const dialogScope = dialogMatchesFrame(
        session,
        tab,
        branch.frameTarget,
        session.dialogFrameId(tab.id),
      );
      if (dialogScope) {
        return {
          status: 'matched',
          ...(dialogScope !== 'unscoped' ? { matchedFrame: dialogScope } : {}),
          verification: {
            matched: true,
            kind: 'modal',
            dialog: native,
            ...(dialogScope !== 'unscoped' ? { frameId: session.frameAlias(dialogScope.id) } : {}),
          },
        };
      }
    }
    const frame = matchSingleFrame(session, tab, branch.frameTarget);
    if (!frame) return { status: 'pending' };
    const pin = captureDocumentPin(frame, branch.frameTarget);
    try {
      const found = await session.findActiveModal(tabAlias, frame.id, needle, pollStep());
      if (!found) return { status: 'pending' };
      // Re-verify the pinned frame and logical selector after the async AX/geometry probe so route
      // drift mid-probe cannot satisfy a frame-scoped modal branch.
      if (!isProbePinStillValid(session, tab, pin)) return { status: 'pending' };
      return {
        status: 'matched',
        matchedFrame: frame,
        verification: {
          matched: true,
          kind: 'modal',
          modal: found.modal,
          frameId: found.frameId,
        },
      };
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
  }

  if (branch.kind === 'modalGone') {
    if (session.dialog(tab.id)) return { status: 'pending' };
    const explicit = hasExplicitFrameTarget(branch.frameTarget);
    const frameKey = modalGoneFrameKey(branch.frameTarget);
    const frame = matchSingleFrame(session, tab, branch.frameTarget);
    if (!frame) {
      if (explicit) {
        const prev = armed?.seenModalFrames?.get(frameKey);
        // Never falsely satisfy modalGone when the frame was never observed OR is still alive
        // (e.g. a same-frame URL/hash change stopped matching a logical url glob).
        if (!prev || !prev.detached) {
          return { status: 'pending' };
        }
      }
      return {
        status: 'matched',
        verification: { matched: true, kind: 'modalGone' },
      };
    }
    if (explicit) armed?.seenModalFrames?.set(frameKey, frame);
    const pin = captureDocumentPin(frame, branch.frameTarget);
    try {
      const active = await session.findActiveModal(tabAlias, frame.id, undefined, pollStep());
      if (active) return { status: 'pending' };
      if (session.dialog(tab.id)) return { status: 'pending' };
      if (frame.detached) {
        return { status: 'matched', verification: { matched: true, kind: 'modalGone' } };
      }
      if (!isProbePinStillValid(session, tab, pin)) return { status: 'pending' };
      return {
        status: 'matched',
        matchedFrame: frame,
        verification: {
          matched: true,
          kind: 'modalGone',
          frameId: session.frameAlias(frame.id),
        },
      };
    } catch (error) {
      if (isRecoverableProbeError(error)) {
        if (explicit && frame.detached) {
          return { status: 'matched', verification: { matched: true, kind: 'modalGone' } };
        }
        return { status: 'pending' };
      }
      throw error;
    }
  }

  // branch.kind === 'document'
  const hasExplicitFrame = hasExplicitFrameTarget(branch.frameTarget);

  // Ref-only check (e.g. ref + state, optionally combined with explicit frame ownership check).
  if (
    branch.ref !== undefined &&
    !branch.newDocument &&
    !branch.url &&
    !branch.loadState &&
    !branch.textGone
  ) {
    let expectedFrame: Frame | undefined;
    let framePin: DocumentPin | undefined;
    if (hasExplicitFrame) {
      expectedFrame = matchSingleFrame(session, tab, branch.frameTarget);
      if (!expectedFrame) return { status: 'pending' };
      framePin = captureDocumentPin(expectedFrame, branch.frameTarget);
    }
    const probed = await probeRefState(
      session,
      tab,
      branch.ref,
      branch.state,
      expectedFrame,
      pollStep,
    );
    if (!probed.matched) return { status: 'pending' };
    // Re-verify the explicit frame pin (including logical url/name selector and uniqueness) once
    // the async probe returns, unless the frame itself detached for a negative state.
    if (!isProbePinStillValid(session, tab, framePin, !probed.stillLive)) {
      return { status: 'pending' };
    }
    const frameAlias = session.frameAlias(probed.frame.id);
    return {
      status: 'matched',
      ...(probed.stillLive ? { matchedFrame: probed.frame } : {}),
      verification: {
        matched: true,
        kind: 'condition',
        frameId: frameAlias,
        detail: {
          matched: true,
          tabId: tabAlias,
          url: tab.url,
          ref: branch.ref,
          state: branch.state,
          frameId: frameAlias,
          ...(probed.elementDesc ? { element: probed.elementDesc } : {}),
        },
      },
    };
  }

  // Frame-pinned document condition (supports single AND compound conditions on ONE document!).
  const frame = matchSingleFrame(session, tab, branch.frameTarget);
  if (!frame) return { status: 'pending' };
  if (branch.newDocument === true) {
    if (!commitBaseline) {
      throw new ActionabilityError(
        'newDocument wait requires a preceding input step that dispatched an action',
      );
    }
    if (!isCommittedNewDocument(frame, commitBaseline)) {
      return { status: 'pending' };
    }
  }

  const pin = captureDocumentPin(frame, branch.frameTarget);
  const frameAlias = session.frameAlias(frame.id);
  const readCurrentUrl = () => (hasExplicitFrame ? frame.url : tab.url);

  // 1. URL check
  const matchedUrl = readCurrentUrl();
  if (branch.url !== undefined && !urlPatternMatches(branch.url, matchedUrl)) {
    return { status: 'pending' };
  }

  // 2. LoadState check
  if (branch.loadState !== undefined) {
    const requireComplete =
      branch.loadState === 'complete' ||
      branch.loadState === 'load' ||
      branch.loadState === 'networkidle';
    let ready: boolean;
    try {
      ready = await frame.evaluate(
        (needComplete) => {
          const s = document.readyState;
          return needComplete ? s === 'complete' : s === 'interactive' || s === 'complete';
        },
        requireComplete,
        { world: 'isolated', ...pollStep() },
      );
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
    if (!ready) return { status: 'pending' };
    if (branch.loadState === 'networkidle' && frame.networkIdleLoader !== frame.loaderId) {
      return { status: 'pending' };
    }
  }

  const detail: Record<string, unknown> = {
    matched: true,
    tabId: tabAlias,
    url: matchedUrl,
    ...(hasExplicitFrame || branch.newDocument ? { frameId: frameAlias } : {}),
    ...(branch.newDocument ? { newDocument: true } : {}),
    ...(branch.loadState ? { loadState: branch.loadState } : {}),
  };

  // 3. Ref check (when combined with url/loadState/textGone on the pinned document)
  if (branch.ref !== undefined) {
    const probed = await probeRefState(session, tab, branch.ref, branch.state, frame, pollStep);
    if (!probed.matched) return { status: 'pending' };
    detail.ref = branch.ref;
    detail.state = branch.state;
    if (probed.elementDesc) detail.element = probed.elementDesc;
  }

  // 4. Target check
  if (branch.target !== undefined) {
    const desired = branch.state;
    const wantAbsent = desired === 'hidden' || desired === 'detached';
    try {
      if (branch.target.kind === 'text') {
        const exactMatch = branch.target.exact === true;
        const useElementQuery =
          exactMatch || desired === 'attached' || desired === 'enabled' || desired === 'detached';
        if (!useElementQuery) {
          const present = await probeVisibleTextOnce(session, frame, branch.target.text, pollStep);
          if (present === 'pending' || present !== !wantAbsent) return { status: 'pending' };
          if (wantAbsent) detail.textGone = branch.target.text;
          else detail.text = branch.target.text;
        } else {
          const visibilityFilter =
            desired === 'attached' || desired === 'detached'
              ? undefined
              : { visible: true, enabled: desired === 'enabled' ? true : undefined };
          const elements = await query(
            frame,
            { text: branch.target.text, ...(exactMatch ? { exact: true } : {}) },
            { limit: 1, visible: desired !== 'attached' && desired !== 'detached', ...pollStep() },
            undefined,
            visibilityFilter,
          );
          if (wantAbsent) {
            if (elements.length !== 0) return { status: 'pending' };
            detail.state = desired;
            detail.text = branch.target.text;
          } else {
            if (!elements.length) return { status: 'pending' };
            detail.state = desired;
            detail.text = branch.target.text;
            detail.element = await session.describe(elements[0]!, pollStep());
          }
        }
      } else if (branch.target.kind === 'role') {
        const visibilityFilter =
          desired === 'attached' || desired === 'detached'
            ? undefined
            : { visible: true, enabled: desired === 'enabled' ? true : undefined };
        const matches = await session.findByRole(
          frame,
          {
            role: branch.target.role,
            ...(branch.target.name !== undefined ? { name: branch.target.name } : {}),
            ...(branch.target.exact !== undefined ? { exact: branch.target.exact } : {}),
          },
          pollStep(),
          { limit: 1, ...visibilityFilter },
        );
        if (wantAbsent) {
          if (matches.length !== 0) return { status: 'pending' };
          detail.state = desired;
        } else {
          if (!matches.length) return { status: 'pending' };
          const first = matches[0]!;
          detail.state = desired;
          detail.element = await session.describe(first.element, pollStep(), {
            role: first.role,
            name: first.name,
          });
        }
      } else {
        const visibilityFilter =
          desired === 'attached' || desired === 'detached'
            ? undefined
            : { visible: true, enabled: desired === 'enabled' ? true : undefined };
        const selector: Exclude<Selector, { role: string }> =
          branch.target.kind === 'css'
            ? { css: branch.target.css }
            : { xpath: branch.target.xpath };
        const elements = await query(
          frame,
          selector,
          { limit: 1, ...pollStep() },
          undefined,
          visibilityFilter,
        );
        if (wantAbsent) {
          if (elements.length !== 0) return { status: 'pending' };
          detail.state = desired;
        } else {
          if (!elements.length) return { status: 'pending' };
          detail.state = desired;
          detail.element = await session.describe(elements[0]!, pollStep());
        }
      }
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
  }

  // 5. textGone check
  if (branch.textGone !== undefined) {
    const present = await probeVisibleTextOnce(session, frame, branch.textGone, pollStep);
    if (present === 'pending' || present === true) return { status: 'pending' };
    detail.textGone = branch.textGone;
  }

  // 6. Atomic single-document re-verification:
  // Confirm the frame did not navigate, detach, switch sessions, become ambiguous, or change URL
  // mid-probe so compound conditions cannot be satisfied across two different documents.
  if (!isProbePinStillValid(session, tab, pin)) {
    return { status: 'pending' };
  }
  const finalUrl = readCurrentUrl();
  if (branch.url !== undefined && !urlPatternMatches(branch.url, finalUrl)) {
    return { status: 'pending' };
  }
  detail.url = finalUrl;

  return {
    status: 'matched',
    matchedFrame: frame,
    verification: {
      matched: true,
      kind: 'condition',
      ...(hasExplicitFrame || branch.newDocument ? { frameId: frameAlias } : {}),
      detail,
    },
  };
}

function describeConditionForTimeout(branch: NormalizedExpectBranch): string {
  if (branch.kind === 'modal') {
    return branch.name ? `modal matching ${JSON.stringify(branch.name)}` : 'active modal dialog';
  }
  if (branch.kind === 'modalGone') return 'active modal dialog to close';
  if (branch.kind === 'newTab') {
    return branch.url ? `new tab matching ${JSON.stringify(branch.url)}` : 'new tab';
  }
  if (branch.kind === 'download') {
    return branch.filter ? `download matching ${JSON.stringify(branch.filter)}` : 'download';
  }
  const parts: string[] = [];
  if (branch.newDocument) parts.push(`new document in ${describeFrameTarget(branch.frameTarget)}`);
  if (branch.url) parts.push(`URL ${JSON.stringify(branch.url)}`);
  if (branch.loadState) parts.push(`loadState "${branch.loadState}"`);
  if (branch.ref) parts.push(`ref ${branch.ref} (${branch.state})`);
  if (branch.target) parts.push(`${JSON.stringify(branch.target)} (${branch.state})`);
  if (branch.textGone) parts.push(`textGone ${JSON.stringify(branch.textGone)}`);
  return parts.join(' + ') || 'condition';
}

/** Shared cooperative poll loop for a single condition or `anyOf` branches. */
async function pollConditions(
  branches: readonly NormalizedExpectBranch[],
  ctx: ProbeContext,
  waitOptions: { timeout: number; signal: AbortSignal },
  mode: 'single' | 'anyOf',
): Promise<{ verification: ExpectationVerification; matchedFrame?: Frame }> {
  const { session, tab } = ctx;
  const deadline = performance.now() + waitOptions.timeout;
  const dialogAbort = new AbortController();
  let openedDialog: { type: string; message: string; defaultPrompt: string } | undefined;
  let openedDialogFrameId: string | undefined;
  const offDialog = tab.session.on('Page.javascriptDialogOpening', (event) => {
    openedDialog = {
      type: event.type,
      message: event.message.slice(0, 2000),
      defaultPrompt: event.defaultPrompt ?? '',
    };
    openedDialogFrameId = event.frameId || undefined;
    dialogAbort.abort(new Error('Interrupted by JavaScript dialog'));
  });
  const combinedSignal = AbortSignal.any([waitOptions.signal, dialogAbort.signal]);

  const handleOpenDialog = (
    dialog: {
      type: string;
      message: string;
      defaultPrompt: string;
    },
    dialogFrameId: string | undefined,
  ): { verification: ExpectationVerification; matchedFrame?: Frame } => {
    for (let idx = 0; idx < branches.length; idx++) {
      const branch = branches[idx]!;
      if (branch.kind === 'modal') {
        const needle = branch.name?.toLowerCase();
        if (!needle || dialog.message.toLowerCase().includes(needle)) {
          const dialogScope = dialogMatchesFrame(session, tab, branch.frameTarget, dialogFrameId);
          if (!dialogScope) continue;
          const matchedFrame = dialogScope !== 'unscoped' ? dialogScope : undefined;
          const matchedModal: ExpectationVerification = {
            matched: true,
            kind: 'modal',
            dialog,
            ...(matchedFrame ? { frameId: session.frameAlias(matchedFrame.id) } : {}),
          };
          if (mode === 'anyOf') {
            return {
              matchedFrame,
              verification: {
                matched: true,
                kind: 'anyOf',
                matchedIndex: idx,
                verification: matchedModal,
                dialog,
                ...(matchedFrame ? { frameId: session.frameAlias(matchedFrame.id) } : {}),
              },
            };
          }
          return { verification: matchedModal, matchedFrame };
        }
      }
    }
    return {
      verification: {
        matched: false,
        kind:
          mode === 'anyOf'
            ? 'anyOf'
            : branches[0]!.kind === 'document'
              ? 'condition'
              : branches[0]!.kind,
        interruptedByDialog: true,
        dialog,
      },
    };
  };

  try {
    while (true) {
      waitOptions.signal.throwIfAborted();
      if (tab.closed) {
        throw new StealthCdpError(
          mode === 'anyOf'
            ? 'Tab closed while waiting for anyOf expectation'
            : `Tab closed while waiting for ${describeConditionForTimeout(branches[0]!)}`,
        );
      }
      if (deadline - performance.now() <= 0) break;
      const currentDialog = openedDialog ?? session.dialog(tab.id);
      if (currentDialog) {
        const currentDialogFrameId = openedDialog
          ? openedDialogFrameId
          : session.dialogFrameId(tab.id);
        return handleOpenDialog(currentDialog, currentDialogFrameId);
      }

      for (let idx = 0; idx < branches.length; idx++) {
        waitOptions.signal.throwIfAborted();
        if (dialogAbort.signal.aborted) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const sliceMs = Math.min(Math.ceil(remaining), 1500);
        const pollStep = budget({ timeout: sliceMs, signal: combinedSignal }, 'Probing condition');
        let outcome: ProbeOutcome;
        try {
          outcome = await probeConditionOnce(branches[idx]!, ctx, pollStep);
        } catch (error) {
          if (dialogAbort.signal.aborted && !waitOptions.signal.aborted) break;
          if (error instanceof TimeoutError) {
            if (deadline - performance.now() > 0) continue;
            break;
          }
          throw error;
        }
        if (outcome.status === 'matched') {
          const settled = settleProbe({
            signal: waitOptions.signal,
            deadline,
            session,
            tabId: tab.id,
            checkDialog: !outcome.verification.dialog,
            dialogAborted: dialogAbort.signal.aborted,
          });
          if (settled.status !== 'ok') break;
          if (mode === 'anyOf') {
            const hit = outcome.verification;
            return {
              matchedFrame: outcome.matchedFrame,
              verification: {
                matched: true,
                kind: 'anyOf',
                matchedIndex: idx,
                verification: hit,
                ...(hit.modal ? { modal: hit.modal } : {}),
                ...(hit.frameId ? { frameId: hit.frameId } : {}),
                ...(hit.newTab ? { newTab: hit.newTab } : {}),
                ...(hit.download ? { download: hit.download } : {}),
                ...(hit.dialog ? { dialog: hit.dialog } : {}),
              },
            };
          }
          return { verification: outcome.verification, matchedFrame: outcome.matchedFrame };
        }
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (dialogAbort.signal.aborted || session.dialog(tab.id)) continue;
      await delay(Math.min(40, Math.ceil(remaining)), combinedSignal).catch(() => {});
    }

    const desc =
      mode === 'anyOf'
        ? `anyOf (${branches.length} branches)`
        : describeConditionForTimeout(branches[0]!);
    const missingFrameIds = new Set<string>();
    for (const branch of branches) {
      const targetFrameId =
        branch.kind === 'document' || branch.kind === 'modal' || branch.kind === 'modalGone'
          ? branch.frameTarget.frameId
          : undefined;
      if (targetFrameId && session.matchFrames(tab, { frameId: targetFrameId }).length === 0) {
        missingFrameIds.add(targetFrameId);
      }
    }
    const frameHint = missingFrameIds.size
      ? `; frameId ${[...missingFrameIds].map((id) => JSON.stringify(id)).join(', ')} did not match any live frame (frameId no longer falls back to iframe.name — use frame: { name } to match by iframe name, e.g. {"frame":{"name":"checkout"}})`
      : '';
    throw new TimeoutError(
      `Timed out after ${waitOptions.timeout}ms waiting for ${desc}${frameHint}`,
    );
  } finally {
    offDialog();
  }
}

/** Evaluates a normalized `browser_wait` or `browser_navigate.expect` condition. */
export async function waitForDocumentCondition(
  session: BrowserMcpSession,
  tab: Tab,
  condition: NormalizedDocumentCondition,
  waitOptions: { timeout: number; signal: AbortSignal },
  navigationBaseline?: NavigationBaseline,
): Promise<Record<string, unknown>> {
  const commitBaseline =
    condition.newDocument === true ? requireDispatchedBaseline(navigationBaseline) : undefined;
  const tabAlias = session.tabAlias(tab.id);
  const { verification, matchedFrame } = await pollConditions(
    [condition],
    { session, tab, tabAlias, commitBaseline },
    waitOptions,
    'single',
  );
  if (verification.interruptedByDialog) {
    return {
      matched: false,
      interruptedByDialog: true,
      tabId: tabAlias,
      url: tab.url,
      dialog: verification.dialog,
    };
  }
  if (condition.newDocument === true && commitBaseline && matchedFrame) {
    commitBaseline.set(matchedFrame.id, {
      frame: matchedFrame,
      documentCommit: matchedFrame.documentCommit,
    });
  }
  return verification.detail ?? { matched: true, tabId: tabAlias, url: tab.url };
}

/** Evaluates a normalized `browser_act` `wait` step (`delay`, `value`, `matchStep`, or single-document condition). */
export async function executeNormalizedWaitStep(
  session: BrowserMcpSession,
  tab: Tab,
  step: NormalizedWaitStep,
  waitOptions: { timeout: number; signal: AbortSignal },
  batchState?: BatchExecutionState,
): Promise<Record<string, unknown>> {
  const tabAlias = session.tabAlias(tab.id);
  const openDialog = session.dialog(tab.id);
  if (openDialog) {
    return {
      matched: false,
      interruptedByDialog: true,
      tabId: tabAlias,
      url: tab.url,
      dialog: openDialog,
    };
  }

  if (step.kind === 'value' || step.kind === 'matchStep') {
    const resolved = resolveValueExpectation(session, tab, step, batchState, 'matchStepIndex');
    const verified = await verifyElementValueStability({
      session,
      tab,
      ...resolved,
      waitOptions,
    });
    return { ...verified, tabId: tabAlias, url: tab.url };
  }

  const timerStep = budget(waitOptions, 'Wait');
  const delayMs = step.kind === 'delay' ? step.ms : step.delayMs;
  if (delayMs !== undefined) {
    const dialogAbort = new AbortController();
    let openedDialog: { type: string; message: string; defaultPrompt: string } | undefined;
    const offDialog = tab.session.on('Page.javascriptDialogOpening', (event) => {
      openedDialog = {
        type: event.type,
        message: event.message.slice(0, 2000),
        defaultPrompt: event.defaultPrompt ?? '',
      };
      dialogAbort.abort(new Error('Interrupted by JavaScript dialog'));
    });
    const delaySignal = AbortSignal.any([waitOptions.signal, dialogAbort.signal]);
    try {
      const slice = timerStep();
      const budgetMs = slice.timeout;
      if (budgetMs !== undefined && delayMs > budgetMs) {
        await delay(budgetMs, delaySignal);
        if (openedDialog) {
          timerStep();
          return {
            matched: false,
            interruptedByDialog: true,
            tabId: tabAlias,
            url: tab.url,
            dialog: openedDialog,
          };
        }
        throw new TimeoutError(`Timed out waiting ${delayMs}ms after ${budgetMs}ms`);
      }
      await delay(delayMs, delaySignal);
      timerStep();
    } catch (error) {
      if (!waitOptions.signal.aborted && (openedDialog || dialogAbort.signal.aborted)) {
        timerStep();
        return {
          matched: false,
          interruptedByDialog: true,
          tabId: tabAlias,
          url: tab.url,
          dialog: openedDialog ?? session.dialog(tab.id),
        };
      }
      throw error;
    } finally {
      offDialog();
    }
    if (step.kind === 'delay') {
      return { matched: true, tabId: tabAlias, url: tab.url };
    }
  }

  if (step.kind === 'delay') {
    return { matched: true, tabId: tabAlias, url: tab.url };
  }
  const remaining = timerStep();
  return waitForDocumentCondition(
    session,
    tab,
    step,
    { timeout: remaining.timeout ?? waitOptions.timeout, signal: remaining.signal! },
    step.newDocument === true ? batchState?.navigationBaseline : undefined,
  );
}

/** Verifies a post-action `browser_act.expect` (pre-normalized by `normalizeActExpect`). */
export async function verifyExpectation(
  session: BrowserMcpSession,
  tab: Tab,
  expect: NormalizedActExpect,
  armed: ArmedExpectation,
  waitOptions: { timeout: number; signal: AbortSignal },
  options?: { batchState?: BatchExecutionState },
): Promise<ExpectationVerification> {
  const tabAlias = session.tabAlias(tab.id);

  if (expect.kind === 'value' || expect.kind === 'matchStep') {
    const resolved = resolveValueExpectation(
      session,
      tab,
      expect,
      options?.batchState,
      'expect.matchStepIndex',
    );
    const res = await verifyElementValueStability({
      session,
      tab,
      ...resolved,
      waitOptions,
    });
    return { kind: 'value', ...res };
  }

  if (expect.kind === 'anyOf') {
    const { verification } = await pollConditions(
      expect.branches,
      { session, tab, tabAlias, armed, inAnyOf: true },
      waitOptions,
      'anyOf',
    );
    return verification;
  }

  const { verification } = await pollConditions(
    [expect],
    { session, tab, tabAlias, armed, inAnyOf: false },
    waitOptions,
    'single',
  );
  return verification;
}
