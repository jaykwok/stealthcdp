import {
  acceptedContent,
  inputRequired,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { waitForHandoff, type RemoteHandoffOptions } from '../runtime/handoff.ts';
import { toMcpCallToolResult } from './internal.ts';
import type { BrowserSessionManager } from '../runtime/manager.ts';
import {
  result as opResult,
  toolError as opToolError,
  writeAnnotations,
} from '../runtime/ops/index.ts';
import type { BrowserMcpSession } from '../runtime/session.ts';

const result = (data: Record<string, unknown>, text?: string): CallToolResult =>
  toMcpCallToolResult(opResult(data, text));
const toolError = (error: unknown, extra?: Record<string, unknown>): CallToolResult =>
  toMcpCallToolResult(opToolError(error, extra));

export interface HandoffToolRegistrationContext {
  readonly server: McpServer;
  readonly session: BrowserMcpSession;
  readonly manager: BrowserSessionManager;
  readonly principal: string;
  readonly leaseId: string;
  readonly profile: 'modern' | '2025';
  readonly localHandoffAvailable: boolean;
  readonly remoteHandoffAvailable: boolean;
  readonly remoteOptions?: RemoteHandoffOptions;
  readonly handoffOrigin?: () => string | undefined;
  readonly optionalTabId: z.ZodType<string | undefined>;
  readonly timeout: z.ZodType<number>;
  readonly inLease: <T>(task: () => Promise<T>) => Promise<T>;
}

/** Registers the `browser_handoff` tool for local elicitation and/or remote HTTP viewer handoff. */
export function registerHandoffTool(ctx: HandoffToolRegistrationContext): void {
  const {
    server,
    session,
    manager,
    principal,
    leaseId,
    profile,
    localHandoffAvailable,
    remoteHandoffAvailable,
    remoteOptions,
    handoffOrigin,
    optionalTabId,
    timeout,
    inLease,
  } = ctx;

  const allowedModes = [
    ...(localHandoffAvailable ? (['elicit'] as const) : []),
    ...(remoteHandoffAvailable ? (['remote'] as const) : []),
  ] as ['elicit' | 'remote', ...('elicit' | 'remote')[]];
  const allowedActions = (remoteHandoffAvailable ? ['request', 'wait', 'cancel'] : ['request']) as [
    'request',
    ...('wait' | 'cancel')[],
  ];
  const defaultMode: 'elicit' | 'remote' = remoteHandoffAvailable ? 'remote' : 'elicit';

  const handoffSchema = z.strictObject({
    action: z
      .enum(allowedActions)
      .default('request')
      .describe(
        remoteHandoffAvailable
          ? 'request starts a handoff; wait polls/waits for remote handoff completion; cancel ends a remote handoff'
          : 'request starts a local human handoff',
      ),
    tabId: optionalTabId,
    mode: z
      .enum(allowedModes)
      .default(defaultMode)
      .describe(
        localHandoffAvailable && remoteHandoffAvailable
          ? 'elicit: local accessible browser window; remote: private HTTP viewer link'
          : remoteHandoffAvailable
            ? 'remote: private HTTP viewer link'
            : 'elicit: local accessible browser window',
      ),
    ...(remoteHandoffAvailable
      ? {
          handoffId: z
            .string()
            .uuid()
            .optional()
            .describe('Remote handoff ID for action="wait"|"cancel"'),
          resumeCondition: z
            .strictObject({
              url: z.string().min(1).max(8192).optional(),
              selector: z.string().min(1).max(2000).optional(),
              timeout: z.number().int().min(1).max(86_400_000),
            })
            .refine((c) => c.url !== undefined || c.selector !== undefined, 'Give url or selector')
            .optional(),
        }
      : {}),
    timeout,
  });

  function clientCapabilities(context: {
    mcpReq: { envelope?: unknown };
  }): ClientCapabilities | undefined {
    const envelope = context.mcpReq.envelope as
      { 'io.modelcontextprotocol/clientCapabilities'?: ClientCapabilities } | undefined;
    return profile === 'modern'
      ? envelope?.['io.modelcontextprotocol/clientCapabilities']
      : server.server.getClientCapabilities();
  }

  const handoffDescription =
    localHandoffAvailable && remoteHandoffAvailable
      ? 'Hand off manual interaction to a person without collecting credentials. action="request" starts an elicit (visible window) or remote (private one-time viewer link) handoff; action="wait" waits for a remote handoff to complete; action="cancel" ends an active remote handoff.'
      : remoteHandoffAvailable
        ? 'Hand off manual interaction to a person without collecting credentials via a private one-time remote HTTP viewer link. action="request" starts a remote handoff; action="wait" waits for completion; action="cancel" ends an active handoff.'
        : 'Hand off manual interaction to a person in the visible local browser window without collecting credentials.';

  server.registerTool(
    'browser_handoff',
    {
      description: handoffDescription,
      inputSchema: handoffSchema,
      annotations: writeAnnotations,
    },
    async (rawArgs, context): Promise<CallToolResult | InputRequiredResult> => {
      const args = rawArgs as {
        action: 'request' | 'wait' | 'cancel';
        tabId?: string;
        mode: 'elicit' | 'remote';
        handoffId?: string;
        resumeCondition?: { url?: string; selector?: string; timeout: number };
        timeout: number;
      };
      try {
        if (args.action === 'wait' || args.action === 'cancel') {
          if (!args.handoffId) {
            throw new TypeError(`browser_handoff action="${args.action}" requires handoffId`);
          }
          return await inLease(() =>
            session.interrupt(context.mcpReq.signal, async (signal) => {
              const handoff = manager.handoffs.get(args.handoffId!, principal, leaseId);
              if (!handoff) throw new Error('Unknown or expired handoff');
              if (args.action === 'cancel') await handoff.end('cancelled');
              else await waitForHandoff(handoff, args.timeout, signal);
              const status = handoff.status();
              return result(
                status.state === 'ended' && !handoff.tab.closed
                  ? { ...status, ...session.tabInfo(handoff.tab, 'compact') }
                  : { ...status },
              );
            }),
          );
        }

        const previous = context.mcpReq.requestState<string>();
        if (args.mode === 'elicit' && args.resumeCondition) {
          return toolError(new TypeError('resumeCondition applies to mode remote'));
        }

        if (args.mode === 'remote') {
          return await inLease(async () => {
            if (previous) {
              const handoff = manager.handoffs.get(previous, principal, leaseId);
              if (!handoff) throw new Error('Invalid or expired handoff state');
              const answer = context.mcpReq.inputResponses?.link as { action?: string } | undefined;
              if (answer?.action !== 'accept') {
                await handoff.end('cancelled');
                return result({
                  completed: false,
                  reason: 'Human interaction declined, cancelled or incomplete',
                });
              }
              const { handoffId, expiresAt } = handoff.status();
              return result({ handoffId, expiresAt });
            }
            session.assertNoRemoteHandoff();
            return session.run(context.mcpReq.signal, async (signal) => {
              session.assertNoRemoteHandoff();
              if (!remoteOptions)
                throw new Error('Remote handoff is off; the host must enable remoteHandoff');
              const origin = handoffOrigin?.();
              if (!origin) throw new Error('Remote handoff requires the HTTP service');
              const linkInResult = remoteOptions.linkInResult === true;
              if (!linkInResult && !clientCapabilities(context)?.elicitation?.url)
                throw new Error('Remote handoff requires the client elicitation.url capability');
              const tab = await session.resolveTab(args.tabId, signal);
              if (!tab.browser.input.blocked) {
                await tab.withInput(() => tab.bringToFront());
              } else {
                await tab.bringToFront();
              }
              session.forgetFrontTab();
              const release = manager.retain(principal, leaseId);
              let created: ReturnType<typeof manager.handoffs.create>;
              try {
                created = manager.handoffs.create({
                  tab,
                  displayTabId: session.tabAlias(tab.id),
                  principal,
                  leaseId,
                  options: remoteOptions,
                  resume: args.resumeCondition,
                  release,
                  changed: (type) => session.changed(type, tab.id),
                  onEnded: () => {
                    if (session.remote === handoff) session.remote = undefined;
                  },
                });
              } catch (error) {
                release();
                throw error;
              }
              const { handoff, token } = created;
              if (handoff.active) session.remote = handoff;
              const viewerUrl = `${origin}/handoff/${handoff.id}?token=${token}`;
              const { handoffId, expiresAt } = handoff.status();
              if (linkInResult) return result({ handoffId, expiresAt, url: viewerUrl });
              return inputRequired({
                requestState: handoff.id,
                inputRequests: {
                  link: inputRequired.elicitUrl({
                    message: 'Open this private link to operate the browser tab. It works once.',
                    url: viewerUrl,
                  }),
                },
              });
            });
          });
        }

        // mode === 'elicit'
        const run = previous ? session.interrupt.bind(session) : session.run.bind(session);
        return await inLease(() =>
          run(context.mcpReq.signal, async (signal) => {
            if (!previous) session.assertNoRemoteHandoff();
            const elicitation = clientCapabilities(context)?.elicitation;
            const legacyForm =
              profile === '2025' &&
              elicitation &&
              !('form' in elicitation) &&
              !('url' in elicitation);
            if (!elicitation?.form && !legacyForm)
              throw new Error('Human handoff requires the client elicitation.form capability');
            if (previous) {
              const tab = await session.resolveTab(args.tabId, signal);
              const tabAlias = session.tabAlias(tab.id);
              if (session.handoff(previous, tabAlias).completed) {
                return result({ completed: true, ...session.tabInfo(tab, 'compact') });
              }
              const response = acceptedContent(
                context.mcpReq.inputResponses,
                'finished',
                z.object({ finished: z.boolean() }),
              );
              if (!response?.finished) {
                return result({
                  completed: false,
                  reason: 'Human interaction declined, cancelled or incomplete',
                });
              }
              session.handoff(previous, tabAlias, true);
              return result({ completed: true, ...session.tabInfo(tab, 'compact') });
            }
            const tab = await session.resolveTab(args.tabId, signal);
            const targetId = session.tabAlias(tab.id);
            const token = session.beginHandoff(targetId);
            if (!tab.browser.input.blocked) {
              await tab.withInput(() => tab.bringToFront());
            } else {
              await tab.bringToFront();
            }
            session.forgetFrontTab();
            return inputRequired({
              requestState: token,
              inputRequests: {
                finished: inputRequired.elicit({
                  message:
                    'Use the browser window to finish the manual task. No credentials are requested here. Confirm when finished; automation will only read fresh page state.',
                  requestedSchema: z.object({ finished: z.boolean() }),
                }),
              },
            });
          }),
        );
      } catch (error) {
        return toolError(error);
      } finally {
        if (context.mcpReq.requestState<string>()) session.forgetFrontTab();
      }
    },
  );
}
