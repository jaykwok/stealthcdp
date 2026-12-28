import type { Protocol } from 'devtools-protocol';
import type { Session } from '../protocol/connection.ts';
import {
  DisconnectedError,
  SessionEndedError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import { isFrameGone } from '../protocol/errors.ts';
import {
  abortReason,
  budget,
  positiveInt,
  positiveTimeout,
  withSignal,
  type WaitOptions,
} from '../utils.ts';
import {
  normalizeDiscoveredShadowRoots,
  type BrowserClosedShadowLookup,
  type ClosedShadowDiscovery,
  type ClosedShadowRootEntry,
} from '../dom/closed-shadow.ts';
import { validateNodeBackendIds, validateShadowOptions } from './isolated-world-guard.ts';
import {
  connectionDefaultWorldNames,
  defaultWorldName,
  normalizeWorldOptions,
  type IsolatedWorldOptions,
  type IsolatedWorldScope,
  type IsolatedWorldVerification,
} from './world-registry.ts';
import {
  IsolatedWorld,
  type IsolatedEvaluateOptions,
  type WithClosedShadowRootsOptions,
} from './isolated-world.ts';

export interface EvaluateIsolatedOptions extends IsolatedWorldOptions, IsolatedEvaluateOptions {}

export type IsolatedWorldPoolOptions = Omit<IsolatedWorldOptions, 'frameId'>;

export type FrameEvaluationOutcome<T> =
  | { readonly status: 'ok'; readonly frameId: string; readonly value: T }
  | { readonly status: 'detached'; readonly frameId: string; readonly error: StaleElementError }
  | { readonly status: 'error'; readonly frameId: string; readonly error: unknown };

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

interface CachedSessionWorldEntry {
  readonly world: IsolatedWorld;
  inFlight: number;
  evicted: boolean;
}

const MAX_SESSION_WORLDS = 256;
const sessionWorlds = new WeakMap<Session, Map<string, CachedSessionWorldEntry>>();
const sessionDefaultWorldNames = new WeakMap<Session, string>();

function cachedSessionWorld(
  session: Session,
  options: IsolatedWorldOptions,
): CachedSessionWorldEntry {
  const { frameId, grantUniversalAccess, verification } = normalizeWorldOptions(
    session,
    { ...options, scope: 'session' },
    'evaluateIsolated',
    true,
  );
  const worldName = options.worldName ?? defaultWorldName(sessionDefaultWorldNames, session);
  if (session.closed) {
    return {
      world: new IsolatedWorld(session, {
        frameId,
        worldName,
        grantUniversalAccess,
        scope: 'session',
        verification,
      }),
      inFlight: 0,
      evicted: true,
    };
  }
  const key = `${frameId!}\0${worldName}\0${grantUniversalAccess ? 1 : 0}\0${verification}`;
  let worlds = sessionWorlds.get(session);
  if (!worlds) {
    worlds = new Map();
    sessionWorlds.set(session, worlds);
    session.disconnected.on(() => {
      for (const entry of worlds!.values()) {
        entry.evicted = true;
        entry.world.dispose();
      }
      sessionWorlds.delete(session);
    });
  }
  let entry = worlds.get(key);
  if (entry) {
    worlds.delete(key);
    worlds.set(key, entry);
    return entry;
  }
  while (worlds.size >= MAX_SESSION_WORLDS) {
    const oldestKey = worlds.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = worlds.get(oldestKey)!;
    worlds.delete(oldestKey);
    oldest.evicted = true;
    if (oldest.inFlight === 0) oldest.world.dispose();
  }
  entry = {
    world: new IsolatedWorld(session, {
      frameId,
      worldName,
      grantUniversalAccess,
      scope: 'session',
      verification,
    }),
    inFlight: 0,
    evicted: false,
  };
  worlds.set(key, entry);
  return entry;
}

/**
 * Evaluates a string expression or function in a cached isolated world without sending
 * `Runtime.enable`, `Page.enable` or `DOM.enable`, never falling back to the main world.
 * Pass `scope: 'target'` to reuse the cached world across ephemeral `TargetSession`s on the same
 * `Connection` (defaults to `verification: 'guard'`; pass `verification: 'none'` for unwrapped
 * expressions with zero global properties).
 */
export async function evaluateIsolated<T = unknown, A = unknown>(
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
  const entry = cachedSessionWorld(session, options);
  entry.inFlight++;
  try {
    return await entry.world.evaluate<T, A>(fn, arg, options);
  } finally {
    entry.inFlight--;
    if (entry.evicted && entry.inFlight === 0) entry.world.dispose();
  }
}
