import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { StdioServerTransport, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import {
  isJSONRPCRequest,
  isJSONRPCResponse,
  isJSONRPCNotification,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/server';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../runtime/manager.ts';
import { createBrowserMcpServer } from './server.ts';
import { serveBrowserMcpDualEra } from './internal.ts';
import {
  DEFAULT_OPERATION_TIMEOUT_MS,
  matchCredential,
  positiveMs,
  resolveDerivedSocketWriteTimeout,
  validateCredentials,
} from '../runtime/auth.ts';
import { positiveInt } from '../utils.ts';
import { PACKAGE } from '../version.ts';
import {
  DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
  isOwnerOnlyRealDir,
  localPath,
  MAX_AUTH_REQUEST_LINE_BYTES,
  readAuthLine,
  socketAuthExchange,
} from '../daemon/ipc.ts';
import { serveDaemonRpcConnection, type DaemonRpcHandle } from '../daemon/rpc.ts';

export { DEFAULT_SOCKET_MAX_MESSAGE_BYTES };

/** Computes the exact UTF-8 NDJSON wire frame size (including trailing newline) for an MCP message. */
export function socketJsonRpcFrameBytes(message: JSONRPCMessage): number {
  return Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
}

export interface BrowserMcpSocketOptions {
  tokens: Record<string, string>;
  /** Absolute Unix socket in a private directory, or local \\.\pipe\stealthcdp-NAME. */
  path?: string;
  manager?: BrowserSessionManager;
  browser?: BrowserSessionManagerOptions;
  maxConnections?: number;
  maxRequestsPerConnection?: number;
  maxMessageSize?: number;
  maxOutputBufferSize?: number;
  handshakeTimeout?: number;
  writeTimeout?: number;
  onError?: (error: Error) => void;
  /** @internal Authenticated shutdown callback for local CLI daemon control. */
  onShutdown?: () => void;
}
export interface BrowserMcpSocketServer {
  readonly path: string;
  readonly manager: BrowserSessionManager;
  close(): Promise<void>;
}
export interface BrowserMcpSocketClientOptions {
  path: string;
  token: string;
  /** Omit to create a lease. Keep the returned leaseId to reconnect. */
  leaseId?: string;
  handshakeTimeout?: number;
  maxMessageSize?: number;
}

/** SDK byte framing plus bounded pending requests/output. No alternate MCP handshake. */
class SocketTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private wire: StdioServerTransport;
  private closed = false;
  private pending = new Set<string | number>();
  private inbox: JSONRPCMessage[] = [];
  private pumping = false;
  private socket: Socket;
  private limits: { messages: number; output: number; requests: number; write: number };
  constructor(
    socket: Socket,
    limits = {
      messages: DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
      output: 8 * 1024 * 1024,
      requests: 16,
      write: 60000,
    },
  ) {
    this.socket = socket;
    this.limits = limits;
    this.wire = new StdioServerTransport(socket, socket, { maxBufferSize: limits.messages });
    socket.on('error', () => {});
  }
  async start() {
    this.wire.onmessage = (message) => {
      if (isJSONRPCRequest(message)) {
        if (this.pending.has(message.id) || this.pending.size >= this.limits.requests)
          return this.fail(new Error('Socket request limit or duplicate request id'));
        this.pending.add(message.id);
      } else if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
        const id = message.params?.requestId;
        if (typeof id === 'string' || typeof id === 'number') this.pending.delete(id);
      }
      if (this.inbox.length >= 128)
        return this.fail(new Error('Socket incoming message queue limit exceeded'));
      this.inbox.push(message);
      this.pump();
    };
    this.wire.onerror = (error) => this.fail(error);
    this.wire.onclose = () => {
      void this.close();
    };
    await this.wire.start();
    this.socket.resume();
  }
  private pump() {
    if (this.pumping) return;
    this.pumping = true;
    const next = () => {
      if (this.closed || !this.inbox.length) {
        this.pumping = false;
        return;
      }
      this.onmessage?.(this.inbox.shift()!);
      // SDK notification handlers run asynchronously. Finish their microtasks
      // before delivering a coalesced response that retires progress handlers.
      setImmediate(next);
    };
    setImmediate(next);
  }
  private fail(error: Error) {
    this.onerror?.(error);
    void this.close();
  }
  async send(message: JSONRPCMessage) {
    if (this.closed || this.socket.destroyed || !this.socket.writable)
      throw new Error('Socket transport closed');
    const size = socketJsonRpcFrameBytes(message);
    if (size + this.socket.writableLength > this.limits.output) {
      this.fail(new Error('Socket output buffer limit exceeded'));
      throw new Error('Socket output buffer limit exceeded');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.wire.send(message),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Socket write deadline exceeded');
            this.fail(error);
            reject(error);
          }, this.limits.write);
        }),
      ]);
      if (isJSONRPCResponse(message) && message.id !== undefined) this.pending.delete(message.id);
    } finally {
      clearTimeout(timer);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    this.inbox.length = 0;
    await this.wire.close();
    if (!this.socket.destroyed) this.socket.destroy(new Error('Socket transport closed'));
    this.onclose?.();
  }
}

/** Foreground local IPC service. Closing the service also closes its manager. */
export async function startBrowserMcpSocketServer(
  options: BrowserMcpSocketOptions,
): Promise<BrowserMcpSocketServer> {
  const credentials = validateCredentials(options.tokens);
  if (options.manager && options.browser) throw new TypeError('Choose manager or browser options');
  const connectionLimit = positiveInt(options.maxConnections ?? 32, 'maxConnections');
  const handshakeTimeout = positiveMs(options.handshakeTimeout ?? 5000, 'handshakeTimeout');
  const messagesLimit = positiveInt(
    options.maxMessageSize ?? DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
    'maxMessageSize',
  );
  const outputLimit = positiveInt(
    options.maxOutputBufferSize ?? 8 * 1024 * 1024,
    'maxOutputBufferSize',
  );
  if (options.maxRequestsPerConnection !== undefined) {
    positiveInt(options.maxRequestsPerConnection, 'maxRequestsPerConnection');
  }
  if (options.writeTimeout !== undefined) positiveMs(options.writeTimeout, 'writeTimeout');
  const expectedOperationTimeout = options.manager
    ? options.manager.limits.operationTimeout
    : positiveMs(
        options.browser?.operationTimeout ?? DEFAULT_OPERATION_TIMEOUT_MS,
        'operationTimeout',
      );
  const writeTimeout = resolveDerivedSocketWriteTimeout(
    expectedOperationTimeout,
    options.writeTimeout,
  );
  // Everything that can be refused outright is, before a temporary directory or manager exists.
  let path =
    options.path ??
    (process.platform === 'win32' ? `\\\\.\\pipe\\stealthcdp-${randomUUID()}` : undefined);
  if (path) localPath(path);
  // macOS resolves tmpdir() through the /var -> /private/var symlink.
  const temporary = path ? undefined : await realpath(tmpdir());
  // As long as what mkdtemp will create.
  if (temporary) localPath(join(temporary, 'stealthcdp-mcp-000000', 'mcp.sock'));
  const manager = options.manager ?? new BrowserSessionManager(options.browser);
  const requestsLimit = positiveInt(
    options.maxRequestsPerConnection ??
      Math.max(64, manager.limits.queueLimit + manager.limits.maxConcurrentTabs),
    'maxRequestsPerConnection',
  );
  const limits = {
    messages: messagesLimit,
    output: outputLimit,
    requests: requestsLimit,
    write: writeTimeout,
  };
  let directory: string | undefined;
  const connections = new Map<
    Socket,
    {
      principal?: string;
      leaseId?: string;
      connectionId?: string;
      handle?: StdioServerHandle | DaemonRpcHandle;
      release?: () => void;
    }
  >();
  const cleanup = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const report = (error: unknown) => {
    try {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {}
  };
  const server = createServer((socket) => {
    socket.on('error', () => {});
    if (closing || connections.size >= connectionLimit) {
      socket.destroy();
      return;
    }
    const record: {
      principal?: string;
      leaseId?: string;
      connectionId?: string;
      handle?: StdioServerHandle | DaemonRpcHandle;
      release?: () => void;
    } = {};
    connections.set(socket, record);
    socket.once('close', () => {
      connections.delete(socket);
      const release = record.release;
      record.release = undefined;
      let reapTask: Promise<void> | undefined;
      if (record.principal && record.leaseId && record.connectionId) {
        try {
          reapTask = manager
            .session(record.principal, record.leaseId)
            .reapScope(record.connectionId);
        } catch {}
      }
      if (reapTask) {
        track(
          reapTask.finally(() => {
            release?.();
          }),
        );
      } else {
        release?.();
      }
      if (record.handle) track(record.handle.close());
    });
    track(
      (async () => {
        try {
          const auth = (await readAuthLine(
            socket,
            handshakeTimeout,
            MAX_AUTH_REQUEST_LINE_BYTES,
          )) as Record<string, unknown> | null;
          const isPing = auth !== null && auth.action === 'ping' && auth.leaseId === undefined;
          const isShutdown =
            auth !== null &&
            auth.action === 'shutdown' &&
            auth.leaseId === undefined &&
            typeof options.onShutdown === 'function';
          const isRpc = auth !== null && auth.action === 'rpc';
          const isControl = isPing || isShutdown;
          const allowedKeys = isControl
            ? ['type', 'token', 'action']
            : isRpc
              ? ['type', 'token', 'action', 'leaseId']
              : ['type', 'token', 'leaseId'];
          if (
            !auth ||
            auth.type !== 'stealthcdp-auth' ||
            typeof auth.token !== 'string' ||
            Object.keys(auth).some((k) => !allowedKeys.includes(k)) ||
            (!isControl &&
              auth.leaseId !== undefined &&
              (typeof auth.leaseId !== 'string' || auth.leaseId.length > 200))
          )
            throw new Error('Socket authentication failed');
          const principal = matchCredential(credentials, auth.token);
          if (!principal || closing || socket.destroyed)
            throw new Error('Socket authentication failed');
          if (isPing) {
            socket.end(
              JSON.stringify({
                type: 'stealthcdp-auth',
                ok: true,
                pid: process.pid,
                version: PACKAGE.version,
                config: manager.effectiveConfig,
                concurrency: manager.stats().concurrency,
              }) + '\n',
            );
            return;
          }
          if (isShutdown) {
            socket.end(
              JSON.stringify({ type: 'stealthcdp-auth', shutdown: true, pid: process.pid }) + '\n',
            );
            queueMicrotask(() => options.onShutdown?.());
            return;
          }
          const id = auth.leaseId as string | undefined;
          // A lease ID reconnects; a lease name is created on first use (see resolve()).
          record.principal = principal;
          record.leaseId =
            id !== undefined ? manager.resolve(principal, id).id : manager.create(principal).id;
          record.connectionId = randomUUID();
          record.release = manager.retain(principal, record.leaseId);
          if (isRpc) {
            const rpcHandle = await serveDaemonRpcConnection(socket, {
              manager,
              principal,
              leaseId: record.leaseId,
              connectionId: record.connectionId,
              limits,
              beforeResume: () => {
                if (closing || socket.destroyed) {
                  socket.destroy();
                  return;
                }
                socket.write(
                  JSON.stringify({
                    type: 'stealthcdp-auth',
                    ok: true,
                    mode: 'rpc',
                    leaseId: record.leaseId,
                    pid: process.pid,
                    version: PACKAGE.version,
                    config: manager.effectiveConfig,
                  }) + '\n',
                );
              },
              onError: report,
            });
            if (closing || socket.destroyed) {
              await rpcHandle.close();
              return;
            }
            record.handle = rpcHandle;
            return;
          }
          socket.write(
            JSON.stringify({
              type: 'stealthcdp-auth',
              leaseId: record.leaseId,
              pid: process.pid,
            }) + '\n',
          );
          const transport = new SocketTransport(socket, limits);
          record.handle = serveBrowserMcpDualEra(
            (era) =>
              createBrowserMcpServer(
                {},
                {
                  manager,
                  principal,
                  leaseId: record.leaseId!,
                  connectionId: record.connectionId,
                  advertiseDualEra: true,
                  compatibleSchemas: true,
                  transportAlreadyGated: true,
                },
                era,
              ),
            transport,
            report,
          );
        } catch (cause) {
          record.release?.();
          record.release = undefined;
          // Never reflect a credential or raw client input into diagnostics: no cause quotes them.
          report(new Error('Socket authentication failed or connection closed', { cause }));
          socket.destroy();
        }
      })(),
    );
  });
  function track(task: Promise<void>) {
    cleanup.add(task);
    void task.catch(report).finally(() => cleanup.delete(task));
  }
  const off = manager.retired.on((id) => {
    for (const [socket, record] of connections) if (record.leaseId === id) socket.destroy();
  });
  server.on('error', report);
  try {
    if (!path)
      path = join((directory = await mkdtemp(join(temporary!, 'stealthcdp-mcp-'))), 'mcp.sock');
    if (process.platform !== 'win32') {
      if (!(await isOwnerOnlyRealDir(dirname(path))))
        throw new Error('Unix socket parent must be a real, owner-only directory (0700)');
      try {
        await lstat(path);
        throw new Error('Socket path already exists; it will not be replaced');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const listening = once(server, 'listening');
    server.listen(path);
    await listening;
    if (process.platform !== 'win32') await chmod(path, 0o600);
  } catch (error) {
    off();
    if (server.listening) server.close();
    if (!options.manager) await manager.close();
    if (directory) await rmdir(directory).catch(() => {});
    throw error;
  }
  const ownedManager = options.manager ? undefined : manager;
  return {
    path: path!,
    manager,
    close() {
      return (closing ??= (async () => {
        try {
          off();
          const stopped = new Promise<void>((done) => server.close(() => done()));
          for (const [socket, record] of connections) {
            if (record.handle) track(record.handle.close());
            socket.destroy();
          }
          await stopped;
          await Promise.allSettled([...cleanup]);
          if (ownedManager) await ownedManager.close();
        } finally {
          if (directory) await rmdir(directory).catch(() => {});
        }
      })());
    },
  };
}

/** Custom IPC transport for an official MCP Client. No automatic reconnect/replay. */
export class BrowserMcpSocketClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  leaseId?: string;
  /** @internal Authenticated server PID reported during socket handshake, when available. */
  serverPid?: number;
  private wire?: SocketTransport;
  private socket?: Socket;
  private started = false;
  private closed = false;
  private options: BrowserMcpSocketClientOptions;
  private handshakeTimeout: number;
  private maxMessageSize: number;
  constructor(options: BrowserMcpSocketClientOptions) {
    this.options = options;
    localPath(options.path);
    this.handshakeTimeout = positiveMs(options.handshakeTimeout ?? 5000, 'handshakeTimeout');
    this.maxMessageSize = positiveInt(
      options.maxMessageSize ?? DEFAULT_SOCKET_MAX_MESSAGE_BYTES,
      'maxMessageSize',
    );
  }
  async start() {
    if (this.started || this.closed) throw new Error('Socket client already started or closed');
    this.started = true;
    const { socket, reply: auth } = await socketAuthExchange(
      this.options.path,
      {
        type: 'stealthcdp-auth',
        token: this.options.token,
        leaseId: this.options.leaseId,
      },
      this.handshakeTimeout,
      (created) => {
        this.socket = created;
      },
    );
    try {
      if (
        this.closed ||
        !auth ||
        auth.type !== 'stealthcdp-auth' ||
        typeof auth.leaseId !== 'string'
      )
        throw new Error('Socket authentication failed');
      this.leaseId = auth.leaseId;
      this.serverPid =
        typeof auth.pid === 'number' && Number.isInteger(auth.pid) && auth.pid > 0
          ? auth.pid
          : undefined;
      this.wire = new SocketTransport(socket, {
        messages: 8 * 1024 * 1024,
        output: this.maxMessageSize,
        requests: 256,
        write: 60000,
      });
      this.wire.onmessage = (message) => this.onmessage?.(message);
      this.wire.onerror = (error) => this.onerror?.(error);
      this.wire.onclose = () => this.onclose?.();
      await this.wire.start();
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
  async send(message: JSONRPCMessage) {
    if (!this.wire) throw new Error('Socket client not connected');
    const frameBytes = socketJsonRpcFrameBytes(message);
    if (frameBytes > this.maxMessageSize) {
      const method = 'method' in message ? message.method : undefined;
      const params =
        'params' in message && message.params && typeof message.params === 'object'
          ? (message.params as Record<string, unknown>)
          : undefined;
      const hint =
        method === 'tools/call' && params?.name === 'browser_act'
          ? '; pass large text via uploadDir "textFile" (--text-file) instead of inline text'
          : '';
      throw new RangeError(
        `Socket MCP request frame (${frameBytes} bytes) exceeds the ${this.maxMessageSize}-byte limit${hint}`,
      );
    }
    await this.wire.send(message);
  }
  async close() {
    this.closed = true;
    if (this.wire) await this.wire.close();
    else if (this.socket && !this.socket.destroyed)
      this.socket.destroy(new Error('Socket client closed'));
  }
}
