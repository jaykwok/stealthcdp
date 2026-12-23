import type { Connection, Session } from '../protocol/connection.ts';

/**
 * Asks Chrome to draw when an input request goes unanswered. A page that presents no frames, such
 * as one in a minimized window, holds input back until it draws again; a screenshot draws one
 * frame. Each request is recovered at most once, and input is never sent again.
 */
export class PresentationRecovery {
  private readonly after: number;
  private readonly recover: (session: Session) => Promise<void> | undefined;
  private readonly paused: (session: Session) => boolean;
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly recoveredSessions = new WeakSet<Session>();
  private disposed = false;
  /**
   * @param after milliseconds a request may go unanswered before its recovery
   * @param recover draws a frame of the session's page, returning the in-flight attempt promise
   *   when coalesced behind an existing recovery screenshot so callers re-check once it settles
   * @param paused whether replies are held for another reason, such as an open dialog, which a
   *   frame would not release; the request is checked again later
   */
  constructor(
    after: number,
    recover: (session: Session) => Promise<void> | undefined,
    paused: (session: Session) => boolean,
  ) {
    this.after = after;
    this.recover = recover;
    this.paused = paused;
  }
  /** Recovers the request once if it is still unanswered after the threshold. */
  watch(connection: Connection, id: number, session: Session): void {
    if (this.disposed) return;
    const prev = this.timers.get(id);
    if (prev) clearTimeout(prev);
    // Once a session has already stalled for `after` ms during this action (confirming a hidden or
    // minimized window), subsequent commands in the same action wake frames after a short delay so
    // multi-sample human paths do not stall `N * 250ms` and blow the action deadline.
    const waitMs = this.recoveredSessions.has(session) ? Math.min(this.after, 25) : this.after;
    const timer = setTimeout(() => {
      if (this.timers.get(id) === timer) this.timers.delete(id);
      this.attempt(connection, id, session);
    }, waitMs);
    this.timers.set(id, timer);
  }
  /** Cancels the pending stall timer as soon as CDP answers `id`. */
  replied(id: number): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }
  private attempt(connection: Connection, id: number, session: Session): void {
    if (this.disposed || session.closed || !connection.outstanding(new Set([id]))) return;
    if (this.paused(session)) {
      this.watch(connection, id, session);
      return;
    }
    const pending = this.recover(session);
    if (pending) {
      void pending.then(() => this.attempt(connection, id, session));
      return;
    }
    this.recoveredSessions.add(session);
  }
  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
