import { DisconnectedError } from '../errors.ts';
import { abortReason, positiveInt } from '../utils.ts';
import { OperationQueue } from './queue.ts';

/** Default bounded tab concurrency per browser in MCP / CLI server mode. */
export const DEFAULT_MAX_CONCURRENT_TABS = 4;

/** Per-operation handle decoupling caller return from background cleanup release. */
export interface OperationHandle {
  /** Keeps this operation's locks held after the caller receives its result until `work` settles. */
  hold(work: Promise<unknown>): void;
}

/** Handle for `open` operations that claim a newly created target without reverse-waiting Level 3. */
export interface OpenOperationHandle extends OperationHandle {
  /** Synchronously binds a freshly created `targetId` to this running `open` operation. */
  claimNewTab(targetId: string): boolean;
  /**
   * Keeps only the Level-4 browser concurrency permit held until `work` settles (without holding
   * Level-1/2 lifecycle read locks), bounding unfinished creates across caller timeouts without
   * stalling session release/dispose.
   */
  holdPermit(work: Promise<unknown>): void;
}

/** Shared waiting-operation budget preventing queued work from multiplying across N tabs. */
export class WaitBudget {
  private waiting = 0;
  readonly limit: number;
  private readonly onChange?: () => void;

  constructor(limit = 32, onChange?: () => void) {
    this.limit = positiveInt(limit, 'queueLimit');
    this.onChange = onChange;
  }

  get size(): number {
    return this.waiting;
  }

  reserve(): () => void {
    if (this.waiting >= this.limit) {
      throw new Error('Operation queue limit reached');
    }
    this.waiting++;
    this.onChange?.();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.waiting--;
      this.onChange?.();
    };
  }
}

/** Reserves multiple wait budgets atomically, releasing earlier reservations if a later one is full. */
function reserveWaitBudgets(
  budgets: readonly (WaitBudget | undefined)[],
): (() => void) | undefined {
  const releases: Array<() => void> = [];
  try {
    for (const budget of budgets) {
      if (budget) releases.push(budget.reserve());
    }
  } catch (error) {
    for (let i = releases.length - 1; i >= 0; i--) releases[i]!();
    throw error;
  }
  if (!releases.length) return undefined;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (let i = releases.length - 1; i >= 0; i--) releases[i]!();
  };
}

interface BarrierWaiter {
  wake: () => void;
}

/**
 * Writer-preferring read/write lifecycle barrier with interrupt bypass:
 * - Normal readers queue behind waiting writers so exclusive lifecycle operations cannot starve.
 * - Interrupt operations (such as `browser_dialog`, `browser_downloads`, `browser_tabs`, or
 *   `browser_handoff` completion) bypass non-destructive exclusive tasks and waiting destructive
 *   writers while active readers exist (unblocking dialog-stuck tabs); once no readers remain,
 *   new interrupts queue behind waiting destructive writers so teardown cannot starve, and wait
 *   while active destruction (`blockInterrupts: true`) is running.
 */
export class LifecycleBarrier {
  private activeReaders = 0;
  private activeInterrupts = 0;
  private writerActive = false;
  private destroying = false;
  private waitingReaders: BarrierWaiter[] = [];
  private waitingWriters: Array<BarrierWaiter & { blockInterrupts: boolean }> = [];
  private waitingInterrupts: BarrierWaiter[] = [];

  tryAcquireRead(): (() => void) | undefined {
    if (!this.writerActive && this.waitingWriters.length === 0) {
      this.activeReaders++;
      return this.makeReaderRelease();
    }
    return undefined;
  }

  private canInterruptEnter(): boolean {
    if (this.destroying) return false;
    // Allow interrupts to bypass a waiting destructive writer only while active readers exist
    // (for example, a tab action blocked on a JS dialog). Once no readers remain, give the
    // waiting destructive writer priority so a steady stream of interrupts cannot starve teardown.
    if (this.waitingWriters[0]?.blockInterrupts && this.activeReaders === 0) return false;
    return true;
  }

  tryAcquireInterrupt(): (() => void) | undefined {
    if (this.canInterruptEnter()) {
      this.activeInterrupts++;
      return this.makeInterruptRelease();
    }
    return undefined;
  }

  tryAcquireWrite(blockInterrupts = false): (() => void) | undefined {
    if (
      !this.writerActive &&
      this.activeReaders === 0 &&
      (!blockInterrupts || this.activeInterrupts === 0) &&
      this.waitingWriters.length === 0
    ) {
      this.writerActive = true;
      if (blockInterrupts) this.destroying = true;
      return this.makeWriterRelease(blockInterrupts);
    }
    return undefined;
  }

  acquireRead(
    signal: AbortSignal,
    options?: { waitBudgets?: readonly (WaitBudget | undefined)[]; bypassLimit?: boolean },
  ): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const immediate = this.tryAcquireRead();
    if (immediate) return Promise.resolve(immediate);
    return this.enqueue(
      this.waitingReaders,
      signal,
      options?.bypassLimit ? undefined : options?.waitBudgets,
      () => {
        this.activeReaders++;
        return this.makeReaderRelease();
      },
    );
  }

  acquireInterrupt(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const immediate = this.tryAcquireInterrupt();
    if (immediate) return Promise.resolve(immediate);
    return this.enqueue(this.waitingInterrupts, signal, undefined, () => {
      this.activeInterrupts++;
      return this.makeInterruptRelease();
    });
  }

  acquireWrite(
    signal: AbortSignal,
    options?: {
      waitBudgets?: readonly (WaitBudget | undefined)[];
      bypassLimit?: boolean;
      blockInterrupts?: boolean;
    },
  ): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const blockInterrupts = options?.blockInterrupts === true;
    const immediate = this.tryAcquireWrite(blockInterrupts);
    if (immediate) return Promise.resolve(immediate);
    return this.enqueueWriter(
      signal,
      options?.bypassLimit ? undefined : options?.waitBudgets,
      blockInterrupts,
    );
  }

  private enqueue(
    queue: BarrierWaiter[],
    signal: AbortSignal,
    waitBudgets: readonly (WaitBudget | undefined)[] | undefined,
    grant: () => () => void,
  ): Promise<() => void> {
    let releaseWait: (() => void) | undefined;
    if (waitBudgets?.length) {
      try {
        releaseWait = reserveWaitBudgets(waitBudgets);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return new Promise<() => void>((resolve, reject) => {
      const doneWaiting = () => {
        releaseWait?.();
        releaseWait = undefined;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index >= 0) {
          queue.splice(index, 1);
          doneWaiting();
          reject(abortReason(signal));
        } else {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const waiter: BarrierWaiter = {
        wake: () => {
          doneWaiting();
          if (signal.aborted) {
            reject(abortReason(signal));
            return;
          }
          resolve(grant());
        },
      };
      queue.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private enqueueWriter(
    signal: AbortSignal,
    waitBudgets: readonly (WaitBudget | undefined)[] | undefined,
    blockInterrupts: boolean,
  ): Promise<() => void> {
    let releaseWait: (() => void) | undefined;
    if (waitBudgets?.length) {
      try {
        releaseWait = reserveWaitBudgets(waitBudgets);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return new Promise<() => void>((resolve, reject) => {
      const doneWaiting = () => {
        releaseWait?.();
        releaseWait = undefined;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const index = this.waitingWriters.indexOf(waiter);
        if (index >= 0) {
          this.waitingWriters.splice(index, 1);
          doneWaiting();
          this.drain();
          reject(abortReason(signal));
        } else {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const waiter = {
        blockInterrupts,
        wake: () => {
          doneWaiting();
          if (signal.aborted) {
            this.drain();
            reject(abortReason(signal));
            return;
          }
          this.writerActive = true;
          if (blockInterrupts) this.destroying = true;
          resolve(this.makeWriterRelease(blockInterrupts));
        },
      };
      this.waitingWriters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private makeReaderRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeReaders--;
      this.drain();
    };
  }

  private makeInterruptRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeInterrupts--;
      this.drain();
    };
  }

  private makeWriterRelease(wasDestroying: boolean): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.writerActive = false;
      if (wasDestroying) this.destroying = false;
      this.drain();
    };
  }

  private drain(): void {
    if (this.destroying) return;
    if (
      !this.writerActive &&
      this.activeReaders === 0 &&
      this.waitingWriters.length > 0 &&
      this.waitingWriters[0]!.blockInterrupts &&
      this.activeInterrupts === 0
    ) {
      this.waitingWriters.shift()!.wake();
      return;
    }
    while (this.waitingInterrupts.length > 0 && this.canInterruptEnter()) {
      this.waitingInterrupts.shift()!.wake();
    }
    if (this.writerActive) return;
    if (this.activeReaders === 0 && this.waitingWriters.length > 0) {
      const next = this.waitingWriters[0]!;
      if (!next.blockInterrupts || this.activeInterrupts === 0) {
        this.waitingWriters.shift()!.wake();
        return;
      }
      return;
    }
    if (this.waitingWriters.length === 0) {
      while (this.waitingReaders.length > 0) {
        this.waitingReaders.shift()!.wake();
      }
    }
  }
}

interface PermitWaiter {
  grant: (release: () => void) => void;
}

/** FIFO bounded concurrency gate for `maxConcurrentTabs`. */
class ConcurrencyGate {
  private activeCount = 0;
  private waiters: PermitWaiter[] = [];
  readonly limit: number;

  constructor(limit = DEFAULT_MAX_CONCURRENT_TABS) {
    this.limit = positiveInt(limit, 'maxConcurrentTabs');
  }

  get active(): number {
    return this.activeCount;
  }

  acquire(
    signal: AbortSignal,
    waitBudgets?: readonly (WaitBudget | undefined)[],
  ): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    if (this.activeCount < this.limit) {
      this.activeCount++;
      return Promise.resolve(this.makeRelease());
    }
    let releaseWait: (() => void) | undefined;
    if (waitBudgets?.length) {
      try {
        releaseWait = reserveWaitBudgets(waitBudgets);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return new Promise<() => void>((resolve, reject) => {
      const doneWaiting = () => {
        releaseWait?.();
        releaseWait = undefined;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
          doneWaiting();
          reject(abortReason(signal));
        } else {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const waiter: PermitWaiter = {
        grant: (release) => {
          doneWaiting();
          if (signal.aborted) {
            release();
            reject(abortReason(signal));
            return;
          }
          resolve(release);
        },
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.grant(this.makeRelease());
      } else {
        this.activeCount--;
      }
    };
  }
}

/**
 * Runs `task(op)` while decoupling caller settlement from post-return cleanup holds.
 * `result` settles as soon as `task` resolves or rejects; `onAllReleased` runs only after
 * every promise passed to `op.hold()` has settled.
 */
export function runWithOperationHold<T, H extends OperationHandle = OperationHandle>(
  createHandle: (baseHold: (work: Promise<unknown>) => void) => H,
  task: (op: H) => Promise<T>,
  onAllReleased: () => void,
): { result: Promise<T>; done: Promise<void> } {
  const holds = new Set<Promise<void>>();
  const baseHold = (work: Promise<unknown>) => {
    const settled = work.then(
      () => {},
      () => {},
    );
    holds.add(settled);
    void settled.then(() => holds.delete(settled));
  };
  const op = createHandle(baseHold);
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const result = new Promise<T>((resolve, reject) => {
    void (async () => task(op))()
      .then(resolve, reject)
      .finally(async () => {
        try {
          while (holds.size) await Promise.all([...holds]);
        } finally {
          onAllReleased();
          resolveDone();
        }
      });
  });
  return { result, done };
}

export interface BrowserSchedulerOptions {
  maxConcurrentTabs?: number;
  queueLimit?: number;
  onChange?: () => void;
}

export interface ScheduleCallOptions {
  /** Additional session-level wait budget charged alongside this browser's budget when waiting. */
  sessionWaitBudget?: WaitBudget;
  /** Skip queue-limit checks (reserved for lifecycle teardown / close paths). */
  bypassLimit?: boolean;
  /** Invoked once locks are acquired and task execution begins (before `task` runs). */
  onStart?: () => void;
  /** Invoked after task and all operation-level holds have finished and locks are released. */
  onDone?: () => void;
}

/**
 * Browser-scoped concurrency scheduler implementing Levels 2-4 of the 5-level hierarchy:
 * - Level 2: Browser `LifecycleBarrier` (writer-preferring + interrupt bypass)
 * - Level 3: Per-targetId `OperationQueue` (exclusive FIFO + writer-preferring shared read lane, retired immediately on tab close)
 * - Level 4: Browser `ConcurrencyGate` (`maxConcurrentTabs`, acquired only at Level 3 head)
 */
export class BrowserScheduler {
  readonly maxConcurrentTabs: number;
  readonly queueLimit: number;
  private readonly lifecycle = new LifecycleBarrier();
  private readonly permits: ConcurrencyGate;
  private readonly waitBudget: WaitBudget;
  private tabQueues = new Map<string, OperationQueue>();
  private readonly onChange?: () => void;

  constructor(options: BrowserSchedulerOptions = {}) {
    this.maxConcurrentTabs = positiveInt(
      options.maxConcurrentTabs ?? DEFAULT_MAX_CONCURRENT_TABS,
      'maxConcurrentTabs',
    );
    this.queueLimit = positiveInt(options.queueLimit ?? 32, 'queueLimit');
    this.onChange = options.onChange;
    this.permits = new ConcurrencyGate(this.maxConcurrentTabs);
    this.waitBudget = new WaitBudget(this.queueLimit, this.onChange);
  }

  get activeTabs(): number {
    return this.permits.active;
  }

  get waiting(): number {
    return this.waitBudget.size;
  }

  get trackedTabQueues(): number {
    return this.tabQueues.size;
  }

  private getOrCreateTabQueue(targetId: string): OperationQueue {
    let queue = this.tabQueues.get(targetId);
    if (!queue || queue.retired) {
      queue = new OperationQueue(this.queueLimit);
      this.tabQueues.set(targetId, queue);
    }
    return queue;
  }

  private cleanupTabQueue(targetId: string, queue: OperationQueue): void {
    if (this.tabQueues.get(targetId) === queue && queue.size === 0) {
      this.tabQueues.delete(targetId);
    }
    this.onChange?.();
  }

  /** Keeps `targetId`'s Level-3 FIFO slot held until `work` settles without holding Level 1/2/4 locks. */
  holdTab(targetId: string, work: Promise<unknown>): void {
    const queue = this.getOrCreateTabQueue(targetId);
    queue.hold(work, () => this.cleanupTabQueue(targetId, queue));
  }

  /** Immediately rejects queued (not yet started) operations for a closed tab and drops its entry. */
  retireTab(targetId: string, reason: Error = new DisconnectedError('Tab closed')): void {
    const queue = this.tabQueues.get(targetId);
    if (!queue) return;
    this.tabQueues.delete(targetId);
    queue.retire(reason);
    this.onChange?.();
  }

  /** Rejects all queued operations across all tabs (used on browser disconnect/teardown). */
  retireAll(reason: Error = new DisconnectedError('Browser closed')): void {
    const queues = [...this.tabQueues.values()];
    this.tabQueues.clear();
    for (const queue of queues) queue.retire(reason);
    this.onChange?.();
  }

  /** Level 2 read -> Level 3 per-targetId FIFO -> Level 4 browser concurrency permit. */
  async runOnTab<T>(
    targetId: string,
    signal: AbortSignal,
    task: (op: OperationHandle) => Promise<T>,
    options: ScheduleCallOptions = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const budgets = options.bypassLimit ? undefined : [options.sessionWaitBudget, this.waitBudget];
    const releaseBrowserRead = await this.lifecycle.acquireRead(signal, {
      waitBudgets: budgets,
      bypassLimit: options.bypassLimit,
    });
    let releasedRead = false;
    const finishRead = () => {
      if (releasedRead) return;
      releasedRead = true;
      releaseBrowserRead();
    };
    const queue = this.getOrCreateTabQueue(targetId);
    let delegated = false;
    try {
      return await queue.run(
        signal,
        async () => {
          signal.throwIfAborted();
          const permitSignal = AbortSignal.any([signal, queue.retireSignal]);
          const releasePermit = await this.permits.acquire(permitSignal, budgets);
          let started = false;
          try {
            permitSignal.throwIfAborted();
            delegated = true;
            started = true;
            options.onStart?.();
            const { result, done } = runWithOperationHold(
              (hold) => ({ hold }),
              task,
              () => {
                releasePermit();
                finishRead();
                options.onDone?.();
              },
            );
            queue.hold(done);
            return await result;
          } catch (error) {
            if (!started) releasePermit();
            throw error;
          }
        },
        () => this.cleanupTabQueue(targetId, queue),
        {
          bypassLimit: true, // Global WaitBudget enforces the aggregate queueLimit across all tabs.
          onWait: budgets ? () => reserveWaitBudgets(budgets)! : undefined,
        },
      );
    } finally {
      if (!delegated) finishRead();
    }
  }

  /** Level 2 read -> Level 3 per-targetId shared (writer-preferring) -> Level 4 browser concurrency permit. */
  async runOnTabShared<T>(
    targetId: string,
    signal: AbortSignal,
    task: (op: OperationHandle) => Promise<T>,
    options: ScheduleCallOptions = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const budgets = options.bypassLimit ? undefined : [options.sessionWaitBudget, this.waitBudget];
    const releaseBrowserRead = await this.lifecycle.acquireRead(signal, {
      waitBudgets: budgets,
      bypassLimit: options.bypassLimit,
    });
    let releasedRead = false;
    const finishRead = () => {
      if (releasedRead) return;
      releasedRead = true;
      releaseBrowserRead();
    };
    const queue = this.getOrCreateTabQueue(targetId);
    let delegated = false;
    try {
      return await queue.runShared(
        signal,
        async (holdSlot) => {
          signal.throwIfAborted();
          const permitSignal = AbortSignal.any([signal, queue.retireSignal]);
          const releasePermit = await this.permits.acquire(permitSignal, budgets);
          let started = false;
          try {
            permitSignal.throwIfAborted();
            delegated = true;
            started = true;
            options.onStart?.();
            const { result, done } = runWithOperationHold(
              (hold) => ({ hold }),
              task,
              () => {
                releasePermit();
                finishRead();
                options.onDone?.();
              },
            );
            holdSlot(done);
            return await result;
          } catch (error) {
            if (!started) releasePermit();
            throw error;
          }
        },
        () => this.cleanupTabQueue(targetId, queue),
        {
          bypassLimit: true,
          onWait: budgets ? () => reserveWaitBudgets(budgets)! : undefined,
        },
      );
    } finally {
      if (!delegated) finishRead();
    }
  }

  /**
   * Level 2 read -> Level 4 browser concurrency permit (no pre-acquired Level 3).
   * Calling `op.claimNewTab(targetId)` synchronously reserves the new target's Level 3 FIFO slot
   * until this `open` operation (and its holds) settle, with zero reverse-locking.
   */
  async runOpen<T>(
    signal: AbortSignal,
    task: (op: OpenOperationHandle) => Promise<T>,
    options: ScheduleCallOptions = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const budgets = options.bypassLimit ? undefined : [options.sessionWaitBudget, this.waitBudget];
    const releaseBrowserRead = await this.lifecycle.acquireRead(signal, {
      waitBudgets: budgets,
      bypassLimit: options.bypassLimit,
    });
    let releasePermit: (() => void) | undefined;
    let delegated = false;
    try {
      releasePermit = await this.permits.acquire(signal, budgets);
      signal.throwIfAborted();
      let settled = false;
      let releaseClaim!: () => void;
      const claimDone = new Promise<void>((resolve) => {
        releaseClaim = resolve;
      });
      const permitHolds = new Set<Promise<void>>();
      let permitReleased = false;
      const releasePermitOnce = () => {
        if (permitReleased) return;
        permitReleased = true;
        releasePermit?.();
      };
      const holdPermit = (work: Promise<unknown>) => {
        const workSettled = work.then(
          () => {},
          () => {},
        );
        permitHolds.add(workSettled);
        void workSettled.then(() => permitHolds.delete(workSettled));
      };
      delegated = true;
      options.onStart?.();
      const { result } = runWithOperationHold<T, OpenOperationHandle>(
        (hold) => ({
          hold,
          claimNewTab: (targetId: string) => {
            if (settled) return false;
            const queue = this.getOrCreateTabQueue(targetId);
            return queue.claim(claimDone, () => this.cleanupTabQueue(targetId, queue));
          },
          holdPermit,
        }),
        task,
        () => {
          settled = true;
          releaseClaim();
          releaseBrowserRead();
          options.onDone?.();
          if (permitHolds.size === 0) {
            releasePermitOnce();
          } else {
            void (async () => {
              while (permitHolds.size) await Promise.all([...permitHolds]);
            })().finally(releasePermitOnce);
          }
        },
      );
      return await result;
    } finally {
      if (!delegated) {
        releasePermit?.();
        releaseBrowserRead();
      }
    }
  }

  /** Level 2 read-only lane (metadata queries like `browser_tabs` list; no Level 3 or 4). */
  async runRead<T>(
    signal: AbortSignal,
    task: (op: OperationHandle) => Promise<T>,
    options: ScheduleCallOptions = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const budgets = options.bypassLimit ? undefined : [options.sessionWaitBudget, this.waitBudget];
    const releaseBrowserRead = await this.lifecycle.acquireRead(signal, {
      waitBudgets: budgets,
      bypassLimit: options.bypassLimit,
    });
    options.onStart?.();
    const { result } = runWithOperationHold(
      (hold) => ({ hold }),
      task,
      () => {
        releaseBrowserRead();
        options.onDone?.();
      },
    );
    return result;
  }

  /**
   * Level 2 interrupt lane (bypasses Levels 3/4 and waiting destructive writers while active
   * readers exist; waits during active destruction or when a destructive writer is queued with
   * zero active readers).
   */
  async runInterrupt<T>(
    signal: AbortSignal,
    task: (op: OperationHandle) => Promise<T>,
    options: Pick<ScheduleCallOptions, 'onStart' | 'onDone'> = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const releaseInterrupt = await this.lifecycle.acquireInterrupt(signal);
    options.onStart?.();
    const { result } = runWithOperationHold(
      (hold) => ({ hold }),
      task,
      () => {
        releaseInterrupt();
        options.onDone?.();
      },
    );
    return result;
  }

  /** Level 2 exclusive browser lifecycle barrier (waits for all active readers/holds, blocks newcomers). */
  async runExclusive<T>(
    signal: AbortSignal,
    task: (op: OperationHandle) => Promise<T>,
    options: ScheduleCallOptions & { blockInterrupts?: boolean } = {},
  ): Promise<T> {
    signal.throwIfAborted();
    const budgets = options.bypassLimit ? undefined : [options.sessionWaitBudget, this.waitBudget];
    const releaseWrite = await this.lifecycle.acquireWrite(signal, {
      waitBudgets: budgets,
      bypassLimit: options.bypassLimit,
      blockInterrupts: options.blockInterrupts ?? true,
    });
    options.onStart?.();
    const { result } = runWithOperationHold(
      (hold) => ({ hold }),
      task,
      () => {
        releaseWrite();
        options.onDone?.();
      },
    );
    return result;
  }
}
