import { z } from 'zod';
import type { ClickEffectSnapshot } from '../../dom/browser-runtime.ts';
import { StealthCdpError } from '../../errors.ts';
import { InputActionError, validateKeyDelay } from '../../input/behavior.ts';
import { keyDefinition, parseChord } from '../../input/input.ts';
import { normalizeWaitStep, waitStepSchema, type NormalizedWaitStep } from '../conditions/index.ts';
import type { ActFinalizeContext } from '../policy.ts';
import {
  frameIdSchema,
  frameLocatorSchema,
  locatorSchema,
  normalizeLocator,
  refSchema,
  validateFrameTarget,
  type FrameLocatorInput,
  type LocatorInput,
} from '../targets.ts';

export class ModifierReleaseError extends StealthCdpError {
  override name = 'ModifierReleaseError';
  readonly clickCompleted: boolean;
  constructor(message: string, clickCompleted: boolean, cause: unknown) {
    super(message, { cause });
    this.clickCompleted = clickCompleted;
  }
}

export function inputWasSent(error: InputActionError): boolean {
  const { report } = error;
  return (
    report.dispatched > 0 ||
    report.completedSegments > 0 ||
    report.sent.presses > 0 ||
    report.sent.keys > 0 ||
    report.sent.characters > 0 ||
    report.sent.text > 0 ||
    report.sent.composition > 0
  );
}

export interface ScrollMetrics {
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}

export type ScrollNoMoveReason =
  'not-scrollable' | 'at-boundary' | 'obscured-or-wrong-target' | 'blocked-or-intercepted';

export type ClickObservedChange =
  | 'navigation'
  | 'dialog'
  | 'tab'
  | 'download'
  | 'state'
  | 'dom'
  | 'resource'
  | 'focus-only'
  | 'none';

/** Classifies post-click observations without conflating input delivery or focus blur with business completion. */
export function classifyClickObservedChange(
  ctx: ActFinalizeContext,
  snap: ClickEffectSnapshot | null,
  frameNavigated: boolean,
): ClickObservedChange | undefined {
  if (ctx.summary.dialog || ctx.pending || snap?.dialogOpened) return 'dialog';
  if (ctx.summary.tabClosed || ctx.summary.newTabs.length > 0) return 'tab';
  if (ctx.summary.downloads && ctx.summary.downloads.length > 0) return 'download';
  if (ctx.summary.navigated || frameNavigated || snap?.urlChanged) return 'navigation';
  if (snap?.stateChanged) return 'state';
  if (snap?.mutated || ctx.quiet?.mutated) return 'dom';
  if ((ctx.quiet?.resources ?? 0) > 0) return 'resource';
  if (snap?.focusChanged) return 'focus-only';
  if (snap !== null) return 'none';
  return undefined;
}

export function scrollReceipt(
  before: ScrollMetrics,
  after: ScrollMetrics,
  dx = 0,
  dy = 0,
  opaqueHit = false,
) {
  const moved =
    Math.abs(after.scrollLeft - before.scrollLeft) > 0.5 ||
    Math.abs(after.scrollTop - before.scrollTop) > 0.5;
  const atLeftX = (m: ScrollMetrics) =>
    m.scrollLeft < 0
      ? m.scrollLeft <= -Math.max(0, m.scrollWidth - m.clientWidth) + 1
      : m.scrollLeft <= 1;
  const atRightX = (m: ScrollMetrics) =>
    m.scrollLeft < 0 ? false : m.scrollLeft + m.clientWidth >= m.scrollWidth - 1;
  let noMoveReason: ScrollNoMoveReason | undefined;
  if (!moved && (dx !== 0 || dy !== 0)) {
    const wantX = dx !== 0;
    const wantY = dy !== 0;
    const canScrollX = before.scrollWidth > before.clientWidth + 1;
    const canScrollY = before.scrollHeight > before.clientHeight + 1;
    const beforeAtEdgeX = dx > 0 ? atRightX(before) : dx < 0 ? atLeftX(before) : true;
    const beforeAtEdgeY =
      dy > 0
        ? before.scrollTop + before.clientHeight >= before.scrollHeight - 1
        : dy < 0
          ? before.scrollTop <= 1
          : true;
    noMoveReason =
      (!wantX || !canScrollX) && (!wantY || !canScrollY)
        ? 'not-scrollable'
        : beforeAtEdgeX && beforeAtEdgeY
          ? 'at-boundary'
          : opaqueHit
            ? 'obscured-or-wrong-target'
            : 'blocked-or-intercepted';
  }
  return {
    moved,
    ...(noMoveReason ? { noMoveReason } : {}),
    scrollLeft: Math.round(after.scrollLeft),
    scrollTop: Math.round(after.scrollTop),
    scrollWidth: Math.round(after.scrollWidth),
    scrollHeight: Math.round(after.scrollHeight),
    clientWidth: Math.round(after.clientWidth),
    clientHeight: Math.round(after.clientHeight),
    atTop: after.scrollTop <= 1,
    atBottom: after.scrollTop + after.clientHeight >= after.scrollHeight - 1,
    atLeft: atLeftX(after),
    atRight: atRightX(after),
  };
}

const numberPair = (item: z.ZodNumber) =>
  z.array(item).min(2).max(2) as unknown as z.ZodType<[number, number]>;

const modifierKeySchema = z.enum(['Alt', 'Control', 'Meta', 'Shift']);
const modifiersSchema = z.array(modifierKeySchema).max(4).optional();
export const delayPairSchema = numberPair(z.number().min(0).max(3000));
export const fillDelayPairSchema = numberPair(z.number().min(0).max(10_000));
export const stepsPairSchema = numberPair(z.number().int().min(1).max(120));
const endpointSchema = z.union([
  refSchema,
  z.strictObject({ ref: refSchema }),
  z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
]);
const cadenceSchema = z.enum(['instant', 'chunked']);

const textFileFieldSchema = z
  .string()
  .min(1)
  .max(500)
  .describe('Relative UTF-8 text file path inside uploadDir (mutually exclusive with text)');

export function buildSingleStepSchema(allowUpload: boolean) {
  const fillBase = {
    action: z.literal('fill'),
    ref: refSchema.optional(),
    target: locatorSchema.optional(),
    frameId: frameIdSchema,
    frame: frameLocatorSchema.optional(),
    optional: z.boolean().optional(),
    clearStrategy: z.enum(['auto', 'dom', 'shortcut']).optional(),
    cadence: cadenceSchema.optional(),
    submit: z.boolean().optional(),
  };
  const fillSchema = allowUpload
    ? z.strictObject({
        ...fillBase,
        text: z.string().max(100_000).optional(),
        textFile: textFileFieldSchema.optional(),
      })
    : z.strictObject({
        ...fillBase,
        text: z.string().max(100_000),
      });
  const typeBase = {
    action: z.literal('type'),
    ref: refSchema.optional(),
    replace: z.boolean().optional(),
    clearStrategy: z.enum(['auto', 'dom', 'shortcut']).optional(),
    keyDelay: delayPairSchema.optional(),
    submit: z.boolean().optional(),
  };
  const typeSchema = allowUpload
    ? z.strictObject({
        ...typeBase,
        text: z.string().max(100_000).optional(),
        textFile: textFileFieldSchema.optional(),
      })
    : z.strictObject({
        ...typeBase,
        text: z.string().max(100_000),
      });
  const options = [
    z.strictObject({
      action: z.literal('click'),
      ref: refSchema.optional(),
      target: locatorSchema.optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      optional: z.boolean().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      modifiers: modifiersSchema,
    }),
    z.strictObject({
      action: z.literal('click_at'),
      x: z.number().finite(),
      y: z.number().finite(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      modifiers: modifiersSchema,
    }),
    z.strictObject({
      action: z.literal('hover'),
      ref: refSchema.optional(),
      x: z.number().finite().optional(),
      y: z.number().finite().optional(),
    }),
    z.strictObject({
      action: z.literal('drag'),
      from: endpointSchema,
      to: endpointSchema,
      mode: z.enum(['auto', 'pointer', 'html5']).optional(),
      steps: z.number().int().min(1).max(240).optional(),
    }),
    fillSchema,
    typeSchema,
    z.strictObject({
      action: z.literal('press_key'),
      key: z.string().min(1).max(100),
      repeat: z.number().int().min(1).max(20).optional(),
    }),
    z.strictObject({
      action: z.literal('select'),
      ref: refSchema.optional(),
      target: locatorSchema.optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      optional: z.boolean().optional(),
      values: z.array(z.string().max(1000)).min(1).max(50),
    }),
    z.strictObject({
      action: z.literal('check'),
      ref: refSchema.optional(),
      target: locatorSchema.optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      optional: z.boolean().optional(),
      checked: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal('scroll'),
      ref: refSchema.optional(),
      direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      pages: z.number().min(0.1).max(10).optional(),
      amount: z.number().min(1).max(50_000).optional(),
      deltaX: z.number().min(-100_000).max(100_000).optional(),
      deltaY: z.number().min(-100_000).max(100_000).optional(),
      x: z.number().finite().optional(),
      y: z.number().finite().optional(),
      to: z.enum(['top', 'bottom', 'intoView']).optional(),
    }),
    ...(allowUpload
      ? [
          z.strictObject({
            action: z.literal('upload'),
            ref: refSchema,
            files: z.array(z.string().min(1).max(500)).min(1).max(20),
          }),
        ]
      : []),
    waitStepSchema,
  ] as const;
  return z.discriminatedUnion(
    'action',
    options as unknown as [(typeof options)[number], ...(typeof options)[number][]],
  );
}

export type ExecutableStep = z.infer<ReturnType<typeof buildSingleStepSchema>>;

const REF_FRAME_EXAMPLES: Record<string, readonly [refEx: string, targetEx: string]> = {
  click: [
    '{"action":"click","ref":"e1"}',
    '{"action":"click","target":{"css":"#ok"},"frame":{"name":"checkout"}}',
  ],
  fill: [
    '{"action":"fill","ref":"e1","text":"hello"}',
    '{"action":"fill","target":{"css":"#note"},"frame":{"name":"checkout"},"text":"hello"}',
  ],
  select: [
    '{"action":"select","ref":"e1","values":["US"]}',
    '{"action":"select","target":{"css":"#country"},"frame":{"name":"checkout"},"values":["US"]}',
  ],
  check: [
    '{"action":"check","ref":"e1","checked":true}',
    '{"action":"check","target":{"role":"checkbox","name":"Agree"},"frame":{"name":"checkout"},"checked":true}',
  ],
};

function validateRefOrTargetStep(step: {
  action: string;
  ref?: string;
  target?: LocatorInput;
  frameId?: string;
  frame?: FrameLocatorInput;
  optional?: boolean;
}): void {
  if ((step.ref === undefined) === (step.target === undefined)) {
    throw new TypeError(`${step.action} requires exactly one of "ref" or "target"`);
  }
  if (step.ref !== undefined) {
    if (step.optional === true) {
      throw new TypeError(
        `${step.action} with optional: true requires a dynamic "target", not "ref"`,
      );
    }
    if (step.frameId !== undefined || step.frame !== undefined) {
      const [refEx, targetEx] = REF_FRAME_EXAMPLES[step.action] ?? [
        `{"action":"${step.action}","ref":"e1"}`,
        `{"action":"${step.action}","target":{"css":"#ok"},"frame":{"name":"checkout"}}`,
      ];
      throw new TypeError(
        `${step.action} with "ref" cannot specify "frameId" or "frame" (e.g. ${refEx} or ${targetEx})`,
      );
    }
    return;
  }
  normalizeLocator(step.target!, `${step.action}.target`);
  validateFrameTarget(step.frameId, step.frame, `${step.action}.frame`);
}

/**
 * Validates static step parameters before any input event is dispatched in a batch.
 * For `wait` steps, returns the normalized `NormalizedWaitStep` so execution avoids re-validating.
 */
export function validateInteractionStep(
  step: ExecutableStep,
  options?: {
    allowUpload?: boolean;
    batch?: { steps: readonly ExecutableStep[]; stepIndex: number };
  },
): NormalizedWaitStep | undefined {
  switch (step.action) {
    case 'click':
    case 'select':
    case 'check': {
      validateRefOrTargetStep(step);
      return undefined;
    }
    case 'fill': {
      validateRefOrTargetStep(step);
      const hasText = step.text !== undefined;
      const hasTextFile = 'textFile' in step && step.textFile !== undefined;
      if (hasText === hasTextFile) {
        throw new TypeError('fill requires exactly one of "text" or "textFile"');
      }
      if (hasTextFile && options?.allowUpload === false) {
        throw new Error('textFile is disabled; the host must configure an upload directory');
      }
      return undefined;
    }
    case 'hover': {
      const hasCoords = step.x !== undefined || step.y !== undefined;
      if (step.ref !== undefined && hasCoords) {
        throw new TypeError('Give either "ref" or coordinates ("x"/"y"), not both');
      }
      if (step.ref === undefined && (step.x === undefined || step.y === undefined)) {
        throw new TypeError('hover requires either ref or both x and y coordinates');
      }
      return undefined;
    }
    case 'type': {
      const hasText = step.text !== undefined;
      const hasTextFile = 'textFile' in step && step.textFile !== undefined;
      if (hasText === hasTextFile) {
        throw new TypeError('type requires exactly one of "text" or "textFile"');
      }
      if (hasTextFile && options?.allowUpload === false) {
        throw new Error('textFile is disabled; the host must configure an upload directory');
      }
      if (hasTextFile && !step.ref) {
        throw new TypeError(
          'type action with "textFile" requires "ref" (e.g. {"action":"type","ref":"e1","textFile":"body.txt"}; use "fill" for dynamic "target")',
        );
      }
      if (step.replace && !step.ref) {
        throw new TypeError('type action with replace: true requires ref');
      }
      if (step.keyDelay !== undefined) validateKeyDelay(step.keyDelay);
      return undefined;
    }
    case 'press_key': {
      const seenCodes = new Set<string>();
      for (const key of parseChord(step.key)) {
        const def = keyDefinition(key);
        if (seenCodes.has(def.code)) {
          throw new TypeError(`Duplicate physical key ${key} in chord ${step.key}`);
        }
        seenCodes.add(def.code);
      }
      return undefined;
    }
    case 'scroll': {
      const rawDx = step.deltaX ?? 0;
      const rawDy = step.deltaY ?? 0;
      const hasDeltas = rawDx !== 0 || rawDy !== 0;
      const hasCoords = step.x !== undefined || step.y !== undefined;
      if (step.ref && hasCoords) {
        throw new TypeError('Give either "ref" or pointer coordinates ("x"/"y"), not both');
      }
      if (step.direction && hasDeltas) {
        throw new TypeError(
          'Give either "direction" or wheel deltas ("deltaX"/"deltaY"), not both',
        );
      }
      if (step.to !== undefined && step.amount !== undefined) {
        throw new TypeError('"amount" cannot be combined with "to"');
      }
      if (step.to !== undefined && step.direction !== undefined) {
        throw new TypeError('Give either "to" or "direction", not both');
      }
      if (step.pages !== undefined && !step.direction) {
        throw new TypeError('"pages" requires "direction"');
      }
      if (step.to === 'intoView' && !step.ref) {
        throw new TypeError('scroll to="intoView" requires ref');
      }
      return undefined;
    }
    case 'wait': {
      return normalizeWaitStep(step, options?.batch);
    }
    default:
      return undefined;
  }
}
