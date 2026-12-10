import type { Protocol } from 'devtools-protocol';
import {
  ON_LATE_REPLY,
  requestLedger,
  type LedgerOptions,
  type Session,
} from '../protocol/connection.ts';
import { isNodeGone } from '../protocol/errors.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import type { WaitOptions } from '../utils.ts';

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
