import { randomUUID } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import { ON_LATE_REPLY, type LedgerOptions, type Session } from '../protocol/connection.ts';
import {
  DisconnectedError,
  EvaluationError,
  SessionEndedError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import { isContextGone, isFrameGone } from '../protocol/errors.ts';
import {
  abortReason,
  bounded,
  budget,
  positiveInt,
  positiveTimeout,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
import { parseRemoteObjectId } from './execution-context.ts';
import {
  decodeRemoteValue,
  encodeCallArgument,
  lateGroupRelease,
  ObjectGroupScope,
  releaseObjectGroup,
  releaseRemoteObjects,
  resolveBackendNode,
} from './runtime.ts';
export { ObjectGroupScope } from './runtime.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  collectShadowRootEntries,
  normalizeDiscoveredShadowRoots,
  type BrowserClosedShadowLookup,
  type ClosedShadowDiscovery,
  type ClosedShadowRootEntry,
} from '../dom/closed-shadow.ts';
export type { BrowserClosedShadowLookup, ClosedShadowDiscovery, ClosedShadowRootEntry };
import {
  boundedOnSession,
  buildGuardedCodeExpression,
  buildGuardedFunctionExpression,
  checkEvaluationException,
  createGuardCheck,
  GUARD_KEY,
  isFailedBeforeCall,
  isWorldGone,
  isWorldMismatchError,
  notifyObservers,
  pickCallExtras,
  releaseResponseObjects,
  resetSlot,
  serializeEvaluateValue,
  STAMP_GUARD_FN,
  validateNodeBackendIds,
  validateShadowOptions,
  withLateExceptionCleanup,
  worldMismatchError,
  type CallFunctionExtras,
  type EvalLikeResponse,
  type GuardWorldEntry,
  type NoneWorldEntry,
  type WorldEntry,
  type WorldSlot,
} from './isolated-world-guard.ts';
import {
  connectionDefaultWorldNames,
  defaultWorldName,
  existingTargetRegistry,
  normalizeWorldOptions,
  targetRegistry,
  type IsolatedWorldObserver,
  type IsolatedWorldOptions,
  type IsolatedWorldScope,
  type IsolatedWorldVerification,
} from './world-registry.ts';
export {
  invalidateIsolatedWorlds,
  type InvalidateIsolatedWorldsFilter,
  type IsolatedWorldEvent,
  type IsolatedWorldEventInfo,
  type IsolatedWorldObserver,
  type IsolatedWorldOptions,
  type IsolatedWorldScope,
  type IsolatedWorldVerification,
} from './world-registry.ts';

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

export type IsolatedWorldPoolOptions = Omit<IsolatedWorldOptions, 'frameId'>;

export type FrameEvaluationOutcome<T> =
  | { readonly status: 'ok'; readonly frameId: string; readonly value: T }
  | { readonly status: 'detached'; readonly frameId: string; readonly error: StaleElementError }
  | { readonly status: 'error'; readonly frameId: string; readonly error: unknown };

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

/**
 * Lightweight isolated-world helper for raw sessions (`attach: 'none'`).
 * Never calls `Runtime.enable`, `Page.enable` or `DOM.enable`, never falls back to the page's main
 * world, supports both session-bound (`scope: 'session'`) and cross-`TargetSession`
 * (`scope: 'target'`) caching with configurable `verification` (`'guard'` or `'none'`),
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
  private disposed = false;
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
      this.verification,
    );
  }

  private disposedError(): Error {
    if (this.session.closed) return this.session.closedError();
    return new StaleElementError('IsolatedWorld was disposed', { reason: 'disposed' });
  }

  private assertActive(response?: EvalLikeResponse): void {
    if (!this.disposed) return;
    if (response) releaseResponseObjects(this.session, response);
    throw this.disposedError();
  }

  private assertSessionActive(response?: EvalLikeResponse): void {
    if (this.scope === 'session' && this.disposed) {
      if (response) releaseResponseObjects(this.session, response);
      throw this.disposedError();
    }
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
  ): Promise<number> {
    const confirmedId = await this.createWorldContext(session, initStep);
    this.assertSessionActive();
    if (confirmedId !== executionContextId)
      throw worldMismatchError('Isolated world handle does not match the requested worldName');
    return confirmedId;
  }

  private async bindGlobalObject(
    session: Session,
    executionContextId: number,
    objectGroup: string,
    initStep: () => WaitOptions,
    onAllocated: () => void,
    onLateAllocated: () => void,
  ): Promise<string> {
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
    if (this.scope === 'session' && this.disposed) {
      if (globalRes.exceptionDetails) releaseResponseObjects(session, globalRes);
      throw this.disposedError();
    }
    checkEvaluationException(session, globalRes);
    const objectId = globalRes.result.objectId;
    if (!objectId) throw new EvaluationError('Isolated world global object is unavailable');
    const isolated = parseRemoteObjectId(objectId);
    if (isolated.context !== executionContextId)
      throw worldMismatchError('Isolated world handle context does not match creation');
    return objectId;
  }

  private async stampGuardToken(
    session: Session,
    objectId: string,
    initStep: () => WaitOptions,
  ): Promise<string> {
    const res = await session.sendWith('Runtime.callFunctionOn', initStep(), {
      objectId,
      functionDeclaration: STAMP_GUARD_FN,
      arguments: [{ value: GUARD_KEY }, { value: `scdp:${randomUUID()}` }],
      returnByValue: true,
      silent: true,
    });
    this.assertSessionActive(res);
    checkEvaluationException(session, res);
    const token = res.result.value;
    if (typeof token !== 'string' || !token.startsWith('scdp:'))
      throw worldMismatchError('Isolated world guard token could not be initialized');
    return token;
  }

  private createEntry<E extends WorldEntry>(
    slot: WorldSlot,
    disposeSignal: AbortSignal,
    callerTimeout: number | undefined,
    callObserver: IsolatedWorldObserver | undefined,
    build: (session: Session, initStep: () => WaitOptions) => Promise<E>,
  ): Promise<E> {
    if (this.disposed) return Promise.reject(this.disposedError());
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
      let settled = false;
      let task!: Promise<E>;
      task = (async (): Promise<E> => {
        try {
          const entry = await build(session, initStep);
          settled = true;
          this.assertSessionActive();
          if (slot.pending === task && slot.generation === generation) {
            slot.cached = entry;
            slot.recovering = false;
            slot.pending = undefined;
            slot.pendingObservers = undefined;
            if (this.scope === 'target') {
              existingTargetRegistry(this.session.connection)?.onSlotSettled(slot);
            }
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
          if (this.scope === 'target') {
            existingTargetRegistry(this.session.connection)?.onSlotSettled(slot);
          }
          if (this.scope !== 'session' || !this.disposed) {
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

  private createGuardEntry(
    slot: WorldSlot,
    disposeSignal: AbortSignal,
    callerTimeout?: number,
    callObserver?: IsolatedWorldObserver,
  ): Promise<GuardWorldEntry> {
    return this.createEntry(
      slot,
      disposeSignal,
      callerTimeout,
      callObserver,
      async (session, initStep) => {
        const objectGroup = `scdp-isolated-guard-${randomUUID()}`;
        const group = this.makeGroupReleaser(session, objectGroup);
        try {
          const executionContextId = await this.createWorldContext(session, initStep);
          this.assertSessionActive();
          const objectId = await this.bindGlobalObject(
            session,
            executionContextId,
            objectGroup,
            initStep,
            group.markAllocated,
            group.onLateAllocated,
          );
          await this.confirmWorldContext(session, executionContextId, initStep);
          const token = await this.stampGuardToken(session, objectId, initStep);
          return { kind: 'guard', contextId: executionContextId, token };
        } finally {
          group.releaseOnce();
        }
      },
    );
  }

  private createNoneEntry(
    slot: WorldSlot,
    disposeSignal: AbortSignal,
    callerTimeout?: number,
    callObserver?: IsolatedWorldObserver,
  ): Promise<NoneWorldEntry> {
    return this.createEntry(
      slot,
      disposeSignal,
      callerTimeout,
      callObserver,
      async (session, initStep) => {
        const executionContextId = await this.createWorldContext(session, initStep);
        this.assertSessionActive();
        return { kind: 'none', contextId: executionContextId };
      },
    );
  }

  private async verifyGuardEntry(
    slot: WorldSlot,
    entry: GuardWorldEntry,
    step: () => WaitOptions,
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
      this.assertActive(res);
      checkEvaluationException(this.session, res, mismatch);
      return true;
    } catch (error) {
      this.assertActive();
      if (!isWorldGone(error)) throw error;
      this.markEntryLost(slot, entry);
      return false;
    }
  }

  private async acquire(
    slot: WorldSlot,
    step: () => WaitOptions,
    verify: boolean,
    disposeSignal: AbortSignal,
    callObserver?: IsolatedWorldObserver,
  ): Promise<WorldEntry> {
    if (this.session.closed) throw this.session.closedError();
    this.assertActive();
    step();
    const cached = slot.cached;
    if (cached) {
      if (!verify || cached.kind === 'none') return cached;
      if (await this.verifyGuardEntry(slot, cached, step, disposeSignal)) {
        this.assertActive();
        return cached;
      }
    }
    this.assertActive();
    const createWait = step();
    const creating: Promise<WorldEntry> =
      this.verification === 'guard'
        ? this.createGuardEntry(slot, disposeSignal, createWait.timeout, callObserver)
        : this.createNoneEntry(slot, disposeSignal, createWait.timeout, callObserver);
    const entry = await boundedOnSession(
      creating,
      createWait,
      this.session,
      disposeSignal,
      () => this.disposedError(),
      'isolated world creation',
    );
    this.assertActive();
    return entry;
  }

  private markEntryLost(slot: WorldSlot, stale: WorldEntry): void {
    if (slot.cached !== stale) return;
    resetSlot(slot, undefined, true);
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
      disposeSignal: AbortSignal;
      setRetriable: (retriable: boolean) => void;
    }) => Promise<T>,
  ): Promise<T> {
    if (config.checkClosedFirst) {
      if (this.session.closed) throw this.session.closedError();
      if (options.signal?.aborted) throw abortReason(options.signal);
    }
    this.assertActive();
    const disposeSignal = this.disposeController.signal;
    const step = budget(options, config.label);
    const retry = options.retryOnContextGone ?? true;
    const objectGoneOnBody = config.includeObjectGoneOnBody ?? true;
    for (let attempt = 0; ; attempt++) {
      const slot = this.activeSlot();
      let entry: WorldEntry | undefined;
      let retriable = true;
      try {
        entry = await this.acquire(slot, step, config.verify, disposeSignal, options.onEvent);
        this.assertActive();
        return await body({
          entry,
          step,
          disposeSignal,
          setRetriable: (value) => {
            retriable = value;
          },
        });
      } catch (error) {
        this.assertActive();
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
  ): Promise<Protocol.Runtime.RemoteObjectId | undefined> {
    const objectId = await resolveBackendNode(
      (params, sendOpts) => this.session.sendWith('DOM.resolveNode', sendOpts, params),
      backendNodeId,
      {
        session: this.session,
        wait,
        group,
        objectGroup: group.name,
        executionContextId,
        required,
        missingMessage,
      },
    );
    if (objectId && group.releasing) {
      void releaseObjectGroup(this.session, group.name);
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
    },
    step: () => WaitOptions,
    disposeSignal: AbortSignal,
    onFailedBeforeCall: () => void,
  ): Promise<unknown> {
    let res: Protocol.Runtime.CallFunctionOnResponse;
    try {
      res = await this.session.sendWith(
        'Runtime.callFunctionOn',
        withLateExceptionCleanup(step(), this.session, disposeSignal),
        {
          executionContextId: entry.contextId,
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
    this.assertActive(res);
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
   * `executionContextId` to `DOM.resolveNode`). With `'guard'`, cold bind verifies the world and
   * seeds the guard token before returning, and warm cache hits verify in 1 roundtrip.
   *
   * Note on lifetime: a numeric `executionContextId` is a point-in-time snapshot valid only while
   * the current document and renderer process stay alive; Chrome may reuse numeric IDs across
   * process boundaries after navigation. Prefer `evaluate()` when you want guard-bound execution
   * without exposing a numeric ID.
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
      existingTargetRegistry(this.session.connection)?.invalidate(
        {
          targetId: this.targetId,
          frameId: this.frameId,
          worldName: this.worldName,
        },
        staleContextId,
      );
      return;
    }
    resetSlot(this.localSlot, staleContextId);
  }

  /**
   * Disposes this `IsolatedWorld` wrapper: immediately settles any pending waits on this instance
   * (including active `run()` callbacks and in-flight `evaluate()` commands) with
   * `StaleElementError`, removes its disconnect listener, and—for `scope: 'session'`—clears cached
   * state. For `scope: 'target'`, the shared connection-level target cache is preserved for
   * subsequent `TargetSession`s (use `invalidate()` or `invalidateIsolatedWorlds()` for explicit
   * eviction).
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.localSlot) this.invalidate();
    this.offDisconnect?.();
    this.offDisconnect = undefined;
    this.disposeController.abort(this.disposedError());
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
      async ({ entry, step, disposeSignal }) => {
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
        this.assertActive();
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
      options.executionTimeout !== undefined || options.disableBreaks !== undefined;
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
      async ({ entry, step, disposeSignal }) => {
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
        if (entry.kind === 'guard') {
          mismatch = `__scdp_iso_mismatch_${randomUUID()}__`;
          result = await sendEvaluate(
            typeof fn === 'string'
              ? buildGuardedCodeExpression(fn, entry.token, mismatch, noEval)
              : buildGuardedFunctionExpression(
                  fn.toString(),
                  serializedArg!,
                  entry.token,
                  mismatch,
                ),
          );
        } else if (typeof fn === 'string' || needsEvaluate) {
          result = await sendEvaluate(
            typeof fn === 'string' ? fn : `(${fn.toString()})(${serializedArg!})`,
          );
        } else {
          result = await this.session.sendWith('Runtime.callFunctionOn', sendWait(), {
            executionContextId: entry.contextId,
            functionDeclaration: `function(arg){return (${fn.toString()})(arg)}`,
            arguments: [encodeCallArgument(arg)],
            awaitPromise: true,
            returnByValue: true,
            ...callFnExtras,
          });
        }
        this.assertActive(result);
        checkEvaluationException(this.session, result, mismatch);
        return decodeRemoteValue(result.result!) as T;
      },
    );
  }

  private async scanClosedShadowEntries(
    acquired: WorldEntry,
    group: ObjectGroupScope,
    step: () => WaitOptions,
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
      if (this.disposed || group.releasing) throw this.disposedError();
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
        executionContextId: acquired.contextId,
        objectGroup: group.name,
        functionDeclaration: `function(){${guardCheck}return document.documentElement||document;}`,
        returnByValue: false,
        silent: true,
      });
      this.assertActive(res);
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
    this.assertActive();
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
      async ({ entry, step, disposeSignal }) => {
        const group = new ObjectGroupScope(this.session);
        try {
          const entries = await this.scanClosedShadowEntries(
            entry,
            group,
            step,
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
      async ({ entry, step, disposeSignal, setRetriable }) => {
        const group = new ObjectGroupScope(this.session);
        try {
          const entries =
            prediscovered ??
            (await this.scanClosedShadowEntries(entry, group, step, disposeSignal, options));
          this.assertActive();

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
            this.assertActive();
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
  return new IsolatedWorld(session, {
    frameId,
    worldName: defaultWorldName(probeWorldNames, session),
    scope: 'session',
    verification: 'none',
  });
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
  if (session.closed) {
    return new IsolatedWorld(session, {
      frameId,
      worldName,
      grantUniversalAccess,
      scope: 'session',
      verification,
    });
  }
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
