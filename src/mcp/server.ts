import {
  McpServer,
  ProtocolError as McpProtocolError,
  ResourceTemplate,
  type CallToolResult,
  type Transport,
} from '@modelcontextprotocol/server';
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from '@modelcontextprotocol/server/stdio';
import {
  MCP_PROTOCOL_VERSION,
  MCP_COMPATIBLE_VERSIONS,
  MCP_SUPPORTED_VERSIONS,
  GatedTransport,
  dualEraTransport,
  modernOnlyTransport,
  legacyOnlyTransport,
  type McpProtocolProfile,
} from './protocol.ts';
export {
  MCP_PROTOCOL_VERSION,
  MCP_COMPATIBLE_VERSIONS,
  MCP_SUPPORTED_VERSIONS,
  type McpProtocolProfile,
} from './protocol.ts';
import { z } from 'zod';
import { ToolExecution } from './execution.ts';
import {
  AGENT_MCP_TOOLS,
  BrowserMcpSession,
  resolveToolsetPolicy,
  type BrowserActionContext,
  type RunBrowserOptions,
  type RunScheduleOptions,
} from './session.ts';
export {
  AGENT_EXTENSION_TOOLS,
  AGENT_MCP_TOOLS,
  BROWSER_MCP_TOOLS,
  BROWSER_MCP_TOOLSETS,
  BrowserMcpSession,
  INSPECT_MCP_TOOLS,
  type AgentExtensionToolName,
  type AgentMcpToolName,
  type BrowserMcpToolName,
  type InspectMcpToolName,
} from './session.ts';
import { bounded } from '../utils.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from './manager.ts';
import type { RemoteHandoffOptions } from './handoff.ts';
import { registerHandoffTool } from './handoff-tool.ts';
import { toolError, type McpOpsContext } from './ops/index.ts';
export { toolError } from './ops/index.ts';
export type { SnapshotMode } from './snapshot/types.ts';
import {
  buildAgentMcpInstructions,
  registerAgentTools,
  resolveAgentToolNames,
  type AgentToolReqContext,
} from './agent-tools.ts';
import { PACKAGE } from '../version.ts';

export type {
  BrowserActionName,
  BrowserActionContext,
  BrowserMcpOptions,
  BrowserMcpToolset,
  BrowserMcpExtension,
  WaitFor,
  TabFrameInfo,
  TabLastInputSummary,
  TabInfo,
  TabMeta,
  TabActivityInfo,
  SessionStatus,
  SessionActivityStatus,
  SnapshotFilters,
  SnapshotOptions,
  SnapshotNode,
  SnapshotScroll,
  SnapshotLandmark,
  SnapshotDiff,
  Snapshot,
  Box,
  DownloadEntry,
  NetworkEntry,
  NetworkReadOptions,
  NetworkBodyResult,
  ConsoleLevel,
  ConsoleEntry,
  ConsoleReadOptions,
  ElementDescription,
  ObstructionDiagnostic,
  ReadRefItem,
  RoleQuery,
  RefMeta,
} from './session.ts';
export type { SavedArtifact, SaveArtifactOptions } from './scripts.ts';
export type { LegendEntry, MarkedScreenshotOptions } from './marks.ts';
export { ActionBlockedError } from '../errors.ts';
export { BrowserSessionManager, LeaseError } from './manager.ts';
export type { BrowserSessionManagerOptions, BrowserLease } from './manager.ts';
export type { RemoteHandoffAudit, RemoteHandoffOptions, HandoffEndReason } from './handoff.ts';

export interface BrowserMcpBinding {
  manager: BrowserSessionManager;
  principal: string;
  leaseId: string;
  /** Origin that serves handoff viewers; set by the HTTP service. */
  handoffOrigin?: () => string | undefined;
  /** Internal: skip per-server resource-update broadcast when the HTTP endpoint already broadcasts per lease. */
  skipResourceBroadcast?: boolean;
  /** Internal: advertise all dual-era versions in server/discover when hosted behind a dual-era endpoint. */
  advertiseDualEra?: boolean;
}

/** @internal Lease-scoped MCP resource URIs broadcast on session changes. */
export const BROWSER_RESOURCE_URIS = ['browser://state', 'browser://events'] as const;

/** @internal Coalesces bursts of `session.changes` notifications onto a 25 ms timer. */
export function debounceSessionChanges(session: BrowserMcpSession, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = session.changes.on(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      fn();
    }, 25);
  });
  return () => {
    off();
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** @internal Attaches a dual-era MCP server factory to a byte-stream transport. */
export function serveBrowserMcpDualEra(
  createServer: (era: 'modern' | '2025') => McpServer,
  transport: Transport,
  onerror?: (error: Error) => void,
  onClosed?: () => void,
): StdioServerHandle {
  return serveStdio((ctx) => createServer(ctx.era === 'legacy' ? '2025' : 'modern'), {
    legacy: 'serve',
    transport: dualEraTransport(transport, onClosed),
    maxSubscriptions: 4,
    onerror,
  });
}

class BrowserMcpServer extends McpServer {
  private readonly subscriptions = new Set<string>();
  private readonly profile: McpProtocolProfile;
  private readonly autoFactory?: (era: 'modern' | '2025') => BrowserMcpServer;
  private activeChild?: BrowserMcpServer;
  private off: () => void;
  private entry?: StdioServerHandle;
  private readonly ownedManager?: BrowserSessionManager;
  private readonly releaseOwner?: () => void;
  private cleaned?: Promise<void>;

  constructor(
    browserSession: BrowserMcpSession,
    ownedManager?: BrowserSessionManager,
    releaseOwner?: () => void,
    profile: McpProtocolProfile = 'auto',
    skipResourceBroadcast = false,
    autoFactory?: (era: 'modern' | '2025') => BrowserMcpServer,
    advertiseDualEra = false,
    instructions = buildAgentMcpInstructions(AGENT_MCP_TOOLS),
  ) {
    super(
      { name: PACKAGE.name, version: PACKAGE.version },
      {
        capabilities: { resources: { subscribe: true } },
        supportedProtocolVersions:
          profile === 'modern' && !advertiseDualEra
            ? [MCP_PROTOCOL_VERSION]
            : profile === '2025'
              ? [...MCP_COMPATIBLE_VERSIONS]
              : [...MCP_SUPPORTED_VERSIONS],
        inputRequired: { legacyShim: profile !== 'modern' },
        instructions,
      },
    );
    this.ownedManager = ownedManager;
    this.profile = profile;
    this.releaseOwner = releaseOwner;
    this.autoFactory = autoFactory;
    if (profile === '2025') {
      this.server.setRequestHandler('resources/subscribe', async ({ params }) => {
        if (!(BROWSER_RESOURCE_URIS as readonly string[]).includes(params.uri))
          throw new McpProtocolError(-32602, 'Unknown browser resource');
        this.subscriptions.add(params.uri);
        return {};
      });
      this.server.setRequestHandler('resources/unsubscribe', async ({ params }) => {
        this.subscriptions.delete(params.uri);
        return {};
      });
    }
    this.off = skipResourceBroadcast
      ? () => {}
      : debounceSessionChanges(browserSession, () => {
          const target = this.profile === 'auto' ? this.activeChild : this;
          target?.emitResourceUpdates();
        });
  }

  emitResourceUpdates(): void {
    for (const uri of BROWSER_RESOURCE_URIS)
      if (this.profile === 'modern' || this.subscriptions.has(uri))
        void this.server.sendResourceUpdated({ uri }).catch(() => {});
  }

  private cleanup(): Promise<void> {
    return (this.cleaned ??= (async () => {
      this.off();
      const child = this.activeChild;
      this.activeChild = undefined;
      await child?.close().catch(() => {});
      this.releaseOwner?.();
      await this.ownedManager?.close();
    })());
  }

  override async connect(transport: Transport): Promise<void> {
    const closed = () => void this.cleanup().catch((e: Error) => this.server.onerror?.(e));
    if (this.profile === 'auto') {
      if (this.entry) throw new Error('MCP server already connected');
      this.entry = serveBrowserMcpDualEra(
        (era) => (this.activeChild = this.autoFactory!(era)),
        transport,
        (e) => this.server.onerror?.(e),
        closed,
      );
      return;
    }
    if (this.profile === '2025') {
      await super.connect(legacyOnlyTransport(transport, closed));
      return;
    }
    if (this.server.getNegotiatedProtocolVersion() === MCP_PROTOCOL_VERSION) {
      await super.connect(modernOnlyTransport(transport, closed));
      return;
    }
    if (this.entry) throw new Error('MCP server already connected');
    this.entry = serveStdio(() => this, {
      legacy: 'reject',
      transport: new GatedTransport(transport, undefined, closed),
      maxSubscriptions: 4,
      onerror: (e) => this.server.onerror?.(e),
    });
  }

  override async close(): Promise<void> {
    try {
      const entry = this.entry;
      this.entry = undefined;
      await entry?.close();
      await super.close();
    } finally {
      await this.cleanup();
    }
  }
}

/**
 * Serves stdio (or any custom byte-stream transport), automatically negotiating MCP `2026-07-28`
 * or `2025-11-25` / `2025-06-18` per client connection.
 */
export function serveBrowserMcpStdio(
  options: BrowserSessionManagerOptions = {},
  transport?: Transport,
  onerror?: (error: Error) => void,
  binding?: BrowserMcpBinding,
): StdioServerHandle {
  const ownedManager = binding ? undefined : new BrowserSessionManager(options);
  const manager = binding?.manager ?? ownedManager!;
  const principal = binding?.principal ?? 'private';
  const leaseId = binding?.leaseId ?? manager.create(principal).id;
  let releaseLease: (() => void) | undefined = manager.retain(principal, leaseId);
  const sharedBinding: BrowserMcpBinding = {
    manager,
    principal,
    leaseId,
    handoffOrigin: binding?.handoffOrigin,
    skipResourceBroadcast: binding?.skipResourceBroadcast,
    advertiseDualEra: true,
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      const release = releaseLease;
      releaseLease = undefined;
      release?.();
      await ownedManager?.close();
    })());
  const report = (e: unknown) => onerror?.(e instanceof Error ? e : new Error(String(e)));
  let handle: StdioServerHandle;
  try {
    handle = serveBrowserMcpDualEra(
      (era) => createBrowserMcpServer({}, sharedBinding, era),
      transport ?? new StdioServerTransport(),
      onerror,
      () => void cleanup().catch(report),
    );
  } catch (error) {
    void cleanup().catch(report);
    throw error;
  }
  return {
    async close() {
      try {
        await handle.close();
      } finally {
        await cleanup();
      }
    },
  };
}

/** Fresh MCP server instance; defaults to `'auto'` protocol negotiation across 2026 and 2025 eras. */
export function createBrowserMcpServer(
  options: BrowserSessionManagerOptions = {},
  binding?: BrowserMcpBinding,
  profile: McpProtocolProfile = 'auto',
): McpServer {
  return createBrowserMcpServerInternal(options, binding, profile);
}

function createBrowserMcpServerInternal(
  options: BrowserSessionManagerOptions = {},
  binding?: BrowserMcpBinding,
  profile: McpProtocolProfile = 'auto',
  compatibleSchemasOverride?: boolean,
): BrowserMcpServer {
  const manager = binding?.manager ?? new BrowserSessionManager(options);
  const principal = binding?.principal ?? 'private';
  const leaseId = binding?.leaseId ?? manager.create(principal).id;
  const session = manager.session(principal, leaseId);
  const config = session.options;
  const compatibleSchemas =
    compatibleSchemasOverride ?? config.compatibleSchemas ?? profile !== 'modern';

  const { toolset: effectiveToolset, effectiveReadOnly } = resolveToolsetPolicy(config);

  const remoteOptions: RemoteHandoffOptions | undefined =
    config.remoteHandoff === true ? {} : config.remoteHandoff || undefined;
  const remoteHandoffAvailable = Boolean(remoteOptions && binding?.handoffOrigin);
  const localHandoffAvailable =
    Boolean(config.humanInteraction) || config.launch?.headless === false;
  const handoffAvailable = !effectiveReadOnly && (remoteHandoffAvailable || localHandoffAvailable);

  const activeTools: string[] = resolveAgentToolNames(effectiveToolset, config, handoffAvailable);
  const instructions = buildAgentMcpInstructions(activeTools, effectiveReadOnly);

  if (profile === 'auto') {
    const sharedBinding: BrowserMcpBinding = {
      manager,
      principal,
      leaseId,
      handoffOrigin: binding?.handoffOrigin,
      skipResourceBroadcast: true,
      advertiseDualEra: true,
    };
    return new BrowserMcpServer(
      session,
      binding ? undefined : manager,
      binding ? undefined : manager.retain(principal, leaseId),
      'auto',
      binding?.skipResourceBroadcast === true,
      (era) => createBrowserMcpServerInternal({}, sharedBinding, era, compatibleSchemas),
      true,
      instructions,
    );
  }

  const tabIdBase = z
    .string()
    .min(1)
    .max(200)
    .describe('tabId (short alias such as "t1", "active", or raw CDP target ID)');
  const explicitTabIdBase = z
    .string()
    .min(1)
    .max(200)
    .describe('Explicit tabId such as "t1" (not "active")');
  const baseOptionalTabId = tabIdBase
    .optional()
    .describe('Target tabId ("t1", "active", or raw ID); omit to target the active tab');
  const optionalTabId = compatibleSchemas
    ? baseOptionalTabId
    : baseOptionalTabId.meta({ 'x-mcp-header': 'Tab-Id' });

  const server = new BrowserMcpServer(
    session,
    binding ? undefined : manager,
    binding ? undefined : manager.retain(principal, leaseId),
    profile,
    binding?.skipResourceBroadcast === true,
    undefined,
    binding?.advertiseDualEra === true,
    instructions,
  );

  const limit = manager.limits.operationTimeout;
  const defaultToolTimeout = Math.min(config.defaultTimeout ?? 10_000, limit);
  const chunkedToolTimeout = Math.min(limit, Math.max(defaultToolTimeout, 30_000));
  const timeout = z
    .number()
    .int()
    .min(1)
    .max(limit)
    .default(defaultToolTimeout)
    .describe(`Milliseconds, at most ${limit}`);
  const optionalTimeout = z
    .number()
    .int()
    .min(1)
    .max(limit)
    .optional()
    .describe(`Milliseconds, at most ${limit}; defaults to ${defaultToolTimeout}`);

  const defaultIncludeBoxes = config.defaultIncludeBoxes !== false;
  const inLease = <T>(task: () => Promise<T>) => manager.run(principal, leaseId, task);

  const makeProgress = (context: AgentToolReqContext) => {
    const token = context.mcpReq._meta?.progressToken;
    return async (value: number, message: string) => {
      if (token !== undefined) {
        await context.mcpReq
          .notify({
            method: 'notifications/progress',
            params: { progressToken: token, progress: value, total: 2, message },
          })
          .catch(() => {});
      }
    };
  };
  const runWithProgress = async <T>(
    context: AgentToolReqContext,
    execute: (progress: (value: number, message: string) => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    const progress = makeProgress(context);
    await progress(0, 'Queued');
    const reply = await inLease(() => execute(progress));
    await progress(2, 'Completed');
    return reply;
  };
  const runQueued = <T>(
    context: AgentToolReqContext,
    task: (signal: AbortSignal) => Promise<T>,
    schedule: boolean | RunBrowserOptions | RunScheduleOptions = false,
    setupSignal?: AbortSignal,
  ): Promise<T> =>
    runWithProgress(context, (progress) =>
      session.runWithDeadline(
        context.mcpReq.signal,
        setupSignal,
        async (runSignal) => {
          await progress(1, 'Running');
          return task(runSignal);
        },
        schedule,
      ),
    );
  const runInterrupt = <T>(
    context: AgentToolReqContext,
    task: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal = context.mcpReq.signal,
    setupSignal?: AbortSignal,
  ): Promise<T> =>
    runWithProgress(context, (progress) =>
      session.interrupt(
        signal,
        async (intSignal) => {
          await progress(1, 'Running');
          return task(intSignal);
        },
        setupSignal,
      ),
    );
  const runTool = async (
    context: AgentToolReqContext,
    task: (signal: AbortSignal, exec: ToolExecution) => Promise<CallToolResult>,
    opts?: {
      mode?: RunScheduleOptions['mode'];
      tabId?: string;
      blockInterrupts?: boolean;
      open?: boolean | RunBrowserOptions;
      interrupt?: boolean;
      timeout?: number;
      label?: string;
      onError?: (error: unknown) => CallToolResult;
    },
  ): Promise<CallToolResult> => {
    const exec = new ToolExecution({
      timeout: opts?.timeout,
      signal: context.mcpReq.signal,
      label: opts?.label ?? 'Browser operation',
    });
    try {
      session.assertNoRemoteHandoff();
      const execute = (signal: AbortSignal) => {
        session.assertNoRemoteHandoff();
        exec.linkSignal(signal);
        return task(signal, exec);
      };
      if (opts?.interrupt || opts?.mode === 'interrupt') {
        return await runInterrupt(context, execute, context.mcpReq.signal, exec.signal);
      }
      const openOpts =
        typeof opts?.open === 'boolean' ? (opts.open ? { open: true } : {}) : (opts?.open ?? {});
      const schedule: RunScheduleOptions = {
        ...openOpts,
        ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
        ...(opts?.tabId !== undefined ? { tabId: opts.tabId } : {}),
        ...(opts?.blockInterrupts ? { blockInterrupts: true } : {}),
      };
      return await runQueued(context, execute, schedule, exec.signal);
    } catch (error) {
      return opts?.onError ? opts.onError(error) : toolError(error);
    } finally {
      exec.dispose();
    }
  };

  async function guardAction(ctx: BrowserActionContext): Promise<void> {
    if (!config.beforeAction) return;
    ctx.signal.throwIfAborted();
    await bounded(
      Promise.resolve().then(() => config.beforeAction!(ctx)),
      { signal: ctx.signal },
      `beforeAction (${ctx.action})`,
    );
  }

  const canCapture = activeTools.includes('browser_capture');
  const ops: McpOpsContext = {
    session,
    principal,
    effectiveReadOnly,
    canCapture,
    defaultToolTimeout,
    chunkedToolTimeout,
    limit,
    defaultIncludeBoxes,
    guardAction,
  };

  // Resources (shared across all toolsets)
  for (const [name, uri, readResource] of [
    ['state', 'browser://state', () => session.status()],
    ['events', 'browser://events', () => session.eventLog()],
  ] as const) {
    server.registerResource(
      name,
      uri,
      {
        mimeType: 'application/json',
        description: 'Lease-scoped browser state; page content is untrusted.',
      },
      async () =>
        inLease(async () => ({
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(readResource()) }],
        })),
    );
  }

  const registerTabResource = (
    name: string,
    suffix: string,
    mimeType: string,
    description: string,
    readText: (resolvedTabId: string, signal?: AbortSignal) => Promise<string> | string,
    queued = false,
  ) => {
    server.registerResource(
      name,
      new ResourceTemplate(`browser://tabs/{tabId}/${suffix}`, { list: undefined }),
      { mimeType, description },
      async (uri, vars, extra) =>
        inLease(() => {
          session.assertNoRemoteHandoff();
          const rawVar = String(vars.tabId ?? '');
          const load = async (signal?: AbortSignal) => {
            const resolvedTab = await session.resolveTab(rawVar, signal);
            const resolvedTabId = session.tabAlias(resolvedTab.id);
            return {
              contents: [{ uri: uri.href, mimeType, text: await readText(resolvedTabId, signal) }],
            };
          };
          return queued
            ? session.run(
                extra?.mcpReq?.signal ?? new AbortController().signal,
                (signal) => {
                  session.assertNoRemoteHandoff();
                  return load(signal);
                },
                { mode: 'tab', tabId: rawVar },
              )
            : session.run(
                extra?.mcpReq?.signal ?? new AbortController().signal,
                (signal) => {
                  session.assertNoRemoteHandoff();
                  return load(signal);
                },
                { mode: 'read' },
              );
        }),
    );
  };

  registerTabResource(
    'tab-snapshot',
    'snapshot',
    'text/plain',
    'Interactive accessibility snapshot of a tab; page content is untrusted.',
    async (resolvedTabId, signal) =>
      BrowserMcpSession.snapshotText(
        await session.snapshot(
          resolvedTabId,
          { limit: 200, interactiveOnly: true, includeBoxes: false },
          { timeout: defaultToolTimeout, signal },
          false,
        ),
      ),
    true,
  );
  registerTabResource(
    'tab-network',
    'network',
    'application/json',
    'Recent recorded network entries for a tab.',
    (resolvedTabId) => JSON.stringify(session.captured(resolvedTabId, undefined, 50, canCapture)),
  );
  registerTabResource(
    'tab-console',
    'console',
    'application/json',
    'Recent recorded console/log entries for a tab.',
    (resolvedTabId) =>
      JSON.stringify(session.consoleRead(resolvedTabId, { limit: 50 }, canCapture)),
  );

  registerAgentTools({
    server,
    ops,
    toolset: effectiveToolset,
    handoffAvailable,
    optionalTabId,
    nestedOptionalTabId: baseOptionalTabId,
    requiredTabId: explicitTabIdBase,
    timeout,
    optionalTimeout,
    runTool,
    runInterrupt,
    runWithProgress,
    registerHandoff: () =>
      registerHandoffTool({
        server,
        session,
        manager,
        principal,
        leaseId,
        profile,
        localHandoffAvailable,
        remoteHandoffAvailable,
        remoteOptions,
        handoffOrigin: binding?.handoffOrigin,
        optionalTabId,
        timeout,
        inLease,
      }),
  });
  return server;
}
