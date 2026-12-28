import { randomUUID } from 'node:crypto';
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
import { AGENT_MCP_TOOLS, BrowserMcpSession, resolveToolsetPolicy } from '../runtime/session.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from '../runtime/manager.ts';
import type { RemoteHandoffOptions } from '../runtime/handoff.ts';
import { registerHandoffTool } from './handoff-tool.ts';
import {
  BROWSER_RESOURCE_URIS,
  debounceSessionChanges,
  serveBrowserMcpDualEra,
  toMcpCallToolResult,
} from './internal.ts';
import { toolError as opToolError } from '../runtime/ops/index.ts';
export type { SnapshotMode } from '../runtime/snapshot/types.ts';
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
} from '../runtime/session.ts';
import {
  buildAgentMcpInstructions,
  registerAgentTools,
  resolveAgentToolNames,
} from './agent-tools.ts';
import {
  readRuntimeResource,
  RUNTIME_RESOURCE_TEMPLATES,
  RUNTIME_STATIC_RESOURCES,
} from '../runtime/resources.ts';
import { createRuntimeExecutionRunner } from '../runtime/runner.ts';
import { PACKAGE } from '../version.ts';

/** Formats an error into an MCP `CallToolResult` with structured `error`, `message`, `retryable`, and `hint`. */
export function toolError(error: unknown, extra?: Record<string, unknown>): CallToolResult {
  return toMcpCallToolResult(opToolError(error, extra));
}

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
} from '../runtime/session.ts';
export type { SavedArtifact, SaveArtifactOptions } from '../runtime/scripts.ts';
export type { LegendEntry, MarkedScreenshotOptions } from '../runtime/marks.ts';
export { ActionBlockedError } from '../errors.ts';
export { BrowserSessionManager, LeaseError } from '../runtime/manager.ts';
export type { BrowserSessionManagerOptions, BrowserLease } from '../runtime/manager.ts';
export type {
  RemoteHandoffAudit,
  RemoteHandoffOptions,
  HandoffEndReason,
} from '../runtime/handoff.ts';

export interface BrowserMcpBinding {
  manager: BrowserSessionManager;
  principal: string;
  leaseId: string;
  /** Persistent connection scope ID used to reap `ephemeral: "connection"` tabs on disconnect. */
  connectionId?: string;
  /** Origin that serves handoff viewers; set by the HTTP service. */
  handoffOrigin?: () => string | undefined;
  /** Internal: skip per-server resource-update broadcast when the HTTP endpoint already broadcasts per lease. */
  skipResourceBroadcast?: boolean;
  /** Internal: advertise all dual-era versions in server/discover when hosted behind a dual-era endpoint. */
  advertiseDualEra?: boolean;
  /** Internal: force compatible schema mode (omits HTTP-only `x-mcp-header` metadata on stdio/socket). */
  compatibleSchemas?: boolean;
  /** Internal: skip inner `GatedTransport` wrapping when outer endpoint already enforces protocol era/version. */
  transportAlreadyGated?: boolean;
}

class BrowserMcpServer extends McpServer {
  private readonly subscriptions = new Set<string>();
  private readonly profile: McpProtocolProfile;
  private readonly transportAlreadyGated: boolean;
  private readonly autoFactory?: (era: 'modern' | '2025') => BrowserMcpServer;
  private activeChild?: BrowserMcpServer;
  private off: () => void;
  private entry?: StdioServerHandle;
  private readonly ownedManager?: BrowserSessionManager;
  private readonly releaseOwner?: () => void;
  private readonly onCleanup?: () => Promise<void> | void;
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
    onCleanup?: () => Promise<void> | void,
    transportAlreadyGated = false,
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
    this.transportAlreadyGated = transportAlreadyGated;
    this.releaseOwner = releaseOwner;
    this.autoFactory = autoFactory;
    this.onCleanup = onCleanup;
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
      await Promise.resolve(this.onCleanup?.()).catch(() => {});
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
      if (this.transportAlreadyGated) {
        const prevClose = transport.onclose;
        transport.onclose = () => {
          closed();
          prevClose?.();
        };
        await super.connect(transport);
      } else {
        await super.connect(legacyOnlyTransport(transport, closed));
      }
      return;
    }
    if (this.server.getNegotiatedProtocolVersion() === MCP_PROTOCOL_VERSION) {
      if (this.transportAlreadyGated) {
        const prevClose = transport.onclose;
        transport.onclose = () => {
          closed();
          prevClose?.();
        };
        await super.connect(transport);
      } else {
        await super.connect(modernOnlyTransport(transport, closed));
      }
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
  const connectionId = binding?.connectionId ?? randomUUID();
  const ownsConnectionScope = binding?.connectionId === undefined;
  let releaseLease: (() => void) | undefined = manager.retain(principal, leaseId);
  const sharedBinding: BrowserMcpBinding = {
    manager,
    principal,
    leaseId,
    connectionId,
    handoffOrigin: binding?.handoffOrigin,
    skipResourceBroadcast: binding?.skipResourceBroadcast,
    advertiseDualEra: true,
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      if (ownsConnectionScope) {
        try {
          const reap = manager.session(principal, leaseId).reapScope(connectionId);
          if (reap) await reap;
        } catch {}
      }
      const release = releaseLease;
      releaseLease = undefined;
      release?.();
      await ownedManager?.close();
    })());
  const report = (e: unknown) => onerror?.(e instanceof Error ? e : new Error(String(e)));
  let handle: StdioServerHandle;
  try {
    handle = serveBrowserMcpDualEra(
      (era) =>
        createBrowserMcpServer(
          {},
          {
            ...sharedBinding,
            compatibleSchemas: true,
            transportAlreadyGated: true,
          },
          era,
        ),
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
  const connectionId = binding ? binding.connectionId : randomUUID();
  const ownsStandaloneScope = !binding && connectionId !== undefined;
  const session = manager.session(principal, leaseId);
  const config = session.options;
  const compatibleSchemas =
    compatibleSchemasOverride ??
    binding?.compatibleSchemas ??
    config.compatibleSchemas ??
    profile !== 'modern';

  const { toolset: effectiveToolset, effectiveReadOnly } = resolveToolsetPolicy(config);

  const remoteOptions: RemoteHandoffOptions | undefined =
    config.remoteHandoff === true ? {} : config.remoteHandoff || undefined;
  const remoteHandoffAvailable = Boolean(remoteOptions && binding?.handoffOrigin);
  const localHandoffAvailable =
    Boolean(config.humanInteraction) || config.launch?.headless === false;
  const handoffAvailable = !effectiveReadOnly && (remoteHandoffAvailable || localHandoffAvailable);

  if (profile === 'auto') {
    const activeTools = resolveAgentToolNames(effectiveToolset, config, handoffAvailable);
    const instructions = buildAgentMcpInstructions(activeTools, effectiveReadOnly);
    const sharedBinding: BrowserMcpBinding = {
      manager,
      principal,
      leaseId,
      ...(connectionId !== undefined ? { connectionId } : {}),
      handoffOrigin: binding?.handoffOrigin,
      skipResourceBroadcast: true,
      advertiseDualEra: true,
      transportAlreadyGated: true,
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
      ownsStandaloneScope ? () => session.reapScope(connectionId!) : undefined,
    );
  }

  const runner = createRuntimeExecutionRunner({
    manager,
    principal,
    leaseId,
    connectionId,
    handoffAvailable,
  });
  const instructions = buildAgentMcpInstructions(runner.activeTools, effectiveReadOnly);
  const tabIdBase = z
    .string()
    .min(1)
    .max(200)
    .describe('tabId (short alias such as "t1", "active", or raw CDP target ID)');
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
    ownsStandaloneScope ? () => session.reapScope(connectionId!) : undefined,
    binding?.transportAlreadyGated === true,
  );

  const { ops, inLease } = runner;
  const timeout = z
    .number()
    .int()
    .min(1)
    .max(ops.limit)
    .default(ops.defaultToolTimeout)
    .describe(`Milliseconds, at most ${ops.limit}`);

  // Lease-scoped resources served via the unified runtime resource reader.
  for (const desc of RUNTIME_STATIC_RESOURCES) {
    server.registerResource(
      desc.name,
      desc.uri,
      { mimeType: desc.mimeType, description: desc.description },
      async () =>
        inLease(() =>
          readRuntimeResource(session, desc.uri, {
            defaultToolTimeout: ops.defaultToolTimeout,
            canCapture: ops.canCapture,
          }),
        ),
    );
  }

  for (const tpl of RUNTIME_RESOURCE_TEMPLATES) {
    server.registerResource(
      tpl.name,
      new ResourceTemplate(tpl.uriTemplate, { list: undefined }),
      { mimeType: tpl.mimeType, description: tpl.description },
      async (uri, _vars, extra) =>
        inLease(() =>
          readRuntimeResource(session, uri.href, {
            defaultToolTimeout: ops.defaultToolTimeout,
            canCapture: ops.canCapture,
            signal: extra?.mcpReq?.signal,
          }),
        ),
    );
  }

  registerAgentTools({
    server,
    runner,
    compatibleSchemas,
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
