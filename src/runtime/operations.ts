import { z } from 'zod';
import { resolveActiveExtensions } from './config.ts';
import type { ToolExecution } from './execution.ts';
import type { McpOpsContext } from './ops/index.ts';
import {
  AGENT_MCP_TOOLS,
  INSPECT_MCP_TOOLS,
  type BrowserMcpExtension,
  type RunBrowserOptions,
  type RunScheduleOptions,
} from './policy.ts';
import type { OpAnnotations, OpResult } from './result.ts';
import { registerAdminOperations } from './tools/admin.ts';
import { registerInteractionOperations } from './tools/interaction.ts';
import { registerNavigateOperation, registerTabControlOperations } from './tools/navigation.ts';
import { registerObservationOperations } from './tools/observation.ts';
import { registerScriptOperations } from './tools/scripts.ts';
import type { ToolRegistrationContext } from './tools/shared.ts';
import { registerTelemetryOperations } from './tools/telemetry.ts';

export interface OperationReqContext {
  readonly signal: AbortSignal;
  readonly notifyProgress?: (progress: number, total: number, message: string) => Promise<void>;
}

export interface RuntimeOperation {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly annotations: OpAnnotations;
  /** True when top-level optional `tabId` may advertise `x-mcp-header: "Tab-Id"` over modern HTTP MCP. */
  readonly httpTabIdHeader?: boolean;
  execute(args: Record<string, unknown>, context: OperationReqContext): Promise<OpResult>;
}

export interface RuntimeOperationRunner {
  readonly ops: McpOpsContext;
  readonly toolset: 'agent' | 'inspect';
  readonly handoffAvailable: boolean;
  readonly activeTools: readonly string[];
  readonly activeExtensions: ReadonlySet<BrowserMcpExtension>;
  runTool(
    context: OperationReqContext,
    task: (signal: AbortSignal, exec: ToolExecution) => Promise<OpResult>,
    opts?: {
      mode?: RunScheduleOptions['mode'];
      tabId?: string;
      blockInterrupts?: boolean;
      open?: boolean | RunBrowserOptions;
      interrupt?: boolean;
      timeout?: number;
      label?: string;
      onError?: (error: unknown) => OpResult;
    },
  ): Promise<OpResult>;
  runInterrupt<T>(
    context: OperationReqContext,
    task: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    setupSignal?: AbortSignal,
  ): Promise<T>;
  runWithProgress<T>(
    context: OperationReqContext,
    execute: (progress: (value: number, message: string) => Promise<void>) => Promise<T>,
  ): Promise<T>;
}

export function resolveAgentToolNames(
  toolset: 'agent' | 'inspect',
  config: McpOpsContext['session']['options'],
  handoffAvailable: boolean,
  precomputedExtensions?: ReadonlySet<BrowserMcpExtension>,
): string[] {
  const effectiveReadOnly = config.readOnly === true || toolset === 'inspect';
  const disabled = new Set(config.disabledTools ?? []);
  const allow = (name: string) => !disabled.has(name);
  const extensions =
    precomputedExtensions ?? resolveActiveExtensions(toolset, config, handoffAvailable);
  const core = effectiveReadOnly ? INSPECT_MCP_TOOLS : AGENT_MCP_TOOLS;
  const names: string[] = core.filter(allow);

  if (extensions.has('downloads') && allow('browser_downloads')) names.push('browser_downloads');
  if (extensions.has('evaluate') && allow('browser_evaluate')) names.push('browser_evaluate');
  if (extensions.has('fetch') && allow('browser_fetch')) names.push('browser_fetch');
  if (extensions.has('run_script') && allow('browser_run_script')) names.push('browser_run_script');
  if (extensions.has('network') && allow('browser_network')) names.push('browser_network');
  if (extensions.has('console') && allow('browser_console')) names.push('browser_console');
  if (
    !effectiveReadOnly &&
    (extensions.has('network') || extensions.has('console')) &&
    allow('browser_capture')
  ) {
    names.push('browser_capture');
  }
  if (
    !effectiveReadOnly &&
    extensions.has('network') &&
    config.allowNetworkBody &&
    allow('browser_response_body')
  ) {
    names.push('browser_response_body');
  }
  if (extensions.has('handoff') && allow('browser_handoff')) names.push('browser_handoff');
  if (extensions.has('admin') && allow('browser_admin')) names.push('browser_admin');
  return names;
}

/**
 * Single source of truth for all runtime browser operations (schemas, descriptions, annotations,
 * preflight validation, and scheduling). Consumed directly by BOTH the lightweight daemon RPC
 * dispatcher and the thin MCP server adapter.
 */
export function createRuntimeOperations(runner: RuntimeOperationRunner): RuntimeOperation[] {
  const { ops, toolset, activeTools, activeExtensions } = runner;
  const { session, limit, defaultToolTimeout } = ops;
  const config = session.options;
  const activeNames = new Set(activeTools);
  const canSaveArtifacts = Boolean(config.downloadDir) && !ops.effectiveReadOnly;
  const autoConnectOnObserve = toolset === 'inspect' && Boolean(config.connect);
  const observeRunOpts = autoConnectOnObserve ? ({ open: true } as const) : undefined;

  const tabIdBase = z.string().min(1).max(200).describe('tabId ("t1", "active", or raw ID)');
  const requiredTabId = z.string().min(1).max(200).describe('Explicit tabId (not "active")');
  const nestedOptionalTabId = tabIdBase.optional().describe('Target tabId (default active)');
  const optionalTabId = nestedOptionalTabId;

  const timeout = z
    .number()
    .int()
    .min(1)
    .max(limit)
    .default(defaultToolTimeout)
    .describe(`Timeout ms (max ${limit})`);
  const optionalTimeout = z
    .number()
    .int()
    .min(1)
    .max(limit)
    .optional()
    .describe(`Timeout ms (max ${limit}; default ${defaultToolTimeout})`);

  const operations: RuntimeOperation[] = [];
  const ctx: ToolRegistrationContext = {
    runner,
    activeNames,
    extensions: activeExtensions,
    canSaveArtifacts,
    autoConnectOnObserve,
    observeRunOpts,
    requiredTabId,
    nestedOptionalTabId,
    optionalTabId,
    timeout,
    optionalTimeout,
    has: (name) => activeNames.has(name),
    define: (name, spec, execute) => {
      const httpTabIdHeader =
        (spec.inputSchema.shape as Record<string, unknown>).tabId === optionalTabId;
      operations.push({
        name,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
        ...(httpTabIdHeader ? { httpTabIdHeader: true } : {}),
        execute: execute as RuntimeOperation['execute'],
      });
    },
  };

  registerObservationOperations(ctx);
  registerNavigateOperation(ctx);
  registerInteractionOperations(ctx);
  registerTabControlOperations(ctx);
  registerScriptOperations(ctx);
  registerTelemetryOperations(ctx);
  registerAdminOperations(ctx);

  return operations;
}
