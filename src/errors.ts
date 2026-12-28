import type { Protocol } from 'devtools-protocol';

export interface ClearSiteDataResult {
  /** Deleted cookies, without their values. */
  cookies: Array<Pick<Protocol.Network.Cookie, 'name' | 'domain' | 'path' | 'partitionKey'>>;
  /** Origins whose storage was cleared. */
  origins: string[];
  /** Target IDs of the tabs and pages that were closed or blanked. */
  tabs: string[];
}
export class StealthCdpError extends Error {
  override name = 'StealthCdpError';
}
/** A person is operating this lease's browser; other tools fail immediately until browser_handoff ends. */
export class HandoffActiveError extends StealthCdpError {
  override name = 'HandoffActiveError';
  readonly handoffId?: string;
  constructor(message?: string, options?: ErrorOptions & { handoffId?: string }) {
    super(message, options);
    this.handoffId = options?.handoffId;
  }
}
export class TimeoutError extends StealthCdpError {
  override name = 'TimeoutError';
}
export class DisconnectedError extends StealthCdpError {
  override name = 'DisconnectedError';
}
export type EndReason =
  'detach-requested' | 'detached' | 'target-destroyed' | 'target-crashed' | 'disconnected';
/** Single-session termination reasons (excluding whole-connection disconnect). */
export type SessionEndReason = Exclude<EndReason, 'disconnected'>;
/**
 * A single target or session ended while the browser CDP connection remained open.
 * Connection-level disconnects throw `DisconnectedError` instead.
 */
export class SessionEndedError extends StealthCdpError {
  override name = 'SessionEndedError';
  readonly reason: SessionEndReason;
  readonly targetId: string;
  readonly sessionId?: string;
  constructor(
    reason: SessionEndReason,
    targetId: string,
    options?: ErrorOptions & { sessionId?: string; detail?: string },
  ) {
    const label = targetId || options?.sessionId || 'unknown';
    const detail = options?.detail ? `: ${options.detail}` : '';
    super(`Target session ended: ${reason} (${label})${detail}`, options);
    this.reason = reason;
    this.targetId = targetId;
    this.sessionId = options?.sessionId;
  }
}
/** A profile has a live controller/browser owner; connect to it or close it before launching. */
export class ProfileInUseError extends StealthCdpError {
  override name = 'ProfileInUseError';
  readonly profile: string;
  constructor(profile: string, message: string) {
    super(message);
    this.profile = profile;
  }
}
export type StaleElementReason =
  'node-detached' | 'frame-detached' | 'context-gone' | 'world-mismatch' | 'disposed';
export interface StaleElementErrorOptions extends ErrorOptions {
  reason?: StaleElementReason;
}
export class StaleElementError extends StealthCdpError {
  override name = 'StaleElementError';
  readonly reason?: StaleElementReason;
  constructor(message?: string, options?: StaleElementErrorOptions) {
    super(message, options);
    this.reason = options?.reason;
  }
}
export class UnsupportedError extends StealthCdpError {
  override name = 'UnsupportedError';
}
export type ActionabilityErrorReason = 'target-not-found' | 'target-hidden' | 'target-ambiguous';
export interface ActionabilityErrorOptions extends ErrorOptions {
  reason?: ActionabilityErrorReason;
}
export class ActionabilityError extends StealthCdpError {
  override name = 'ActionabilityError';
  readonly reason?: ActionabilityErrorReason;
  constructor(message?: string, options?: ActionabilityErrorOptions) {
    super(message, options);
    this.reason = options?.reason;
  }
}
export class ProtocolError extends StealthCdpError {
  override name = 'ProtocolError';
  readonly method: string;
  readonly code: number;
  readonly data?: string;
  /** Chrome's error message, without the method, data and session. */
  readonly protocolMessage: string;
  /** The attachment the command was sent to; absent for the browser session. */
  readonly sessionId?: string;
  /** Target type of that session (`browser`, `page`, `iframe`, `worker` ...), when known. */
  readonly targetType?: string;
  constructor(
    method: string,
    code: number,
    message: string,
    data?: string,
    target?: { sessionId?: string; targetType?: string },
  ) {
    const session = target
      ? ` [${target.targetType ? `${target.targetType} ` : ''}session${target.sessionId ? ` ${target.sessionId}` : ''}]`
      : '';
    super(`${method}: ${message}${data ? ` (${data})` : ''}${session}`);
    this.method = method;
    this.code = code;
    this.data = data;
    this.protocolMessage = message;
    this.sessionId = target?.sessionId;
    this.targetType = target?.targetType;
  }
}
export class EvaluationError extends StealthCdpError {
  override name = 'EvaluationError';
}
/** A CDP command was rejected pre-wire by a `beforeSend` policy guard. */
export class CommandBlockedError extends StealthCdpError {
  override name = 'CommandBlockedError';
  readonly method: string;
  readonly sessionId?: string;
  constructor(method: string, sessionId?: string, message?: string) {
    super(
      message ??
        `CDP command blocked by policy: ${method}${sessionId ? ` [session ${sessionId}]` : ''}`,
    );
    this.method = method;
    this.sessionId = sessionId;
  }
}
/** An MCP browser action was rejected before dispatch by a host `beforeAction` policy hook. */
export class ActionBlockedError extends StealthCdpError {
  override name = 'ActionBlockedError';
  readonly action?: string;
  readonly hint?: string;
  readonly reason?: string;
  constructor(
    message: string,
    options?: ErrorOptions & { action?: string; hint?: string; reason?: string },
  ) {
    super(message, options);
    this.action = options?.action;
    this.hint = options?.hint;
    this.reason = options?.reason;
  }
}
/**
 * clearSiteData() stopped after it started changing pages or data: by timeout, signal, a failed
 * step, or a cookie that was set again. `result` lists what was done; a step in progress when it
 * stopped is not listed and may still take effect.
 */
export class ClearSiteDataError extends StealthCdpError {
  override name = 'ClearSiteDataError';
  readonly result: ClearSiteDataResult;
  constructor(message: string, result: ClearSiteDataResult, options?: ErrorOptions) {
    super(message, options);
    this.result = result;
  }
}
/** The caller stopped waiting for a page fetch, by timeout or signal; see `aborted`. */
export class FetchCancelledError extends StealthCdpError {
  override name = 'FetchCancelledError';
  /**
   * True when the page's request was aborted, or ended with its document. False when it could
   * not be reached or had already finished, so the server may have received it.
   */
  readonly aborted: boolean;
  constructor(message: string, aborted: boolean, options?: ErrorOptions) {
    super(message, options);
    this.aborted = aborted;
  }
}
/**
 * Release was sent to the supervision helper, but its reply was lost: the helper may have handed
 * Chrome off or ended it. The caller must not assume ownership either way.
 */
export class ReleaseUncertainError extends StealthCdpError {
  override name = 'ReleaseUncertainError';
}
