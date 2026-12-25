import type { McpServer } from '@modelcontextprotocol/server';
import {
  buildAgentMcpInstructions,
  createRuntimeOperations,
  resolveAgentToolNames,
  type OperationReqContext,
  type RuntimeOperationRunner,
} from '../runtime/operations.ts';

export { buildAgentMcpInstructions, resolveAgentToolNames };

export interface AgentToolReqContext {
  mcpReq: {
    signal: AbortSignal;
    _meta?: { progressToken?: string | number };
    notify: (msg: {
      method: 'notifications/progress';
      params: {
        progressToken: string | number;
        progress: number;
        total: number;
        message: string;
      };
    }) => Promise<void>;
  };
}

export interface AgentToolsetRegistrationContext {
  server: McpServer;
  runner: RuntimeOperationRunner;
  registerHandoff: () => void;
}

function toOperationContext(context: AgentToolReqContext): OperationReqContext {
  const token = context.mcpReq._meta?.progressToken;
  return {
    signal: context.mcpReq.signal,
    ...(token !== undefined
      ? {
          notifyProgress: (progress, total, message) =>
            context.mcpReq.notify({
              method: 'notifications/progress',
              params: { progressToken: token, progress, total, message },
            }),
        }
      : {}),
  };
}

/**
 * Thin MCP tool registration adapter: binds every operation from the unified runtime
 * `createRuntimeOperations` registry onto `McpServer`, plus MCP-only `browser_handoff`.
 */
export function registerAgentTools(ctx: AgentToolsetRegistrationContext): void {
  const { server, runner, registerHandoff } = ctx;
  const operations = createRuntimeOperations(runner);
  for (const op of operations) {
    server.registerTool(
      op.name,
      {
        description: op.description,
        inputSchema: op.inputSchema,
        annotations: op.annotations,
      },
      (args, context) =>
        op.execute(
          args as Record<string, unknown>,
          toOperationContext(context as unknown as AgentToolReqContext),
        ),
    );
  }

  const activeNames = resolveAgentToolNames(
    runner.toolset,
    runner.ops.session.options,
    runner.handoffAvailable,
  );
  if (activeNames.includes('browser_handoff')) {
    registerHandoff();
  }
}
