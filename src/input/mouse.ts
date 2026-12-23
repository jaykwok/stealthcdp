import type { Protocol } from 'devtools-protocol';
import type { Session } from '../protocol/connection.ts';
import type { InputAction, InputRelease } from './action.ts';
import {
  inputCoordinator,
  type InputBehavior,
  type InputOptions,
  type InputReport,
} from './behavior.ts';
import { motionPlan, notchPlan, scrollPlan } from './human.ts';
import {
  runPacedCallback,
  sendHeldPress,
  standaloneBehavior,
  withRelease,
  type PointerState,
} from './shared.ts';

export interface MouseWheelNotchContext {
  /** Horizontal scroll delta dispatched by this wheel packet. */
  readonly deltaX: number;
  /** Vertical scroll delta dispatched by this wheel packet. */
  readonly deltaY: number;
  /** Number of planned wheel packets remaining after this one (`0` on the last packet). */
  readonly remaining: number;
  /** Remaining planned horizontal distance after this packet (`0` on the last packet). */
  readonly remainingX: number;
  /** Remaining planned vertical distance after this packet (`0` on the last packet). */
  readonly remainingY: number;
  /**
   * Runs this notch boundary's planned inter-notch pause inside `onNotch` (for example after
   * initial scroll readback and right before re-verifying boundaries or overlays for the next
   * notch), through `InputAction.pace()` and counted in `InputReport.plannedMs`.
   */
  pace(ms?: number): Promise<void>;
}

export interface MouseWheelOptions extends InputOptions {
  /**
   * Awaited after each dispatched `mouseWheel` packet is acknowledged, before pacing into the next
   * packet. Return `false` to stop scrolling cleanly after the completed notch.
   */
  onNotch?: (
    index: number,
    context: MouseWheelNotchContext,
  ) => void | boolean | Promise<void | boolean>;
  /** @internal No packet is sent after this performance.now() time; the caller scrolls on. */
  until?: number;
}

const buttonBits = new Map<Protocol.Input.MouseButton, number>([
  ['left', 1],
  ['right', 2],
  ['middle', 4],
  ['back', 8],
  ['forward', 16],
]);

/** A pressed button; its release repeats the press's click count. */
interface ButtonHold {
  button: Protocol.Input.MouseButton;
  clickCount: number;
}

export class Mouse {
  private hold?: ButtonHold;
  private readonly pointer: PointerState;
  readonly session: Session;
  readonly behavior: InputBehavior;
  private readonly scope?: InputAction;
  constructor(
    session: Session,
    behavior: InputBehavior = standaloneBehavior(session),
    scope?: InputAction,
    pointer: { x: number; y: number; placed: boolean } = { x: 0, y: 0, placed: false },
  ) {
    this.session = session;
    this.behavior = behavior;
    this.scope = scope;
    this.pointer = pointer;
    behavior.coordinator ??= inputCoordinator(session.connection);
    behavior.pointer ??= this.pointer;
  }
  private action(
    name: string,
    options: InputOptions,
    task: (a: InputAction) => Promise<void>,
  ): Promise<InputReport> {
    const run = (a: InputAction) => {
      a.trackPointer(this.pointer);
      return task(a);
    };
    return this.scope ? this.scope.perform(options, run) : this.behavior.action(name, options, run);
  }
  private get buttons(): number {
    return this.hold ? buttonBits.get(this.hold.button)! : 0;
  }
  get position() {
    return { x: this.pointer.x, y: this.pointer.y, buttons: this.buttons };
  }
  /** @internal Whether the pointer has an explicit or acknowledged viewport position. */
  get placed(): boolean {
    return this.pointer.placed;
  }
  /** @internal Forwards layout metrics so `'auto'` pointerGrid derives devicePixelRatio * zoom. */
  noteLayoutMetrics(metrics?: Protocol.Page.GetLayoutMetricsResponse): void {
    this.behavior.noteLayoutMetrics(metrics);
  }
  private snap(x: number, y: number): { x: number; y: number } {
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new RangeError('Invalid pointer coordinates');
    const grid = this.behavior.activePointerGrid();
    if (!grid) return { x, y };
    const on = (value: number, phase = 0) =>
      phase + Math.round((value - phase) * grid.scale) / grid.scale;
    return { x: on(x, grid.phase?.x), y: on(y, grid.phase?.y) };
  }
  private at(point: { x: number; y: number }): boolean {
    return Math.hypot(point.x - this.pointer.x, point.y - this.pointer.y) < 0.01;
  }
  private async place(action: InputAction): Promise<{ x: number; y: number }> {
    if (this.pointer.placed || this.behavior.policy.mode !== 'human') {
      return { x: this.pointer.x, y: this.pointer.y };
    }
    const metrics = await action.send(this.session, 'Page.getLayoutMetrics');
    this.noteLayoutMetrics(metrics);
    const v = metrics?.cssVisualViewport;
    if (!v?.clientWidth || !v.clientHeight) return { x: this.pointer.x, y: this.pointer.y };
    const edge = this.behavior.random();
    const along = 0.12 + 0.76 * this.behavior.random();
    const inset = 1 + 3 * this.behavior.random();
    let rawX: number;
    let rawY: number;
    if (edge < 0.55) {
      rawX = v.clientWidth * along;
      rawY = Math.min(v.clientHeight - 1, inset);
    } else if (edge < 0.78) {
      rawX = Math.min(v.clientWidth - 1, inset);
      rawY = v.clientHeight * along;
    } else if (edge < 0.93) {
      rawX = Math.max(0, v.clientWidth - 1 - inset);
      rawY = v.clientHeight * along;
    } else {
      rawX = v.clientWidth * along;
      rawY = Math.max(0, v.clientHeight - 1 - inset);
    }
    return this.snap(rawX, rawY);
  }
  private async dispatch(x: number, y: number, action: InputAction) {
    const point = this.snap(x, y);
    await action.check({ type: 'move', ...point });
    await this.moveRaw(point, action);
  }
  private async sample(x: number, y: number, action: InputAction) {
    if (this.behavior.activePointerGrid() && this.at(this.snap(x, y))) return;
    await this.dispatch(x, y, action);
  }
  private async moveRaw(point: { x: number; y: number }, action: InputAction) {
    await action.sendAcknowledged(
      this.session,
      'Input.dispatchMouseEvent',
      () => {
        this.pointer.x = point.x;
        this.pointer.y = point.y;
        this.pointer.placed = true;
      },
      {
        type: 'mouseMoved',
        ...point,
        buttons: this.buttons,
        modifiers: this.behavior.modifiers,
        ...(this.buttons ? { force: 0.5 } : {}),
      },
    );
    action.record('move', point);
  }
  private async path(
    x: number,
    y: number,
    action: InputAction,
    options: {
      width?: number;
      beforeFinalMove?: () => Promise<void>;
      steps?: number;
      from?: { x: number; y: number };
    } = {},
  ) {
    const { width, beforeFinalMove, steps, from } = options;
    if (this.behavior.policy.mode === 'instant') {
      if (beforeFinalMove) await action.waitFor(beforeFinalMove());
      if (steps !== undefined) {
        const start = from ?? this.position;
        for (let i = 1; i <= steps; i++) {
          await this.sample(
            start.x + ((x - start.x) * i) / steps,
            start.y + ((y - start.y) * i) / steps,
            action,
          );
        }
        return;
      }
      return this.dispatch(x, y, action);
    }
    this.snap(x, y);
    const entryStart = from ?? (await this.place(action));
    const target = this.snap(x, y);
    const { policy } = this.behavior;
    const points = motionPlan(entryStart, { x, y }, () => this.behavior.random(), {
      width,
      duration: policy.moveDuration !== undefined ? this.behavior.range('moveDuration') : undefined,
      steps:
        steps ?? (policy.moveSteps !== undefined ? this.behavior.range('moveSteps') : undefined),
      overshoot:
        !this.buttons &&
        steps === undefined &&
        policy.moveSteps === undefined &&
        policy.moveDuration === undefined,
    });
    if (points.length === 0) {
      if (beforeFinalMove) {
        if (this.pointer.placed && this.at(target)) {
          await this.dispatch(this.nudgeX(x), y, action);
        }
        await action.waitFor(beforeFinalMove());
        await this.dispatch(x, y, action);
      } else if (!this.pointer.placed) {
        await this.dispatch(x, y, action);
      }
      await action.pace(this.behavior.range('pause'));
      return;
    }
    const skip = policy.lateMoves === 'skip' && !this.buttons;
    const grid = this.behavior.activePointerGrid();
    let finalIndex = points.length - 1;
    if (beforeFinalMove && grid) {
      while (finalIndex > 0) {
        const previous = this.snap(points[finalIndex - 1]!.x, points[finalIndex - 1]!.y);
        if (Math.hypot(previous.x - target.x, previous.y - target.y) >= 0.01) break;
        finalIndex--;
      }
    }
    action.startPlan();
    for (const [i, point] of points.entries()) {
      await action.pace(point.delay);
      if (beforeFinalMove && i === finalIndex) {
        if (this.at(target)) {
          await this.dispatch(this.nudgeX(x), y, action);
        }
        await action.waitFor(beforeFinalMove());
        await this.dispatch(point.x, point.y, action);
        continue;
      }
      const next = points[i + 1];
      if (skip && next && action.overdue(next.delay)) action.report.skippedMoves++;
      else await this.sample(point.x, point.y, action);
    }
    await action.pace(this.behavior.range('pause'));
  }
  private nudgeX(x: number): number {
    const grid = this.behavior.activePointerGrid();
    return x + (grid ? 1 / grid.scale : 0.25);
  }
  private async press(
    action: InputAction,
    button: Protocol.Input.MouseButton,
    clickCount = 1,
  ): Promise<InputRelease> {
    if (!buttonBits.has(button)) throw new TypeError('A mouse button is required');
    const point = this.snap(this.pointer.x, this.pointer.y);
    await action.check({ type: 'mouseDown', button, ...point });
    if (this.hold) throw new Error('Mouse button is already held');
    const hold = (this.hold = { button, clickCount });
    const release = this.release(action);
    return sendHeldPress(
      action,
      this.session,
      'Input.dispatchMouseEvent',
      [
        {
          type: 'mousePressed',
          ...point,
          button,
          buttons: this.buttons,
          clickCount,
          force: 0.5,
          modifiers: this.behavior.modifiers,
        },
      ],
      release,
      async () => {
        action.record('down', point);
        await action.check({ type: 'mousePressed', button, ...point });
      },
      () => {
        if (this.hold === hold) this.hold = undefined;
      },
    );
  }
  private release(action: InputAction): InputRelease {
    const hold = this.hold;
    return action.release(
      async (cleanup) => {
        if (!hold || this.hold !== hold) return;
        this.hold = undefined;
        const point = this.snap(this.pointer.x, this.pointer.y);
        try {
          await action.sendRelease(this.session, 'Input.dispatchMouseEvent', cleanup, {
            type: 'mouseReleased',
            ...point,
            button: hold.button,
            buttons: 0,
            clickCount: hold.clickCount,
            modifiers: this.behavior.modifiers,
          });
        } catch (error) {
          if (action.isUnsentRelease(error) && this.hold === undefined) this.hold = hold;
          throw error;
        }
        action.record('up', point);
      },
      { session: this.session },
    );
  }
  move(
    x: number,
    y: number,
    options: InputOptions & {
      /** @internal Skip pointer movement when the pointer is already placed at the snapped target. */
      skipMoveIfAtTarget?: boolean;
    } = {},
  ): Promise<InputReport> {
    return this.action('move', options, async (a) => {
      const target = this.snap(x, y);
      if (options.skipMoveIfAtTarget && this.pointer.placed && this.at(target)) {
        await a.check({ type: 'step', phase: 'before' });
        return;
      }
      await this.path(x, y, a);
    });
  }
  /**
   * @internal Moves the pointer to (x, y) so that the page sees it arrive there: a pointer already
   * resting at that point first moves aside by the smallest step it can make.
   */
  reach(
    x: number,
    y: number,
    options: InputOptions & {
      targetWidth?: number;
      beforeFinalMove?: () => Promise<void>;
    } = {},
  ): Promise<InputReport> {
    return this.action('move', options, async (action) => {
      if (this.pointer.placed && this.at(this.snap(x, y))) {
        await this.path(this.nudgeX(x), y, action);
      }
      await this.path(x, y, action, {
        width: options.targetWidth,
        beforeFinalMove: options.beforeFinalMove,
      });
    });
  }
  down(
    button: Protocol.Input.MouseButton = 'left',
    options: InputOptions = {},
  ): Promise<InputReport> {
    return this.action('mouseDown', options, async (action) => {
      const release = await this.press(action, button);
      if (!this.scope) action.retain(release);
    });
  }
  up(options: InputOptions = {}): Promise<InputReport> {
    return this.action('mouseUp', options, (action) => this.release(action).run());
  }
  async click(
    x: number,
    y: number,
    options: InputOptions & {
      button?: Protocol.Input.MouseButton;
      clickCount?: number;
      targetWidth?: number;
      skipMoveIfAtTarget?: boolean;
      beforeSlip?: (x: number, y: number) => Promise<boolean>;
    } = {},
  ): Promise<InputReport> {
    return this.action('click', options, async (action) => {
      if (this.hold) throw new Error('Cannot click while a mouse button is held');
      const button = options.button ?? 'left';
      const totalClicks = options.clickCount ?? 1;
      if (!Number.isInteger(totalClicks) || totalClicks < 1)
        throw new RangeError('clickCount must be a positive integer');
      const target = this.snap(x, y);
      if (!options.skipMoveIfAtTarget || !this.pointer.placed || !this.at(target))
        await this.path(x, y, action, { width: options.targetWidth });
      const human = this.behavior.policy.mode === 'human';
      if (human && totalClicks > 1) {
        for (let c = 1; c < totalClicks; c++) {
          const priorRelease = await this.press(action, button, c);
          await withRelease(priorRelease, () => action.pace(this.behavior.range('pressDelay')));
          await action.pace(35 + this.behavior.random() * 45);
        }
      }
      const release = await this.press(action, button, totalClicks);
      await withRelease(release, async () => {
        if (human) {
          const hold = this.behavior.range('pressDelay');
          await action.pace(hold / 2);
          if (this.behavior.random() < 0.18) {
            const step = 1 / (this.behavior.activePointerGrid()?.scale ?? 1);
            const dirs: ReadonlyArray<readonly [number, number]> = [
              [1, 0],
              [-1, 0],
              [0, 1],
              [0, -1],
              [1, 1],
              [-1, 1],
              [-1, -1],
              [1, -1],
            ];
            const [dx, dy] = dirs[Math.floor(this.behavior.random() * dirs.length)]!;
            const slip = this.snap(
              Math.max(0, this.pointer.x + dx * step),
              Math.max(0, this.pointer.y + dy * step),
            );
            if (
              !this.at(slip) &&
              (!options.beforeSlip || (await action.waitFor(options.beforeSlip(slip.x, slip.y))))
            ) {
              await action.check({ type: 'move', ...slip });
              await this.moveRaw(slip, action).catch(() => {});
            }
          }
          await action.pace(hold / 2);
        }
      });
    });
  }
  wheel(deltaX: number, deltaY: number, options: MouseWheelOptions = {}): Promise<InputReport> {
    if (options.onNotch !== undefined && typeof options.onNotch !== 'function')
      throw new TypeError('onNotch must be a function');
    return this.action('scroll', options, async (action) => {
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY))
        throw new RangeError('Invalid scroll delta');
      const wheelAnchor = await this.place(action);
      const { until = Infinity, onNotch } = options;
      const human = this.behavior.policy.mode === 'human';
      const { wheelProfile: profile, wheelNotch: notch, scrollSteps } = this.behavior.policy;
      let packets: Iterable<{ deltaX: number; deltaY: number; delay: number }>;
      let total: number;
      let totalX: number;
      let totalY: number;
      if (notch !== undefined && (human || onNotch)) {
        const nx = Math.round(Math.abs(deltaX) / notch);
        const ny = Math.round(Math.abs(deltaY) / notch);
        total = nx + ny;
        if (!Number.isSafeInteger(total)) throw new RangeError('Too many wheel notches');
        packets = human
          ? notchPlan(deltaX, deltaY, notch)
          : (function* () {
              for (const packet of notchPlan(deltaX, deltaY, notch))
                yield { deltaX: packet.deltaX, deltaY: packet.deltaY, delay: 0 };
            })();
        totalX = nx * Math.sign(deltaX) * notch || 0;
        totalY = ny * Math.sign(deltaY) * notch || 0;
      } else if (!human) {
        packets = [{ deltaX, deltaY, delay: 0 }];
        total = 1;
        totalX = deltaX;
        totalY = deltaY;
      } else {
        const planned = scrollPlan(
          deltaX,
          deltaY,
          scrollSteps !== undefined
            ? this.behavior.range('scrollSteps')
            : Math.max(
                1,
                Math.min(
                  120,
                  Math.ceil(Math.hypot(deltaX, deltaY) / (profile === 'wheel' ? 100 : 18)),
                ),
              ),
          profile,
        );
        packets = planned;
        total = planned.length;
        totalX = deltaX;
        totalY = deltaY;
      }
      let index = 0;
      let sentX = 0;
      let sentY = 0;
      for (const packet of packets) {
        if (performance.now() >= until) break;
        const point = this.snap(
          this.pointer.placed ? this.pointer.x : wheelAnchor.x,
          this.pointer.placed ? this.pointer.y : wheelAnchor.y,
        );
        await action.check({ type: 'wheel', ...point });
        if (performance.now() >= until) break;
        await action.send(this.session, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          ...point,
          deltaX: packet.deltaX,
          deltaY: packet.deltaY,
          buttons: this.buttons,
          modifiers: this.behavior.modifiers,
        });
        action.record('wheel', point);
        sentX += packet.deltaX;
        sentY += packet.deltaY;
        const remaining = Math.max(0, total - index - 1);
        const remainingX = remaining === 0 ? 0 : totalX - sentX;
        const remainingY = remaining === 0 ? 0 : totalY - sentY;
        const proceed = await runPacedCallback(action, {
          label: 'Notch',
          hasNext: remaining > 0,
          until,
          defaultPause: () =>
            human ? action.pace(packet.delay + this.behavior.range('pause'), until) : undefined,
          invoke:
            onNotch &&
            ((pace) =>
              onNotch(index, {
                deltaX: packet.deltaX,
                deltaY: packet.deltaY,
                remaining,
                remainingX,
                remainingY,
                pace,
              })),
        });
        if (!proceed) break;
        index++;
      }
    });
  }
  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps?: number,
    options: InputOptions = {},
  ): Promise<InputReport> {
    if (steps !== undefined && (!Number.isInteger(steps) || steps < 1))
      throw new RangeError('steps must be a positive integer');
    return this.action('drag', options, async (action) => {
      if (this.hold) throw new Error('Cannot drag while a mouse button is held');
      await this.path(from.x, from.y, action);
      const release = await this.press(action, 'left');
      await withRelease(release, () =>
        this.path(to.x, to.y, action, {
          steps: steps ?? (this.behavior.policy.mode === 'instant' ? 10 : undefined),
        }),
      );
    });
  }
}
