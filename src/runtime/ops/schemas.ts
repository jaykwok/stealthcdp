import { z } from 'zod';
import {
  ActionBlockedError,
  ActionabilityError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../../errors.ts';
import { InputActionError, InputBlockedError } from '../../input/behavior.ts';
import { inputBlockedCause } from '../input-errors.ts';
import type { OpAnnotations, OpResult } from '../result.ts';
import { WAIT_FOR_VALUES, WAIT_UNTIL_VALUES } from '../validation.ts';
import { STATE_NAME_RE } from '../auth.ts';
import { MAX_ARGUMENT_LENGTH, MAX_SCRIPT_LENGTH } from '../evaluate.ts';
import type { BrowserActionContext, FrameLocator } from '../policy.ts';
import { MAX_STREAM_ARTIFACT_BYTES } from '../scripts.ts';
import type { BrowserMcpSession } from '../session.ts';
import {
  MAX_ROLE_FILTERS,
  MAX_SNAPSHOT_VALUE_CHARS,
  parseSnapshotFilterOverrides,
  parseSnapshotRoot,
  type NormalizedFilterOverrides,
  type SnapshotFrameTarget,
  type SnapshotMode,
  type SnapshotRoot,
  type SnapshotRootInput,
} from '../snapshot/index.ts';
import {
  delayPairSchema,
  fillDelayPairSchema,
  inputWasSent,
  ModifierReleaseError,
  stepsPairSchema,
} from '../steps/index.ts';
import {
  EnrichedStepError,
  frameIdSchema,
  frameLocatorSchema,
  refSchema,
  validateFrameTarget,
} from '../targets.ts';

export const readAnnotations: OpAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const writeAnnotations: OpAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const navigateAnnotations: OpAnnotations = {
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

export const tabTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    // eslint-disable-next-line no-control-regex -- reject control characters in tab tags
    (value) => !/[\x00-\x1f\x7f]/.test(value),
    'tag must not contain control characters',
  );

export const waitUntilSchema = z.enum(WAIT_UNTIL_VALUES).default('load');

export const waitForEnum = z.enum(WAIT_FOR_VALUES);
export const waitForDesc = 'Post-action wait: none, auto, settle (SPA quiet), or load';

export const snapshotModeEnum = z.enum(['interactive', 'viewport', 'full', 'diff']);

export const snapshotRoleListSchema = z
  .array(z.string().min(1).max(100))
  .min(1)
  .max(MAX_ROLE_FILTERS);

export const snapshotRootCssSchema = z.string().min(1).max(2000);

export const snapshotRoleRootSchema = z.strictObject({
  role: z.string().trim().min(1).max(100),
  name: z.string().max(300).optional(),
  exact: z.boolean().optional(),
});

export const snapshotRootSchema = z.union([refSchema, snapshotRoleRootSchema]);

export const snapshotMaxValueLengthSchema = z.number().int().min(0).max(MAX_SNAPSHOT_VALUE_CHARS);

const snapshotConfigBase = {
  mode: snapshotModeEnum.optional(),
  rootCss: snapshotRootCssSchema.optional(),
  excludeDisabled: z.boolean().optional(),
  excludeReadonly: z.boolean().optional(),
  excludeOffscreen: z.boolean().optional(),
  maxValueLength: snapshotMaxValueLengthSchema.optional(),
  includeFrameList: z.boolean().optional(),
  roles: snapshotRoleListSchema.optional(),
  excludeRoles: snapshotRoleListSchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
  frameId: frameIdSchema,
  frame: frameLocatorSchema.optional(),
};

export const actSnapshotSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      ...snapshotConfigBase,
      root: z.union([z.literal('activeDialog'), refSchema, snapshotRoleRootSchema]).optional(),
    }),
  ])
  .default(false)
  .describe('Post-action snapshot (bool or options; root: "activeDialog"|ref|{role,name?,exact?})');

export const modalSnapshotSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      ...snapshotConfigBase,
      root: z.union([z.literal('activeDialog'), snapshotRoleRootSchema]).optional(),
    }),
  ])
  .default(false)
  .describe('Follow-up snapshot (bool or options; root: "activeDialog"|{role,name?,exact?})');

export type SnapshotArg =
  | boolean
  | {
      mode?: SnapshotMode;
      root?: SnapshotRootInput;
      rootCss?: string;
      excludeDisabled?: boolean;
      excludeReadonly?: boolean;
      excludeOffscreen?: boolean;
      maxValueLength?: number;
      includeFrameList?: boolean;
      roles?: readonly string[];
      excludeRoles?: readonly string[];
      limit?: number;
      frameId?: string;
      frame?: FrameLocator;
    };

export interface NormalizedSnapshotRequest {
  readonly enabled: boolean;
  readonly mode: SnapshotMode;
  readonly root?: SnapshotRoot;
  readonly filters?: NormalizedFilterOverrides;
  readonly includeFrameList?: boolean;
  readonly limit?: number;
  readonly frameTarget?: SnapshotFrameTarget;
}

/** Validates and normalizes the unified `snapshot` argument once before any navigation or action. */
export function normalizeSnapshotArg(
  input: SnapshotArg | undefined,
  label = 'snapshot',
): NormalizedSnapshotRequest {
  if (!input) return { enabled: false, mode: 'interactive' };
  if (input === true) return { enabled: true, mode: 'interactive' };
  const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  const root = parseSnapshotRoot(
    { root: input.root, rootCss: input.rootCss, mode: input.mode },
    label,
  );
  const filters = parseSnapshotFilterOverrides(input, label);
  const hasFilters = Object.keys(filters).length > 0;
  const hasFrameTarget = frameTarget.frameId !== undefined || frameTarget.frame !== undefined;
  return {
    enabled: true,
    mode: input.mode ?? 'interactive',
    ...(root ? { root } : {}),
    ...(hasFilters ? { filters } : {}),
    ...(input.includeFrameList !== undefined ? { includeFrameList: input.includeFrameList } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(hasFrameTarget ? { frameTarget } : {}),
  };
}

export const saveAsArtifactSchema = z
  .strictObject({
    name: z.string().min(1).max(255).describe('Plain file name inside downloadDir'),
    overwrite: z.boolean().optional().describe('Replace existing file instead of auto-suffixing'),
    encoding: z.enum(['auto', 'utf8', 'base64']).optional().describe('String return encoding'),
    minBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Min output bytes'),
    expectedBytes: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_ARTIFACT_BYTES)
      .optional()
      .describe('Exact output bytes'),
  })
  .describe('Save output inside downloadDir');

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

export function result(data: Record<string, unknown>, text?: string): OpResult {
  return {
    isError: false,
    data,
    ...(text !== undefined ? { text } : {}),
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
  if (/disabled|readonly|read-only/i.test(message)) {
    return {
      retryable: false,
      hint: 'Target control is disabled or read-only; satisfy page prerequisites first.',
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
  return {
    retryable: true,
    hint: 'Ensure the element is visible, stable, and enabled, or refresh snapshot refs before retrying.',
  };
}

export function toolError(rawError: unknown, extraOverride?: Record<string, unknown>): OpResult {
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
  const actionability =
    error instanceof ActionabilityError
      ? error
      : error instanceof InputActionError && error.cause instanceof ActionabilityError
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
    ...(actionability?.reason ? { reason: actionability.reason } : {}),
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
  return { isError: true, data };
}

export interface McpOpsContext {
  session: BrowserMcpSession;
  principal: string;
  connectionId?: string;
  effectiveReadOnly: boolean;
  canCapture: boolean;
  defaultToolTimeout: number;
  chunkedToolTimeout: number;
  limit: number;
  defaultIncludeBoxes: boolean;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
}
