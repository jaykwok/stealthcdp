import { abortReason } from '../utils.ts';

interface QueueWaiter {
  start: () => void;
  reject: (error: unknown) => void;
}

/** Cancellation removes queued work; running work retains the lock until settled. */
export class OperationQueue {
  private running = false;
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
    return this.waiting.length + Number(this.running);
  }
  get retired(): boolean {
    return this.retiredReason !== undefined;
  }
  /** Aborts with the retirement reason when `retire()` is called on this queue. */
  get retireSignal(): AbortSignal {
    return this.retireController.signal;
  }
  /**
   * Keeps the running operation's slot after the operation settles, until `work` it left
   * running settles too. Its caller already has the result; the next operation waits.
   */
  hold(work: Promise<unknown>, released?: () => void): void {
    const settled = work.then(
      () => {},
      () => {},
    );
    if (!this.running) {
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
    if (this.retiredReason || this.running) return false;
    this.running = true;
    const settled = done.then(
      () => {},
      () => {},
    );
    void settled.finally(async () => {
      while (this.holds.size) await Promise.all([...this.holds]);
      this.running = false;
      this.waiting.shift()?.start();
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
  /** `released` runs once the operation neither waits for nor holds the queue. */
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
    let releaseWait: (() => void) | undefined;
    if (this.running && options?.onWait) {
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
          reject(abortReason(signal));
          released?.();
        } else {
          signal.removeEventListener('abort', abort);
        }
      };
      const waiter: QueueWaiter = {
        start: () => {
          doneWaiting();
          if (this.retiredReason) {
            reject(this.retiredReason);
            this.waiting.shift()?.start();
            released?.();
            return;
          }
          this.running = true;
          void (async () => {
            signal.throwIfAborted();
            return task();
          })()
            .then(resolve, reject)
            .finally(async () => {
              while (this.holds.size) await Promise.all([...this.holds]);
              this.running = false;
              this.waiting.shift()?.start();
              released?.();
            });
        },
        reject: (error) => {
          doneWaiting();
          reject(error);
          released?.();
        },
      };
      if (this.running) {
        this.waiting.push(waiter);
        signal.addEventListener('abort', abort, { once: true });
      } else waiter.start();
    });
  }
}
