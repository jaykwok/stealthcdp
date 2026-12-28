import { z } from 'zod';
import {
  opCapture,
  opConsoleRead,
  opNetworkBody,
  opNetworkRead,
  readAnnotations,
  toolError,
  writeAnnotations,
} from '../ops/index.ts';
import type { ToolRegistrationContext } from './shared.ts';

export function registerTelemetryOperations(ctx: ToolRegistrationContext): void {
  const { runner, extensions, observeRunOpts, optionalTabId, timeout, has, define } = ctx;
  const { ops, runTool } = runner;
  const config = ops.session.options;

  if (has('browser_network')) {
    define(
      'browser_network',
      {
        description: has('browser_capture')
          ? 'Read recorded network entries (status, method, durationMs, resourceType, URL) for a tab. Call browser_capture(channel="network", action="start") first to begin recording.'
          : 'Read recorded network entries (status, method, durationMs, resourceType, URL) for a tab when network capture has already been started in this session.',
        inputSchema: z.strictObject({
          tabId: optionalTabId,
          filter: z.string().max(500).optional(),
          onlyErrors: z.boolean().optional(),
          resourceTypes: z.array(z.string().max(64)).max(20).optional(),
          limit: z.number().int().min(1).max(200).default(50),
        }),
        annotations: readAnnotations,
      },
      async (args, context) =>
        runTool(context, (signal) => opNetworkRead(ops, args, signal), {
          ...observeRunOpts,
          mode: 'tab',
          tabId: args.tabId,
        }),
    );
  }

  if (has('browser_console')) {
    define(
      'browser_console',
      {
        description: has('browser_capture')
          ? 'Read recorded browser console/log entries for a tab. Call browser_capture(channel="console", action="start") first to begin recording.'
          : 'Read recorded browser console/log entries for a tab when console capture has already been started in this session.',
        inputSchema: z.strictObject({
          tabId: optionalTabId,
          levels: z
            .array(z.enum(['verbose', 'info', 'warning', 'error']))
            .max(4)
            .optional(),
          onlyErrors: z.boolean().optional(),
          filter: z.string().max(500).optional(),
          limit: z.number().int().min(1).max(200).default(50),
        }),
        annotations: readAnnotations,
      },
      async (args, context) =>
        runTool(context, (signal) => opConsoleRead(ops, args, signal), {
          ...observeRunOpts,
          mode: 'tab',
          tabId: args.tabId,
        }),
    );
  }

  if (has('browser_capture')) {
    const channels = [
      ...(extensions.has('network') ? (['network'] as const) : []),
      ...(extensions.has('console') ? (['console'] as const) : []),
    ] as ['network' | 'console', ...('network' | 'console')[]];
    const channelDesc =
      channels.length === 2
        ? 'Start, stop, or clear network or console telemetry recording on a tab. Stopping network capture cleanly releases the CDP Network domain when no other holders remain.'
        : channels[0] === 'network'
          ? 'Start, stop, or clear network telemetry recording on a tab. Stopping network capture cleanly releases the CDP Network domain when no other holders remain.'
          : 'Start, stop, or clear console telemetry recording on a tab.';
    define(
      'browser_capture',
      {
        description: channelDesc,
        inputSchema: z.strictObject({
          channel: z.enum(channels),
          action: z.enum(['start', 'stop', 'clear']),
          tabId: optionalTabId,
          ...(extensions.has('console') && config.allowConsoleRuntime
            ? { includeRuntime: z.boolean().optional() }
            : {}),
          timeout,
        }),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        const capArgs = args as Parameters<typeof opCapture>[1];
        if (
          capArgs.includeRuntime !== undefined &&
          (capArgs.channel !== 'console' || capArgs.action !== 'start')
        ) {
          return toolError(
            new TypeError('includeRuntime is only supported for channel="console" action="start"'),
          );
        }
        return runTool(context, (signal, exec) => opCapture(ops, capArgs, signal, exec), {
          mode: 'tab',
          tabId: args.tabId,
          timeout: args.timeout,
          label: 'Capture',
        });
      },
    );
  }

  if (has('browser_response_body')) {
    define(
      'browser_response_body',
      {
        description:
          'Read a captured HTTP response body by requestId (host-gated via allowNetworkBody).',
        inputSchema: z.strictObject({
          tabId: optionalTabId,
          requestId: z.string().min(1).max(200),
          maxBytes: z.number().int().min(0).max(131_072).optional(),
          timeout,
        }),
        annotations: readAnnotations,
      },
      async (args, context) =>
        runTool(context, (signal, exec) => opNetworkBody(ops, args, signal, exec), {
          mode: 'tab',
          tabId: args.tabId,
          timeout: args.timeout,
          label: 'Network body',
        }),
    );
  }
}
