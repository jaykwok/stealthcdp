import type { EditTargetReceipt, Element } from '../../dom/element.ts';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../errors.ts';
import { InputActionError, type InputOptions } from '../../input/behavior.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { bounded, type WaitOptions } from '../../utils.ts';
import {
  recordDispatchedBaseline,
  recordNoOpBaseline,
  type BatchExecutionState,
  type NormalizedWaitStep,
} from '../conditions/index.ts';
import { DispatchLedger, type ToolExecution } from '../execution.ts';
import type {
  ActFinalizeContext,
  BrowserActionContext,
  ElementDescription,
  ObstructionDiagnostic,
} from '../policy.ts';
import type { RefMeta } from '../registry.ts';
import type { BrowserMcpSession } from '../session.ts';
import {
  assertDocumentPin,
  captureDocumentPin,
  EnrichedStepError,
  normalizeLocator,
  resolveUniqueTarget,
  validateFrameTarget,
  type DocumentPin,
  type FrameLocatorInput,
  type LocatorInput,
} from '../targets.ts';
import { ModifierReleaseError, type ExecutableStep } from './schema.ts';

export interface StepResult {
  receipt: Record<string, unknown>;
  preferredFrame?: Frame;
}

export interface ResolvedStepTarget {
  element: Element;
  ref: string;
  frameId: string;
  pin: DocumentPin;
  mainPin: DocumentPin;
  meta?: RefMeta;
  dynamic: boolean;
}

export interface StepExecutionOptions {
  session: BrowserMcpSession;
  tab: Tab;
  step: ExecutableStep;
  preparedWait?: NormalizedWaitStep;
  exec: ToolExecution;
  signal: AbortSignal;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
  registerFinalize?: (fn: (ctx: ActFinalizeContext) => Promise<void>) => void;
  registerWatchFrame?: (frame: Frame) => void;
  batch?: { stepIndex: number; totalSteps: number };
  batchState?: BatchExecutionState;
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

/** @internal Shared per-step runtime context unifying dispatch ledger, pins, guards, diagnostics, and edit records. */
export interface StepRuntimeContext {
  readonly session: BrowserMcpSession;
  readonly tab: Tab;
  readonly step: ExecutableStep;
  readonly preparedWait?: NormalizedWaitStep;
  readonly exec: ToolExecution;
  readonly signal: AbortSignal;
  readonly ledger: DispatchLedger;
  readonly batch?: { stepIndex: number; totalSteps: number };
  readonly batchState?: BatchExecutionState;
  readonly registerFinalize?: (fn: (ctx: ActFinalizeContext) => Promise<void>) => void;
  readonly registerWatchFrame?: (frame: Frame) => void;
  readonly baselineCaptured: boolean;
  nextWait(): WaitOptions;
  markDispatchedOnly(): void;
  captureBaselineNow(): void;
  recordNoOp(reason: string): void;
  makeInputWait(): InputOptions;
  pinsFor(resolved: Pick<ResolvedStepTarget, 'element' | 'pin' | 'mainPin'>): DocumentPin[];
  assertPins(pins: readonly DocumentPin[]): void;
  pinnedInputWait(...pins: DocumentPin[]): InputOptions;
  withBoundedInput<T>(label: string, fn: () => Promise<T>): Promise<T>;
  activateWithPins(...pins: DocumentPin[]): Promise<void>;
  guard(
    extra?: Partial<Pick<BrowserActionContext, 'element' | 'toElement' | 'dialog'>>,
  ): Promise<void>;
  withRefDiag<T>(
    resolved: { element?: Element; meta?: RefMeta } | undefined,
    fn: () => Promise<T>,
  ): Promise<T>;
  interruptionReason(
    mainGenBefore: number,
    frame?: Frame,
    frameGenBefore?: number,
  ): 'tabClosed' | 'dialog' | 'navigated' | undefined;
  resolveRefWithCandidates(ref: string): Promise<ResolvedStepTarget>;
  resolveStepElement(s: {
    action: string;
    ref?: string;
    target?: LocatorInput;
    frameId?: string;
    frame?: FrameLocatorInput;
  }): Promise<ResolvedStepTarget>;
  verifyPostGuardTarget(resolved: Pick<ResolvedStepTarget, 'element' | 'pin' | 'mainPin'>): void;
  resolveStepText(s: { text?: string; textFile?: string }): { text: string; fromFile: boolean };
  recordStepInput(
    resolved: ResolvedStepTarget,
    text: string,
    fromFile: boolean,
    editTarget?: EditTargetReceipt,
  ): void;
  withModifiers<T>(
    modifiers: ReadonlyArray<'Alt' | 'Control' | 'Meta' | 'Shift'> | undefined,
    activate: () => Promise<void>,
    modifierOptions: () => InputOptions,
    work: () => Promise<T>,
  ): Promise<T>;
}

/** @internal */
export function createStepRuntimeContext(options: StepExecutionOptions): StepRuntimeContext {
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

  const ledger = batchState?.ledger ?? new DispatchLedger();
  ledger.beginStep();
  if (step.action !== 'wait') {
    recordNoOpBaseline(batchState, `Preceding ${step.action} step did not dispatch input`);
  }
  let baselineCaptured = false;
  const markDispatchedOnly = () => {
    ledger.markDispatched();
  };
  const captureBaselineNow = () => {
    markDispatchedOnly();
    if (baselineCaptured) return;
    baselineCaptured = true;
    recordDispatchedBaseline(batchState, tab);
  };
  const makeInputWait = (): InputOptions => ({
    ...nextWait(),
    onFirstDispatch: captureBaselineNow,
  });
  const pinsFor = (
    resolved: Pick<ResolvedStepTarget, 'element' | 'pin' | 'mainPin'>,
  ): DocumentPin[] =>
    resolved.element.frame !== tab.mainFrame ? [resolved.pin, resolved.mainPin] : [resolved.pin];
  const assertPins = (pins: readonly DocumentPin[]) => {
    for (const pin of pins) assertDocumentPin(session, tab, pin, step.action);
  };
  const pinnedInputWait = (...pins: DocumentPin[]): InputOptions => ({
    ...makeInputWait(),
    guard: (checkpoint) => {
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
  const resolveRefWithCandidates = async (ref: string): Promise<ResolvedStepTarget> => {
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
        dynamic: false,
      };
    });
  };
  const resolveStepElement = async (s: {
    action: string;
    ref?: string;
    target?: LocatorInput;
    frameId?: string;
    frame?: FrameLocatorInput;
  }): Promise<ResolvedStepTarget> => {
    if (s.ref !== undefined) return resolveRefWithCandidates(s.ref);
    const normalized = normalizeLocator(s.target!, `${s.action}.target`);
    const frameTarget = validateFrameTarget(s.frameId, s.frame, `${s.action}.frame`);
    const resolved = await resolveUniqueTarget(session, tab, frameTarget, normalized, nextWait());
    return { ...resolved, mainPin: captureDocumentPin(tab.mainFrame), dynamic: true };
  };
  const verifyPostGuardTarget = (
    resolved: Pick<ResolvedStepTarget, 'element' | 'pin' | 'mainPin'>,
  ) => {
    resolved.element.assertValid();
    assertPins(pinsFor(resolved));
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
  const recordStepInput = (
    resolved: ResolvedStepTarget,
    text: string,
    fromFile: boolean,
    editTarget?: EditTargetReceipt,
  ) => {
    if (batch === undefined || !batchState) return;
    const editedElement = editTarget?.editedElement ?? resolved.element;
    batchState.stepInputs.set(batch.stepIndex, {
      sourceElement: resolved.element,
      editedElement,
      ...(editedElement === resolved.element && editTarget?.childTarget
        ? { childTarget: editTarget.childTarget }
        : {}),
      ...(editedElement === resolved.element && editTarget?.childIdentityLost
        ? { childIdentityLost: true }
        : {}),
      ...(editTarget?.proxyTextarea ? { proxyTextarea: true } : {}),
      ref: resolved.ref,
      text,
      fromFile,
    });
  };
  const withModifiers = async <T>(
    modifiers: ReadonlyArray<'Alt' | 'Control' | 'Meta' | 'Shift'> | undefined,
    activate: () => Promise<void>,
    modifierOptions: () => InputOptions,
    work: () => Promise<T>,
  ): Promise<T> => {
    if (!modifiers?.length) return work();
    return withBoundedInput('Applying modifier keys', async () => {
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
  };

  return {
    session,
    tab,
    step,
    preparedWait,
    exec,
    signal,
    ledger,
    batch,
    batchState,
    registerFinalize,
    registerWatchFrame,
    get baselineCaptured() {
      return baselineCaptured;
    },
    nextWait,
    markDispatchedOnly,
    captureBaselineNow,
    recordNoOp: (reason: string) => recordNoOpBaseline(batchState, reason),
    makeInputWait,
    pinsFor,
    assertPins,
    pinnedInputWait,
    withBoundedInput,
    activateWithPins,
    guard,
    withRefDiag,
    interruptionReason,
    resolveRefWithCandidates,
    resolveStepElement,
    verifyPostGuardTarget,
    resolveStepText,
    recordStepInput,
    withModifiers,
  };
}
