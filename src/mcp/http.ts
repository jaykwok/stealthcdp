import { randomUUID } from 'node:crypto';
import {
  createMcpHandler,
  isLegacyRequest,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type McpHttpHandler,
  type McpServer,
} from '@modelcontextprotocol/server';
import { createBrowserMcpServer, type BrowserMcpBinding } from './server.ts';
import { BrowserSessionManager, LeaseError, type BrowserSessionManagerOptions } from './manager.ts';
import { cancellableBody } from './body.ts';
import {
  MCP_COMPATIBLE_VERSIONS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
} from './protocol.ts';
import { serveFetch } from './serve.ts';
import { handoffResponse } from './handoff.ts';
import {
  isJsonContentType,
  jsonError,
  matchCredential,
  positiveMs,
  validateCredentials,
} from './auth.ts';
import { positiveInt, settleAll } from '../utils.ts';

export interface BrowserMcpHttpOptions {
  /** Local, explicitly provisioned bearer token -> trusted principal. Not clientInfo. */
  tokens: Record<string, string>;
  manager?: BrowserSessionManager;
  browser?: BrowserSessionManagerOptions;
  hostname?: '127.0.0.1' | '::1';
  port?: number;
  allowedOrigins?: string[];
  maxRequestBodySize?: number;
  maxRequestsPerLease?: number;
  /** Max concurrent stateful 2025-era MCP sessions per lease on `/mcp`; defaults to `16`. */
  maxSessionsPerLease?: number;
  /** Idle timeout in ms for stateful 2025-era MCP sessions; defaults to `300_000` (5 minutes). */
  sessionIdleMs?: number;
  /** Defaults to max(35s, operationTimeout + 5s). */
  requestTimeout?: number;
  /** Defaults to max(60s, operationTimeout + 10s). */
  streamTimeout?: number;
  /**
   * When false (default), `/mcp` requests without `Browser-Lease-Id` use the principal's `"default"`
   * lease. True requires the header on every request.
   */
  requireLeaseHeader?: boolean;
  responseMode?: 'auto' | 'json' | 'sse';
  onError?: (error: Error) => void;
}

export interface BrowserMcpHttpService {
  readonly manager: BrowserSessionManager;
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export interface BrowserMcpHttpServer extends BrowserMcpHttpService {
  readonly url: string;
}

interface LegacySession {
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  closing?: Promise<void>;
  active: number;
  lastUsed: number;
}

function createLegacySessionPool(
  binding: BrowserMcpBinding,
  options: {
    maxSessions: number;
    maxBody: number;
    idleMs: number;
    onerror: (error: Error) => void;
  },
) {
  const sessions = new Map<string, LegacySession>();
  const records = new Set<LegacySession>();
  const closing = new Set<Promise<void>>();
  let closed = false;
  const sweepExpired = () => {
    const now = Date.now();
    for (const record of records)
      if (!record.active && now - record.lastUsed >= options.idleMs)
        void closeRecord(record).catch(options.onerror);
  };
  const timer = setInterval(sweepExpired, Math.min(options.idleMs, 1000));
  timer.unref();

  async function closeRecord(record: LegacySession): Promise<void> {
    if (record.closing) return record.closing;
    records.delete(record);
    if (record.transport.sessionId) sessions.delete(record.transport.sessionId);
    record.closing = Promise.resolve().then(async () => {
      try {
        await record.server.close();
      } finally {
        await record.transport.close();
      }
    });
    closing.add(record.closing);
    void record.closing.finally(() => closing.delete(record.closing!)).catch(() => {});
    return record.closing;
  }

  function tracked(response: Response, record: LegacySession, ended?: () => void): Response {
    record.lastUsed = Date.now();
    if (!response.body) {
      ended?.();
      return response;
    }
    record.active++;
    const reader = response.body.getReader();
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        record.active--;
        record.lastUsed = Date.now();
        ended?.();
      }
    };
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (finished) return;
            if (next.done) {
              controller.close();
              finish();
            } else controller.enqueue(next.value);
          } catch (error) {
            if (!finished) {
              controller.error(error);
              finish();
            }
          }
        },
        async cancel(reason) {
          finish();
          await reader.cancel(reason).catch(() => {});
        },
      }),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    );
  }

  return {
    async fetch(request: Request, body: unknown, authInfo: AuthInfo): Promise<Response> {
      if (closed) return jsonError(503, 'Service stopping');
      const id = request.headers.get('mcp-session-id');
      const message = body as { method?: string } | undefined;
      let record = id ? sessions.get(id) : undefined;
      if (id && !record)
        return jsonError(404, 'Unknown MCP session for this authenticated browser lease');
      const isInit = !record;
      if (!record) {
        if (request.method !== 'POST' || message?.method !== 'initialize')
          return jsonError(400, 'Initialize an MCP session first or send MCP 2026-07-28 envelopes');
        const initMsg = body as {
          id?: unknown;
          params?: { protocolVersion?: unknown; _meta?: Record<string, unknown> };
        };
        const reqVersion = String(initMsg?.params?.protocolVersion ?? '');
        if (!(MCP_COMPATIBLE_VERSIONS as readonly string[]).includes(reqVersion)) {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: initMsg?.id ?? null,
              error: {
                code: -32022,
                message: `Unsupported MCP protocol version: ${reqVersion}`,
                data: { supported: [...MCP_SUPPORTED_VERSIONS], requested: reqVersion },
              },
            },
            { status: 400 },
          );
        }
        if (records.size >= options.maxSessions) sweepExpired();
        if (records.size >= options.maxSessions) return jsonError(429, 'MCP session limit reached');
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          maxRequestBodySize: options.maxBody,
          keepAliveMs: 15000,
          enableJsonResponse: false,
          supportedProtocolVersions: [...MCP_COMPATIBLE_VERSIONS],
          onsessioninitialized: (sessionId) => {
            sessions.set(sessionId, record!);
          },
        });
        transport.onclose = () => void closeRecord(record!).catch(options.onerror);
        transport.onerror = options.onerror;
        record = {
          server: createBrowserMcpServer({}, binding, '2025'),
          transport,
          active: 0,
          lastUsed: Date.now(),
        };
        records.add(record);
        try {
          await record.server.connect(transport);
        } catch (error) {
          await closeRecord(record);
          throw error;
        }
      }
      record.lastUsed = Date.now();
      record.active++;
      try {
        const response = await record.transport.handleRequest(request, {
          parsedBody: body,
          authInfo,
        });
        if (!isInit) return tracked(response, record);
        if (response.status >= 400) await closeRecord(record);
        const opened = record;
        return tracked(response, opened, () => {
          if (!opened.server.server.getNegotiatedProtocolVersion())
            void closeRecord(opened).catch(options.onerror);
        });
      } catch (error) {
        // Only tear down the session if initialization itself threw; post-init single-request
        // errors must not destroy an established session.
        if (isInit) await closeRecord(record);
        throw error;
      } finally {
        record.active--;
        record.lastUsed = Date.now();
      }
    },
    async close(): Promise<void> {
      closed = true;
      clearInterval(timer);
      await settleAll([...records].map(closeRecord));
      await settleAll([...closing]);
    },
  };
}

interface Endpoint {
  modern: McpHttpHandler;
  legacy: ReturnType<typeof createLegacySessionPool>;
  off: () => void;
  pending: number;
  origin?: string;
}

/** Loopback HTTP service serving both MCP `2026-07-28` and `2025-*` automatically on `/mcp`. */
export function createBrowserMcpHttpService(options: BrowserMcpHttpOptions): BrowserMcpHttpService {
  return httpService(options).service;
}

function httpService(options: BrowserMcpHttpOptions): {
  service: BrowserMcpHttpService;
  stop(): Promise<void>;
} {
  const credentials = validateCredentials(options.tokens);
  if (options.manager && options.browser) throw new TypeError('Choose manager or browser options');
  const maxBody = positiveInt(options.maxRequestBodySize ?? 256 * 1024, 'body size');
  const maxRequests = positiveInt(options.maxRequestsPerLease ?? 16, 'requests per lease');
  const maxSessions = positiveInt(options.maxSessionsPerLease ?? 16, 'sessions per lease');
  const sessionIdleMs = positiveMs(options.sessionIdleMs ?? 300_000, 'session idle time');
  if (options.requestTimeout !== undefined) positiveMs(options.requestTimeout, 'request timeout');
  if (options.streamTimeout !== undefined) positiveMs(options.streamTimeout, 'stream timeout');
  const manager = options.manager ?? new BrowserSessionManager(options.browser);
  const endpoints = new Map<string, Endpoint>();
  const lifetime = new AbortController();
  let closed = false,
    closing: Promise<void> | undefined;
  const operation = manager.limits.operationTimeout;
  const timeout = positiveMs(
    options.requestTimeout ?? Math.max(35000, operation + 5000),
    'request timeout',
  );
  const streamTimeout = positiveMs(
    options.streamTimeout ?? Math.max(60000, operation + 10000),
    'stream timeout',
  );
  const report = (error: unknown) => {
    try {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {}
  };
  const remove = async (id: string) => {
    const endpoint = endpoints.get(id);
    if (!endpoint) return;
    endpoints.delete(id);
    endpoint.off();
    try {
      await endpoint.modern.close();
    } finally {
      await endpoint.legacy.close();
    }
  };
  const offRetired = manager.retired.on((id) => {
    void remove(id).catch(report);
  });

  function endpointFor(principal: string, id: string): Endpoint {
    let endpoint = endpoints.get(id);
    if (endpoint) return endpoint;
    const session = manager.session(principal, id);
    const binding: BrowserMcpBinding = {
      manager,
      principal,
      leaseId: id,
      handoffOrigin: () => endpoints.get(id)?.origin,
    };
    const modernBinding: BrowserMcpBinding = {
      ...binding,
      skipResourceBroadcast: true,
      advertiseDualEra: true,
    };
    const modern = createMcpHandler(() => createBrowserMcpServer({}, modernBinding, 'modern'), {
      legacy: 'reject',
      responseMode: options.responseMode ?? 'auto',
      maxRequestBodySize: maxBody,
      maxSubscriptions: 4,
      keepAliveMs: 15000,
      onerror: report,
    });
    const legacy = createLegacySessionPool(binding, {
      maxSessions,
      maxBody,
      idleMs: sessionIdleMs,
      onerror: report,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = session.changes.on(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        modern.notify.resourceUpdated('browser://state');
        modern.notify.resourceUpdated('browser://events');
      }, 25);
    });
    endpoint = {
      modern,
      legacy,
      pending: 0,
      off: () => {
        off();
        if (timer) clearTimeout(timer);
      },
    };
    endpoints.set(id, endpoint);
    return endpoint;
  }

  const error = jsonError;

  function monitored(
    response: Response,
    done: () => void,
    abort: AbortController,
    ms: number | undefined,
    bufferLimit = 8 * 1024 * 1024,
  ): Response {
    if (!response.body) {
      done();
      return response;
    }
    const reader = response.body.getReader();
    let settled = false;
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    const finish = () => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        done();
      }
    };
    const timer =
      ms !== undefined
        ? setTimeout(() => {
            const reason = new Error('HTTP exchange deadline exceeded');
            abort.abort(reason);
            void reader.cancel(reason).catch(() => {});
            output?.error(reason);
            finish();
          }, ms)
        : undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
          void (async () => {
            try {
              while (!settled) {
                const { done: ended, value } = await reader.read();
                if (settled) break;
                if (ended) {
                  controller.close();
                  break;
                }
                if (value) {
                  if ((controller.desiredSize ?? 0) < value.byteLength)
                    throw new Error('HTTP response buffer limit exceeded');
                  controller.enqueue(value);
                }
              }
            } catch (cause) {
              abort.abort(cause);
              await reader.cancel(cause).catch(() => {});
              controller.error(cause);
            } finally {
              finish();
            }
          })();
        },
        async cancel(reason) {
          abort.abort(reason);
          await reader.cancel(reason).catch(() => {});
          finish();
        },
      },
      { highWaterMark: bufferLimit, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  function withLease(response: Response, leaseId: string): Response {
    const headers = new Headers(response.headers);
    headers.set('browser-lease-id', leaseId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const service: BrowserMcpHttpService = {
    manager,
    async fetch(original: Request): Promise<Response> {
      if (closed) return error(503, 'Service stopping');
      const url = new URL(original.url),
        host = original.headers.get('host') ?? url.host;
      if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || host !== url.host)
        return error(403, 'Host rejected');
      const origin = original.headers.get('origin');
      if (origin && ![url.origin, ...(options.allowedOrigins ?? [])].includes(origin))
        return error(403, 'Origin rejected');
      try {
        const viewer = await handoffResponse(original, url, manager.handoffs);
        if (viewer) return viewer;
      } catch (cause) {
        report(cause);
        return error(500, 'Handoff request failed');
      }
      const authorization = original.headers.get('authorization');
      const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
      const principal = matchCredential(credentials, token);
      if (!principal)
        return jsonError(401, 'Bearer authentication required', {
          'www-authenticate': 'Bearer realm="stealthcdp-local"',
        });
      if (original.headers.has('last-event-id'))
        return error(400, 'Stream resumption is unsupported; do not replay actions');
      let body: unknown;
      if (original.method === 'POST') {
        if (!isJsonContentType(original)) return error(415, 'Use application/json');
        try {
          const readController = new AbortController();
          const timer = setTimeout(
            () => readController.abort(new Error('Request body deadline exceeded')),
            timeout,
          );
          let read: Awaited<ReturnType<typeof readRequestBody>>;
          try {
            const bounded = new Request(original.url, {
              method: 'POST',
              headers: original.headers,
              body: cancellableBody(
                original.body,
                AbortSignal.any([original.signal, lifetime.signal, readController.signal]),
              ),
              signal: AbortSignal.any([original.signal, lifetime.signal, readController.signal]),
              duplex: 'half',
            } as RequestInit);
            read = await readRequestBody(bounded, maxBody);
          } finally {
            clearTimeout(timer);
          }
          if (read.tooLarge) return error(413, 'Request body too large');
          body = JSON.parse(read.text);
        } catch (cause) {
          if (!(cause instanceof SyntaxError))
            report(new Error('Reading a request body failed', { cause }));
          return error(400, 'Invalid JSON body');
        }
      }

      if (url.pathname === '/leases') {
        if (original.method === 'GET') return Response.json({ leases: manager.list(principal) });
        if (original.method !== 'POST') return error(405, 'Method not allowed');
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
          return error(400, 'Lease creation accepts an empty object');
        try {
          return Response.json(manager.create(principal), { status: 201 });
        } catch (cause) {
          if (cause instanceof LeaseError && cause.code === 'capacity')
            return error(429, 'Lease capacity reached');
          return error(503, 'Service unavailable');
        }
      }

      if (url.pathname.startsWith('/leases/')) {
        if (original.method !== 'DELETE') return error(405, 'Method not allowed');
        let released: Promise<void>;
        try {
          released = manager.release(principal, url.pathname.slice(8));
        } catch {
          return error(404, 'Unknown or unauthorized lease');
        }
        try {
          await released;
          return new Response(null, { status: 204 });
        } catch (cause) {
          report(new Error('Releasing a browser lease failed', { cause }));
          return error(500, 'Lease release failed');
        }
      }

      if (url.pathname !== '/mcp') return error(404, 'Unknown endpoint');

      const hasSessionHeader = original.headers.has('mcp-session-id');
      const legacy =
        hasSessionHeader ||
        (original.method === 'POST' &&
          (await isLegacyRequest(original, body, { maxRequestBodySize: maxBody }).catch(
            () => false,
          )));

      const versionHeader = original.headers.get('mcp-protocol-version');
      if (versionHeader && !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(versionHeader)) {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: (body as { id?: unknown })?.id ?? null,
            error: {
              code: -32022,
              message: `Unsupported MCP protocol version: ${versionHeader}`,
              data: { supported: [...MCP_SUPPORTED_VERSIONS], requested: versionHeader },
            },
          },
          { status: 400 },
        );
      }

      const requested = original.headers.get('browser-lease-id');
      if (!requested && options.requireLeaseHeader)
        return error(400, 'Browser-Lease-Id is required');
      let leaseId: string;
      let release: () => void;
      try {
        leaseId = manager.resolve(principal, requested ?? 'default', original.method === 'POST').id;
        release = manager.retain(principal, leaseId);
      } catch (cause) {
        if (!requested && original.method !== 'POST')
          return error(404, 'Unknown MCP session for this authenticated browser lease');
        if (cause instanceof LeaseError && cause.code === 'invalid')
          return error(400, 'Invalid Browser-Lease-Id or lease name');
        if (cause instanceof LeaseError && cause.code === 'capacity')
          return error(429, 'Lease capacity reached');
        return error(404, 'Unknown, unauthorized or expired browser lease');
      }

      if (!legacy && original.method !== 'POST') {
        release();
        return error(
          405,
          `Stateless MCP ${MCP_PROTOCOL_VERSION} supports POST; pass Mcp-Session-Id for 2025-era GET/DELETE`,
        );
      }

      const endpoint = endpointFor(principal, leaseId);
      endpoint.origin = url.origin;
      const isLongLivedSubscription =
        (legacy && original.method === 'GET') ||
        (body as { method?: string })?.method === 'subscriptions/listen';

      if (!isLongLivedSubscription && endpoint.pending >= maxRequests) {
        release();
        return error(429, 'Lease request limit reached');
      }
      if (!isLongLivedSubscription) endpoint.pending++;
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          if (!isLongLivedSubscription) endpoint.pending--;
          release();
        }
      };

      const abort = new AbortController();
      let streaming = false;
      const deadline = setTimeout(
        () => abort.abort(new Error('HTTP request deadline exceeded')),
        timeout,
      );
      const authInfo: AuthInfo = {
        token: '[verified-local-token]',
        clientId: principal,
        scopes: ['browser'],
      };

      try {
        const request = new Request(original.url, {
          method: original.method,
          headers: original.headers,
          signal: AbortSignal.any([original.signal, lifetime.signal, abort.signal]),
          ...(original.method === 'POST' ? { body: JSON.stringify(body) } : {}),
        });
        const response = legacy
          ? await endpoint.legacy.fetch(request, body, authInfo)
          : await endpoint.modern.fetch(request, { authInfo, parsedBody: body });
        clearTimeout(deadline);
        streaming = true;
        return withLease(
          monitored(
            response,
            done,
            abort,
            isLongLivedSubscription ? undefined : streamTimeout,
            isLongLivedSubscription ? 64 * 1024 : 8 * 1024 * 1024,
          ),
          leaseId,
        );
      } catch (cause) {
        report(cause);
        return error(500, 'MCP exchange failed');
      } finally {
        clearTimeout(deadline);
        if (!streaming) done();
      }
    },
    close() {
      return (closing ??= (async () => {
        try {
          await stop();
        } finally {
          await manager.close();
        }
      })());
    },
  };

  async function stop(): Promise<void> {
    closed = true;
    lifetime.abort(new Error('Service stopping'));
    offRetired();
    await settleAll([...endpoints.keys()].map(remove));
  }

  return { service, stop };
}

/** Loopback HTTP server. Closing the server also closes its manager unless caller owns it. */
export async function startBrowserMcpHttpServer(
  options: BrowserMcpHttpOptions,
): Promise<BrowserMcpHttpServer> {
  const hostname = options.hostname ?? '127.0.0.1';
  if (hostname !== '127.0.0.1' && hostname !== '::1')
    throw new TypeError('HTTP MCP server only binds to 127.0.0.1 or ::1');
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new RangeError('Invalid HTTP port');
  const { service, stop } = httpService(options);
  let server: Awaited<ReturnType<typeof serveFetch>>;
  try {
    server = await serveFetch({
      hostname,
      port,
      fetch: (req) => service.fetch(req),
    });
  } catch (error) {
    await stop();
    if (!options.manager) await service.manager.close();
    throw error;
  }
  const hostText = hostname === '::1' ? '[::1]' : hostname;
  return {
    url: `http://${hostText}:${server.port}`,
    manager: service.manager,
    fetch: (req) => service.fetch(req),
    async close() {
      try {
        await server.close();
      } finally {
        await service.close();
      }
    },
  };
}
