import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Frame } from '../page/frames.ts';
import { waitForFrame } from '../page/wait-for-frame.ts';
import type { Tab } from '../page/tab.ts';
import { Element } from '../dom/element.ts';
import { query, type Selector } from '../dom/query.ts';
import {
  checkRefState,
  finishClickEffectProbe,
  hasVisibleTextInTree,
  startClickEffectProbe,
  type ClickEffectSnapshot,
} from '../dom/browser-runtime.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { ActionabilityError, StealthCdpError, StaleElementError, TimeoutError } from '../errors.ts';
import { isContextGone, isFrameGone, isNodeGone } from '../protocol/errors.ts';
import { InputActionError, validateKeyDelay } from '../input/behavior.ts';
import { keyDefinition, parseChord } from '../input/input.ts';
import {
  bounded,
  budget,
  delay,
  matchGlob,
  normalizeText,
  poll,
  type WaitOptions,
} from '../utils.ts';
import { hitsFrameOwners, scrollClipOrigins } from './snapshot.ts';
import type {
  ActFinalizeContext,
  BrowserActionContext,
  BrowserMcpSession,
  ElementDescription,
  ObstructionDiagnostic,
  RefMeta,
} from './session.ts';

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

export class EnrichedStepError extends Error {
  readonly inner: unknown;
  readonly extra: Record<string, unknown>;
  constructor(inner: unknown, extra: Record<string, unknown>) {
    super(inner instanceof Error ? inner.message : String(inner), { cause: inner });
    this.inner = inner;
    this.extra = extra;
  }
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

/** Linear non-backtracking `*` glob match, or plain substring match when no `*` is given. */
export function urlPatternMatches(pattern: string, actual: string): boolean {
  return matchGlob(pattern, actual, false);
}

const numberPair = (item: z.ZodNumber) =>
  z.array(item).min(2).max(2) as unknown as z.ZodType<[number, number]>;

export const frameIdSchema = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('Omit for main frame; use a frameId such as "f2" for iframes');
export const refSchema = z
  .string()
  .regex(/^e\d{1,9}$/)
  .describe('Element ref such as "e12" from a previous observation');
export const modifierKeySchema = z.enum(['Alt', 'Control', 'Meta', 'Shift']);
export const modifiersSchema = z.array(modifierKeySchema).max(4).optional();
export const delayPairSchema = numberPair(z.number().min(0).max(3000));
export const fillDelayPairSchema = numberPair(z.number().min(0).max(10_000));
export const stepsPairSchema = numberPair(z.number().int().min(1).max(120));
export const endpointSchema = z.union([
  refSchema,
  z.strictObject({ ref: refSchema }),
  z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
]);
export const cadenceSchema = z.enum(['instant', 'chunked']);

export const locatorFields = {
  css: z.string().min(1).max(2000).optional(),
  xpath: z.string().min(1).max(2000).optional(),
  role: z.string().min(1).max(100).optional(),
  name: z.string().max(1000).optional(),
  exact: z.boolean().optional(),
};

export const waitConditionFields = {
  frameId: frameIdSchema,
  ms: z.number().int().min(1).max(30_000).optional(),
  ...locatorFields,
  ref: refSchema.optional(),
  state: z.enum(['attached', 'visible', 'enabled', 'hidden', 'detached']).optional(),
  visible: z.boolean().optional(),
  text: z.string().min(1).max(1000).optional(),
  textGone: z.string().min(1).max(1000).optional(),
  url: z.string().min(1).max(8192).optional(),
  loadState: z
    .enum(['interactive', 'complete', 'domcontentloaded', 'load', 'networkidle'])
    .optional(),
};

export const waitConditionSchema = z.strictObject(waitConditionFields);
export type WaitConditionArgs = z.infer<typeof waitConditionSchema>;

export const singleStepSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('click'),
    ref: refSchema,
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
  z.strictObject({
    action: z.literal('fill'),
    ref: refSchema,
    text: z.string().max(100_000),
    clearStrategy: z.enum(['auto', 'dom', 'shortcut']).optional(),
    cadence: cadenceSchema.optional(),
    submit: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('type'),
    ref: refSchema.optional(),
    text: z.string().max(100_000),
    replace: z.boolean().optional(),
    clearStrategy: z.enum(['auto', 'dom', 'shortcut']).optional(),
    keyDelay: delayPairSchema.optional(),
    submit: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('press_key'),
    key: z.string().min(1).max(100),
    repeat: z.number().int().min(1).max(20).optional(),
  }),
  z.strictObject({
    action: z.literal('select'),
    ref: refSchema,
    values: z.array(z.string().max(1000)).min(1).max(50),
  }),
  z.strictObject({
    action: z.literal('check'),
    ref: refSchema,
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
  z.strictObject({
    action: z.literal('upload'),
    ref: refSchema,
    files: z.array(z.string().min(1).max(500)).min(1).max(20),
  }),
  z.strictObject({
    action: z.literal('dialog'),
    accept: z.boolean(),
    promptText: z.string().max(10_000).optional(),
  }),
  z.strictObject({
    action: z.literal('wait'),
    ...waitConditionFields,
  }),
]);

export type ExecutableStep = z.infer<typeof singleStepSchema>;

/** Validates static wait-condition arguments before executing any poll or delay. */
export function validateWaitCondition(args: WaitConditionArgs, label = 'wait'): void {
  if (args.visible !== undefined && args.state !== undefined) {
    throw new TypeError('Give either "state" or "visible", not both');
  }
  const hasCondition =
    args.ms !== undefined ||
    args.css !== undefined ||
    args.xpath !== undefined ||
    args.role !== undefined ||
    args.ref !== undefined ||
    args.text !== undefined ||
    args.textGone !== undefined ||
    args.url !== undefined ||
    args.loadState !== undefined;
  if (!hasCondition) {
    throw new TypeError(
      `${label} requires at least one condition: ms, css, xpath, role, ref, text, textGone, url, or loadState`,
    );
  }
  const locatorCount = [
    args.css !== undefined,
    args.xpath !== undefined,
    args.role !== undefined,
  ].filter(Boolean).length;
  if (locatorCount > 1) {
    throw new TypeError('Provide only one of css, xpath, or role');
  }
  if (args.ref !== undefined && locatorCount > 0) {
    throw new TypeError('Give either "ref" or a selector ("css"/"xpath"/"role"), not both');
  }
  if (args.name !== undefined && args.role === undefined) {
    throw new TypeError('"name" applies only with "role"');
  }
  if (args.exact !== undefined && args.role === undefined) {
    throw new TypeError('"exact" applies only with "role" in wait');
  }
  if (
    (args.state !== undefined || args.visible !== undefined) &&
    args.ref === undefined &&
    locatorCount === 0
  ) {
    throw new TypeError('"state"/"visible" requires "ref" or a selector ("css"/"xpath"/"role")');
  }
}

/** Validates static step parameters before any input event is dispatched in a batch. */
export function validateInteractionStep(step: ExecutableStep): void {
  switch (step.action) {
    case 'hover': {
      const hasCoords = step.x !== undefined || step.y !== undefined;
      if (step.ref !== undefined && hasCoords) {
        throw new TypeError('Give either "ref" or coordinates ("x"/"y"), not both');
      }
      if (step.ref === undefined && (step.x === undefined || step.y === undefined)) {
        throw new TypeError('hover requires either ref or both x and y coordinates');
      }
      return;
    }
    case 'type': {
      if (step.replace && !step.ref) {
        throw new TypeError('type action with replace: true requires ref');
      }
      if (step.keyDelay !== undefined) validateKeyDelay(step.keyDelay);
      return;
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
      return;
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
      if (step.pages !== undefined && !step.direction) {
        throw new TypeError('"pages" requires "direction"');
      }
      if (step.to === 'intoView' && !step.ref) {
        throw new TypeError('scroll to="intoView" requires ref');
      }
      return;
    }
    case 'wait': {
      validateWaitCondition(step, 'wait step');
      return;
    }
    default:
      return;
  }
}

/** Normalizes flat locator arguments into a `Selector`. Pass `includeText = true` for `find`. */
export function resolveSelector(
  args: Pick<WaitConditionArgs, 'css' | 'xpath' | 'role' | 'name' | 'exact'> & {
    text?: string;
  },
  includeText = false,
): Selector | undefined {
  if (args.css !== undefined) return { css: args.css };
  if (args.xpath !== undefined) return { xpath: args.xpath };
  if (includeText && args.text !== undefined) {
    return { text: args.text, ...(args.exact !== undefined ? { exact: args.exact } : {}) };
  }
  if (args.role !== undefined) {
    return {
      role: args.role,
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.exact !== undefined ? { exact: args.exact } : {}),
    };
  }
  return undefined;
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

/**
 * Shared wait-condition evaluator for both `browser_wait` and `browser_act` `wait` steps.
 * Pierces open AND closed Shadow DOM for `text` / `textGone` using `session.worldPool`,
 * and interrupts immediately when a JavaScript dialog opens.
 */
export async function executeWaitCondition(
  session: BrowserMcpSession,
  tab: Tab,
  args: WaitConditionArgs,
  waitOptions: { timeout: number; signal: AbortSignal },
): Promise<Record<string, unknown>> {
  validateWaitCondition(args);
  const displayTabId = session.tabAlias(tab.id);
  const openDialog = session.dialog(tab.id);
  if (openDialog) {
    return {
      matched: false,
      interruptedByDialog: true,
      tabId: displayTabId,
      url: tab.url,
      dialog: openDialog,
    };
  }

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
  const waitSignal = AbortSignal.any([waitOptions.signal, dialogAbort.signal]);
  const step = budget({ timeout: waitOptions.timeout, signal: waitSignal }, 'Wait');

  try {
    if (args.ms !== undefined) {
      const waitStep = step();
      const budgetMs = waitStep.timeout;
      if (budgetMs !== undefined && args.ms > budgetMs) {
        await delay(budgetMs, waitStep.signal);
        throw new TimeoutError(`Timed out waiting ${args.ms}ms after ${budgetMs}ms`);
      }
      await delay(args.ms, waitStep.signal);
    }

    const resolveFrame = async (): Promise<Frame> => {
      if (!args.frameId) return tab.mainFrame;
      const raw = session.resolveFrameId(args.frameId);
      const existing = tab.frames.find((f) => f.id === raw && !f.detached);
      if (existing) return existing;
      return poll(
        async () =>
          tab.frames.find((f) => !f.detached && (f.id === raw || f.name === args.frameId)),
        step(),
        `frame ${args.frameId}`,
      );
    };

    const out: Record<string, unknown> = { matched: true, tabId: displayTabId, url: tab.url };
    let matchedUrlOverride: string | undefined;

    if (args.url !== undefined) {
      const matchedUrl = await poll(
        async () => {
          if (tab.closed) throw new StealthCdpError('Tab closed while waiting for URL');
          const current = args.frameId ? (await resolveFrame()).url : tab.url;
          return urlPatternMatches(args.url!, current) ? current : undefined;
        },
        step(),
        `URL matching ${JSON.stringify(args.url)}`,
      );
      matchedUrlOverride = matchedUrl;
      out.url = matchedUrl;
    }

    if (args.loadState !== undefined) {
      const frame = await resolveFrame();
      const wanted = args.loadState;
      if (wanted !== 'networkidle') {
        await frame.waitForLoadState(wanted, step());
      } else {
        await frame.waitForLoadState('load', step());
        if (frame.networkIdleLoader !== frame.loaderId) {
          await new Promise<void>((resolve, reject) => {
            const stepWait = step();
            const stop = () => {
              clearTimeout(timer);
              off();
              offClose();
              offFrames();
              stepWait.signal?.removeEventListener('abort', onAbort);
            };
            const onAbort = () => {
              stop();
              reject(stepWait.signal!.reason ?? new Error('Aborted'));
            };
            const off = frame.session.on('Page.lifecycleEvent', (event) => {
              if (
                event.frameId === frame.id &&
                event.name === 'networkIdle' &&
                (!frame.loaderId || event.loaderId === frame.loaderId)
              ) {
                stop();
                resolve();
              }
            });
            const offClose = frame.session.disconnected.on((error) => {
              stop();
              reject(error);
            });
            const offFrames = tab.framesManager.changes.on(() => {
              if (frame.detached) {
                stop();
                reject(
                  new StaleElementError(
                    'Frame detached while waiting for loadState "networkidle"',
                    {
                      reason: 'frame-detached',
                    },
                  ),
                );
              }
            });
            if (frame.detached) {
              stop();
              reject(
                new StaleElementError('Frame detached while waiting for loadState "networkidle"', {
                  reason: 'frame-detached',
                }),
              );
              return;
            }
            const timer = setTimeout(() => {
              stop();
              reject(new TimeoutError('Timed out waiting for loadState "networkidle"'));
            }, stepWait.timeout ?? waitOptions.timeout);
            if (stepWait.signal) {
              stepWait.signal.addEventListener('abort', onAbort, { once: true });
              if (stepWait.signal.aborted) onAbort();
            }
          });
        }
      }
      out.loadState = wanted;
    }

    const resolvedSelector = resolveSelector(args);

    if (args.ref !== undefined) {
      const { element } = session.lookupRef(tab.id, args.ref);
      const rawFrameId = args.frameId ? session.resolveFrameId(args.frameId) : undefined;
      if (rawFrameId && element.frame.id !== rawFrameId) {
        throw new StaleElementError('ref belongs to a different frame');
      }
      const desiredState = args.state ?? (args.visible === false ? 'attached' : 'visible');
      const isElementGone = () =>
        element.frame.detached ||
        element.session.closed ||
        element.frame.generation !== element.generation ||
        element.frame.session !== element.session;

      if (desiredState === 'detached' || desiredState === 'hidden') {
        if (!isElementGone()) {
          await poll(
            async (pollStep) => {
              if (isElementGone()) return true;
              try {
                const ok = await element.evaluate(checkRefState, desiredState, {
                  world: 'isolated',
                  ...pollStep,
                });
                return ok ? true : undefined;
              } catch (error) {
                if (
                  error instanceof StaleElementError ||
                  isNodeGone(error) ||
                  isContextGone(error)
                ) {
                  return true;
                }
                throw error;
              }
            },
            step(),
            `ref ${args.ref} to become ${desiredState}`,
          );
        }
        out.ref = args.ref;
        out.state = desiredState;
        out.frameId = session.frameAlias(element.frame.id);
      } else {
        element.assertValid();
        await poll(
          async (pollStep) => {
            const ok = await element.evaluate(checkRefState, desiredState, {
              world: 'isolated',
              ...pollStep,
            });
            return ok ? true : undefined;
          },
          step(),
          `ref ${args.ref} to become ${desiredState}`,
        );
        const desc = await session.describe(element, step());
        out.element = desc;
        out.ref = args.ref;
        out.state = desiredState;
      }
    } else if (resolvedSelector !== undefined) {
      const desiredState = args.state ?? (args.visible ? 'visible' : 'attached');
      const isRole = typeof resolvedSelector === 'object' && 'role' in resolvedSelector;
      const visibilityFilter =
        desiredState === 'attached' || desiredState === 'detached'
          ? undefined
          : { visible: true, enabled: desiredState === 'enabled' ? true : undefined };
      let matchedElement: Element | undefined;
      let matchedAx: { role: string; name: string } | undefined;
      await poll(
        async (pollStep) => {
          try {
            const frame = await resolveFrame();
            if (isRole) {
              const matches = await session.findByRole(frame, resolvedSelector, pollStep, {
                limit: 1,
                ...visibilityFilter,
              });
              if (desiredState === 'detached' || desiredState === 'hidden') {
                return matches.length === 0 ? true : undefined;
              }
              if (!matches.length) return undefined;
              const first = matches[0]!;
              matchedElement = first.element;
              matchedAx = { role: first.role, name: first.name };
              return true;
            }
            const elements = await query(
              frame,
              resolvedSelector as Exclude<Selector, { role: string }>,
              { limit: 1, ...pollStep },
              undefined,
              visibilityFilter,
            );
            if (desiredState === 'detached' || desiredState === 'hidden') {
              return elements.length === 0 ? true : undefined;
            }
            if (!elements.length) return undefined;
            matchedElement = elements[0]!;
            matchedAx = undefined;
            return true;
          } catch (error) {
            if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
              return undefined;
            throw error;
          }
        },
        step(),
        `selector ${JSON.stringify(resolvedSelector)} (${desiredState})`,
      );
      out.state = desiredState;
      if (matchedElement) {
        const desc = await session.describe(matchedElement, step(), matchedAx);
        out.element = desc;
      }
    }

    const checkVisibleText = async (needle: string, pollStep: WaitOptions): Promise<boolean> => {
      const frame = await resolveFrame();
      if (!normalizeText(needle)) return false;
      const fast = await frame.evaluate<boolean>(
        `(${hasVisibleTextInTree.toString()})(null, ${JSON.stringify(needle)})`,
        undefined,
        { world: 'isolated', ...pollStep },
      );
      if (fast) return true;
      return session
        .worldPoolFor(frame.session)
        .world(frame.id)
        .withClosedShadowRoots(hasVisibleTextInTree, needle, pollStep)
        .catch(() => false);
    };

    const waitForText = (needle: string, expectPresent: boolean) =>
      poll(
        async (pollStep) => {
          try {
            return (await checkVisibleText(needle, pollStep)) === expectPresent ? true : undefined;
          } catch (error) {
            if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
              return undefined;
            throw error;
          }
        },
        step(),
        expectPresent
          ? `visible text ${JSON.stringify(needle)}`
          : `text ${JSON.stringify(needle)} to disappear`,
      );

    if (args.text !== undefined) {
      await waitForText(args.text, true);
      out.text = args.text;
    }

    if (args.textGone !== undefined) {
      await waitForText(args.textGone, false);
      out.textGone = args.textGone;
    }

    out.url = matchedUrlOverride ?? tab.url;
    return out;
  } catch (error) {
    if (!waitOptions.signal.aborted && (openedDialog || dialogAbort.signal.aborted)) {
      return {
        matched: false,
        interruptedByDialog: true,
        tabId: displayTabId,
        url: tab.url,
        dialog: openedDialog ?? session.dialog(tab.id),
      };
    }
    throw error;
  } finally {
    offDialog();
  }
}

async function withModifiers<T>(
  tab: Tab,
  modifiers: ReadonlyArray<'Alt' | 'Control' | 'Meta' | 'Shift'> | undefined,
  waitOptions: WaitOptions,
  work: () => Promise<T>,
): Promise<T> {
  if (!modifiers?.length) return work();
  const unique = [...new Set(modifiers)];
  const held: string[] = [];
  let workDone = false;
  try {
    await tab.activate();
    for (const mod of unique) {
      await tab.keyboard.down(mod, waitOptions);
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
 * capturing post-write control values, and attaching obstruction / stale-ref candidate diagnostics.
 */
export async function executeInteractionStep(options: {
  session: BrowserMcpSession;
  tab: Tab;
  step: ExecutableStep;
  timeout?: number;
  signal: AbortSignal;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
  registerFinalize?: (fn: (ctx: ActFinalizeContext) => Promise<void>) => void;
  batch?: { stepIndex: number; totalSteps: number };
}): Promise<{ receipt: Record<string, unknown>; preferredFrame?: Frame }> {
  const { session, tab, step, timeout, signal, guardAction, registerFinalize, batch } = options;
  const displayTabId = session.tabAlias(tab.id);
  const wait: WaitOptions = { timeout, signal };

  const guard = (extra?: Partial<Pick<BrowserActionContext, 'element' | 'toElement' | 'dialog'>>) =>
    guardAction({
      action: step.action,
      tabId: displayTabId,
      tab,
      ...extra,
      args: step,
      ...(batch ? { batch } : {}),
      signal,
    });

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
    fillRef?: string;
  }): Promise<{ receipt: Record<string, unknown>; preferredFrame?: Frame }> => {
    const { baseReceipt, mainGenBefore, element, frameGenBefore, submit, fillRef } = edit;
    let interrupted = interruptionReason(mainGenBefore, element?.frame, frameGenBefore);
    let value: unknown = null;
    let valueReadOk = false;
    if (element && !interrupted) {
      value = await element
        .readPostEditControlValue({ timeout: 1000, signal })
        .then((v) => {
          valueReadOk = true;
          return v;
        })
        .catch(() => null);
      interrupted = interruptionReason(mainGenBefore, element.frame, frameGenBefore);
    }
    const stillSameDoc = !interrupted;
    const valueOmitted =
      element && stillSameDoc && valueReadOk && value === null && element.lastEditableWasProxy
        ? 'proxy-textarea'
        : undefined;
    if (submit && stillSameDoc) {
      try {
        await tab.keyboard.press('Enter', wait);
      } catch (error) {
        const enterNotSent = error instanceof InputActionError && !inputWasSent(error);
        throw new EnrichedStepError(error, {
          retryable: false,
          textWritten: true,
          submitted: enterNotSent ? false : 'unknown',
          ...(element ? (value !== null ? { value } : valueOmitted ? { valueOmitted } : {}) : {}),
        });
      }
    }
    return {
      receipt: {
        ...baseReceipt,
        ...(fillRef !== undefined
          ? { filled: submit && !stillSameDoc ? true : fillRef, ref: fillRef }
          : {}),
        ...(element
          ? stillSameDoc && value !== null
            ? { value }
            : valueOmitted
              ? { valueOmitted }
              : {}
          : {}),
        ...(submit ? (stillSameDoc ? { submitted: true } : { interruptedBy: interrupted }) : {}),
      },
      ...(element ? { preferredFrame: element.frame } : {}),
    };
  };

  const resolveRefWithCandidates = async (
    ref: string,
  ): Promise<{ element: Element; meta?: RefMeta }> => {
    const meta = session.refMeta(ref);
    return withRefDiag({ meta }, async () => ({ element: session.element(tab.id, ref), meta }));
  };

  switch (step.action) {
    case 'click': {
      const resolved = await resolveRefWithCandidates(step.ref);
      await guard({ element: resolved.element });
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
            .evaluate(finishClickEffectProbe, probeId, { world: 'isolated', timeout: 500, signal })
            .catch(() => null);
        };
        if (probeId) {
          probeArmed =
            (await resolved.element
              .evaluate(
                startClickEffectProbe,
                { id: probeId, ttlMs: (timeout ?? 10_000) + 2_000 },
                { world: 'isolated', timeout: 500, signal },
              )
              .catch(() => false)) === true;
        }
        let point;
        try {
          point = await withModifiers(tab, step.modifiers, wait, () =>
            resolved.element.click({
              button: step.button ?? 'left',
              clickCount: step.clickCount ?? 1,
              ...wait,
            }),
          );
        } catch (error) {
          await disarmProbe();
          throw error;
        }
        const receipt: Record<string, unknown> = { action: 'click', clicked: step.ref, point };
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
      await guard();
      await tab.activate();
      await withModifiers(tab, step.modifiers, wait, () =>
        tab.mouse.click(step.x, step.y, {
          button: step.button ?? 'left',
          clickCount: step.clickCount ?? 1,
          ...wait,
        }),
      );
      return {
        receipt: { action: 'click_at', point: { x: step.x, y: step.y } },
        preferredFrame: tab.mainFrame,
      };
    }

    case 'hover': {
      validateInteractionStep(step);
      if (step.ref !== undefined) {
        const resolved = await resolveRefWithCandidates(step.ref);
        await guard({ element: resolved.element });
        return withRefDiag(resolved, async () => {
          const point = await resolved.element.hover(wait);
          return {
            receipt: { action: 'hover', ref: step.ref, point },
            preferredFrame: resolved.element.frame,
          };
        });
      }
      await guard();
      await tab.activate();
      await tab.mouse.move(step.x!, step.y!, wait);
      return {
        receipt: { action: 'hover', point: { x: step.x!, y: step.y! } },
        preferredFrame: tab.mainFrame,
      };
    }

    case 'drag': {
      const fromRef =
        typeof step.from === 'string' ? step.from : 'ref' in step.from ? step.from.ref : undefined;
      const toRef =
        typeof step.to === 'string' ? step.to : 'ref' in step.to ? step.to.ref : undefined;
      const fromResolved = fromRef ? await resolveRefWithCandidates(fromRef) : undefined;
      const toResolved = toRef ? await resolveRefWithCandidates(toRef) : undefined;
      await guard({
        ...(fromResolved ? { element: fromResolved.element } : {}),
        ...(toResolved ? { toElement: toResolved.element } : {}),
      });
      return withRefDiag(fromResolved, async () => {
        if (fromResolved) {
          const target = toResolved ? toResolved.element : (step.to as { x: number; y: number });
          const dragged = await fromResolved.element.dragTo(target, {
            mode: step.mode ?? 'auto',
            steps: step.steps,
            ...wait,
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
          ? await toResolved.element.clickablePoint(wait)
          : (step.to as { x: number; y: number });
        await tab.activate();
        await tab.mouse.drag(fromPt, toPt, step.steps, wait);
        return {
          receipt: { action: 'drag', from: fromPt, to: toPt, html5: false },
          preferredFrame: toResolved?.element.frame ?? tab.mainFrame,
        };
      });
    }

    case 'fill': {
      const resolved = await resolveRefWithCandidates(step.ref);
      const frameGenBefore = resolved.element.frame.generation;
      const mainGenBefore = tab.mainFrame.generation;
      await guard({ element: resolved.element });
      return withRefDiag(resolved, async () => {
        await resolved.element.fill(step.text, {
          ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
          ...(step.cadence ? { cadence: step.cadence } : {}),
          ...wait,
        });
        return finishTextEdit({
          baseReceipt: { action: 'fill' },
          fillRef: step.ref,
          element: resolved.element,
          frameGenBefore,
          mainGenBefore,
          submit: step.submit,
        });
      });
    }

    case 'type': {
      validateInteractionStep(step);
      const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
      const frameGenBefore = resolved?.element.frame.generation;
      const mainGenBefore = tab.mainFrame.generation;
      await guard(resolved ? { element: resolved.element } : undefined);
      return withRefDiag(resolved, async () => {
        if (resolved) {
          const input = await resolved.element.type(step.text, {
            replace: step.replace,
            ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
            ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
            ...wait,
          });
          return finishTextEdit({
            baseReceipt: { action: 'type', typed: true, ref: step.ref, input },
            element: resolved.element,
            frameGenBefore,
            mainGenBefore,
            submit: step.submit,
          });
        }
        await tab.activate();
        await tab.keyboard.type(step.text, {
          ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
          ...wait,
        });
        return finishTextEdit({
          baseReceipt: { action: 'type', typed: true },
          mainGenBefore,
          submit: step.submit,
        });
      });
    }

    case 'press_key': {
      await guard();
      await tab.activate();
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
          await tab.keyboard.press(step.key, wait);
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
    }

    case 'select': {
      const resolved = await resolveRefWithCandidates(step.ref);
      await guard({ element: resolved.element });
      return withRefDiag(resolved, async () => {
        const selected = await resolved.element.select(step.values, wait);
        return {
          receipt: { action: 'select', ref: step.ref, values: selected },
          preferredFrame: resolved.element.frame,
        };
      });
    }

    case 'check': {
      const resolved = await resolveRefWithCandidates(step.ref);
      const desired = step.checked ?? true;
      await guard({ element: resolved.element });
      return withRefDiag(resolved, async () => {
        const res = await resolved.element.setChecked(desired, wait);
        const verified = await resolved.element
          .readControlValue({ timeout: 1000, signal })
          .catch(() => null);
        return {
          receipt: {
            action: 'check',
            ref: step.ref,
            checked: typeof verified === 'boolean' ? verified : desired,
            ...res,
          },
          preferredFrame: resolved.element.frame,
        };
      });
    }

    case 'scroll': {
      validateInteractionStep(step);
      const rawDx = step.deltaX ?? 0;
      const rawDy = step.deltaY ?? 0;
      const hasDeltas = rawDx !== 0 || rawDy !== 0;

      const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
      await guard(resolved ? { element: resolved.element } : undefined);

      const stepBudget = budget(wait, 'Scroll');
      const onlyIntoView =
        step.to === 'intoView' ||
        (Boolean(resolved) &&
          !step.direction &&
          !hasDeltas &&
          step.amount === undefined &&
          step.to === undefined);
      if (onlyIntoView) {
        if (!resolved) throw new TypeError('scroll to="intoView" requires ref');
        await tab.withInput(async () => {
          const activateWait = stepBudget();
          await bounded(tab.activate(), activateWait, 'Activating tab');
          await resolved.element.scrollIntoView(stepBudget());
        });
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
            if (!hit || hit.opaqueHost || hit.wheelMutable || hit.frameId !== ctx.frameId) continue;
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
          return tab.withInput(async () => {
            const activateWait = stepBudget();
            await bounded(tab.activate(), activateWait, 'Activating tab');
            await tab.mouse.move(anchor.x, anchor.y, stepBudget());
            return tab.mouse.wheel(dx, dy, {
              ...stepBudget(),
              guard: async (checkpoint) => {
                if (checkpoint.type !== 'wheel') return;
                element.assertValid();
                if (!(await hitsFrameOwners(element.frame, checkpoint, stepBudget)))
                  throw new ActionabilityError('Frame was obscured before wheel dispatch');
              },
            });
          });
        };
      } else {
        const docBefore = await readDocumentScrollMetrics(tab, stepBudget());
        const probeX =
          step.x ?? (tab.mouse.placed ? tab.mouse.position.x : (docBefore?.clientWidth ?? 800) / 2);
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
          tab.withInput(async () => {
            const activateWait = stepBudget();
            await bounded(tab.activate(), activateWait, 'Activating tab');
            if (step.x !== undefined || step.y !== undefined)
              await tab.mouse.move(
                step.x ?? tab.mouse.position.x,
                step.y ?? tab.mouse.position.y,
                stepBudget(),
              );
            else if (!tab.mouse.placed && innerBefore)
              await tab.mouse.move(probeX, probeY, stepBudget());
            return tab.mouse.wheel(dx, dy, stepBudget());
          });
      }

      const { dx, dy } = computeScrollDelta(step, before, !resolved);
      const runDomScroll = async () => {
        if (scrollerNodeId !== undefined) {
          const scrollerEl = new Element(frame, scrollerNodeId, frame.generation, targetSession);
          await scrollerEl.evaluate(
            (el, delta) => {
              el.scrollBy(delta.dx, delta.dy);
            },
            { dx, dy },
            { world: 'isolated', ...stepBudget() },
          );
        } else {
          await frame.evaluate(
            `((dx, dy) => { (document.scrollingElement || document.documentElement || window).scrollBy(dx, dy); })(${dx}, ${dy})`,
            undefined,
            { world: 'isolated', ...stepBudget() },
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

      if (tab.inputBehavior.policy.scroll === 'dom') {
        await runDomScroll();
        return finishScroll(before ? await readAfter() : undefined);
      }
      const input = await dispatchWheel(dx, dy);
      if (!before) return finishScroll(undefined, input);
      await waitForFrame(targetSession, {
        frameId: waitFrameId,
        timeout: Math.min(250, stepBudget().timeout ?? 250),
        signal: stepBudget().signal,
      }).catch(() => {});
      return finishScroll(await readAfter(), input);
    }

    case 'upload': {
      const resolved = await resolveRefWithCandidates(step.ref);
      const paths = await bounded(session.uploadPaths(step.files), wait, 'Resolving upload files');
      await guard({ element: resolved.element });
      return withRefDiag(resolved, async () => {
        await bounded(resolved.element.upload(paths, wait), wait, 'Uploading files');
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
      await tab.handleDialog(step.accept, step.promptText, wait);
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
      const waited = await executeWaitCondition(session, tab, step, {
        timeout: timeout ?? 10_000,
        signal,
      });
      const isPureDelay =
        step.ms !== undefined &&
        !step.frameId &&
        !step.ref &&
        !step.css &&
        !step.xpath &&
        !step.role &&
        !step.text &&
        !step.textGone &&
        !step.url &&
        !step.loadState;
      if (isPureDelay) {
        return { receipt: { action: 'wait', ...waited } };
      }
      let preferredFrame: Frame = tab.mainFrame;
      const matchedFrameId =
        (waited.element as { frameId?: string } | undefined)?.frameId ?? step.frameId;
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
}
