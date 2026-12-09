import { randomUUID } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import {
  ON_LATE_REPLY,
  TargetSession,
  type Connection,
  type LedgerOptions,
  type Session,
} from '../protocol/connection.ts';
import {
  DisconnectedError,
  EvaluationError,
  ProtocolError,
  SessionEndedError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import {
  CONTEXT_GONE,
  isContextGone,
  isFrameGone,
  isNodeGone,
  isObjectGone,
  isWorldMismatch,
} from '../protocol/errors.ts';
import {
  abortReason,
  bounded,
  budget,
  positiveInt,
  positiveTimeout,
  timeoutValue,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
import { parseRemoteObjectId } from './execution-context.ts';
import {
  decodeRemoteValue,
  encodeCallArgument,
  formatExceptionDetails,
  lateGroupRelease,
  releaseObjectGroup,
  releaseRemoteObjects,
  resolveBackendNode,
  throwEvaluationException,
} from './runtime.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  collectShadowRootEntries,
  normalizeDiscoveredShadowRoots,
  type BrowserClosedShadowLookup,
  type ClosedShadowDiscovery,
  type ClosedShadowRootEntry,
} from '../dom/closed-shadow.ts';
export type { BrowserClosedShadowLookup, ClosedShadowDiscovery, ClosedShadowRootEntry };

export type IsolatedWorldScope = 'session' | 'target';
export type IsolatedWorldVerification = 'strict' | 'guard' | 'none';
export type IsolatedWorldEvent = 'created' | 'create-failed' | 'recovered';

export interface IsolatedWorldEventInfo {
  readonly targetId?: string;
  readonly frameId: string;
  readonly worldName: string;
  readonly contextId?: number;
  readonly error?: unknown;
}

export type IsolatedWorldObserver = (
  event: IsolatedWorldEvent,
  info: IsolatedWorldEventInfo,
) => void;

export interface IsolatedWorldOptions {
  /**
   * Frame to create the isolated world in. Defaults to `targetId` (from `TargetSession.targetId`
   * or `options.targetId`). Required for a plain `Session` without `targetId`.
   */
  frameId?: string;
  /**
   * Name passed to `Page.createIsolatedWorld`. Must be a non-empty string when specified.
   * Defaults to a random UUID (per `IsolatedWorld` instance, per `Session` for session-scoped
   * `evaluateIsolated()`, or per `Connection` for target-scoped `evaluateIsolated()`).
   */
  worldName?: string;
  /** Passed to `Page.createIsolatedWorld({ grantUniveralAccess })`. Defaults to false. */
  grantUniversalAccess?: boolean;
  /**
   * Cache and lifecycle granularity:
   * - `'session'` (default): bound to `session`.
   * - `'target'`: shared across ephemeral `TargetSession`s on the same `Connection` by
   *   `(targetId, frameId, worldName, grantUniversalAccess, verification)`. Requires a
   *   `TargetSession` or an explicit `targetId`. `dispose()` on a wrapper instance stops only that
   *   instance's pending waits without evicting the shared target cache; use `invalidate()` or
   *   `invalidateIsolatedWorlds(connection, filter)` to evict cached entries.
   */
  scope?: IsolatedWorldScope;
  /** Explicit owning target ID when using `scope: 'target'` with a plain `Session`. */
  targetId?: string;
  /**
   * World binding verification level:
   * - `'strict'` (default for `scope: 'session'`): binds a `globalThis` `RemoteObjectId` handle and
   *   verifies against the frame's main world (`DOM.describeNode` + `DOM.resolveNode`) and named
   *   world. Supported only with `scope: 'session'` because Chromium object handles end with their
   *   `TargetSession`.
   * - `'guard'` (default for `scope: 'target'`): zero `DOM.*` / main-world touch; on cold bind,
   *   binds a temporary `globalThis` handle, re-confirms `(frameId, worldName)` via
   *   `Page.createIsolatedWorld`, stamps a single non-enumerable random token onto that verified
   *   handle via `Runtime.callFunctionOn`, and releases the temporary object group before returning
   *   (for `evaluate()`, `context()`, and `run()` alike). Warm calls across new `TargetSession`s
   *   verify that token read-only in 1 RTT, preventing cross-process numeric `executionContextId`
   *   reuse from executing user code or writing properties in the wrong world.
   * - `'none'`: zero `DOM.*` / main-world touch, zero `globalThis` properties, zero remote handles,
   *   and unwrapped string expressions on `Runtime.evaluate` (2-RTT cold start, 1-RTT warm
   *   `evaluate()`, 0-RTT warm `context()` / `run()`).
   */
  verification?: IsolatedWorldVerification;
  /**
   * Lightweight lifecycle observer invoked on world creation attempts (`'created'`,
   * `'create-failed'`, `'recovered'`). Observer exceptions are isolated.
   */
  onEvent?: IsolatedWorldObserver;
}

export interface IsolatedRunOptions extends WaitOptions {
  /**
   * Rebuild the isolated world and retry once if Chrome reports `isContextGone(error)` or a
   * context-binding mismatch. Defaults to true. Set to false when the callback has side effects
   * that must never replay.
   */
  retryOnContextGone?: boolean;
  /** Per-call lifecycle observer invoked in addition to `IsolatedWorldOptions.onEvent`. */
  onEvent?: IsolatedWorldObserver;
}

export interface IsolatedEvaluateOptions extends IsolatedRunOptions {
  /** CDP execution limit in milliseconds (`Runtime.evaluate.timeout`). Does not cancel timers/tasks. */
  executionTimeout?: number;
  /**
   * Passed to `Runtime.evaluate` / `Runtime.callFunctionOn`: suppresses `Runtime.exceptionThrown`
   * notifications and `setPauseOnException` breaks while still returning `exceptionDetails`
   * (`EvaluationError`). Omitted when `undefined`.
   */
  silent?: boolean;
  /**
   * Passed to `Runtime.evaluate`: disables breakpoints during execution. Setting this routes
   * evaluation (including function `fn` with serializable `arg`) through `Runtime.evaluate`.
   * Omitted when `undefined`.
   */
  disableBreaks?: boolean;
  /**
   * Passed to `Runtime.evaluate`: throws if V8 cannot rule out side effects (note that V8 also
   * rejects layout-inducing DOM getters under `throwOnSideEffect: true`). Never applied to internal
   * guard-token initialization. Omitted when `undefined`.
   */
  throwOnSideEffect?: boolean;
  /**
   * Passed to `Runtime.evaluate` / `Runtime.callFunctionOn`: treats execution as user-initiated
   * (triggers synthetic user activation; leave `undefined` when activation state is sensitive).
   */
  userGesture?: boolean;
}

export interface EvaluateIsolatedOptions extends IsolatedWorldOptions, IsolatedEvaluateOptions {}

export interface InvalidateIsolatedWorldsFilter {
  targetId?: string;
  frameId?: string;
  worldName?: string;
}

export interface IsolatedCallOnNodesOptions extends IsolatedRunOptions {
  /** Nodes resolved and evaluated per batch. Positive integer; defaults to 128. */
  chunkSize?: number;
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  silent?: boolean;
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  throwOnSideEffect?: boolean;
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  userGesture?: boolean;
  /**
   * Mark disconnected nodes (`!el.isConnected`) as `{ ok: false, stale: true }` instead of
   * invoking `fn`. Defaults to `true`.
   */
  requireConnected?: boolean;
  /**
   * Mark nodes whose `DOM.resolveNode` fails with `No node found` as `{ ok: false, stale: true }`
   * instead of rejecting. Defaults to `true`.
   */
  skipMissingNodes?: boolean;
  /**
   * Discover closed shadow roots in this frame and inject a frozen read-only
   * `BrowserClosedShadowLookup` as the third argument to `fn(el, arg, shadow)` with zero
   * `globalThis` writes. Defaults to `false` (or `true` when `discovered` is supplied and
   * `includeClosedShadow` is omitted).
   */
  includeClosedShadow?: boolean;
  /**
   * Optional pre-discovered `ClosedShadowDiscovery` (or entries) from
   * `discoverClosedShadowRoots()` to reuse without issuing another `DOM.describeNode` scan.
   * Ignored when `includeClosedShadow: false`.
   */
  discovered?: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[];
  /**
   * Also include `mode: 'open'` shadow roots alongside `mode: 'closed'` when discovering closed
   * shadow roots. Defaults to `false`.
   */
  includeOpen?: boolean;
  /** Optional subtree root `backendNodeId` to scan when discovering closed shadow roots. */
  rootBackendNodeId?: Protocol.DOM.BackendNodeId;
}

/** Rejects async / Promise-returning callbacks in `IsolatedWorld.callOnNodes()`. */
export type SyncNodeCallResult<T> = T extends PromiseLike<unknown> ? never : T;

export type NodeCallResult<T> =
  | {
      readonly ok: true;
      readonly backendNodeId: Protocol.DOM.BackendNodeId;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly backendNodeId: Protocol.DOM.BackendNodeId;
      readonly stale: true;
    };

export type IsolatedWorldPoolOptions = Omit<IsolatedWorldOptions, 'frameId'>;

export type FrameEvaluationOutcome<T> =
  | { readonly status: 'ok'; readonly frameId: string; readonly value: T }
  | { readonly status: 'detached'; readonly frameId: string; readonly error: StaleElementError }
  | { readonly status: 'error'; readonly frameId: string; readonly error: unknown };

export interface EvaluateAcrossFramesOptions
  extends IsolatedWorldPoolOptions, IsolatedEvaluateOptions {
  /** Maximum frames evaluated concurrently. Positive integer; defaults to all frames in parallel. */
  concurrency?: number;
}

export interface DiscoverClosedShadowRootsOptions extends IsolatedRunOptions {
  /** Optional subtree root `backendNodeId` to scan instead of this frame's document element. */
  rootBackendNodeId?: Protocol.DOM.BackendNodeId;
  /** Also include `mode: 'open'` shadow roots alongside `mode: 'closed'` (never `'user-agent'`). Defaults to `false`. */
  includeOpen?: boolean;
}

export interface WithClosedShadowRootsOptions extends DiscoverClosedShadowRootsOptions {
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  silent?: boolean;
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  throwOnSideEffect?: boolean;
  /** Forwarded to `Runtime.callFunctionOn`. Omitted when `undefined`. */
  userGesture?: boolean;
  /**
   * Optional pre-discovered `ClosedShadowDiscovery` (or entries) from
   * `discoverClosedShadowRoots()` to reuse without issuing another `DOM.describeNode` roundtrip.
   */
  discovered?: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[];
  /**
   * Optional `backendNodeId`s to resolve in the same isolated world and `ObjectGroupScope` as the
   * closed shadow roots. Resolved DOM nodes are passed to `fn(shadow, arg, nodes)` as a frozen
   * positional array (`null` for any missing or detached node).
   */
  nodeBackendIds?: readonly Protocol.DOM.BackendNodeId[];
}

export interface WithClosedShadowRootsAllOptions extends Omit<
  WithClosedShadowRootsOptions,
  'rootBackendNodeId' | 'discovered' | 'nodeBackendIds'
> {
  /** Maximum frames evaluated concurrently. Positive integer; defaults to all frames in parallel. */
  concurrency?: number;
  /** Optional per-frame pre-discovered shadow roots keyed by `frameId`. */
  discoveredByFrame?:
    | ReadonlyMap<string, ClosedShadowDiscovery | readonly ClosedShadowRootEntry[]>
    | Readonly<Record<string, ClosedShadowDiscovery | readonly ClosedShadowRootEntry[]>>;
  /** Optional per-frame `backendNodeId`s resolved into `nodes` for each matching `frameId`. */
  nodeBackendIdsByFrame?:
    | ReadonlyMap<string, readonly Protocol.DOM.BackendNodeId[]>
    | Readonly<Record<string, readonly Protocol.DOM.BackendNodeId[]>>;
}

export interface WithClosedShadowRootsAcrossFramesOptions
  extends IsolatedWorldPoolOptions, WithClosedShadowRootsAllOptions {}

/**
 * Managed CDP `Runtime` object-group lease implementing `AsyncDisposable`.
 * Releases all handles in the group via `Runtime.releaseObjectGroup` and tracks confirmation
 * separately from in-flight attempts so a cancelled or timed-out `release()` can be retried.
 */
export class ObjectGroupScope implements AsyncDisposable {
  readonly session: Session;
  readonly name: string;
  private confirmed = false;
  private releaseStarted = false;
  private inFlight?: Promise<void>;
  private onConfirm?: () => void;

  constructor(session: Session, name?: string) {
    if (name !== undefined && !name)
      throw new TypeError('objectGroup name must be a non-empty string');
    this.session = session;
    this.name = name ?? `scdp-group-${randomUUID()}`;
  }

  /** True once `Runtime.releaseObjectGroup` has been confirmed or the session/connection has closed. */
  get released(): boolean {
    return this.confirmed || this.session.closed;
  }

  /** @internal True once a `Runtime.releaseObjectGroup` attempt has been dispatched or confirmed. */
  get releasing(): boolean {
    return this.releaseStarted || this.released;
  }

  private markConfirmed(): void {
    if (this.confirmed) return;
    this.confirmed = true;
    const wake = this.onConfirm;
    this.onConfirm = undefined;
    wake?.();
  }

  /**
   * Releases every remote object in this group (1 s default caller timeout, applied even when only
   * `signal` is provided). Idempotent once confirmed or once the session closes. Pre-aborted calls
   * send no CDP command; concurrent and synchronously reentrant callers share one in-flight
   * `Runtime.releaseObjectGroup`, any late confirmation wakes all active waiters, and each
   * caller's `timeout` and `signal` settle only its own wait without aborting sibling waiters.
   */
  release(options: WaitOptions = {}): Promise<void> {
    if (this.confirmed || this.session.closed) {
      this.markConfirmed();
      return Promise.resolve();
    }
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    const waitTimeout = timeoutValue(options.timeout ?? 1000);
    let current = this.inFlight;
    if (!current) {
      this.releaseStarted = true;
      // Register the shared attempt BEFORE calling `session.sendWith()` so synchronous reentrancy
      // inside `observe.onSend` joins this attempt instead of sending a second release command.
      let resolveAttempt!: () => void;
      let rejectAttempt!: (reason?: unknown) => void;
      const attempt = new Promise<void>((resolve, reject) => {
        resolveAttempt = resolve;
        rejectAttempt = reject;
      });
      // Prevent unhandledRejection if every caller cancels/times out before the shared send settles.
      void attempt.catch(() => {});
      this.inFlight = attempt;
      current = attempt;
      const clearAttempt = () => {
        if (this.onConfirm === onConfirmed) this.onConfirm = undefined;
        if (this.inFlight === attempt) this.inFlight = undefined;
      };
      const onConfirmed = () => {
        clearAttempt();
        resolveAttempt();
      };
      this.onConfirm = onConfirmed;
      const wireOptions: LedgerOptions = {
        timeout: Math.min(this.session.connection.timeout, Math.max(waitTimeout, 5000)),
        [ON_LATE_REPLY]: () => {
          this.markConfirmed();
        },
      };
      let wire: Promise<unknown>;
      try {
        wire = this.session.sendWith('Runtime.releaseObjectGroup', wireOptions, {
          objectGroup: this.name,
        });
      } catch (error) {
        clearAttempt();
        if (!this.confirmed) this.releaseStarted = false;
        rejectAttempt(error);
        return Promise.reject(error);
      }
      void wire.then(
        () => {
          clearAttempt();
          this.markConfirmed();
          resolveAttempt();
        },
        (error) => {
          clearAttempt();
          if (this.confirmed || this.session.closed) {
            this.markConfirmed();
            resolveAttempt();
            return;
          }
          rejectAttempt(error);
        },
      );
    }
    return bounded(
      current,
      { timeout: waitTimeout, signal: options.signal },
      'Runtime.releaseObjectGroup',
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.release().catch(() => {});
  }
}

export function createObjectGroup(session: Session, name?: string): ObjectGroupScope {
  return new ObjectGroupScope(session, name);
}

interface WorldGuard {
  readonly key: string;
  readonly token: string;
  readonly mismatch: string;
}

interface StrictWorldEntry {
  readonly kind: 'strict';
  readonly contextId: number;
  readonly objectId: string;
  readonly objectGroup: string;
  guard?: WorldGuard;
  guardPending?: Promise<WorldGuard>;
}

interface GuardWorldEntry {
  readonly kind: 'guard';
  readonly contextId: number;
  readonly token: string;
}

interface NoneWorldEntry {
  readonly kind: 'none';
  readonly contextId: number;
}

type LightWorldEntry = GuardWorldEntry | NoneWorldEntry;
type WorldEntry = StrictWorldEntry | LightWorldEntry;

interface WorldSlot<E extends WorldEntry = WorldEntry> {
  readonly targetId?: string;
  readonly frameId: string;
  readonly worldName: string;
  readonly grantUniversalAccess: boolean;
  readonly verification: IsolatedWorldVerification;
  generation: number;
  recovering: boolean;
  cached?: E;
  pending?: Promise<E>;
  pendingObservers?: Set<IsolatedWorldObserver>;
}

const GUARD_KEY = '__scdp_isolated_world_guard__';
const STAMP_GUARD_FN =
  'function(k,t){var d=Object.getOwnPropertyDescriptor(this,k);if(d&&typeof d.value==="string"&&d.value.startsWith("scdp:")&&!d.configurable&&!d.writable)return d.value;Object.defineProperty(this,k,{value:t,enumerable:false,configurable:false,writable:false});return t}';

const FAILED_BEFORE_CALL = Symbol('stealthcdp.failedBeforeCall');

/** Marks a `StaleElementError` as a context-mismatch error (retriable before user code runs). */
function worldMismatchError(message: string): StaleElementError {
  const error = new StaleElementError(message, { reason: 'world-mismatch' });
  Object.defineProperty(error, CONTEXT_GONE, { value: true });
  Object.defineProperty(error, FAILED_BEFORE_CALL, { value: true });
  return error;
}

function isWorldMismatchError(error: unknown): boolean {
  return !!error && typeof error === 'object' && FAILED_BEFORE_CALL in error;
}

function notifyObservers(
  observers: Iterable<IsolatedWorldObserver | undefined>,
  event: IsolatedWorldEvent,
  info: IsolatedWorldEventInfo,
): void {
  const seen = new Set<IsolatedWorldObserver>();
  for (const obs of observers) {
    if (!obs || seen.has(obs)) continue;
    seen.add(obs);
    try {
      obs(event, info);
    } catch {}
  }
}

function serializeEvaluateValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
    return Object.is(value, -0) ? '-0' : String(value);
  const wrapped = JSON.stringify({ value });
  if (wrapped === '{}') return 'undefined';
  return wrapped
    .slice(9, -1)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

interface CallFunctionExtras {
  silent?: boolean;
  throwOnSideEffect?: boolean;
  userGesture?: boolean;
}

interface EvalLikeResponse {
  result?: Protocol.Runtime.RemoteObject;
  exceptionDetails?: Protocol.Runtime.ExceptionDetails;
}

interface NormalizedWorldOptions {
  targetId?: string;
  frameId?: string;
  worldName: string;
  grantUniversalAccess: boolean;
  scope: IsolatedWorldScope;
  verification: IsolatedWorldVerification;
}

function defaultWorldName<K extends WeakKey>(cache: WeakMap<K, string>, key: K): string {
  let name = cache.get(key);
  if (!name) cache.set(key, (name = randomUUID()));
  return name;
}

function normalizeWorldOptions(
  session: Session,
  options: IsolatedWorldOptions,
  owner: string,
  requireFrameId: boolean,
): NormalizedWorldOptions {
  if (!session.id) throw new TypeError(`${owner} requires a target session`);
  const scope = options.scope ?? 'session';
  if (scope !== 'session' && scope !== 'target')
    throw new TypeError('IsolatedWorld scope must be "session" or "target"');
  const verification = options.verification ?? (scope === 'target' ? 'guard' : 'strict');
  if (verification !== 'strict' && verification !== 'guard' && verification !== 'none')
    throw new TypeError('IsolatedWorld verification must be "strict", "guard" or "none"');
  if (scope === 'target' && verification === 'strict')
    throw new TypeError(
      'IsolatedWorld verification "strict" requires scope "session" because RemoteObjectId handles are session-scoped',
    );
  let targetId: string | undefined;
  if (session instanceof TargetSession) {
    if (options.targetId !== undefined && options.targetId !== session.targetId)
      throw new TypeError('IsolatedWorld targetId does not match TargetSession.targetId');
    targetId = session.targetId;
  } else {
    if (scope === 'target' && !options.targetId)
      throw new TypeError(
        'IsolatedWorld scope "target" requires a TargetSession or explicit targetId',
      );
    targetId = options.targetId;
  }
  const frameId = options.frameId ?? targetId;
  if (requireFrameId && !frameId)
    throw new TypeError(`${owner} requires frameId for a plain Session`);
  if (options.worldName !== undefined && !options.worldName)
    throw new TypeError('IsolatedWorld worldName must be a non-empty string');
  return {
    targetId,
    frameId,
    worldName: options.worldName ?? randomUUID(),
    grantUniversalAccess: options.grantUniversalAccess ?? false,
    scope,
    verification,
  };
}

function pickCallExtras(options: CallFunctionExtras): CallFunctionExtras {
  return {
    ...(options.silent !== undefined ? { silent: options.silent } : {}),
    ...(options.throwOnSideEffect !== undefined
      ? { throwOnSideEffect: options.throwOnSideEffect }
      : {}),
    ...(options.userGesture !== undefined ? { userGesture: options.userGesture } : {}),
  };
}

function validateNodeBackendIds(
  ids: readonly Protocol.DOM.BackendNodeId[],
): readonly Protocol.DOM.BackendNodeId[] {
  if (!Array.isArray(ids)) throw new TypeError('nodeBackendIds must be an array');
  for (const id of ids) positiveInt(id, 'nodeBackendId');
  return ids;
}

function validateShadowOptions(options: {
  includeOpen?: boolean;
  rootBackendNodeId?: Protocol.DOM.BackendNodeId;
}): void {
  if (options.includeOpen !== undefined && typeof options.includeOpen !== 'boolean')
    throw new TypeError('includeOpen must be a boolean');
  if (options.rootBackendNodeId !== undefined)
    positiveInt(options.rootBackendNodeId, 'rootBackendNodeId');
}

function resetSlot(
  slot: WorldSlot,
  staleContextId?: number,
  recovering = false,
): WorldEntry | undefined | false {
  if (staleContextId !== undefined) {
    if (slot.cached !== undefined && slot.cached.contextId !== staleContextId) return false;
    if (slot.cached === undefined && slot.pending) return false;
  }
  const previous = slot.cached;
  slot.generation++;
  slot.recovering = recovering;
  slot.cached = undefined;
  slot.pending = undefined;
  return previous;
}

function releaseResponseObjects(session: Session, response: EvalLikeResponse): void {
  releaseRemoteObjects(session, [
    response.result?.objectId,
    response.exceptionDetails?.exception?.objectId,
  ]);
}

function checkEvaluationException(
  session: Session,
  result: EvalLikeResponse,
  mismatchSentinel?: string,
): void {
  try {
    throwEvaluationException(result, session);
  } catch (error) {
    if (
      mismatchSentinel &&
      error instanceof EvaluationError &&
      error.message.includes(mismatchSentinel)
    )
      throw worldMismatchError('Isolated world execution context no longer matches');
    throw error;
  }
}

const ID_START = /^[$_\p{ID_Start}]$/u;
const ID_CONTINUE = /^[$_\u200C\u200D\p{ID_Continue}]$/u;

function isLineTerminator(ch: number): boolean {
  return ch === 0x0a || ch === 0x0d || ch === 0x2028 || ch === 0x2029;
}

/** Splits an ECMA-262 HashbangComment (`#!` at byte 0) so it stays on line 1 of a wrapped Script. */
function splitHashbang(code: string): { hashbang: string; body: string } {
  if (!code.startsWith('#!')) return { hashbang: '', body: code };
  let p = 2;
  while (p < code.length) {
    const ch = code.charCodeAt(p);
    if (ch === 0x0d && code.charCodeAt(p + 1) === 0x0a) {
      p += 2;
      return { hashbang: code.slice(0, p), body: code.slice(p) };
    }
    if (isLineTerminator(ch)) {
      p++;
      return { hashbang: code.slice(0, p), body: code.slice(p) };
    }
    p++;
  }
  return { hashbang: `${code}\n`, body: '' };
}

function decodeUnicodeEscape(code: string, pos: number): { ch: string; next: number } | null {
  if (code[pos] !== '\\' || code[pos + 1] !== 'u') return null;
  if (code[pos + 2] === '{') {
    const close = code.indexOf('}', pos + 3);
    if (close === -1 || close === pos + 3) return null;
    const hex = code.slice(pos + 3, close);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff) return null;
    return { ch: String.fromCodePoint(cp), next: close + 1 };
  }
  const hex = code.slice(pos + 2, pos + 6);
  if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  const cp = parseInt(hex, 16);
  return { ch: String.fromCodePoint(cp), next: pos + 6 };
}

function scanIdentifier(
  code: string,
  pos: number,
): { value: string; hasEscape: boolean; next: number } | null {
  let p = pos;
  let value = '';
  let hasEscape = false;
  while (p < code.length) {
    const test = value.length === 0 ? ID_START : ID_CONTINUE;
    if (code[p] === '\\') {
      const esc = decodeUnicodeEscape(code, p);
      if (!esc || !test.test(esc.ch)) break;
      hasEscape = true;
      value += esc.ch;
      p = esc.next;
    } else {
      const cp = code.codePointAt(p)!;
      const ch = String.fromCodePoint(cp);
      if (!test.test(ch)) break;
      value += ch;
      p += ch.length;
    }
  }
  return value.length > 0 ? { value, hasEscape, next: p } : null;
}

/**
 * Detects whether a JavaScript Script body (after any leading `#!` hashbang) starts with an
 * ECMA-262 `"use strict"` / `'use strict'` Directive Prologue, including Annex B HTML comments
 * (`<!--`, `-->`) and full Unicode-escaped identifier tokenization for ASI boundaries.
 */
function hasUseStrictDirective(code: string): boolean {
  const len = code.length;
  const skipWsAndComments = (start: number, lineStart: boolean) => {
    let p = start;
    let sawLineTerminator = false;
    let atLineStart = lineStart;
    while (p < len) {
      const ch = code.charCodeAt(p);
      if (isLineTerminator(ch)) {
        sawLineTerminator = true;
        atLineStart = true;
        p++;
      } else if (ch === 0x2f && code.charCodeAt(p + 1) === 0x2f) {
        p += 2;
        while (p < len && !isLineTerminator(code.charCodeAt(p))) p++;
      } else if (ch === 0x2f && code.charCodeAt(p + 1) === 0x2a) {
        p += 2;
        while (p + 1 < len && !(code.charCodeAt(p) === 0x2a && code.charCodeAt(p + 1) === 0x2f)) {
          if (isLineTerminator(code.charCodeAt(p))) {
            sawLineTerminator = true;
            atLineStart = true;
          }
          p++;
        }
        if (p + 1 >= len) return { pos: len, sawLineTerminator };
        p += 2;
      } else if (code.startsWith('<!--', p)) {
        p += 4;
        while (p < len && !isLineTerminator(code.charCodeAt(p))) p++;
      } else if (atLineStart && code.startsWith('-->', p)) {
        p += 3;
        while (p < len && !isLineTerminator(code.charCodeAt(p))) p++;
      } else if (/\s/.test(code[p]!)) {
        p++;
      } else {
        break;
      }
    }
    return { pos: p, sawLineTerminator };
  };
  const continuesExpression = (pos: number) => {
    if (pos >= len) return false;
    const ch = code[pos];
    const next = code[pos + 1];
    if (ch === '.') return !(next !== undefined && next >= '0' && next <= '9');
    if (
      ch === '[' ||
      ch === '(' ||
      ch === '`' ||
      ch === '?' ||
      ch === ',' ||
      ch === '*' ||
      ch === '/' ||
      ch === '%' ||
      ch === '<' ||
      ch === '>' ||
      ch === '=' ||
      ch === '&' ||
      ch === '|' ||
      ch === '^'
    ) {
      return true;
    }
    if (ch === '+' && next !== '+') return true;
    if (ch === '-' && next !== '-') return true;
    if (ch === '!' && next === '=') return true;
    const ident = scanIdentifier(code, pos);
    if (ident) {
      return !ident.hasEscape && (ident.value === 'in' || ident.value === 'instanceof');
    }
    return false;
  };
  let i = 0;
  let atLineStart = true;
  for (;;) {
    i = skipWsAndComments(i, atLineStart).pos;
    if (i >= len) return false;
    const quote = code[i];
    if (quote !== '"' && quote !== "'") return false;
    let end = i + 1;
    while (end < len) {
      const c = code[end];
      if (c === '\\') {
        end += code[end + 1] === '\r' && code[end + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (c === '\n' || c === '\r') return false;
      if (c === quote) break;
      end++;
    }
    if (end >= len || code[end] !== quote) return false;
    const raw = code.slice(i, end + 1);
    const after = skipWsAndComments(end + 1, false);
    if (after.pos >= len) {
      return raw === '"use strict"' || raw === "'use strict'";
    }
    if (code[after.pos] === ';') {
      if (raw === '"use strict"' || raw === "'use strict'") return true;
      i = after.pos + 1;
      atLineStart = false;
      continue;
    }
    if (after.sawLineTerminator && !continuesExpression(after.pos)) {
      if (raw === '"use strict"' || raw === "'use strict'") return true;
      i = after.pos;
      atLineStart = true;
      continue;
    }
    return false;
  }
}

function guardDescriptorCheck(token: string, op: '===' | '!=='): string {
  return `Object.getOwnPropertyDescriptor(globalThis,${JSON.stringify(GUARD_KEY)})?.value${op}${JSON.stringify(token)}`;
}

function guardConditionExpr(token: string): string {
  return `(()=>{try{return ${guardDescriptorCheck(token, '===')}}catch{return false}})()`;
}

function createGuardCheck(entry: WorldEntry): { mismatch?: string; statement: string } {
  if (entry.kind !== 'guard') return { statement: '' };
  const mismatch = `__scdp_iso_mismatch_${randomUUID()}__`;
  return {
    mismatch,
    statement: `try{if(${guardDescriptorCheck(entry.token, '!==')})throw 0}catch{throw ${JSON.stringify(mismatch)}};`,
  };
}

function buildGuardedFunctionExpression(
  fnSource: string,
  serializedArg: string,
  token: string,
  mismatch: string,
): string {
  return `${guardConditionExpr(token)}?(${fnSource})(${serializedArg}):(()=>{throw ${JSON.stringify(mismatch)}})()`;
}

function buildGuardedCodeExpression(
  code: string,
  token: string,
  mismatch: string,
  noEval: boolean,
): string {
  const check = guardConditionExpr(token);
  const m = JSON.stringify(mismatch);
  if (noEval) {
    const { hashbang, body } = splitHashbang(code);
    const prefix = hasUseStrictDirective(body) ? '"use strict";' : '';
    return `${hashbang}${prefix}if(!${check})throw ${m};{\n${body}\n}`;
  }
  return `${check}?(0,eval)(${JSON.stringify(code)}):(()=>{throw ${m}})()`;
}

function withLateExceptionCleanup(
  wait: WaitOptions,
  session: Session,
  disposeSignal: AbortSignal,
): LedgerOptions {
  return {
    ...withSignal(wait, disposeSignal),
    [ON_LATE_REPLY]: (result: unknown) => {
      releaseResponseObjects(session, result as EvalLikeResponse);
    },
  };
}

async function boundedOnSession<T>(
  promise: Promise<T>,
  wait: WaitOptions,
  session: Session,
  disposeSignal: AbortSignal,
  disposedError: () => Error,
  label: string,
): Promise<T> {
  if (session.closed) throw session.closedError();
  if (disposeSignal.aborted) throw disposedError();
  const endCtrl = new AbortController();
  const off = session.disconnected.on((err) => endCtrl.abort(err));
  const combined = wait.signal
    ? AbortSignal.any([wait.signal, disposeSignal, endCtrl.signal])
    : AbortSignal.any([disposeSignal, endCtrl.signal]);
  try {
    return await bounded(promise, { ...wait, signal: combined }, label);
  } catch (error) {
    if (session.closed) throw session.closeReason ?? error;
    if (disposeSignal.aborted) throw disposedError();
    throw error;
  } finally {
    off();
  }
}

/** Whether Chrome rejected our own isolated-world `globalThis` handle or context as gone/mismatched. */
function isWorldGone(error: unknown): boolean {
  return isWorldMismatchError(error) || isObjectGone(error);
}

/**
 * Whether a `Runtime.callFunctionOn` failure proves user code never started executing
 * (guard mismatch or pre-invocation context/object lookup failure, as opposed to
 * `Execution context was destroyed` / `Inspected target navigated or closed` which can occur
 * during or after callback execution).
 */
function isFailedBeforeCall(error: unknown): boolean {
  return (
    isWorldMismatchError(error) ||
    (error instanceof ProtocolError &&
      error.code === -32000 &&
      /Cannot find context with specified id|Could not find object with given id/i.test(
        error.protocolMessage,
      ))
  );
}

class TargetWorldRegistry {
  readonly slots = new Map<string, WorldSlot<LightWorldEntry>>();
  private readonly connection: Connection;
  private offDestroyed?: () => void;
  private offCrashed?: () => void;
  private offDisconnected?: () => void;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  private ensureListeners(): void {
    if (this.offDisconnected || this.connection.closed) return;
    // Passive listeners only: never sends Target.setDiscoverTargets or *.enable.
    this.offDestroyed = this.connection.root.on('Target.targetDestroyed', ({ targetId }) => {
      this.invalidate({ targetId });
    });
    this.offCrashed = this.connection.root.on('Target.targetCrashed', ({ targetId }) => {
      this.invalidate({ targetId });
    });
    this.offDisconnected = this.connection.disconnected.on(() => {
      this.clearAll();
    });
  }

  private pruneListeners(): void {
    if (this.slots.size > 0) return;
    this.offDestroyed?.();
    this.offCrashed?.();
    this.offDisconnected?.();
    this.offDestroyed = undefined;
    this.offCrashed = undefined;
    this.offDisconnected = undefined;
  }

  slot(
    targetId: string,
    frameId: string,
    worldName: string,
    grantUniversalAccess: boolean,
    verification: 'guard' | 'none',
  ): WorldSlot<LightWorldEntry> {
    const key = `${targetId}\0${frameId}\0${worldName}\0${grantUniversalAccess ? 1 : 0}\0${verification}`;
    let slot = this.slots.get(key);
    if (!slot) {
      this.ensureListeners();
      slot = {
        targetId,
        frameId,
        worldName,
        grantUniversalAccess,
        verification,
        generation: 0,
        recovering: false,
      };
      this.slots.set(key, slot);
    }
    return slot;
  }

  invalidate(filter: InvalidateIsolatedWorldsFilter = {}, staleContextId?: number): void {
    for (const [key, slot] of this.slots) {
      if (filter.targetId !== undefined && slot.targetId !== filter.targetId) continue;
      if (filter.frameId !== undefined && slot.frameId !== filter.frameId) continue;
      if (filter.worldName !== undefined && slot.worldName !== filter.worldName) continue;
      if (resetSlot(slot, staleContextId) === false) continue;
      this.slots.delete(key);
    }
    this.pruneListeners();
  }

  private clearAll(): void {
    for (const slot of this.slots.values()) resetSlot(slot);
    this.slots.clear();
    this.pruneListeners();
  }
}

const targetRegistries = new WeakMap<Connection, TargetWorldRegistry>();
const connectionDefaultWorldNames = new WeakMap<Connection, string>();

function targetRegistry(connection: Connection): TargetWorldRegistry {
  let registry = targetRegistries.get(connection);
  if (!registry) {
    registry = new TargetWorldRegistry(connection);
    targetRegistries.set(connection, registry);
  }
  return registry;
}

/**
 * Explicitly evicts target-scoped (`scope: 'target'`) isolated-world cache entries on `connection`
 * matching `filter` (or all entries on `connection` when `filter` is omitted). Sends no CDP
 * commands. Useful after raw `Page.navigate` / `Page.reload` or when `Target.setDiscoverTargets`
 * is not enabled on a bare `Connection`.
 */
export function invalidateIsolatedWorlds(
  connection: Connection,
  filter: InvalidateIsolatedWorldsFilter = {},
): void {
  targetRegistries.get(connection)?.invalidate(filter);
}

/**
 * Lightweight isolated-world helper for raw sessions (`attach: 'none'`).
 * Never calls `Runtime.enable`, `Page.enable` or `DOM.enable`, never falls back to the page's main
 * world, supports both session-bound (`scope: 'session'`) and cross-`TargetSession`
 * (`scope: 'target'`) caching with configurable `verification` (`'strict'`, `'guard'`, `'none'`),
 * and rebuilds/retries at most once on context loss.
 */
export class IsolatedWorld {
  readonly session: Session;
  readonly targetId?: string;
  readonly frameId: string;
  readonly worldName: string;
  readonly grantUniversalAccess: boolean;
  readonly scope: IsolatedWorldScope;
  readonly verification: IsolatedWorldVerification;
  private readonly onEvent?: IsolatedWorldObserver;
  private readonly localSlot?: WorldSlot;
  private disposeEpoch = 0;
  private disposeController = new AbortController();
  private offDisconnect?: () => void;

  constructor(session: Session, options: IsolatedWorldOptions = {}) {
    const normalized = normalizeWorldOptions(session, options, 'IsolatedWorld', true);
    this.session = session;
    this.targetId = normalized.targetId;
    this.frameId = normalized.frameId!;
    this.worldName = normalized.worldName;
    this.grantUniversalAccess = normalized.grantUniversalAccess;
    this.scope = normalized.scope;
    this.verification = normalized.verification;
    this.onEvent = options.onEvent;
    if (this.scope === 'session') {
      this.localSlot = {
        targetId: this.targetId,
        frameId: this.frameId,
        worldName: this.worldName,
        grantUniversalAccess: this.grantUniversalAccess,
        verification: this.verification,
        generation: 0,
        recovering: false,
      };
    }
  }

  private activeSlot(): WorldSlot {
    if (this.localSlot) return this.localSlot;
    return targetRegistry(this.session.connection).slot(
      this.targetId!,
      this.frameId,
      this.worldName,
      this.grantUniversalAccess,
      this.verification as 'guard' | 'none',
    );
  }

  private releaseGroup(objectGroup: string): void {
    void releaseObjectGroup(this.session, objectGroup);
  }

  private disposedError(): Error {
    if (this.session.closed) return this.session.closedError();
    return new StaleElementError('IsolatedWorld was disposed', { reason: 'disposed' });
  }

  private initWait(disposeSignal: AbortSignal, callerTimeout?: number): () => WaitOptions {
    const cap = Math.min(this.session.connection.timeout, Math.max(callerTimeout ?? 0, 10_000));
    return budget(
      {
        timeout: cap,
        ...(this.scope === 'session' ? { signal: disposeSignal } : {}),
      },
      'isolated world creation',
    );
  }

  private assertSessionActive(epoch: number): void {
    if (this.scope === 'session' && this.disposeEpoch !== epoch) throw this.disposedError();
  }

  private async createWorldContext(session: Session, initStep: () => WaitOptions): Promise<number> {
    try {
      const { executionContextId } = await session.sendWith(
        'Page.createIsolatedWorld',
        initStep(),
        {
          frameId: this.frameId,
          worldName: this.worldName,
          ...(this.grantUniversalAccess ? { grantUniveralAccess: true } : {}),
        },
      );
      return executionContextId;
    } catch (error) {
      if (isFrameGone(error))
        throw new StaleElementError('Frame is detached', {
          cause: error,
          reason: 'frame-detached',
        });
      throw error;
    }
  }

  private async confirmWorldContext(
    session: Session,
    executionContextId: number,
    initStep: () => WaitOptions,
    epoch: number,
  ): Promise<number> {
    const confirmedId = await this.createWorldContext(session, initStep);
    this.assertSessionActive(epoch);
    if (confirmedId !== executionContextId)
      throw worldMismatchError('Isolated world handle does not match the requested worldName');
    return confirmedId;
  }

  private async bindGlobalObject(
    session: Session,
    executionContextId: number,
    objectGroup: string,
    initStep: () => WaitOptions,
    epoch: number,
    onAllocated: () => void,
    onLateAllocated: () => void,
  ): Promise<{ objectId: string; isolated: { isolate: string; context: number } }> {
    const globalRes = await session.sendWith(
      'Runtime.evaluate',
      {
        ...initStep(),
        [ON_LATE_REPLY]: (reply: Protocol.Runtime.EvaluateResponse) => {
          if (reply.exceptionDetails) releaseResponseObjects(session, reply);
          if (reply.result?.objectId) onLateAllocated();
        },
      } as LedgerOptions,
      {
        expression: 'globalThis',
        contextId: executionContextId,
        objectGroup,
        generatePreview: false,
        silent: true,
        disableBreaks: true,
      },
    );
    if (globalRes.result.objectId) onAllocated();
    if (this.scope === 'session' && this.disposeEpoch !== epoch) {
      if (globalRes.exceptionDetails) releaseResponseObjects(session, globalRes);
      throw this.disposedError();
    }
    checkEvaluationException(session, globalRes);
    const objectId = globalRes.result.objectId;
    if (!objectId) throw new EvaluationError('Isolated world global object is unavailable');
    const isolated = parseRemoteObjectId(objectId);
    if (isolated.context !== executionContextId)
      throw worldMismatchError('Isolated world handle context does not match creation');
    return { objectId, isolated };
  }

  private async stampGuardToken(
    session: Session,
    objectId: string,
    initStep: () => WaitOptions,
    errorMessage: string,
    epoch?: number,
  ): Promise<string> {
    const res = await session.sendWith('Runtime.callFunctionOn', initStep(), {
      objectId,
      functionDeclaration: STAMP_GUARD_FN,
      arguments: [{ value: GUARD_KEY }, { value: `scdp:${randomUUID()}` }],
      returnByValue: true,
      silent: true,
    });
    if (epoch !== undefined && this.scope === 'session' && this.disposeEpoch !== epoch) {
      releaseResponseObjects(session, res);
      throw this.disposedError();
    }
    checkEvaluationException(session, res);
    const token = res.result.value;
    if (typeof token !== 'string' || !token.startsWith('scdp:'))
      throw worldMismatchError(errorMessage);
    return token;
  }

  private createEntry<E extends WorldEntry>(
    slot: WorldSlot,
    epoch: number,
    disposeSignal: AbortSignal,
    callerTimeout: number | undefined,
    callObserver: IsolatedWorldObserver | undefined,
    build: (
      session: Session,
      initStep: () => WaitOptions,
      onRollback: (fn: () => void) => void,
    ) => Promise<E>,
  ): Promise<E> {
    if (this.disposeEpoch !== epoch) return Promise.reject(this.disposedError());
    const observers = (slot.pendingObservers ??= new Set());
    if (this.onEvent) observers.add(this.onEvent);
    if (callObserver) observers.add(callObserver);
    if (!slot.pending) {
      if (this.scope === 'session') {
        this.offDisconnect ??= this.session.disconnected.on(() => this.dispose());
      }
      const generation = slot.generation;
      const wasRecovering = slot.recovering;
      const batchObservers = observers;
      const session = this.session;
      const initStep = this.initWait(disposeSignal, callerTimeout);
      let rollback: (() => void) | undefined;
      let settled = false;
      let task!: Promise<E>;
      task = (async (): Promise<E> => {
        try {
          const entry = await build(session, initStep, (fn) => {
            rollback = fn;
          });
          settled = true;
          this.assertSessionActive(epoch);
          if (slot.pending === task && slot.generation === generation) {
            slot.cached = entry;
            slot.recovering = false;
            slot.pending = undefined;
            slot.pendingObservers = undefined;
            notifyObservers(batchObservers, wasRecovering ? 'recovered' : 'created', {
              targetId: this.targetId,
              frameId: this.frameId,
              worldName: this.worldName,
              contextId: entry.contextId,
            });
            return entry;
          }
          throw worldMismatchError('Isolated world was invalidated during creation');
        } catch (error) {
          settled = true;
          if (slot.pending === task) {
            slot.pending = undefined;
            slot.pendingObservers = undefined;
          }
          rollback?.();
          if (this.scope !== 'session' || this.disposeEpoch === epoch) {
            notifyObservers(batchObservers, 'create-failed', {
              targetId: this.targetId,
              frameId: this.frameId,
              worldName: this.worldName,
              error,
            });
          }
          throw error;
        }
      })();
      if (!settled) slot.pending = task;
      void task.catch(() => {});
      return task;
    }
    return slot.pending as Promise<E>;
  }

  private makeGroupReleaser(session: Session, objectGroup: string) {
    let allocated = false;
    let released = false;
    const releaseOnce = () => {
      if (!allocated || released) return;
      released = true;
      void releaseObjectGroup(session, objectGroup);
    };
    return {
      markAllocated: () => {
        allocated = true;
      },
      onLateAllocated: () => {
        allocated = true;
        releaseOnce();
      },
      releaseOnce,
    };
  }

  private createStrictEntry(
    slot: WorldSlot,
    epoch: number,
    disposeSignal: AbortSignal,
    callerTimeout?: number,
    callObserver?: IsolatedWorldObserver,
  ): Promise<StrictWorldEntry> {
    return this.createEntry(
      slot,
      epoch,
      disposeSignal,
      callerTimeout,
      callObserver,
      async (session, initStep, onRollback) => {
        const objectGroup = `scdp-isolated-${randomUUID()}`;
        const group = this.makeGroupReleaser(session, objectGroup);
        onRollback(group.releaseOnce);
        const executionContextId = await this.createWorldContext(session, initStep);
        this.assertSessionActive(epoch);
        const { objectId, isolated } = await this.bindGlobalObject(
          session,
          executionContextId,
          objectGroup,
          initStep,
          epoch,
          group.markAllocated,
          group.onLateAllocated,
        );
        const verifyGroup = `scdp-isolated-verify-${randomUUID()}`;
        const alwaysReleaseVerify = { name: verifyGroup, released: true };
        let verifyAllocated = false;
        const resolveVerifyNode = async (
          backendNodeId: number,
          contextId: number | undefined,
          missingMessage: string,
        ): Promise<string> => {
          const { object } = await session.sendWith(
            'DOM.resolveNode',
            lateGroupRelease(initStep(), session, alwaysReleaseVerify),
            {
              backendNodeId,
              ...(contextId !== undefined ? { executionContextId: contextId } : {}),
              objectGroup: verifyGroup,
            },
          );
          if (object.objectId) verifyAllocated = true;
          this.assertSessionActive(epoch);
          if (!object.objectId) throw worldMismatchError(missingMessage);
          return object.objectId;
        };
        try {
          const doc = await session.sendWith(
            'Runtime.callFunctionOn',
            {
              ...initStep(),
              [ON_LATE_REPLY]: (reply: Protocol.Runtime.CallFunctionOnResponse) => {
                if (reply.exceptionDetails) releaseResponseObjects(session, reply);
                if (reply.result?.objectId) this.releaseGroup(verifyGroup);
              },
            } as LedgerOptions,
            {
              objectId,
              functionDeclaration: 'function(){return this.document}',
              objectGroup: verifyGroup,
              generatePreview: false,
              silent: true,
            },
          );
          if (doc.result.objectId) verifyAllocated = true;
          if (this.disposeEpoch !== epoch) {
            if (doc.exceptionDetails) releaseResponseObjects(session, doc);
            throw this.disposedError();
          }
          checkEvaluationException(session, doc);
          if (!doc.result.objectId)
            throw worldMismatchError('Isolated world document is unavailable');
          const { node } = await session.sendWith('DOM.describeNode', initStep(), {
            objectId: doc.result.objectId,
          });
          this.assertSessionActive(epoch);
          if (node.frameId && node.frameId !== this.frameId)
            throw worldMismatchError('Isolated world resolved to a different frame');
          const mainDocId = await resolveVerifyNode(
            node.backendNodeId,
            undefined,
            'Main-world document is unavailable during verification',
          );
          const main = parseRemoteObjectId(mainDocId);
          if (main.isolate !== isolated.isolate || main.context === isolated.context)
            throw worldMismatchError(
              'Isolated world handle collided with the main-world execution context',
            );
          const confirmedId = await this.confirmWorldContext(
            session,
            executionContextId,
            initStep,
            epoch,
          );
          const confirmedDocId = await resolveVerifyNode(
            node.backendNodeId,
            confirmedId,
            'Isolated world document confirmation is unavailable',
          );
          const confirmed = parseRemoteObjectId(confirmedDocId);
          if (confirmed.isolate !== isolated.isolate || confirmed.context !== isolated.context)
            throw worldMismatchError('Isolated world confirmation resolved to a different context');
          const sameWorld = await session.sendWith('Runtime.callFunctionOn', initStep(), {
            objectId: doc.result.objectId,
            functionDeclaration: 'function(other){return this === other}',
            arguments: [{ objectId: confirmedDocId }],
            returnByValue: true,
            silent: true,
          });
          releaseResponseObjects(session, sameWorld);
          this.assertSessionActive(epoch);
          if (sameWorld.exceptionDetails || sameWorld.result.value !== true)
            throw worldMismatchError('Isolated world handle does not match the named world');
        } catch (error) {
          this.assertSessionActive(epoch);
          if (isNodeGone(error) || isWorldMismatch(error))
            throw worldMismatchError(
              'Isolated world document or world changed during verification',
            );
          throw error;
        } finally {
          if (verifyAllocated) this.releaseGroup(verifyGroup);
        }
        return { kind: 'strict', contextId: executionContextId, objectId, objectGroup };
      },
    );
  }

  private createGuardEntry(
    slot: WorldSlot,
    epoch: number,
    disposeSignal: AbortSignal,
    callerTimeout?: number,
    callObserver?: IsolatedWorldObserver,
  ): Promise<GuardWorldEntry> {
    return this.createEntry(
      slot,
      epoch,
      disposeSignal,
      callerTimeout,
      callObserver,
      async (session, initStep) => {
        const objectGroup = `scdp-isolated-guard-${randomUUID()}`;
        const group = this.makeGroupReleaser(session, objectGroup);
        try {
          const executionContextId = await this.createWorldContext(session, initStep);
          this.assertSessionActive(epoch);
          const { objectId } = await this.bindGlobalObject(
            session,
            executionContextId,
            objectGroup,
            initStep,
            epoch,
            group.markAllocated,
            group.onLateAllocated,
          );
          await this.confirmWorldContext(session, executionContextId, initStep, epoch);
          const token = await this.stampGuardToken(
            session,
            objectId,
            initStep,
            'Isolated world guard token could not be initialized',
            epoch,
          );
          return { kind: 'guard', contextId: executionContextId, token };
        } finally {
          group.releaseOnce();
        }
      },
    );
  }

  private createNoneEntry(
    slot: WorldSlot,
    epoch: number,
    disposeSignal: AbortSignal,
    callerTimeout?: number,
    callObserver?: IsolatedWorldObserver,
  ): Promise<NoneWorldEntry> {
    return this.createEntry(
      slot,
      epoch,
      disposeSignal,
      callerTimeout,
      callObserver,
      async (session, initStep) => {
        const executionContextId = await this.createWorldContext(session, initStep);
        this.assertSessionActive(epoch);
        return { kind: 'none', contextId: executionContextId };
      },
    );
  }

  private async verifyStrictEntry(
    slot: WorldSlot,
    entry: StrictWorldEntry,
    options: LedgerOptions,
  ): Promise<boolean> {
    try {
      const res = await this.session.sendWith('Runtime.callFunctionOn', options, {
        objectId: entry.objectId,
        functionDeclaration: 'function(){return 1}',
        returnByValue: true,
        silent: true,
      });
      releaseResponseObjects(this.session, res);
      return true;
    } catch (error) {
      if (!isWorldGone(error)) throw error;
      this.markEntryLost(slot, entry);
      return false;
    }
  }

  private async verifyGuardEntry(
    slot: WorldSlot,
    entry: GuardWorldEntry,
    step: () => WaitOptions,
    epoch: number,
    disposeSignal: AbortSignal,
  ): Promise<boolean> {
    try {
      const { mismatch, statement } = createGuardCheck(entry);
      const res = await this.session.sendWith(
        'Runtime.evaluate',
        withLateExceptionCleanup(step(), this.session, disposeSignal),
        {
          expression: `(()=>{${statement}return 1})()`,
          contextId: entry.contextId,
          returnByValue: true,
          silent: true,
          disableBreaks: true,
        },
      );
      if (this.disposeEpoch !== epoch) {
        releaseResponseObjects(this.session, res);
        throw this.disposedError();
      }
      checkEvaluationException(this.session, res, mismatch);
      return true;
    } catch (error) {
      if (this.disposeEpoch !== epoch) throw this.disposedError();
      if (!isWorldGone(error)) throw error;
      this.markEntryLost(slot, entry);
      return false;
    }
  }

  private async ensureStrictGuard(
    entry: StrictWorldEntry,
    step: () => WaitOptions,
    disposeSignal: AbortSignal,
  ): Promise<WorldGuard> {
    if (entry.guard) return entry.guard;
    const wait = step();
    let pending = entry.guardPending;
    if (!pending) {
      const mismatch = `__scdp_iso_mismatch_${randomUUID()}__`;
      const initStep = this.initWait(disposeSignal, wait.timeout);
      let settled = false;
      let task!: Promise<WorldGuard>;
      task = (async () => {
        try {
          const token = await this.stampGuardToken(
            this.session,
            entry.objectId,
            initStep,
            'Isolated world guard token is unavailable',
          );
          const guard: WorldGuard = { key: GUARD_KEY, token, mismatch };
          entry.guard = guard;
          return guard;
        } finally {
          settled = true;
          if (entry.guardPending === task) entry.guardPending = undefined;
        }
      })();
      if (!settled) entry.guardPending = task;
      void task.catch(() => {});
      pending = task;
    }
    return boundedOnSession(
      pending,
      wait,
      this.session,
      disposeSignal,
      () => this.disposedError(),
      'isolated world guard',
    );
  }

  private async acquire(
    slot: WorldSlot,
    step: () => WaitOptions,
    verify: boolean,
    epoch: number,
    disposeSignal: AbortSignal,
    callObserver?: IsolatedWorldObserver,
  ): Promise<WorldEntry> {
    if (this.session.closed) throw this.session.closedError();
    if (this.disposeEpoch !== epoch) throw this.disposedError();
    const wait = step();
    const cached = slot.cached;
    if (cached) {
      if (!verify || cached.kind === 'none') return cached;
      if (cached.kind === 'strict') {
        if (
          await this.verifyStrictEntry(
            slot,
            cached,
            withLateExceptionCleanup(wait, this.session, disposeSignal),
          )
        ) {
          if (this.disposeEpoch !== epoch) throw this.disposedError();
          return cached;
        }
      } else {
        if (await this.verifyGuardEntry(slot, cached, step, epoch, disposeSignal)) {
          if (this.disposeEpoch !== epoch) throw this.disposedError();
          return cached;
        }
      }
    }
    if (this.disposeEpoch !== epoch) throw this.disposedError();
    const createWait = step();
    const creating: Promise<WorldEntry> =
      this.verification === 'strict'
        ? this.createStrictEntry(slot, epoch, disposeSignal, createWait.timeout, callObserver)
        : this.verification === 'guard'
          ? this.createGuardEntry(slot, epoch, disposeSignal, createWait.timeout, callObserver)
          : this.createNoneEntry(slot, epoch, disposeSignal, createWait.timeout, callObserver);
    const entry = await boundedOnSession(
      creating,
      createWait,
      this.session,
      disposeSignal,
      () => this.disposedError(),
      'isolated world creation',
    );
    if (this.disposeEpoch !== epoch) throw this.disposedError();
    return entry;
  }

  private markEntryLost(slot: WorldSlot, stale: WorldEntry): void {
    if (slot.cached !== stale) return;
    resetSlot(slot, undefined, true);
    if (stale.kind === 'strict') this.releaseGroup(stale.objectGroup);
  }

  private async withWorld<T>(
    options: IsolatedRunOptions,
    config: {
      label: string;
      verify: boolean;
      includeObjectGoneOnBody?: boolean;
      checkClosedFirst?: boolean;
    },
    body: (ctx: {
      entry: WorldEntry;
      step: () => WaitOptions;
      epoch: number;
      disposeSignal: AbortSignal;
      setRetriable: (retriable: boolean) => void;
    }) => Promise<T>,
  ): Promise<T> {
    if (config.checkClosedFirst) {
      if (this.session.closed) throw this.session.closedError();
      if (options.signal?.aborted) throw abortReason(options.signal);
    }
    const epoch = this.disposeEpoch;
    const disposeSignal = this.disposeController.signal;
    const step = budget(options, config.label);
    const retry = options.retryOnContextGone ?? true;
    const objectGoneOnBody = config.includeObjectGoneOnBody ?? true;
    for (let attempt = 0; ; attempt++) {
      const slot = this.activeSlot();
      let entry: WorldEntry | undefined;
      let retriable = true;
      try {
        entry = await this.acquire(
          slot,
          step,
          config.verify,
          epoch,
          disposeSignal,
          options.onEvent,
        );
        if (this.disposeEpoch !== epoch) throw this.disposedError();
        return await body({
          entry,
          step,
          epoch,
          disposeSignal,
          setRetriable: (value) => {
            retriable = value;
          },
        });
      } catch (error) {
        if (this.disposeEpoch !== epoch) throw this.disposedError();
        const siblingDetached =
          !entry &&
          this.scope === 'target' &&
          !this.session.closed &&
          error instanceof SessionEndedError;
        const gone =
          entry && !objectGoneOnBody
            ? isContextGone(error) || isWorldMismatchError(error)
            : isWorldGone(error) || siblingDetached;
        if (!gone) throw error;
        if (entry) this.markEntryLost(slot, entry);
        else if (isWorldGone(error)) slot.recovering = true;
        if (!retry || attempt > 0 || !retriable) throw error;
      }
    }
  }

  private async resolveNodeInGroup(
    backendNodeId: Protocol.DOM.BackendNodeId,
    executionContextId: number,
    group: ObjectGroupScope,
    wait: WaitOptions,
    required = false,
    missingMessage?: string,
    releaseMode: 'group' | 'object' = 'group',
  ): Promise<Protocol.Runtime.RemoteObjectId | undefined> {
    const sendWait: LedgerOptions =
      releaseMode === 'object'
        ? {
            ...wait,
            [ON_LATE_REPLY]: (reply) => {
              const lateId = (reply as Protocol.DOM.ResolveNodeResponse | undefined)?.object
                ?.objectId;
              releaseRemoteObjects(this.session, [lateId]);
            },
          }
        : wait;
    const objectId = await resolveBackendNode(
      (params, sendOpts) => this.session.sendWith('DOM.resolveNode', sendOpts, params),
      backendNodeId,
      {
        session: this.session,
        wait: sendWait,
        ...(releaseMode === 'group' ? { group } : {}),
        objectGroup: group.name,
        executionContextId,
        required,
        missingMessage,
      },
    );
    if (objectId && group.releasing) {
      if (releaseMode === 'object') releaseRemoteObjects(this.session, [objectId]);
      else this.releaseGroup(group.name);
      return undefined;
    }
    return objectId;
  }

  private async callWorldFunction(
    entry: WorldEntry,
    groupName: string,
    params: {
      functionDeclaration: string;
      arguments: Protocol.Runtime.CallArgument[];
      awaitPromise?: boolean;
      extras: CallFunctionExtras;
      mismatch?: string;
      asyncSentinel?: string;
    },
    step: () => WaitOptions,
    epoch: number,
    disposeSignal: AbortSignal,
    onFailedBeforeCall: () => void,
  ): Promise<unknown> {
    let res: Protocol.Runtime.CallFunctionOnResponse;
    try {
      res = await this.session.sendWith(
        'Runtime.callFunctionOn',
        withLateExceptionCleanup(step(), this.session, disposeSignal),
        {
          ...(entry.kind === 'strict'
            ? { objectId: entry.objectId }
            : { executionContextId: entry.contextId }),
          objectGroup: groupName,
          functionDeclaration: params.functionDeclaration,
          arguments: params.arguments,
          ...(params.awaitPromise ? { awaitPromise: true } : {}),
          returnByValue: true,
          ...params.extras,
        },
      );
    } catch (error) {
      if (isFailedBeforeCall(error)) onFailedBeforeCall();
      throw error;
    }
    if (this.disposeEpoch !== epoch) {
      releaseResponseObjects(this.session, res);
      throw this.disposedError();
    }
    if (
      params.asyncSentinel &&
      res.exceptionDetails &&
      formatExceptionDetails(res.exceptionDetails).includes(params.asyncSentinel)
    ) {
      releaseResponseObjects(this.session, res);
      throw new TypeError('callOnNodes callback must return a synchronous value, not a Promise');
    }
    try {
      checkEvaluationException(this.session, res, params.mismatch);
    } catch (error) {
      if (isFailedBeforeCall(error)) onFailedBeforeCall();
      throw error;
    }
    return decodeRemoteValue(res.result);
  }

  /**
   * Resolves (or verifies and reuses) this isolated world's numeric execution context ID without
   * enabling `Runtime`, `Page` or `DOM`.
   *
   * With `verification: 'none'`, a warm cache returns in **0 CDP roundtrips** (ideal for passing
   * `executionContextId` to `DOM.resolveNode`). With `'strict'` or `'guard'`, cold bind verifies
   * the world (and seeds the guard token in `'guard'` mode) before returning, and warm cache hits
   * verify in 1 roundtrip.
   *
   * Note on lifetime: a numeric `executionContextId` is a point-in-time snapshot valid only while
   * the current document and renderer process stay alive; Chrome may reuse numeric IDs across
   * process boundaries after navigation. Prefer `evaluate()` when you want handle- or guard-bound
   * execution without exposing a numeric ID.
   */
  async context(options: IsolatedRunOptions = {}): Promise<number> {
    return this.withWorld(
      options,
      { label: 'isolated world creation', verify: true, checkClosedFirst: true },
      async ({ entry }) => entry.contextId,
    );
  }

  /**
   * Drops the cached execution context for this world (including the shared connection-level slot
   * when `scope: 'target'`). When `staleContextId` is given, only drops it if the cache still holds
   * that ID (so concurrent callers do not clobber a freshly rebuilt world).
   */
  invalidate(staleContextId?: number): void {
    if (!this.localSlot) {
      targetRegistries.get(this.session.connection)?.invalidate(
        {
          targetId: this.targetId,
          frameId: this.frameId,
          worldName: this.worldName,
        },
        staleContextId,
      );
      return;
    }
    const previous = resetSlot(this.localSlot, staleContextId);
    if (previous && previous.kind === 'strict') this.releaseGroup(previous.objectGroup);
  }

  /**
   * Disposes this `IsolatedWorld` wrapper: immediately settles any pending waits on this instance
   * (including active `run()` callbacks and in-flight `evaluate()` commands) with
   * `StaleElementError`, removes its disconnect listener, and—for `scope: 'session'`—clears cached
   * state and releases its remote object handle. For `scope: 'target'`, the shared connection-level
   * target cache is preserved for subsequent `TargetSession`s (use `invalidate()` or
   * `invalidateIsolatedWorlds()` for explicit eviction).
   */
  dispose(): void {
    const controller = this.disposeController;
    this.disposeEpoch++;
    this.disposeController = new AbortController();
    if (this.localSlot) this.invalidate();
    this.offDisconnect?.();
    this.offDisconnect = undefined;
    controller.abort(this.disposedError());
  }

  /**
   * Runs `task` with an isolated-world execution context ID and a shared deadline stepper.
   * With `verification: 'none'`, warm calls enter `task` in **0 CDP roundtrips** while retaining
   * automatic 1-retry rebuild if `task` (such as `DOM.resolveNode`) rejects with `isContextGone`.
   */
  async run<T>(
    task: (contextId: number, step: () => WaitOptions) => Promise<T>,
    options: IsolatedRunOptions = {},
  ): Promise<T> {
    return this.withWorld(
      options,
      { label: 'isolated world operation', verify: true, includeObjectGoneOnBody: false },
      async ({ entry, step, epoch, disposeSignal }) => {
        step();
        const running = new Promise<T>((resolve, reject) => {
          try {
            resolve(task(entry.contextId, step));
          } catch (error) {
            reject(error);
          }
        });
        void running.catch(() => {});
        const result = await bounded(
          running,
          withSignal(step(), disposeSignal),
          'isolated world operation',
        );
        if (this.disposeEpoch !== epoch) throw this.disposedError();
        return result;
      },
    );
  }

  /**
   * Runs `task` with a fresh managed `ObjectGroupScope` and this isolated world's execution
   * context ID, releasing the object group automatically on completion, error, cancellation, or
   * retry.
   */
  async withObjectGroup<T>(
    task: (scope: ObjectGroupScope, contextId: number, step: () => WaitOptions) => Promise<T>,
    options: IsolatedRunOptions & { objectGroup?: string } = {},
  ): Promise<T> {
    if (options.objectGroup !== undefined && !options.objectGroup)
      throw new TypeError('objectGroup name must be a non-empty string');
    const disposeSignal = this.disposeController.signal;
    let activeScope: ObjectGroupScope | undefined;
    try {
      return await this.run(async (contextId, step) => {
        const scope = new ObjectGroupScope(this.session, options.objectGroup);
        activeScope = scope;
        const onDispose = () => {
          void scope.release().catch(() => {});
        };
        disposeSignal.addEventListener('abort', onDispose, { once: true });
        try {
          return await task(scope, contextId, step);
        } finally {
          disposeSignal.removeEventListener('abort', onDispose);
          void scope.release().catch(() => {});
        }
      }, options);
    } finally {
      void activeScope?.release().catch(() => {});
    }
  }

  /**
   * Resolves a batch of `backendNodeId`s into this isolated world in chunks, invokes synchronous
   * `fn(el, arg, shadow)` on every resolved node in one `Runtime.callFunctionOn` per chunk, and
   * registers each chunk's `ObjectGroupScope` release on the connection without delaying caller
   * deadlines. Never enables `DOM`, `Runtime`, or `Page`, never shadows page globals in `fn`'s
   * lexical scope, never writes to `globalThis`, and rejects `async` functions or Promise-returning
   * callbacks with `TypeError`.
   *
   * When `includeClosedShadow: true` (or `discovered` is supplied without `includeClosedShadow:
   * false`), discovers/resolves closed shadow roots once per attempt and injects a frozen read-only
   * `BrowserClosedShadowLookup` as the third argument to `fn(el, arg, shadow)`.
   *
   * Respects `verification` (`'strict'` binds to `entry.objectId`, `'guard'` verifies the world
   * guard token before invoking `fn`, `'none'` executes directly). Rebuilds and retries once on
   * context loss only before any chunk's user callback has executed (unless `retryOnContextGone:
   * false`), so already-completed chunks are never replayed or mixed across documents.
   */
  callOnNodes<T = unknown, A = unknown>(
    backendNodeIds: readonly Protocol.DOM.BackendNodeId[],
    fn: (element: Element, arg: A, shadow: BrowserClosedShadowLookup) => SyncNodeCallResult<T>,
    arg: A | undefined,
    options: IsolatedCallOnNodesOptions &
      (
        | { includeClosedShadow: true }
        | {
            includeClosedShadow?: true;
            discovered: ClosedShadowDiscovery | readonly ClosedShadowRootEntry[];
          }
      ),
  ): Promise<Array<NodeCallResult<T>>>;
  callOnNodes<T = unknown, A = unknown>(
    backendNodeIds: readonly Protocol.DOM.BackendNodeId[],
    fn: (element: Element, arg: A, shadow?: BrowserClosedShadowLookup) => SyncNodeCallResult<T>,
    arg?: A,
    options?: IsolatedCallOnNodesOptions,
  ): Promise<Array<NodeCallResult<T>>>;
  async callOnNodes<T = unknown, A = unknown>(
    backendNodeIds: readonly Protocol.DOM.BackendNodeId[],
    fn: (element: Element, arg: A, shadow: never) => SyncNodeCallResult<T>,
    arg?: A,
    options: IsolatedCallOnNodesOptions = {},
  ): Promise<Array<NodeCallResult<T>>> {
    if (!Array.isArray(backendNodeIds)) throw new TypeError('backendNodeIds must be an array');
    if (typeof fn !== 'function') throw new TypeError('callOnNodes requires a function');
    if (fn.constructor?.name === 'AsyncFunction')
      throw new TypeError(
        'callOnNodes requires a synchronous function (async functions are not supported)',
      );
    for (const id of backendNodeIds) positiveInt(id, 'backendNodeId');
    const chunkSize = positiveInt(options.chunkSize ?? 128, 'chunkSize');
    if (
      options.includeClosedShadow !== undefined &&
      typeof options.includeClosedShadow !== 'boolean'
    )
      throw new TypeError('includeClosedShadow must be a boolean');
    validateShadowOptions(options);
    const useClosedShadow = options.includeClosedShadow ?? options.discovered !== undefined;
    const prediscovered =
      options.discovered === undefined
        ? undefined
        : useClosedShadow
          ? normalizeDiscoveredShadowRoots(options.discovered, this.frameId)
          : (normalizeDiscoveredShadowRoots(options.discovered), undefined);

    budget(options, 'isolated world callOnNodes');
    if (this.session.closed) throw this.session.closedError();
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (!backendNodeIds.length) return [];

    const requireConnected = options.requireConnected ?? true;
    const skipMissingNodes = options.skipMissingNodes ?? true;
    const extras = pickCallExtras(options);
    const encodedArg = encodeCallArgument(arg);
    const fnSource = fn.toString();
    const singleChunk = backendNodeIds.length <= chunkSize;

    return this.withWorld(
      options,
      { label: 'isolated world callOnNodes', verify: false },
      async ({ entry, step, epoch, disposeSignal, setRetriable }) => {
        let callbackInvokedOrUncertain = false;
        const outerShadowGroup =
          useClosedShadow && !singleChunk ? new ObjectGroupScope(this.session) : undefined;
        try {
          const resolveShadowIdsInto = async (
            shadowGroup: ObjectGroupScope,
            entries: readonly ClosedShadowRootEntry[],
          ): Promise<Protocol.Runtime.RemoteObjectId[]> => {
            if (!entries.length) return [];
            const wait = withSignal(step(), disposeSignal);
            const resolved = await Promise.all(
              entries.map((item) =>
                this.resolveNodeInGroup(
                  item.shadowRootBackendNodeId,
                  entry.contextId,
                  shadowGroup,
                  wait,
                ),
              ),
            );
            if (this.disposeEpoch !== epoch) throw this.disposedError();
            return resolved.filter((id): id is Protocol.Runtime.RemoteObjectId => Boolean(id));
          };

          let sharedShadowObjectIds: Protocol.Runtime.RemoteObjectId[] = [];
          if (outerShadowGroup) {
            const shadowEntries =
              prediscovered ??
              (await this.scanClosedShadowEntries(
                entry,
                outerShadowGroup,
                step,
                epoch,
                disposeSignal,
                options,
              ));
            if (this.disposeEpoch !== epoch) throw this.disposedError();
            sharedShadowObjectIds = await resolveShadowIdsInto(outerShadowGroup, shadowEntries);
          }

          const { mismatch, statement: guardCheck } = createGuardCheck(entry);
          const asyncSentinel = `__scdp_iso_async_${randomUUID()}__`;
          const prelude = useClosedShadow
            ? `const __scdp_arg=__scdp_a[0],__scdp_end=2+__scdp_a[1],__scdp_start=__scdp_end;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}const __scdp_out=[];for(let __scdp_i=2;__scdp_i<__scdp_end;__scdp_i++){`
            : 'const __scdp_arg=__scdp_a[0],__scdp_out=[];for(let __scdp_i=1;__scdp_i<__scdp_a.length;__scdp_i++){';
          const invoke = useClosedShadow
            ? '__scdp_fn(__scdp_el,__scdp_arg,__scdp_lookup)'
            : '__scdp_fn(__scdp_el,__scdp_arg)';
          // Evaluate `${fnSource}` as an argument to the outer arrow IIFE in global scope so ZERO
          // wrapper bindings (not even `__scdp_a`, `__scdp_fn` or `arguments`) exist in `fn`'s lexical
          // environment, while using no `eval` so V8 `throwOnSideEffect: true` works cleanly.
          // Attach a no-op rejection handler on native Promises before throwing `asyncSentinel` so a
          // rejected Promise returned by a sync callback never leaks an unhandledRejection in V8.
          const functionDeclaration = `((__scdp_fn)=>function(...__scdp_a){${guardCheck}${prelude}const __scdp_el=__scdp_a[__scdp_i];if(!__scdp_el${requireConnected ? '||!__scdp_el.isConnected' : ''}){__scdp_out.push({ok:false,stale:true});continue;}const __scdp_v=${invoke};if(__scdp_v!==null&&(typeof __scdp_v==="object"||typeof __scdp_v==="function")&&typeof __scdp_v.then==="function"){try{Promise.prototype.then.call(__scdp_v,undefined,()=>{});}catch{}throw ${JSON.stringify(asyncSentinel)};}__scdp_out.push({ok:true,value:__scdp_v});}return __scdp_out;})(${fnSource})`;

          const results: Array<NodeCallResult<T>> = [];
          for (let offset = 0; offset < backendNodeIds.length; offset += chunkSize) {
            if (this.disposeEpoch !== epoch) throw this.disposedError();
            const chunk = backendNodeIds.slice(offset, offset + chunkSize);
            const group = new ObjectGroupScope(this.session);
            try {
              let chunkShadowObjectIds = sharedShadowObjectIds;
              let singleChunkShadowEntries: readonly ClosedShadowRootEntry[] | undefined;
              if (useClosedShadow && singleChunk) {
                singleChunkShadowEntries =
                  prediscovered ??
                  (await this.scanClosedShadowEntries(
                    entry,
                    group,
                    step,
                    epoch,
                    disposeSignal,
                    options,
                  ));
                if (this.disposeEpoch !== epoch) throw this.disposedError();
              }

              const resolveWait = withSignal(step(), disposeSignal);
              const [resolved, resolvedSingleShadows] = await Promise.all([
                Promise.all(
                  chunk.map((backendNodeId) =>
                    this.resolveNodeInGroup(
                      backendNodeId,
                      entry.contextId,
                      group,
                      resolveWait,
                      !skipMissingNodes,
                      'Node no longer exists',
                      'object',
                    ),
                  ),
                ),
                singleChunkShadowEntries?.length
                  ? resolveShadowIdsInto(group, singleChunkShadowEntries)
                  : Promise.resolve(undefined),
              ]);
              if (this.disposeEpoch !== epoch) throw this.disposedError();
              if (resolvedSingleShadows) chunkShadowObjectIds = resolvedSingleShadows;

              const validIndices: number[] = [];
              const objectIds: string[] = [];
              for (let i = 0; i < resolved.length; i++) {
                const id = resolved[i];
                if (id) {
                  validIndices.push(i);
                  objectIds.push(id);
                }
              }
              const chunkResults: Array<NodeCallResult<T>> = chunk.map((backendNodeId) => ({
                ok: false,
                backendNodeId,
                stale: true,
              }));

              if (objectIds.length) {
                const prevInvoked: boolean = callbackInvokedOrUncertain;
                callbackInvokedOrUncertain = true;
                setRetriable(false);
                const callArguments: Protocol.Runtime.CallArgument[] = [
                  encodedArg,
                  ...(useClosedShadow ? [{ value: objectIds.length }] : []),
                  ...objectIds.map((objectId) => ({ objectId })),
                  ...(useClosedShadow
                    ? chunkShadowObjectIds.map((objectId) => ({ objectId }))
                    : []),
                ];
                const payload = (await this.callWorldFunction(
                  entry,
                  group.name,
                  {
                    functionDeclaration,
                    arguments: callArguments,
                    extras,
                    mismatch,
                    asyncSentinel,
                  },
                  step,
                  epoch,
                  disposeSignal,
                  () => {
                    if (!prevInvoked) {
                      callbackInvokedOrUncertain = false;
                      setRetriable(true);
                    }
                  },
                )) as Array<{ ok: true; value: T } | { ok: false; stale: true }>;
                let chunkInvoked = false;
                for (let j = 0; j < validIndices.length; j++) {
                  const idx = validIndices[j]!;
                  const item = payload[j];
                  if (item?.ok) {
                    chunkInvoked = true;
                    chunkResults[idx] = {
                      ok: true,
                      backendNodeId: chunk[idx]!,
                      value: item.value,
                    };
                  }
                }
                // Confirmed zero callback invocations in this chunk (every resolved node was already
                // disconnected): preserve the prior invocation state so later pre-call context loss
                // can still safely rebuild and retry from chunk 0.
                if (!chunkInvoked) {
                  callbackInvokedOrUncertain = prevInvoked;
                  setRetriable(!prevInvoked);
                }
              }
              results.push(...chunkResults);
            } finally {
              // Queue group release immediately without stalling past the caller's deadline;
              // `connection.drain()` waits for wire settlement (not release success).
              void group.release().catch(() => {});
            }
          }
          if (this.disposeEpoch !== epoch) throw this.disposedError();
          return results;
        } finally {
          void outerShadowGroup?.release().catch(() => {});
        }
      },
    );
  }

  /**
   * Evaluates a string expression or function in this isolated world and returns its value.
   * Never enables `Runtime`, `Page` or `DOM`, never falls back to the main world, forwards
   * `silent`, `disableBreaks`, `throwOnSideEffect`, `userGesture` and `executionTimeout`, and
   * rebuilds/retries at most once on context loss (unless `retryOnContextGone: false`).
   */
  async evaluate<T = unknown, A = unknown>(
    fn: string | ((arg: A) => T | Promise<T>),
    arg?: A,
    options: IsolatedEvaluateOptions = {},
  ): Promise<T> {
    if (options.executionTimeout !== undefined)
      positiveTimeout(options.executionTimeout, 'executionTimeout');
    const needsEvaluate =
      options.executionTimeout !== undefined ||
      options.disableBreaks !== undefined ||
      (options.throwOnSideEffect !== undefined && typeof fn === 'string');
    const noEval = Boolean(options.throwOnSideEffect);
    // Serialize function arguments up front so invalid/circular values fail before any CDP work.
    const serializedArg =
      typeof fn === 'function' && (needsEvaluate || this.verification === 'guard')
        ? serializeEvaluateValue(arg)
        : undefined;
    const callFnExtras = pickCallExtras(options);
    const evalExtras = {
      ...callFnExtras,
      ...(options.disableBreaks !== undefined ? { disableBreaks: options.disableBreaks } : {}),
      ...(options.executionTimeout !== undefined ? { timeout: options.executionTimeout } : {}),
    };

    return this.withWorld(
      options,
      { label: 'isolated world evaluation', verify: false },
      async ({ entry, step, epoch, disposeSignal }) => {
        const sendWait = () => withLateExceptionCleanup(step(), this.session, disposeSignal);
        const sendEvaluate = (expression: string) =>
          this.session.sendWith('Runtime.evaluate', sendWait(), {
            expression,
            contextId: entry.contextId,
            awaitPromise: true,
            returnByValue: true,
            ...evalExtras,
          });
        let mismatch: string | undefined;
        let result: EvalLikeResponse;
        if (entry.kind === 'guard' || (entry.kind === 'strict' && needsEvaluate)) {
          let token: string;
          if (entry.kind === 'guard') {
            token = entry.token;
            mismatch = `__scdp_iso_mismatch_${randomUUID()}__`;
          } else {
            const guard = await this.ensureStrictGuard(entry, step, disposeSignal);
            if (this.disposeEpoch !== epoch) throw this.disposedError();
            token = guard.token;
            mismatch = guard.mismatch;
          }
          result = await sendEvaluate(
            typeof fn === 'string'
              ? buildGuardedCodeExpression(fn, token, mismatch, noEval)
              : buildGuardedFunctionExpression(fn.toString(), serializedArg!, token, mismatch),
          );
        } else if (entry.kind === 'none' && (typeof fn === 'string' || needsEvaluate)) {
          result = await sendEvaluate(
            typeof fn === 'string' ? fn : `(${fn.toString()})(${serializedArg!})`,
          );
        } else {
          const isCode = typeof fn === 'string';
          result = await this.session.sendWith('Runtime.callFunctionOn', sendWait(), {
            ...(entry.kind === 'strict'
              ? { objectId: entry.objectId }
              : { executionContextId: entry.contextId }),
            functionDeclaration: isCode
              ? 'function(code){return (0,eval)(code)}'
              : `function(arg){return (${fn.toString()})(arg)}`,
            arguments: [isCode ? { value: fn } : encodeCallArgument(arg)],
            awaitPromise: true,
            returnByValue: true,
            ...callFnExtras,
          });
        }
        if (this.disposeEpoch !== epoch) {
          releaseResponseObjects(this.session, result);
          throw this.disposedError();
        }
        checkEvaluationException(this.session, result, mismatch);
        return decodeRemoteValue(result.result!) as T;
      },
    );
  }

  private async scanClosedShadowEntries(
    acquired: WorldEntry,
    group: ObjectGroupScope,
    step: () => WaitOptions,
    epoch: number,
    disposeSignal: AbortSignal,
    options: DiscoverClosedShadowRootsOptions,
  ): Promise<ClosedShadowRootEntry[]> {
    let rootObjectId: Protocol.Runtime.RemoteObjectId | undefined;
    if (options.rootBackendNodeId !== undefined) {
      rootObjectId = await this.resolveNodeInGroup(
        options.rootBackendNodeId,
        acquired.contextId,
        group,
        withSignal(step(), disposeSignal),
        true,
        'Root node no longer exists',
      );
      if (this.disposeEpoch !== epoch || group.releasing) throw this.disposedError();
    } else {
      const { mismatch, statement: guardCheck } = createGuardCheck(acquired);
      const groupLate = lateGroupRelease(
        withSignal(step(), disposeSignal),
        this.session,
        group,
        (reply) =>
          Boolean((reply as Protocol.Runtime.CallFunctionOnResponse | undefined)?.result?.objectId),
      );
      const onGroupLate = groupLate[ON_LATE_REPLY]!;
      const docWait: LedgerOptions = {
        ...groupLate,
        [ON_LATE_REPLY]: (reply) => {
          onGroupLate(reply);
          releaseRemoteObjects(this.session, [
            (reply as Protocol.Runtime.CallFunctionOnResponse | undefined)?.exceptionDetails
              ?.exception?.objectId,
          ]);
        },
      };
      const res = await this.session.sendWith('Runtime.callFunctionOn', docWait, {
        ...(acquired.kind === 'strict'
          ? { objectId: acquired.objectId }
          : { executionContextId: acquired.contextId }),
        objectGroup: group.name,
        functionDeclaration: `function(){${guardCheck}return document.documentElement||document;}`,
        returnByValue: false,
        silent: true,
      });
      if (this.disposeEpoch !== epoch) {
        releaseResponseObjects(this.session, res);
        throw this.disposedError();
      }
      checkEvaluationException(this.session, res, mismatch);
      rootObjectId = res.result.objectId;
      if (!rootObjectId) return [];
    }
    if (group.releasing) throw this.disposedError();
    const { node } = await this.session.sendWith(
      'DOM.describeNode',
      withSignal(step(), disposeSignal),
      { objectId: rootObjectId, depth: -1, pierce: true },
    );
    if (this.disposeEpoch !== epoch) throw this.disposedError();
    return collectShadowRootEntries(node, options.includeOpen === true);
  }

  /**
   * Discovers author closed shadow roots (and optionally open shadow roots when `includeOpen: true`)
   * in this frame without enabling `DOM`, `Runtime` or `Page`, without calling `DOM.getDocument`,
   * and without writing any properties to `globalThis`.
   *
   * Uses a single frame-scoped `DOM.describeNode({ objectId, depth: -1, pierce: true })` and skips
   * `contentDocument` subtrees so discovery stays strictly within this frame.
   */
  async discoverClosedShadowRoots(
    options: DiscoverClosedShadowRootsOptions = {},
  ): Promise<ClosedShadowDiscovery> {
    validateShadowOptions(options);
    return this.withWorld(
      options,
      { label: 'closed shadow root discovery', verify: false, checkClosedFirst: true },
      async ({ entry, step, epoch, disposeSignal }) => {
        const group = new ObjectGroupScope(this.session);
        try {
          const entries = await this.scanClosedShadowEntries(
            entry,
            group,
            step,
            epoch,
            disposeSignal,
            options,
          );
          return { frameId: this.frameId, entries };
        } finally {
          void group.release().catch(() => {});
        }
      },
    );
  }

  /**
   * Resolves this frame's closed shadow roots (and any optional `options.nodeBackendIds`) into this
   * isolated world inside one temporary `ObjectGroupScope`, passes a frozen read-only
   * `BrowserClosedShadowLookup` (`roots`, `hosts`, `slots`, `shadowRootOf()`, `assignedSlotOf()`,
   * `composedParent()`, `isInComposedTree()`) as the first argument, `arg` as the second, and the
   * frozen positional array of resolved `nodes` (`null` for missing nodes) as the third argument to
   * `fn(shadow, arg, nodes)`, then releases the object group in O(1) on completion, error,
   * cancellation or dispose.
   *
   * Never enables `DOM`, `Runtime` or `Page`, never writes to `globalThis` (fully compatible with
   * `verification: 'none'`), and never shadows page globals inside `fn`'s lexical scope.
   */
  async withClosedShadowRoots<T = unknown, A = unknown>(
    fn: (
      shadow: BrowserClosedShadowLookup,
      arg: A,
      nodes: readonly (Node | null)[],
    ) => T | Promise<T>,
    arg?: A,
    options: WithClosedShadowRootsOptions = {},
  ): Promise<T> {
    if (typeof fn !== 'function') throw new TypeError('withClosedShadowRoots requires a function');
    validateShadowOptions(options);
    const nodeBackendIds =
      options.nodeBackendIds !== undefined ? validateNodeBackendIds(options.nodeBackendIds) : [];
    const prediscovered =
      options.discovered !== undefined
        ? normalizeDiscoveredShadowRoots(options.discovered, this.frameId)
        : undefined;
    const encodedArg = encodeCallArgument(arg);
    const fnSource = fn.toString();
    const extras = pickCallExtras(options);

    return this.withWorld(
      options,
      { label: 'closed shadow root evaluation', verify: false, checkClosedFirst: true },
      async ({ entry, step, epoch, disposeSignal, setRetriable }) => {
        const group = new ObjectGroupScope(this.session);
        try {
          const entries =
            prediscovered ??
            (await this.scanClosedShadowEntries(entry, group, step, epoch, disposeSignal, options));
          if (this.disposeEpoch !== epoch) throw this.disposedError();

          const resolvedIds: Protocol.Runtime.RemoteObjectId[] = [];
          let resolvedNodeIds: Array<Protocol.Runtime.RemoteObjectId | undefined> = [];
          if (nodeBackendIds.length || entries.length) {
            const wait = withSignal(step(), disposeSignal);
            const resolveOne = (id: Protocol.DOM.BackendNodeId) =>
              this.resolveNodeInGroup(id, entry.contextId, group, wait);
            const [nodesResolved, shadowsResolved] = await Promise.all([
              Promise.all(nodeBackendIds.map(resolveOne)),
              Promise.all(entries.map((item) => resolveOne(item.shadowRootBackendNodeId))),
            ]);
            if (this.disposeEpoch !== epoch) throw this.disposedError();
            resolvedNodeIds = nodesResolved;
            for (const id of shadowsResolved) if (id) resolvedIds.push(id);
          }

          const { mismatch, statement: guardCheck } = createGuardCheck(entry);
          const nodeCount = nodeBackendIds.length;
          const nodesExpr = nodeCount > 0 ? `__scdp_a.slice(1,${1 + nodeCount})` : '[]';
          const functionDeclaration = `((__scdp_fn)=>function(...__scdp_a){${guardCheck}const __scdp_arg=__scdp_a[0];const __scdp_nodes=Object.freeze(${nodesExpr});const __scdp_start=${1 + nodeCount};${BUILD_CLOSED_SHADOW_LOOKUP_BODY}return __scdp_fn(__scdp_lookup,__scdp_arg,__scdp_nodes);})(${fnSource})`;
          const callArguments: Protocol.Runtime.CallArgument[] = [
            encodedArg,
            ...resolvedNodeIds.map((objectId) => (objectId ? { objectId } : { value: null })),
            ...resolvedIds.map((objectId) => ({ objectId })),
          ];
          setRetriable(false);
          return (await this.callWorldFunction(
            entry,
            group.name,
            {
              functionDeclaration,
              arguments: callArguments,
              awaitPromise: true,
              extras,
              mismatch,
            },
            step,
            epoch,
            disposeSignal,
            () => setRetriable(true),
          )) as T;
        } finally {
          void group.release().catch(() => {});
        }
      },
    );
  }
}

// Blink can reuse a session-private name per frame without retaining historical frame IDs here.
const probeWorldNames = new WeakMap<Session, string>();
/** @internal Read-only probes share a realm while owning their wrapper and cancellation. */
export function createProbeWorld(session: Session, frameId: string): IsolatedWorld {
  return createIsolatedWorld(session, {
    frameId,
    worldName: defaultWorldName(probeWorldNames, session),
    scope: 'session',
    verification: 'none',
  });
}
export function createIsolatedWorld(
  session: Session,
  options: IsolatedWorldOptions = {},
): IsolatedWorld {
  return new IsolatedWorld(session, options);
}

/**
 * Convenience wrapper for `world.discoverClosedShadowRoots(options)`: discovers author closed
 * shadow roots in `world`'s frame without enabling `DOM`, `Runtime` or `Page` and without touching
 * `globalThis`.
 */
export function discoverClosedShadowRoots(
  world: IsolatedWorld,
  options: DiscoverClosedShadowRootsOptions = {},
): Promise<ClosedShadowDiscovery> {
  return world.discoverClosedShadowRoots(options);
}

/**
 * Convenience wrapper for `world.withClosedShadowRoots(fn, arg, options)`: runs
 * `fn(shadow, arg, nodes)` in `world` with a frozen read-only `BrowserClosedShadowLookup`
 * (`roots`, `hosts`, `slots`, `shadowRootOf`, `assignedSlotOf`, `composedParent`,
 * `isInComposedTree`), optional resolved `options.nodeBackendIds`, and O(1) object-group cleanup,
 * with zero `globalThis` writes.
 */
export function withClosedShadowRoots<T = unknown, A = unknown>(
  world: IsolatedWorld,
  fn: (
    shadow: BrowserClosedShadowLookup,
    arg: A,
    nodes: readonly (Node | null)[],
  ) => T | Promise<T>,
  arg?: A,
  options: WithClosedShadowRootsOptions = {},
): Promise<T> {
  return world.withClosedShadowRoots<T, A>(fn, arg, options);
}

function assertFrameLookup<V>(
  source: ReadonlyMap<string, V> | Readonly<Record<string, V>> | undefined,
  name: string,
): void {
  if (
    source !== undefined &&
    !(source instanceof Map) &&
    (typeof source !== 'object' || source === null || Array.isArray(source))
  )
    throw new TypeError(`${name} must be a Map or plain object`);
}

function lookupByFrame<V>(
  source: ReadonlyMap<string, V> | Readonly<Record<string, V>> | undefined,
  frameId: string,
  name: string,
): V | undefined {
  if (source === undefined) return undefined;
  assertFrameLookup(source, name);
  if (source instanceof Map) return source.get(frameId);
  return Object.hasOwn(source, frameId) ? (source as Record<string, V>)[frameId] : undefined;
}

/**
 * Multi-frame isolated world pool on one `Session`, sharing a consistent `worldName` and caching
 * one `IsolatedWorld` wrapper per `frameId` (with `scope: 'target'` reusing the connection-level
 * world cache across ephemeral `TargetSession`s).
 */
export class IsolatedWorldPool {
  readonly session: Session;
  readonly worldName: string;
  readonly scope: IsolatedWorldScope;
  readonly verification: IsolatedWorldVerification;
  private readonly options: IsolatedWorldPoolOptions;
  private readonly worlds = new Map<string, IsolatedWorld>();
  private disposed = false;

  constructor(session: Session, options: IsolatedWorldPoolOptions = {}) {
    const { scope, verification, worldName } = normalizeWorldOptions(
      session,
      options,
      'IsolatedWorldPool',
      false,
    );
    this.session = session;
    this.scope = scope;
    this.verification = verification;
    this.worldName = worldName;
    this.options = { ...options, worldName, scope, verification };
  }

  /** Returns (creating if needed) the `IsolatedWorld` for `frameId`. */
  world(frameId: string): IsolatedWorld {
    if (!frameId) throw new TypeError('frameId must be a non-empty string');
    if (this.disposed)
      throw new StaleElementError('IsolatedWorldPool was disposed', { reason: 'disposed' });
    let world = this.worlds.get(frameId);
    if (!world) {
      world = new IsolatedWorld(this.session, { ...this.options, frameId });
      this.worlds.set(frameId, world);
    }
    return world;
  }

  /** Evaluates in a single frame managed by this pool. */
  evaluate<T = unknown, A = unknown>(
    frameId: string,
    fn: string | ((arg: A) => T | Promise<T>),
    arg?: A,
    options: IsolatedEvaluateOptions = {},
  ): Promise<T> {
    return this.world(frameId).evaluate<T, A>(fn, arg, options);
  }

  /** Evaluates with closed shadow root lookup in a single frame managed by this pool. */
  withClosedShadowRoots<T = unknown, A = unknown>(
    frameId: string,
    fn: (
      shadow: BrowserClosedShadowLookup,
      arg: A,
      nodes: readonly (Node | null)[],
    ) => T | Promise<T>,
    arg?: A,
    options: WithClosedShadowRootsOptions = {},
  ): Promise<T> {
    return this.world(frameId).withClosedShadowRoots<T, A>(fn, arg, options);
  }

  private async fanOutFrames<T>(
    frameIds: readonly string[],
    options: WaitOptions & { concurrency?: number },
    label: string,
    runFrame: (frameId: string, frameWait: WaitOptions) => Promise<T>,
  ): Promise<Array<FrameEvaluationOutcome<T>>> {
    if (!Array.isArray(frameIds)) throw new TypeError('frameIds must be an array');
    for (const frameId of frameIds) {
      if (!frameId) throw new TypeError('frameId must be a non-empty string');
    }
    const concurrency = options.concurrency ?? Infinity;
    if (concurrency !== Infinity) positiveInt(concurrency, 'concurrency');
    const step = budget(options, label);
    if (this.disposed)
      throw new StaleElementError('IsolatedWorldPool was disposed', { reason: 'disposed' });
    if (this.session.closed) throw this.session.closedError();
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (!frameIds.length) return [];

    const outcomes = new Array<FrameEvaluationOutcome<T>>(frameIds.length);
    const fatalController = new AbortController();
    let cursor = 0;
    let fatalError: unknown;
    let hasFatal = false;

    const recordFatal = (error: unknown) => {
      if (!hasFatal) {
        hasFatal = true;
        fatalError = error;
        fatalController.abort(error);
      }
    };

    const worker = async () => {
      while (!hasFatal) {
        const idx = cursor++;
        if (idx >= frameIds.length) return;
        const frameId = frameIds[idx]!;
        let remaining: WaitOptions;
        try {
          if (this.disposed)
            throw new StaleElementError('IsolatedWorldPool was disposed', { reason: 'disposed' });
          if (this.session.closed) throw this.session.closedError();
          remaining = step();
        } catch (error) {
          recordFatal(error);
          return;
        }
        try {
          const value = await runFrame(frameId, withSignal(remaining, fatalController.signal));
          outcomes[idx] = { status: 'ok', frameId, value };
        } catch (error) {
          if (
            hasFatal ||
            this.disposed ||
            this.session.closed ||
            options.signal?.aborted ||
            error instanceof DisconnectedError ||
            error instanceof SessionEndedError ||
            error instanceof TimeoutError
          ) {
            recordFatal(error);
            return;
          }
          try {
            step();
          } catch (budgetError) {
            recordFatal(budgetError);
            return;
          }
          if (isFrameGone(error)) {
            const stale =
              error instanceof StaleElementError && error.reason === 'frame-detached'
                ? error
                : new StaleElementError('Frame is detached', {
                    cause: error,
                    reason: 'frame-detached',
                  });
            outcomes[idx] = { status: 'detached', frameId, error: stale };
          } else {
            outcomes[idx] = { status: 'error', frameId, error };
          }
        }
      }
    };

    const workers = Math.min(concurrency, frameIds.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (hasFatal) throw fatalError;
    return outcomes;
  }

  /**
   * Fans out an isolated-world evaluation across `frameIds` under one shared timeout/signal,
   * isolating per-frame detachments (`status: 'detached'`) and per-frame script errors
   * (`status: 'error'`) so one disappearing subframe never aborts sibling frames.
   */
  async evaluateAll<T = unknown, A = unknown>(
    frameIds: readonly string[],
    fn: string | ((arg: A) => T | Promise<T>),
    arg?: A,
    options: IsolatedEvaluateOptions & { concurrency?: number } = {},
  ): Promise<Array<FrameEvaluationOutcome<T>>> {
    if (options.executionTimeout !== undefined)
      positiveTimeout(options.executionTimeout, 'executionTimeout');
    const { concurrency: _unused, ...evalOptions } = options;
    return this.fanOutFrames(
      frameIds,
      options,
      'IsolatedWorldPool.evaluateAll',
      (frameId, frameWait) =>
        this.world(frameId).evaluate<T, A>(fn, arg, { ...evalOptions, ...frameWait }),
    );
  }

  /**
   * Fans out `withClosedShadowRoots()` across `frameIds` under one shared timeout/signal,
   * isolating per-frame detachments (`status: 'detached'`) and per-frame script errors
   * (`status: 'error'`) with zero `*.enable` commands and zero `globalThis` writes.
   */
  async withClosedShadowRootsAll<T = unknown, A = unknown>(
    frameIds: readonly string[],
    fn: (
      shadow: BrowserClosedShadowLookup,
      arg: A,
      nodes: readonly (Node | null)[],
    ) => T | Promise<T>,
    arg?: A,
    options: WithClosedShadowRootsAllOptions = {},
  ): Promise<Array<FrameEvaluationOutcome<T>>> {
    if (typeof fn !== 'function')
      throw new TypeError('withClosedShadowRootsAll requires a function');
    validateShadowOptions(options);
    assertFrameLookup(options.discoveredByFrame, 'discoveredByFrame');
    assertFrameLookup(options.nodeBackendIdsByFrame, 'nodeBackendIdsByFrame');
    if (Array.isArray(frameIds)) {
      for (const frameId of frameIds) {
        if (!frameId) continue;
        const pre = lookupByFrame(options.discoveredByFrame, frameId, 'discoveredByFrame');
        if (pre !== undefined) normalizeDiscoveredShadowRoots(pre, frameId);
        const ids = lookupByFrame(options.nodeBackendIdsByFrame, frameId, 'nodeBackendIdsByFrame');
        if (ids !== undefined) validateNodeBackendIds(ids);
      }
    }
    const {
      concurrency: _concurrency,
      discoveredByFrame,
      nodeBackendIdsByFrame,
      ...shadowOptions
    } = options;
    return this.fanOutFrames(
      frameIds,
      options,
      'IsolatedWorldPool.withClosedShadowRootsAll',
      (frameId, frameWait) => {
        const discovered = lookupByFrame(discoveredByFrame, frameId, 'discoveredByFrame');
        const nodeBackendIds = lookupByFrame(
          nodeBackendIdsByFrame,
          frameId,
          'nodeBackendIdsByFrame',
        );
        return this.world(frameId).withClosedShadowRoots<T, A>(fn, arg, {
          ...shadowOptions,
          ...(discovered !== undefined ? { discovered } : {}),
          ...(nodeBackendIds !== undefined ? { nodeBackendIds } : {}),
          ...frameWait,
        });
      },
    );
  }

  /** Invalidates one frame's cached world or every frame in this pool. */
  invalidate(frameId?: string): void {
    if (frameId !== undefined) {
      this.worlds.get(frameId)?.invalidate();
      return;
    }
    for (const world of this.worlds.values()) world.invalidate();
  }

  /** Disposes every `IsolatedWorld` wrapper created by this pool. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const world of this.worlds.values()) world.dispose();
    this.worlds.clear();
  }
}

export function createIsolatedWorldPool(
  session: Session,
  options: IsolatedWorldPoolOptions = {},
): IsolatedWorldPool {
  return new IsolatedWorldPool(session, options);
}

async function withEphemeralPool<T>(
  session: Session,
  options: IsolatedWorldPoolOptions,
  run: (pool: IsolatedWorldPool) => Promise<T>,
): Promise<T> {
  const worldName =
    options.worldName === undefined && (options.scope ?? 'session') === 'target'
      ? defaultWorldName(connectionDefaultWorldNames, session.connection)
      : options.worldName;
  const pool = new IsolatedWorldPool(session, {
    worldName,
    grantUniversalAccess: options.grantUniversalAccess,
    scope: options.scope,
    targetId: options.targetId,
    verification: options.verification,
    onEvent: options.onEvent,
  });
  try {
    return await run(pool);
  } finally {
    pool.dispose();
  }
}

/**
 * Fans out an isolated-world evaluation across multiple `frameIds` on `session` without enabling
 * any CDP domain. Tolerates disappearing subframes (`status: 'detached'`) and per-frame script
 * errors (`status: 'error'`), and shares connection-level target caches when `scope: 'target'`.
 */
export async function evaluateAcrossFrames<T = unknown, A = unknown>(
  session: Session,
  frameIds: readonly string[],
  fn: string | ((arg: A) => T | Promise<T>),
  arg?: A,
  options: EvaluateAcrossFramesOptions = {},
): Promise<Array<FrameEvaluationOutcome<T>>> {
  return withEphemeralPool(session, options, (pool) =>
    pool.evaluateAll<T, A>(frameIds, fn, arg, options),
  );
}

/**
 * Fans out `withClosedShadowRoots()` across multiple `frameIds` on `session` without enabling any
 * CDP domain and without writing to `globalThis`. Tolerates disappearing subframes
 * (`status: 'detached'`) and per-frame script errors (`status: 'error'`), supports per-frame
 * `discoveredByFrame` / `nodeBackendIdsByFrame`, and shares connection-level target caches when
 * `scope: 'target'`.
 */
export async function withClosedShadowRootsAcrossFrames<T = unknown, A = unknown>(
  session: Session,
  frameIds: readonly string[],
  fn: (
    shadow: BrowserClosedShadowLookup,
    arg: A,
    nodes: readonly (Node | null)[],
  ) => T | Promise<T>,
  arg?: A,
  options: WithClosedShadowRootsAcrossFramesOptions = {},
): Promise<Array<FrameEvaluationOutcome<T>>> {
  return withEphemeralPool(session, options, (pool) =>
    pool.withClosedShadowRootsAll<T, A>(frameIds, fn, arg, options),
  );
}

const sessionWorlds = new WeakMap<Session, Map<string, IsolatedWorld>>();
const sessionDefaultWorldNames = new WeakMap<Session, string>();

function cachedSessionWorld(session: Session, options: IsolatedWorldOptions): IsolatedWorld {
  const { frameId, grantUniversalAccess, verification } = normalizeWorldOptions(
    session,
    { ...options, scope: 'session' },
    'evaluateIsolated',
    true,
  );
  const worldName = options.worldName ?? defaultWorldName(sessionDefaultWorldNames, session);
  const key = `${frameId!}\0${worldName}\0${grantUniversalAccess ? 1 : 0}\0${verification}`;
  let worlds = sessionWorlds.get(session);
  if (!worlds) {
    worlds = new Map();
    sessionWorlds.set(session, worlds);
    if (!session.closed) {
      session.disconnected.on(() => {
        for (const world of worlds!.values()) world.dispose();
        sessionWorlds.delete(session);
      });
    }
  }
  let world = worlds.get(key);
  if (!world) {
    world = new IsolatedWorld(session, {
      frameId,
      worldName,
      grantUniversalAccess,
      scope: 'session',
      verification,
    });
    worlds.set(key, world);
  }
  return world;
}

/**
 * Evaluates a string expression or function in a cached isolated world without sending
 * `Runtime.enable`, `Page.enable` or `DOM.enable`, never falling back to the main world.
 * Pass `scope: 'target'` to reuse the cached world across ephemeral `TargetSession`s on the same
 * `Connection` (defaults to `verification: 'guard'`; pass `verification: 'none'` for unwrapped
 * expressions with zero global properties).
 */
export function evaluateIsolated<T = unknown, A = unknown>(
  session: Session,
  fn: string | ((arg: A) => T | Promise<T>),
  arg?: A,
  options: EvaluateIsolatedOptions = {},
): Promise<T> {
  const scope = options.scope ?? 'session';
  if (scope !== 'session' && scope !== 'target')
    throw new TypeError('IsolatedWorld scope must be "session" or "target"');
  if (scope === 'target') {
    const world = new IsolatedWorld(session, {
      frameId: options.frameId,
      worldName:
        options.worldName ?? defaultWorldName(connectionDefaultWorldNames, session.connection),
      grantUniversalAccess: options.grantUniversalAccess,
      scope: 'target',
      targetId: options.targetId,
      verification: options.verification,
    });
    return world.evaluate<T, A>(fn, arg, options);
  }
  return cachedSessionWorld(session, options).evaluate<T, A>(fn, arg, options);
}
