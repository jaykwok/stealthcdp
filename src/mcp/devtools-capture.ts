import type { Protocol } from 'devtools-protocol';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import { ProtocolError } from '../errors.ts';
import { releaseRemoteObjects } from '../page/runtime.ts';
import { budget, type WaitOptions } from '../utils.ts';

export interface NetworkEntry {
  requestId: string;
  time: number;
  method?: string;
  url: string;
  status: number;
  type: string;
  mimeType: string;
  fromCache: boolean;
  durationMs?: number;
  failed?: boolean;
  errorText?: string;
  canceled?: boolean;
}

export interface NetworkReadOptions {
  filter?: string;
  onlyErrors?: boolean;
  resourceTypes?: readonly string[];
  limit: number;
}

export type NetworkBodyResult =
  | {
      requestId: string;
      available: true;
      mimeType: string;
      body: string;
      truncated: boolean;
      totalBytes: number;
    }
  | {
      requestId: string;
      available: false;
      reason: 'request-failed' | 'binary-content' | 'evicted';
      mimeType?: string;
      errorText?: string;
    };

export type ConsoleLevel = 'verbose' | 'info' | 'warning' | 'error';

export interface ConsoleEntry {
  time: number;
  source: 'log' | 'console' | 'exception';
  level: ConsoleLevel;
  text: string;
  url?: string;
  lineNumber?: number;
  origin?: string;
}

export interface ConsoleReadOptions {
  levels?: readonly ConsoleLevel[];
  onlyErrors?: boolean;
  filter?: string;
  limit: number;
}

interface ConsoleSubscription {
  ready: Promise<unknown>;
  off: () => void;
}

interface ConsoleCapture {
  entries: ConsoleEntry[];
  runtimeEnabled: boolean;
  offFrames?: () => void;
  logs: Map<Session, ConsoleSubscription>;
  runtimes: Map<Session, ConsoleSubscription>;
}

const DEFAULT_NETWORK_BODY_MAX_BYTES = 32 * 1024;
const HARD_NETWORK_BODY_MAX_BYTES = 128 * 1024;

function isTextMimeType(mimeType: string): boolean {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  if (!base) return true;
  if (base.startsWith('text/')) return true;
  if (base.endsWith('+json') || base.endsWith('+xml')) return true;
  return (
    base === 'application/json' ||
    base === 'application/javascript' ||
    base === 'application/x-javascript' ||
    base === 'application/ecmascript' ||
    base === 'application/xml' ||
    base === 'application/xhtml+xml' ||
    base === 'application/x-www-form-urlencoded' ||
    base === 'application/graphql'
  );
}

function isBodyEvictedError(error: unknown): boolean {
  return (
    error instanceof ProtocolError &&
    /No resource with given identifier|No data found for resource|Evicted|not found/i.test(
      error.protocolMessage,
    )
  );
}

function sliceUtf8(
  buffer: Buffer,
  maxBytes: number,
): { text: string; truncated: boolean; bytes: number } {
  if (buffer.length <= maxBytes)
    return { text: buffer.toString('utf8'), truncated: false, bytes: buffer.length };
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buffer[end - 1]!;
    const seqLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
    if (end - 1 + seqLen > maxBytes) end--;
  }
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true, bytes: end };
}

function mapLogLevel(level: string | undefined): ConsoleLevel {
  if (level === 'error' || level === 'assert') return 'error';
  if (level === 'warning' || level === 'warn') return 'warning';
  if (level === 'verbose' || level === 'debug' || level === 'trace') return 'verbose';
  return 'info';
}

function formatRemoteArg(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'string') return String(arg.value ?? '');
  if (arg.type === 'undefined') return 'undefined';
  if (arg.value !== undefined) {
    try {
      return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  return arg.description ?? arg.className ?? arg.type;
}

async function stopConsoleCapture(state: ConsoleCapture, wait: WaitOptions = {}) {
  state.offFrames?.();
  const logs = [...state.logs.keys()];
  for (const map of [state.logs, state.runtimes]) {
    for (const sub of map.values()) sub.off();
    map.clear();
  }
  await Promise.allSettled(
    logs
      .filter((s) => !s.closed)
      .map((s) => s.sendWith('Log.disable', { timeout: Math.min(1000, wait.timeout ?? 1000) })),
  );
}

/** Manages per-tab Network and Console/Log ring buffers for an MCP session. */
export class DevtoolsCaptureManager {
  private captures = new Map<
    string,
    {
      entries: NetworkEntry[];
      byRequestId: Map<string, { entry: NetworkEntry; session?: Session }>;
      offs: Array<() => void>;
      stopped: boolean;
      pending?: Promise<void>;
      release?: () => Promise<boolean>;
    }
  >();
  private pendingDisables = new Map<string, () => Promise<boolean>>();
  private consoles = new Map<string, ConsoleCapture>();
  private runtimeEnabledTabs = new Set<string>();
  private readonly options: {
    readOnly?: boolean;
    allowNetworkBody?: boolean | { maxBytes?: number };
    allowConsoleRuntime?: boolean;
  };

  constructor(options: {
    readOnly?: boolean;
    allowNetworkBody?: boolean | { maxBytes?: number };
    allowConsoleRuntime?: boolean;
  }) {
    this.options = options;
  }

  private async runRelease(
    rawTabId: string,
    tab: Tab | undefined,
    release: () => Promise<boolean>,
    retainIfDeferred = true,
  ): Promise<void> {
    try {
      const disabled = await release();
      if (disabled) {
        if (this.pendingDisables.get(rawTabId) === release) this.pendingDisables.delete(rawTabId);
      } else if (retainIfDeferred && !tab?.closed) {
        // Keep the idempotent release hook when teardown is deferred (e.g. an in-flight Network
        // config update) so a later stop/clear can retry if deferred teardown subsequently fails.
        this.pendingDisables.set(rawTabId, release);
      }
    } catch (error) {
      if (retainIfDeferred && !tab?.closed) {
        this.pendingDisables.set(rawTabId, release);
        tab?.reportError?.(error);
      } else if (this.pendingDisables.get(rawTabId) === release) {
        this.pendingDisables.delete(rawTabId);
      }
    }
  }

  onTabClosed(tabId: string): void {
    this.runtimeEnabledTabs.delete(tabId);
    this.pendingDisables.delete(tabId);
    const net = this.captures.get(tabId);
    if (net) {
      net.stopped = true;
      this.captures.delete(tabId);
      for (const off of net.offs) off();
      const rel = net.release;
      net.release = undefined;
      void rel?.().catch(() => {});
    }
    const capture = this.consoles.get(tabId);
    if (capture) void stopConsoleCapture(capture);
    this.consoles.delete(tabId);
  }

  async captureNetwork(tab: Tab, action: 'start' | 'stop' | 'clear'): Promise<boolean> {
    const rawTabId = tab.id;
    const existing = this.captures.get(rawTabId);
    if (action === 'clear') {
      if (existing) {
        existing.entries.length = 0;
        existing.byRequestId.clear();
      }
      return !!existing;
    }
    if (action === 'stop') {
      if (!existing) {
        const retry = this.pendingDisables.get(rawTabId);
        if (retry) await this.runRelease(rawTabId, tab, retry);
        return false;
      }
      existing.stopped = true;
      this.captures.delete(rawTabId);
      for (const off of existing.offs) off();
      if (existing.pending) await existing.pending.catch(() => {});
      if (existing.release) {
        const release = existing.release;
        existing.release = undefined;
        await this.runRelease(rawTabId, tab, release);
      }
      return false;
    }
    this.pendingDisables.delete(rawTabId);
    if (existing) {
      if (existing.pending) await existing.pending;
      return this.captures.get(rawTabId) === existing && !existing.stopped;
    }
    const entries: NetworkEntry[] = [];
    const byRequestId = new Map<string, { entry: NetworkEntry; session?: Session }>();
    const pushEntry = (entry: NetworkEntry, session?: Session) => {
      entries.push(entry);
      if (entry.requestId) byRequestId.set(entry.requestId, { entry, session });
      if (entries.length > 500) {
        const dropped = entries.shift();
        if (dropped?.requestId && byRequestId.get(dropped.requestId)?.entry === dropped)
          byRequestId.delete(dropped.requestId);
      }
    };
    const offs: Array<() => void> = [];
    offs.push(
      tab.network.responses.on(({ event, method, durationMs, session }) => {
        pushEntry(
          {
            requestId: event.requestId ?? '',
            time: Date.now(),
            ...(method ? { method } : {}),
            url: event.response.url.slice(0, 2000),
            status: event.response.status,
            type: event.type,
            mimeType: event.response.mimeType.slice(0, 200),
            fromCache: !!(event.response.fromDiskCache || event.response.fromServiceWorker),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
          session ?? tab.session,
        );
      }),
    );
    if (tab.network.failures?.on) {
      offs.push(
        tab.network.failures.on(({ event, url, method, durationMs, session }) => {
          pushEntry(
            {
              requestId: event.requestId ?? '',
              time: Date.now(),
              ...(method ? { method } : {}),
              url: (url ?? '').slice(0, 2000),
              status: 0,
              type: event.type,
              mimeType: '',
              fromCache: false,
              ...(durationMs !== undefined ? { durationMs } : {}),
              failed: true,
              errorText: (event.errorText ?? 'Failed').slice(0, 500),
              ...(event.canceled ? { canceled: true } : {}),
            },
            session,
          );
        }),
      );
    }
    const capture: {
      entries: NetworkEntry[];
      byRequestId: Map<string, { entry: NetworkEntry; session?: Session }>;
      offs: Array<() => void>;
      stopped: boolean;
      pending?: Promise<void>;
      release?: () => Promise<boolean>;
    } = { entries, byRequestId, offs, stopped: false };
    this.captures.set(rawTabId, capture);
    const acquired = tab.network.acquireCapture?.();
    if (acquired) capture.release = acquired.release;
    let startTask!: Promise<void>;
    startTask = (async () => {
      try {
        if (acquired) await acquired.ready;
        else await tab.network.enable();
        if (capture.stopped || this.captures.get(rawTabId) !== capture) {
          if (capture.release) {
            const rel = capture.release;
            capture.release = undefined;
            await this.runRelease(rawTabId, tab, rel);
          }
        }
      } catch (error) {
        if (this.captures.get(rawTabId) === capture) {
          this.captures.delete(rawTabId);
          for (const off of offs) off();
        }
        if (capture.release) {
          const rel = capture.release;
          capture.release = undefined;
          await this.runRelease(rawTabId, tab, rel);
        }
        throw error;
      } finally {
        if (capture.pending === startTask) capture.pending = undefined;
      }
    })();
    capture.pending = startTask;
    await startTask;
    return this.captures.get(rawTabId) === capture && !capture.stopped;
  }

  readNetwork(
    tab: Tab,
    filterOrOptions: string | NetworkReadOptions | undefined,
    limit = 50,
    canStartCapture = !this.options.readOnly,
  ) {
    const capture = this.captures.get(tab.id);
    if (!capture)
      throw new Error(
        canStartCapture
          ? 'Network capture is off; call browser_capture({ channel: "network", action: "start" })'
          : 'Network capture is off for this session',
      );
    const options: NetworkReadOptions =
      typeof filterOrOptions === 'object' && filterOrOptions !== null
        ? filterOrOptions
        : { filter: filterOrOptions, limit };
    const types = options.resourceTypes?.length
      ? new Set(options.resourceTypes.map((t) => t.toLowerCase()))
      : undefined;
    let entries = capture.entries;
    if (options.filter) entries = entries.filter((e) => e.url.includes(options.filter!));
    if (options.onlyErrors) entries = entries.filter((e) => e.failed === true || e.status >= 400);
    if (types) entries = entries.filter((e) => types.has(e.type.toLowerCase()));
    return {
      capturing: true,
      total: entries.length,
      entries: options.limit > 0 ? entries.slice(-options.limit) : [],
    };
  }

  async networkBody(
    tab: Tab,
    requestId: string,
    maxBytes?: number,
    wait: WaitOptions = {},
    canStartCapture = !this.options.readOnly,
  ): Promise<NetworkBodyResult> {
    if (this.options.readOnly)
      throw new Error('Reading network response bodies is disabled in read-only mode');
    const cfg = this.options.allowNetworkBody;
    if (!cfg)
      throw new Error(
        'Reading network response bodies is disabled; the host must enable allowNetworkBody',
      );
    const capture = this.captures.get(tab.id);
    if (!capture)
      throw new Error(
        canStartCapture
          ? 'Network capture is off; call browser_capture({ channel: "network", action: "start" })'
          : 'Network capture is off for this session',
      );
    const record = capture.byRequestId.get(requestId);
    if (!record) return { requestId, available: false, reason: 'evicted' };
    if (record.entry.failed)
      return {
        requestId,
        available: false,
        reason: 'request-failed',
        errorText: record.entry.errorText,
      };
    if (!isTextMimeType(record.entry.mimeType))
      return {
        requestId,
        available: false,
        reason: 'binary-content',
        mimeType: record.entry.mimeType,
      };
    const hostCap =
      typeof cfg === 'object' && cfg.maxBytes !== undefined
        ? Math.min(HARD_NETWORK_BODY_MAX_BYTES, cfg.maxBytes)
        : DEFAULT_NETWORK_BODY_MAX_BYTES;
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
      throw new RangeError('maxBytes must be a non-negative safe integer');
    const limitBytes = maxBytes !== undefined ? Math.min(hostCap, maxBytes) : hostCap;
    const targetSession = record.session ?? tab.session;
    let raw: Protocol.Network.GetResponseBodyResponse;
    try {
      raw = await targetSession.sendWith('Network.getResponseBody', wait, { requestId });
    } catch (error) {
      if (isBodyEvictedError(error))
        return {
          requestId,
          available: false,
          reason: 'evicted',
          mimeType: record.entry.mimeType,
        };
      throw error;
    }
    let totalBytes: number;
    let sliceBuf: Buffer;
    if (raw.base64Encoded) {
      const trimmed = raw.body.trim();
      const pad = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
      totalBytes = Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
      const maxBase64Chars = Math.min(
        trimmed.length,
        Math.ceil(Math.max(limitBytes + 16, 65_536) / 3) * 4,
      );
      sliceBuf = Buffer.from(trimmed.slice(0, maxBase64Chars), 'base64');
      if (sliceBuf.includes(0))
        return {
          requestId,
          available: false,
          reason: 'binary-content',
          mimeType: record.entry.mimeType,
        };
    } else {
      if (raw.body.slice(0, 65_536).includes('\0'))
        return {
          requestId,
          available: false,
          reason: 'binary-content',
          mimeType: record.entry.mimeType,
        };
      totalBytes = Buffer.byteLength(raw.body, 'utf8');
      const prefix =
        raw.body.length > limitBytes + 4 ? raw.body.slice(0, limitBytes + 4) : raw.body;
      sliceBuf = Buffer.from(prefix, 'utf8');
    }
    const { text, truncated: sliceTruncated, bytes: slicedBytes } = sliceUtf8(sliceBuf, limitBytes);
    const truncated = sliceTruncated || totalBytes > slicedBytes;
    return {
      requestId,
      available: true,
      mimeType: record.entry.mimeType,
      body: text,
      truncated,
      totalBytes,
    };
  }

  async consoleCapture(
    tab: Tab,
    action: 'start' | 'stop' | 'clear',
    options: { includeRuntime?: boolean } = {},
    wait: WaitOptions = {},
  ): Promise<{ capturing: boolean; runtimeEnabled: boolean }> {
    const rawTabId = tab.id;
    const existing = this.consoles.get(rawTabId);
    if (action !== 'start' && options.includeRuntime !== undefined) {
      throw new TypeError('includeRuntime is only supported for consoleCapture action="start"');
    }
    if (action === 'clear') {
      if (existing) existing.entries.length = 0;
      return { capturing: !!existing, runtimeEnabled: existing?.runtimeEnabled ?? false };
    }
    if (action === 'stop') {
      this.consoles.delete(rawTabId);
      if (existing) await stopConsoleCapture(existing, wait);
      return { capturing: false, runtimeEnabled: false };
    }
    const wantRuntime = options.includeRuntime === true;
    if (wantRuntime) {
      if (this.options.readOnly)
        throw new Error('JS console capture via Runtime.enable is disabled in read-only mode');
      if (!this.options.allowConsoleRuntime)
        throw new Error(
          'JS console.* capture requires Runtime.enable (irreversible for the tab lifetime); the host must enable allowConsoleRuntime',
        );
    }
    const stickyRuntime =
      this.runtimeEnabledTabs.has(rawTabId) &&
      !this.options.readOnly &&
      Boolean(this.options.allowConsoleRuntime);
    const enableRuntime = wantRuntime || stickyRuntime;
    const state: ConsoleCapture = existing ?? {
      entries: [],
      runtimeEnabled: stickyRuntime,
      logs: new Map(),
      runtimes: new Map(),
    };
    this.consoles.set(rawTabId, state);
    const push = (entry: ConsoleEntry) => {
      state.entries.push(entry);
      if (state.entries.length > 500) state.entries.shift();
    };
    const subscribe = (
      s: Session,
      domain: 'Log.enable' | 'Runtime.enable',
      sessionWait: WaitOptions,
      listen: () => () => void,
    ) => {
      const map = domain === 'Log.enable' ? state.logs : state.runtimes;
      const current = map.get(s);
      if (current) return current.ready;
      const removeListeners = listen();
      const offDisconnect = s.disconnected.on(() => {
        sub.off();
        map.delete(s);
      });
      const sub: ConsoleSubscription = {
        off: () => {
          removeListeners();
          offDisconnect();
        },
        ready: s.sendWith(domain, sessionWait).catch((error) => {
          if (map.get(s) === sub) {
            sub.off();
            map.delete(s);
            if (domain === 'Log.enable' && !s.closed && !(error instanceof ProtocolError))
              void s.sendWith('Log.disable', { timeout: 1000 }).catch(() => {});
          }
          throw error;
        }),
      };
      map.set(s, sub);
      return sub.ready;
    };
    const attachSession = async (s: Session, sessionWait: WaitOptions) => {
      if (s.closed || this.consoles.get(rawTabId) !== state) return;
      await subscribe(s, 'Log.enable', sessionWait, () => {
        const offLog = s.on('Log.entryAdded', ({ entry }) => {
          releaseRemoteObjects(s, entry.args?.map((arg) => arg.objectId) ?? []);
          push({
            time: Math.round(entry.timestamp || Date.now()),
            source: 'log',
            level: mapLogLevel(entry.level),
            text: (entry.text ?? '').slice(0, 2000),
            ...(entry.url ? { url: entry.url.slice(0, 2000) } : {}),
            ...(entry.lineNumber !== undefined ? { lineNumber: entry.lineNumber } : {}),
            ...(entry.source ? { origin: entry.source } : {}),
          });
        });
        return offLog;
      });
      if (
        s.closed ||
        this.consoles.get(rawTabId) !== state ||
        !(enableRuntime || state.runtimeEnabled)
      )
        return;
      await subscribe(s, 'Runtime.enable', sessionWait, () => {
        const offConsole = s.on('Runtime.consoleAPICalled', (event) => {
          const text = event.args.map(formatRemoteArg).join(' ').slice(0, 2000);
          releaseRemoteObjects(
            s,
            event.args.map((a) => a.objectId),
          );
          const topFrame = event.stackTrace?.callFrames?.[0];
          push({
            time: Math.round(event.timestamp || Date.now()),
            source: 'console',
            level: mapLogLevel(event.type),
            text,
            ...(topFrame?.url ? { url: topFrame.url.slice(0, 2000) } : {}),
            ...(topFrame?.lineNumber !== undefined ? { lineNumber: topFrame.lineNumber } : {}),
            origin: event.type,
          });
        });
        const offException = s.on('Runtime.exceptionThrown', ({ timestamp, exceptionDetails }) => {
          const ex = exceptionDetails.exception;
          releaseRemoteObjects(s, [ex?.objectId]);
          const text = (
            ex?.description ??
            (ex?.value !== undefined
              ? `${exceptionDetails.text ? `${exceptionDetails.text}: ` : ''}${String(ex.value)}`
              : exceptionDetails.text) ??
            'Uncaught exception'
          ).slice(0, 2000);
          push({
            time: Math.round(timestamp || Date.now()),
            source: 'exception',
            level: 'error',
            text,
            ...(exceptionDetails.url ? { url: exceptionDetails.url.slice(0, 2000) } : {}),
            ...(exceptionDetails.lineNumber !== undefined
              ? { lineNumber: exceptionDetails.lineNumber }
              : {}),
            origin: 'exception',
          });
        });
        return () => {
          offConsole();
          offException();
        };
      });
      if (this.consoles.get(rawTabId) === state) {
        state.runtimeEnabled = true;
        this.runtimeEnabledTabs.add(rawTabId);
      }
    };
    if (!existing && tab.framesManager?.changes) {
      state.offFrames = tab.framesManager.changes.on(({ frame }) => {
        if (!frame.detached) void attachSession(frame.session, { timeout: 2000 }).catch(() => {});
      });
    }
    try {
      const sessions = tab.framesManager?.sessions?.size
        ? tab.framesManager.sessions
        : [tab.session];
      const step = budget(wait, 'Console capture');
      for (const s of sessions) await attachSession(s, step());
      return {
        capturing: this.consoles.get(rawTabId) === state,
        runtimeEnabled: state.runtimeEnabled,
      };
    } catch (error) {
      if (!existing && this.consoles.get(rawTabId) === state) {
        this.consoles.delete(rawTabId);
        await stopConsoleCapture(state);
      }
      throw error;
    }
  }

  consoleRead(tab: Tab, options: ConsoleReadOptions, canStartCapture = !this.options.readOnly) {
    const state = this.consoles.get(tab.id);
    if (!state)
      throw new Error(
        canStartCapture
          ? 'Console capture is off; call browser_capture({ channel: "console", action: "start" })'
          : 'Console capture is off for this session',
      );
    const levelSet = options.levels?.length ? new Set(options.levels) : undefined;
    const needle = options.filter?.toLowerCase();
    let entries = state.entries;
    if (options.onlyErrors) entries = entries.filter((e) => e.level === 'error');
    if (levelSet) entries = entries.filter((e) => levelSet.has(e.level));
    if (needle)
      entries = entries.filter(
        (e) =>
          e.text.toLowerCase().includes(needle) ||
          (e.url ? e.url.toLowerCase().includes(needle) : false),
      );
    return {
      capturing: true,
      runtimeEnabled: state.runtimeEnabled,
      total: entries.length,
      entries: options.limit > 0 ? entries.slice(-options.limit) : [],
    };
  }

  async clear(): Promise<void> {
    this.runtimeEnabledTabs.clear();
    const netCaptures = [...this.captures.entries()];
    this.captures.clear();
    for (const [, capture] of netCaptures) {
      capture.stopped = true;
      for (const off of capture.offs) off();
    }
    const retries = [...this.pendingDisables.entries()];
    this.pendingDisables.clear();
    const captures = [...this.consoles.values()];
    this.consoles.clear();
    await Promise.allSettled([
      ...netCaptures.map(async ([rawTabId, capture]) => {
        if (capture.pending) await capture.pending.catch(() => {});
        if (capture.release) {
          const release = capture.release;
          capture.release = undefined;
          await this.runRelease(rawTabId, undefined, release, false);
        }
      }),
      ...retries.map(([rawTabId, release]) => this.runRelease(rawTabId, undefined, release, false)),
      ...captures.map((state) => stopConsoleCapture(state)),
    ]);
  }
}
