/**
 * Single-owner MCP tool execution kernel (internal package module; not re-exported from public entry points):
 * - `ToolExecution` owns one absolute deadline, cancellation propagation, dynamic total-budget
 *   tightening (`limitTotal`) vs local slice caps (`cap`), single-timer approval/preparation guards,
 *   and independent bounded cleanup (`cleanup`).
 * - `DispatchLedger` owns step-level and request-level side-effect facts (transport dispatch,
 *   confirmed no-op rollback without erasing prior steps, unrecovered resource creation, and
 *   action completion) and derives uniform `dispatch` / `retryable` / `failedPhase` error fields.
 *
 * Strictly one-way dependency: MCP -> Page/DOM/Input -> Protocol (lower layers never import this).
 */
import { TimeoutError } from '../errors.ts';
import { requestLedger, withSentHook } from '../protocol/connection.ts';
import { abortReason, bounded, boundedSignal, timeoutValue, type WaitOptions } from '../utils.ts';
import type { BrowserActionContext } from './session.ts';

export interface ToolExecutionOptions {
  /** Initial (or maximum candidate) total timeout in ms; omit for unbounded (session operationTimeout only). */
  timeout?: number;
  /** External request cancellation signal (e.g. MCP `context.mcpReq.signal`). */
  signal: AbortSignal;
  /** Human-readable operation label used in `TimeoutError` messages. */
  label: string;
}

export type ExecutionPhase = 'preflight' | 'action' | 'wait' | 'expect' | 'save' | 'snapshot';

/**
 * Single deadline & cancellation owner for one MCP tool invocation from queue entry through
 * preparation, approval, dispatch, expectation verification, and follow-up snapshot.
 */
export class ToolExecution {
  readonly startedAt: number;
  readonly label: string;
  readonly externalSignal: AbortSignal;
  private deadline: number | undefined;
  private readonly deadlineController = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private linkedSignal: AbortSignal | undefined;
  private _signal: AbortSignal;
  private _cancelSignal: AbortSignal;
  private disposed = false;

  constructor(options: ToolExecutionOptions) {
    this.startedAt = performance.now();
    this.label = options.label;
    this.externalSignal = options.signal;
    this._cancelSignal = options.signal;
    this._signal = AbortSignal.any([options.signal, this.deadlineController.signal]);
    if (options.timeout !== undefined) {
      const ms = timeoutValue(options.timeout);
      this.deadline = this.startedAt + ms;
      this.armTimer();
    }
  }

  /** Combined cancellation + deadline signal (used for queue/setup eviction and abort checks). */
  get signal(): AbortSignal {
    return this._signal;
  }

  /** Cancellation-only signal (external + session lifetime/safety timeout, excluding local deadline). */
  get cancelSignal(): AbortSignal {
    return this._cancelSignal;
  }

  /** Links a session-scoped cancellation signal (e.g. lifetime + `operationTimeout`) into this execution. */
  linkSignal(signal: AbortSignal): void {
    if (
      signal === this._signal ||
      signal === this._cancelSignal ||
      signal === this.externalSignal ||
      signal === this.linkedSignal
    ) {
      return;
    }
    this.linkedSignal = signal;
    this._cancelSignal = AbortSignal.any([this.externalSignal, signal]);
    this._signal = AbortSignal.any([this.externalSignal, this.deadlineController.signal, signal]);
  }

  /**
   * Tightens the total budget measured from the original `startedAt` timestamp (e.g. after
   * dynamic default timeout resolution in `browser_act`). Never extends an existing deadline.
   */
  limitTotal(totalMs: number): void {
    const nextDeadline = this.startedAt + timeoutValue(totalMs);
    if (this.deadline === undefined || nextDeadline < this.deadline) {
      this.deadline = nextDeadline;
      this.armTimer();
    }
    this.remainingMs();
  }

  /** Returns remaining whole ms (or `undefined` when unbounded), throwing on abort or expiry. */
  remainingMs(extraSignal?: AbortSignal): number | undefined {
    // External cancellation always takes precedence over local deadline timeout.
    if (this.externalSignal.aborted) throw abortReason(this.externalSignal);
    if (extraSignal?.aborted) throw abortReason(extraSignal);
    if (this.linkedSignal?.aborted) throw abortReason(this.linkedSignal);
    if (this.deadlineController.signal.aborted) throw abortReason(this.deadlineController.signal);
    if (this.deadline === undefined) return undefined;
    const left = this.deadline - performance.now();
    if (left <= 0) {
      const err = new TimeoutError(`${this.label} timed out`);
      if (!this.deadlineController.signal.aborted) this.deadlineController.abort(err);
      throw err;
    }
    return Math.ceil(left);
  }

  /**
   * Returns a fresh `WaitOptions` slice for the next step from the remaining total budget.
   * Carries `timeout` for the local tool deadline and `cancelSignal` for hard cancellation so
   * post-completion teardown (e.g. `InputAction.finish()` after input succeeded) retains its own
   * cleanup budget while every subsequent step still sees the elapsed tool deadline immediately.
   */
  remaining(extraSignal?: AbortSignal): WaitOptions {
    const timeout = this.remainingMs(extraSignal);
    const signal = this.combineCancelSignal(extraSignal);
    return {
      ...(timeout !== undefined ? { timeout } : {}),
      signal,
    };
  }

  /**
   * Returns a locally capped `WaitOptions` slice from NOW (`<= maxMs`), never exceeding the
   * remaining total budget and never extending `this.deadline`.
   */
  cap(maxMs: number, extraSignal?: AbortSignal): WaitOptions {
    const capped = timeoutValue(maxMs);
    const base = this.remaining(extraSignal);
    return {
      ...base,
      timeout: base.timeout === undefined ? capped : Math.min(base.timeout, capped),
    };
  }

  /**
   * Independent, bounded cleanup options (`<= maxMs`) decoupled from the tool's own deadline
   * so post-timeout teardown (probe disarm, handle release, key/button cleanup) can still run.
   */
  cleanup(maxMs: number): WaitOptions {
    const timeout = timeoutValue(maxMs);
    return this.externalSignal.aborted ? { timeout } : { timeout, signal: this.externalSignal };
  }

  /** Adapts this execution into a `() => WaitOptions` budget stepper for existing sub-APIs. */
  step(extraSignal?: AbortSignal): () => WaitOptions {
    return () => this.remaining(extraSignal);
  }

  /**
   * Evaluates remaining budget BEFORE starting `start()`, bounds the resulting promise to that
   * slice, and re-checks remaining budget upon resolution.
   */
  async runBounded<T>(
    start: () => Promise<T>,
    label = this.label,
    extraSignal?: AbortSignal,
  ): Promise<T> {
    const slice = this.remaining(extraSignal);
    const value = await bounded(start(), slice, label);
    this.remaining(extraSignal);
    return value;
  }

  /**
   * Evaluates remaining budget BEFORE invoking `task(signal)` with a single-timer `TimeoutError`
   * signal (preserving external abort reasons), and re-checks remaining budget upon resolution.
   */
  async boundedSignal<T>(
    task: (signal: AbortSignal) => Promise<T>,
    label = this.label,
    extraSignal?: AbortSignal,
  ): Promise<T> {
    const slice = this.remaining(extraSignal);
    const value = await boundedSignal(task, slice, label);
    this.remaining(extraSignal);
    return value;
  }

  /** Runs a host `beforeAction` approval hook under this execution's deadline and cancellation. */
  async guard(
    guardAction: (ctx: BrowserActionContext) => Promise<void>,
    ctx: Omit<BrowserActionContext, 'signal'>,
    extraSignal?: AbortSignal,
  ): Promise<void> {
    await this.boundedSignal(
      (approvalSignal) => guardAction({ ...ctx, signal: approvalSignal }),
      'Action approval',
      extraSignal,
    );
  }

  /** Cancels the internal deadline timer once the tool invocation finishes. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private combineCancelSignal(extraSignal?: AbortSignal): AbortSignal {
    if (
      !extraSignal ||
      extraSignal === this._signal ||
      extraSignal === this._cancelSignal ||
      extraSignal === this.externalSignal ||
      extraSignal === this.linkedSignal
    ) {
      return this._cancelSignal;
    }
    return AbortSignal.any([this._cancelSignal, extraSignal]);
  }

  private armTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || this.deadline === undefined) return;
    if (this.externalSignal.aborted || this.deadlineController.signal.aborted) return;
    const delayMs = this.deadline - performance.now();
    if (delayMs <= 0) {
      this.deadlineController.abort(new TimeoutError(`${this.label} timed out`));
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (
        !this.disposed &&
        !this.externalSignal.aborted &&
        !this.deadlineController.signal.aborted
      ) {
        this.deadlineController.abort(new TimeoutError(`${this.label} timed out`));
      }
    }, Math.ceil(delayMs));
  }
}

/**
 * Single source of truth for transport dispatch facts, confirmed no-op rollback, unrecovered
 * resource creation (e.g. failed tab rollback during `open`), and completion state across a tool
 * call or multi-step batch. Navigation baselines stay independent of this ledger.
 */
export class DispatchLedger {
  private _dispatched = false;
  private _stepDispatched = false;
  private _prevDispatched = false;
  private _unrecoveredResource = false;
  private _actionCompleted = false;
  phase: ExecutionPhase = 'preflight';

  /** True iff at least one step/action left confirmed or uncertain target side-effect risk. */
  get dispatched(): boolean {
    return this._dispatched;
  }

  /** True iff the current step/action sent a potentially mutating command (not yet confirmed no-op). */
  get stepDispatched(): boolean {
    return this._stepDispatched;
  }

  /**
   * True whenever automatic retry must be forbidden because target commands reached the transport
   * or an auxiliary created resource could not be rolled back cleanly. Zero-side-effect actions
   * (e.g. `back` with `moved: false`, or pure-`wait` / empty-`type` batches) leave this `false`
   * even after completing so `toolError()` retains its natural error-type classification (e.g.
   * `ActionBlockedError` and `TypeError` stay `retryable: false`, while `TimeoutError` stays
   * `retryable: true`).
   */
  get retryForbidden(): boolean {
    return this._dispatched || this._unrecoveredResource;
  }

  /** Starts a new step in a batch, snapshotting prior cumulative dispatch risk for no-op rollback. */
  beginStep(): void {
    this._prevDispatched = this._dispatched;
    this._stepDispatched = false;
  }

  /** Records that a real potentially side-effecting command cleared `beforeSend` and hit transport. */
  markDispatched(): void {
    this._stepDispatched = true;
    this._dispatched = true;
  }

  /**
   * Reverts ONLY the current step's dispatch fact when the target explicitly confirmed zero
   * mutation (e.g. `Element.select` returning `lastSelectNoOp`). Never erases earlier steps' facts.
   */
  confirmStepNoOp(): void {
    this._stepDispatched = false;
    this._dispatched = this._prevDispatched;
  }

  /**
   * Records that an auxiliary resource created during the action (such as a blank tab in `open`)
   * could not be confirmed closed on rollback: forbids auto-retry without falsely claiming target
   * navigation dispatched.
   */
  markUnrecoveredResource(): void {
    this._unrecoveredResource = true;
  }

  /** Marks primary action completion (entering `expect`, `save`, or `snapshot`). */
  markActionCompleted(dispatched?: boolean): void {
    this._actionCompleted = true;
    if (dispatched === true) this._dispatched = true;
  }

  /** Attaches a `REQUEST_LEDGER` sent hook recording transport dispatch strictly after `beforeSend`. */
  sentHook<T extends WaitOptions>(options: T, onSent?: () => void): T {
    return withSentHook(options, () => {
      this.markDispatched();
      onSent?.();
    }) as T;
  }

  /**
   * Tracks real transport dispatch across all CDP commands issued inside `fn` (via `requestLedger`),
   * optionally filtered by CDP method name so read-only probes never count as mutations.
   */
  track<T>(fn: () => Promise<T>, matches?: (method: string) => boolean): Promise<T> {
    const outer = requestLedger.getStore();
    return requestLedger.run((...args) => {
      const recorded = outer?.(...args);
      if (matches && !matches(args[2])) return recorded;
      return {
        sent: () => {
          recorded?.sent?.();
          this.markDispatched();
        },
        replied: recorded?.replied,
      };
    }, fn);
  }

  /**
   * Derives uniform `dispatch`, `retryable`, and optional `failedPhase` / `actionCompleted` /
   * `hint` fields from recorded execution facts without masking non-retryable pre-dispatch errors.
   */
  errorFields(options?: {
    hint?: string;
    includePhase?: boolean;
    includeCompleted?: boolean;
  }): Record<string, unknown> {
    return {
      ...(this._dispatched ? { dispatch: 'sent' } : {}),
      ...(this.retryForbidden ? { retryable: false } : {}),
      ...(options?.includeCompleted ? { actionCompleted: this._actionCompleted } : {}),
      ...(options?.includePhase && this.phase !== 'action' ? { failedPhase: this.phase } : {}),
      ...(this.retryForbidden && options?.hint ? { hint: options.hint } : {}),
    };
  }
}
