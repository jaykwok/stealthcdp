import { randomUUID } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import { EvaluationError, ProtocolError, StaleElementError } from '../errors.ts';
import { ON_LATE_REPLY, type LedgerOptions, type Session } from '../protocol/connection.ts';
import { CONTEXT_GONE, isObjectGone } from '../protocol/errors.ts';
import { bounded, positiveInt, withSignal, type WaitOptions } from '../utils.ts';
import { releaseRemoteObjects, throwEvaluationException } from './runtime.ts';
import type {
  IsolatedWorldEvent,
  IsolatedWorldEventInfo,
  IsolatedWorldObserver,
  IsolatedWorldVerification,
} from './world-registry.ts';

export interface GuardWorldEntry {
  readonly kind: 'guard';
  readonly contextId: number;
  readonly token: string;
}

export interface NoneWorldEntry {
  readonly kind: 'none';
  readonly contextId: number;
}

export type WorldEntry = GuardWorldEntry | NoneWorldEntry;

export interface WorldSlot {
  readonly targetId?: string;
  readonly frameId: string;
  readonly worldName: string;
  readonly grantUniversalAccess: boolean;
  readonly verification: IsolatedWorldVerification;
  generation: number;
  recovering: boolean;
  cached?: WorldEntry;
  pending?: Promise<WorldEntry>;
  pendingObservers?: Set<IsolatedWorldObserver>;
}

export interface CallFunctionExtras {
  silent?: boolean;
  throwOnSideEffect?: boolean;
  userGesture?: boolean;
}

export interface EvalLikeResponse {
  result?: Protocol.Runtime.RemoteObject;
  exceptionDetails?: Protocol.Runtime.ExceptionDetails;
}

export const GUARD_KEY = '__scdp_isolated_world_guard__';
export const STAMP_GUARD_FN =
  'function(k,t){var d=Object.getOwnPropertyDescriptor(this,k);if(d&&typeof d.value==="string"&&d.value.startsWith("scdp:")&&!d.configurable&&!d.writable)return d.value;Object.defineProperty(this,k,{value:t,enumerable:false,configurable:false,writable:false});return t}';

const FAILED_BEFORE_CALL = Symbol('stealthcdp.failedBeforeCall');

/** Marks a `StaleElementError` as a context-mismatch error (retriable before user code runs). */
export function worldMismatchError(message: string): StaleElementError {
  const error = new StaleElementError(message, { reason: 'world-mismatch' });
  Object.defineProperty(error, CONTEXT_GONE, { value: true });
  Object.defineProperty(error, FAILED_BEFORE_CALL, { value: true });
  return error;
}

export function isWorldMismatchError(error: unknown): boolean {
  return !!error && typeof error === 'object' && FAILED_BEFORE_CALL in error;
}

/** Whether Chrome rejected our own isolated-world `globalThis` handle or context as gone/mismatched. */
export function isWorldGone(error: unknown): boolean {
  return isWorldMismatchError(error) || isObjectGone(error);
}

/**
 * Whether a `Runtime.callFunctionOn` failure proves user code never started executing
 * (guard mismatch or pre-invocation context/object lookup failure, as opposed to
 * `Execution context was destroyed` / `Inspected target navigated or closed` which can occur
 * during or after callback execution).
 */
export function isFailedBeforeCall(error: unknown): boolean {
  return (
    isWorldMismatchError(error) ||
    (error instanceof ProtocolError &&
      error.code === -32000 &&
      /Cannot find context with specified id|Could not find object with given id/i.test(
        error.protocolMessage,
      ))
  );
}

export function notifyObservers(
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

export function serializeEvaluateValue(value: unknown): string {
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

export function pickCallExtras(options: CallFunctionExtras): CallFunctionExtras {
  return {
    ...(options.silent !== undefined ? { silent: options.silent } : {}),
    ...(options.throwOnSideEffect !== undefined
      ? { throwOnSideEffect: options.throwOnSideEffect }
      : {}),
    ...(options.userGesture !== undefined ? { userGesture: options.userGesture } : {}),
  };
}

export function validateNodeBackendIds(
  ids: readonly Protocol.DOM.BackendNodeId[],
): readonly Protocol.DOM.BackendNodeId[] {
  if (!Array.isArray(ids)) throw new TypeError('nodeBackendIds must be an array');
  for (const id of ids) positiveInt(id, 'nodeBackendId');
  return ids;
}

export function validateShadowOptions(options: {
  includeOpen?: boolean;
  rootBackendNodeId?: Protocol.DOM.BackendNodeId;
}): void {
  if (options.includeOpen !== undefined && typeof options.includeOpen !== 'boolean')
    throw new TypeError('includeOpen must be a boolean');
  if (options.rootBackendNodeId !== undefined)
    positiveInt(options.rootBackendNodeId, 'rootBackendNodeId');
}

export function resetSlot(slot: WorldSlot, staleContextId?: number, recovering = false): boolean {
  if (staleContextId !== undefined) {
    if (slot.cached !== undefined && slot.cached.contextId !== staleContextId) return false;
    if (slot.cached === undefined && slot.pending) return false;
  }
  slot.generation++;
  slot.recovering = recovering;
  slot.cached = undefined;
  slot.pending = undefined;
  return true;
}

export function releaseResponseObjects(session: Session, response: EvalLikeResponse): void {
  releaseRemoteObjects(session, [
    response.result?.objectId,
    response.exceptionDetails?.exception?.objectId,
  ]);
}

export function checkEvaluationException(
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

/** Splits an optional leading `#!` hashbang line so it stays on line 1 of a wrapped script. */
function splitHashbang(code: string): { hashbang: string; body: string } {
  if (!code.startsWith('#!')) return { hashbang: '', body: code };
  const nl = code.search(/[\r\n\u2028\u2029]/);
  if (nl === -1) return { hashbang: `${code}\n`, body: '' };
  const end = code[nl] === '\r' && code[nl + 1] === '\n' ? nl + 2 : nl + 1;
  return { hashbang: code.slice(0, end), body: code.slice(end) };
}

// Tokens that can continue a string expression across a line break. ++/-- start a new statement.
const CONTINUES_EXPR =
  /^(?:[[(?,*\/=%<>&|^`]|\.(?!\d)|\+(?!\+)|-(?!-)|!=|(?:in|instanceof)(?![\p{ID_Continue}$\u200c\u200d\\]))/u;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

/** Scans the directive prologue of the body returned by splitHashbang(). */
function hasUseStrictDirective(code: string): boolean {
  const len = code.length;
  const skip = (p: number) => {
    let sawNewline = false;
    while (p < len) {
      const ch = code[p]!;
      if (LINE_BREAK.test(ch)) {
        sawNewline = true;
        p++;
      } else if (/\s/u.test(ch)) {
        p++;
      } else if (ch === '/' && code[p + 1] === '/') {
        p += 2;
        while (p < len && !LINE_BREAK.test(code[p]!)) p++;
      } else if (ch === '/' && code[p + 1] === '*') {
        const close = code.indexOf('*/', p + 2);
        if (close === -1) return { pos: len, sawNewline };
        if (LINE_BREAK.test(code.slice(p + 2, close))) sawNewline = true;
        p = close + 2;
      } else break;
    }
    return { pos: p, sawNewline };
  };
  for (let i = 0; ;) {
    i = skip(i).pos;
    const quote = code[i];
    if (quote !== '"' && quote !== "'") return false;
    let end = i + 1;
    while (end < len && code[end] !== quote) {
      if (code[end] === '\n' || code[end] === '\r') return false;
      end += code[end] !== '\\' ? 1 : code.startsWith('\r\n', end + 1) ? 3 : 2;
    }
    if (code[end] !== quote) return false;
    const isStrict = code.slice(i, end + 1) === `${quote}use strict${quote}`;
    const after = skip(end + 1);
    const next = code[after.pos];
    if (after.pos >= len) return isStrict;
    if (next === ';') {
      if (isStrict) return true;
      i = after.pos + 1;
    } else if (after.sawNewline && !CONTINUES_EXPR.test(code.slice(after.pos))) {
      if (isStrict) return true;
      i = after.pos;
    } else return false;
  }
}

function guardDescriptorCheck(token: string, op: '===' | '!=='): string {
  return `Object.getOwnPropertyDescriptor(globalThis,${JSON.stringify(GUARD_KEY)})?.value${op}${JSON.stringify(token)}`;
}

function guardConditionExpr(token: string): string {
  return `(()=>{try{return ${guardDescriptorCheck(token, '===')}}catch{return false}})()`;
}

export function createGuardCheck(entry: WorldEntry): { mismatch?: string; statement: string } {
  if (entry.kind !== 'guard') return { statement: '' };
  const mismatch = `__scdp_iso_mismatch_${randomUUID()}__`;
  return {
    mismatch,
    statement: `try{if(${guardDescriptorCheck(entry.token, '!==')})throw 0}catch{throw ${JSON.stringify(mismatch)}};`,
  };
}

export function buildGuardedFunctionExpression(
  fnSource: string,
  serializedArg: string,
  token: string,
  mismatch: string,
): string {
  return `${guardConditionExpr(token)}?(${fnSource})(${serializedArg}):(()=>{throw ${JSON.stringify(mismatch)}})()`;
}

export function buildGuardedCodeExpression(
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

/** @internal */
export function withLateExceptionCleanup(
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

export async function boundedOnSession<T>(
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
