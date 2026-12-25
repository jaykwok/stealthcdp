import { abortReason } from '../utils.ts';

interface QueueWaiter {
  kind: 'exclusive' | 'shared';
  start: () => void;
  reject: (error: unknown) => void;
}

/**
 * Per-target operation queue with writer-preferring exclusive/shared lanes:
 * - Exclusive operations (`run`, `claim`, `hold`) serialize strictly FIFO and mutually exclude all
 *   other work on the same target.
 * - Shared operations (`runShared`) execute concurrently with one another when no exclusive work
 *   is running or queued ahead of them, without ever starving waiting exclusive operations.
 * - Cancellation removes queued work; running work retains its slot until settled.
 */
export class OperationQueue {
  private exclusiveRunning = false;
  private activeShared = 0;
  private waiting: QueueWaiter[] = [];
  private holds = new Set<Promise<void>>();
  private retiredReason?: Error;
  private retireController = new AbortController();
  readonly limit: number;
  constructor(limit = 32) {
    this.limit = limit;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid queue limit');
  }
  get size(): number {
    return this.waiting.length + (this.exclusiveRunning ? 1 : 0) + this.activeShared;
  }
  get retired(): boolean {
    return this.retiredReason !== undefined;
  }
  /** Aborts with the retirement reason when `retire()` is called on this queue. */
  get retireSignal(): AbortSignal {
    return this.retireController.signal;
  }
  private drain(): void {
    if (this.exclusiveRunning || this.waiting.length === 0) return;
    const head = this.waiting[0]!;
    if (head.kind === 'exclusive') {
      if (this.activeShared === 0) {
        this.waiting.shift()!.start();
      }
      return;
    }
    while (
      !this.exclusiveRunning &&
      this.waiting.length > 0 &&
      this.waiting[0]!.kind === 'shared'
    ) {
      this.waiting.shift()!.start();
    }
  }
  /**
   * Keeps the running exclusive operation's slot after the operation settles, until `work` it left
   * running settles too. Its caller already has the result; the next operation waits.
   */
  hold(work: Promise<unknown>, released?: () => void): void {
    const settled = work.then(
      () => {},
      () => {},
    );
    if (!this.exclusiveRunning) {
      if (this.retiredReason) {
        released?.();
        return;
      }
      void this.run(new AbortController().signal, () => settled, released, { bypassLimit: true });
      return;
    }
    this.holds.add(settled);
    void settled.then(() => this.holds.delete(settled));
  }
  /**
   * Synchronously claims an idle queue slot until `done` settles (used to bind a newly created
   * target before it is exposed to other requests, without waiting).
   */
  claim(done: Promise<unknown>, released?: () => void): boolean {
    if (
      this.retiredReason ||
      this.exclusiveRunning ||
      this.activeShared > 0 ||
      this.waiting.length > 0
    ) {
      return false;
    }
    this.exclusiveRunning = true;
    const settled = done.then(
      () => {},
      () => {},
    );
    void settled.finally(async () => {
      while (this.holds.size) await Promise.all([...this.holds]);
      this.exclusiveRunning = false;
      this.drain();
      released?.();
    });
    return true;
  }
  /** Rejects all currently waiting and future operations on this queue (running work finishes). */
  retire(reason: Error): void {
    if (this.retiredReason) return;
    this.retiredReason = reason;
    this.retireController.abort(reason);
    const queued = this.waiting.splice(0);
    for (const waiter of queued) waiter.reject(reason);
  }
  /** Exclusive FIFO lane. `released` runs once the operation neither waits for nor holds the queue. */
  run<T>(
    signal: AbortSignal,
    task: () => Promise<T>,
    released?: () => void,
    options?: { bypassLimit?: boolean; onWait?: () => () => void },
  ): Promise<T> {
    if (this.retiredReason) {
      released?.();
      return Promise.reject(this.retiredReason);
    }
    if (signal.aborted) {
      released?.();
      return Promise.reject(abortReason(signal));
    }
    if (!options?.bypassLimit && this.waiting.length >= this.limit) {
      released?.();
      return Promise.reject(new Error('Operation queue limit reached'));
    }
    const mustWait = this.exclusiveRunning || this.activeShared > 0 || this.waiting.length > 0;
    let releaseWait: (() => void) | undefined;
    if (mustWait && options?.onWait) {
      try {
        releaseWait = options.onWait();
      } catch (error) {
        released?.();
        return Promise.reject(error);
      }
    }
    return new Promise<T>((resolve, reject) => {
      const doneWaiting = () => {
        releaseWait?.();
        releaseWait = undefined;
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) {
          this.waiting.splice(index, 1);
          doneWaiting();
          this.drain();
          reject(abortReason(signal));
          released?.();
        } else {
          signal.removeEventListener('abort', abort);
        }
      };
      const waiter: QueueWaiter = {
        kind: 'exclusive',
        start: () => {
          doneWaiting();
          if (this.retiredReason) {
            reject(this.retiredReason);
            this.drain();
            released?.();
            return;
          }
          this.exclusiveRunning = true;
          void (async () => {
            signal.throwIfAborted();
            return task();
          })()
            .then(resolve, reject)
            .finally(async () => {
              while (this.holds.size) await Promise.all([...this.holds]);
              this.exclusiveRunning = false;
              this.drain();
              released?.();
            });
        },
        reject: (error) => {
          doneWaiting();
          reject(error);
          released?.();
        },
      };
      if (mustWait) {
        this.waiting.push(waiter);
        signal.addEventListener('abort', abort, { once: true });
      } else waiter.start();
    });
  }
  /**
   * Shared concurrent lane (writer-preferring). Runs concurrently with other `runShared` tasks
   * while no exclusive operation is active or queued ahead; each task may register its own
   * post-return hold promises via `holdSlot`.
   */
  runShared<T>(
    signal: AbortSignal,
    task: (holdSlot: (work: Promise<unknown>) => void) => Promise<T>,
    released?: () => void,
    options?: { bypassLimit?: boolean; onWait?: () => () => void },
  ): Promise<T> {
    if (this.retiredReason) {
      released?.();
      return Promise.reject(this.retiredReason);
    }
    if (signal.aborted) {
      released?.();
      return Promise.reject(abortReason(signal));
    }
    if (!options?.bypassLimit && this.waiting.length >= this.limit) {
      released?.();
      return Promise.reject(new Error('Operation queue limit reached'));
    }
    const mustWait = this.exclusiveRunning || this.waiting.length > 0;
    let releaseWait: (() => void) | undefined;
    if (mustWait && options?.onWait) {
      try {
        releaseWait = options.onWait();
      } catch (error) {
        released?.();
        return Promise.reject(error);
      }
    }
    return new Promise<T>((resolve, reject) => {
      const doneWaiting = () => {
        releaseWait?.();
        releaseWait = undefined;
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) {
          this.waiting.splice(index, 1);
          doneWaiting();
          this.drain();
          reject(abortReason(signal));
          released?.();
        } else {
          signal.removeEventListener('abort', abort);
        }
      };
      const waiter: QueueWaiter = {
        kind: 'shared',
        start: () => {
          doneWaiting();
          if (this.retiredReason) {
            reject(this.retiredReason);
            this.drain();
            released?.();
            return;
          }
          this.activeShared++;
          const localHolds = new Set<Promise<void>>();
          const holdSlot = (work: Promise<unknown>) => {
            const settled = work.then(
              () => {},
              () => {},
            );
            localHolds.add(settled);
            void settled.then(() => localHolds.delete(settled));
          };
          void (async () => {
            signal.throwIfAborted();
            return task(holdSlot);
          })()
            .then(resolve, reject)
            .finally(async () => {
              while (localHolds.size) await Promise.all([...localHolds]);
              this.activeShared--;
              this.drain();
              released?.();
            });
        },
        reject: (error) => {
          doneWaiting();
          reject(error);
          released?.();
        },
      };
      if (mustWait) {
        this.waiting.push(waiter);
        signal.addEventListener('abort', abort, { once: true });
      } else waiter.start();
    });
  }
}
