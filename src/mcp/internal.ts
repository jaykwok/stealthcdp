// Internal helpers shared exclusively by the MCP protocol shells (`server.ts`, `http.ts`, `socket.ts`, `agent-tools.ts`).
import type { CallToolResult, McpServer, Transport } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { RUNTIME_STATIC_RESOURCES } from '../runtime/resources.ts';
import type { OpResult } from '../runtime/result.ts';
import { dualEraTransport } from './protocol.ts';
import type { BrowserMcpSession } from '../runtime/session.ts';

/** Lease-scoped MCP resource URIs broadcast on session changes. */
export const BROWSER_RESOURCE_URIS = RUNTIME_STATIC_RESOURCES.map((r) => r.uri);

/** Converts a transport-neutral runtime `OpResult` into an MCP `CallToolResult` at the MCP edge. */
export function toMcpCallToolResult(outcome: OpResult): CallToolResult {
  const content: CallToolResult['content'] = [];
  if (outcome.image) {
    content.push({
      type: 'image',
      data: outcome.image.data,
      mimeType: outcome.image.mimeType,
    });
  }
  const text =
    outcome.text !== undefined
      ? outcome.text
      : outcome.data !== undefined
        ? JSON.stringify(outcome.data)
        : '';
  content.push({ type: 'text', text });
  return {
    content,
    ...(outcome.data !== undefined ? { structuredContent: outcome.data } : {}),
    ...(outcome.isError ? { isError: true } : {}),
  };
}

/** Coalesces bursts of `session.changes` notifications onto a 25 ms timer. */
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

/** Attaches a dual-era MCP server factory to a byte-stream transport. */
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
