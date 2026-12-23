import { randomUUID } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import {
  ON_LATE_REPLY,
  requestLedger,
  type LedgerOptions,
  type Session,
} from '../protocol/connection.ts';
import { isNodeGone } from '../protocol/errors.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import { abortReason, bounded, timeoutValue, type WaitOptions } from '../utils.ts';

/** @internal Default short timeout for fire-and-forget CDP object/group releases. */
const RELEASE_TIMEOUT = 1000;

/** @internal Encodes a primitive or special number/bigint value as a CDP `Runtime.CallArgument`. */
export function encodeCallArgument(value: unknown): Protocol.Runtime.CallArgument {
  if (typeof value === 'bigint') return { unserializableValue: `${value}n` };
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
    return { unserializableValue: Object.is(value, -0) ? '-0' : String(value) };
  return { value };
}

/** @internal Decodes a CDP `Runtime.RemoteObject` (including unserializable numbers and BigInt). */
export function decodeRemoteValue(object: Protocol.Runtime.RemoteObject): unknown {
  const value = object.unserializableValue;
  if (value) {
    if (/^-?\d+n$/.test(value)) return BigInt(value.slice(0, -1));
    if (value === 'NaN') return NaN;
    if (value === 'Infinity') return Infinity;
    if (value === '-Infinity') return -Infinity;
    if (value === '-0') return -0;
  }
  return object.value;
}

/** @internal Formats CDP `Runtime.ExceptionDetails` into a concise error message. */
export function formatExceptionDetails(details: Protocol.Runtime.ExceptionDetails): string {
  const exception = details.exception;
  return (
    exception?.description ??
    (exception && 'value' in exception
      ? `${details.text} ${String(exception.value)}`
      : details.text)
  );
}

/** @internal Best-effort release of one or more CDP RemoteObject handles with a short timeout. */
export function releaseRemoteObjects(
  session: Session,
  objectIds: Iterable<string | undefined>,
  timeout = RELEASE_TIMEOUT,
): void {
  if (session.closed) return;
  const seen = new Set<string>();
  for (const objectId of objectIds) {
    if (!objectId || seen.has(objectId)) continue;
    seen.add(objectId);
    void requestLedger
      .exit(() => session.sendWith('Runtime.releaseObject', { timeout }, { objectId }))
      .catch(() => {});
  }
}

/** @internal Best-effort release of a CDP objectGroup with a short timeout. */
export function releaseObjectGroup(
  session: Session,
  objectGroup: string,
  timeout = RELEASE_TIMEOUT,
): Promise<void> {
  if (session.closed) return Promise.resolve();
  return requestLedger
    .exit(() => session.sendWith('Runtime.releaseObjectGroup', { timeout }, { objectGroup }))
    .then(() => undefined)
    .catch(() => {});
}

/**
 * @internal Throws an `EvaluationError` when CDP returns `exceptionDetails`. When `session` is
 * provided, releases both the exception handle and any returned `result.objectId` in the
 * background with a short timeout; otherwise the caller owns object-group cleanup.
 */
export function throwEvaluationException(
  response: {
    result?: Protocol.Runtime.RemoteObject;
    exceptionDetails?: Protocol.Runtime.ExceptionDetails;
  },
  session?: Session,
): void {
  const details = response.exceptionDetails;
  if (!details) return;
  if (session) {
    releaseRemoteObjects(session, [details.exception?.objectId, response.result?.objectId]);
  }
  throw new EvaluationError(formatExceptionDetails(details));
}

/** @internal Minimal release-state shape for attaching late-reply `objectGroup` cleanup. */
export interface ReleaseGroupRef {
  readonly name: string;
  readonly released: boolean;
  readonly releasing?: boolean;
}

const defaultHasObjectId = (result: unknown): boolean =>
  Boolean((result as { object?: { objectId?: string } } | undefined)?.object?.objectId);

/**
 * @internal Copies `wait` with an `ON_LATE_REPLY` hook that re-releases `group.name` if a CDP
 * reply carrying a remote object arrives after `group` has already begun or finished releasing.
 */
export function lateGroupRelease(
  wait: WaitOptions,
  session: Session,
  group: ReleaseGroupRef,
  hasHandle: (result: unknown) => boolean = defaultHasObjectId,
): LedgerOptions {
  return {
    ...wait,
    [ON_LATE_REPLY]: (result: unknown) => {
      if ((group.released || group.releasing) && !session.closed && hasHandle(result)) {
        void releaseObjectGroup(session, group.name);
      }
    },
  };
}

/** @internal Send callback compatible with `session.sendWith` and `Element.send`. */
export type ResolveNodeSend = (
  params: Protocol.DOM.ResolveNodeRequest,
  options: LedgerOptions,
) => Promise<Protocol.DOM.ResolveNodeResponse>;

/** @internal Options for `resolveBackendNode` / `resolveBackendNodes`. */
export interface ResolveBackendNodeOptions {
  session: Session;
  wait: WaitOptions;
  group?: ReleaseGroupRef;
  objectGroup: string;
  executionContextId?: number;
  required?: boolean;
  missingMessage?: string;
}

/**
 * @internal Resolves a DOM `backendNodeId` into a remote `objectId`, attaching late-reply group
 * release when `group` is given. Returns `undefined` when detached/unresolved unless `required`.
 */
export async function resolveBackendNode(
  send: ResolveNodeSend,
  backendNodeId: number,
  options: ResolveBackendNodeOptions,
): Promise<string | undefined> {
  const sendOpts: LedgerOptions = options.group
    ? lateGroupRelease(options.wait, options.session, options.group)
    : { ...options.wait };
  const params: Protocol.DOM.ResolveNodeRequest = {
    backendNodeId,
    objectGroup: options.objectGroup,
    ...(options.executionContextId !== undefined
      ? { executionContextId: options.executionContextId }
      : {}),
  };
  try {
    const { object } = await send(params, sendOpts);
    if (object.objectId) return object.objectId;
    if (options.required) {
      throw new StaleElementError(options.missingMessage ?? 'Node is no longer attached', {
        reason: 'node-detached',
      });
    }
    return undefined;
  } catch (error) {
    if (isNodeGone(error)) {
      if (options.required) {
        throw new StaleElementError(options.missingMessage ?? 'Node is no longer attached', {
          cause: error,
          reason: 'node-detached',
        });
      }
      return undefined;
    }
    throw error;
  }
}

/** @internal Resolves multiple DOM `backendNodeId`s in parallel, preserving order (`undefined` if gone). */
export function resolveBackendNodes(
  send: ResolveNodeSend,
  backendNodeIds: readonly number[],
  options: ResolveBackendNodeOptions,
): Promise<Array<string | undefined>> {
  return Promise.all(backendNodeIds.map((id) => resolveBackendNode(send, id, options)));
}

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
        wire = requestLedger.exit(() =>
          this.session.sendWith('Runtime.releaseObjectGroup', wireOptions, {
            objectGroup: this.name,
          }),
        );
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
