import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withSentHook } from '../protocol/connection.ts';
import type { Frame } from '../page/frames.ts';
import { waitForFrame } from '../page/wait-for-frame.ts';
import type { Tab } from '../page/tab.ts';
import { Element } from '../dom/element.ts';
import {
  checkElementValueInPage,
  finishClickEffectProbe,
  startClickEffectProbe,
  type ClickEffectSnapshot,
  type ElementValueCheck,
} from '../dom/browser-runtime.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { ActionabilityError, StealthCdpError, StaleElementError, TimeoutError } from '../errors.ts';
import { InputActionError, validateKeyDelay, type InputOptions } from '../input/behavior.ts';
import { keyDefinition, parseChord } from '../input/input.ts';
import { bounded, type WaitOptions } from '../utils.ts';
import { DispatchLedger, type ToolExecution } from './execution.ts';
import { hitsFrameOwners, scrollClipOrigins } from './snapshot.ts';
import type {
  ActFinalizeContext,
  BrowserActionContext,
  BrowserMcpSession,
  ElementDescription,
  ObstructionDiagnostic,
  RefMeta,
} from './session.ts';
import {
  assertDocumentPin,
  captureDocumentPin,
  EnrichedStepError,
  frameIdSchema,
  frameLocatorSchema,
  locatorSchema,
  normalizeLocator,
  refSchema,
  resolveUniqueTarget,
  validateFrameTarget,
  type DocumentPin,
  type FrameLocatorInput,
  type LocatorInput,
} from './targets.ts';
import {
  executeNormalizedWaitStep,
  normalizeWaitStep,
  recordDispatchedBaseline,
  recordNoOpBaseline,
  waitStepSchema,
  type BatchExecutionState,
  type NormalizedWaitStep,
} from './conditions.ts';

export { EnrichedStepError } from './targets.ts';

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

interface ScrollMetrics {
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

async function readDocumentScrollMetrics(
  tab: Tab,
  wait: WaitOptions,
): Promise<ScrollMetrics | undefined> {
  try {
    const metrics = await tab.mainFrame.session.sendWith('Page.getLayoutMetrics', wait);
    const v = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
    const c = metrics.cssContentSize;
    if (!v || !c) return undefined;
    return {
      scrollLeft: v.pageX,
      scrollTop: v.pageY,
      scrollWidth: c.width,
      scrollHeight: c.height,
      clientWidth: v.clientWidth,
      clientHeight: v.clientHeight,
    };
  } catch {
    return undefined;
  }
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
      values: z.array(z.string().max(1000)).min(1).max(50),
    }),
    z.strictObject({
      action: z.literal('check'),
      ref: refSchema.optional(),
      target: locatorSchema.optional(),
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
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

export type DialogStep = {
  action: 'dialog';
  accept: boolean;
  promptText?: string;
};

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
}): void {
  if ((step.ref === undefined) === (step.target === undefined)) {
    throw new TypeError(`${step.action} requires exactly one of "ref" or "target"`);
  }
  if (step.ref !== undefined) {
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

function computeScrollDelta(
  step: Extract<ExecutableStep, { action: 'scroll' }>,
  before: ScrollMetrics | undefined,
  useDefaultViewport: boolean,
): { dx: number; dy: number } {
  const rawDx = step.deltaX ?? 0;
  const rawDy = step.deltaY ?? 0;
  const hasDeltas = rawDx !== 0 || rawDy !== 0;
  if (step.to === 'top') return { dx: rawDx, dy: -Math.max(1, before?.scrollHeight ?? 10_000) };
  if (step.to === 'bottom') return { dx: rawDx, dy: Math.max(1, before?.scrollHeight ?? 10_000) };
  if (step.direction) {
    const pages = step.pages ?? 0.8;
    const clientH = useDefaultViewport ? before?.clientHeight || 600 : (before?.clientHeight ?? 0);
    const clientW = useDefaultViewport ? before?.clientWidth || 800 : (before?.clientWidth ?? 0);
    const stepY = step.amount ?? Math.max(1, Math.round(clientH * pages));
    const stepX = step.amount ?? Math.max(1, Math.round(clientW * pages));
    return {
      dx: step.direction === 'right' ? stepX : step.direction === 'left' ? -stepX : 0,
      dy: step.direction === 'down' ? stepY : step.direction === 'up' ? -stepY : 0,
    };
  }
  if (step.amount !== undefined && !hasDeltas) return { dx: rawDx, dy: step.amount };
  return { dx: rawDx, dy: rawDy };
}

async function withModifiers<T>(
  tab: Tab,
  modifiers: ReadonlyArray<'Alt' | 'Control' | 'Meta' | 'Shift'> | undefined,
  activate: () => Promise<void>,
  modifierOptions: () => InputOptions,
  work: () => Promise<T>,
  withInput: <R>(label: string, fn: () => Promise<R>) => Promise<R>,
): Promise<T> {
  if (!modifiers?.length) return work();
  return withInput('Applying modifier keys', async () => {
    const unique = [...new Set(modifiers)];
    const held: string[] = [];
    let workDone = false;
    try {
      await activate();
      for (const mod of unique) {
        await tab.keyboard.down(mod, modifierOptions());
        held.push(mod);
      }
      const res = await work();
      workDone = true;
      return res;
    } finally {
      let releaseErr: unknown;
      for (const mod of held.reverse()) {
        try {
          await tab.keyboard.up(mod, { timeout: 2000 });
        } catch (err) {
          releaseErr ??= err;
        }
      }
      if (releaseErr && !tab.closed) {
        throw new ModifierReleaseError(
          `Failed to release modifier key after ${workDone ? 'completed' : 'interrupted'} click`,
          workDone,
          releaseErr,
        );
      }
    }
  });
}

async function enrichErrorWithDiagnostics(
  session: BrowserMcpSession,
  tab: Tab,
  error: unknown,
  target: { element?: Element; refMeta?: RefMeta },
  signal: AbortSignal,
): Promise<never> {
  const extra: Record<string, unknown> = {};
  const isStale =
    error instanceof StaleElementError ||
    (error instanceof InputActionError && error.cause instanceof StaleElementError);
  if (isStale && target.refMeta) {
    const candidates: ElementDescription[] = await session.findStaleCandidates(
      tab,
      target.refMeta,
      signal,
    );
    if (candidates.length) extra.staleCandidates = candidates;
  } else if (
    target.element &&
    (error instanceof ActionabilityError ||
      error instanceof TimeoutError ||
      (error instanceof InputActionError &&
        (error.cause instanceof ActionabilityError || error.cause instanceof TimeoutError)))
  ) {
    const obscured: ObstructionDiagnostic | undefined = await session.diagnoseObstruction(
      target.element,
      signal,
    );
    if (obscured) extra.obscuredBy = obscured;
  }
  if (Object.keys(extra).length) throw new EnrichedStepError(error, extra);
  throw error;
}

/**
 * Executes a single validated browser interaction step, enforcing `beforeAction` policy hooks,
 * post-guard document identity checks, dispatch-boundary `newDocument` baselines, node-identity
 * `textFile` redaction, post-write control readback, and obstruction/stale-ref diagnostics.
 */
export async function executeInteractionStep(options: {
  session: BrowserMcpSession;
  tab: Tab;
  step: ExecutableStep | DialogStep;
  preparedWait?: NormalizedWaitStep;
  exec: ToolExecution;
  signal: AbortSignal;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
  registerFinalize?: (fn: (ctx: ActFinalizeContext) => Promise<void>) => void;
  registerWatchFrame?: (frame: Frame) => void;
  batch?: { stepIndex: number; totalSteps: number };
  batchState?: BatchExecutionState;
}): Promise<{ receipt: Record<string, unknown>; preferredFrame?: Frame }> {
  const {
    session,
    tab,
    step,
    preparedWait,
    exec,
    signal,
    guardAction,
    registerFinalize,
    registerWatchFrame,
    batch,
    batchState,
  } = options;
  const displayTabId = session.tabAlias(tab.id);
  const nextWait = (): WaitOptions => exec.remaining(signal);

  // Unified per-step dispatch tracker driving navigation baselines, pre-input DocumentPin
  // enforcement across async activation/queuing, and post-dispatch retryability classification.
  // Reset per-step navigationBaseline for every non-wait step so no zero-dispatch or failed step
  // can ever inherit an earlier step's baseline, while DispatchLedger tracks step & batch facts.
  const ledger = batchState?.ledger ?? new DispatchLedger();
  ledger.beginStep();
  if (step.action !== 'wait') {
    recordNoOpBaseline(batchState, `Preceding ${step.action} step did not dispatch input`);
  }
  let baselineCaptured = false;
  const markDispatchedOnly = () => {
    ledger.markDispatched();
  };
  const captureBaselineNow = (rearm = false) => {
    markDispatchedOnly();
    if (baselineCaptured && !rearm) return;
    baselineCaptured = true;
    recordDispatchedBaseline(batchState, tab);
  };
  const makeInputWait = (): InputOptions => ({
    ...nextWait(),
    onFirstDispatch: captureBaselineNow,
  });
  const assertPins = (pins: readonly DocumentPin[]) => {
    for (const pin of pins) assertDocumentPin(session, tab, pin, step.action);
  };
  const pinnedInputWait = (...pins: DocumentPin[]): InputOptions => ({
    ...makeInputWait(),
    guard: (checkpoint) => {
      // Skip post-press mousePressed and trailing/pause step checkpoints after the primary action
      // trigger has been dispatched so an action whose own handler updates the route finishes
      // honestly. Explicit pre-mutation checkpoints (`phase: 'before'`), unspecified `step`
      // checkpoints, and all concrete pre-dispatch input checkpoints always revalidate the shared
      // deadline and DocumentPin.
      if (checkpoint.type === 'mousePressed') return;
      if (
        checkpoint.type === 'step' &&
        (checkpoint.phase === 'after' || checkpoint.phase === 'pause') &&
        baselineCaptured
      ) {
        return;
      }
      nextWait();
      assertPins(pins);
    },
  });
  const withBoundedInput = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const wait = nextWait();
    let acquired!: () => void;
    let abandoned = false;
    const entered = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    let resolveFn!: (value: T) => void;
    let rejectFn!: (error: unknown) => void;
    const fnResult = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const work = tab.withInput(async () => {
      if (abandoned) return;
      acquired();
      try {
        nextWait();
        resolveFn(await fn());
      } catch (error) {
        rejectFn(error);
        throw error;
      }
    });
    work.catch(() => {});
    try {
      await bounded(Promise.race([entered, work]), wait, label);
    } catch (error) {
      abandoned = true;
      fnResult.catch(() => {});
      throw error;
    }
    return fnResult;
  };
  const activateWithPins = async (...pins: DocumentPin[]) => {
    assertPins(pins);
    const slice = nextWait();
    await bounded(tab.activate(), slice, 'Activating tab');
    nextWait();
    assertPins(pins);
  };

  const guard = async (
    extra?: Partial<Pick<BrowserActionContext, 'element' | 'toElement' | 'dialog'>>,
  ) => {
    await exec.guard(
      guardAction,
      {
        action: step.action,
        tabId: displayTabId,
        tab,
        ...extra,
        args: step,
        ...(batch ? { batch } : {}),
      },
      signal,
    );
  };

  const withRefDiag = async <T>(
    resolved: { element?: Element; meta?: RefMeta } | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      return enrichErrorWithDiagnostics(
        session,
        tab,
        error,
        { element: resolved?.element, refMeta: resolved?.meta },
        signal,
      );
    }
  };

  const interruptionReason = (
    mainGenBefore: number,
    frame?: Frame,
    frameGenBefore?: number,
  ): 'tabClosed' | 'dialog' | 'navigated' | undefined => {
    if (tab.closed) return 'tabClosed';
    if (session.dialog(tab.id)) return 'dialog';
    if (
      tab.mainFrame.generation !== mainGenBefore ||
      (frame !== undefined && frame.generation !== frameGenBefore)
    ) {
      return 'navigated';
    }
    return undefined;
  };

  const finishTextEdit = async (edit: {
    baseReceipt: Record<string, unknown>;
    mainGenBefore: number;
    element?: Element;
    frameGenBefore?: number;
    submit?: boolean;
    submitWait?: InputOptions;
    fillRef?: string;
    writtenText?: string;
    fromFile?: boolean;
    verifyFullValue?: boolean;
  }): Promise<{ receipt: Record<string, unknown>; preferredFrame?: Frame }> => {
    const {
      baseReceipt,
      mainGenBefore,
      element,
      frameGenBefore,
      submit,
      submitWait,
      fillRef,
      writtenText,
      fromFile,
      verifyFullValue,
    } = edit;
    let interrupted = interruptionReason(mainGenBefore, element?.frame, frameGenBefore);
    // Redact value readback whenever either this write came from textFile OR the target node
    // already holds sensitive textFile content from an earlier step/batch.
    const sensitive = Boolean(fromFile || (element && session.isSensitiveElement(element)));
    let value: unknown = null;
    let valueReadOk = false;
    let plainReadIsProxy = false;
    let sensitiveCheck: ElementValueCheck | null = null;
    let readbackSlice: WaitOptions | undefined;
    try {
      readbackSlice = exec.cap(1000, signal);
    } catch {
      readbackSlice = undefined;
    }
    if (element && !interrupted && readbackSlice) {
      if (sensitive) {
        if (!element.lastEditableWasProxy) {
          const verifyTarget = element.lastEditedElement ?? element;
          const childTarget =
            !element.lastEditedElement && element.lastEditableChildTarget
              ? element.lastEditableChildTarget
              : undefined;
          sensitiveCheck = await verifyTarget
            .evaluate(
              checkElementValueInPage,
              {
                expected: writtenText ?? '',
                ...(childTarget ? { childTarget } : {}),
                includePreview: false,
              },
              { world: 'isolated', ...readbackSlice },
            )
            .catch(() => null);
        }
      } else {
        const readState = await element.readPostEditControlState(readbackSlice).catch(() => null);
        if (readState) {
          valueReadOk = true;
          value = readState.value;
          plainReadIsProxy = Boolean(readState.isProxy);
        }
      }
      interrupted = interruptionReason(mainGenBefore, element.frame, frameGenBefore);
    }
    const stillSameDoc = !interrupted;
    let isProxyControl = Boolean(
      element?.lastEditableWasProxy || sensitiveCheck?.isProxy || plainReadIsProxy,
    );
    const markStepRecordProxy = () => {
      if (batch === undefined || !batchState) return;
      const prev = batchState.stepInputs.get(batch.stepIndex);
      if (prev && !prev.proxyTextarea) {
        batchState.stepInputs.set(batch.stepIndex, { ...prev, proxyTextarea: true });
      }
    };
    if (isProxyControl) markStepRecordProxy();
    const getValueOmitted = () =>
      element && stillSameDoc && isProxyControl && (sensitive || (valueReadOk && value === null))
        ? 'proxy-textarea'
        : undefined;
    const redactedValueFields = (): Record<string, unknown> => {
      const expectedLength = writtenText?.length ?? 0;
      const valueOmitted = getValueOmitted();
      if (valueOmitted) {
        return fromFile
          ? { writtenLength: expectedLength, valueOmitted }
          : { valueOmitted, valueRedacted: true };
      }
      if (
        element &&
        stillSameDoc &&
        sensitiveCheck &&
        sensitiveCheck.connected &&
        !sensitiveCheck.isProxy
      ) {
        const lengthOrMask = sensitiveCheck.isPassword
          ? { valueMasked: true }
          : { valueLength: sensitiveCheck.length };
        if (fromFile) {
          return {
            ...lengthOrMask,
            verified: sensitiveCheck.matches,
            ...(sensitiveCheck.matches ? {} : { expectedLength }),
          };
        }
        return { ...lengthOrMask, valueRedacted: true };
      }
      return fromFile ? { writtenLength: expectedLength } : { valueRedacted: true };
    };
    if (
      submit &&
      stillSameDoc &&
      fromFile &&
      verifyFullValue &&
      !isProxyControl &&
      sensitiveCheck &&
      sensitiveCheck.connected &&
      !sensitiveCheck.matches
    ) {
      throw new EnrichedStepError(
        new ActionabilityError(
          'Aborted submit because written textFile content did not match target control value',
        ),
        {
          retryable: false,
          textWritten: true,
          submitted: false,
          ...redactedValueFields(),
        },
      );
    }
    if (submit && stillSameDoc) {
      let enterStarted = false;
      try {
        const enterBudget = nextWait();
        const baseSubmitWait = submitWait ?? makeInputWait();
        const enterWait: InputOptions = element
          ? {
              ...baseSubmitWait,
              ...enterBudget,
              guard: async (checkpoint) => {
                // Re-check shared batch/step deadline before dispatching Enter.
                nextWait();
                // For textFile full-replace submits, combine final focus + full-value verification
                // inside one Runtime.callFunctionOn on the action-scoped handle at Enter keyDown so
                // a reset during readback cleanup or DOM.resolveNode cannot slip through.
                if (
                  checkpoint.type === 'keyDown' &&
                  fromFile &&
                  verifyFullValue &&
                  !isProxyControl
                ) {
                  const probe = await element.checkEditTargetBeforeSubmit({
                    ...exec.cap(1000, signal),
                    expectedValue: writtenText ?? '',
                  });
                  if (!probe.focused) {
                    throw new ActionabilityError('Edit target lost focus before submit');
                  }
                  if (probe.check) {
                    sensitiveCheck = probe.check;
                    if (probe.check.isProxy) {
                      isProxyControl = true;
                      markStepRecordProxy();
                    } else if (!probe.check.connected) {
                      throw new StaleElementError('Edit target was disconnected before submit', {
                        reason: 'node-detached',
                      });
                    } else if (!probe.check.matches) {
                      throw new ActionabilityError(
                        'Aborted submit because written textFile content did not match target control value',
                      );
                    }
                  }
                } else if (checkpoint.type === 'keyDown' || checkpoint.type === 'char') {
                  await element.assertEditTargetFocused(
                    exec.cap(1000, signal),
                    'Edit target lost focus before submit',
                  );
                }
                await baseSubmitWait.guard?.(checkpoint);
              },
            }
          : { ...baseSubmitWait, ...enterBudget };
        enterStarted = true;
        await tab.keyboard.press('Enter', enterWait);
      } catch (error) {
        const enterNotSent =
          !enterStarted || (error instanceof InputActionError && !inputWasSent(error));
        const valueOmitted = getValueOmitted();
        throw new EnrichedStepError(error, {
          retryable: false,
          textWritten: true,
          submitted: enterNotSent ? false : 'unknown',
          ...(sensitive
            ? redactedValueFields()
            : element
              ? value !== null
                ? { value }
                : valueOmitted
                  ? { valueOmitted }
                  : {}
              : {}),
        });
      }
    }
    const finalValueOmitted = getValueOmitted();
    return {
      receipt: {
        ...baseReceipt,
        ...(fillRef !== undefined
          ? { filled: submit && !stillSameDoc ? true : fillRef, ref: fillRef }
          : {}),
        ...(sensitive
          ? redactedValueFields()
          : element
            ? stillSameDoc && value !== null
              ? { value }
              : finalValueOmitted
                ? { valueOmitted: finalValueOmitted }
                : {}
            : {}),
        ...(submit ? (stillSameDoc ? { submitted: true } : { interruptedBy: interrupted }) : {}),
      },
      ...(element ? { preferredFrame: element.frame } : {}),
    };
  };

  const resolveRefWithCandidates = async (
    ref: string,
  ): Promise<{
    element: Element;
    ref: string;
    frameId: string;
    pin: DocumentPin;
    mainPin: DocumentPin;
    meta?: RefMeta;
    dynamic: false;
  }> => {
    const meta = session.refMeta(ref);
    return withRefDiag({ meta }, async () => {
      const element = session.element(tab.id, ref);
      return {
        element,
        ref,
        frameId: session.frameAlias(element.frame.id),
        pin: captureDocumentPin(element.frame),
        mainPin: captureDocumentPin(tab.mainFrame),
        meta,
        dynamic: false as const,
      };
    });
  };

  const resolveStepElement = async (s: {
    action: string;
    ref?: string;
    target?: LocatorInput;
    frameId?: string;
    frame?: FrameLocatorInput;
  }): Promise<{
    element: Element;
    ref: string;
    frameId: string;
    pin: DocumentPin;
    mainPin: DocumentPin;
    meta?: RefMeta;
    dynamic: boolean;
  }> => {
    if (s.ref !== undefined) return resolveRefWithCandidates(s.ref);
    const normalized = normalizeLocator(s.target!, `${s.action}.target`);
    const frameTarget = validateFrameTarget(s.frameId, s.frame, `${s.action}.frame`);
    const resolved = await resolveUniqueTarget(session, tab, frameTarget, normalized, nextWait());
    return { ...resolved, mainPin: captureDocumentPin(tab.mainFrame), dynamic: true };
  };

  const verifyPostGuardTarget = (resolved: {
    element: Element;
    pin: DocumentPin;
    mainPin: DocumentPin;
  }) => {
    resolved.element.assertValid();
    assertDocumentPin(session, tab, resolved.pin, step.action);
    if (resolved.element.frame !== tab.mainFrame) {
      assertDocumentPin(session, tab, resolved.mainPin, step.action);
    }
  };

  const resolveStepText = (s: {
    text?: string;
    textFile?: string;
  }): { text: string; fromFile: boolean } => {
    if (s.textFile !== undefined) {
      const preloaded =
        batch !== undefined ? batchState?.preloadedTextFiles?.get(batch.stepIndex) : undefined;
      if (preloaded === undefined) {
        throw new Error(`Missing preloaded textFile for step ${batch?.stepIndex ?? 0}`);
      }
      return { text: preloaded, fromFile: true };
    }
    return { text: s.text!, fromFile: false };
  };

  const runStep = async (): Promise<{
    receipt: Record<string, unknown>;
    preferredFrame?: Frame;
  }> => {
    switch (step.action) {
      case 'click': {
        const resolved = await resolveStepElement(step);
        await guard({ element: resolved.element });
        verifyPostGuardTarget(resolved);
        registerWatchFrame?.(resolved.element.frame);
        return withRefDiag(resolved, async () => {
          const probeFrame = resolved.element.frame;
          const probeGen = probeFrame.generation;
          const probeId = registerFinalize ? randomUUID() : undefined;
          let probeArmed = false;
          const disarmProbe = () => {
            if (!probeArmed || !probeId) return Promise.resolve(null);
            probeArmed = false;
            if (tab.closed || probeFrame.detached || probeFrame.generation !== probeGen)
              return Promise.resolve(null);
            return probeFrame
              .evaluate(finishClickEffectProbe, probeId, {
                world: 'isolated',
                ...exec.cleanup(500),
              })
              .catch(() => null);
          };
          let point;
          try {
            if (probeId) {
              const probeSlice = exec.cap(500, signal);
              probeArmed =
                (await resolved.element
                  .evaluate(
                    startClickEffectProbe,
                    { id: probeId, ttlMs: (exec.remainingMs(signal) ?? 10_000) + 2_000 },
                    { world: 'isolated', ...probeSlice },
                  )
                  .catch(() => false)) === true;
              nextWait();
            }
            const pins =
              resolved.element.frame !== tab.mainFrame
                ? [resolved.pin, resolved.mainPin]
                : [resolved.pin];
            const modifierWait = (): InputOptions => ({
              ...pinnedInputWait(...pins),
              onFirstDispatch: markDispatchedOnly,
            });
            point = await withModifiers(
              tab,
              step.modifiers,
              () => activateWithPins(...pins),
              modifierWait,
              () =>
                resolved.element.click({
                  button: step.button ?? 'left',
                  clickCount: step.clickCount ?? 1,
                  ...pinnedInputWait(...pins),
                }),
              withBoundedInput,
            );
          } catch (error) {
            await disarmProbe();
            throw error;
          }
          const receipt: Record<string, unknown> = {
            action: 'click',
            clicked: resolved.ref,
            ...(resolved.dynamic ? { ref: resolved.ref, frameId: resolved.frameId } : {}),
            point,
          };
          if (registerFinalize) {
            registerFinalize(async (ctx) => {
              const snap = ctx.pending || session.dialog(tab.id) ? null : await disarmProbe();
              if (ctx.pending) probeArmed = false;
              const observed = classifyClickObservedChange(
                ctx,
                snap && typeof snap === 'object' && typeof snap.mutated === 'boolean' ? snap : null,
                probeFrame.detached || probeFrame.generation !== probeGen,
              );
              if (observed !== undefined) receipt.observedChange = observed;
            });
          }
          return {
            receipt,
            preferredFrame: probeFrame,
          };
        });
      }

      case 'click_at': {
        const mainPin = captureDocumentPin(tab.mainFrame);
        await guard();
        const modifierWait = (): InputOptions => ({
          ...pinnedInputWait(mainPin),
          onFirstDispatch: markDispatchedOnly,
        });
        await withBoundedInput('Clicking coordinates', async () => {
          if (!step.modifiers?.length) await activateWithPins(mainPin);
          await withModifiers(
            tab,
            step.modifiers,
            () => activateWithPins(mainPin),
            modifierWait,
            () =>
              tab.mouse.click(step.x, step.y, {
                button: step.button ?? 'left',
                clickCount: step.clickCount ?? 1,
                ...pinnedInputWait(mainPin),
              }),
            withBoundedInput,
          );
        });
        return {
          receipt: { action: 'click_at', point: { x: step.x, y: step.y } },
          preferredFrame: tab.mainFrame,
        };
      }

      case 'hover': {
        if (step.ref !== undefined) {
          const resolved = await resolveRefWithCandidates(step.ref);
          await guard({ element: resolved.element });
          verifyPostGuardTarget(resolved);
          return withRefDiag(resolved, async () => {
            const pins =
              resolved.element.frame !== tab.mainFrame
                ? [resolved.pin, resolved.mainPin]
                : [resolved.pin];
            const point = await resolved.element.hover(pinnedInputWait(...pins));
            if (!baselineCaptured) {
              recordNoOpBaseline(
                batchState,
                'Preceding hover step did not dispatch pointer movement',
              );
            }
            return {
              receipt: { action: 'hover', ref: step.ref, point },
              preferredFrame: resolved.element.frame,
            };
          });
        }
        const mainPin = captureDocumentPin(tab.mainFrame);
        await guard();
        await withBoundedInput('Moving pointer', async () => {
          await activateWithPins(mainPin);
          await tab.mouse.move(step.x!, step.y!, pinnedInputWait(mainPin));
        });
        if (!baselineCaptured) {
          recordNoOpBaseline(batchState, 'Preceding hover step did not dispatch pointer movement');
        }
        return {
          receipt: { action: 'hover', point: { x: step.x!, y: step.y! } },
          preferredFrame: tab.mainFrame,
        };
      }

      case 'drag': {
        const fromRef =
          typeof step.from === 'string'
            ? step.from
            : 'ref' in step.from
              ? step.from.ref
              : undefined;
        const toRef =
          typeof step.to === 'string' ? step.to : 'ref' in step.to ? step.to.ref : undefined;
        const fromResolved = fromRef ? await resolveRefWithCandidates(fromRef) : undefined;
        const toResolved = toRef ? await resolveRefWithCandidates(toRef) : undefined;
        const pins: DocumentPin[] = [];
        if (fromResolved) pins.push(fromResolved.pin);
        if (toResolved) pins.push(toResolved.pin);
        if (!fromResolved && !toResolved) pins.push(captureDocumentPin(tab.mainFrame));
        await guard({
          ...(fromResolved ? { element: fromResolved.element } : {}),
          ...(toResolved ? { toElement: toResolved.element } : {}),
        });
        fromResolved?.element.assertValid();
        toResolved?.element.assertValid();
        assertPins(pins);
        const pinnedWait = pinnedInputWait(...pins);
        return withRefDiag(fromResolved, async () => {
          if (fromResolved) {
            const target = toResolved ? toResolved.element : (step.to as { x: number; y: number });
            const dragged = await fromResolved.element.dragTo(target, {
              mode: step.mode ?? 'auto',
              steps: step.steps,
              ...pinnedWait,
            });
            return {
              receipt: {
                action: 'drag',
                ...(fromRef ? { dragged: fromRef } : {}),
                ...dragged,
              },
              preferredFrame: toResolved?.element.frame ?? fromResolved.element.frame,
            };
          }
          const fromPt = step.from as { x: number; y: number };
          const toPt = toResolved
            ? await toResolved.element.clickablePoint(nextWait())
            : (step.to as { x: number; y: number });
          await withBoundedInput('Dragging pointer', async () => {
            await activateWithPins(...pins);
            await tab.mouse.drag(fromPt, toPt, step.steps, pinnedInputWait(...pins));
          });
          return {
            receipt: { action: 'drag', from: fromPt, to: toPt, html5: false },
            preferredFrame: toResolved?.element.frame ?? tab.mainFrame,
          };
        });
      }

      case 'fill': {
        const resolved = await resolveStepElement(step);
        const { text, fromFile } = await resolveStepText(step);
        const frameGenBefore = resolved.element.frame.generation;
        const mainGenBefore = tab.mainFrame.generation;
        await guard({ element: resolved.element });
        verifyPostGuardTarget(resolved);
        registerWatchFrame?.(resolved.element.frame);
        return withRefDiag(resolved, async () => {
          const pins =
            resolved.element.frame !== tab.mainFrame
              ? [resolved.pin, resolved.mainPin]
              : [resolved.pin];
          const pinnedWait = pinnedInputWait(...pins);
          // Mark sensitive node identity before input begins and again in finally; require the
          // resolved child backendNodeId when writing textFile into a wrapper control so the real
          // input cannot later be queried unredacted via its own ref.
          if (fromFile) session.markSensitiveElement(resolved.element);
          try {
            await resolved.element.fill(text, {
              ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
              ...(step.cadence ? { cadence: step.cadence } : {}),
              requireResolvedChildIdentity: true,
              ...pinnedWait,
            });
          } finally {
            if (fromFile) session.markSensitiveElement(resolved.element);
          }
          if (batch !== undefined && batchState) {
            // Freeze the actual edited element (and child metadata) at this step's completion
            // so later edits on the same wrapper cannot overwrite earlier matchStepIndex bindings.
            const editedElement = resolved.element.lastEditedElement ?? resolved.element;
            batchState.stepInputs.set(batch.stepIndex, {
              sourceElement: resolved.element,
              editedElement,
              ...(editedElement === resolved.element && resolved.element.lastEditableChildTarget
                ? { childTarget: resolved.element.lastEditableChildTarget }
                : {}),
              ...(editedElement === resolved.element && resolved.element.lastEditedChildIdentityLost
                ? { childIdentityLost: true }
                : {}),
              ...(resolved.element.lastEditableWasProxy ? { proxyTextarea: true } : {}),
              ref: resolved.ref,
              text,
              fromFile,
            });
          }
          const finished = await finishTextEdit({
            baseReceipt: {
              action: 'fill',
              ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
            },
            fillRef: resolved.ref,
            element: resolved.element,
            frameGenBefore,
            mainGenBefore,
            submit: step.submit,
            submitWait: pinnedWait,
            writtenText: text,
            fromFile,
            verifyFullValue: true,
          });
          if (!baselineCaptured) {
            recordNoOpBaseline(batchState, 'Preceding fill step did not dispatch input');
          }
          return finished;
        });
      }

      case 'type': {
        const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
        const { text, fromFile } = await resolveStepText(step);
        const frameGenBefore = resolved?.element.frame.generation;
        const mainGenBefore = tab.mainFrame.generation;
        const preGuardPin = captureDocumentPin(resolved ? resolved.element.frame : tab.mainFrame);
        await guard(resolved ? { element: resolved.element } : undefined);
        resolved?.element.assertValid();
        assertDocumentPin(session, tab, preGuardPin);
        if (resolved) registerWatchFrame?.(resolved.element.frame);
        return withRefDiag(resolved, async () => {
          if (resolved) {
            const pins =
              resolved.element.frame !== tab.mainFrame
                ? [resolved.pin, resolved.mainPin]
                : [resolved.pin];
            const pinnedWait = pinnedInputWait(...pins);
            if (fromFile) session.markSensitiveElement(resolved.element);
            let input;
            try {
              input = await resolved.element.type(text, {
                replace: step.replace,
                ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
                ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
                requireResolvedChildIdentity: true,
                ...pinnedWait,
              });
            } finally {
              if (fromFile) session.markSensitiveElement(resolved.element);
            }
            if (batch !== undefined && batchState && step.replace === true) {
              const editedElement = resolved.element.lastEditedElement ?? resolved.element;
              batchState.stepInputs.set(batch.stepIndex, {
                sourceElement: resolved.element,
                editedElement,
                ...(editedElement === resolved.element && resolved.element.lastEditableChildTarget
                  ? { childTarget: resolved.element.lastEditableChildTarget }
                  : {}),
                ...(editedElement === resolved.element &&
                resolved.element.lastEditedChildIdentityLost
                  ? { childIdentityLost: true }
                  : {}),
                ...(resolved.element.lastEditableWasProxy ? { proxyTextarea: true } : {}),
                ref: resolved.ref,
                text,
                fromFile,
              });
            }
            const finished = await finishTextEdit({
              baseReceipt: { action: 'type', typed: true, ref: resolved.ref, input },
              element: resolved.element,
              frameGenBefore,
              mainGenBefore,
              submit: step.submit,
              submitWait: pinnedWait,
              writtenText: text,
              fromFile,
              verifyFullValue: step.replace === true,
            });
            if (!baselineCaptured) {
              recordNoOpBaseline(batchState, 'Preceding type step did not dispatch input');
            }
            return finished;
          }
          // Empty no-ref type without submit sends zero input packets and must not arm newDocument.
          if (text.length === 0) {
            if (!step.submit) {
              recordNoOpBaseline(batchState, 'Preceding empty type step did not dispatch input');
              return finishTextEdit({
                baseReceipt: { action: 'type', typed: true },
                mainGenBefore,
                submit: false,
                writtenText: text,
                fromFile,
              });
            }
            const noRefWait = pinnedInputWait(preGuardPin);
            const finished = await withBoundedInput('Submitting text', async () => {
              await activateWithPins(preGuardPin);
              return finishTextEdit({
                baseReceipt: { action: 'type', typed: true },
                mainGenBefore,
                submit: true,
                submitWait: noRefWait,
                writtenText: text,
                fromFile,
              });
            });
            if (!baselineCaptured) {
              recordNoOpBaseline(batchState, 'Preceding empty type step did not dispatch input');
            }
            return finished;
          }
          const noRefWait = pinnedInputWait(preGuardPin);
          return withBoundedInput('Typing text', async () => {
            await activateWithPins(preGuardPin);
            await tab.keyboard.type(text, {
              ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
              ...noRefWait,
            });
            return finishTextEdit({
              baseReceipt: { action: 'type', typed: true },
              mainGenBefore,
              submit: step.submit,
              submitWait: noRefWait,
              writtenText: text,
              fromFile,
            });
          });
        });
      }

      case 'press_key': {
        const mainPin = captureDocumentPin(tab.mainFrame);
        await guard();
        return withBoundedInput('Pressing key', async () => {
          await activateWithPins(mainPin);
          const repeat = step.repeat ?? 1;
          const mainGenBefore = tab.mainFrame.generation;
          let completedRepeats = 0;
          try {
            for (let i = 0; i < repeat; i++) {
              const interrupted = i > 0 ? interruptionReason(mainGenBefore) : undefined;
              if (interrupted) {
                return {
                  receipt: {
                    action: 'press_key',
                    pressed: step.key,
                    completedRepeats,
                    interruptedBy: interrupted,
                  },
                };
              }
              await tab.keyboard.press(step.key, pinnedInputWait(mainPin));
              completedRepeats++;
            }
          } catch (error) {
            if (completedRepeats > 0) {
              throw new EnrichedStepError(error, {
                completedRepeats,
                requestedRepeats: repeat,
                retryable: false,
              });
            }
            throw error;
          }
          return {
            receipt: {
              action: 'press_key',
              pressed: step.key,
              ...(repeat > 1 ? { repeat, completedRepeats } : {}),
            },
          };
        });
      }

      case 'select': {
        const resolved = await resolveStepElement(step);
        await guard({ element: resolved.element });
        verifyPostGuardTarget(resolved);
        registerWatchFrame?.(resolved.element.frame);
        return withRefDiag(resolved, async () => {
          const pins =
            resolved.element.frame !== tab.mainFrame
              ? [resolved.pin, resolved.mainPin]
              : [resolved.pin];
          const pinnedWait = pinnedInputWait(...pins);
          let selected: string[];
          try {
            selected = await resolved.element.select(step.values, pinnedWait);
          } catch (error) {
            if (resolved.element.lastSelectNoOp) {
              ledger.confirmStepNoOp();
              baselineCaptured = false;
            }
            throw error;
          }
          if (resolved.element.lastSelectNoOp || !baselineCaptured) {
            ledger.confirmStepNoOp();
            baselineCaptured = false;
            recordNoOpBaseline(
              batchState,
              'Preceding select step did not change selection or dispatch events',
            );
          }
          return {
            receipt: {
              action: 'select',
              ref: resolved.ref,
              ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
              values: selected,
            },
            preferredFrame: resolved.element.frame,
          };
        });
      }

      case 'check': {
        const resolved = await resolveStepElement(step);
        const desired = step.checked ?? true;
        await guard({ element: resolved.element });
        verifyPostGuardTarget(resolved);
        registerWatchFrame?.(resolved.element.frame);
        return withRefDiag(resolved, async () => {
          const pins =
            resolved.element.frame !== tab.mainFrame
              ? [resolved.pin, resolved.mainPin]
              : [resolved.pin];
          const res = await resolved.element.setChecked(desired, pinnedInputWait(...pins));
          // A no-op check (changed: false) dispatched zero input and must not arm a subsequent
          // newDocument wait against an unrelated background reload.
          if (res.changed === false || !baselineCaptured) {
            recordNoOpBaseline(
              batchState,
              'Preceding check step did not dispatch input (already in requested state)',
            );
          }
          const verified = await resolved.element
            .readControlValue({ timeout: 1000, signal })
            .catch(() => null);
          return {
            receipt: {
              action: 'check',
              ref: resolved.ref,
              ...(resolved.dynamic ? { frameId: resolved.frameId } : {}),
              checked: typeof verified === 'boolean' ? verified : desired,
              ...res,
            },
            preferredFrame: resolved.element.frame,
          };
        });
      }

      case 'scroll': {
        const rawDx = step.deltaX ?? 0;
        const rawDy = step.deltaY ?? 0;
        const hasDeltas = rawDx !== 0 || rawDy !== 0;

        const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
        const preGuardPin = captureDocumentPin(resolved ? resolved.element.frame : tab.mainFrame);
        await guard(resolved ? { element: resolved.element } : undefined);
        resolved?.element.assertValid();
        assertDocumentPin(session, tab, preGuardPin);

        const stepBudget = nextWait;
        const onlyIntoView =
          step.to === 'intoView' ||
          (Boolean(resolved) &&
            !step.direction &&
            !hasDeltas &&
            step.amount === undefined &&
            step.to === undefined);
        if (onlyIntoView) {
          if (!resolved) throw new TypeError('scroll to="intoView" requires ref');
          await withBoundedInput('Scrolling into view', async () => {
            const activateWait = stepBudget();
            await bounded(tab.activate(), activateWait, 'Activating tab');
            assertDocumentPin(session, tab, preGuardPin, step.action);
            await resolved.element.scrollIntoView({
              ...stepBudget(),
              beforeDispatch: () => assertDocumentPin(session, tab, preGuardPin, step.action),
              onSent: captureBaselineNow,
            });
          });
          if (!baselineCaptured) {
            recordNoOpBaseline(
              batchState,
              'Preceding scroll step did not dispatch scroll commands',
            );
          }
          return {
            receipt: {
              action: 'scroll',
              scrolledTo: step.ref,
              scrolledIntoView: true,
            },
            preferredFrame: resolved.element.frame,
          };
        }

        const inspectContainer = (
          targetSession: Tab['session'],
          backendNodeId: number,
          frameId: string,
        ) =>
          inspectScrollContext(
            targetSession,
            { backendNodeId, frameId },
            { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
          )
            .then((res) => res.scrollContainer)
            .catch(() => undefined);

        let frame: Frame;
        let targetSession: Tab['session'];
        let waitFrameId: string;
        let scrollerNodeId: number | undefined;
        let opaqueHit = false;
        let before: ScrollMetrics | undefined;
        let readAfter: () => Promise<ScrollMetrics | undefined>;
        let dispatchWheel: (dx: number, dy: number) => Promise<unknown>;
        const baseReceipt: Record<string, unknown> = resolved
          ? { action: 'scroll', ref: step.ref }
          : { action: 'scroll' };
        const preferredFrame = resolved?.element.frame ?? tab.mainFrame;

        if (resolved) {
          const element = resolved.element;
          const wantY =
            step.direction === 'up' ||
            step.direction === 'down' ||
            step.to === 'top' ||
            step.to === 'bottom' ||
            (rawDy !== 0 && rawDx === 0);
          const wantX =
            step.direction === 'left' || step.direction === 'right' || (rawDx !== 0 && rawDy === 0);
          let ctx = await inspectScrollContext(
            element.session,
            { backendNodeId: element.backendNodeId, frameId: element.frame.id },
            { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
          );
          for (let hops = 0; hops < 8 && !ctx.scrollContainer.isDocument; hops++) {
            const sc = ctx.scrollContainer;
            const axisMismatch =
              (wantY && !wantX && !sc.canScrollY && sc.canScrollX) ||
              (wantX && !wantY && !sc.canScrollX && sc.canScrollY);
            if (!axisMismatch || sc.backendNodeId === undefined) break;
            ctx = await inspectScrollContext(
              element.session,
              { backendNodeId: sc.backendNodeId, frameId: ctx.frameId },
              { includeSelf: false, includeClosedShadow: true, ...stepBudget() },
            );
          }
          const clip = ctx.containerViewportClip;
          if (clip.width <= 0 || clip.height <= 0) {
            throw new ActionabilityError(
              'Scroll container is outside the viewport; scroll it into view first with browser_act({ steps: [{ action: "scroll", ref }] })',
            );
          }
          frame = element.frame;
          targetSession = element.session;
          waitFrameId = ctx.frameId;
          scrollerNodeId = ctx.scrollContainer.backendNodeId;
          before = ctx.scrollContainer;
          const targetNodeId = scrollerNodeId ?? element.backendNodeId;
          readAfter = () => inspectContainer(element.session, targetNodeId, ctx.frameId);
          dispatchWheel = async (dx, dy) => {
            const { sessionOffset, tabOffset } = await scrollClipOrigins(
              element.frame,
              ctx,
              stepBudget,
            );
            const candidates: Array<[number, number]> = [
              [0.5, 0.5],
              [0.25, 0.25],
              [0.75, 0.25],
              [0.25, 0.75],
              [0.75, 0.75],
            ];
            let anchor: { x: number; y: number } | undefined;
            for (const [rx, ry] of candidates) {
              const lx = clip.x + clip.width * rx;
              const ly = clip.y + clip.height * ry;
              const hit = await hitTestPoint(
                element.session,
                sessionOffset.x + lx,
                sessionOffset.y + ly,
                {
                  includeScrollContext: true,
                  includeClosedShadow: true,
                  ...stepBudget(),
                },
              );
              if (!hit || hit.opaqueHost || hit.wheelMutable || hit.frameId !== ctx.frameId)
                continue;
              if (
                scrollerNodeId !== undefined &&
                hit.scrollContext?.scrollContainer.backendNodeId !== scrollerNodeId
              )
                continue;
              const point = { x: tabOffset.x + lx, y: tabOffset.y + ly };
              if (!(await hitsFrameOwners(element.frame, point, stepBudget))) continue;
              anchor = point;
              break;
            }
            if (!anchor) {
              throw new ActionabilityError(
                'No unobstructed wheel anchor found inside the scroll container',
              );
            }
            return withBoundedInput('Scrolling container', async () => {
              const activateWait = stepBudget();
              await bounded(tab.activate(), activateWait, 'Activating tab');
              assertDocumentPin(session, tab, preGuardPin, step.action);
              await tab.mouse.move(anchor.x, anchor.y, {
                ...stepBudget(),
                guard: () => assertDocumentPin(session, tab, preGuardPin, step.action),
              });
              assertDocumentPin(session, tab, preGuardPin, step.action);
              return tab.mouse.wheel(dx, dy, {
                ...stepBudget(),
                onFirstDispatch: captureBaselineNow,
                guard: async (checkpoint) => {
                  if (checkpoint.type === 'wheel') {
                    element.assertValid();
                    if (!(await hitsFrameOwners(element.frame, checkpoint, stepBudget)))
                      throw new ActionabilityError('Frame was obscured before wheel dispatch');
                    assertDocumentPin(session, tab, preGuardPin, step.action);
                  } else if (checkpoint.type === 'step' && checkpoint.phase === 'before') {
                    element.assertValid();
                    assertDocumentPin(session, tab, preGuardPin, step.action);
                  }
                },
              });
            });
          };
        } else {
          const docBefore = await readDocumentScrollMetrics(tab, stepBudget());
          const probeX =
            step.x ??
            (tab.mouse.placed ? tab.mouse.position.x : (docBefore?.clientWidth ?? 800) / 2);
          const probeY =
            step.y ??
            (tab.mouse.placed ? tab.mouse.position.y : (docBefore?.clientHeight ?? 600) / 2);
          const hitBefore = await hitTestPoint(tab.session, probeX, probeY, {
            includeScrollContext: true,
            includeClosedShadow: true,
            ...stepBudget(),
          }).catch(() => undefined);
          const innerBefore =
            hitBefore?.scrollContext && !hitBefore.scrollContext.scrollContainer.isDocument
              ? hitBefore.scrollContext
              : undefined;
          frame = tab.mainFrame;
          targetSession = tab.session;
          waitFrameId = tab.mainFrame.id;
          opaqueHit = Boolean(hitBefore?.opaqueHost);
          scrollerNodeId = innerBefore?.scrollContainer.backendNodeId;
          before = innerBefore?.scrollContainer ?? docBefore;
          readAfter = () =>
            scrollerNodeId !== undefined
              ? inspectContainer(tab.session, scrollerNodeId, innerBefore!.frameId)
              : readDocumentScrollMetrics(tab, stepBudget());
          dispatchWheel = (dx, dy) =>
            withBoundedInput('Scrolling page', async () => {
              const activateWait = stepBudget();
              await bounded(tab.activate(), activateWait, 'Activating tab');
              assertDocumentPin(session, tab, preGuardPin, step.action);
              const moveGuard = () => assertDocumentPin(session, tab, preGuardPin, step.action);
              if (step.x !== undefined || step.y !== undefined)
                await tab.mouse.move(
                  step.x ?? tab.mouse.position.x,
                  step.y ?? tab.mouse.position.y,
                  { ...stepBudget(), guard: moveGuard },
                );
              else if (!tab.mouse.placed && innerBefore)
                await tab.mouse.move(probeX, probeY, { ...stepBudget(), guard: moveGuard });
              assertDocumentPin(session, tab, preGuardPin, step.action);
              return tab.mouse.wheel(dx, dy, {
                ...stepBudget(),
                onFirstDispatch: captureBaselineNow,
                guard: (checkpoint) => {
                  if (
                    checkpoint.type === 'wheel' ||
                    (checkpoint.type === 'step' && checkpoint.phase === 'before')
                  ) {
                    assertDocumentPin(session, tab, preGuardPin, step.action);
                  }
                },
              });
            });
        }

        const { dx, dy } = computeScrollDelta(step, before, !resolved);
        const runDomScroll = async () => {
          const beforeDomScroll = () => assertDocumentPin(session, tab, preGuardPin, step.action);
          beforeDomScroll();
          if (scrollerNodeId !== undefined) {
            const scrollerEl = new Element(frame, scrollerNodeId, frame.generation, targetSession);
            await scrollerEl.evaluate(
              (el, delta) => {
                el.scrollBy(delta.dx, delta.dy);
              },
              { dx, dy },
              {
                world: 'isolated',
                ...stepBudget(),
                beforeDispatch: beforeDomScroll,
                onSent: captureBaselineNow,
              },
            );
          } else {
            await frame.evaluate(
              `((dx, dy) => { (document.scrollingElement || document.documentElement || window).scrollBy(dx, dy); })(${dx}, ${dy})`,
              undefined,
              {
                world: 'isolated',
                ...stepBudget(),
                beforeDispatch: beforeDomScroll,
                onSent: captureBaselineNow,
              },
            );
          }
        };

        const finishScroll = (after: ScrollMetrics | undefined, input?: unknown) => ({
          receipt: {
            ...baseReceipt,
            ...(input !== undefined ? { input } : {}),
            ...(before && after ? scrollReceipt(before, after, dx, dy, opaqueHit) : {}),
          },
          ...(preferredFrame ? { preferredFrame } : {}),
        });

        if (dx === 0 && dy === 0) {
          recordNoOpBaseline(batchState, 'Preceding zero-delta scroll did not move viewport');
          return finishScroll(before);
        }
        if (tab.inputBehavior.policy.scroll === 'dom') {
          await runDomScroll();
          if (!baselineCaptured) {
            recordNoOpBaseline(
              batchState,
              'Preceding scroll step did not dispatch scroll commands',
            );
          }
          return finishScroll(before ? await readAfter() : undefined);
        }
        const input = await dispatchWheel(dx, dy);
        if (!baselineCaptured) {
          recordNoOpBaseline(batchState, 'Preceding scroll step did not dispatch wheel events');
        }
        if (!before) return finishScroll(undefined, input);
        const waitCommitFrame = async () => {
          try {
            const frameWait = stepBudget();
            await waitForFrame(targetSession, {
              frameId: waitFrameId,
              timeout: Math.min(250, frameWait.timeout ?? 250),
              signal: frameWait.signal,
            }).catch(() => {});
          } catch {}
        };
        await waitCommitFrame();
        let after = await readAfter();
        if (
          after &&
          after.scrollTop === before.scrollTop &&
          after.scrollLeft === before.scrollLeft
        ) {
          await waitCommitFrame();
          after = await readAfter();
        }
        return finishScroll(after, input);
      }

      case 'upload': {
        const resolved = await resolveRefWithCandidates(step.ref);
        const paths = await bounded(
          session.uploadPaths(step.files),
          nextWait(),
          'Resolving upload files',
        );
        const pins =
          resolved.element.frame !== tab.mainFrame
            ? [resolved.pin, resolved.mainPin]
            : [resolved.pin];
        await guard({ element: resolved.element });
        verifyPostGuardTarget(resolved);
        return withRefDiag(resolved, async () => {
          const uploadWait = pinnedInputWait(...pins);
          await bounded(resolved.element.upload(paths, uploadWait), uploadWait, 'Uploading files');
          return {
            receipt: {
              action: 'upload',
              ref: step.ref,
              uploaded: paths.length,
            },
            preferredFrame: resolved.element.frame,
          };
        });
      }

      case 'dialog': {
        const current = session.dialog(tab.id);
        await guard({ dialog: current });
        // Re-verify dialog object identity after async beforeAction approval so a replaced, closed,
        // or newly popped unapproved dialog is never handled under stale approval.
        if (session.dialog(tab.id) !== current) {
          throw new ActionabilityError(
            current
              ? 'Active JavaScript dialog changed or closed while awaiting approval'
              : 'A new JavaScript dialog opened while awaiting approval',
          );
        }
        const dialogWait = nextWait();
        dialogWait.signal?.throwIfAborted();
        await tab.handleDialog(
          step.accept,
          step.promptText,
          withSentHook(dialogWait, captureBaselineNow),
        );
        session.clearHandledDialog(tab.id, current);
        return {
          receipt: {
            action: 'dialog',
            handled: true,
            accepted: step.accept,
            handledDialog: current,
          },
        };
      }

      case 'wait': {
        await guard();
        if (!preparedWait) {
          throw new Error(`Missing prepared wait step at index ${batch?.stepIndex ?? 0}`);
        }
        const normalized = preparedWait;
        const waitSlice = nextWait();
        const waited = await executeNormalizedWaitStep(
          session,
          tab,
          normalized,
          { timeout: waitSlice.timeout ?? 10_000, signal: waitSlice.signal ?? signal },
          batchState,
        );
        if (normalized.kind === 'delay') {
          return { receipt: { action: 'wait', ...waited } };
        }
        let preferredFrame: Frame = tab.mainFrame;
        const matchedFrameId =
          (waited.element as { frameId?: string } | undefined)?.frameId ??
          (typeof waited.frameId === 'string' ? waited.frameId : undefined) ??
          step.frameId;
        if (matchedFrameId) {
          try {
            const f = session.frame(tab.id, matchedFrameId);
            if (!f.detached) preferredFrame = f;
          } catch {}
        } else if (step.ref) {
          try {
            const f = session.lookupRef(tab.id, step.ref).element.frame;
            if (!f.detached) preferredFrame = f;
          } catch {}
        }
        return {
          receipt: { action: 'wait', ...waited },
          preferredFrame,
        };
      }
    }
  };

  try {
    return await runStep();
  } catch (error) {
    // Any step that has already dispatched a potentially side-effecting CDP command (e.g. select
    // mutation RPC, file upload, modifier keyDown, mouse/keyboard packet) must never report
    // retryable: true on failure.
    if (ledger.stepDispatched) {
      if (error instanceof EnrichedStepError) {
        throw new EnrichedStepError(error.inner, {
          dispatch: 'sent',
          ...error.extra,
          retryable: false,
        });
      }
      throw new EnrichedStepError(error, ledger.errorFields());
    }
    throw error;
  }
}
