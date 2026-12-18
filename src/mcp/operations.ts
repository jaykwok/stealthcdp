import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Frame } from '../page/frames.ts';
import type { Environment, Tab } from '../page/tab.ts';
import type { Element } from '../dom/element.ts';
import { query, type Selector } from '../dom/query.ts';
import { sanitizeDownloadFilename } from '../browser/download.ts';
import { writeFileAtomic } from '../fs-utils.ts';
import {
  ActionBlockedError,
  ActionabilityError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import {
  checkedInputPolicy,
  cloneInputPolicy,
  InputActionError,
  InputBlockedError,
  type InputPolicy,
} from '../input/behavior.ts';
import { isFrameGone } from '../protocol/errors.ts';
import { bounded, type WaitOptions } from '../utils.ts';
import { STATE_NAME_RE } from './auth.ts';
import { DispatchLedger, type ToolExecution } from './execution.ts';
import {
  EvaluatePreflightError,
  evaluateScript,
  MAX_ARGUMENT_LENGTH,
  MAX_SAVE_RESULT_LENGTH,
  MAX_SCRIPT_LENGTH,
} from './evaluate.ts';
import {
  renderConsoleEntries,
  renderFindElements,
  renderNetworkEntries,
  renderReadItems,
} from './format.ts';
import { markedScreenshot, renderMarksLegend } from './marks.ts';
import {
  ArtifactSaveError,
  MAX_STREAM_ARTIFACT_BYTES,
  resolveScriptFile,
  saveArtifactStream,
  saveEvaluateArtifact,
  validateSaveArtifactOptions,
  type SaveArtifactOptions,
} from './scripts.ts';
import {
  actWaitOutcomes,
  BrowserMcpSession,
  DownloadWaitTimeoutError,
  inputBlockedCause,
  matchesPattern,
  type BrowserActionContext,
  type FrameLocator,
  type SnapshotOptions,
  type WindowOpenEntry,
} from './session.ts';
import { scaleForMaxWidth } from './snapshot.ts';
import { readState, writeState } from './state.ts';
import {
  delayPairSchema,
  executeInteractionStep,
  fillDelayPairSchema,
  inputWasSent,
  ModifierReleaseError,
  stepsPairSchema,
  validateInteractionStep,
  type ExecutableStep,
} from './step-executor.ts';
import {
  assertDocumentPin,
  assertDocumentStable,
  canonicalHref,
  captureDocumentPin,
  EnrichedStepError,
  frameIdSchema,
  frameLocatorSchema,
  normalizeLocator,
  refSchema,
  validateFrameTarget,
  type LocatorInput,
} from './targets.ts';
import {
  armExpectation,
  collectExpectRefs,
  executeNormalizedWaitStep,
  normalizeActExpect,
  normalizeCondition,
  verifyExpectation,
  waitForDocumentCondition,
  type ActExpectInput,
  type BatchExecutionState,
  type ConditionInput,
  type NormalizedActExpect,
  type NormalizedDocumentCondition,
  type NormalizedWaitStep,
} from './conditions.ts';

export type SnapshotMode = 'interactive' | 'viewport' | 'full' | 'diff';

const MAX_SCREENSHOT_BYTES = 4_500_000;

export const readAnnotations: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const writeAnnotations: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const navigateAnnotations: ToolAnnotations = {
  ...writeAnnotations,
  destructiveHint: false,
};

export const httpOrBlankUrl = z
  .string()
  .max(8192)
  .refine((value) => {
    if (value === 'about:blank') return true;
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, 'Use an absolute HTTP(S) URL or about:blank');

export const waitUntilSchema = z
  .enum(['commit', 'domcontentloaded', 'load', 'networkidle'])
  .default('load')
  .describe('Navigation milestone; networkidle waits for 500 ms without network requests');

export const waitForEnum = z.enum(['none', 'auto', 'settle', 'load']);
export const waitForDesc =
  'After acting: auto waits briefly for navigation; settle also waits for SPA DOM/resource quiet; load expects navigation; none returns immediately';

export const snapshotModeEnum = z.enum(['interactive', 'viewport', 'full', 'diff']);

const snapshotConfigBase = {
  mode: snapshotModeEnum.optional(),
  excludeDisabled: z.boolean().optional(),
  excludeReadonly: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  frameId: frameIdSchema,
  frame: frameLocatorSchema.optional(),
};

export const actSnapshotSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      ...snapshotConfigBase,
      root: z.union([z.literal('activeDialog'), refSchema]).optional(),
    }),
  ])
  .default(false)
  .describe(
    'Return a follow-up snapshot: true, false, or { mode?, root? ("activeDialog"|ref), excludeDisabled?, excludeReadonly?, limit?, frameId?, frame? }',
  );

export const modalSnapshotSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      ...snapshotConfigBase,
      root: z.literal('activeDialog').optional(),
    }),
  ])
  .default(false)
  .describe(
    'Return a follow-up snapshot: true, false, or { mode?, root? ("activeDialog"), excludeDisabled?, excludeReadonly?, limit?, frameId?, frame? }',
  );

export type SnapshotArg =
  | boolean
  | {
      mode?: SnapshotMode;
      root?: string;
      excludeDisabled?: boolean;
      excludeReadonly?: boolean;
      limit?: number;
      frameId?: string;
      frame?: FrameLocator;
    };

export interface SnapshotOverrides {
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  limit?: number;
  frameId?: string;
  frame?: FrameLocator;
}

export interface NormalizedSnapshotRequest {
  readonly enabled: boolean;
  readonly mode: SnapshotMode;
  readonly root?: string;
  readonly options?: SnapshotOverrides;
}

const LEGACY_SNAPSHOT_KEYS = new Set(['snapshotMode', 'snapshotRoot', 'snapshotOptions']);

/** Zod 4 error hook rejecting removed v0.3.x top-level snapshot fields with a migration hint. */
export function legacySnapshotFieldError(iss: unknown): string | undefined {
  const issue = iss as { code?: string; keys?: readonly string[] };
  if (issue.code !== 'unrecognized_keys' || !issue.keys?.length) return undefined;
  const legacy = issue.keys.filter((k) => LEGACY_SNAPSHOT_KEYS.has(k));
  if (legacy.length === 0) return undefined;
  return `Unrecognized key(s): ${legacy.join(', ')}. In v0.4.0, snapshotMode/snapshotRoot/snapshotOptions were merged into snapshot: { mode, root, excludeDisabled, excludeReadonly, limit, frameId, frame }.`;
}

/** Validates and normalizes the unified `snapshot` argument once before any navigation or action. */
export function normalizeSnapshotArg(
  input: SnapshotArg | undefined,
  label = 'snapshot',
): NormalizedSnapshotRequest {
  if (!input) return { enabled: false, mode: 'interactive' };
  if (input === true) return { enabled: true, mode: 'interactive' };
  validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  if (input.root !== undefined && input.mode === 'diff') {
    throw new TypeError(
      `${label}.root cannot be combined with mode="diff"; use mode="interactive" (default), "viewport", or "full"`,
    );
  }
  const hasOptions =
    input.excludeDisabled !== undefined ||
    input.excludeReadonly !== undefined ||
    input.limit !== undefined ||
    input.frameId !== undefined ||
    input.frame !== undefined;
  return {
    enabled: true,
    mode: input.mode ?? 'interactive',
    ...(input.root !== undefined ? { root: input.root } : {}),
    ...(hasOptions
      ? {
          options: {
            ...(input.excludeDisabled !== undefined
              ? { excludeDisabled: input.excludeDisabled }
              : {}),
            ...(input.excludeReadonly !== undefined
              ? { excludeReadonly: input.excludeReadonly }
              : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.frameId !== undefined ? { frameId: input.frameId } : {}),
            ...(input.frame !== undefined ? { frame: input.frame } : {}),
          },
        }
      : {}),
  };
}

export const saveAsArtifactSchema = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(255)
      .describe('Plain destination file name inside downloadDir (no path separators)'),
    overwrite: z
      .boolean()
      .optional()
      .describe('When true, atomically replace an existing file instead of auto-suffixing'),
    encoding: z
      .enum(['auto', 'utf8', 'base64'])
      .optional()
      .describe(
        'How to encode a string return value (auto writes strings as utf8 and objects as JSON)',
      ),
    minBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Require at least this many bytes before committing the file'),
    expectedBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Require this exact byte length before committing the file'),
  })
  .describe(
    'Write script output (JSON, text, base64, Blob, or ArrayBuffer) directly inside downloadDir',
  );

export const scriptArgSchema = z
  .unknown()
  .default(null)
  .refine((value) => {
    try {
      return (
        z.json().safeParse(value).success && JSON.stringify(value).length <= MAX_ARGUMENT_LENGTH
      );
    } catch {
      return false;
    }
  }, `arg must be JSON data within ${MAX_ARGUMENT_LENGTH} JSON characters`)
  .describe('JSON input available as arg in the script; defaults to null');

export const inputPolicySchema = z.strictObject({
  mode: z.enum(['instant', 'human']).optional(),
  seed: z.number().int().min(0).max(0xffff_ffff).optional(),
  moveDuration: delayPairSchema.optional(),
  moveSteps: stepsPairSchema.optional(),
  pause: delayPairSchema.optional(),
  pressDelay: delayPairSchema.optional(),
  keyDelay: delayPairSchema.optional(),
  scrollSteps: stepsPairSchema.optional(),
  wheelProfile: z.enum(['trackpad', 'wheel']).optional(),
  wheelNotch: z.number().min(1).max(1000).optional(),
  pointerGrid: z
    .union([
      z.literal('auto'),
      z.literal(false),
      z.strictObject({
        scale: z.number().min(0.25).max(20),
        phase: z.strictObject({ x: z.number(), y: z.number() }).optional(),
      }),
    ])
    .optional(),
  lateMoves: z.enum(['send', 'skip']).optional(),
  targetInset: z.number().min(0).max(0.45).optional(),
  typing: z.enum(['auto', 'keys', 'insertText']).optional(),
  scroll: z.enum(['auto', 'wheel', 'dom']).optional(),
  activateTab: z.enum(['auto', 'never']).optional(),
  fillCadence: z.enum(['instant', 'chunked', 'auto']).optional(),
  fillDelay: fillDelayPairSchema.optional(),
  presentationRecovery: z.union([z.literal(false), z.number().min(10).max(60_000)]).optional(),
});

export const environmentSchema = z.strictObject({
  viewport: z
    .strictObject({
      width: z.number().int().min(1).max(16384),
      height: z.number().int().min(1).max(16384),
      deviceScaleFactor: z.number().min(0).max(8).optional(),
      mobile: z.boolean().optional(),
      screenWidth: z.number().int().min(1).max(16384).optional(),
      screenHeight: z.number().int().min(1).max(16384).optional(),
    })
    .optional(),
  timezone: z.string().min(1).max(100).optional(),
  locale: z.string().min(1).max(64).optional(),
  acceptLanguage: z.string().min(1).max(200).optional(),
  userAgent: z.string().max(1000).optional(),
  geolocation: z
    .strictObject({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracy: z.number().min(0).max(100_000).optional(),
    })
    .optional(),
});

export const geoipSchema = z.strictObject({
  address: z.string().max(200),
  fields: z.array(z.enum(['timezone', 'geolocation'])).max(2),
});

export const storageTypesSchema = z
  .array(
    z.enum([
      'cookies',
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'cacheStorage',
      'serviceWorkers',
    ]),
  )
  .max(6);

export const storageNameSchema = z.string().regex(STATE_NAME_RE);

export const scriptSourceSchema = z.string().min(1).max(MAX_SCRIPT_LENGTH);
export const scriptFileSchema = z
  .string()
  .min(1)
  .max(500)
  .describe('Relative .js/.mjs path inside the host-configured scriptDir');

export function result(data: Record<string, unknown>, text?: string): CallToolResult {
  return {
    content: [{ type: 'text', text: text ?? JSON.stringify(data) }],
    structuredContent: data,
  };
}

function inputBlockedHint(error: InputBlockedError): string {
  return error.message.includes('still in progress')
    ? 'Input cleanup is still in progress; wait briefly and inspect page state before acting again.'
    : 'Input is blocked on this connection; inspect session state or open a new connection instead of refreshing refs.';
}

function classifyActionabilityHint(
  message: string,
  obscuredBy?: unknown,
): { retryable: boolean; hint: string } {
  if (/checkbox|radio|setChecked/i.test(message)) {
    return {
      retryable: false,
      hint: 'Use browser_act steps with action="check" or action="click" for checkboxes and radio buttons.',
    };
  }
  if (
    /cannot target|requires a <select>|not a <select>|select\(\)|available options/i.test(message)
  ) {
    return {
      retryable: false,
      hint: 'Wrong action or option for this control; use browser_act steps with action="click" or check available options.',
    };
  }
  if (/ambiguous/i.test(message)) {
    return {
      retryable: false,
      hint: 'Target or frame selector matched multiple candidates; narrow the selector or pass an explicit ref/frameId.',
    };
  }
  if (obscuredBy || /obscured|intercept|hit-test|pointer/i.test(message)) {
    return {
      retryable: true,
      hint: 'Target is obscured (see obscuredBy if present); close the overlay, scroll, or wait for animations before retrying.',
    };
  }
  if (/disabled|readonly|read-only/i.test(message)) {
    return {
      retryable: false,
      hint: 'Target control is disabled or read-only; satisfy page prerequisites first.',
    };
  }
  return {
    retryable: true,
    hint: 'Ensure the element is visible, stable, and enabled, or refresh snapshot refs before retrying.',
  };
}

export function toolError(
  rawError: unknown,
  extraOverride?: Record<string, unknown>,
): CallToolResult {
  const error = rawError instanceof EnrichedStepError ? rawError.inner : rawError;
  const extra =
    rawError instanceof EnrichedStepError ? { ...rawError.extra, ...extraOverride } : extraOverride;
  const name = error instanceof Error ? error.name : 'Error';
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
  const stale =
    error instanceof StaleElementError
      ? error
      : error instanceof InputActionError && error.cause instanceof StaleElementError
        ? error.cause
        : undefined;
  const blockedCause = inputBlockedCause(error);
  const causeError =
    error instanceof InputActionError && error.cause instanceof Error
      ? error.cause.name
      : blockedCause?.name;
  let retryable = false;
  let hint: string | undefined;
  if (error instanceof InputActionError) {
    const sent = inputWasSent(error);
    if (error.cause instanceof InputBlockedError) {
      retryable = false;
      hint = inputBlockedHint(error.cause);
    } else if (!sent && error.cause instanceof ActionabilityError) {
      ({ retryable, hint } = classifyActionabilityHint(error.cause.message, extra?.obscuredBy));
    } else {
      retryable = !sent;
      hint = retryable
        ? 'No input events were dispatched; refresh snapshot/refs or adjust the target and retry.'
        : 'Some input events were already dispatched; inspect page state before acting again.';
    }
  } else if (error instanceof StaleElementError) {
    retryable = true;
    hint = extra?.staleCandidates
      ? 'Ref expired; see staleCandidates for live matching refs on the current page, or refresh page observation.'
      : 'Refresh page observation to get current refs.';
  } else if (error instanceof ActionabilityError) {
    ({ retryable, hint } = classifyActionabilityHint(message, extra?.obscuredBy));
  } else if (error instanceof TimeoutError) {
    retryable = true;
    hint = 'Wait for the page condition or increase timeout and retry.';
  } else if (error instanceof InputBlockedError) {
    retryable = false;
    hint = inputBlockedHint(error);
  } else if (error instanceof ActionBlockedError) {
    retryable = false;
    hint = error.hint ?? 'This action was blocked by host policy; do not attempt to bypass it.';
  } else if (error instanceof HandoffActiveError) {
    retryable = true;
    hint = 'Wait for the remote handoff to end with browser_handoff({ action: "wait" }).';
  }
  const effectiveHint =
    extra?.retryable === false && retryable && typeof extra.hint !== 'string'
      ? 'Earlier input or steps already ran; inspect page state before acting again.'
      : hint;
  const data: Record<string, unknown> = {
    error: name,
    message,
    retryable,
    ...(stale?.reason ? { reason: stale.reason } : {}),
    ...(error instanceof ActionBlockedError && error.reason ? { reason: error.reason } : {}),
    ...(error instanceof ActionBlockedError && error.action ? { action: error.action } : {}),
    ...(error instanceof HandoffActiveError && error.handoffId
      ? { handoffId: error.handoffId }
      : {}),
    ...(causeError ? { causeError } : {}),
    ...(blockedCause?.message ? { causeMessage: blockedCause.message } : {}),
    ...(error instanceof ModifierReleaseError
      ? {
          clickCompleted: error.clickCompleted,
          ...(error.cause instanceof Error
            ? { causeError: error.cause.name, causeMessage: error.cause.message }
            : {}),
        }
      : {}),
    ...(error instanceof InputActionError ? { partialInput: error.report } : {}),
    ...(effectiveHint ? { hint: effectiveHint } : {}),
    ...extra,
  };
  return { ...result(data), isError: true };
}

async function saveScreenshotFile(
  dir: string | undefined,
  readOnly: boolean | undefined,
  name: string,
  bytes: Buffer,
  commit?: {
    signal?: AbortSignal;
    onCommitStart?: (commit: Promise<void>) => void;
  },
): Promise<string> {
  if (!dir || readOnly)
    throw new Error('Saving screenshots requires downloadDir and non-readOnly mode');
  if (!name || sanitizeDownloadFilename(name, '') !== name)
    throw new TypeError('saveAs must be a plain file name');
  commit?.signal?.throwIfAborted();
  const resolvedDir = resolve(dir);
  await mkdir(resolvedDir, { recursive: true });
  commit?.signal?.throwIfAborted();
  const realDir = await realpath(resolvedDir);
  commit?.signal?.throwIfAborted();
  const dest = resolve(realDir, name);
  const rel = relative(realDir, dest);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.includes('/') ||
    rel.includes('\\') ||
    rel.includes(sep) ||
    isAbsolute(rel)
  ) {
    throw new TypeError('saveAs must be a plain file name');
  }
  await writeFileAtomic(dest, bytes, 0o600, commit);
  return name;
}

function snapshotOptionsForMode(
  mode: SnapshotMode,
  targetFrameId: string | undefined,
  rootRef: string | undefined,
  defaultIncludeBoxes: boolean,
  overrides?: SnapshotOverrides,
): SnapshotOptions {
  const isInteractive = mode === 'interactive' || mode === 'diff';
  return {
    ...(overrides?.frame ? { frame: overrides.frame } : { frameId: targetFrameId }),
    root: rootRef,
    interactiveOnly: isInteractive,
    viewportOnly: mode === 'viewport',
    includeBoxes: isInteractive ? false : defaultIncludeBoxes,
    ...(overrides?.excludeDisabled !== undefined
      ? { excludeDisabled: overrides.excludeDisabled }
      : {}),
    ...(overrides?.excludeReadonly !== undefined
      ? { excludeReadonly: overrides.excludeReadonly }
      : {}),
    limit: overrides?.limit ?? 200,
    offset: 0,
  };
}

export interface McpOpsContext {
  session: BrowserMcpSession;
  principal: string;
  effectiveReadOnly: boolean;
  canCapture: boolean;
  defaultToolTimeout: number;
  chunkedToolTimeout: number;
  limit: number;
  defaultIncludeBoxes: boolean;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
}

export async function attachSnapshot(
  ops: McpOpsContext,
  tab: Tab,
  data: Record<string, unknown>,
  opts: {
    snapshot: NormalizedSnapshotRequest;
    preferredFrame?: Frame;
    expectModal?: { modal: import('./session.ts').SnapshotLandmark; frameId: string };
    waitStep: () => WaitOptions;
  },
): Promise<CallToolResult> {
  const { session, defaultIncludeBoxes } = ops;
  const req = opts.snapshot;
  if (!req.enabled || tab.closed || session.dialog(tab.id)) return result(data);
  const overrides = req.options;
  const explicitLogicalFrame = overrides?.frame;
  const hasExplicitOverrideFrame =
    overrides?.frameId !== undefined || explicitLogicalFrame !== undefined;
  let explicitFrameId: string | undefined;
  if (hasExplicitOverrideFrame) {
    try {
      explicitFrameId = session.resolveFrameTarget(tab.id, {
        frameId: overrides?.frameId,
        frame: explicitLogicalFrame,
      }).id;
    } catch (error) {
      return result({
        ...data,
        snapshotError: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const preferred =
    explicitFrameId ??
    (opts.preferredFrame &&
    !opts.preferredFrame.detached &&
    tab.frames.includes(opts.preferredFrame)
      ? opts.preferredFrame.id
      : undefined);
  const filterOverrides: SnapshotOverrides | undefined = overrides
    ? {
        ...(overrides.excludeDisabled !== undefined
          ? { excludeDisabled: overrides.excludeDisabled }
          : {}),
        ...(overrides.excludeReadonly !== undefined
          ? { excludeReadonly: overrides.excludeReadonly }
          : {}),
        ...(overrides.limit !== undefined ? { limit: overrides.limit } : {}),
      }
    : undefined;
  const withLogicalFrame = (base: SnapshotOptions, targetFrameId?: string): SnapshotOptions =>
    explicitLogicalFrame !== undefined && targetFrameId === explicitFrameId
      ? { ...base, frameId: undefined, frame: explicitLogicalFrame }
      : base;
  const capture = (targetFrameId?: string, rootRef?: string, mode = req.mode) =>
    session.snapshot(
      tab.id,
      withLogicalFrame(
        snapshotOptionsForMode(mode, targetFrameId, rootRef, defaultIncludeBoxes, filterOverrides),
        targetFrameId,
      ),
      opts.waitStep(),
    );

  // Explicit `snapshot.root: "activeDialog"` MUST stay scoped to the active modal subtree and never
  // silently fall back to a full-page snapshot (which would defeat token bounding).
  // Precedence is explicit snapshot.frame/frameId > expect.modal frame > action frame > main frame.
  if (req.root === 'activeDialog') {
    try {
      let reuseExpectModal = Boolean(opts.expectModal);
      if (reuseExpectModal && hasExplicitOverrideFrame && opts.expectModal) {
        let expectModalRawId: string | undefined;
        try {
          expectModalRawId = session.frame(tab.id, opts.expectModal.frameId).id;
        } catch {}
        if (expectModalRawId !== explicitFrameId) {
          reuseExpectModal = false;
        }
      }
      let modalRef = reuseExpectModal ? (opts.expectModal?.modal.ref ?? undefined) : undefined;
      let modalFrameId = reuseExpectModal ? opts.expectModal?.frameId : undefined;
      let matchedWithoutRef = Boolean(reuseExpectModal && opts.expectModal && !modalRef);
      if (!reuseExpectModal) {
        const modalTarget =
          explicitLogicalFrame !== undefined ? { frame: explicitLogicalFrame } : preferred;
        let found = await session.findActiveModal(tab.id, modalTarget, undefined, opts.waitStep());
        if (!found && !hasExplicitOverrideFrame && preferred && preferred !== tab.mainFrame.id) {
          found = await session.findActiveModal(
            tab.id,
            tab.mainFrame.id,
            undefined,
            opts.waitStep(),
          );
        }
        matchedWithoutRef = Boolean(found && !found.modal.ref);
        modalRef = found?.modal.ref ?? undefined;
        modalFrameId = found?.frameId;
      }
      if (!modalRef) {
        return result({
          ...data,
          snapshotError: matchedWithoutRef
            ? 'Active modal dialog matched without a DOM ref for snapshot.root="activeDialog"; run browser_snapshot to observe the page'
            : 'No active modal dialog found for snapshot.root="activeDialog"; run browser_snapshot to observe the page',
        });
      }
      const snapshot = await session.snapshot(
        tab.id,
        {
          ...snapshotOptionsForMode(
            req.mode,
            explicitLogicalFrame !== undefined ? undefined : modalFrameId,
            modalRef,
            defaultIncludeBoxes,
            filterOverrides,
          ),
          ...(explicitLogicalFrame !== undefined ? { frame: explicitLogicalFrame } : {}),
          requireActiveDialogRoot: true,
        },
        opts.waitStep(),
      );
      const enriched = snapshot.activeDialog
        ? { ...data, activeDialog: snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return result({
        ...data,
        snapshotError: `${detail}; run browser_snapshot to observe the page`,
      });
    }
  }

  const useDiff = req.mode === 'diff' && !req.root;
  const captureDiff = (targetFrameId?: string) => {
    const useLogical = explicitLogicalFrame !== undefined && targetFrameId === explicitFrameId;
    const base = withLogicalFrame(
      snapshotOptionsForMode(
        'diff',
        targetFrameId,
        undefined,
        defaultIncludeBoxes,
        filterOverrides,
      ),
      targetFrameId,
    );
    const inherited = session.latestInteractiveDiffScope(
      tab.id,
      useLogical ? { frame: explicitLogicalFrame } : targetFrameId,
    );
    const diffOpts: SnapshotOptions = inherited
      ? {
          ...base,
          excludeDisabled: filterOverrides?.excludeDisabled ?? inherited.excludeDisabled,
          excludeReadonly: filterOverrides?.excludeReadonly ?? inherited.excludeReadonly,
          limit: filterOverrides?.limit ?? inherited.limit,
          includeBoxes: inherited.includeBoxes,
        }
      : base;
    return session.snapshotDiff(tab.id, diffOpts, opts.waitStep());
  };
  const withFallback = async <T>(
    canRetry: boolean,
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await primary();
    } catch (error) {
      if (canRetry && error instanceof StaleElementError && !tab.closed) return fallback();
      throw error;
    }
  };
  try {
    if (useDiff) {
      const outcome = await withFallback(
        Boolean(preferred) && !hasExplicitOverrideFrame,
        () => captureDiff(preferred),
        () => captureDiff(undefined),
      );
      if (outcome.isDiff) {
        const enriched = outcome.snapshot.activeDialog
          ? { ...data, activeDialog: outcome.snapshot.activeDialog }
          : data;
        return result(
          { ...enriched, snapshotDiff: outcome.diff },
          `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotDiffText(outcome.diff)}`,
        );
      }
      const enriched = outcome.snapshot.activeDialog
        ? { ...data, activeDialog: outcome.snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot: outcome.snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(outcome.snapshot)}`,
      );
    }
    // Never silently expand an explicitly scoped `snapshot.root` or `snapshot.frame`/`frameId`
    // to a full-page snapshot; only fall back to main frame for an auto-inferred preferredFrame.
    const snapshot = await withFallback(
      Boolean(preferred) && !hasExplicitOverrideFrame && !req.root,
      () => capture(preferred, req.root),
      () => capture(undefined, undefined),
    );
    const enriched = snapshot.activeDialog
      ? { ...data, activeDialog: snapshot.activeDialog }
      : data;
    return result(
      { ...enriched, snapshot },
      `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
    );
  } catch (error) {
    return result({
      ...data,
      snapshotError: error instanceof Error ? error.message : String(error),
    });
  }
}

function isSameDocumentUrl(current: string, target: string): boolean {
  if (current === target) return true;
  try {
    const a = new URL(current);
    const b = new URL(target);
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export async function opTabs(
  ops: McpOpsContext,
  options: { filter?: string; verbose?: boolean } = {},
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { filter, verbose } = { filter: options.filter, verbose: options.verbose === true };
  const status = await ops.session.statusWithActivity(signal, verbose ? 'full' : 'compact');
  if (!filter) return result(status);
  const filtered = status.tabs.filter(
    (t) => matchesPattern(t.url, filter) || matchesPattern(t.title ?? '', filter),
  );
  return result({
    ...status,
    totalTabs: status.tabs.length,
    tabs: filtered,
  });
}

const isEnvironmentMutation = (method: string): boolean => method.startsWith('Emulation.set');

const isStorageMutation = (method: string): boolean =>
  method === 'Storage.clearDataForOrigin' ||
  method === 'Storage.clearCookies' ||
  method === 'Storage.setCookies' ||
  method === 'Network.deleteCookies' ||
  method === 'Target.closeTarget' ||
  method === 'Page.navigate' ||
  method === 'Runtime.callFunctionOn';

export async function opNavigate(
  ops: McpOpsContext,
  args: {
    action: 'open' | 'goto' | 'back' | 'forward' | 'reload' | 'close_tab' | 'close_browser';
    tabId?: string;
    url?: string;
    background?: boolean;
    waitUntil: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
    reloadIfSameDocument?: boolean;
    expect?: ConditionInput;
    snapshot?: SnapshotArg;
    timeout: number;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction, limit } = ops;
  const navAction = args.action;
  if (args.background !== undefined && navAction !== 'open') {
    throw new TypeError('background is only supported with action="open"');
  }
  // Statically validate expect and unified snapshot BEFORE any navigation occurs.
  const normalizedExpect: NormalizedDocumentCondition | undefined = args.expect
    ? normalizeCondition(args.expect, 'browser_navigate.expect')
    : undefined;
  const snapReq = normalizeSnapshotArg(args.snapshot, 'browser_navigate.snapshot');
  const navTimeout =
    (navAction === 'close_tab' || navAction === 'close_browser') && args.timeout >= limit
      ? undefined
      : args.timeout;
  if (navTimeout !== undefined) exec.limitTotal(navTimeout);
  const waitStep = exec.step(signal);
  const ledger = new DispatchLedger();

  const resolveNavTab = () =>
    exec.boundedSignal(
      (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
  const guardNav = (ctx: Omit<BrowserActionContext, 'signal'>) =>
    exec.guard(guardAction, ctx, signal);
  const runNav = async <T>(
    tab: Tab | undefined,
    invoke: (navWait: WaitOptions) => Promise<T>,
  ): Promise<T> => {
    ledger.phase = 'action';
    const navWait = ledger.sentHook(exec.remaining(signal));
    try {
      return await invoke(navWait);
    } catch (error) {
      if (ledger.retryForbidden) {
        const hint = ledger.dispatched
          ? 'Navigation was already dispatched; inspect the current page before retrying.'
          : 'A new tab may have been created and could not be confirmed closed; inspect open tabs before retrying.';
        throw new EnrichedStepError(error, {
          ...ledger.errorFields({ hint }),
          ...(tab && !tab.closed ? session.tabInfo(tab, 'compact') : {}),
        });
      }
      throw error;
    }
  };

  const finishWithExpect = async (
    tab: Tab,
    extraFields: Record<string, unknown> = {},
    dispatched = ledger.dispatched,
  ) => {
    ledger.markActionCompleted(dispatched);
    let expectFields: Record<string, unknown> = {};
    let expectFrame: Frame | undefined;
    if (normalizedExpect) {
      ledger.phase = 'expect';
      try {
        const step = exec.remaining(signal);
        const detail = await waitForDocumentCondition(session, tab, normalizedExpect, {
          timeout: step.timeout ?? args.timeout,
          signal: step.signal!,
        });
        expectFields = {
          expectation: detail.matched === true ? 'met' : 'interrupted',
          verification: detail,
        };
        const matchedFrameId =
          (detail.element as { frameId?: string } | undefined)?.frameId ??
          (typeof detail.frameId === 'string' ? detail.frameId : undefined);
        if (matchedFrameId) {
          try {
            const f = session.frame(tab.id, matchedFrameId);
            if (!f.detached && f !== tab.mainFrame) expectFrame = f;
          } catch {}
        }
      } catch (error) {
        // Refresh top-level tab summary after expect settles (even on timeout/error).
        return toolError(error, {
          ...ledger.errorFields({ includePhase: true, includeCompleted: true }),
          expectation: error instanceof TimeoutError ? 'timeout' : 'failed',
          ...extraFields,
          ...session.tabInfo(tab, 'compact'),
        });
      }
    }
    // Refresh top-level tab summary from live tab state after expect settles.
    const payload: Record<string, unknown> = {
      ...extraFields,
      ...session.tabInfo(tab, 'compact'),
      ...expectFields,
    };
    ledger.phase = 'snapshot';
    return attachSnapshot(ops, tab, payload, {
      snapshot: snapReq,
      preferredFrame: expectFrame,
      waitStep,
    });
  };

  switch (navAction) {
    case 'open': {
      if (args.tabId !== undefined) {
        throw new TypeError('browser_navigate action="open" does not accept tabId');
      }
      const targetUrl = args.url ?? 'about:blank';
      await guardNav({ action: 'open', args });
      const tab = await runNav(undefined, (navWait) =>
        session.newTab(signal, targetUrl, {
          waitUntil: args.waitUntil,
          ...(args.background ? { background: true } : {}),
          onUnrecoveredClose: () => ledger.markUnrecoveredResource(),
          ...navWait,
        }),
      );
      // Creating the tab itself is the requested action for open (including about:blank).
      return await finishWithExpect(tab, {}, true);
    }
    case 'goto': {
      if (!args.url) throw new TypeError('browser_navigate action="goto" requires url');
      const tab = await resolveNavTab();
      await guardNav({
        action: 'goto',
        tabId: session.tabAlias(tab.id),
        tab,
        args,
      });
      const genBefore = tab.mainFrame.generation;
      if (args.reloadIfSameDocument && isSameDocumentUrl(tab.url, args.url)) {
        if (tab.url !== args.url) {
          await runNav(tab, (navWait) =>
            tab.goto(args.url!, { waitUntil: args.waitUntil, ...navWait }),
          );
        }
        // Only reload when goto did NOT already trigger a full document replacement.
        if (!tab.closed && tab.mainFrame.generation === genBefore) {
          const expectedHref = canonicalHref(args.url);
          try {
            // Ensure the page actually settled on the requested destination (including hash)
            // before requesting reload approval or sending Page.reload.
            if (canonicalHref(tab.url) !== expectedHref) {
              throw new StaleElementError(
                'Page URL drifted away from the requested destination before reload',
                { reason: 'context-gone' },
              );
            }
            const reloadPin = captureDocumentPin(tab.mainFrame);
            const reloadUrlBefore = tab.url;
            await guardNav({
              action: 'reload',
              tabId: session.tabAlias(tab.id),
              tab,
              args,
            });
            assertDocumentStable(session, tab, reloadPin, 'reload', reloadUrlBefore);
            if (canonicalHref(tab.url) !== expectedHref) {
              throw new StaleElementError(
                'Page URL drifted away from the requested destination during reload approval',
                { reason: 'context-gone' },
              );
            }
            await runNav(tab, (navWait) => tab.reload({ waitUntil: args.waitUntil, ...navWait }));
          } catch (reloadError) {
            if (ledger.retryForbidden && !(reloadError instanceof EnrichedStepError)) {
              return toolError(reloadError, {
                ...ledger.errorFields({
                  hint: 'Same-document navigation already ran before reload failed; inspect page state before retrying.',
                }),
                ...session.tabInfo(tab, 'compact'),
              });
            }
            throw reloadError;
          }
        }
      } else {
        await runNav(tab, (navWait) =>
          tab.goto(args.url!, { waitUntil: args.waitUntil, ...navWait }),
        );
      }
      return await finishWithExpect(tab, {}, true);
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const tab = await resolveNavTab();
      // Pin main-document identity and URL after resolving target tab, before approval,
      // and re-verify both after approval and immediately before dispatching navigation.
      const navPin = captureDocumentPin(tab.mainFrame);
      const navUrlBefore = tab.url;
      await guardNav({
        action: navAction,
        tabId: session.tabAlias(tab.id),
        tab,
        args,
      });
      assertDocumentStable(session, tab, navPin, navAction, navUrlBefore);
      const resultUrl = await runNav(tab, (navWait) => {
        const navOpts = {
          waitUntil: args.waitUntil,
          beforeNavigate: () => assertDocumentStable(session, tab, navPin, navAction, navUrlBefore),
          ...navWait,
        };
        return navAction === 'reload'
          ? tab.reload(navOpts)
          : tab.go(navAction === 'back' ? -1 : 1, navOpts);
      });
      const moved = resultUrl !== undefined;
      return await finishWithExpect(tab, { moved }, navAction === 'reload' || moved);
    }
    case 'close_tab': {
      if (!args.tabId) {
        throw new TypeError('close_tab requires an explicit tabId (e.g. "t1")');
      }
      if (args.tabId === 'active') {
        throw new TypeError(
          'browser_close_tab requires an explicit tabId such as "t1", not "active"',
        );
      }
      const tab = await resolveNavTab();
      const closed = session.tabAlias(tab.id);
      await guardNav({ action: 'close_tab', tabId: closed, tab, args });
      const closeWait = exec.remaining(signal);
      try {
        await bounded(tab.close(), closeWait, 'Closing tab');
      } catch (closeError) {
        if (closeError instanceof TimeoutError) {
          return toolError(closeError, {
            retryable: false,
            hint: 'Close tab was already dispatched; check open tabs before acting again.',
          });
        }
        throw closeError;
      }
      return result({ closed });
    }
    case 'close_browser': {
      await guardNav({ action: 'close_browser', args });
      await session.release();
      return result({ connected: false });
    }
    default: {
      const exhaustive: never = navAction;
      throw new TypeError(`Unsupported navigate action: ${String(exhaustive)}`);
    }
  }
}

export async function opSnapshot(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    mode: SnapshotMode;
    frameId?: string;
    frame?: FrameLocator;
    root?: string;
    includeBoxes?: boolean;
    excludeDisabled?: boolean;
    excludeReadonly?: boolean;
    since?: string;
    includeViewportChurn?: boolean;
    limit?: number;
    offset: number;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'browser_snapshot.frame');
  const { session, defaultIncludeBoxes } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const useDiff = args.mode === 'diff' || args.since !== undefined;
  const effectiveInteractive = args.mode === 'interactive' || args.mode === 'diff';
  const effectiveViewport = args.mode === 'viewport';
  // Inherit omitted filters from the referenced `since` baseline (explicit diff) or latest
  // compatible interactive baseline (implicit diff), while respecting any explicit caller overrides.
  const sinceScope =
    args.since !== undefined && !args.root && args.offset === 0
      ? session.snapshotScopeById(tabAlias, args.since, frameTarget)
      : undefined;
  const inheritedScope =
    sinceScope ??
    (args.mode === 'diff' && args.since === undefined && !args.root && args.offset === 0
      ? session.latestInteractiveDiffScope(tabAlias, frameTarget)
      : undefined);
  const effectiveBoxes =
    args.includeBoxes ??
    inheritedScope?.includeBoxes ??
    (effectiveInteractive ? false : defaultIncludeBoxes);
  const effectiveExcludeDisabled = args.excludeDisabled ?? inheritedScope?.excludeDisabled;
  const effectiveExcludeReadonly = args.excludeReadonly ?? inheritedScope?.excludeReadonly;
  const effectiveLimit = args.limit ?? inheritedScope?.limit ?? 200;
  const snapOpts: SnapshotOptions = {
    ...frameTarget,
    root: args.root,
    interactiveOnly: effectiveInteractive,
    viewportOnly: effectiveViewport,
    includeBoxes: effectiveBoxes,
    ...(effectiveExcludeDisabled !== undefined
      ? { excludeDisabled: effectiveExcludeDisabled }
      : {}),
    ...(effectiveExcludeReadonly !== undefined
      ? { excludeReadonly: effectiveExcludeReadonly }
      : {}),
    ...(args.since !== undefined ? { since: args.since } : {}),
    ...(args.includeViewportChurn !== undefined
      ? { includeViewportChurn: args.includeViewportChurn }
      : {}),
    limit: effectiveLimit,
    offset: args.offset,
  };
  if (useDiff) {
    if (args.root || args.offset > 0)
      throw new TypeError('"diff" / "since" cannot be combined with "root" or non-zero "offset"');
    const outcome = await session.snapshotDiff(tabAlias, snapOpts, exec.remaining(signal));
    if (outcome.isDiff) {
      return result({ diff: outcome.diff }, BrowserMcpSession.snapshotDiffText(outcome.diff));
    }
    return result(outcome.snapshot, BrowserMcpSession.snapshotText(outcome.snapshot));
  }
  const snapshot = await session.snapshot(tabAlias, snapOpts, exec.remaining(signal));
  return result(snapshot, BrowserMcpSession.snapshotText(snapshot));
}

export async function opFind(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    target: LocatorInput;
    frameId?: string;
    frame?: FrameLocator;
    allFrames: boolean;
    visible?: boolean;
    enabled?: boolean;
    limit?: number;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const normalizedTarget = normalizeLocator(args.target, 'browser_find.target');
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'browser_find.frame');
  if (args.allFrames && (args.frameId !== undefined || args.frame !== undefined))
    throw new TypeError('Give either "frameId"/"frame" or "allFrames", not both');
  const { session } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);

  const resolvedSelector: Selector =
    normalizedTarget.kind === 'role'
      ? {
          role: normalizedTarget.role,
          ...(normalizedTarget.name !== undefined ? { name: normalizedTarget.name } : {}),
          ...(normalizedTarget.exact !== undefined ? { exact: normalizedTarget.exact } : {}),
        }
      : normalizedTarget.kind === 'css'
        ? { css: normalizedTarget.css }
        : normalizedTarget.kind === 'xpath'
          ? { xpath: normalizedTarget.xpath }
          : {
              text: normalizedTarget.text,
              ...(normalizedTarget.exact !== undefined ? { exact: normalizedTarget.exact } : {}),
            };
  const waitStep = exec.step(signal);
  const findLimit = Math.min(args.limit ?? 20, 50);
  const frames = args.allFrames ? tab.frames : [session.resolveFrameTarget(tabAlias, frameTarget)];
  const isRole = typeof resolvedSelector === 'object' && 'role' in resolvedSelector;
  const collected: Element[] = [];
  const preKnownAx = new Map<Element, { role: string; name: string }>();
  for (const frame of frames) {
    if (collected.length >= findLimit) break;
    if (args.allFrames && frame.detached) continue;
    const remaining = findLimit - collected.length;
    const filterOpts = {
      limit: remaining,
      ...(args.visible !== undefined ? { visible: args.visible } : {}),
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
    };
    try {
      if (isRole) {
        const matches = await session.findByRole(frame, resolvedSelector, waitStep(), filterOpts);
        for (const m of matches) {
          preKnownAx.set(m.element, { role: m.role, name: m.name });
          if (collected.length < findLimit) collected.push(m.element);
        }
      } else {
        const matches = await query(frame, resolvedSelector, {
          ...filterOpts,
          ...waitStep(),
        });
        for (const el of matches) {
          if (collected.length < findLimit) collected.push(el);
        }
      }
    } catch (error) {
      if (args.allFrames && (error instanceof StaleElementError || isFrameGone(error))) continue;
      throw error;
    }
  }
  exec.signal.throwIfAborted();
  if (frameTarget.frame && frames.length === 1) {
    session.assertLogicalFrameMatches(frames[0]!, frameTarget.frame, 'while finding elements');
  }
  const elements = await session.describeMany(
    collected,
    waitStep(),
    preKnownAx.size ? preKnownAx : undefined,
  );
  if (frameTarget.frame && frames.length === 1) {
    session.assertLogicalFrameMatches(frames[0]!, frameTarget.frame, 'while finding elements');
  }
  return result({ tabId: tabAlias, elements }, renderFindElements(tabAlias, elements));
}

export async function opRead(
  ops: McpOpsContext,
  args: { tabId?: string; refs: readonly string[] },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const items = await session.readRefs(tabAlias, args.refs, exec.remaining(signal));
  return result({ tabId: tabAlias, items }, renderReadItems(tabAlias, items));
}

export async function opWaitStructured(
  ops: McpOpsContext,
  args: { tabId?: string; condition?: ConditionInput; ms?: number },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  if (args.condition === undefined && args.ms === undefined) {
    throw new TypeError('browser_wait requires either "condition" or "ms"');
  }
  const normalizedCondition =
    args.condition !== undefined
      ? normalizeCondition(args.condition, 'browser_wait.condition')
      : undefined;
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  if (args.ms !== undefined && normalizedCondition === undefined) {
    const msStep = exec.remaining(signal);
    return result(
      await executeNormalizedWaitStep(
        ops.session,
        tab,
        { kind: 'delay', ms: args.ms },
        { timeout: msStep.timeout!, signal: msStep.signal! },
      ),
    );
  }
  if (args.ms !== undefined) {
    const msStep = exec.remaining(signal);
    const delayed = await executeNormalizedWaitStep(
      ops.session,
      tab,
      { kind: 'delay', ms: args.ms },
      { timeout: msStep.timeout!, signal: msStep.signal! },
    );
    if (delayed.interruptedByDialog) return result(delayed);
  }
  const condStep = exec.remaining(signal);
  return result(
    await waitForDocumentCondition(ops.session, tab, normalizedCondition!, {
      timeout: condStep.timeout!,
      signal: condStep.signal!,
    }),
  );
}

export async function opScreenshot(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    ref?: string;
    fullPage: boolean;
    marks?: 'interactive' | 'all';
    includeFrames: boolean;
    format: 'png' | 'jpeg' | 'webp';
    quality?: number;
    scale?: number;
    maxWidth?: number;
    saveAs?: string;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session } = ops;
  const config = session.options;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const waitStep = exec.step(signal);
  const saveShot = async (image: Buffer): Promise<string | undefined> => {
    if (!args.saveAs) return undefined;
    let commitStarted = false;
    try {
      return await exec.boundedSignal(
        (saveSignal) =>
          saveScreenshotFile(config.downloadDir, ops.effectiveReadOnly, args.saveAs!, image, {
            signal: saveSignal,
            onCommitStart: (commit) => {
              commitStarted = true;
              session.holdQueue(commit);
            },
          }),
        'Saving screenshot',
        signal,
      );
    } catch (saveError) {
      if (commitStarted) {
        throw new EnrichedStepError(saveError, {
          retryable: false,
          hint: 'Screenshot file commit already started; inspect the target file before retrying.',
        });
      }
      throw saveError;
    }
  };
  if (args.includeFrames && !args.marks)
    throw new TypeError('"includeFrames" applies only when "marks" is set');
  if (args.maxWidth !== undefined && (args.fullPage || args.ref || args.scale !== undefined))
    throw new TypeError('"maxWidth" cannot be combined with "fullPage", "ref", or "scale"');
  if (args.marks) {
    if (args.ref || args.fullPage)
      throw new TypeError('"marks" cannot be combined with "ref" or "fullPage"');
    if (args.format !== 'png')
      throw new TypeError('"marks" screenshots only support format: "png"');
    const marksWait = waitStep();
    const marked = await bounded(
      markedScreenshot(
        session,
        tabAlias,
        args.marks,
        {
          scale: args.scale,
          maxWidth: args.maxWidth,
          includeFrames: args.includeFrames,
        },
        marksWait.signal!,
      ),
      marksWait,
      'Screenshot',
    );
    const savedFile = await saveShot(marked.image);
    const meta = {
      tabId: tabAlias,
      marks: marked.legend,
      truncated: marked.truncated,
      ...(savedFile ? { savedAs: savedFile } : {}),
    };
    return {
      content: [
        { type: 'image', data: marked.image.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: renderMarksLegend(tabAlias, marked.legend, marked.truncated) },
      ],
      structuredContent: meta,
    };
  }

  let format = args.format;
  let bytes: Buffer;
  if (args.ref) {
    if (args.fullPage) throw new TypeError('Cannot combine "ref" and "fullPage"');
    const el = session.element(tabAlias, args.ref);
    const shotWait = waitStep();
    bytes = await bounded(
      el.screenshot({ format, quality: args.quality, scale: args.scale, ...shotWait }),
      shotWait,
      'Element screenshot',
    );
  } else {
    let effectiveScale = args.scale;
    if (effectiveScale === undefined && args.maxWidth !== undefined) {
      const metrics = await tab.session
        .sendWith('Page.getLayoutMetrics', waitStep())
        .catch(() => undefined);
      const cssW =
        metrics?.cssVisualViewport?.clientWidth ?? metrics?.cssLayoutViewport?.clientWidth ?? 0;
      effectiveScale = scaleForMaxWidth(cssW, metrics, args.maxWidth, true);
    }
    const tabShotWait = waitStep();
    bytes = await bounded(
      tab.screenshot({
        format,
        quality: args.quality,
        fullPage: args.fullPage,
        scale: effectiveScale,
        ...tabShotWait,
      }),
      tabShotWait,
      'Screenshot',
    );
    if (bytes.byteLength > MAX_SCREENSHOT_BYTES && format === 'png' && args.scale === undefined) {
      format = 'jpeg';
      const fallbackWait = waitStep();
      bytes = await bounded(
        tab.screenshot({
          format: 'jpeg',
          quality: args.quality ?? 80,
          fullPage: args.fullPage,
          scale: effectiveScale !== undefined ? Math.min(effectiveScale, 0.75) : 0.75,
          ...fallbackWait,
        }),
        fallbackWait,
        'Screenshot',
      );
    }
  }
  const savedFile = await saveShot(bytes);
  const mimeType =
    format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const meta = {
    tabId: tabAlias,
    mimeType,
    bytes: bytes.byteLength,
    ...(savedFile ? { savedAs: savedFile } : {}),
  };
  return {
    content: [
      { type: 'image', data: bytes.toString('base64'), mimeType },
      { type: 'text', text: JSON.stringify(meta) },
    ],
    structuredContent: meta,
  };
}

function stepTargetRef(step: ExecutableStep): string | undefined {
  if ('ref' in step && typeof step.ref === 'string') return step.ref;
  if (step.action === 'drag') {
    if (typeof step.from === 'string') return step.from;
    if ('ref' in step.from) return step.from.ref;
  }
  return undefined;
}

function stepRefs(step: ExecutableStep): string[] {
  const refs: string[] = [];
  if ('ref' in step && typeof step.ref === 'string') refs.push(step.ref);
  if (step.action === 'drag') {
    if (typeof step.from === 'string') refs.push(step.from);
    else if ('ref' in step.from) refs.push(step.from.ref);
    if (typeof step.to === 'string') refs.push(step.to);
    else if ('ref' in step.to) refs.push(step.to.ref);
  }
  return refs;
}

export interface PreparedBatch {
  readonly preparedWaits: Map<number, NormalizedWaitStep>;
  readonly expect?: NormalizedActExpect;
  readonly snapshot: NormalizedSnapshotRequest;
  readonly allowDownload: boolean;
}

/** Single-pass static validation and normalization of `browser_act` steps, `expect`, and `snapshot`. */
export function prepareBatch(
  steps: readonly ExecutableStep[],
  options?: {
    allowUpload?: boolean;
    allowDownload?: boolean;
    expect?: ActExpectInput;
    snapshot?: SnapshotArg;
  },
): { ok: true; batch: PreparedBatch } | { ok: false; error: CallToolResult } {
  const preparedWaits = new Map<number, NormalizedWaitStep>();
  for (let i = 0; i < steps.length; i++) {
    const stepItem = steps[i]!;
    try {
      if (stepItem.action === 'upload' && options?.allowUpload === false) {
        throw new Error('Uploads are disabled; the host must configure an upload directory');
      }
      const normalizedWait = validateInteractionStep(stepItem, {
        allowUpload: options?.allowUpload,
        batch: { steps, stepIndex: i },
      });
      if (normalizedWait) preparedWaits.set(i, normalizedWait);
    } catch (validationError) {
      return {
        ok: false,
        error: toolError(validationError, {
          failedStepIndex: i,
          failedStepAction: stepItem.action,
          completedSteps: 0,
          stepResults: [],
          retryable: false,
        }),
      };
    }
  }
  let normalizedExpect: NormalizedActExpect | undefined;
  if (options?.expect !== undefined) {
    try {
      normalizedExpect = normalizeActExpect(options.expect, {
        allowDownload: options.allowDownload ?? true,
        steps,
      });
    } catch (expectErr) {
      return {
        ok: false,
        error: toolError(expectErr, {
          failedPhase: 'expect',
          completedSteps: 0,
          stepResults: [],
          retryable: false,
        }),
      };
    }
  }
  let snapshot: NormalizedSnapshotRequest;
  try {
    snapshot = normalizeSnapshotArg(options?.snapshot, 'browser_act.snapshot');
  } catch (snapErr) {
    return {
      ok: false,
      error: toolError(snapErr, {
        failedPhase: 'preflight',
        completedSteps: 0,
        stepResults: [],
        retryable: false,
      }),
    };
  }
  return {
    ok: true,
    batch: {
      preparedWaits,
      ...(normalizedExpect ? { expect: normalizedExpect } : {}),
      snapshot,
      allowDownload: options?.allowDownload ?? true,
    },
  };
}

export async function opActSteps(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    steps: ExecutableStep[];
    waitFor?: 'none' | 'auto' | 'settle' | 'load';
    prepared: PreparedBatch;
    timeout?: number;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction, defaultToolTimeout, chunkedToolTimeout, limit } = ops;
  if (ops.effectiveReadOnly) {
    throw new Error('browser_act is disabled in read-only / inspect mode');
  }
  const stepsToRun = args.steps;
  const {
    preparedWaits,
    expect: normalizedExpect,
    snapshot: snapReq,
    allowDownload,
  } = args.prepared;

  const isUnboundedSingleUpload =
    stepsToRun.length === 1 &&
    stepsToRun[0]!.action === 'upload' &&
    args.timeout === undefined &&
    defaultToolTimeout >= limit;

  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const policyFillCadence = tab.inputBehavior.policy.fillCadence;
  const policyIsChunked =
    policyFillCadence === 'chunked' ||
    (policyFillCadence === 'auto' && tab.inputBehavior.policy.mode === 'human');
  const usesChunkedFill = stepsToRun.some(
    (s) => s.action === 'fill' && (s.cadence === 'chunked' || (!s.cadence && policyIsChunked)),
  );
  const computedDefaultTimeout =
    stepsToRun.length > 1 || usesChunkedFill ? chunkedToolTimeout : defaultToolTimeout;
  const effectiveTimeout = args.timeout ?? computedDefaultTimeout;
  if (args.timeout === undefined && !isUnboundedSingleUpload) {
    exec.limitTotal(computedDefaultTimeout);
  }
  const waitStep = exec.step(signal);
  waitStep();

  // Local zero-side-effect preflight before dispatching step 0: verify referenced refs belong to
  // `tab` (read-only lookup, preserving wait/expect hidden/detached semantics), pre-read any
  // `textFile` inputs once into memory, and pre-validate upload file paths for multi-step batches.
  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    for (const ref of stepRefs(stepItem)) {
      if (!session.hasRef(tab, ref)) {
        return toolError(
          new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
          {
            failedStepIndex: i,
            failedStepAction: stepItem.action,
            completedSteps: 0,
            stepResults: [],
          },
        );
      }
    }
  }
  if (normalizedExpect) {
    for (const expectRef of collectExpectRefs(normalizedExpect)) {
      if (!session.hasRef(tab, expectRef)) {
        return toolError(
          new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
          {
            failedPhase: 'expect',
            completedSteps: 0,
            stepResults: [],
          },
        );
      }
    }
  }
  const preloadedTextFiles = new Map<number, string>();
  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    if (
      (stepItem.action === 'fill' || stepItem.action === 'type') &&
      'textFile' in stepItem &&
      typeof stepItem.textFile === 'string'
    ) {
      const textFile = stepItem.textFile;
      try {
        const content = await exec.boundedSignal(
          (readSignal) => session.readTextFile(textFile, { signal: readSignal }),
          'Reading textFile',
          signal,
        );
        preloadedTextFiles.set(i, content);
      } catch (textFileError) {
        const isTimeout = textFileError instanceof TimeoutError;
        return toolError(textFileError, {
          failedStepIndex: i,
          failedStepAction: stepItem.action,
          completedSteps: 0,
          stepResults: [],
          ...(isTimeout
            ? {
                retryable: true,
                hint: 'No steps were dispatched; textFile read timed out before step 0. Increase timeout or verify the file path and retry.',
              }
            : { retryable: false }),
        });
      }
    }
  }
  if (stepsToRun.length > 1) {
    for (let i = 0; i < stepsToRun.length; i++) {
      const stepItem = stepsToRun[i]!;
      if (stepItem.action !== 'upload') continue;
      try {
        const uploadWait = waitStep();
        await bounded(session.uploadPaths(stepItem.files), uploadWait, 'Validating upload files');
      } catch (uploadError) {
        const isTimeout = uploadError instanceof TimeoutError;
        return toolError(uploadError, {
          failedStepIndex: i,
          failedStepAction: 'upload',
          completedSteps: 0,
          stepResults: [],
          ...(isTimeout
            ? {
                retryable: true,
                hint: 'No steps were dispatched; upload file validation timed out before step 0. Increase timeout or verify the file path and retry.',
              }
            : { retryable: false }),
        });
      }
    }
  }

  const batchBefore = {
    tabAlias: session.tabAlias(tab.id),
    url: tab.url,
    frame: tab.mainFrame,
    generation: tab.mainFrame.generation,
    documentCommit: tab.mainFrame.documentCommit,
    tabs: new Set(session.tabs().map((t) => t.id)),
    downloadSeq: session.latestDownload,
  };
  const openerBefore = snapReq.enabled ? session.openerTab(tab) : undefined;
  const armed = normalizedExpect ? armExpectation(session, tab, normalizedExpect) : undefined;
  let lastPreferredFrame: Frame | undefined;
  const ledger = new DispatchLedger();
  const batchState: BatchExecutionState = {
    steps: stepsToRun,
    stepInputs: new Map(),
    preloadedTextFiles,
    ledger,
    navigationBaseline: { kind: 'unavailable' },
  };

  const defaultStepWaitFor = (stepItem: ExecutableStep) =>
    stepItem.action === 'scroll' ||
    stepItem.action === 'upload' ||
    stepItem.action === 'wait' ||
    ((stepItem.action === 'fill' || stepItem.action === 'type') && !stepItem.submit)
      ? 'none'
      : 'auto';

  const stepResults: Array<Record<string, unknown>> = [];
  const batchNewTabs = new Map<string, { tabId: string; url: string }>();
  const batchDownloads = new Map<number, Record<string, unknown>>();
  const batchWindowOpens: WindowOpenEntry[] = [];
  const pushWindowOpens = (entries?: readonly WindowOpenEntry[]) => {
    if (!entries?.length) return;
    for (const entry of entries) {
      if (batchWindowOpens.length < 20) batchWindowOpens.push(entry);
    }
  };
  let stopReason: 'navigated' | 'dialog' | 'tabClosed' | undefined;
  let partialStopped = false;
  let finalSummary: Record<string, unknown> = {};
  let initialGen = tab.mainFrame.generation;

  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    const isLast = i === stepsToRun.length - 1;
    try {
      const stepWait = waitStep();
      let watchFrame: Frame | undefined;
      const targetRef = stepTargetRef(stepItem);
      if (targetRef) {
        try {
          const f = session.lookupRef(tab.id, targetRef).element.frame;
          if (f !== tab.mainFrame && !f.detached) watchFrame = f;
        } catch {}
      }
      let finalizeStep:
        ((ctx: import('./session.ts').ActFinalizeContext) => Promise<void>) | undefined;
      const { result: stepReceipt, summary } = await session.act(
        tab,
        {
          waitFor: isLast ? (args.waitFor ?? defaultStepWaitFor(stepItem)) : 'none',
          timeout: stepWait.timeout ?? effectiveTimeout,
          signal: stepWait.signal!,
          watchFrame,
          finalize: async (ctx) => {
            await finalizeStep?.(ctx);
          },
        },
        async ({ watchFrame: registerWatchFrame }) => {
          const out = await executeInteractionStep({
            session,
            tab,
            step: stepItem,
            preparedWait: preparedWaits.get(i),
            exec,
            signal: stepWait.signal!,
            guardAction,
            registerFinalize: (fn) => {
              finalizeStep = fn;
            },
            registerWatchFrame,
            batch: { stepIndex: i, totalSteps: stepsToRun.length },
            batchState,
          });
          if (out.preferredFrame) lastPreferredFrame = out.preferredFrame;
          return out.receipt;
        },
      );
      finalSummary = summary;
      for (const openedTab of summary.newTabs) batchNewTabs.set(openedTab.tabId, openedTab);
      if (summary.downloads) {
        for (const dl of summary.downloads) batchDownloads.set(dl.sequence, dl);
      }
      pushWindowOpens(summary.windowOpens);
      const partialStop = (
        stepReceipt as { interruptedBy?: 'navigated' | 'dialog' | 'tabClosed' } | undefined
      )?.interruptedBy;
      const stepNavigated = Boolean(summary.navigated) || tab.mainFrame.generation !== initialGen;
      const stepDialog =
        Boolean(summary.dialog) || Boolean(summary.pending) || Boolean(session.dialog(tab.id));
      const stepTabClosed = Boolean(summary.tabClosed) || tab.closed;
      if (partialStop) {
        stopReason = partialStop;
        partialStopped = true;
        const { interruptedBy: _, ...restReceipt } = stepReceipt as Record<string, unknown>;
        finalSummary = { ...restReceipt, ...finalSummary };
        break;
      }
      stepResults.push({
        index: i,
        ...(stepReceipt ?? {}),
        ...(summary.pending ? { pending: true } : {}),
      });
      const acknowledgedMainNav =
        stepItem.action === 'wait' &&
        stepItem.newDocument === true &&
        !stepItem.frame &&
        !stepItem.frameId;
      if (acknowledgedMainNav) {
        // An explicit main-frame newDocument wait acknowledged this navigation; re-anchor guard.
        initialGen = tab.mainFrame.generation;
      }
      if (!isLast) {
        if (stepTabClosed) {
          stopReason = 'tabClosed';
          break;
        }
        if (stepDialog) {
          stopReason = 'dialog';
          break;
        }
        const nextStep = stepsToRun[i + 1];
        const nextExpectsMainNav =
          nextStep?.action === 'wait' &&
          nextStep.newDocument === true &&
          !nextStep.frame &&
          !nextStep.frameId;
        if (stepNavigated && !acknowledgedMainNav && !nextExpectsMainNav) {
          stopReason = 'navigated';
          break;
        }
      }
    } catch (stepError) {
      const postWait =
        stepError && typeof stepError === 'object' ? actWaitOutcomes.get(stepError) : undefined;
      let postPartial: 'navigated' | 'dialog' | 'tabClosed' | undefined;
      let postPartialFields: Record<string, unknown> | undefined;
      if (postWait) {
        for (const openedTab of postWait.summary.newTabs)
          batchNewTabs.set(openedTab.tabId, openedTab);
        if (postWait.summary.downloads) {
          for (const dl of postWait.summary.downloads) batchDownloads.set(dl.sequence, dl);
        }
        pushWindowOpens(postWait.summary.windowOpens);
        const postReceipt = postWait.result as Record<string, unknown> | undefined;
        postPartial = postReceipt?.interruptedBy as
          'navigated' | 'dialog' | 'tabClosed' | undefined;
        if (postPartial) {
          const { interruptedBy: _, ...restReceipt } = postReceipt!;
          postPartialFields = restReceipt;
        } else {
          stepResults.push({
            index: i,
            ...(postReceipt ?? {}),
          });
        }
      }
      return toolError(stepError, {
        ...(postPartialFields ?? {}),
        ...ledger.errorFields(),
        ...(postWait
          ? {
              actionCompleted: !postPartial,
              failedPhase: 'wait',
              ...(postPartial
                ? { stoppedEarly: true, stopReason: postPartial, retryable: false }
                : {}),
            }
          : {}),
        failedStepIndex: i,
        failedStepAction: stepItem.action,
        completedSteps: stepResults.filter((r) => !r.pending).length,
        stepResults,
        ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
        ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
        ...(batchWindowOpens.length ? { windowOpens: batchWindowOpens } : {}),
      });
    }
  }

  const completedSteps = stepResults.filter((r) => !r.pending).length;
  const pendingSteps = stepResults.length - completedSteps;
  const remainingSteps = stopReason
    ? Math.max(
        0,
        stepsToRun.length - (partialStopped ? stepResults.length + 1 : stepResults.length),
      )
    : 0;
  const payload: Record<string, unknown> = {
    completedSteps,
    ...(pendingSteps > 0 ? { pendingSteps } : {}),
    totalSteps: stepsToRun.length,
    ...(stopReason
      ? {
          stoppedEarly: true,
          stopReason,
          remainingSteps,
        }
      : {}),
    stepResults,
    ...finalSummary,
    ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
    ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
    ...(batchWindowOpens.length ? { windowOpens: batchWindowOpens } : {}),
  };

  let expectNavigated = false;
  const refreshActSummary = () => {
    const closed = tab.closed;
    payload.tabClosed = closed;
    payload.url = closed ? null : tab.url;
    payload.loading = !closed && tab.mainFrame.loading;
    payload.navigated =
      !closed &&
      (Boolean(payload.navigated) ||
        expectNavigated ||
        tab.url !== batchBefore.url ||
        tab.mainFrame !== batchBefore.frame ||
        tab.mainFrame.generation !== batchBefore.generation ||
        tab.mainFrame.documentCommit !== batchBefore.documentCommit);
    payload.dialog = session.dialog(tab.id) ?? null;
    for (const liveTab of session.tabs()) {
      if (!batchBefore.tabs.has(liveTab.id)) {
        const alias = session.tabAlias(liveTab.id);
        batchNewTabs.set(alias, { tabId: alias, url: liveTab.url });
      }
    }
    if (batchNewTabs.size) payload.newTabs = [...batchNewTabs.values()];
    if (allowDownload) {
      for (const dl of session.downloadList({ tabId: batchBefore.tabAlias })) {
        if (dl.sequence > batchBefore.downloadSeq) {
          batchDownloads.set(dl.sequence, dl as unknown as Record<string, unknown>);
        }
      }
      if (batchDownloads.size) payload.downloads = [...batchDownloads.values()];
    }
  };

  let expectModal: { modal: import('./session.ts').SnapshotLandmark; frameId: string } | undefined;
  let expectPreferredFrame: Frame | undefined;
  if (normalizedExpect && armed && remainingSteps === 0 && pendingSteps === 0 && !partialStopped) {
    ledger.phase = 'expect';
    ledger.markActionCompleted();
    const offExpectNav = tab.framesManager.changes.on(({ frame }) => {
      if (frame === tab.mainFrame && !frame.detached) expectNavigated = true;
    });
    try {
      const expectWait = waitStep();
      const verification = await verifyExpectation(
        session,
        tab,
        normalizedExpect,
        armed,
        {
          timeout: expectWait.timeout ?? effectiveTimeout,
          signal: expectWait.signal!,
        },
        { batchState },
      );
      refreshActSummary();
      if (ledger.dispatched) payload.dispatch = 'sent';
      payload.expectation = verification.matched ? 'met' : 'interrupted';
      if (verification.matchedIndex !== undefined) {
        payload.matchedIndex = verification.matchedIndex;
      }
      payload.verification = verification;
      if (verification.download) payload.download = verification.download;
      if (verification.modal) {
        payload.activeDialog = verification.modal;
        if (verification.frameId) {
          expectModal = { modal: verification.modal, frameId: verification.frameId };
          try {
            expectPreferredFrame = session.frame(tab.id, verification.frameId);
          } catch {}
        }
      } else if (verification.frameId) {
        try {
          const matchedFrame = session.frame(tab.id, verification.frameId);
          if (!matchedFrame.detached && matchedFrame !== tab.mainFrame) {
            expectPreferredFrame = matchedFrame;
          }
        } catch {}
      }
      if (verification.newTab) payload.newTab = verification.newTab;
    } catch (expectError) {
      refreshActSummary();
      return toolError(expectError, {
        ...payload,
        ...ledger.errorFields({ includePhase: true }),
        actionCompleted: pendingSteps === 0 && !partialStopped,
        expectation: expectError instanceof TimeoutError ? 'timeout' : 'failed',
      });
    } finally {
      offExpectNav();
    }
  }

  if (payload.dialog) return result(payload);
  if (payload.tabClosed) {
    if (!snapReq.enabled) return result(payload);
    // Explicit non-activeDialog root ref or frame belonged to the closed tab; never silently
    // drop it and widen to a full-page snapshot of the opener tab.
    if (
      (snapReq.root && snapReq.root !== 'activeDialog') ||
      snapReq.options?.frameId !== undefined ||
      snapReq.options?.frame !== undefined
    ) {
      return result({
        ...payload,
        snapshotError:
          'Closed tab invalidated explicit snapshot root/frame scope; run browser_snapshot on an open tab to observe the page',
      });
    }
    const candidate = session.openerTab(tab) ?? openerBefore;
    const opener = candidate && !candidate.closed ? candidate : undefined;
    if (!opener || session.dialog(opener.id)) return result(payload);
    return attachSnapshot(ops, opener, payload, {
      snapshot: snapReq,
      waitStep,
    });
  }
  // Preserve explicit `snapReq.root` unconditionally so stale roots after navigation return
  // `snapshotError` rather than silently expanding to a full-page snapshot.
  return attachSnapshot(ops, tab, payload, {
    snapshot: snapReq,
    preferredFrame: expectPreferredFrame ?? (payload.navigated ? undefined : lastPreferredFrame),
    expectModal,
    waitStep,
  });
}

export async function opEvaluate(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    frameId?: string;
    frame?: FrameLocator;
    ref?: string;
    script?: string;
    scriptFile?: string;
    arg: unknown;
    world: 'isolated' | 'main';
    saveAs?: SaveArtifactOptions;
    allowInline: boolean;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  const ledger = new DispatchLedger();
  let source: string;
  let tab: Tab;
  let tabAlias: string;
  let element: Element | undefined;
  let frame: Frame;
  let framePin!: ReturnType<typeof captureDocumentPin>;
  let evalSlice!: WaitOptions;
  try {
    if (ops.effectiveReadOnly) {
      throw new Error('Script evaluation is disabled in read-only / inspect mode');
    }
    const frameTarget = validateFrameTarget(args.frameId, args.frame, 'frame');
    if (args.allowInline) {
      if ((args.script === undefined) === (args.scriptFile === undefined)) {
        throw new TypeError('Provide exactly one of "script" or "scriptFile"');
      }
    } else if (args.scriptFile === undefined) {
      throw new TypeError('"scriptFile" is required');
    }
    // Validate static saveAs destination options before executing any page script.
    if (args.saveAs) {
      validateSaveArtifactOptions(config.downloadDir, ops.effectiveReadOnly, args.saveAs);
    }

    exec.remaining(signal);
    if (args.scriptFile !== undefined) {
      source = await exec.boundedSignal(
        (readSignal) =>
          resolveScriptFile(
            config.scriptDir,
            args.scriptFile!,
            [config.downloadDir, config.stateDir],
            { signal: readSignal },
          ),
        'Reading scriptFile',
        signal,
      );
    } else {
      source = args.script!;
    }
    const scriptSha256 = createHash('sha256').update(source, 'utf8').digest('hex');

    tab = await exec.boundedSignal(
      (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
    tabAlias = session.tabAlias(tab.id);
    element = args.ref ? session.element(tabAlias, args.ref) : undefined;
    const explicitFrame =
      frameTarget.frameId !== undefined || frameTarget.frame !== undefined
        ? session.resolveFrameTarget(tabAlias, frameTarget)
        : undefined;
    if (element && explicitFrame && element.frame.id !== explicitFrame.id)
      throw new StaleElementError('ref belongs to a different frame');
    frame = element?.frame ?? explicitFrame ?? session.frame(tabAlias, undefined);
    framePin = captureDocumentPin(frame, frameTarget);
    await exec.guard(
      guardAction,
      {
        action: 'evaluate',
        tabId: tabAlias,
        tab,
        ...(element ? { element } : {}),
        args: { ...args, scriptSha256 },
      },
      signal,
    );
    // Re-verify element and document identity (including logical frame uniqueness/URL) after
    // beforeAction approval so mid-approval navigation cannot run scripts against a new document.
    element?.assertValid();
    assertDocumentPin(session, tab, framePin, 'evaluate');
    evalSlice = exec.remaining(signal);
  } catch (preflightError) {
    return toolError(preflightError, {
      failedPhase: 'preflight',
      scriptCompleted: false,
    });
  }

  let evaluated;
  try {
    evaluated = await evaluateScript(frame, source, args.arg, {
      world: args.world,
      timeout: evalSlice.timeout!,
      signal: evalSlice.signal!,
      element,
      ledger,
      beforeDispatch: () => {
        exec.remaining(signal);
        element?.assertValid();
        assertDocumentPin(session, tab, framePin, 'evaluate');
      },
      ...(args.saveAs
        ? {
            maxResultLength: MAX_SAVE_RESULT_LENGTH,
            acceptBinary: true,
            streamBinary: {
              maxBytes: MAX_STREAM_ARTIFACT_BYTES,
              saveStream: (meta, pump, assertCurrent) =>
                exec.boundedSignal(
                  (saveSignal) =>
                    saveArtifactStream(
                      config.downloadDir,
                      ops.effectiveReadOnly,
                      args.saveAs!,
                      meta,
                      async (writeChunk) =>
                        pump(async (chunk) => {
                          saveSignal.throwIfAborted();
                          await writeChunk(chunk);
                          saveSignal.throwIfAborted();
                        }),
                      MAX_STREAM_ARTIFACT_BYTES,
                      () => {
                        saveSignal.throwIfAborted();
                        assertCurrent();
                      },
                      (commit) => session.holdQueue(commit),
                    ),
                  'Saving streamed artifact',
                  signal,
                ),
            },
          }
        : {}),
    });
  } catch (evalError) {
    if (evalError instanceof EvaluatePreflightError) {
      return toolError(evalError.cause ?? evalError, {
        failedPhase: 'preflight',
        scriptCompleted: false,
      });
    }
    if (evalError instanceof ArtifactSaveError) {
      return toolError(evalError.cause ?? evalError, {
        failedPhase: 'save',
        scriptCompleted: true,
        retryable: false,
      });
    }
    return toolError(evalError, {
      failedPhase: 'exec',
      retryable: false,
      ...(evalError instanceof TimeoutError
        ? {
            hint: 'Script execution timed out after dispatch; inspect page or backend state before retrying to avoid duplicate side effects.',
          }
        : {}),
    });
  }

  if (args.saveAs) {
    if (evaluated.type === 'streamed') {
      return result({ saved: true, tabId: tabAlias, ...evaluated.artifact });
    }
    try {
      const saved = await exec.boundedSignal(
        (saveSignal) =>
          saveEvaluateArtifact(config.downloadDir, ops.effectiveReadOnly, evaluated, args.saveAs!, {
            signal: saveSignal,
            onCommitStart: (commit) => session.holdQueue(commit),
          }),
        'Saving evaluated artifact',
        signal,
      );
      return result({ saved: true, tabId: tabAlias, ...saved });
    } catch (saveError) {
      return toolError(saveError, {
        failedPhase: 'save',
        scriptCompleted: true,
        retryable: false,
      });
    }
  }
  return result(evaluated as Record<string, unknown>);
}

export async function opDownloads(
  ops: McpOpsContext,
  args: {
    action: 'list' | 'wait' | 'get';
    tabId?: string;
    after?: number;
    filter?: string;
    id?: string;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session } = ops;
  if (args.action === 'list') {
    const resolvedTabId = args.tabId
      ? session.tabAlias(
          (
            await exec.boundedSignal(
              (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
              'Resolving active tab',
              signal,
            )
          ).id,
        )
      : undefined;
    return result({
      downloads: session.downloadList({
        ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
        ...(args.filter ? { filter: args.filter } : {}),
      }),
      latestSequence: session.latestDownload,
    });
  }
  if (args.action === 'get') {
    if (args.tabId !== undefined) {
      throw new TypeError(
        'downloads action="get" does not accept tabId; download lookup by id is global',
      );
    }
    if (!args.id) throw new TypeError('downloads action="get" requires id (guid or sequence)');
    const entry = session.getDownload(args.id);
    if (!entry) throw new Error(`Unknown download: ${args.id}`);
    return result({ download: entry });
  }
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  try {
    const entry = await session.waitForDownload(
      session.tabAlias(tab.id),
      args.after,
      exec.remaining(signal),
      { ...(args.filter ? { filter: args.filter } : {}) },
    );
    return result({ download: entry });
  } catch (error) {
    if (error instanceof DownloadWaitTimeoutError) {
      return toolError(error, {
        failedPhase: error.phase,
        retryable: true,
        ...(error.download ? { download: error.download } : {}),
        hint:
          error.phase === 'in_progress'
            ? 'Download has already started; retry browser_downloads(action="wait") to continue waiting without re-triggering the download.'
            : 'No matching download started yet; retry browser_downloads(action="wait") or verify the download trigger.',
      });
    }
    throw error;
  }
}

export async function opNetworkRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    filter?: string;
    onlyErrors?: boolean;
    resourceTypes?: string[];
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.captured(
    tabAlias,
    {
      filter: args.filter,
      onlyErrors: args.onlyErrors,
      resourceTypes: args.resourceTypes,
      limit: args.limit,
    },
    50,
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderNetworkEntries(data));
}

export async function opNetworkBody(
  ops: McpOpsContext,
  args: { tabId?: string; requestId: string; maxBytes?: number },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = ops.session.tabAlias(tab.id);
  return result(
    await ops.session.networkBody(
      tabAlias,
      args.requestId,
      args.maxBytes,
      exec.remaining(signal),
      ops.canCapture,
    ),
  );
}

export async function opConsoleRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    levels?: Array<'verbose' | 'info' | 'warning' | 'error'>;
    onlyErrors?: boolean;
    filter?: string;
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.consoleRead(
    tabAlias,
    {
      levels: args.levels,
      onlyErrors: args.onlyErrors,
      filter: args.filter,
      limit: args.limit,
    },
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderConsoleEntries(data));
}

export async function opCapture(
  ops: McpOpsContext,
  args: {
    channel: 'network' | 'console';
    action: 'start' | 'stop' | 'clear';
    tabId?: string;
    includeRuntime?: boolean;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  if (
    args.includeRuntime !== undefined &&
    (args.channel !== 'console' || args.action !== 'start')
  ) {
    throw new TypeError('includeRuntime is only supported for channel="console" action="start"');
  }
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = ops.session.tabAlias(tab.id);
  if (args.channel === 'network') {
    const capturing = await exec.runBounded(
      () => ops.session.capture(tabAlias, args.action),
      'Capture',
      signal,
    );
    return result({ tabId: tabAlias, channel: 'network', capturing });
  }
  const status = await ops.session.consoleCapture(
    tabAlias,
    args.action,
    { includeRuntime: args.includeRuntime },
    exec.remaining(signal),
  );
  return result({ tabId: tabAlias, channel: 'console', ...status });
}

export async function opInputPolicy(
  ops: McpOpsContext,
  args: {
    subAction: 'get' | 'set';
    tabId?: string;
    policy?: Record<string, unknown>;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  if (args.subAction === 'set') {
    if (ops.effectiveReadOnly)
      throw new Error('Modifying input_policy is disabled in read-only mode');
    if (!args.policy) throw new TypeError('input_policy set requires policy');
    const validated = checkedInputPolicy(args.policy as InputPolicy);
    await exec.guard(guardAction, { action: 'input_policy', tabId: tabAlias, tab, args }, signal);
    exec.remaining(signal);
    tab.setInputPolicy(validated);
  }
  return result({
    tabId: tabAlias,
    policy: cloneInputPolicy(tab.inputBehavior.policy),
  });
}

export async function opEnvironment(
  ops: McpOpsContext,
  args: {
    subAction: 'inspect' | 'diagnose' | 'set' | 'align';
    tabId?: string;
    environment?: Record<string, unknown>;
    worker?: boolean;
    webgl?: boolean;
    fontSelectors?: string[];
    network?: boolean;
    geoip?: { address: string; fields: Array<'timezone' | 'geolocation'> };
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const host = config.environmentDiagnostics;
  const inspectOpts = {
    worker: args.worker ?? host?.worker ?? true,
    webgl: args.webgl ?? host?.webgl ?? false,
    ...(args.fontSelectors ? { fontSelectors: args.fontSelectors } : {}),
    ...(args.network ? { httpProbe: host?.httpProbe, stunServers: host?.stunServers } : {}),
  };
  if (args.subAction === 'inspect') {
    const report = await tab.inspectEnvironment({
      worker: args.worker,
      webgl: args.webgl,
      ...exec.remaining(signal),
    });
    return result({ tabId: tabAlias, report });
  }
  if (args.subAction === 'diagnose') {
    const diag = await tab.diagnoseEnvironment({
      ...inspectOpts,
      ...exec.remaining(signal),
    });
    return result({
      tabId: tabAlias,
      diagnostic: diag,
      networkConfigured: !!(host?.httpProbe || host?.stunServers),
    });
  }
  if (ops.effectiveReadOnly) throw new Error('Modifying environment is disabled in read-only mode');
  if (args.subAction === 'align') {
    if (!args.environment && !args.geoip)
      throw new TypeError('environment align requires environment or geoip');
    await exec.guard(guardAction, { action: 'environment', tabId: tabAlias, tab, args }, signal);
    const ledger = new DispatchLedger();
    try {
      const aligned = await ledger.track(
        () =>
          tab.alignEnvironment(
            {
              ...(args.environment ? { environment: args.environment as Environment } : {}),
              ...(args.geoip ? { geoip: args.geoip } : {}),
              inspect: inspectOpts,
              ...exec.remaining(signal),
            },
            config.geoIPResolver,
          ),
        isEnvironmentMutation,
      );
      return result({ tabId: tabAlias, alignment: aligned });
    } catch (error) {
      if (ledger.retryForbidden) {
        throw new EnrichedStepError(
          error,
          ledger.errorFields({
            hint: 'Environment overrides were already dispatched; inspect the current environment before retrying.',
          }),
        );
      }
      throw error;
    }
  }
  if (!args.environment) throw new TypeError('environment set requires environment');
  await exec.guard(guardAction, { action: 'environment', tabId: tabAlias, tab, args }, signal);
  const ledger = new DispatchLedger();
  try {
    await ledger.track(
      () => tab.setEnvironment(args.environment as Environment, exec.remaining(signal)),
      isEnvironmentMutation,
    );
    return result({ tabId: tabAlias, state: tab.environmentState() });
  } catch (error) {
    if (ledger.retryForbidden) {
      throw new EnrichedStepError(
        error,
        ledger.errorFields({
          hint: 'Environment overrides were already dispatched; inspect the current environment before retrying.',
        }),
      );
    }
    throw error;
  }
}

export async function opStorageState(
  ops: McpOpsContext,
  args: {
    subAction: 'save' | 'restore' | 'clear_site_data';
    tabId?: string;
    name?: string;
    include?: Array<'sessionStorage' | 'indexedDB'>;
    domains?: string[];
    origins?: string[];
    excludeDomains?: string[];
    excludeOrigins?: string[];
    allKnown?: boolean;
    openTabs?: 'fail' | 'close' | 'blank';
    types?: Array<
      | 'cookies'
      | 'localStorage'
      | 'sessionStorage'
      | 'indexedDB'
      | 'cacheStorage'
      | 'serviceWorkers'
    >;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session, guardAction, principal } = ops;
  const config = session.options;
  if (ops.effectiveReadOnly) throw new Error('storage_state is disabled in read-only mode');
  if (args.subAction === 'clear_site_data') {
    const hasScope = Boolean(args.domains?.length || args.origins?.length);
    if (!hasScope && args.allKnown !== true) {
      throw new TypeError(
        'storage_clear_site_data requires domains, origins, or explicit allKnown: true',
      );
    }
  }
  const tab = args.tabId
    ? await exec.boundedSignal(
        (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
        'Resolving active tab',
        signal,
      )
    : undefined;
  const browserContext = session.context(tab);
  await exec.guard(
    guardAction,
    {
      action: 'storage_state',
      ...(tab ? { tabId: session.tabAlias(tab.id), tab } : {}),
      args,
    },
    signal,
  );
  if (args.subAction === 'clear_site_data') {
    const ledger = new DispatchLedger();
    try {
      const cleared = await ledger.track(
        () =>
          browserContext.clearSiteData({
            domains: args.domains,
            origins: args.origins,
            excludeDomains: args.excludeDomains,
            excludeOrigins: args.excludeOrigins,
            allKnown: args.allKnown === true,
            openTabs: args.openTabs,
            types: args.types,
            ...exec.remaining(signal),
          }),
        isStorageMutation,
      );
      return result({ cleared });
    } catch (error) {
      if (ledger.retryForbidden) {
        throw new EnrichedStepError(
          error,
          ledger.errorFields({
            hint: 'Site data clearing was already dispatched; inspect storage state before retrying.',
          }),
        );
      }
      throw error;
    }
  }
  if (!config.stateDir)
    throw new Error('storage_state is disabled; the host must configure stateDir');
  if (!args.name) throw new TypeError(`storage_state "${args.subAction}" requires name`);
  if (args.subAction === 'save') {
    const saved = await exec.boundedSignal(
      (saveSignal) =>
        browserContext.storageState({
          include:
            args.include ??
            (['indexedDB', ...(tab ? (['sessionStorage'] as const) : [])] as Array<
              'sessionStorage' | 'indexedDB'
            >),
          signal: saveSignal,
        }),
      'Saving storage state',
      signal,
    );
    const saveLedger = new DispatchLedger();
    try {
      await exec.boundedSignal(
        (writeSignal) =>
          writeState(config.stateDir!, principal, args.name!, saved, config.stateKey, {
            signal: writeSignal,
            onCommitStart: (commit) => {
              saveLedger.markDispatched();
              session.holdQueue(commit);
            },
          }),
        'Writing storage state',
        signal,
      );
    } catch (error) {
      if (saveLedger.retryForbidden) {
        throw new EnrichedStepError(
          error,
          saveLedger.errorFields({
            hint: 'State file commit was already dispatched; inspect saved state before retrying.',
          }),
        );
      }
      throw error;
    }
    return result({
      saved: args.name,
      cookies: saved.cookies.length,
      origins: saved.origins.length,
    });
  }
  if (args.subAction === 'restore') {
    const loaded = await exec.runBounded(
      () => readState(config.stateDir!, principal, args.name!, config.stateKey),
      'Reading storage state',
      signal,
    );
    const ledger = new DispatchLedger();
    try {
      await ledger.track(
        () =>
          exec.boundedSignal(
            (restoreSignal) =>
              browserContext.restoreStorage(loaded, {
                ...(tab ? { sessionStorageTab: tab } : {}),
                signal: restoreSignal,
              }),
            'Restoring storage state',
            signal,
          ),
        isStorageMutation,
      );
      return result({
        restored: args.name,
        cookies: loaded.cookies.length,
        origins: loaded.origins.length,
      });
    } catch (error) {
      if (ledger.retryForbidden) {
        throw new EnrichedStepError(
          error,
          ledger.errorFields({
            hint: 'Storage restore was already dispatched; inspect storage state before retrying.',
          }),
        );
      }
      throw error;
    }
  }
  throw new TypeError(`Unsupported storage_state operation: ${String(args.subAction)}`);
}
