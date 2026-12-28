import { randomUUID } from 'node:crypto';
import { checkedInputPolicy } from '../input/behavior.ts';
import { EventHub, positiveInt } from '../utils.ts';
import { resolveToolsetPolicy, type BrowserMcpOptions } from './policy.ts';
import { BrowserMcpSession } from './session.ts';
import { BrowserPool } from './pool.ts';
import { DEFAULT_MAX_CONCURRENT_TABS } from './scheduler.ts';
import { HandoffRegistry } from './handoff.ts';
import { LEASE_NAME_RE, positiveMs, UUID_RE } from './auth.ts';
import { summarizeEffectiveConfig, type EffectiveRuntimeConfig } from '../runtime/config.ts';

export interface BrowserSessionManagerOptions extends BrowserMcpOptions {
  maxLeases?: number;
  maxBrowsers?: number;
  contextsPerBrowser?: number;
  maxConcurrentTabs?: number;
  queueLimit?: number;
  operationTimeout?: number;
  leaseIdleMs?: number;
  browserIdleMs?: number;
  sweepIntervalMs?: number;
}
export interface BrowserLease {
  id: string;
  /** Client-chosen name for leases created through resolve(). */
  name?: string;
  principal: string;
  createdAt: number;
  lastUsed: number;
  active: number;
}
interface RecordLease extends BrowserLease {
  session: BrowserMcpSession;
  closing?: Promise<void>;
}
export class LeaseError extends Error {
  override name = 'LeaseError';
  readonly code: 'invalid' | 'capacity' | 'unknown';
  constructor(code: 'invalid' | 'capacity' | 'unknown', message: string) {
    super(message);
    this.code = code;
  }
}
/** Application lifetime state. Principal IDs must come from a trusted authenticator. */
export class BrowserSessionManager {
  private leases = new Map<string, RecordLease>();
  /** principal + "\n" + lease name -> lease id. */
  private names = new Map<string, string>();
  private pool: BrowserPool;
  private stopping = false;
  private closed = false;
  private closing?: Promise<void>;
  private timer: ReturnType<typeof setInterval>;
  private sweeping?: Promise<void>;
  readonly retired = new EventHub<string>();
  readonly handoffs = new HandoffRegistry();
  readonly limits;
  readonly options: BrowserSessionManagerOptions;
  readonly effectiveConfig: EffectiveRuntimeConfig;
  constructor(options: BrowserSessionManagerOptions = {}) {
    resolveToolsetPolicy(options);
    // An invalid policy fails here, not after each lease has opened a tab.
    this.options = options.inputPolicy
      ? { ...options, inputPolicy: checkedInputPolicy(options.inputPolicy) }
      : options;
    if (options.launch && options.connect) throw new TypeError('Choose launch or connect');
    if (options.defaultTimeout !== undefined) positiveMs(options.defaultTimeout, 'defaultTimeout');
    this.limits = {
      maxLeases: positiveInt(options.maxLeases ?? 16, 'maxLeases'),
      maxConcurrentTabs: positiveInt(
        options.maxConcurrentTabs ?? DEFAULT_MAX_CONCURRENT_TABS,
        'maxConcurrentTabs',
      ),
      queueLimit: positiveInt(options.queueLimit ?? 32, 'queueLimit'),
      operationTimeout: positiveMs(options.operationTimeout ?? 30000, 'operationTimeout'),
      leaseIdleMs: positiveMs(options.leaseIdleMs ?? 1_800_000, 'leaseIdleMs'),
      browserIdleMs: positiveMs(options.browserIdleMs ?? 30000, 'browserIdleMs'),
    };
    this.pool = new BrowserPool(
      options,
      positiveInt(options.maxBrowsers ?? 2, 'maxBrowsers'),
      positiveInt(options.contextsPerBrowser ?? 4, 'contextsPerBrowser'),
      this.limits.queueLimit,
      this.limits.maxConcurrentTabs,
    );
    this.effectiveConfig = summarizeEffectiveConfig(this.options, {
      ...this.limits,
      maxBrowsers: this.pool.maxBrowsers,
      contextsPerBrowser: this.pool.contextsPerBrowser,
    });
    this.timer = setInterval(
      () => {
        // Skip a tick while the previous sweep still waits on the pool.
        if (this.sweeping) return;
        this.sweeping = this.sweep()
          .catch(() => {})
          .finally(() => (this.sweeping = undefined));
      },
      positiveMs(options.sweepIntervalMs ?? 1000, 'sweepIntervalMs'),
    );
    this.timer.unref();
  }
  create(principal: string, name?: string): BrowserLease {
    if (!principal || principal.length > 200)
      throw new TypeError('Invalid authenticated principal');
    if (this.stopping) throw new Error('Session manager stopping');
    // A closing lease stays listed until its browser state is gone, but no longer counts.
    if ([...this.leases.values()].filter((l) => !l.closing).length >= this.limits.maxLeases)
      throw new LeaseError('capacity', 'Lease capacity reached');
    const id = randomUUID(),
      now = Date.now();
    const session = new BrowserMcpSession({
      ...this.options,
      acquire: (signal) => this.pool.acquire(signal),
      maxConcurrentTabs: this.limits.maxConcurrentTabs,
      queueLimit: this.limits.queueLimit,
      operationTimeout: this.limits.operationTimeout,
    });
    const lease: RecordLease = {
      id,
      name,
      principal,
      createdAt: now,
      lastUsed: now,
      active: 0,
      session,
    };
    this.leases.set(id, lease);
    return this.view(lease);
  }
  /**
   * Resolves a lease ID, or a client-chosen lease name scoped to the principal. Names are
   * created on first use and recreated after their lease expires; IDs are never created.
   */
  resolve(principal: string, idOrName: string, create = true): BrowserLease {
    if (UUID_RE.test(idOrName)) return this.view(this.checked(principal, idOrName));
    if (!LEASE_NAME_RE.test(idOrName)) throw new LeaseError('invalid', 'Invalid lease name');
    const key = `${principal}\n${idOrName}`;
    const existing = this.names.get(key);
    if (existing)
      try {
        return this.view(this.checked(principal, existing));
      } catch {
        this.names.delete(key);
        // Free the expired lease's capacity now rather than on the next sweep.
        const stale = this.leases.get(existing);
        if (stale && stale.principal === principal && !stale.active && !this.stopping)
          void this.retire(stale).catch(() => {});
      }
    if (!create) throw new LeaseError('unknown', 'Unknown, unauthorized or expired browser lease');
    const lease = this.create(principal, idOrName);
    this.names.set(key, lease.id);
    return lease;
  }
  private view({ id, name, principal, createdAt, lastUsed, active }: BrowserLease): BrowserLease {
    return { id, ...(name ? { name } : {}), principal, createdAt, lastUsed, active };
  }
  private checked(principal: string, id: string): RecordLease {
    const lease = this.leases.get(id);
    if (
      !lease ||
      lease.principal !== principal ||
      lease.closing ||
      this.stopping ||
      (!lease.active && Date.now() - lease.lastUsed >= this.limits.leaseIdleMs)
    )
      throw new LeaseError('unknown', 'Unknown, unauthorized or expired browser lease');
    return lease;
  }
  session(principal: string, id: string): BrowserMcpSession {
    return this.checked(principal, id).session;
  }
  retain(principal: string, id: string): () => void {
    const lease = this.checked(principal, id);
    lease.active++;
    lease.lastUsed = Date.now();
    let released = false;
    return () => {
      if (!released) {
        released = true;
        lease.active--;
        lease.lastUsed = Date.now();
      }
    };
  }
  async run<T>(principal: string, id: string, task: () => Promise<T>): Promise<T> {
    const release = this.retain(principal, id);
    try {
      return await task();
    } finally {
      release();
    }
  }
  list(principal: string) {
    return [...this.leases.values()]
      .filter((l) => l.principal === principal && !l.closing)
      .map((l) => ({ ...this.view(l), status: l.session.status() }));
  }
  private retire(lease: RecordLease): Promise<void> {
    return (lease.closing ??= (async () => {
      this.retired.emit(lease.id);
      const key = `${lease.principal}\n${lease.name}`;
      if (lease.name && this.names.get(key) === lease.id) this.names.delete(key);
      try {
        await lease.session.dispose();
      } finally {
        this.leases.delete(lease.id);
      }
    })());
  }
  release(principal: string, id: string): Promise<void> {
    return this.retire(this.checked(principal, id));
  }
  async sweep(): Promise<void> {
    this.handoffs.sweep();
    const expired = [...this.leases.values()].filter(
      (lease) => !lease.active && Date.now() - lease.lastUsed >= this.limits.leaseIdleMs,
    );
    await Promise.allSettled(expired.map((lease) => this.retire(lease)));
    await this.pool.reap(this.limits.browserIdleMs);
  }
  stats() {
    return { leases: this.leases.size, ...this.pool.stats() };
  }
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closing) return this.closing;
    this.stopping = true;
    clearInterval(this.timer);
    let task!: Promise<void>;
    task = (async () => {
      let retryable = false;
      try {
        const leaseResults = await Promise.allSettled(
          [...this.leases.values()].map((l) => this.retire(l)),
        );
        const [poolResult] = await Promise.allSettled([this.pool.close()]);
        this.retired.clear();
        this.handoffs.clear();
        const failedLease = leaseResults.find((result) => result.status === 'rejected');
        if (poolResult?.status === 'rejected') {
          retryable = true;
          throw failedLease ? failedLease.reason : poolResult.reason;
        }
        if (failedLease) throw failedLease.reason;
        this.closed = true;
      } finally {
        if (retryable && this.closing === task) {
          this.closing = undefined;
        }
      }
    })();
    this.closing = task;
    return task;
  }
}
