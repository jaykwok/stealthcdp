import type { Socket } from 'node:net';
import {
  DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
  isTransientBusyPipeEnoent,
  socketAuthExchange,
  WIN_BUSY_PIPE_RETRY_DELAYS_MS,
} from '../daemon/ipc.ts';
import type { DaemonRpcCancel, DaemonRpcRequest, DaemonRpcStatusPayload } from '../daemon/rpc.ts';
import type {
  RuntimeOpOutcome,
  RuntimeResourceList,
  RuntimeToolSummary,
} from '../runtime/dispatcher.ts';
import {
  isEffectiveRuntimeConfig,
  type DaemonConcurrencyStats,
  type EffectiveRuntimeConfig,
  type RuntimeConfigDiff,
} from '../runtime/config.ts';
import {
  daemonStatePath,
  ensureDaemonWithConfig,
  handleDaemonCommand,
  resolveCliConnection,
  type CliConnectionOverride,
  type DaemonEnsureResult,
} from '../cli/daemon.ts';
import type { FetchOpArgs } from '../runtime/fetch.ts';
import type { SaveArtifactOptions } from '../mcp/scripts.ts';
import { delay, MAX_TIMEOUT, positiveInt, positiveTimeout } from '../utils.ts';

export type {
  DaemonConcurrencyStats,
  DaemonEnsureResult,
  DaemonRpcStatusPayload,
  EffectiveRuntimeConfig,
  RuntimeConfigDiff,
  RuntimeOpOutcome,
  RuntimeResourceList,
  RuntimeToolSummary,
};

const CLIENT_TIMEOUT_GRACE_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const MAX_CLIENT_INBOUND_LINE_BYTES = 16 * 1024 * 1024;

/** Structured error thrown by `DaemonClient.call()` when a remote browser tool reports `isError: true`. */
export class ToolCallError extends Error {
  readonly tool: string;
  readonly structured?: Record<string, unknown>;
  readonly retryable?: boolean;
  readonly code?: number;

  constructor(
    tool: string,
    message: string,
    options?: {
      structured?: Record<string, unknown>;
      retryable?: boolean;
      code?: number;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'ToolCallError';
    this.tool = tool;
    this.structured = options?.structured;
    this.retryable = options?.retryable;
    this.code = options?.code;
  }
}

export interface ConnectDaemonOptions {
  /** Lease name or UUID (defaults to `'cli'`). */
  leaseId?: string;
  /** Explicit Unix socket / Windows named pipe path (bypasses `daemon.json` discovery). */
  socketPath?: string;
  /** Explicit bearer token (paired with `socketPath`). */
  token?: string;
  /** Environment variable name holding token when `socketPath` is set without `token`. */
  tokenEnv?: string;
  /** Handshake deadline in ms (default `5000`). */
  handshakeTimeout?: number;
  /** Max outbound JSON frame size in bytes (default `256 KiB`). */
  maxMessageSize?: number;
  /** Abort signal bounding initial connection/discovery. */
  signal?: AbortSignal;
}

export interface EnsureDaemonClientOptions extends Omit<
  ConnectDaemonOptions,
  'socketPath' | 'token' | 'tokenEnv'
> {
  /** Daemon server flags (e.g. `['--max-concurrent-tabs', '8', '--script-dir', './scripts']`). */
  flags?: readonly string[];
  /** When true, cleanly restarts a running daemon whose effective config differs from `flags`. */
  restartOnMismatch?: boolean;
}

export interface DaemonCallOptions {
  /**
   * Client-side RPC wait deadline in ms. When omitted, defaults to at least 60 s (or
   * `args.timeout + 15 s` when the tool accepts and receives `args.timeout`).
   * Does not modify `args`; pass tool-specific execution timeouts inside `args.timeout`.
   */
  timeout?: number;
  /** Cancels the in-flight RPC call and notifies the daemon to abort the operation. */
  signal?: AbortSignal;
}

export interface ClientSnapshotRoleRoot {
  role: string;
  name?: string;
  exact?: boolean;
}

export type ClientLocator =
  | { role: string; name?: string; exact?: boolean }
  | { css: string }
  | { text: string; exact?: boolean }
  | { xpath: string };

export interface ClientSnapshotOptions {
  mode?: 'interactive' | 'viewport' | 'full' | 'diff';
  frameId?: string;
  frame?: { name?: string; url?: string };
  root?: string | ClientSnapshotRoleRoot;
  rootCss?: string;
  since?: string;
  excludeDisabled?: boolean;
  excludeReadonly?: boolean;
  excludeOffscreen?: boolean;
  maxValueLength?: number;
  includeFrameList?: boolean;
  roles?: readonly string[];
  excludeRoles?: readonly string[];
  includeViewportChurn?: boolean;
  includeBoxes?: boolean;
  limit?: number;
  offset?: number;
  timeout?: number;
}

export interface ClientNavigateHistoryOptions {
  waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
  expect?: Record<string, unknown>;
  snapshot?: boolean | Record<string, unknown>;
  timeout?: number;
}

export interface ClientFindOptions {
  tabId?: string;
  frameId?: string;
  frame?: { name?: string; url?: string };
  allFrames?: boolean;
  visible?: boolean;
  enabled?: boolean;
  limit?: number;
  timeout?: number;
}

export interface ClientWaitOptions {
  tabId?: string;
  condition?: Record<string, unknown>;
  ms?: number;
  timeout?: number;
}

export interface ClientScreenshotOptions {
  tabId?: string;
  preset?: 'preview' | 'original';
  ref?: string;
  target?: ClientLocator;
  frameId?: string;
  frame?: { name?: string; url?: string };
  fullPage?: boolean;
  marks?: 'interactive' | 'all';
  includeFrames?: boolean;
  format?: 'png' | 'jpeg' | 'webp';
  quality?: number;
  scale?: number;
  maxWidth?: number;
  saveAs?: string;
  returnImage?: boolean;
  timeout?: number;
}

export interface ClientScreenshotResult {
  tabId: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: number;
  width?: number;
  height?: number;
  ref?: string;
  frameId?: string;
  marks?: ReadonlyArray<Record<string, unknown>>;
  truncated?: boolean;
  savedAs?: string;
  returnImage?: boolean;
  /** Base64-encoded image payload returned when `returnImage` is true (default). */
  image?: { data: string; mimeType: string };
  [k: string]: unknown;
}

export interface ClientDialogOptions {
  tabId?: string;
  promptText?: string;
  snapshot?: boolean | Record<string, unknown>;
  timeout?: number;
}

export interface ClientDownloadsOptions {
  action?: 'list' | 'wait' | 'get';
  tabId?: string;
  after?: number;
  filter?: string;
  id?: string;
  timeout?: number;
}

export interface OpenTabOptions {
  background?: boolean;
  tag?: string;
  uniqueTag?: boolean;
  expectedPreviousTabId?: string;
  expectedSessionId?: string;
  protected?: boolean;
  ephemeral?: 'connection';
  cloneSessionStorageFromTabId?: string;
  waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
  expect?: Record<string, unknown>;
  snapshot?: boolean | Record<string, unknown>;
  timeout?: number;
}

export interface TabMetaOptions {
  tag?: string | null;
  uniqueTag?: boolean;
  expectedPreviousTabId?: string;
  expectedSessionId?: string;
  protected?: boolean;
  timeout?: number;
}

export interface RunScriptOptions {
  tabId?: string;
  frameId?: string;
  frame?: { name?: string; url?: string };
  ref?: string;
  arg?: unknown;
  world?: 'isolated' | 'main';
  concurrency?: 'serial' | 'parallel';
  saveAs?: SaveArtifactOptions;
  snapshot?: boolean | Record<string, unknown>;
  timeout?: number;
}

export interface EvaluateOptions {
  tabId?: string;
  frameId?: string;
  frame?: { name?: string; url?: string };
  ref?: string;
  arg?: unknown;
  world?: 'isolated' | 'main';
  saveAs?: SaveArtifactOptions;
  snapshot?: boolean | Record<string, unknown>;
  timeout?: number;
}

export type FetchOptions = Omit<FetchOpArgs, 'url' | 'saveAs' | 'timeout'> & {
  timeout?: number;
};

export type FetchToFileOptions = Omit<
  FetchOpArgs,
  'url' | 'saveAs' | 'responseType' | 'timeout'
> & {
  timeout?: number;
};

export interface DaemonStatusInfo {
  running: boolean;
  unresponsive?: boolean;
  pid?: number;
  path?: string;
  statePath: string;
  version?: string;
  config?: EffectiveRuntimeConfig;
  concurrency?: DaemonConcurrencyStats;
}

type DaemonRpcPayload =
  | { method: 'op'; op: string; args?: Record<string, unknown> }
  | { method: 'list' }
  | { method: 'resources' }
  | { method: 'resource'; uri: string }
  | { method: 'status' };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/**
 * Persistent, multiplexed local IPC client for the StealthCDP daemon.
 *
 * Eliminates CLI child-process cold start (~150-200ms/call) and Windows `cmd.exe` escaping,
 * supports true multi-tab & shared-lane concurrency over a single socket, and automatically
 * triggers server-side cleanup of `ephemeral: "connection"` tabs on disconnect or process crash.
 */
export class DaemonClient {
  readonly path: string;
  readonly leaseId: string;
  readonly serverPid?: number;
  readonly version?: string;
  readonly config?: EffectiveRuntimeConfig;

  private readonly socket: Socket;
  private readonly maxMessageSize: number;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private lineBuf = Buffer.alloc(0);
  private closed = false;

  private constructor(
    socket: Socket,
    info: {
      path: string;
      leaseId: string;
      serverPid?: number;
      version?: string;
      config?: EffectiveRuntimeConfig;
      maxMessageSize: number;
    },
  ) {
    this.socket = socket;
    this.path = info.path;
    this.leaseId = info.leaseId;
    this.serverPid = info.serverPid;
    this.version = info.version;
    this.config = info.config;
    this.maxMessageSize = info.maxMessageSize;

    socket.on('data', this.onData);
    socket.once('close', this.onClose);
    socket.once('error', this.onError);
    socket.resume();
  }

  /** @internal Connects directly to an authenticated socket endpoint in `action: "rpc"` mode. */
  static async openConnection(options: {
    path: string;
    token: string;
    leaseId?: string;
    handshakeTimeout?: number;
    maxMessageSize?: number;
    signal?: AbortSignal;
  }): Promise<DaemonClient> {
    options.signal?.throwIfAborted();
    const handshakeTimeout = positiveInt(options.handshakeTimeout ?? 5000, 'handshakeTimeout');
    const maxMessageSize = positiveInt(
      options.maxMessageSize ?? DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
      'maxMessageSize',
    );
    let exchanged: { socket: Socket; reply: Record<string, unknown> | null } | undefined;
    for (let attempt = 0; attempt <= WIN_BUSY_PIPE_RETRY_DELAYS_MS.length; attempt++) {
      options.signal?.throwIfAborted();
      try {
        exchanged = await socketAuthExchange(
          options.path,
          {
            type: 'stealthcdp-auth',
            token: options.token,
            action: 'rpc',
            ...(options.leaseId !== undefined ? { leaseId: options.leaseId } : {}),
          },
          handshakeTimeout,
          undefined,
          undefined,
          options.signal,
        );
        break;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const waitMs = WIN_BUSY_PIPE_RETRY_DELAYS_MS[attempt];
        if (waitMs !== undefined && (await isTransientBusyPipeEnoent(options.path, error))) {
          await delay(waitMs, options.signal);
          continue;
        }
        throw error;
      }
    }
    const { socket, reply } = exchanged!;
    if (
      !reply ||
      reply.type !== 'stealthcdp-auth' ||
      reply.ok !== true ||
      reply.mode !== 'rpc' ||
      typeof reply.leaseId !== 'string'
    ) {
      socket.destroy();
      throw new Error(
        'Connected daemon does not support direct RPC (upgrade/restart daemon with "stealthcdp daemon stop")',
      );
    }
    if (options.signal?.aborted) {
      socket.destroy();
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Daemon client connection cancelled');
    }
    const serverPid =
      typeof reply.pid === 'number' && Number.isInteger(reply.pid) && reply.pid > 0
        ? reply.pid
        : undefined;
    const version = typeof reply.version === 'string' ? reply.version : undefined;
    const config = isEffectiveRuntimeConfig(reply.config) ? reply.config : undefined;
    return new DaemonClient(socket, {
      path: options.path,
      leaseId: reply.leaseId,
      ...(serverPid !== undefined ? { serverPid } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(config !== undefined ? { config } : {}),
      maxMessageSize,
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private onError = (err: Error): void => {
    this.failAll(err);
  };

  private onClose = (): void => {
    this.closed = true;
    this.failAll(new Error('Daemon client connection closed'));
  };

  private failAll(error: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error);
    }
  }

  private onData = (chunk: Buffer): void => {
    if (this.closed) return;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) {
        const tail = chunk.subarray(start);
        if (this.lineBuf.length + tail.length > MAX_CLIENT_INBOUND_LINE_BYTES) {
          this.socket.destroy(new Error('Daemon RPC response exceeded client buffer limit'));
          return;
        }
        if (tail.length > 0) {
          this.lineBuf = this.lineBuf.length
            ? Buffer.concat([this.lineBuf, tail])
            : Buffer.from(tail);
        }
        return;
      }
      const part = chunk.subarray(start, nl);
      if (this.lineBuf.length + part.length > MAX_CLIENT_INBOUND_LINE_BYTES) {
        this.socket.destroy(new Error('Daemon RPC response exceeded client buffer limit'));
        return;
      }
      const full = this.lineBuf.length ? Buffer.concat([this.lineBuf, part]) : part;
      this.lineBuf = Buffer.alloc(0);
      start = nl + 1;
      const text = full.toString('utf8').trim();
      if (!text) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.socket.destroy(new Error('Invalid JSON frame from daemon RPC server'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.socket.destroy(new Error('Invalid RPC frame shape from daemon RPC server'));
        return;
      }
      const frame = parsed as Record<string, unknown>;
      if (typeof frame.id !== 'number' || typeof frame.ok !== 'boolean') {
        this.socket.destroy(new Error('Invalid RPC frame shape from daemon RPC server'));
        return;
      }
      const entry = this.pending.get(frame.id);
      if (!entry) continue;
      this.pending.delete(frame.id);
      entry.cleanup();
      if (frame.ok) {
        entry.resolve(frame.result);
      } else {
        const rpcErr =
          frame.error && typeof frame.error === 'object'
            ? (frame.error as { message?: unknown; name?: unknown; code?: unknown })
            : undefined;
        const message =
          typeof rpcErr?.message === 'string' && rpcErr.message
            ? rpcErr.message
            : 'Daemon RPC request failed';
        const err = new Error(message);
        err.name = typeof rpcErr?.name === 'string' && rpcErr.name ? rpcErr.name : 'Error';
        if (typeof rpcErr?.code === 'number') {
          Object.assign(err, { code: rpcErr.code });
        }
        entry.reject(err);
      }
    }
  };

  private writeRaw(payload: DaemonRpcRequest | DaemonRpcCancel): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      throw new Error('Daemon client is closed');
    }
    const frame = JSON.stringify(payload) + '\n';
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > this.maxMessageSize) {
      const hint =
        'method' in payload && payload.method === 'op' && payload.op === 'browser_act'
          ? '; pass large text via uploadDir "textFile" (--text-file) instead of inline text'
          : '';
      throw new RangeError(
        `Daemon RPC request frame (${bytes} bytes) exceeds the ${this.maxMessageSize}-byte limit${hint}`,
      );
    }
    this.socket.write(frame);
  }

  private request<T>(
    payload: DaemonRpcPayload,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Daemon client is closed'));
    if (options.signal?.aborted) {
      return Promise.reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Request cancelled'),
      );
    }
    const id = this.nextId++;
    const timeoutMs = Math.min(MAX_TIMEOUT, options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sendCancel = () => {
        try {
          if (!this.closed && !this.socket.destroyed && this.socket.writable) {
            this.socket.write(JSON.stringify({ cancel: id }) + '\n');
          }
        } catch {}
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        sendCancel();
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error('Request cancelled'),
        );
      };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        sendCancel();
        reject(new Error(`Daemon RPC request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      options.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        cleanup,
      });

      try {
        this.writeRaw({ ...payload, id } as DaemonRpcRequest);
      } catch (writeErr) {
        if (this.pending.delete(id)) {
          cleanup();
          reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
        }
      }
    });
  }

  /** Invokes a daemon browser operation and returns the raw outcome (including `isError`). */
  async callRaw(
    op: string,
    args: Record<string, unknown> = {},
    options: DaemonCallOptions = {},
  ): Promise<RuntimeOpOutcome> {
    let rpcTimeout: number;
    if (options.timeout !== undefined) {
      rpcTimeout = positiveTimeout(options.timeout);
    } else {
      const effectiveToolTimeout =
        typeof args.timeout === 'number' && args.timeout > 0
          ? args.timeout
          : (this.config?.operationTimeout ?? 30_000);
      rpcTimeout = Math.max(DEFAULT_RPC_TIMEOUT_MS, effectiveToolTimeout + CLIENT_TIMEOUT_GRACE_MS);
    }
    return this.request<RuntimeOpOutcome>(
      { method: 'op', op, args },
      { timeoutMs: rpcTimeout, signal: options.signal },
    );
  }

  /**
   * Invokes a daemon browser operation and returns its structured result payload.
   * Throws `ToolCallError` when the tool reports `isError: true`.
   */
  async call<T = Record<string, unknown>>(
    op: string,
    args: Record<string, unknown> = {},
    options: DaemonCallOptions = {},
  ): Promise<T> {
    const outcome = await this.callRaw(op, args, options);
    if (outcome.isError) {
      const msg =
        (typeof outcome.data?.message === 'string' && outcome.data.message) ||
        outcome.text ||
        `Tool "${op}" failed`;
      throw new ToolCallError(op, msg, {
        structured: outcome.data,
        retryable:
          typeof outcome.data?.retryable === 'boolean' ? outcome.data.retryable : undefined,
      });
    }
    return (outcome.data ?? (outcome.text !== undefined ? { text: outcome.text } : {})) as T;
  }

  /** Lists available operations/tools exposed by the connected daemon. */
  async listTools(options: { signal?: AbortSignal } = {}): Promise<RuntimeToolSummary[]> {
    const res = await this.request<{ tools: RuntimeToolSummary[] }>(
      { method: 'list' },
      { signal: options.signal },
    );
    return res.tools;
  }

  /** Lists MCP-compatible resources/templates exposed by the connected daemon. */
  listResources(options: { signal?: AbortSignal } = {}): Promise<RuntimeResourceList> {
    return this.request<RuntimeResourceList>({ method: 'resources' }, { signal: options.signal });
  }

  /** Reads a browser resource URI (e.g. `browser://state`, `browser://tabs/t1/snapshot`). */
  readResource(
    uri: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ contents: ReadonlyArray<Record<string, unknown>> }> {
    return this.request<{ contents: ReadonlyArray<Record<string, unknown>> }>(
      { method: 'resource', uri },
      { signal: options.signal },
    );
  }

  /** Returns live daemon runtime status, effective config, and pool statistics. */
  status(options: { signal?: AbortSignal } = {}): Promise<DaemonRpcStatusPayload> {
    return this.request<DaemonRpcStatusPayload>({ method: 'status' }, { signal: options.signal });
  }

  // --- Ergonomic Typed Convenience Wrappers ---

  tabs(
    args: {
      filter?: string;
      tag?: string;
      onlyOwned?: boolean;
      onlyCurrentConnection?: boolean;
      verbose?: boolean;
    } = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<Record<string, unknown>>('browser_tabs', args, options);
  }

  tabMeta(tabId: string, args: TabMetaOptions, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>(
      'browser_navigate',
      { action: 'tab_meta', tabId, ...args },
      options,
    );
  }

  open(url?: string, args: OpenTabOptions = {}, options?: DaemonCallOptions) {
    return this.call<{ tabId: string; url: string; sessionId: string; [k: string]: unknown }>(
      'browser_navigate',
      {
        action: 'open',
        ...(url !== undefined ? { url } : {}),
        ...args,
      },
      options,
    );
  }

  goto(
    tabId: string,
    url: string,
    args: {
      waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
      reloadIfSameDocument?: boolean;
      expect?: Record<string, unknown>;
      snapshot?: boolean | Record<string, unknown>;
      timeout?: number;
    } = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<Record<string, unknown>>(
      'browser_navigate',
      { action: 'goto', tabId, url, ...args },
      options,
    );
  }

  back(tabId?: string, args: ClientNavigateHistoryOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>(
      'browser_navigate',
      { action: 'back', ...(tabId !== undefined ? { tabId } : {}), ...args },
      options,
    );
  }

  forward(tabId?: string, args: ClientNavigateHistoryOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>(
      'browser_navigate',
      { action: 'forward', ...(tabId !== undefined ? { tabId } : {}), ...args },
      options,
    );
  }

  reload(tabId?: string, args: ClientNavigateHistoryOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>(
      'browser_navigate',
      { action: 'reload', ...(tabId !== undefined ? { tabId } : {}), ...args },
      options,
    );
  }

  closeTab(
    tabId: string,
    args: {
      force?: boolean;
      expectedTag?: string;
      expectedSessionId?: string;
      onlyOwned?: boolean;
      timeout?: number;
    } = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<{ closed: string }>('browser_close_tab', { tabId, ...args }, options);
  }

  snapshot(tabId?: string, args: ClientSnapshotOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>(
      'browser_snapshot',
      { ...(tabId !== undefined ? { tabId } : {}), ...args },
      options,
    );
  }

  find(target: ClientLocator, args: ClientFindOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>('browser_find', { target, ...args }, options);
  }

  read(
    refs: readonly string[],
    args: { tabId?: string; timeout?: number } = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<Record<string, unknown>>(
      'browser_read',
      { refs: [...refs], ...args },
      options,
    );
  }

  wait(args: ClientWaitOptions, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>('browser_wait', { ...args }, options);
  }

  async screenshot(
    args: ClientScreenshotOptions = {},
    options?: DaemonCallOptions,
  ): Promise<ClientScreenshotResult> {
    const outcome = await this.callRaw('browser_screenshot', { ...args }, options);
    if (outcome.isError) {
      const msg =
        (typeof outcome.data?.message === 'string' && outcome.data.message) ||
        outcome.text ||
        'Tool "browser_screenshot" failed';
      throw new ToolCallError('browser_screenshot', msg, {
        structured: outcome.data,
        retryable:
          typeof outcome.data?.retryable === 'boolean' ? outcome.data.retryable : undefined,
      });
    }
    const base = (outcome.data ?? {}) as Record<string, unknown>;
    return {
      ...base,
      ...(outcome.image ? { image: outcome.image } : {}),
    } as ClientScreenshotResult;
  }

  dialog(accept: boolean, args: ClientDialogOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>('browser_dialog', { accept, ...args }, options);
  }

  downloads(args: ClientDownloadsOptions = {}, options?: DaemonCallOptions) {
    return this.call<Record<string, unknown>>('browser_downloads', { ...args }, options);
  }

  act(
    tabId: string | undefined,
    steps: ReadonlyArray<Record<string, unknown>>,
    args: {
      waitFor?: 'none' | 'auto' | 'settle' | 'load';
      expect?: Record<string, unknown>;
      snapshot?: boolean | Record<string, unknown>;
      timeout?: number;
    } = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<Record<string, unknown>>(
      'browser_act',
      { ...(tabId !== undefined ? { tabId } : {}), steps: [...steps], ...args },
      options,
    );
  }

  runScript<T = Record<string, unknown>>(
    scriptFile: string,
    args: RunScriptOptions = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<T>('browser_run_script', { scriptFile, ...args }, options);
  }

  evaluate<T = Record<string, unknown>>(
    script: string,
    args: EvaluateOptions = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<T>('browser_evaluate', { script, ...args }, options);
  }

  /**
   * Executes an authenticated `fetch()` on the shared per-tab read lane (concurrent with other
   * `fetch` / `fetchToFile` calls on the same `tabId`).
   */
  fetch<T = Record<string, unknown>>(
    url: string,
    args: FetchOptions = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<T>('browser_fetch', { url, ...args }, options);
  }

  /**
   * Streams an authenticated HTTP response directly into `downloadDir` on the shared per-tab
   * read lane without base64-buffering through the client.
   */
  fetchToFile(
    url: string,
    saveAs: Omit<SaveArtifactOptions, 'encoding'>,
    args: FetchToFileOptions = {},
    options?: DaemonCallOptions,
  ) {
    return this.call<{
      saved: true;
      tabId: string;
      ok: boolean;
      status: number;
      statusText: string;
      url: string;
      redirected: boolean;
      headers: Record<string, string>;
      contentDispositionFilename?: string;
      file: string;
      path: string;
      sizeBytes: number;
      sha256: string;
      mediaType: string;
    }>('browser_fetch', { url, saveAs, ...args }, options);
  }

  /** Closes the local IPC socket, triggering immediate server-side cleanup of connection-scoped ephemeral tabs. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.socket.off('data', this.onData);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
    this.failAll(new Error('Daemon client closed'));
    if (!this.socket.destroyed) {
      await new Promise<void>((resolve) => {
        this.socket.once('close', () => resolve());
        this.socket.end();
        this.socket.destroy();
      });
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Connects a persistent `DaemonClient` to the local daemon (or explicit `socketPath` + `token`). */
export async function connectDaemon(options: ConnectDaemonOptions = {}): Promise<DaemonClient> {
  options.signal?.throwIfAborted();
  if (options.token !== undefined && options.socketPath === undefined) {
    throw new TypeError('connectDaemon() option "token" requires "socketPath"');
  }
  if (options.token !== undefined && options.tokenEnv !== undefined) {
    throw new TypeError('Specify either connectDaemon() option "token" or "tokenEnv", not both');
  }
  const leaseId = options.leaseId ?? 'cli';
  let resolved: CliConnectionOverride;
  if (options.socketPath !== undefined && options.token !== undefined) {
    if (!options.socketPath.trim()) {
      throw new TypeError('connectDaemon() option "socketPath" must be non-empty');
    }
    if (!options.token.trim()) {
      throw new TypeError('connectDaemon() option "token" must be non-empty');
    }
    resolved = { path: options.socketPath, token: options.token, leaseId };
  } else {
    resolved = await resolveCliConnection(
      {
        leaseId,
        socketPath: options.socketPath,
        tokenEnv: options.tokenEnv ?? 'STEALTHCDP_MCP_TOKEN',
      },
      undefined,
      options.signal,
    );
  }
  return DaemonClient.openConnection({
    path: resolved.path,
    token: resolved.token,
    leaseId: resolved.leaseId ?? leaseId,
    handshakeTimeout: options.handshakeTimeout,
    maxMessageSize: options.maxMessageSize,
    signal: options.signal,
  });
}

/**
 * Idempotently ensures the local daemon matches `options.flags`, then connects a persistent
 * `DaemonClient`. Throws with the config diff attached if the running daemon mismatches and
 * `restartOnMismatch` is not enabled.
 */
export async function ensureDaemon(
  options: EnsureDaemonClientOptions = {},
): Promise<{ client: DaemonClient; daemon: DaemonEnsureResult }> {
  const raw = options as Record<string, unknown>;
  if (raw.socketPath !== undefined || raw.token !== undefined || raw.tokenEnv !== undefined) {
    throw new TypeError(
      'ensureDaemon() only manages the local state-file daemon and does not accept socketPath, token, or tokenEnv; use connectDaemon() for explicit endpoints',
    );
  }
  options.signal?.throwIfAborted();
  const { record, result } = await ensureDaemonWithConfig(options.flags ?? [], {
    restartOnMismatch: options.restartOnMismatch,
    signal: options.signal,
  });
  if (result.action === 'mismatch') {
    const keys = Object.keys(result.diff ?? {}).join(', ');
    const err = new Error(
      `Running stealthcdp daemon (pid ${result.pid}) config mismatch (${keys}); pass restartOnMismatch: true or stop the daemon first`,
    );
    Object.assign(err, { daemon: result, diff: result.diff });
    throw err;
  }
  const client = await DaemonClient.openConnection({
    path: record.path,
    token: record.token,
    leaseId: options.leaseId ?? 'cli',
    handshakeTimeout: options.handshakeTimeout,
    maxMessageSize: options.maxMessageSize,
    signal: options.signal,
  });
  return { client, daemon: result };
}

/** Inspects the current local daemon status and effective redacted config without opening a lease. */
export async function daemonStatus(): Promise<DaemonStatusInfo> {
  const out = await handleDaemonCommand(['status']);
  return (out.data as DaemonStatusInfo) ?? { running: false, statePath: daemonStatePath() };
}
