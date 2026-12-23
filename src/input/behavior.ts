import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { abortReason, deviceScaleFactorFromMetrics } from '../utils.ts';
import { TimeoutError } from '../errors.ts';
import { requestLedger } from '../protocol/connection.ts';
import type { Protocol } from 'devtools-protocol';
import {
  InputActionError,
  InputBlockedError,
  InputCoordinator,
  type FillCadence,
  type FillPolicyCadence,
  type InputCheckpoint,
  type InputCleanupReport,
  type InputOptions,
  type InputPolicy,
  type InputReport,
  type InputSent,
  type KeyDelayFn,
} from './coordinator.ts';
import { InputAction } from './action.ts';

export {
  InputActionError,
  InputBlockedError,
  InputCoordinator,
  type FillCadence,
  type FillPolicyCadence,
  type InputCheckpoint,
  type InputCleanupReport,
  type InputOptions,
  type InputPolicy,
  type InputReport,
  type InputSent,
  type KeyDelayFn,
};
/** @internal */
export { inputCoordinator } from './coordinator.ts';
/** Fields whose absence means automatic planning or no adjustment. */
type Optional = 'moveDuration' | 'moveSteps' | 'scrollSteps' | 'wheelNotch' | 'pointerGrid';
type ResolvedInputPolicy = Omit<Required<InputPolicy>, Optional> & Pick<InputPolicy, Optional>;
const defaults = {
  mode: 'instant' as 'instant' | 'human',
  pause: [0, 15] as [number, number],
  pressDelay: [25, 70] as [number, number],
  keyDelay: [35, 110] as [number, number] | KeyDelayFn,
  wheelProfile: 'trackpad' as 'trackpad' | 'wheel',
  targetInset: 0.2,
  typing: 'auto' as 'auto' | 'keys' | 'insertText',
  scroll: 'auto' as 'auto' | 'wheel' | 'dom',
  presentationRecovery: 250 as number | false,
  lateMoves: 'send' as 'send' | 'skip',
  activateTab: 'auto' as 'auto' | 'never',
  fillCadence: 'instant' as FillPolicyCadence,
  fillDelay: [12, 36] as [number, number],
} satisfies Omit<ResolvedInputPolicy, 'seed'>;
function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => clonePlain(item)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, clonePlain(entry)]),
    ) as T;
  return value;
}
/** @internal Copies an InputPolicy without structuredClone so function fields such as keyDelay survive. */
export function cloneInputPolicy<T extends InputPolicy | undefined>(policy: T): T {
  return clonePlain(policy);
}
function assertOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  message: string,
): void {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value))
    throw new TypeError(message);
}
function validateRange(
  value: unknown,
  name: string,
  bounds: { min: number; max?: number; integer?: boolean },
): void {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new RangeError(`Invalid ${name} range`);
  }
  const [lo, hi] = value;
  const max = bounds.max ?? Infinity;
  if (
    typeof lo !== 'number' ||
    typeof hi !== 'number' ||
    !Number.isFinite(lo) ||
    !Number.isFinite(hi) ||
    lo < bounds.min ||
    hi > max ||
    hi < lo ||
    (bounds.integer && (!Number.isInteger(lo) || !Number.isInteger(hi)))
  ) {
    throw new RangeError(`Invalid ${name} range`);
  }
}
/** @internal Validates a `FillCadence` or `FillPolicyCadence` value. */
export function validateFillCadence(value: unknown, allowAuto = false): void {
  if (value === 'instant' || value === 'chunked') return;
  if (allowAuto && value === 'auto') return;
  throw new TypeError('Invalid fillCadence');
}
/** @internal Resolves effective `FillCadence` from policy + per-call override + text shape. */
export function resolveEffectiveFillCadence(
  policy: Pick<ResolvedInputPolicy, 'mode' | 'fillCadence'>,
  explicit: FillCadence | undefined,
  text: string,
): FillCadence {
  if (explicit !== undefined) return explicit;
  const configured = policy.fillCadence;
  if (configured === 'auto') {
    return policy.mode === 'human' &&
      (text.includes('\n') || text.includes('\r') || Array.from(text).length >= 80)
      ? 'chunked'
      : 'instant';
  }
  return configured;
}
/** @internal Validates a `[min, max]` keyDelay tuple (0–3000 ms) or custom callback. */
export function validateKeyDelay(value: [number, number] | KeyDelayFn): void {
  if (typeof value === 'function') return;
  validateRange(value, 'keyDelay', { min: 0, max: 3000 });
}
/** @internal Rejects a policy configure() would reject; returns a copy to keep. */
export function checkedInputPolicy(policy: InputPolicy): InputPolicy {
  new InputBehavior(
    (task) => task(),
    () => {},
  ).configure(policy);
  return cloneInputPolicy(policy);
}
export class InputBehavior {
  policy: ResolvedInputPolicy;
  /** @internal Modifier state shared by this behavior's mouse and keyboard. */
  modifiers = 0;
  private state: number;
  lastReport?: InputReport;
  private active = new Set<InputAction>();
  private context = new AsyncLocalStorage<InputAction>();
  get current(): InputAction | undefined {
    return this.context.getStore();
  }
  readonly run: <T>(task: () => Promise<T>) => Promise<T>;
  readonly guard: () => void;
  readonly snapshotGuard: () => () => void;
  readonly prepare: (action: InputAction) => Promise<void>;
  coordinator?: InputCoordinator;
  /** @internal Confirmed pointer state shared with this behavior's Mouse or InputScope. */
  pointer?: Readonly<{ x: number; y: number; placed: boolean }>;
  /** @internal Device-pixels-per-CSS-pixel scale observed from Page.getLayoutMetrics. */
  autoGridScale?: number;
  /** @internal Records device-pixel scale from layout metrics when available. */
  noteLayoutMetrics(metrics?: Protocol.Page.GetLayoutMetricsResponse): void {
    const layoutWidth = metrics?.layoutViewport?.clientWidth;
    const cssWidth = metrics?.cssLayoutViewport?.clientWidth;
    if (
      typeof layoutWidth !== 'number' ||
      typeof cssWidth !== 'number' ||
      layoutWidth <= 0 ||
      cssWidth <= 0
    )
      return;
    const scale = deviceScaleFactorFromMetrics(metrics);
    if (scale >= 0.25 && scale <= 20) this.autoGridScale = scale;
  }
  /** @internal Effective pointer grid for coordinate quantization, if active. */
  activePointerGrid(): { scale: number; phase?: { x: number; y: number } } | undefined {
    const grid = this.policy.pointerGrid;
    if (!grid) return undefined;
    if (grid === 'auto') {
      return this.autoGridScale !== undefined ? { scale: this.autoGridScale } : undefined;
    }
    return grid;
  }
  constructor(
    run: <T>(task: () => Promise<T>) => Promise<T>,
    guard: () => void,
    snapshotGuard: () => () => void = () => () => {},
    prepare: (action: InputAction) => Promise<void> = async () => {},
    seedSource: () => number = () => randomInt(0, 0x1_0000_0000),
  ) {
    // One independent stream per behavior (normally per Tab), including instant mode.
    const seed = seedSource();
    if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)
      throw new RangeError('Invalid generated input seed');
    this.policy = { ...cloneInputPolicy(defaults), seed };
    this.state = seed;
    this.run = run;
    this.guard = guard;
    this.snapshotGuard = snapshotGuard;
    this.prepare = prepare;
  }
  configure(policy: InputPolicy): void {
    if ([...this.active].some((action) => action.report.phase !== 'done'))
      throw new Error('Cannot change input policy during an action');
    // A field set to undefined is omitted, so it takes its default too.
    const given = Object.fromEntries(
      Object.entries(policy).filter(([, value]) => value !== undefined),
    ) as InputPolicy;
    const next = {
      ...cloneInputPolicy(defaults),
      ...cloneInputPolicy(given),
      seed: policy.seed === undefined ? this.policy.seed : policy.seed,
    };
    if (given.pointerGrid === undefined && next.mode === 'human') {
      next.pointerGrid = 'auto';
    }
    if (!['instant', 'human'].includes(next.mode) || !Number.isSafeInteger(next.seed))
      throw new TypeError('Invalid input mode or seed');
    assertOneOf(next.typing, ['auto', 'keys', 'insertText'], 'Invalid typing mode');
    assertOneOf(next.scroll, ['auto', 'wheel', 'dom'], 'Invalid scroll mode');
    assertOneOf(next.wheelProfile, ['trackpad', 'wheel'], 'Invalid wheelProfile');
    assertOneOf(next.lateMoves, ['send', 'skip'], 'Invalid lateMoves');
    assertOneOf(next.activateTab, ['auto', 'never'], 'Invalid activateTab mode');
    validateFillCadence(next.fillCadence, true);
    if (next.wheelNotch !== undefined) {
      if (!Number.isFinite(next.wheelNotch) || next.wheelNotch < 1 || next.wheelNotch > 1000)
        throw new RangeError('Invalid wheelNotch');
      if (next.wheelProfile !== 'wheel')
        throw new TypeError('wheelNotch requires wheelProfile "wheel"');
      if (next.scrollSteps !== undefined)
        throw new TypeError('wheelNotch and scrollSteps both set the number of wheel events');
    }
    const grid = next.pointerGrid;
    if (
      grid !== undefined &&
      grid !== false &&
      grid !== 'auto' &&
      (typeof grid !== 'object' ||
        grid === null ||
        !Number.isFinite(grid.scale) ||
        grid.scale < 0.25 ||
        grid.scale > 20 ||
        (grid.phase !== undefined &&
          (!Number.isFinite(grid.phase?.x) || !Number.isFinite(grid.phase?.y))))
    )
      throw new RangeError('Invalid pointerGrid');
    for (const field of [
      'moveDuration',
      'moveSteps',
      'pause',
      'pressDelay',
      'scrollSteps',
    ] as const) {
      const range = next[field];
      if (range === undefined && !(field in defaults)) continue;
      const steps = field.endsWith('Steps');
      validateRange(range, field, {
        min: steps ? 1 : 0,
        max: steps ? 120 : 3000,
        integer: steps,
      });
    }
    validateKeyDelay(next.keyDelay);
    validateRange(next.fillDelay, 'fillDelay', { min: 0, max: 10_000 });
    if (!Number.isFinite(next.targetInset) || next.targetInset < 0 || next.targetInset > 0.45)
      throw new RangeError('Invalid targetInset');
    const recovery = next.presentationRecovery;
    if (
      recovery !== false &&
      (typeof recovery !== 'number' || !(recovery >= 10 && recovery <= 60000))
    )
      throw new RangeError('Invalid presentationRecovery');
    this.policy = next;
    // Reconfiguration without an explicit seed preserves the stream, even when changing mode.
    if (policy.seed !== undefined) this.state = next.seed >>> 0;
  }
  get randomState(): number {
    return this.state;
  }
  random(): number {
    // Mulberry32: full 2^32 period with avalanche mixing, avoiding LCG lattice correlations.
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(
    field:
      | 'moveDuration'
      | 'moveSteps'
      | 'pause'
      | 'pressDelay'
      | 'keyDelay'
      | 'fillDelay'
      | 'scrollSteps',
  ): number {
    const range = this.policy[field];
    if (!range) throw new TypeError(`${field} uses automatic planning; no range is configured`);
    if (typeof range === 'function')
      throw new TypeError(`${field} uses a custom callback; no range is configured`);
    const [low, high] = range;
    const value = low + (high - low) * this.random();
    return field.endsWith('Steps') ? Math.round(value) : value;
  }
  action(
    action: string,
    options: InputOptions,
    task: (context: InputAction) => Promise<void>,
  ): Promise<InputReport> {
    if (this.current) return this.current.perform(options, task);
    const context = new InputAction(this, action, options);
    return new Promise((resolve, reject) => {
      let started = false,
        settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupWait = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener('abort', abort);
      };
      const fail = (error: unknown) => {
        cleanupWait();
        context.interrupt(error);
        if (!settled) {
          settled = true;
          reject(new InputActionError(structuredClone(context.report), error, context.cleanup));
        }
        if (!started) void context.finish();
      };
      const abort = () => fail(abortReason(options.signal!));
      if (options.signal?.aborted) {
        abort();
        return;
      }
      timer = setTimeout(
        () => fail(new TimeoutError('Input deadline exceeded')),
        Math.max(0, context.end - performance.now()),
      );
      options.signal?.addEventListener('abort', abort, { once: true });
      void this.run(async () => {
        if (settled) return;
        started = true;
        this.coordinator?.hold(context.cleanup);
        this.active.add(context);
        context.start();
        context.report.seed = this.policy.seed;
        context.report.randomState = this.state;
        try {
          this.coordinator?.assertReady();
          await context.check({ type: 'step', phase: 'before' });
          await context.waitFor(
            this.context.run(context, () =>
              requestLedger.run(context.recordRequest, () => this.prepare(context)),
            ),
          );
          await context.check({ type: 'step', phase: 'before' });
          const running = this.context.run(context, () =>
            requestLedger.run(context.recordRequest, () => task(context)),
          );
          context.track(running);
          await context.waitFor(running);
          await context.flush();
          await context.check({ type: 'step', phase: 'after' });
        } catch (error) {
          fail(context.reason ?? error);
        } finally {
          clearTimeout(timer);
          await context.finish();
          options.signal?.removeEventListener('abort', abort);
          this.active.delete(context);
          this.lastReport = structuredClone(context.report);
          if (!settled) {
            if (context.report.status === 'interrupted')
              fail(
                context.reason ??
                  new InputBlockedError('Input cleanup failed', { cause: context.cleanupError }),
              );
            else {
              settled = true;
              resolve(structuredClone(context.report));
            }
          }
        }
      })
        .catch(fail)
        .finally(() => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
        });
    });
  }
}
