import { BrowserMcpSession } from '../mcp/session.ts';

export interface RuntimeResourceDescriptor {
  readonly name: string;
  readonly uri: string;
  readonly mimeType: string;
  readonly description: string;
}

export interface RuntimeResourceTemplateDescriptor {
  readonly name: string;
  readonly uriTemplate: string;
  readonly mimeType: string;
  readonly description: string;
}

export const RUNTIME_STATIC_RESOURCES: readonly RuntimeResourceDescriptor[] = [
  {
    name: 'state',
    uri: 'browser://state',
    mimeType: 'application/json',
    description: 'Lease-scoped browser state; page content is untrusted.',
  },
  {
    name: 'events',
    uri: 'browser://events',
    mimeType: 'application/json',
    description: 'Lease-scoped browser event log; page content is untrusted.',
  },
];

export const RUNTIME_RESOURCE_TEMPLATES: readonly RuntimeResourceTemplateDescriptor[] = [
  {
    name: 'tab-snapshot',
    uriTemplate: 'browser://tabs/{tabId}/snapshot',
    mimeType: 'text/plain',
    description: 'Interactive accessibility snapshot of a tab; page content is untrusted.',
  },
  {
    name: 'tab-network',
    uriTemplate: 'browser://tabs/{tabId}/network',
    mimeType: 'application/json',
    description: 'Recent recorded network entries for a tab.',
  },
  {
    name: 'tab-console',
    uriTemplate: 'browser://tabs/{tabId}/console',
    mimeType: 'application/json',
    description: 'Recent recorded console/log entries for a tab.',
  },
];

export interface ReadRuntimeResourceOptions {
  readonly defaultToolTimeout: number;
  readonly canCapture: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Single source of truth for reading lease-scoped browser resources (`browser://state`,
 * `browser://events`, and `browser://tabs/{tabId}/{snapshot|network|console}`).
 * Shared by both direct daemon RPC and the MCP server shell.
 */
export async function readRuntimeResource(
  session: BrowserMcpSession,
  uri: string,
  options: ReadRuntimeResourceOptions,
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  if (uri === 'browser://state') {
    return {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(session.status()) }],
    };
  }
  if (uri === 'browser://events') {
    return {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(session.eventLog()) }],
    };
  }

  const match = /^browser:\/\/tabs\/([^/]+)\/(snapshot|network|console)$/.exec(uri);
  if (!match) {
    throw new Error(`Unknown browser resource URI: ${uri}`);
  }
  let rawTabId: string;
  try {
    rawTabId = decodeURIComponent(match[1]!);
  } catch {
    throw new Error(`Invalid browser resource URI: ${uri}`);
  }
  const kind = match[2] as 'snapshot' | 'network' | 'console';
  const signal = options.signal ?? new AbortController().signal;

  session.assertNoRemoteHandoff();
  if (kind === 'snapshot') {
    return session.run(
      signal,
      async (runSignal) => {
        session.assertNoRemoteHandoff();
        const resolvedTab = await session.resolveTab(rawTabId, runSignal);
        const resolvedTabId = session.tabAlias(resolvedTab.id);
        const snap = await session.snapshot(
          resolvedTabId,
          { limit: 200, interactiveOnly: true, includeBoxes: false },
          { timeout: options.defaultToolTimeout, signal: runSignal },
          false,
        );
        return {
          contents: [{ uri, mimeType: 'text/plain', text: BrowserMcpSession.snapshotText(snap) }],
        };
      },
      { mode: 'tab', tabId: rawTabId },
    );
  }

  return session.run(
    signal,
    async (runSignal) => {
      session.assertNoRemoteHandoff();
      const resolvedTab = await session.resolveTab(rawTabId, runSignal);
      const resolvedTabId = session.tabAlias(resolvedTab.id);
      const text =
        kind === 'network'
          ? JSON.stringify(session.captured(resolvedTabId, undefined, 50, options.canCapture))
          : JSON.stringify(session.consoleRead(resolvedTabId, { limit: 50 }, options.canCapture));
      return {
        contents: [{ uri, mimeType: 'application/json', text }],
      };
    },
    { mode: 'read' },
  );
}
