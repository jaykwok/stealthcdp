import {
  abortReason,
  bounded,
  delay,
  MAX_TIMEOUT,
  narrower,
  timeoutValue,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { SessionEndedError, StaleElementError, TimeoutError } from '../errors.ts';
import { isObjectGone } from '../protocol/errors.ts';
import {
  Connection,
  ON_LATE_REPLY,
  REQUEST_LEDGER,
  requestLedger,
  TargetSession,
  type RequestRecorder,
  type Command,
  type LedgerOptions,
  type Params,
  type Result,
  type Session,
} from '../protocol/connection.ts';
import type { Protocol } from 'devtools-protocol';
import type { InputPage } from './targets.ts';
import {
  InputBlockedError,
  inputCoordinator,
  type InputCheckpoint,
  type InputOptions,
  type InputReport,
  type InputCleanupReport,
  type InputSent,
} from './coordinator.ts';
import type { InputBehavior } from './behavior.ts';
import { PresentationRecovery } from './recovery.ts';
export interface InputRelease {
  run(cleanup?: boolean): Promise<void>;
  forget(): void;
}
/** A failed cleanup step, decided once the action's replies have settled. */
interface CleanupFailure {
  error: unknown;
  /** The page whose input state the step concerned, as captured when the action used it. */
  page?: InputPage;
  /** The step's session had already ended; if its page closed, the closure failed the step. */
  sessionEnded: boolean;
  /** The page closed and took its input state with it. */
  dropped?: boolean;
}
/**
 * What is known about the session's pages and dialogs. It comes from the session's own connection,
 * which a raw command of a scope callback can make another than the action's.
 */
function pages(session: Session) {
  return inputCoordinator(session.connection);
}
const mouseKinds: Record<string, keyof InputSent> = {
  mouseMoved: 'moves',
  mouseWheel: 'wheels',
  mousePressed: 'presses',
  mouseReleased: 'releases',
};
const keyKinds: Record<string, keyof InputSent> = {
  rawKeyDown: 'keys',
  keyDown: 'keys',
  char: 'characters',
  keyUp: 'releases',
};
/** The kind of input a command sends, as the report counts it; undefined for other commands. */
function inputKind(method: string, params: unknown): keyof InputSent | undefined {
  switch (method) {
    case 'Input.dispatchMouseEvent':
      return mouseKinds[(params as Protocol.Input.DispatchMouseEventRequest).type];
    case 'Input.dispatchKeyEvent':
      return keyKinds[(params as Protocol.Input.DispatchKeyEventRequest).type];
    case 'Input.insertText':
      return 'text';
    case 'Input.imeSetComposition':
      return 'composition';
  }
}
/**
 * A cleanup budget that runs only while no JavaScript dialog is open on the action's pages: Chrome
 * holds the replies to input a page was handling until its dialog closes. The budget restarts
 * when the dialog closes.
 */
class CleanupDeadline {
  private readonly controller = new AbortController();
  private readonly budget: number;
  private readonly paused: () => boolean;
  private end: number;
  private timer?: ReturnType<typeof setTimeout>;
  private unwatch?: () => void;
  private wasPaused = false;
  constructor(budget: number, paused: () => boolean, watch: (listener: () => void) => () => void) {
    this.budget = budget;
    this.paused = paused;
    this.end = performance.now() + budget;
    this.unwatch = watch(this.check);
    this.check();
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  /** Options for one wait. The signal enforces the budget; the timeout only bounds the timer. */
  get options(): WaitOptions {
    return { timeout: MAX_TIMEOUT, signal: this.controller.signal };
  }
  private readonly check = (): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.controller.signal.aborted) return;
    if (this.paused()) {
      this.wasPaused = true;
      return;
    }
    if (this.wasPaused) {
      this.wasPaused = false;
      this.end = performance.now() + this.budget;
    }
    const left = this.end - performance.now();
    if (left > 0) this.timer = setTimeout(this.check, left);
    else this.controller.abort(new TimeoutError('Input cleanup deadline exceeded'));
  };
  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.unwatch?.();
    this.unwatch = undefined;
  }
}
/**
 * Target sessions with an unsettled presentation-recovery screenshot attempt. Entries clear in
 * `.finally()` (on CDP reply or local `cleanupBudget` timeout), so coalescing spans consecutive
 * actions to limit concurrent screenshots without permanently disabling recovery if one reply never
 * arrives. Waiters receive the promise and re-check whether their input is still unanswered once it
 * settles.
 */
const inFlightRecoveries = new WeakMap<Session, Promise<void>>();
export class InputAction {
  readonly report: InputReport;
  readonly end: number;
  readonly behavior: InputBehavior;
  readonly options: InputOptions;
  readonly cleanup: Promise<InputCleanupReport>;
  private resolveCleanup!: (report: InputCleanupReport) => void;
  private documentGuard: () => void;
  private controller = new AbortController();
  private releases: InputRelease[] = [];
  private retained = new Set<InputRelease>();
  private acquired = false;
  private connections = new Set<Connection>();
  /** Sessions the action used, with the page each belonged to; known only while it lives. */
  private sessions = new Map<Session, InputPage | undefined>();
  /** IDs of this action's own requests, per connection, until they are answered. */
  private requests = new Map<Connection, Set<number>>();
  private recording = true;
  private recovery?: PresentationRecovery;
  /** When the action acquired input. */
  private started = 0;
  /**
   * Where planned delays count from: when the previous input was sent, or when the previous delay
   * was planned to end.
   */
  private paced?: number;
  /**
   * @internal Records a request of this action: its own sends and any command issued in its
   * async context, such as element preparation or a scope callback's raw command.
   */
  readonly recordRequest: RequestRecorder = (connection, id, method, session, params) => {
    if (!this.recording) return;
    // Cleanup covers every connection and session the action used, even one reached only by a
    // raw command.
    this.connections.add(connection);
    if (session) this.use(session);
    let ids = this.requests.get(connection);
    if (!ids) this.requests.set(connection, (ids = new Set()));
    // Long actions drop answered IDs as they go.
    else if (ids.size >= 1024) connection.outstanding(ids);
    ids.add(id);
    return {
      sent: () => {
        this.sending(method, params);
        if (session && method.startsWith('Input.')) this.recovery?.watch(connection, id, session);
      },
      replied: (late) => {
        this.recovery?.replied(id);
        this.replied(late);
      },
    };
  };
  private readonly replied = (late: boolean): void => {
    if (late && this.report.phase !== 'done') this.report.lateReplies++;
  };
  private failures: CleanupFailure[] = [];
  /** Caller-side timeout/abort errors for a normal-phase release still in flight on the wire. */
  private pendingReleases = new WeakSet<object>();
  /** Normal-phase release errors thrown before bytes reached the wire (retryable during cleanup). */
  private unsentReleases = new WeakSet<object>();
  /** @internal True when `error` came from a normal-phase `sendRelease` that never reached the wire. */
  isUnsentRelease(error: unknown): boolean {
    return !!error && typeof error === 'object' && this.unsentReleases.has(error);
  }
  private finishing?: Promise<InputCleanupReport>;
  private finished = false;
  private readonly cleanupBudget: number;
  private readonly commandBudget?: number;
  /** The budget that every cleanup step shares once the action is cleaning up. */
  private cleanupDeadline?: CleanupDeadline;
  private firstDispatchNotified = false;
  private moveDispatchDepth = 0;
  private readonly resources = new Map<
    string,
    {
      readonly value: unknown;
      readonly cleanup: (wait?: WaitOptions) => Promise<void> | void;
    }
  >();
  /** Trace notes recorded once per action. */
  private noted = new Set<string>();
  private stepQueue: Promise<unknown> = Promise.resolve();
  private activeStep = new AsyncLocalStorage<{ live: boolean }>();
  private stepOptions?: InputOptions;
  private stepEnd = Infinity;
  private stepCommandBudget?: number;
  private pointer?: Readonly<{ x: number; y: number; placed: boolean }>;
  private disposers: Array<() => void> = [];
  private inputDisposers: Array<() => void> = [];
  private watchedFrames = new Map<Session, Set<string | undefined>>();
  private tasks = new Set<Promise<unknown>>();
  track(task: Promise<unknown>): void {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
  }
  reason?: unknown;
  start(): void {
    this.acquired = true;
    this.started = performance.now();
    this.report.phase = 'running';
    const after = this.behavior.policy.presentationRecovery;
    if (after === false) return;
    const recovery = (this.recovery = new PresentationRecovery(
      after,
      (session) => this.recoverPresentation(session),
      (session) => pages(session).dialogOpen(session, this.sessions.get(session)),
    ));
    this.disposeWith(() => recovery.dispose());
  }
  /**
   * Draws a frame of the session's page so that Chrome delivers the input it holds back. Chrome
   * captures only top-level targets, so a frame's input recovers through a session of its page.
   * Sent outside the action request ledger so a stalled screenshot cannot block cleanup or lock
   * managed input on the connection; `Connection.drain()` still tracks the request on the wire.
   * Returns the unsettled attempt promise when coalesced behind an earlier screenshot for `target`.
   */
  private recoverPresentation(session: Session): Promise<void> | undefined {
    const target = pages(session).pageSession(session, this.sessions.get(session)) ?? session;
    const existing = inFlightRecoveries.get(target);
    if (existing) return existing;
    this.report.presentationRecoveries++;
    this.note('presentationRecovery');
    const flight = requestLedger
      .exit(() =>
        target.sendWith(
          'Page.captureScreenshot',
          { timeout: this.cleanupBudget },
          {
            format: 'jpeg',
            quality: 0,
            optimizeForSpeed: true,
          },
        ),
      )
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        inFlightRecoveries.delete(target);
      });
    inFlightRecoveries.set(target, flight);
    return undefined;
  }
  retain(release: InputRelease): void {
    this.retained.add(release);
  }
  observe(session: Session): void {
    this.behavior.coordinator?.assertReady();
    this.use(session);
  }
  /** Records a session the action used, and its page while that is still known. */
  private use(session: Session): void {
    this.connections.add(session.connection);
    if (!this.sessions.get(session)) this.sessions.set(session, pages(session).pageFor(session));
  }
  constructor(behavior: InputBehavior, action: string, options: InputOptions) {
    this.behavior = behavior;
    this.options = options;
    this.end = performance.now() + timeoutValue(options.timeout ?? 10000);
    this.commandBudget =
      options.commandTimeout === undefined
        ? undefined
        : timeoutValue(options.commandTimeout, 'commandTimeout');
    this.cleanupBudget = timeoutValue(options.cleanupTimeout ?? 5000);
    this.cleanup = new Promise((resolve) => {
      this.resolveCleanup = resolve;
    });
    this.documentGuard = behavior.snapshotGuard();
    this.pointer = behavior.pointer;
    this.report = {
      action,
      status: 'completed',
      seed: behavior.policy.seed,
      randomState: behavior.randomState,
      completedSegments: 0,
      events: 0,
      dispatched: 0,
      sent: {
        moves: 0,
        wheels: 0,
        presses: 0,
        keys: 0,
        characters: 0,
        releases: 0,
        text: 0,
        composition: 0,
      },
      skippedMoves: 0,
      lateReplies: 0,
      presentationRecoveries: 0,
      plannedMs: 0,
      actualMs: 0,
      trace: [],
      cleanupErrors: [],
      phase: 'queued',
      cleanup: 'pending',
    };
    this.syncPosition();
  }
  trackPointer(pointer: Readonly<{ x: number; y: number; placed: boolean }>): void {
    this.pointer = pointer;
  }
  private syncPosition(): void {
    if (this.pointer?.placed) this.report.finalPosition = { x: this.pointer.x, y: this.pointer.y };
    else delete this.report.finalPosition;
  }
  interrupt(error: unknown): void {
    if (this.controller.signal.aborted) return;
    this.reason = error;
    this.report.status = 'interrupted';
    this.syncPosition();
    if (this.report.phase !== 'done') {
      this.inputEnded();
      this.cleanupDeadline ??= this.deadline();
    }
    this.controller.abort(error);
  }
  /** Input has ended, and cleanup begins. */
  private inputEnded(): void {
    if (this.report.phase === 'running') this.report.actualMs = performance.now() - this.started;
    this.report.phase = 'cleaning';
    for (const dispose of this.inputDisposers.splice(0)) dispose();
  }
  /** The first cleanup failure that stands, as the cause of "Input cleanup failed". */
  get cleanupError(): unknown {
    return this.failures.find((failure) => !failure.dropped)?.error;
  }
  step(): WaitOptions {
    if (this.finishing) throw new InputBlockedError('Input action has ended');
    if (this.controller.signal.aborted) throw this.reason;
    if (this.failures.length)
      throw new InputBlockedError('Input cleanup failed', { cause: this.cleanupError });
    if (this.options.signal?.aborted) throw abortReason(this.options.signal);
    if (this.stepOptions?.signal?.aborted) throw abortReason(this.stepOptions.signal);
    const timeout = Math.min(this.end, this.stepEnd) - performance.now();
    if (timeout <= 0) throw new TimeoutError('Input deadline exceeded');
    return withSignal(
      withSignal({ timeout, signal: this.controller.signal }, this.options.signal),
      this.stepOptions?.signal,
    );
  }
  waitFor<T>(promise: Promise<T>): Promise<T> {
    try {
      return bounded(promise, this.step(), 'Input action');
    } catch (error) {
      void promise.catch(() => {});
      return Promise.reject(error);
    }
  }
  /** Checks that the action may go on, calling its guards with the checkpoint reached. */
  async check(checkpoint: InputCheckpoint = { type: 'step', phase: 'before' }): Promise<void> {
    this.step();
    this.behavior.guard();
    this.documentGuard();
    // Run nested element probes (`stepOptions.guard`) before the outer caller guard
    // (`options.guard`) so a synchronous outer DocumentPin check runs last right before dispatch.
    if (this.stepOptions?.guard)
      await this.waitFor(Promise.resolve().then(() => this.stepOptions!.guard!(checkpoint)));
    await this.waitFor(Promise.resolve().then(() => this.options.guard?.(checkpoint)));
    this.step();
    this.behavior.guard();
    this.documentGuard();
  }
  async send<M extends Command>(
    session: Session,
    method: M,
    ...params: Params<M>
  ): Promise<Result<M>> {
    return this.sendAcknowledged(session, method, undefined, ...params);
  }
  private get cleaning(): boolean {
    return this.report.phase !== 'running' || !!this.finishing || this.controller.signal.aborted;
  }
  private commandOptions(): WaitOptions {
    return narrower(narrower(this.step(), { timeout: this.commandBudget }), {
      timeout: this.stepCommandBudget,
    });
  }
  private async sendTracked<M extends Command>(
    session: Session,
    method: M,
    options: WaitOptions,
    hooks: {
      confirmed?: () => void;
      onSent?: () => void;
      onReplied?: (late: boolean, succeeded: boolean) => void;
      onLateReply?: (result: Result<M>) => void;
    },
    ...params: Params<M>
  ): Promise<Result<M>> {
    let observed = false;
    const confirm =
      hooks.confirmed &&
      (() => {
        if (observed) return;
        observed = true;
        hooks.confirmed!();
      });
    const realConnection = session.connection instanceof Connection;
    if (!realConnection) hooks.onSent?.();
    const ledgerOptions = this.ledger(
      options,
      confirm,
      realConnection ? hooks.onSent : undefined,
      hooks.onReplied,
    );
    if (hooks.onLateReply)
      ledgerOptions[ON_LATE_REPLY] = hooks.onLateReply as (result: unknown) => void;
    const result = await session.sendWith(method, ledgerOptions, ...params);
    confirm?.();
    return result;
  }
  /**
   * Observes a successful reply even when cancellation made the caller stop waiting for it.
   * Invokes `confirmed` at most once when the reply arrives; see {@link sendObserved} for
   * transport-dispatch (`onSent`) and late-reply callbacks.
   */
  async sendAcknowledged<M extends Command>(
    session: Session,
    method: M,
    confirmed: (() => void) | undefined,
    ...params: Params<M>
  ): Promise<Result<M>> {
    return this.sendObserved(session, method, { confirmed }, ...params);
  }
  /** @internal Sends a command with optional transport-dispatch (`onSent`), reply, and late-reply callbacks. */
  async sendObserved<M extends Command>(
    session: Session,
    method: M,
    hooks: {
      confirmed?: () => void;
      onSent?: () => void;
      onLateReply?: (result: Result<M>) => void;
    },
    ...params: Params<M>
  ): Promise<Result<M>> {
    const options = this.commandOptions();
    this.observe(session);
    return this.sendTracked(session, method, options, hooks, ...params);
  }
  /**
   * Sends a key or button release. During normal execution (`!cleanup && !this.cleaning`) it
   * obeys `commandTimeout`, the remaining action timeout and the action signal; if the caller
   * stops waiting after the command reached the wire, cleanup drains the reply under
   * `cleanupTimeout`. During cleanup or error unwinding it uses the independent cleanup budget.
   */
  async sendRelease<M extends Command>(
    session: Session,
    method: M,
    cleanup: boolean,
    ...params: Params<M>
  ): Promise<Result<M>> {
    if (cleanup || this.cleaning) return this.sendCleanup(session, method, ...params);
    const options = this.commandOptions();
    this.use(session);
    let sent = false;
    let replied = false;
    let settled = false;
    try {
      const result = await this.sendTracked(
        session,
        method,
        options,
        {
          onSent: () => {
            sent = true;
          },
          onReplied: (late, succeeded) => {
            replied = true;
            if (!succeeded && late)
              this.cleanupFailed(new Error(`${method} failed after interruption`), session);
          },
        },
        ...params,
      );
      settled = true;
      return result;
    } catch (error) {
      if (!sent && error && typeof error === 'object') {
        this.unsentReleases.add(error);
        throw error;
      }
      const waitEndedAfterSend =
        sent &&
        !replied &&
        !session.closed &&
        (error instanceof TimeoutError ||
          this.options.signal?.aborted ||
          this.stepOptions?.signal?.aborted ||
          this.controller.signal.aborted);
      if (!settled && waitEndedAfterSend && error && typeof error === 'object')
        this.pendingReleases.add(error);
      throw error;
    }
  }
  async sendCleanup<M extends Command>(
    session: Session,
    method: M,
    ...params: Params<M>
  ): Promise<Result<M>> {
    this.use(session);
    return this.withinCleanup((options) =>
      this.sendTracked(session, method, options, {}, ...params),
    );
  }
  /** @internal Marks pointer moves sent within `task` as primary action dispatch (e.g. Element.hover). */
  async withMoveDispatch<T>(task: () => Promise<T>): Promise<T> {
    this.moveDispatchDepth++;
    try {
      return await task();
    } finally {
      this.moveDispatchDepth--;
    }
  }
  /** @internal Notifies `onFirstDispatch` once for non-`Input.*` mutating RPCs executed inside this action. */
  notifyExternalDispatch(): void {
    if (this.firstDispatchNotified) return;
    this.firstDispatchNotified = true;
    this.options.onFirstDispatch?.();
    this.stepOptions?.onFirstDispatch?.();
  }
  /** @internal Retrieves a reusable resource scoped to this action. */
  getResource<T>(key: string): T | undefined {
    return this.resources.get(key)?.value as T | undefined;
  }
  /** @internal Stores an action-scoped resource whose `cleanup` runs on replace, delete, or finish. */
  setResource<T>(
    key: string,
    value: T,
    cleanup: (wait?: WaitOptions) => Promise<void> | void,
  ): void {
    const prev = this.resources.get(key);
    this.resources.set(key, { value, cleanup });
    if (prev && prev.value !== value) void Promise.resolve(prev.cleanup()).catch(() => {});
  }
  /** @internal Removes a scoped resource and invokes its cleanup callback. */
  deleteResource(key: string): void {
    const prev = this.resources.get(key);
    if (!prev) return;
    this.resources.delete(key);
    void Promise.resolve(prev.cleanup()).catch(() => {});
  }
  /** Counts an input command as it is sent; the next planned delay counts from now. */
  private sending(method: string, params: unknown): void {
    if (method === 'Input.dispatchDragEvent') {
      const dragType = (params as Protocol.Input.DispatchDragEventRequest | undefined)?.type;
      if (dragType && dragType !== 'dragCancel') {
        this.report.dispatched++;
        if (!this.firstDispatchNotified) {
          this.firstDispatchNotified = true;
          this.options.onFirstDispatch?.();
          this.stepOptions?.onFirstDispatch?.();
        }
      }
      this.paced = performance.now();
      return;
    }
    const kind = inputKind(method, params);
    if (!kind) return;
    this.report.sent[kind]++;
    if (kind !== 'moves' && kind !== 'wheels') {
      this.report.dispatched++;
    }
    // Keep public report.dispatched excluding moves/wheels, while letting standalone move/scroll
    // actions and explicit Element.hover movements fire onFirstDispatch on their first real packet
    // (excluding preparatory wheelIntoView pointer moves).
    const action = this.report.action;
    const isActionDispatch =
      (kind !== 'moves' && kind !== 'wheels') ||
      (kind === 'moves' && (action === 'move' || this.moveDispatchDepth > 0)) ||
      (kind === 'wheels' && action === 'scroll');
    if (isActionDispatch && !this.firstDispatchNotified) {
      this.firstDispatchNotified = true;
      this.options.onFirstDispatch?.();
      this.stepOptions?.onFirstDispatch?.();
    }
    this.paced = performance.now();
  }
  /**
   * Releases remote objects of the action. Objects of a destroyed context or a closed session are
   * already gone; any other failure is a cleanup failure.
   */
  async releaseObjects(
    session: Session,
    objects: { objectGroup: string },
    bestEffort = false,
    wait?: WaitOptions,
  ): Promise<void> {
    if (bestEffort) {
      if (session.closed) return;
      const sending = requestLedger
        .exit(() =>
          session.sendWith('Runtime.releaseObjectGroup', { timeout: this.cleanupBudget }, objects),
        )
        .catch(() => {});
      // Do not keep an interrupted action's task promise alive waiting on best-effort GC cleanup
      // unless the caller supplies an explicit cleanup budget (such as `finish()`'s shared deadline).
      const waitBudget =
        wait ??
        (this.controller.signal.aborted
          ? undefined
          : this.cleaning
            ? this.cleanupDeadline?.options
            : { signal: this.controller.signal });
      if (waitBudget) await bounded(sending, waitBudget).catch(() => {});
      return;
    }
    try {
      await this.sendCleanup(session, 'Runtime.releaseObjectGroup', objects);
    } catch (error) {
      if (!session.closed && !isObjectGone(error)) this.cleanupFailed(error, session);
    }
  }
  /**
   * @internal Best-effort release for read-only probe handles (such as element/pointer probes):
   * bounded by the cleanup deadline and still tracked on the wire by `Connection.drain()`, but
   * sent outside this action's request ledger so a protocol error, timeout, or session detach
   * never permanently blocks managed input on the connection.
   */
  releaseReadObjects(
    session: Session,
    objects: { objectGroup: string },
    wait?: WaitOptions,
  ): Promise<void> {
    return this.releaseObjects(session, objects, true, wait);
  }
  /** Records the request ID so that cleanup can wait for this action's own late replies. */
  private ledger(
    options: WaitOptions,
    confirmed?: () => void,
    onSent?: () => void,
    onReplied?: (late: boolean, succeeded: boolean) => void,
  ): LedgerOptions {
    if (!confirmed && !onSent && !onReplied)
      return { ...options, [REQUEST_LEDGER]: this.recordRequest };
    return {
      ...options,
      [REQUEST_LEDGER]: (...args) => {
        const recorded = this.recordRequest(...args);
        return {
          sent: () => {
            recorded?.sent?.();
            onSent?.();
          },
          replied: (late, succeeded) => {
            recorded?.replied?.(late, succeeded);
            onReplied?.(late, succeeded);
            if (succeeded) confirmed?.();
          },
        };
      },
    };
  }
  /**
   * Runs one cleanup wait. While the action is cleaning up, all waits share one budget; before
   * that, and once the action has finished, each wait has a budget of its own.
   */
  private async withinCleanup<T>(wait: (options: WaitOptions) => Promise<T>): Promise<T> {
    const shared =
      this.report.phase === 'cleaning' && !this.finished
        ? (this.cleanupDeadline ??= this.deadline())
        : undefined;
    const deadline = shared ?? this.deadline();
    try {
      return await wait(deadline.options);
    } finally {
      if (!shared) deadline.dispose();
    }
  }
  private deadline(): CleanupDeadline {
    return new CleanupDeadline(
      this.cleanupBudget,
      () => {
        const open = this.dialogOpen();
        if (open) this.noteOnce('dialogWait');
        return open;
      },
      (listener) => {
        const offs = [...this.connections].map((c) => inputCoordinator(c).onPages(listener));
        return () => offs.forEach((off) => off());
      },
    );
  }
  /** Whether a JavaScript dialog is open on a page the action used. */
  private dialogOpen(): boolean {
    for (const [session, page] of this.sessions)
      if (pages(session).dialogOpen(session, page)) return true;
    return false;
  }
  /**
   * Registers how to restore input state that `session` holds; a failed release is a cleanup
   * failure.
   */
  release(
    task: (cleanup: boolean) => Promise<void>,
    options: { session?: Session } = {},
  ): InputRelease {
    this.step();
    if (options.session) this.use(options.session);
    let forgotten = false,
      pending: Promise<void> | undefined;
    const release: InputRelease = {
      forget() {
        forgotten = true;
      },
      run: (cleanup = false) => {
        if (forgotten) return Promise.resolve();
        if (!pending) {
          const inCleanup = cleanup || this.cleaning;
          if (!inCleanup) this.step();
          pending = (async () => {
            try {
              await task(inCleanup);
            } catch (error) {
              if (!inCleanup && this.isUnsentRelease(error)) {
                pending = undefined;
                throw error;
              }
              const inFlight =
                !inCleanup &&
                !!error &&
                typeof error === 'object' &&
                this.pendingReleases.has(error);
              if (!inFlight) this.cleanupFailed(error, options.session);
              if (inCleanup) return;
              throw error;
            }
          })();
          void pending.catch(() => {});
        }
        return cleanup ? pending.catch(() => {}) : pending;
      },
    };
    this.releases.push(release);
    return release;
  }
  /**
   * Records a failed cleanup step. Whether it blocks managed input is decided once the action's
   * replies have settled, as a closed page takes its input state with it; after the action has
   * finished, at once.
   */
  private cleanupFailed(error: unknown, session?: Session): void {
    const page = session && (this.sessions.get(session) ?? pages(session).pageFor(session));
    const failure: CleanupFailure = { error, page, sessionEnded: !!session?.closed };
    this.failures.push(failure);
    if (!this.finished) this.report.cleanupErrors.push(String(error));
    else this.decide(failure, !!page?.destroyed);
  }
  /**
   * A closed page needs no block. A step that failed only because its page closed, such as a
   * request the page never answered, is no failure: the page's input state ended with it.
   */
  private decide(failure: CleanupFailure, pageClosed: boolean): void {
    const coordinator = this.behavior.coordinator;
    if (pageClosed) {
      if (failure.sessionEnded) failure.dropped = true;
      this.noteOnce('pageClosed');
    } else coordinator?.block(failure.error);
  }
  /**
   * Whether the page closed. Once a session the action used on it has ended, the page's
   * destruction may still be on its way; it is awaited within the cleanup budget.
   */
  private async pageClosed(
    page: InputPage | undefined,
    deadline: CleanupDeadline,
  ): Promise<boolean> {
    if (!page) return false;
    const ended = [...this.sessions].find(([session, owner]) => owner === page && session.closed);
    const connection = ended?.[0].connection;
    if (!page.destroyed && connection && !connection.closed && !deadline.signal.aborted)
      await new Promise<void>((resolve) => {
        const done = () => {
          off();
          deadline.signal.removeEventListener('abort', done);
          resolve();
        };
        const off = inputCoordinator(connection).onPages(() => {
          if (page.destroyed || connection.closed) done();
        });
        deadline.signal.addEventListener('abort', done, { once: true });
      });
    return page.destroyed;
  }
  /**
   * Waits for the action's own replies on the connection, including requests whose caller stopped
   * waiting; unrelated commands keep their own lifecycle. A session that detached never answers;
   * its requests fail like a cleanup step on that session.
   */
  private async drain(connection: Connection, deadline: CleanupDeadline): Promise<void> {
    const ids = this.requests.get(connection);
    try {
      while (ids && connection.outstanding(ids)) {
        await connection.drainRequests(ids, deadline.options);
        for (const id of connection.unanswerable(ids)) {
          const session = [...this.sessions.keys()].find(
            (session) => session.connection === connection && session.id === id,
          );
          this.cleanupFailed(
            session?.closeReason ??
              new SessionEndedError('detached', '', {
                sessionId: id,
                detail: 'detached before replying',
              }),
            session,
          );
        }
      }
    } catch (error) {
      const summary =
        ids && error instanceof TimeoutError ? connection.outstandingSummary(ids) : '';
      this.cleanupFailed(
        summary && error instanceof TimeoutError
          ? new TimeoutError(`${error.message} (pending: ${summary})`, { cause: error })
          : error,
      );
    }
  }
  perform(
    options: InputOptions,
    task: (action: InputAction) => Promise<void>,
  ): Promise<InputReport> {
    if (this.finishing) return Promise.reject(new InputBlockedError('Input action has ended'));
    const end =
      options.timeout === undefined ? Infinity : performance.now() + timeoutValue(options.timeout);
    const commandBudget =
      options.commandTimeout === undefined
        ? undefined
        : timeoutValue(options.commandTimeout, 'commandTimeout');
    const execute = async () => {
      const previous = this.stepOptions,
        previousEnd = this.stepEnd,
        previousCommandBudget = this.stepCommandBudget;
      this.stepOptions = {
        ...options,
        ...withSignal({ signal: previous?.signal }, options.signal),
        guard: async (checkpoint) => {
          // Run the nested element guard (such as focus or hit-test probes) before the outer
          // caller guard so a synchronous outer DocumentPin check runs once right before dispatch.
          await options.guard?.(checkpoint);
          await previous?.guard?.(checkpoint);
        },
        onFirstDispatch:
          previous?.onFirstDispatch || options.onFirstDispatch
            ? () => {
                previous?.onFirstDispatch?.();
                options.onFirstDispatch?.();
              }
            : undefined,
      };
      this.stepEnd = Math.min(previousEnd, end);
      this.stepCommandBudget = narrower(
        { timeout: previousCommandBudget },
        { timeout: commandBudget },
      ).timeout;
      try {
        await this.check({ type: 'step', phase: 'before' });
        await task(this);
        await this.check({ type: 'step', phase: 'after' });
        this.syncPosition();
        return this.report;
      } catch (error) {
        this.interrupt(error);
        throw error;
      } finally {
        this.stepOptions = previous;
        this.stepEnd = previousEnd;
        this.stepCommandBudget = previousCommandBudget;
      }
    };
    const reentrant = this.activeStep.getStore()?.live;
    const next = reentrant
      ? execute()
      : this.stepQueue.then(() => {
          const token = { live: true };
          return this.activeStep.run(token, async () => {
            try {
              return await execute();
            } finally {
              token.live = false;
            }
          });
        });
    if (!reentrant) this.stepQueue = next;
    this.track(next);
    const waiting = bounded(
      // A queued child signal/deadline also stops the containing scope immediately.
      next,
      withSignal(
        withSignal(
          {
            timeout: Math.max(0, Math.min(this.end, end) - performance.now()),
            signal: this.controller.signal,
          },
          this.options.signal,
        ),
        options.signal,
      ),
      'Input step',
    ).catch((error) => {
      this.interrupt(error);
      throw error;
    });
    void waiting.catch(() => {});
    return waiting;
  }
  async flush(): Promise<void> {
    await this.waitFor(this.stepQueue.then(() => {}));
  }
  disposeWith(task: () => void): void {
    this.disposers.push(task);
  }
  /**
   * Watches `session` for navigation/detach with a single listener pair per session. When
   * `frameId` is omitted (raw sessions), ignores unrelated child-frame navigations/detaches while
   * still interrupting when the session's own root/top document navigates or detaches.
   */
  watch(session: Session, frameId?: string, options?: { onlyIfUnwatched?: boolean }): void {
    let frames = this.watchedFrames.get(session);
    if (frames) {
      if (options?.onlyIfUnwatched || frames.has(frameId)) return;
      this.observe(session);
      frames.add(frameId);
      return;
    }
    this.observe(session);
    this.watchedFrames.set(session, (frames = new Set([frameId])));
    const matchesRawRoot = (candidateId: string, parentId?: string): boolean =>
      session instanceof TargetSession ? candidateId === session.targetId || !parentId : !parentId;
    this.inputDisposers.push(
      session.disconnected.on((error) => this.interrupt(error)),
      session.on('Page.frameNavigated', ({ frame }) => {
        if (
          frames!.has(frame.id) ||
          (frames!.has(undefined) && matchesRawRoot(frame.id, frame.parentId))
        ) {
          this.interrupt(
            new StaleElementError('Document changed during input', { reason: 'context-gone' }),
          );
        }
      }),
      session.on('Page.frameDetached', (event) => {
        if (
          frames!.has(event.frameId) ||
          (frames!.has(undefined) &&
            (!(session instanceof TargetSession) || event.frameId === session.targetId))
        ) {
          this.interrupt(
            new StaleElementError('Frame detached during input', { reason: 'frame-detached' }),
          );
        }
      }),
    );
  }
  finish(): Promise<InputCleanupReport> {
    return (this.finishing ??= (async () => {
      this.inputEnded();
      if (this.acquired) this.behavior.coordinator?.cleaningStarted();
      const deadline = (this.cleanupDeadline ??= this.deadline());
      // Standalone down() transfers ownership only after the complete action succeeds.
      const keep = () => this.report.status === 'completed' && !this.failures.length;
      try {
        if (this.tasks.size) {
          try {
            await bounded(
              Promise.allSettled([...this.tasks]),
              deadline.options,
              'Input task cleanup',
            );
          } catch (error) {
            this.cleanupFailed(error);
          }
        }
        for (const release of [...this.releases].reverse())
          if (!this.retained.has(release) || !keep()) await release.run(true);
        if (this.resources.size) {
          const entries = [...this.resources.values()];
          this.resources.clear();
          await Promise.all(
            entries.map((entry) =>
              Promise.resolve(entry.cleanup(deadline.options)).catch(() => {}),
            ),
          );
        }
        for (const connection of this.connections) await this.drain(connection, deadline);
        for (const release of [...this.retained].reverse()) {
          if (keep()) release.forget();
          else await release.run(true);
        }
        // Decide connection blocks once all releases and replies have settled.
        for (const failure of this.failures)
          this.decide(failure, await this.pageClosed(failure.page, deadline));
      } finally {
        deadline.dispose();
        this.finished = true;
        if (this.acquired) this.behavior.coordinator?.cleaningFinished();
        for (const dispose of this.disposers) dispose();
        this.recording = false;
      }
      const failures = this.failures.filter((failure) => !failure.dropped);
      this.report.cleanupErrors = failures.map((failure) => String(failure.error));
      this.report.cleanup = failures.length
        ? [...this.connections].some((c) => c.closed)
          ? 'disconnected'
          : 'failed'
        : 'completed';
      if (this.report.cleanup !== 'completed') this.report.status = 'interrupted';
      this.syncPosition();
      this.report.phase = 'done';
      const result: InputCleanupReport = {
        status: this.report.cleanup,
        report: structuredClone(this.report),
      };
      this.resolveCleanup(result);
      return result;
    })());
  }
  /** A trace entry that is not an input event. */
  note(type: string): void {
    if (this.report.trace.length < 2000) this.report.trace.push({ type });
  }
  private noteOnce(type: string): void {
    if (this.noted.has(type)) return;
    this.noted.add(type);
    this.note(type);
  }
  record(type: string, fields: { x?: number; y?: number; delay?: number } = {}): void {
    this.report.events++;
    if (this.report.trace.length < 2000) this.report.trace.push({ type, ...fields });
  }
  /** Waits `ms`, as a scope callback asks; the next planned delay counts from its end. */
  async wait(ms: number): Promise<void> {
    timeoutValue(ms, 'wait');
    await this.waitUntil(performance.now() + ms, ms);
  }
  /**
   * Waits for a planned delay. It counts from when the previous input was sent, or from the
   * planned end of the previous delay, so time spent waiting for Chrome's replies counts toward it.
   * Never waits past `limit`, a performance.now() time.
   */
  async pace(ms: number, limit = Infinity): Promise<void> {
    timeoutValue(ms, 'pace');
    await this.waitUntil(Math.min((this.paced ?? performance.now()) + ms, limit), ms);
  }
  /**
   * Starts a planned sequence: its first delay counts from now, not from earlier input, so time the
   * action spent on other work does not make the sequence late.
   */
  startPlan(): void {
    this.paced = performance.now();
  }
  /** Whether a planned delay of `ms` would already have passed. */
  overdue(ms: number): boolean {
    const now = performance.now();
    return (this.paced ?? now) + ms <= now;
  }
  private async waitUntil(due: number, planned: number): Promise<void> {
    await this.check({ type: 'step', phase: 'pause' });
    if (planned) {
      this.report.plannedMs += planned;
      if (this.report.trace.length < 2000)
        this.report.trace.push({ type: 'pause', delay: planned });
      const left = Math.min(due, this.end) - performance.now();
      if (left > 0) await this.waitFor(delay(left, this.step().signal));
    }
    this.paced = due;
    await this.check({ type: 'step', phase: 'pause' });
  }
}
