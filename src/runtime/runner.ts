import { bounded } from '../utils.ts';
import { ToolExecution } from '../mcp/execution.ts';
import type { BrowserSessionManager } from '../mcp/manager.ts';
import {
  resolveToolsetPolicy,
  type BrowserActionContext,
  type BrowserMcpExtension,
  type RunBrowserOptions,
  type RunScheduleOptions,
} from '../mcp/policy.ts';
import { toolError, type McpOpsContext } from '../mcp/ops/schemas.ts';
import { resolveActiveExtensions } from './config.ts';
import {
  resolveAgentToolNames,
  type OperationReqContext,
  type RuntimeOperationRunner,
} from './operations.ts';
import type { OpResult } from './result.ts';

export interface CreateRunnerOptions {
  readonly manager: BrowserSessionManager;
  readonly principal: string;
  readonly leaseId: string;
  readonly connectionId?: string;
  readonly handoffAvailable: boolean;
}

export interface BuiltRuntimeRunner extends RuntimeOperationRunner {
  readonly activeTools: readonly string[];
  readonly activeExtensions: ReadonlySet<BrowserMcpExtension>;
  readonly inLease: <T>(task: () => Promise<T>) => Promise<T>;
}

/**
 * Constructs the shared operation execution harness (`ops`, `runTool`, `runInterrupt`,
 * `runWithProgress`, and `guardAction`) used identically by both direct daemon RPC and MCP.
 */
export function createRuntimeExecutionRunner(options: CreateRunnerOptions): BuiltRuntimeRunner {
  const { manager, principal, leaseId, connectionId, handoffAvailable } = options;
  const session = manager.session(principal, leaseId);
  const config = session.options;
  const { toolset: effectiveToolset, effectiveReadOnly } = resolveToolsetPolicy(config);
  const activeExtensions = resolveActiveExtensions(effectiveToolset, config, handoffAvailable);
  const activeTools = resolveAgentToolNames(
    effectiveToolset,
    config,
    handoffAvailable,
    activeExtensions,
  );

  const limit = manager.limits.operationTimeout;
  const defaultToolTimeout = Math.min(config.defaultTimeout ?? 10_000, limit);
  const chunkedToolTimeout = Math.min(limit, Math.max(defaultToolTimeout, 30_000));
  const defaultIncludeBoxes = config.defaultIncludeBoxes !== false;
  const inLease = <T>(task: () => Promise<T>) => manager.run(principal, leaseId, task);

  const runWithProgress = async <T>(
    context: OperationReqContext,
    execute: (progress: (value: number, message: string) => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    const progress = async (value: number, message: string) => {
      if (context.notifyProgress) {
        await context.notifyProgress(value, 2, message).catch(() => {});
      }
    };
    await progress(0, 'Queued');
    const reply = await inLease(() => execute(progress));
    await progress(2, 'Completed');
    return reply;
  };

  const runQueued = <T>(
    context: OperationReqContext,
    task: (signal: AbortSignal) => Promise<T>,
    schedule: boolean | RunBrowserOptions | RunScheduleOptions = false,
    setupSignal?: AbortSignal,
  ): Promise<T> =>
    runWithProgress(context, (progress) =>
      session.runWithDeadline(
        context.signal,
        setupSignal,
        async (runSignal) => {
          await progress(1, 'Running');
          return task(runSignal);
        },
        schedule,
      ),
    );

  const runInterrupt = <T>(
    context: OperationReqContext,
    task: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal = context.signal,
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
  ): Promise<OpResult> => {
    const exec = new ToolExecution({
      timeout: opts?.timeout,
      signal: context.signal,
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
        return await runInterrupt(context, execute, context.signal, exec.signal);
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

  const ops: McpOpsContext = {
    session,
    principal,
    ...(connectionId !== undefined ? { connectionId } : {}),
    effectiveReadOnly,
    canCapture: activeTools.includes('browser_capture'),
    defaultToolTimeout,
    chunkedToolTimeout,
    limit,
    defaultIncludeBoxes,
    guardAction,
  };

  return {
    ops,
    toolset: effectiveToolset,
    handoffAvailable,
    activeTools,
    activeExtensions,
    inLease,
    runTool,
    runInterrupt,
    runWithProgress,
  };
}
