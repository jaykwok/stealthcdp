import { randomUUID } from 'node:crypto';
import { TargetSession, type Connection, type Session } from '../protocol/connection.ts';
import { resetSlot, type WorldSlot } from './isolated-world-guard.ts';

export type IsolatedWorldScope = 'session' | 'target';
export type IsolatedWorldVerification = 'guard' | 'none';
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
   * - `'guard'` (default): zero `DOM.*` / main-world touch; on cold bind, binds a temporary
   *   `globalThis` handle, re-confirms `(frameId, worldName)` via `Page.createIsolatedWorld`,
   *   stamps a single non-enumerable random token onto that verified handle via
   *   `Runtime.callFunctionOn`, and releases the temporary object group before returning (for
   *   `evaluate()`, `context()`, and `run()` alike). Warm calls (including across new
   *   `TargetSession`s under `scope: 'target'`) verify that token read-only in 1 RTT, preventing
   *   cross-process numeric `executionContextId` reuse from executing user code or writing
   *   properties in the wrong world.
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

export interface InvalidateIsolatedWorldsFilter {
  targetId?: string;
  frameId?: string;
  worldName?: string;
}

export interface NormalizedWorldOptions {
  targetId?: string;
  frameId?: string;
  worldName: string;
  grantUniversalAccess: boolean;
  scope: IsolatedWorldScope;
  verification: IsolatedWorldVerification;
}

export function defaultWorldName<K extends WeakKey>(cache: WeakMap<K, string>, key: K): string {
  let name = cache.get(key);
  if (!name) cache.set(key, (name = randomUUID()));
  return name;
}

export function normalizeWorldOptions(
  session: Session,
  options: IsolatedWorldOptions,
  owner: string,
  requireFrameId: boolean,
): NormalizedWorldOptions {
  if (!session.id) throw new TypeError(`${owner} requires a target session`);
  const scope = options.scope ?? 'session';
  if (scope !== 'session' && scope !== 'target')
    throw new TypeError('IsolatedWorld scope must be "session" or "target"');
  const verification = options.verification ?? 'guard';
  if (verification !== 'guard' && verification !== 'none')
    throw new TypeError('IsolatedWorld verification must be "guard" or "none"');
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

class TargetWorldRegistry {
  readonly slots = new Map<string, WorldSlot>();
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

  private trim(limit: number): void {
    if (this.slots.size <= limit) return;
    for (const [oldKey, oldSlot] of this.slots) {
      if (this.slots.size <= limit) break;
      if (oldSlot.pending) continue;
      resetSlot(oldSlot);
      this.slots.delete(oldKey);
    }
  }

  private slotKey(
    targetId: string,
    frameId: string,
    worldName: string,
    grantUniversalAccess: boolean,
    verification: IsolatedWorldVerification,
  ): string {
    return `${targetId}\0${frameId}\0${worldName}\0${grantUniversalAccess ? 1 : 0}\0${verification}`;
  }

  slot(
    targetId: string,
    frameId: string,
    worldName: string,
    grantUniversalAccess: boolean,
    verification: IsolatedWorldVerification,
  ): WorldSlot {
    const key = this.slotKey(targetId, frameId, worldName, grantUniversalAccess, verification);
    let slot = this.slots.get(key);
    if (slot) {
      // Refresh LRU position.
      this.slots.delete(key);
      this.slots.set(key, slot);
      return slot;
    }
    this.ensureListeners();
    this.trim(255);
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
    return slot;
  }

  onSlotSettled(slot: WorldSlot): void {
    if (slot.pending) return;
    if (!slot.cached && !slot.recovering && slot.targetId !== undefined) {
      const key = this.slotKey(
        slot.targetId,
        slot.frameId,
        slot.worldName,
        slot.grantUniversalAccess,
        slot.verification,
      );
      if (this.slots.get(key) === slot) {
        this.slots.delete(key);
      }
    }
    this.trim(256);
    this.pruneListeners();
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
export const connectionDefaultWorldNames = new WeakMap<Connection, string>();

export function targetRegistry(connection: Connection): TargetWorldRegistry {
  let registry = targetRegistries.get(connection);
  if (!registry) {
    registry = new TargetWorldRegistry(connection);
    targetRegistries.set(connection, registry);
  }
  return registry;
}

export function existingTargetRegistry(connection: Connection): TargetWorldRegistry | undefined {
  return targetRegistries.get(connection);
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
