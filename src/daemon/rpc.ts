import type { Socket } from 'node:net';
import type { BrowserSessionManager } from '../mcp/manager.ts';
import type { DaemonConcurrencyStats, EffectiveRuntimeConfig } from '../runtime/config.ts';
import {
  createRuntimeDispatcher,
  type RuntimeDispatcher,
  type RuntimeOpOutcome,
  type RuntimeResourceList,
  type RuntimeToolSummary,
} from '../runtime/dispatcher.ts';
import { PACKAGE } from '../version.ts';

export type DaemonRpcRequest =
  | { id: number; method: 'op'; op: string; args?: Record<string, unknown> }
  | { id: number; method: 'list' }
  | { id: number; method: 'resources' }
  | { id: number; method: 'resource'; uri: string }
  | { id: number; method: 'status' };

export interface DaemonRpcCancel {
  cancel: number;
}

export interface DaemonRpcSuccess {
  id: number;
  ok: true;
  result: unknown;
}

export interface DaemonRpcFailure {
  id: number;
  ok: false;
  error: {
    name: string;
    message: string;
    code?: number;
    data?: unknown;
  };
}

export type DaemonRpcResponse = DaemonRpcSuccess | DaemonRpcFailure;

export interface DaemonRpcStatusPayload {
  pid: number;
  version: string;
  leaseId: string;
  config: EffectiveRuntimeConfig;
  stats: ReturnType<BrowserSessionManager['stats']>;
  concurrency: DaemonConcurrencyStats;
}

export interface DaemonRpcLimits {
  messages: number;
  output: number;
  requests: number;
  write: number;
}

export interface DaemonRpcHandle {
  close(): Promise<void>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Serves a lightweight, zero-MCP-handshake multiplexed NDJSON RPC session on an already
 * authenticated local socket bound to a `(principal, leaseId, connectionId)` scope.
 */
export async function serveDaemonRpcConnection(
  socket: Socket,
  options: {
    manager: BrowserSessionManager;
    principal: string;
    leaseId: string;
    connectionId: string;
    limits: DaemonRpcLimits;
    beforeResume?: () => void;
    onError?: (error: Error) => void;
  },
): Promise<DaemonRpcHandle> {
  const dispatcher: RuntimeDispatcher = await createRuntimeDispatcher({
    manager: options.manager,
    principal: options.principal,
    leaseId: options.leaseId,
    connectionId: options.connectionId,
  });

  const inFlight = new Map<number, AbortController>();
  let closed = false;
  let lineBuf = Buffer.alloc(0);
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const report = (err: unknown) => {
    options.onError?.(err instanceof Error ? err : new Error(String(err)));
  };

  const clearDrainWait = (): void => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    socket.off('drain', onDrain);
  };

  const onDrain = (): void => {
    clearDrainWait();
  };

  const armDrainTimer = (): void => {
    if (drainTimer !== undefined || closed || socket.destroyed) return;
    socket.once('drain', onDrain);
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      socket.off('drain', onDrain);
      fail(new Error('Daemon RPC write deadline exceeded'));
    }, options.limits.write);
  };

  const writeEncoded = (raw: string, bytes: number): void => {
    if (closed || socket.destroyed || !socket.writable) return;
    if (bytes + socket.writableLength > options.limits.output) {
      fail(new Error('Daemon RPC output buffer limit exceeded'));
      return;
    }
    if (!socket.write(raw)) {
      armDrainTimer();
    }
  };

  const writeFrame = (payload: DaemonRpcResponse): void => {
    if (closed || socket.destroyed || !socket.writable) return;
    const raw = JSON.stringify(payload) + '\n';
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > options.limits.output) {
      // Single-frame oversize: fail only this request with a bounded RangeError without
      // tearing down the shared connection (never recursing into writeFrame).
      const errRaw =
        JSON.stringify({
          id: payload.id,
          ok: false,
          error: {
            name: 'RangeError',
            message: `Daemon RPC response exceeds output limit (${options.limits.output} bytes)`,
          },
        } satisfies DaemonRpcFailure) + '\n';
      const errBytes = Buffer.byteLength(errRaw, 'utf8');
      if (errBytes > options.limits.output) {
        fail(new Error('Daemon RPC output buffer limit exceeded'));
        return;
      }
      writeEncoded(errRaw, errBytes);
      return;
    }
    writeEncoded(raw, bytes);
  };

  const fail = (error: Error): void => {
    report(error);
    void close();
  };

  const handleMessage = (parsed: unknown): void => {
    if (!isPlainRecord(parsed)) {
      fail(new Error('Invalid daemon RPC frame'));
      return;
    }
    if (typeof parsed.cancel === 'number' && Number.isSafeInteger(parsed.cancel)) {
      const controller = inFlight.get(parsed.cancel);
      controller?.abort(new Error('Request cancelled by client'));
      return;
    }
    const id = parsed.id;
    const method = parsed.method;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof method !== 'string') {
      fail(new Error('Invalid daemon RPC request id or method'));
      return;
    }
    if (inFlight.has(id) || inFlight.size >= options.limits.requests) {
      fail(new Error('Daemon RPC request limit or duplicate request id'));
      return;
    }

    const controller = new AbortController();
    inFlight.set(id, controller);

    void (async () => {
      try {
        let result: unknown;
        if (method === 'op') {
          if (typeof parsed.op !== 'string' || !parsed.op.trim()) {
            throw new TypeError('Daemon RPC "op" requires a non-empty operation name');
          }
          const args = parsed.args === undefined ? {} : parsed.args;
          if (!isPlainRecord(args)) {
            throw new TypeError('Daemon RPC "args" must be a JSON object');
          }
          const outcome: RuntimeOpOutcome = await dispatcher.call(
            parsed.op,
            args,
            controller.signal,
          );
          result = outcome;
        } else if (method === 'list') {
          const tools: RuntimeToolSummary[] = await dispatcher.listTools(controller.signal);
          result = { tools };
        } else if (method === 'resources') {
          const listed: RuntimeResourceList = await dispatcher.listResources(controller.signal);
          result = listed;
        } else if (method === 'resource') {
          if (typeof parsed.uri !== 'string' || !parsed.uri.trim()) {
            throw new TypeError('Daemon RPC "resource" requires a non-empty uri');
          }
          result = await dispatcher.readResource(parsed.uri, controller.signal);
        } else if (method === 'status') {
          const stats = options.manager.stats();
          const status: DaemonRpcStatusPayload = {
            pid: process.pid,
            version: PACKAGE.version,
            leaseId: options.leaseId,
            config: options.manager.effectiveConfig,
            stats,
            concurrency: stats.concurrency,
          };
          result = status;
        } else {
          throw new TypeError(`Unknown daemon RPC method: ${method}`);
        }
        writeFrame({ id, ok: true, result });
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const code =
          typeof (err as { code?: unknown } | null)?.code === 'number'
            ? (err as { code: number }).code
            : undefined;
        writeFrame({
          id,
          ok: false,
          error: {
            name: errorObj.name,
            message: errorObj.message,
            ...(code !== undefined ? { code } : {}),
          },
        });
      } finally {
        inFlight.delete(id);
      }
    })();
  };

  const onData = (chunk: Buffer): void => {
    if (closed) return;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) {
        const tail = chunk.subarray(start);
        if (lineBuf.length + tail.length > options.limits.messages) {
          fail(new Error('Daemon RPC request frame exceeds maximum size'));
          return;
        }
        if (tail.length > 0)
          lineBuf = lineBuf.length ? Buffer.concat([lineBuf, tail]) : Buffer.from(tail);
        return;
      }
      const part = chunk.subarray(start, nl);
      if (lineBuf.length + part.length > options.limits.messages) {
        fail(new Error('Daemon RPC request frame exceeds maximum size'));
        return;
      }
      const full = lineBuf.length ? Buffer.concat([lineBuf, part]) : part;
      lineBuf = Buffer.alloc(0);
      start = nl + 1;
      const text = full.toString('utf8').trim();
      if (!text) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        fail(new Error('Invalid JSON in daemon RPC frame'));
        return;
      }
      handleMessage(parsed);
      if (closed) return;
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearDrainWait();
    socket.off('data', onData);
    for (const controller of inFlight.values()) {
      controller.abort(new Error('Daemon RPC connection closed'));
    }
    inFlight.clear();
    lineBuf = Buffer.alloc(0);
    await dispatcher.close().catch(() => {});
    if (!socket.destroyed) socket.destroy();
  };

  options.beforeResume?.();
  if (socket.destroyed) {
    await close();
    return { close };
  }
  socket.on('data', onData);
  socket.once('close', () => {
    void close();
  });
  socket.resume();

  return { close };
}
