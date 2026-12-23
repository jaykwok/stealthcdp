import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ToolExecution } from '../execution.ts';
import { renderConsoleEntries, renderNetworkEntries } from '../format.ts';
import { result, type McpOpsContext } from './schemas.ts';

export async function opNetworkRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    filter?: string;
    onlyErrors?: boolean;
    resourceTypes?: string[];
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.captured(
    tabAlias,
    {
      filter: args.filter,
      onlyErrors: args.onlyErrors,
      resourceTypes: args.resourceTypes,
      limit: args.limit,
    },
    50,
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderNetworkEntries(data));
}

export async function opNetworkBody(
  ops: McpOpsContext,
  args: { tabId?: string; requestId: string; maxBytes?: number },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = ops.session.tabAlias(tab.id);
  return result(
    await ops.session.networkBody(
      tabAlias,
      args.requestId,
      args.maxBytes,
      exec.remaining(signal),
      ops.canCapture,
    ),
  );
}

export async function opConsoleRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    levels?: Array<'verbose' | 'info' | 'warning' | 'error'>;
    onlyErrors?: boolean;
    filter?: string;
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.consoleRead(
    tabAlias,
    {
      levels: args.levels,
      onlyErrors: args.onlyErrors,
      filter: args.filter,
      limit: args.limit,
    },
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderConsoleEntries(data));
}

export async function opCapture(
  ops: McpOpsContext,
  args: {
    channel: 'network' | 'console';
    action: 'start' | 'stop' | 'clear';
    tabId?: string;
    includeRuntime?: boolean;
  },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  if (
    args.includeRuntime !== undefined &&
    (args.channel !== 'console' || args.action !== 'start')
  ) {
    throw new TypeError('includeRuntime is only supported for channel="console" action="start"');
  }
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = ops.session.tabAlias(tab.id);
  if (args.channel === 'network') {
    const capturing = await exec.runBounded(
      () => ops.session.capture(tabAlias, args.action),
      'Capture',
      signal,
    );
    return result({ tabId: tabAlias, channel: 'network', capturing });
  }
  const status = await ops.session.consoleCapture(
    tabAlias,
    args.action,
    { includeRuntime: args.includeRuntime },
    exec.remaining(signal),
  );
  return result({ tabId: tabAlias, channel: 'console', ...status });
}
