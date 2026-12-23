import { AsyncLocalStorage } from 'node:async_hooks';
import type { Protocol } from 'devtools-protocol';
import { StealthCdpError } from '../errors.ts';
import type { Connection, Session } from '../protocol/connection.ts';
import type { WaitOptions } from '../utils.ts';
import { InputTargets, type InputPage } from './targets.ts';

/** Computes the planned delay in milliseconds after typing `previous` before `next`. */
export type KeyDelayFn = (previous: string, next: string, index: number) => number;

export type FillCadence = 'instant' | 'chunked';
export type FillPolicyCadence = 'instant' | 'chunked' | 'auto';

export interface InputPolicy {
  mode?: 'instant' | 'human';
  seed?: number;
  /** Override distance/target-width based movement timing. Omit for automatic timing. */
  moveDuration?: [number, number];
  /** Override movement sampling. Omit for automatic sampling. */
  moveSteps?: [number, number];
  pause?: [number, number];
  pressDelay?: [number, number];
  /**
   * Delay in milliseconds between typed segments in human mode: a `[min, max]` range (0–3000 ms,
   * sampled with QWERTY digraph weights) or a callback `(previous, next, index) => ms` fed into
   * the action's pacing clock (`plannedMs`).
   */
  keyDelay?: [number, number] | KeyDelayFn;
  /** Override packet count. Omit to derive it from distance and wheelProfile. */
  scrollSteps?: [number, number];
  /** Inertial touchpad packets (default), or discrete wheel notches. */
  wheelProfile?: 'trackpad' | 'wheel';
  /**
   * Pixels one notch of the wheel scrolls, for wheelProfile "wheel": each wheel event then scrolls
   * one notch along one axis, and a distance is rounded to whole notches. Omit to scroll the exact
   * distance in equal events of up to 100 px.
   */
  wheelNotch?: number;
  /**
   * Places pointer coordinates on the device pixel grid, as a physical mouse reports them:
   * - `'auto'` (default in `mode: 'human'`): derives `scale` automatically from
   *   `Page.getLayoutMetrics` (`layoutViewport.clientWidth / cssLayoutViewport.clientWidth`, which
   *   includes `devicePixelRatio` and page zoom) with zero extra CDP round-trips.
   * - `{ scale, phase? }`: snaps each coordinate to a multiple of `1 / scale` CSS pixels, offset
   *   by `phase`.
   * - `false`: disables grid quantization even in `human` mode.
   * Omit in `instant` mode for exact coordinates, or omit in `human` mode for `'auto'`.
   */
  pointerGrid?: 'auto' | false | { scale: number; phase?: { x: number; y: number } };
  /**
   * What a human pointer path does with a sample whose planned time has passed because Chrome
   * answered the previous one late: "send" sends every sample, "skip" drops it once the next one is
   * due as well. The last sample of a path is always sent, and moves with a button held are never
   * skipped. Defaults to "send".
   */
  lateMoves?: 'send' | 'skip';
  /** Fraction of the visible target excluded at each edge, in [0, .45]. */
  targetInset?: number;
  /**
   * How type() enters text: physical key events for US-layout characters, or Input.insertText.
   * "auto" uses keys in human mode and insertText in instant mode.
   */
  typing?: 'auto' | 'keys' | 'insertText';
  /** How element actions scroll: "auto" uses wheel events in human mode, DOM scrolling otherwise. */
  scroll?: 'auto' | 'wheel' | 'dom';
  /**
   * Milliseconds an input command may go unanswered before the action asks Chrome to draw a frame
   * with Page.captureScreenshot, once per command: a page that draws no frames, such as one in a
   * minimized window, holds input back. false never does. Defaults to 250.
   */
  presentationRecovery?: number | false;
  /**
   * Whether managed input automatically sends `Page.bringToFront` before acting on a tab:
   * - `'auto'` (default): brings the tab to front when another tab may be in front.
   * - `'never'`: skips automatic `Page.bringToFront` so background or minimized windows keep
   *   operating without stealing OS focus (relying on `presentationRecovery` when hidden).
   *   Explicit `tab.bringToFront()` calls still activate the window.
   */
  activateTab?: 'auto' | 'never';
  /**
   * Default insertion cadence for `Element.fill()` / `browser_act` (`action: 'fill'`) when no per-call `cadence`
   * option is passed:
   * - `'instant'` (default): single `Input.insertText`.
   * - `'chunked'`: progressive indent-safe `Input.insertText` chunks with seeded human-like jitter.
   * - `'auto'`: uses `'chunked'` when `mode === 'human'` and the text is multi-line or at least 80
   *   code points long, and `'instant'` otherwise.
   */
  fillCadence?: FillPolicyCadence;
  /**
   * Inter-chunk pause range `[minMs, maxMs]` (each `0..10000`, default `[12, 36]`) applied between
   * chunks when `Element.fill()` / `browser_act` (`action: 'fill'`) runs with effective `'chunked'`
   * cadence. Each pause is still bounded by the operation's `timeout`.
   */
  fillDelay?: [number, number];
}

/**
 * Where an action calls its guard. The guard runs before each input is sent, and also after a
 * press: `char` comes between a key's keydown and its character, and `mousePressed` once a button
 * press is acknowledged. A guard that throws stops the action; keys and buttons it holds are still
 * released.
 */
export type InputCheckpoint =
  /** At the start and end of each step and around pauses. */
  | { readonly type: 'step'; readonly phase: 'before' | 'after' | 'pause' }
  | { readonly type: 'move' | 'wheel'; readonly x: number; readonly y: number }
  | {
      readonly type: 'mouseDown' | 'mousePressed';
      readonly button: Protocol.Input.MouseButton;
      readonly x: number;
      readonly y: number;
    }
  /** `key` is the name the key was pressed with, such as "a", "Shift" or "Numpad1". */
  | { readonly type: 'keyDown' | 'char'; readonly key: string; readonly code: string }
  /** Before Input.insertText, and before a composition update or commit. */
  | { readonly type: 'text' | 'composition' };

/** Input commands an action sent, by kind, counted when sent rather than when acknowledged. */
export interface InputSent {
  /** Pointer moves. */
  moves: number;
  /** Wheel events. */
  wheels: number;
  /** Button presses. */
  presses: number;
  /** Key downs. */
  keys: number;
  /** The characters keys produce, sent after their key down. */
  characters: number;
  /** Button and key releases, including those sent during cleanup. */
  releases: number;
  /** Input.insertText, including composition commits. */
  text: number;
  /** Composition updates and cancels. */
  composition: number;
}

export interface InputReport {
  action: string;
  status: 'completed' | 'interrupted';
  seed: number;
  /** PRNG state when this action acquired the input lock, before its first draw. */
  randomState: number;
  completedSegments: number;
  events: number;
  /**
   * Input commands sent that can change the page: every kind in `sent` except moves and wheel
   * events.
   */
  dispatched: number;
  sent: InputSent;
  /** Pointer path samples not sent because their time had passed; see `lateMoves`. */
  skippedMoves: number;
  /** Replies to the action's own requests that arrived after their caller had stopped waiting. */
  lateReplies: number;
  /** Frames requested because an input command went unanswered; see `presentationRecovery`. */
  presentationRecoveries: number;
  /** Milliseconds of planned delays: pointer motion, pauses, press and key intervals, and waits. */
  plannedMs: number;
  /** Milliseconds from acquiring input until the input ended, before cleanup. */
  actualMs: number;
  /** Settled pointer position in viewport CSS pixels when placed (post-cleanup in final reports). */
  finalPosition?: { x: number; y: number };
  trace: Array<{ type: string; x?: number; y?: number; delay?: number }>;
  cleanupErrors: string[];
  phase: 'queued' | 'running' | 'cleaning' | 'done';
  cleanup: 'pending' | 'completed' | 'failed' | 'disconnected';
}

export interface InputCleanupReport {
  status: Exclude<InputReport['cleanup'], 'pending'>;
  report: InputReport;
}

export interface InputOptions extends WaitOptions {
  /**
   * Maximum time in milliseconds to wait for each individual CDP command sent by this action.
   * Defaults to the remaining action/step `timeout`. Each command receives
   * `Math.min(remainingTimeout, commandTimeout)` and the action's cancellation signal.
   */
  commandTimeout?: number;
  /** Independent total budget for releases and late responses. Defaults to 5000 ms. */
  cleanupTimeout?: number;
  /** Called at each checkpoint of the action; throwing stops it. See {@link InputCheckpoint}. */
  guard?: (checkpoint: InputCheckpoint) => void | Promise<void>;
  /**
   * @internal Called synchronously at the exact transport dispatch of this action's first
   * committed CDP input command (including standalone `hover`/`move` pointer moves and `scroll`
   * wheel packets when opted into via `InputAction`, while public `InputReport.dispatched`
   * excludes moves and wheels).
   */
  onFirstDispatch?: () => void;
}

export class InputActionError extends StealthCdpError {
  override name = 'InputActionError';
  readonly report: InputReport;
  readonly cleanup: Promise<InputCleanupReport>;
  constructor(report: InputReport, cause: unknown, cleanup?: Promise<InputCleanupReport>) {
    super(
      `Input ${report.action} interrupted after ${report.events} events / ${report.completedSegments} text segments: ${String(cause)}`,
      { cause },
    );
    this.report = report;
    this.cleanup = cleanup ?? Promise.resolve({ status: 'completed', report });
  }
}

export class InputBlockedError extends StealthCdpError {
  override name = 'InputBlockedError';
}

/** A connection-wide, reentrant input lock. Calls from distinct async tasks serialize. */
export class InputCoordinator {
  private queue: Promise<unknown> = Promise.resolve();
  private scope = new AsyncLocalStorage<{ live: boolean; barriers: Set<Promise<unknown>> }>();
  private pending = 0;
  private failure?: InputBlockedError;
  private cleaning = 0;
  private readonly targets?: InputTargets;
  constructor(connection?: Connection) {
    if (connection) this.targets = new InputTargets(connection);
  }
  /** @internal Records ownership established by Browser/Tab, without CDP setup. */
  registerTarget(info: Protocol.Target.TargetInfo): void {
    this.targets?.registerTarget(info);
  }
  /** @internal */
  registerSession(session: Session, pageId: string): void {
    this.targets?.registerSession(session, pageId);
  }
  /** @internal Capture ownership before a session can detach or its page can disappear. */
  pageFor(session: Session): InputPage | undefined {
    return this.targets?.pageFor(session);
  }
  /** @internal A live session of the page's own target, by default the session's page. */
  pageSession(session: Session, page?: InputPage): Session | undefined {
    return this.targets?.pageSession(session, page);
  }
  /** @internal Whether a JavaScript dialog is open on the page, by default the session's page. */
  dialogOpen(session: Session, page?: InputPage): boolean {
    return this.targets?.dialogOpen(session, page) ?? false;
  }
  /** @internal Calls `listener` after a page closes, a dialog opens or closes, or the connection closes. */
  onPages(listener: () => void): () => void {
    return this.targets?.changes.on(listener) ?? (() => {});
  }
  /** The connection-wide block, once cleanup could not be confirmed; managed input then fails. */
  get blocked(): InputBlockedError | undefined {
    return this.failure;
  }
  assertReady(): void {
    if (this.failure) throw this.failure;
    if (this.cleaning) throw new InputBlockedError('Input cleanup is still in progress');
  }
  block(cause: unknown): void {
    this.failure ??= new InputBlockedError(
      'Input cleanup was not confirmed; use a new connection',
      { cause },
    );
  }
  hold(cleanup: Promise<unknown>): void {
    // A nested action may reject before cleanup ends; the outer owner must still wait.
    this.scope.getStore()?.barriers.add(cleanup);
  }
  cleaningStarted(): void {
    this.cleaning++;
  }
  cleaningFinished(): void {
    this.cleaning--;
  }
  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.scope.getStore()?.live) {
      try {
        this.assertReady();
        return task();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (this.pending >= 128) return Promise.reject(new Error('Browser input queue limit reached'));
    this.pending++;
    const next = this.queue
      .then(() => {
        const scope = { live: true, barriers: new Set<Promise<unknown>>() };
        return this.scope.run(scope, async () => {
          try {
            this.assertReady();
            return await task();
          } finally {
            while (scope.barriers.size) {
              const barriers = [...scope.barriers];
              scope.barriers.clear();
              await Promise.allSettled(barriers);
            }
            scope.live = false;
          }
        });
      })
      .finally(() => {
        this.pending--;
      });
    this.queue = next.catch(() => {});
    return next;
  }
}

const coordinators = new WeakMap<Connection, InputCoordinator>();
/** @internal One queue for Tab input and every raw scope on this connection. */
export function inputCoordinator(connection: Connection): InputCoordinator {
  let value = coordinators.get(connection);
  if (!value) coordinators.set(connection, (value = new InputCoordinator(connection)));
  return value;
}
