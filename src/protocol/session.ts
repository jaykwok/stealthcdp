import {
  DisconnectedError,
  SessionEndedError,
  type EndReason,
  type SessionEndReason,
} from '../errors.ts';
import {
  abortReason,
  bounded,
  EventHub,
  timeoutValue,
  type Listener,
  type WaitOptions,
} from '../utils.ts';
import type {
  CdpEvent,
  Command,
  Connection,
  DrainOptions,
  Event,
  EventParams,
  Params,
  Result,
} from './connection.ts';

export class Session {
  private failure?: Error;
  private readonly subscriptions = new Set<() => void>();
  readonly disconnected: EventHub<Error>;
  /** @internal Emits once per distinct renderer crash generation (deduplicated across Inspector/Target). */
  readonly crashed: EventHub<SessionEndedError>;
  readonly connection: Connection;
  readonly id?: string;
  constructor(connection: Connection, id?: string) {
    this.connection = connection;
    this.id = id;
    this.disconnected = new EventHub<Error>(connection.options.onError);
    this.crashed = new EventHub<SessionEndedError>(connection.options.onError);
  }
  /** @internal Notifies crash subscribers once per distinct crash generation. */
  noteCrash(reason: SessionEndedError): void {
    if (!this.failure) this.crashed.emit(reason);
  }
  get closed(): boolean {
    return !!this.failure || this.connection.closed;
  }
  /** The error that ended this session or its connection, once closed. */
  get closeReason(): Error | undefined {
    return this.failure ?? this.connection.closeReason;
  }
  /** @internal The error to throw when an operation observes this session is closed. */
  closedError(): Error {
    return this.closeReason ?? new DisconnectedError('Session closed');
  }
  send<M extends Command>(method: M, ...params: Params<M>): Promise<Result<M>> {
    return this.sendWith(method, {}, ...params);
  }
  sendWith<M extends Command>(
    method: M,
    options: WaitOptions,
    ...params: Params<M>
  ): Promise<Result<M>> {
    if (this.failure) return Promise.reject(this.failure);
    return this.connection.request(this.id, method, params, options);
  }
  /** Wait for this session's active requests, wire replies and `onSettle` observers to settle. */
  drain(options: DrainOptions = {}): Promise<void> {
    return this.connection.drainSession(this.id, options);
  }
  private trackSubscription(method: string | undefined, listener: Listener<CdpEvent>): () => void {
    if (this.closed) throw this.closedError();
    const off = this.connection.subscribe(this.id, method, listener);
    const dispose = () => {
      off();
      this.subscriptions.delete(dispose);
    };
    this.subscriptions.add(dispose);
    return dispose;
  }
  on<E extends Event>(method: E, listener: Listener<EventParams<E>>): () => void {
    return this.trackSubscription(method, (e) => listener(e.params as EventParams<E>));
  }
  /** Subscribes to every event of this session, in registration order with on(). */
  onAny(listener: Listener<CdpEvent>): () => void {
    return this.trackSubscription(undefined, listener);
  }
  waitFor<E extends Event>(
    method: E,
    predicate: (event: EventParams<E>) => boolean = () => true,
    options: WaitOptions = {},
  ): Promise<EventParams<E>> {
    if (this.closed) return Promise.reject(this.closedError());
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    const timeout = timeoutValue(options.timeout ?? this.connection.timeout);
    let cleanup!: () => void;
    const waiting = new Promise<EventParams<E>>((resolve, reject) => {
      const off = this.on(method, (e) => {
        try {
          if (predicate(e)) {
            cleanup();
            resolve(e);
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      const offClose = this.disconnected.on((error) => {
        cleanup();
        reject(error);
      });
      cleanup = () => {
        off();
        offClose();
      };
    });
    return bounded(waiting, { timeout, signal: options.signal }, method).finally(cleanup);
  }
  /** @internal */
  invalidate(reason: Error): void {
    if (this.failure) return;
    this.failure = reason;
    this.disconnected.emit(reason);
    this.disconnected.clear();
    this.crashed.clear();
    for (const off of this.subscriptions) off();
    this.subscriptions.clear();
  }
}

/** One explicit raw attachment. Crash ends this logical lifetime; recovery requires a new one. */
export class TargetSession extends Session {
  readonly targetId: string;
  private reason?: EndReason;
  private resolveEnded!: (reason: EndReason) => void;
  readonly ended = new Promise<EndReason>((resolve) => {
    this.resolveEnded = resolve;
  });
  private detaching?: Promise<void>;
  constructor(connection: Connection, id: string, targetId: string) {
    super(connection, id);
    this.targetId = targetId;
  }
  get endReason(): EndReason | undefined {
    return this.reason;
  }
  /** @internal */
  override invalidate(error: Error): void {
    if (this.reason) return;
    if (error instanceof SessionEndedError) {
      const ended =
        error.targetId === this.targetId
          ? error
          : new SessionEndedError(error.reason, this.targetId, {
              sessionId: this.id,
              cause: error,
            });
      this.reason = ended.reason;
      super.invalidate(ended);
    } else {
      this.reason = 'disconnected';
      super.invalidate(error);
    }
    this.resolveEnded(this.reason);
  }
  /** @internal */
  end(reason: SessionEndReason): void {
    if (this.closed) return;
    const ended = new SessionEndedError(reason, this.targetId, { sessionId: this.id });
    this.connection.detach(this.id!, ended);
    // Also when another session object has taken over this ID on the connection.
    this.invalidate(ended);
    if (reason === 'target-crashed') void this.connection.cleanupAttachment(this.id!);
  }
  detach(options: WaitOptions = {}): Promise<void> {
    if (options.timeout !== undefined) timeoutValue(options.timeout);
    if (this.detaching) return bounded(this.detaching, options, 'TargetSession.detach');
    if (this.closed) return Promise.resolve();
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
    this.end('detach-requested');
    const hasCallerBound = options.timeout !== undefined || options.signal !== undefined;
    let fallback: Promise<void> | undefined;
    const detach = this.connection.detachAttachment(this.id!, options, (cleanup) => {
      fallback = cleanup;
      this.detaching = cleanup;
    });
    const shared = hasCallerBound
      ? detach.catch((error) => {
          if (fallback) return fallback;
          throw error;
        })
      : detach;
    this.detaching = shared;
    void detach.catch(() => {});
    void shared.catch(() => {});
    return detach;
  }
}
