import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { BrowserSessionManager } from '../mcp/manager.ts';
import { createRuntimeOperations, type RuntimeOperation } from './operations.ts';
import {
  readRuntimeResource,
  RUNTIME_RESOURCE_TEMPLATES,
  RUNTIME_STATIC_RESOURCES,
} from './resources.ts';
import { createRuntimeExecutionRunner } from './runner.ts';

export interface RuntimeToolSummary {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
}

export interface RuntimeResourceList {
  readonly resources: ReadonlyArray<Record<string, unknown>>;
  readonly resourceTemplates: ReadonlyArray<Record<string, unknown>>;
}

export interface RuntimeOpOutcome {
  readonly isError: boolean;
  readonly data?: Record<string, unknown>;
  readonly text?: string;
  readonly image?: { readonly data: string; readonly mimeType: string };
}

export interface RuntimeDispatcher {
  call(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<RuntimeOpOutcome>;
  listTools(signal?: AbortSignal): Promise<RuntimeToolSummary[]>;
  listResources(signal?: AbortSignal): Promise<RuntimeResourceList>;
  readResource(
    uri: string,
    signal?: AbortSignal,
  ): Promise<{ contents: ReadonlyArray<Record<string, unknown>> }>;
  close(): Promise<void>;
}

function summarizeCallToolResult(reply: CallToolResult): RuntimeOpOutcome {
  const text = reply.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
  const imageBlock = reply.content.find(
    (c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image',
  );
  const data =
    reply.structuredContent && typeof reply.structuredContent === 'object'
      ? (reply.structuredContent as Record<string, unknown>)
      : undefined;
  // Omit redundant `text` when it is an exact JSON copy of `structuredContent` (halves wire
  // size while preserving distinct human-readable text such as snapshots or summaries).
  const distinctText =
    text && (data === undefined || text !== JSON.stringify(data)) ? text : undefined;
  return {
    isError: reply.isError === true,
    ...(data !== undefined ? { data } : {}),
    ...(distinctText !== undefined ? { text: distinctText } : {}),
    ...(imageBlock ? { image: { data: imageBlock.data, mimeType: imageBlock.mimeType } } : {}),
  };
}

function makeRpcCodeError(code: number, message: string): Error {
  const err = new Error(message);
  Object.assign(err, { code });
  return err;
}

/**
 * Direct in-process runtime dispatcher backed by the unified `createRuntimeOperations` registry
 * and `readRuntimeResource` — zero MCP handshake, zero in-memory JSON-RPC transport overhead.
 */
export async function createRuntimeDispatcher(binding: {
  manager: BrowserSessionManager;
  principal: string;
  leaseId: string;
  connectionId: string;
}): Promise<RuntimeDispatcher> {
  const runner = createRuntimeExecutionRunner({
    manager: binding.manager,
    principal: binding.principal,
    leaseId: binding.leaseId,
    connectionId: binding.connectionId,
    handoffAvailable: false,
    compatibleSchemas: true,
  });
  const operations = createRuntimeOperations(runner);
  const byName = new Map<string, RuntimeOperation>(operations.map((op) => [op.name, op]));
  let cachedSummaries: RuntimeToolSummary[] | undefined;

  return {
    async call(opName, args, signal) {
      const op = byName.get(opName);
      if (!op) {
        throw makeRpcCodeError(-32601, `Tool "${opName}" not found`);
      }
      const parsed = op.inputSchema.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
        throw makeRpcCodeError(
          -32602,
          `Invalid arguments for "${opName}": ${path}${issue?.message ?? parsed.error.message}`,
        );
      }
      const reply = await op.execute(parsed.data as Record<string, unknown>, {
        signal: signal ?? new AbortController().signal,
      });
      return summarizeCallToolResult(reply);
    },

    async listTools() {
      cachedSummaries ??= operations.map((op) => ({
        name: op.name,
        description: op.description,
        inputSchema: z.toJSONSchema(op.inputSchema, { io: 'input' }) as Record<string, unknown>,
        annotations: op.annotations as Record<string, unknown>,
      }));
      return cachedSummaries;
    },

    async listResources() {
      return {
        resources: RUNTIME_STATIC_RESOURCES as unknown as ReadonlyArray<Record<string, unknown>>,
        resourceTemplates: RUNTIME_RESOURCE_TEMPLATES as unknown as ReadonlyArray<
          Record<string, unknown>
        >,
      };
    },

    async readResource(uri, signal) {
      return runner.inLease(() =>
        readRuntimeResource(runner.ops.session, uri, {
          defaultToolTimeout: runner.ops.defaultToolTimeout,
          canCapture: runner.ops.canCapture,
          signal,
        }),
      );
    },

    async close() {
      // Stateless per-connection wrapper; connection-scoped tab cleanup is owned by socket close.
    },
  };
}
