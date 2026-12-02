import type { Frame, LoadState } from '../page/frames.ts';
import { waitForFrame } from '../page/wait-for-frame.ts';
import type { Tab } from '../page/tab.ts';
import {
  batchProbeFilterChunks,
  Element,
  type ClearStrategy,
  type DragMode,
  type FillCadence,
} from '../dom/element.ts';
import { query, type Selector } from '../dom/query.ts';
import {
  hasVisibleTextInTree,
  isElementEnabled,
  isElementVisible,
} from '../dom/browser-runtime.ts';
import { hitTestPoint, inspectScrollContext } from '../dom/hit-test.ts';
import { ActionabilityError, StealthCdpError, StaleElementError, TimeoutError } from '../errors.ts';
import { isContextGone, isFrameGone, isNodeGone } from '../protocol/errors.ts';
import { InputActionError } from '../input/behavior.ts';
import { bounded, budget, normalizeText, poll, type WaitOptions } from '../utils.ts';
import { hitsFrameOwners, scrollClipOrigins } from './snapshot.ts';
import type {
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

function scrollReceipt(before: ScrollMetrics, after: ScrollMetrics) {
  return {
    moved:
      Math.abs(after.scrollLeft - before.scrollLeft) > 0.5 ||
      Math.abs(after.scrollTop - before.scrollTop) > 0.5,
    scrollLeft: Math.round(after.scrollLeft),
    scrollTop: Math.round(after.scrollTop),
    scrollWidth: Math.round(after.scrollWidth),
    scrollHeight: Math.round(after.scrollHeight),
    clientWidth: Math.round(after.clientWidth),
    clientHeight: Math.round(after.clientHeight),
    atTop: after.scrollTop <= 1,
    atBottom: after.scrollTop + after.clientHeight >= after.scrollHeight - 1,
    atLeft: after.scrollLeft <= 1,
    atRight: after.scrollLeft + after.clientWidth >= after.scrollWidth - 1,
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
  if (!pattern.includes('*')) return actual.includes(pattern);
  const parts = pattern.split('*');
  const first = parts[0]!;
  const last = parts.at(-1)!;
  const end = actual.length - last.length;
  if (end < first.length || !actual.startsWith(first) || !actual.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = actual.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

const CHECK_REF_STATE_FN = `(el, state) => {
  const isVisible = ${isElementVisible.toString()};
  const isEnabled = ${isElementEnabled.toString()};
  if (state === 'attached') return el.isConnected;
  if (state === 'visible') return isVisible(el);
  if (state === 'enabled') return isVisible(el) && isEnabled(el);
  if (state === 'hidden') return !isVisible(el);
  return false;
}` as unknown as (el: HTMLElement, state: string) => boolean;

export interface WaitConditionArgs {
  frameId?: string;
  ms?: number;
  selector?: Selector;
  css?: string;
  xpath?: string;
  role?: string;
  name?: string;
  exact?: boolean;
  ref?: string;
  state?: 'attached' | 'visible' | 'enabled' | 'hidden' | 'detached';
  visible?: boolean;
  text?: string;
  textGone?: string;
  url?: string;
  loadState?: LoadState | 'networkidle';
}

/**
 * Shared wait-condition evaluator for both `browser_observe({ action: 'wait' })` and `browser_act`
 * `wait` steps. Pierces open AND closed Shadow DOM for `text` / `textGone` using `session.worldPool`,
 * and interrupts immediately when a JavaScript dialog opens.
 */
export async function executeWaitCondition(
  session: BrowserMcpSession,
  tab: Tab,
  args: WaitConditionArgs,
  waitOptions: { timeout: number; signal: AbortSignal },
): Promise<Record<string, unknown>> {
  if (args.visible !== undefined && args.state !== undefined) {
    throw new TypeError('Give either "state" or "visible", not both');
  }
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
      const ms = Math.min(args.ms, waitOptions.timeout);
      await new Promise<void>((resolve, reject) => {
        if (waitSignal.aborted) {
          reject(waitSignal.reason ?? new Error('Aborted'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(waitSignal.reason ?? new Error('Aborted'));
        };
        const timer = setTimeout(() => {
          waitSignal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        waitSignal.addEventListener('abort', onAbort, { once: true });
      });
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

    const resolvedSelector: Selector | undefined =
      args.selector ??
      (args.css !== undefined
        ? { css: args.css }
        : args.xpath !== undefined
          ? { xpath: args.xpath }
          : args.role !== undefined
            ? {
                role: args.role,
                ...(args.name !== undefined ? { name: args.name } : {}),
                ...(args.exact !== undefined ? { exact: args.exact } : {}),
              }
            : undefined);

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
                const ok = await element.evaluate(CHECK_REF_STATE_FN, desiredState, {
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
            const ok = await element.evaluate(CHECK_REF_STATE_FN, desiredState, {
              world: 'isolated',
              ...pollStep,
            });
            return ok ? true : undefined;
          },
          step(),
          `ref ${args.ref} to become ${desiredState}`,
        );
        const desc = await session.describe(element, step());
        Object.assign(out, desc);
        out.element = desc;
        out.ref = args.ref;
        out.state = desiredState;
      }
    } else if (resolvedSelector !== undefined) {
      const desiredState = args.state ?? (args.visible ? 'visible' : 'attached');
      const isRole = typeof resolvedSelector === 'object' && 'role' in resolvedSelector;
      let matchedElement: Element | undefined;
      let matchedAx: { role: string; name: string } | undefined;
      const queryCandidates = async (frame: Frame, tickWait: WaitOptions) => {
        if (isRole) {
          const matches = await session.findByRole(
            frame,
            resolvedSelector as { role: string; name?: string; exact?: boolean },
            tickWait,
          );
          const ax = new Map(matches.map((m) => [m.element, { role: m.role, name: m.name }]));
          return { elements: matches.map((m) => m.element), ax };
        }
        const selector = resolvedSelector as Exclude<Selector, { role: string }>;
        const opts = { limit: 1, ...tickWait };
        const elements =
          desiredState === 'attached' || desiredState === 'detached'
            ? await query(frame, selector, opts)
            : await query(frame, selector, opts, undefined, {
                visible: true,
                enabled: desiredState === 'enabled' ? true : undefined,
              });
        return { elements, ax: undefined };
      };
      await poll(
        async (pollStep) => {
          try {
            const frame = await resolveFrame();
            const { elements, ax } = await queryCandidates(frame, pollStep);
            if (desiredState === 'detached') {
              return elements.length === 0 ? true : undefined;
            }
            if (desiredState === 'hidden') {
              if (!elements.length) return true;
              if (!isRole) return undefined;
              for await (const chunk of batchProbeFilterChunks(
                elements,
                { text: false, visible: true, enabled: false },
                pollStep,
              )) {
                if (chunk.results.some((r) => r.ok && r.value.visible)) return undefined;
              }
              return true;
            }
            if (!elements.length) return undefined;
            if (desiredState === 'attached' || !isRole) {
              matchedElement = elements[0]!;
              matchedAx = ax?.get(matchedElement);
              return true;
            }
            for await (const chunk of batchProbeFilterChunks(
              elements,
              { text: false, visible: true, enabled: desiredState === 'enabled' },
              pollStep,
            )) {
              for (let i = 0; i < chunk.results.length; i++) {
                const r = chunk.results[i];
                if (r?.ok && r.value.visible && (desiredState !== 'enabled' || r.value.enabled)) {
                  matchedElement = elements[chunk.offset + i]!;
                  matchedAx = ax?.get(matchedElement);
                  return true;
                }
              }
            }
            return undefined;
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
        Object.assign(out, desc);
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

    if (args.text !== undefined) {
      await poll(
        async (pollStep) => {
          try {
            return (await checkVisibleText(args.text!, pollStep)) ? true : undefined;
          } catch (error) {
            if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
              return undefined;
            throw error;
          }
        },
        step(),
        `visible text ${JSON.stringify(args.text)}`,
      );
      out.text = args.text;
    }

    if (args.textGone !== undefined) {
      await poll(
        async (pollStep) => {
          try {
            return !(await checkVisibleText(args.textGone!, pollStep)) ? true : undefined;
          } catch (error) {
            if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
              return undefined;
            throw error;
          }
        },
        step(),
        `text ${JSON.stringify(args.textGone)} to disappear`,
      );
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

export type ActEndpoint = string | { ref: string } | { x: number; y: number };

export type ExecutableStep =
  | {
      action: 'click';
      ref: string;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    }
  | {
      action: 'click_at';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    }
  | {
      action: 'hover';
      ref?: string;
      x?: number;
      y?: number;
    }
  | {
      action: 'drag';
      from: ActEndpoint;
      to: ActEndpoint;
      mode?: DragMode;
      steps?: number;
    }
  | {
      action: 'fill';
      ref: string;
      text: string;
      clearStrategy?: ClearStrategy;
      cadence?: FillCadence;
      submit?: boolean;
    }
  | {
      action: 'type';
      ref?: string;
      text: string;
      replace?: boolean;
      clearStrategy?: ClearStrategy;
      keyDelay?: [number, number];
      submit?: boolean;
    }
  | {
      action: 'press_key';
      key: string;
      repeat?: number;
    }
  | {
      action: 'select';
      ref: string;
      values: string[];
    }
  | {
      action: 'check';
      ref: string;
      checked?: boolean;
    }
  | {
      action: 'scroll';
      ref?: string;
      direction?: 'up' | 'down' | 'left' | 'right';
      pages?: number;
      amount?: number;
      deltaX?: number;
      deltaY?: number;
      x?: number;
      y?: number;
      to?: 'top' | 'bottom' | 'intoView';
    }
  | {
      action: 'upload';
      ref: string;
      files: string[];
    }
  | {
      action: 'dialog';
      accept: boolean;
      promptText?: string;
    }
  | ({ action: 'wait' } & WaitConditionArgs);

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
  batch?: { stepIndex: number; totalSteps: number };
}): Promise<{ receipt: Record<string, unknown>; preferredFrame?: Frame }> {
  const { session, tab, step, timeout, signal, guardAction, batch } = options;
  const displayTabId = session.tabAlias(tab.id);
  const wait: WaitOptions = { timeout, signal };

  const resolveRefWithCandidates = async (
    ref: string,
  ): Promise<{ element: Element; meta?: RefMeta }> => {
    const meta = session.refMeta(ref);
    try {
      const element = session.element(tab.id, ref);
      return { element, meta };
    } catch (error) {
      return enrichErrorWithDiagnostics(session, tab, error, { refMeta: meta }, signal);
    }
  };

  switch (step.action) {
    case 'click': {
      const { element, meta } = await resolveRefWithCandidates(step.ref);
      await guardAction({
        action: 'click',
        tabId: displayTabId,
        tab,
        element,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        const point = await withModifiers(tab, step.modifiers, wait, () =>
          element.click({
            button: step.button ?? 'left',
            clickCount: step.clickCount ?? 1,
            ...wait,
          }),
        );
        return {
          receipt: { action: 'click', clicked: step.ref, ref: step.ref, point },
          preferredFrame: element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(session, tab, error, { element, refMeta: meta }, signal);
      }
    }

    case 'click_at': {
      await guardAction({
        action: 'click_at',
        tabId: displayTabId,
        tab,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      await tab.activate();
      await withModifiers(tab, step.modifiers, wait, () =>
        tab.mouse.click(step.x, step.y, {
          button: step.button ?? 'left',
          clickCount: step.clickCount ?? 1,
          ...wait,
        }),
      );
      return { receipt: { action: 'click_at', point: { x: step.x, y: step.y } } };
    }

    case 'hover': {
      if (step.ref !== undefined) {
        const { element, meta } = await resolveRefWithCandidates(step.ref);
        await guardAction({
          action: 'hover',
          tabId: displayTabId,
          tab,
          element,
          args: step as unknown as Record<string, unknown>,
          ...(batch ? { batch } : {}),
          signal,
        });
        try {
          const point = await element.hover(wait);
          return {
            receipt: { action: 'hover', ref: step.ref, point },
            preferredFrame: element.frame,
          };
        } catch (error) {
          return enrichErrorWithDiagnostics(
            session,
            tab,
            error,
            { element, refMeta: meta },
            signal,
          );
        }
      }
      if (step.x === undefined || step.y === undefined)
        throw new TypeError('hover requires either ref or both x and y coordinates');
      await guardAction({
        action: 'hover',
        tabId: displayTabId,
        tab,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      await tab.activate();
      await tab.mouse.move(step.x, step.y, wait);
      return { receipt: { action: 'hover', point: { x: step.x, y: step.y } } };
    }

    case 'drag': {
      const fromRef =
        typeof step.from === 'string' ? step.from : 'ref' in step.from ? step.from.ref : undefined;
      const toRef =
        typeof step.to === 'string' ? step.to : 'ref' in step.to ? step.to.ref : undefined;
      const fromResolved = fromRef ? await resolveRefWithCandidates(fromRef) : undefined;
      const toResolved = toRef ? await resolveRefWithCandidates(toRef) : undefined;
      await guardAction({
        action: 'drag',
        tabId: displayTabId,
        tab,
        ...(fromResolved ? { element: fromResolved.element } : {}),
        ...(toResolved ? { toElement: toResolved.element } : {}),
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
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
          preferredFrame: toResolved?.element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(
          session,
          tab,
          error,
          { element: fromResolved?.element, refMeta: fromResolved?.meta },
          signal,
        );
      }
    }

    case 'fill': {
      const { element, meta } = await resolveRefWithCandidates(step.ref);
      const frameGenBefore = element.frame.generation;
      const mainGenBefore = tab.mainFrame.generation;
      await guardAction({
        action: 'fill',
        tabId: displayTabId,
        tab,
        element,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        await element.fill(step.text, {
          ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
          ...(step.cadence ? { cadence: step.cadence } : {}),
          ...wait,
        });
        const isSameDoc = () =>
          !tab.closed &&
          !session.dialog(tab.id) &&
          element.frame.generation === frameGenBefore &&
          tab.mainFrame.generation === mainGenBefore;
        const stillSameDocBeforeRead = isSameDoc();
        let valueReadOk = false;
        const value = stillSameDocBeforeRead
          ? await element
              .readPostEditControlValue({ timeout: 1000, signal })
              .then((v) => {
                valueReadOk = true;
                return v;
              })
              .catch(() => null)
          : null;
        const stillSameDoc = stillSameDocBeforeRead && isSameDoc();
        const valueOmitted =
          stillSameDoc && valueReadOk && value === null && element.lastEditableWasProxy
            ? 'proxy-textarea'
            : undefined;
        if (step.submit && stillSameDoc) {
          await tab.keyboard.press('Enter', wait);
        }
        return {
          receipt: {
            action: 'fill',
            filled: step.submit && !stillSameDoc ? true : step.ref,
            ref: step.ref,
            ...(stillSameDoc && value !== null ? { value } : valueOmitted ? { valueOmitted } : {}),
            ...(step.submit
              ? stillSameDoc
                ? { submitted: true }
                : {
                    interruptedBy: tab.closed
                      ? 'tabClosed'
                      : session.dialog(tab.id)
                        ? 'dialog'
                        : 'navigated',
                  }
              : {}),
          },
          preferredFrame: element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(session, tab, error, { element, refMeta: meta }, signal);
      }
    }

    case 'type': {
      const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
      const frameGenBefore = resolved?.element.frame.generation;
      const mainGenBefore = tab.mainFrame.generation;
      await guardAction({
        action: 'type',
        tabId: displayTabId,
        tab,
        ...(resolved ? { element: resolved.element } : {}),
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        if (resolved) {
          const input = await resolved.element.type(step.text, {
            replace: step.replace,
            ...(step.clearStrategy ? { clearStrategy: step.clearStrategy } : {}),
            ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
            ...wait,
          });
          const isSameDoc = () =>
            !tab.closed &&
            !session.dialog(tab.id) &&
            resolved.element.frame.generation === frameGenBefore &&
            tab.mainFrame.generation === mainGenBefore;
          const stillSameDocBeforeRead = isSameDoc();
          let valueReadOk = false;
          const value = stillSameDocBeforeRead
            ? await resolved.element
                .readPostEditControlValue({ timeout: 1000, signal })
                .then((v) => {
                  valueReadOk = true;
                  return v;
                })
                .catch(() => null)
            : null;
          const stillSameDoc = stillSameDocBeforeRead && isSameDoc();
          const valueOmitted =
            stillSameDoc && valueReadOk && value === null && resolved.element.lastEditableWasProxy
              ? 'proxy-textarea'
              : undefined;
          if (step.submit && stillSameDoc) await tab.keyboard.press('Enter', wait);
          return {
            receipt: {
              action: 'type',
              typed: true,
              ref: step.ref,
              input,
              ...(stillSameDoc && value !== null
                ? { value }
                : valueOmitted
                  ? { valueOmitted }
                  : {}),
              ...(step.submit
                ? stillSameDoc
                  ? { submitted: true }
                  : {
                      interruptedBy: tab.closed
                        ? 'tabClosed'
                        : session.dialog(tab.id)
                          ? 'dialog'
                          : 'navigated',
                    }
                : {}),
            },
            preferredFrame: resolved.element.frame,
          };
        }
        await tab.activate();
        await tab.keyboard.type(step.text, {
          ...(step.keyDelay ? { keyDelay: step.keyDelay } : {}),
          ...wait,
        });
        const stillSameMain =
          !tab.closed && !session.dialog(tab.id) && tab.mainFrame.generation === mainGenBefore;
        if (step.submit && stillSameMain) await tab.keyboard.press('Enter', wait);
        return {
          receipt: {
            action: 'type',
            typed: true,
            ...(step.submit
              ? stillSameMain
                ? { submitted: true }
                : {
                    interruptedBy: tab.closed
                      ? 'tabClosed'
                      : session.dialog(tab.id)
                        ? 'dialog'
                        : 'navigated',
                  }
              : {}),
          },
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(
          session,
          tab,
          error,
          { element: resolved?.element, refMeta: resolved?.meta },
          signal,
        );
      }
    }

    case 'press_key': {
      await guardAction({
        action: 'press_key',
        tabId: displayTabId,
        tab,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      await tab.activate();
      const repeat = step.repeat ?? 1;
      const mainGenBefore = tab.mainFrame.generation;
      let completedRepeats = 0;
      try {
        for (let i = 0; i < repeat; i++) {
          if (i > 0) {
            if (tab.closed)
              return {
                receipt: {
                  action: 'press_key',
                  key: step.key,
                  pressed: step.key,
                  completedRepeats,
                  interruptedBy: 'tabClosed',
                },
              };
            if (session.dialog(tab.id))
              return {
                receipt: {
                  action: 'press_key',
                  key: step.key,
                  pressed: step.key,
                  completedRepeats,
                  interruptedBy: 'dialog',
                },
              };
            if (tab.mainFrame.generation !== mainGenBefore)
              return {
                receipt: {
                  action: 'press_key',
                  key: step.key,
                  pressed: step.key,
                  completedRepeats,
                  interruptedBy: 'navigated',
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
          key: step.key,
          pressed: step.key,
          ...(repeat > 1 ? { repeat, completedRepeats } : {}),
        },
      };
    }

    case 'select': {
      const { element, meta } = await resolveRefWithCandidates(step.ref);
      await guardAction({
        action: 'select',
        tabId: displayTabId,
        tab,
        element,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        const selected = await element.select(step.values, wait);
        return {
          receipt: { action: 'select', ref: step.ref, values: selected },
          preferredFrame: element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(session, tab, error, { element, refMeta: meta }, signal);
      }
    }

    case 'check': {
      const { element, meta } = await resolveRefWithCandidates(step.ref);
      const desired = step.checked ?? true;
      await guardAction({
        action: 'check',
        tabId: displayTabId,
        tab,
        element,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        const res = await element.setChecked(desired, wait);
        const verified = await element
          .readControlValue({ timeout: 1000, signal })
          .catch(() => null);
        return {
          receipt: {
            action: 'check',
            ref: step.ref,
            checked: typeof verified === 'boolean' ? verified : desired,
            ...res,
          },
          preferredFrame: element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(session, tab, error, { element, refMeta: meta }, signal);
      }
    }

    case 'scroll': {
      const rawDx = step.deltaX ?? 0;
      const rawDy = step.deltaY ?? 0;
      const hasDeltas = rawDx !== 0 || rawDy !== 0;
      const hasCoords = step.x !== undefined || step.y !== undefined;
      if (step.ref && hasCoords)
        throw new TypeError('Give either "ref" or pointer coordinates ("x"/"y"), not both');
      if (step.direction && hasDeltas)
        throw new TypeError(
          'Give either "direction" or wheel deltas ("deltaX"/"deltaY"), not both',
        );
      if (step.pages !== undefined && !step.direction)
        throw new TypeError('"pages" requires "direction"');

      const resolved = step.ref ? await resolveRefWithCandidates(step.ref) : undefined;
      await guardAction({
        action: 'scroll',
        tabId: displayTabId,
        tab,
        ...(resolved ? { element: resolved.element } : {}),
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });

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
          await bounded(tab.activate(), stepBudget(), 'Activating tab');
          await resolved.element.scrollIntoView(stepBudget());
        });
        return {
          receipt: {
            action: 'scroll',
            ref: step.ref,
            scrolledTo: step.ref,
            scrolledIntoView: true,
          },
          preferredFrame: resolved.element.frame,
        };
      }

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
            'Scroll container is outside the viewport; scroll it into view first with browser_act({ action: "scroll", ref })',
          );
        }
        let dx = rawDx;
        let dy = rawDy;
        if (step.to === 'top') {
          dy = -Math.max(1, ctx.scrollContainer.scrollHeight);
        } else if (step.to === 'bottom') {
          dy = Math.max(1, ctx.scrollContainer.scrollHeight);
        } else if (step.direction) {
          const pages = step.pages ?? 0.8;
          const stepY =
            step.amount ?? Math.max(1, Math.round(ctx.scrollContainer.clientHeight * pages));
          const stepX =
            step.amount ?? Math.max(1, Math.round(ctx.scrollContainer.clientWidth * pages));
          dx = step.direction === 'right' ? stepX : step.direction === 'left' ? -stepX : 0;
          dy = step.direction === 'down' ? stepY : step.direction === 'up' ? -stepY : 0;
        } else if (step.amount !== undefined && !hasDeltas) {
          dy = step.amount;
        }

        if (tab.inputBehavior.policy.scroll === 'dom') {
          const scrollerNodeId = ctx.scrollContainer.backendNodeId;
          if (scrollerNodeId !== undefined) {
            const scrollerEl = new Element(
              element.frame,
              scrollerNodeId,
              element.frame.generation,
              element.session,
            );
            await scrollerEl.evaluate(
              (el, delta) => {
                el.scrollBy(delta.dx, delta.dy);
              },
              { dx, dy },
              { world: 'isolated', ...stepBudget() },
            );
          } else {
            await element.frame.evaluate(
              `((dx, dy) => { (document.scrollingElement || document.documentElement || window).scrollBy(dx, dy); })(${dx}, ${dy})`,
              undefined,
              { world: 'isolated', ...stepBudget() },
            );
          }
          const afterDom = await inspectScrollContext(
            element.session,
            {
              backendNodeId: ctx.scrollContainer.backendNodeId ?? element.backendNodeId,
              frameId: ctx.frameId,
            },
            { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
          ).catch(() => undefined);
          return {
            receipt: {
              action: 'scroll',
              ref: step.ref,
              ...(afterDom ? scrollReceipt(ctx.scrollContainer, afterDom.scrollContainer) : {}),
            },
            preferredFrame: element.frame,
          };
        }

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
            ctx.scrollContainer.backendNodeId !== undefined &&
            hit.scrollContext?.scrollContainer.backendNodeId !== ctx.scrollContainer.backendNodeId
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
        const input = await tab.withInput(async () => {
          await bounded(tab.activate(), stepBudget(), 'Activating tab');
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
        await waitForFrame(element.session, {
          frameId: ctx.frameId,
          timeout: Math.min(250, stepBudget().timeout ?? 250),
          signal: stepBudget().signal,
        }).catch(() => {});
        const afterCtx = await inspectScrollContext(
          element.session,
          {
            backendNodeId: ctx.scrollContainer.backendNodeId ?? element.backendNodeId,
            frameId: ctx.frameId,
          },
          { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
        ).catch(() => undefined);
        return {
          receipt: {
            action: 'scroll',
            ref: step.ref,
            input,
            ...(afterCtx ? scrollReceipt(ctx.scrollContainer, afterCtx.scrollContainer) : {}),
          },
          preferredFrame: element.frame,
        };
      }

      const docBefore = await readDocumentScrollMetrics(tab, stepBudget());
      const probeX =
        step.x ?? (tab.mouse.placed ? tab.mouse.position.x : (docBefore?.clientWidth ?? 800) / 2);
      const probeY =
        step.y ?? (tab.mouse.placed ? tab.mouse.position.y : (docBefore?.clientHeight ?? 600) / 2);
      const hitBefore = await hitTestPoint(tab.session, probeX, probeY, {
        includeScrollContext: true,
        includeClosedShadow: true,
        ...stepBudget(),
      }).catch(() => undefined);
      const innerBefore =
        hitBefore?.scrollContext && !hitBefore.scrollContext.scrollContainer.isDocument
          ? hitBefore.scrollContext
          : undefined;
      const before: ScrollMetrics | undefined = innerBefore?.scrollContainer ?? docBefore;
      let dx = rawDx;
      let dy = rawDy;
      if (step.to === 'top') {
        dy = -Math.max(1, before?.scrollHeight ?? 10_000);
      } else if (step.to === 'bottom') {
        dy = Math.max(1, before?.scrollHeight ?? 10_000);
      } else if (step.direction) {
        const pages = step.pages ?? 0.8;
        const stepY = step.amount ?? Math.max(1, Math.round((before?.clientHeight || 600) * pages));
        const stepX = step.amount ?? Math.max(1, Math.round((before?.clientWidth || 800) * pages));
        dx = step.direction === 'right' ? stepX : step.direction === 'left' ? -stepX : 0;
        dy = step.direction === 'down' ? stepY : step.direction === 'up' ? -stepY : 0;
      } else if (step.amount !== undefined && !hasDeltas) {
        dy = step.amount;
      }

      if (tab.inputBehavior.policy.scroll === 'dom') {
        if (innerBefore?.scrollContainer.backendNodeId !== undefined) {
          const scrollerEl = new Element(
            tab.mainFrame,
            innerBefore.scrollContainer.backendNodeId,
            tab.mainFrame.generation,
            tab.session,
          );
          await scrollerEl.evaluate(
            (el, delta) => {
              el.scrollBy(delta.dx, delta.dy);
            },
            { dx, dy },
            { world: 'isolated', ...stepBudget() },
          );
        } else {
          await tab.mainFrame.evaluate(
            `((dx, dy) => { (document.scrollingElement || document.documentElement || window).scrollBy(dx, dy); })(${dx}, ${dy})`,
            undefined,
            { world: 'isolated', ...stepBudget() },
          );
        }
        if (!before) return { receipt: { action: 'scroll' } };
        const afterDom =
          innerBefore?.scrollContainer.backendNodeId !== undefined
            ? (
                await inspectScrollContext(
                  tab.session,
                  {
                    backendNodeId: innerBefore.scrollContainer.backendNodeId,
                    frameId: innerBefore.frameId,
                  },
                  { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
                ).catch(() => undefined)
              )?.scrollContainer
            : await readDocumentScrollMetrics(tab, stepBudget());
        return {
          receipt: { action: 'scroll', ...(afterDom ? scrollReceipt(before, afterDom) : {}) },
        };
      }

      const input = await tab.withInput(async () => {
        await bounded(tab.activate(), stepBudget(), 'Activating tab');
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
      if (!before) return { receipt: { action: 'scroll', input } };
      await waitForFrame(tab.session, {
        frameId: tab.mainFrame.id,
        timeout: Math.min(250, stepBudget().timeout ?? 250),
        signal: stepBudget().signal,
      }).catch(() => {});
      const after =
        innerBefore?.scrollContainer.backendNodeId !== undefined
          ? (
              await inspectScrollContext(
                tab.session,
                {
                  backendNodeId: innerBefore.scrollContainer.backendNodeId,
                  frameId: innerBefore.frameId,
                },
                { includeSelf: true, includeClosedShadow: true, ...stepBudget() },
              ).catch(() => undefined)
            )?.scrollContainer
          : await readDocumentScrollMetrics(tab, stepBudget());
      return {
        receipt: { action: 'scroll', input, ...(after ? scrollReceipt(before, after) : {}) },
      };
    }

    case 'upload': {
      const { element, meta } = await resolveRefWithCandidates(step.ref);
      const paths = await bounded(session.uploadPaths(step.files), wait, 'Resolving upload files');
      await guardAction({
        action: 'upload',
        tabId: displayTabId,
        tab,
        element,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      try {
        await bounded(element.upload(paths, wait), wait, 'Uploading files');
        return {
          receipt: {
            action: 'upload',
            ref: step.ref,
            uploaded: paths.length,
            count: paths.length,
          },
          preferredFrame: element.frame,
        };
      } catch (error) {
        return enrichErrorWithDiagnostics(session, tab, error, { element, refMeta: meta }, signal);
      }
    }

    case 'dialog': {
      const current = session.dialog(tab.id);
      await guardAction({
        action: 'dialog',
        tabId: displayTabId,
        tab,
        dialog: current,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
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
      await guardAction({
        action: 'wait',
        tabId: displayTabId,
        tab,
        args: step as unknown as Record<string, unknown>,
        ...(batch ? { batch } : {}),
        signal,
      });
      const waited = await executeWaitCondition(session, tab, step, {
        timeout: timeout ?? 10_000,
        signal,
      });
      return { receipt: { action: 'wait', ...waited } };
    }
  }
}
