import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  Client,
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  SdkError,
  SdkErrorCode,
} from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { writeFileAtomic } from '../fs-utils.ts';
import { BrowserMcpSocketClientTransport } from '../mcp/socket.ts';
import { MAX_TIMEOUT } from '../utils.ts';
import { PACKAGE } from '../version.ts';
import type { BuiltCliCommand } from './commands.ts';
import {
  handleDaemonCommand,
  resolveCliConnection,
  type CliConnectionOverride,
  type CliOutput,
} from './daemon.ts';

function firstSentence(text: string | undefined): string {
  if (!text) return '';
  const idx = text.indexOf('. ');
  return idx > 0 ? text.slice(0, idx + 1) : text;
}

const preDispatchCallErrors = new WeakSet<Error>();

function markPreDispatchError(error: Error): Error {
  preDispatchCallErrors.add(error);
  return error;
}

function formatMissingToolError(
  toolName: string,
  sourceCommand: string,
  toolArgs: Record<string, unknown>,
  cause: unknown,
): Error {
  if (toolName === 'browser_run_script') {
    return markPreDispatchError(
      new Error(
        'Connected daemon does not expose "browser_run_script". Start the daemon with --script-dir <dir> --extensions run_script (run "stealthcdp daemon stop" first if a daemon is already running).',
        { cause },
      ),
    );
  }
  if (toolName === 'browser_evaluate' && sourceCommand === 'eval' && toolArgs.scriptFile) {
    return markPreDispatchError(
      new Error(
        'Connected daemon does not expose "browser_evaluate". If the daemon runs in whitelisted script mode, use "stealthcdp run <scriptFile>" instead; otherwise restart the daemon with the evaluate extension ("stealthcdp daemon stop").',
        { cause },
      ),
    );
  }
  if (toolName === 'browser_response_body') {
    return markPreDispatchError(
      new Error(
        'Connected daemon does not expose "browser_response_body". Restart the daemon with --allow-network-body and the network extension ("stealthcdp daemon stop").',
        { cause },
      ),
    );
  }
  return markPreDispatchError(
    new Error(
      `Connected daemon does not expose "${toolName}". Ensure the daemon uses the required toolset/extensions and matches StealthCDP ${PACKAGE.version}; run "stealthcdp daemon stop" to restart it after upgrading.`,
      { cause },
    ),
  );
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false;
  return (
    error === signal.reason ||
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof SdkError &&
      error.code === SdkErrorCode.RequestTimeout &&
      error.message === String(signal.reason))
  );
}

function extractReplyText(reply: CallToolResult): string {
  return reply.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
}

type ChainStepOutcome =
  | { readonly kind: 'success' }
  | { readonly kind: 'error'; readonly reason: 'error' }
  | { readonly kind: 'interrupted'; readonly reason: string }
  | { readonly kind: 'stopped-early'; readonly reason: string };

function classifyChainStepOutcome(tool: string, reply: CallToolResult): ChainStepOutcome {
  if (reply.isError === true) return { kind: 'error', reason: 'error' };
  const data = reply.structuredContent as Record<string, unknown> | undefined;
  if (!data) return { kind: 'success' };
  if (data.expectation === 'interrupted') {
    return { kind: 'interrupted', reason: 'interrupted' };
  }
  if (data.interruptedByDialog === true) {
    return { kind: 'interrupted', reason: 'dialog' };
  }
  if (data.stoppedEarly === true) {
    return { kind: 'stopped-early', reason: String(data.stopReason ?? 'stoppedEarly') };
  }
  if (
    tool === 'browser_act' &&
    (data.pending === true || (typeof data.pendingSteps === 'number' && data.pendingSteps > 0))
  ) {
    return { kind: 'interrupted', reason: 'pending' };
  }
  if (tool === 'browser_wait' && data.matched === false) {
    return { kind: 'interrupted', reason: 'wait-unmet' };
  }
  if (
    (tool === 'browser_act' ||
      (tool === 'browser_navigate' && data.navigated !== undefined) ||
      tool === 'browser_evaluate' ||
      tool === 'browser_run_script') &&
    (data.tabClosed === true ||
      data.snapshotSkipped === 'tabClosed' ||
      data.snapshotSkipped === 'dialog' ||
      (data.dialog !== undefined && data.dialog !== null))
  ) {
    return {
      kind: 'interrupted',
      reason:
        data.tabClosed === true || data.snapshotSkipped === 'tabClosed' ? 'tabClosed' : 'dialog',
    };
  }
  return { kind: 'success' };
}

function isUncertainCallError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(error, signal)) return true;
  if (error instanceof Error && preDispatchCallErrors.has(error)) return false;
  const code = (error as { code?: unknown } | null)?.code;
  // JSON-RPC MethodNotFound (-32601) and InvalidParams (-32602) reject before executing the tool.
  if (code === -32601 || code === -32602) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return !/does not expose|Invalid arguments|not found/i.test(msg);
}

// Allow time for the daemon to finish writing artifacts and return its receipt.
const TOOL_REPLY_GRACE_MS = 15_000;

async function callSingleTool(
  client: Client,
  toolName: string,
  toolArgs: Record<string, unknown>,
  sourceCommand: string,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const timeout = toolArgs.timeout;
  const requestTimeout =
    typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0
      ? Math.min(MAX_TIMEOUT, Math.max(DEFAULT_REQUEST_TIMEOUT_MSEC, timeout + TOOL_REPLY_GRACE_MS))
      : undefined;
  try {
    return (await client.callTool(
      { name: toolName, arguments: toolArgs },
      { signal, timeout: requestTimeout },
    )) as CallToolResult;
  } catch (callError) {
    if (isAbortError(callError, signal)) {
      throw new Error(
        `Request cancelled while executing "${toolName}"; remote action outcome may be unknown — inspect page state before retrying`,
        { cause: callError },
      );
    }
    const msg = callError instanceof Error ? callError.message : String(callError);
    if (/Tool .+ not found/i.test(msg)) {
      throw formatMissingToolError(toolName, sourceCommand, toolArgs, callError);
    }
    throw callError;
  }
}

export async function executeCliCommand(
  built: BuiltCliCommand,
  connection?: CliConnectionOverride,
  signal?: AbortSignal,
): Promise<CliOutput> {
  const { plan, jsonOut } = built;
  if (plan.kind === 'daemon') {
    return handleDaemonCommand(plan.rest);
  }

  // Reject interactive elicitation handoff BEFORE touching daemon/connection.
  if (plan.kind === 'tool' && plan.toolName === 'browser_handoff') {
    throw new Error(
      'Tool "browser_handoff" requires an interactive MCP client supporting elicitation (or HTTP remote handoff) and cannot be completed by the local CLI.',
    );
  }

  if (signal?.aborted) {
    throw new Error('CLI request cancelled before connecting');
  }

  const resolvedConn = await resolveCliConnection(built.connection, connection);
  const transport = new BrowserMcpSocketClientTransport({
    path: resolvedConn.path,
    token: resolvedConn.token,
    leaseId: resolvedConn.leaseId,
  });
  const client = new Client({ name: 'stealthcdp-cli', version: PACKAGE.version });
  const reqOpts = signal ? { signal } : undefined;

  try {
    await client.connect(transport);

    if (plan.kind === 'tools') {
      const { tools } = await client.listTools(undefined, reqOpts);
      const compact = tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      }));
      const stdout = jsonOut
        ? JSON.stringify({ tools: compact })
        : compact.map((t) => `${t.name}\t${firstSentence(t.description)}`).join('\n');
      return { exitCode: 0, stdout, data: { tools: compact } };
    }

    if (plan.kind === 'describe') {
      const { tools } = await client.listTools(undefined, reqOpts);
      const found = tools.find((tool) => tool.name === plan.toolName);
      if (!found) {
        const available = tools.map((t) => t.name).join(', ');
        const extra =
          plan.toolName === 'browser_run_script'
            ? ' (requires --script-dir <dir> --extensions run_script)'
            : plan.toolName === 'browser_response_body'
              ? ' (requires --allow-network-body and network extension)'
              : '';
        throw new Error(
          `Tool "${plan.toolName}" is not exposed by the connected daemon${extra}. Available tools: ${available || '(none)'}`,
        );
      }
      const detail = {
        name: found.name,
        description: found.description ?? '',
        inputSchema: found.inputSchema,
        ...(found.annotations ? { annotations: found.annotations } : {}),
      };
      const stdout = jsonOut
        ? JSON.stringify(detail)
        : [
            `${detail.name}`,
            detail.description,
            '',
            'inputSchema:',
            JSON.stringify(detail.inputSchema, null, 2),
          ].join('\n');
      return { exitCode: 0, stdout, data: detail };
    }

    if (plan.kind === 'resource_list') {
      const [{ resources }, { resourceTemplates }] = await Promise.all([
        client.listResources(undefined, reqOpts),
        client.listResourceTemplates(undefined, reqOpts),
      ]);
      const data = { resources, resourceTemplates };
      const stdout = jsonOut
        ? JSON.stringify(data)
        : [
            ...resources.map((r) => `${r.uri}\t${r.description ?? r.name}`),
            ...resourceTemplates.map((t) => `${t.uriTemplate}\t${t.description ?? t.name}`),
          ].join('\n');
      return { exitCode: 0, stdout, data };
    }

    if (plan.kind === 'resource_read') {
      const res = await client.readResource({ uri: plan.uri }, reqOpts);
      const data = { contents: res.contents };
      const text = res.contents
        .map((item) => ('text' in item ? item.text : `[binary ${item.mimeType ?? 'blob'}]`))
        .join('\n');
      const stdout = jsonOut ? JSON.stringify(data) : text;
      return { exitCode: 0, stdout, data };
    }

    if (plan.kind === 'close_by_tag') {
      const tabsReply = await callSingleTool(client, 'browser_tabs', {}, 'close', signal);
      if (tabsReply.isError) {
        const errText =
          extractReplyText(tabsReply) || JSON.stringify(tabsReply.structuredContent ?? {});
        return {
          exitCode: 1,
          stdout: '',
          stderr: jsonOut
            ? JSON.stringify(tabsReply.structuredContent ?? { text: errText })
            : errText,
          data: tabsReply.structuredContent,
        };
      }
      const statusData = (tabsReply.structuredContent ?? {}) as {
        sessionId?: string;
        tabs?: Array<{ tabId: string; tag?: string; protected?: boolean; owned?: boolean }>;
      };
      // Exact tag match only (never substring/glob matching on destructive close).
      const matchingTabs = (statusData.tabs ?? []).filter((t) => t.tag === plan.tag);
      const closed: string[] = [];
      const skippedProtected: Array<{ tabId: string; tag?: string }> = [];
      const skippedUnowned: Array<{ tabId: string; tag?: string }> = [];
      const skippedChanged: Array<{ tabId: string; reason: string; error: string }> = [];
      const failed: Array<{
        tabId: string;
        error: string;
        reason?: string;
        retryable?: boolean;
        uncertain?: boolean;
        hint?: string;
      }> = [];
      let cancelled = false;

      for (const tab of matchingTabs) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        if (tab.owned !== true) {
          skippedUnowned.push({ tabId: tab.tabId, ...(tab.tag ? { tag: tab.tag } : {}) });
          continue;
        }
        if (tab.protected && !plan.force) {
          skippedProtected.push({ tabId: tab.tabId, ...(tab.tag ? { tag: tab.tag } : {}) });
          continue;
        }
        const closeArgs: Record<string, unknown> = {
          tabId: tab.tabId,
          expectedTag: plan.tag,
          onlyOwned: true,
        };
        if (statusData.sessionId) closeArgs.expectedSessionId = statusData.sessionId;
        if (plan.force) closeArgs.force = true;
        if (plan.timeout !== undefined) closeArgs.timeout = plan.timeout;

        let closeReply: CallToolResult;
        try {
          closeReply = await callSingleTool(
            client,
            'browser_close_tab',
            closeArgs,
            'close',
            signal,
          );
        } catch (callErr) {
          const isCancel = Boolean(signal?.aborted) || isAbortError(callErr, signal);
          failed.push({
            tabId: tab.tabId,
            error: callErr instanceof Error ? callErr.message : String(callErr),
            uncertain: isUncertainCallError(callErr, signal),
          });
          if (isCancel) {
            cancelled = true;
            break;
          }
          continue;
        }

        if (closeReply.isError) {
          const errPayload = closeReply.structuredContent as
            | {
                reason?: string;
                message?: string;
                retryable?: boolean;
                dispatch?: string;
                hint?: string;
              }
            | undefined;
          const reason = errPayload?.reason;
          const errMsg =
            errPayload?.message ?? (extractReplyText(closeReply) || 'Failed to close tab');
          if (reason === 'tab-tag-mismatch' || reason === 'session-mismatch') {
            skippedChanged.push({ tabId: tab.tabId, reason, error: errMsg });
          } else if (reason === 'tab-unowned') {
            skippedUnowned.push({ tabId: tab.tabId, ...(tab.tag ? { tag: tab.tag } : {}) });
          } else if (reason === 'tab-protected') {
            skippedProtected.push({ tabId: tab.tabId, ...(tab.tag ? { tag: tab.tag } : {}) });
          } else {
            const uncertain =
              errPayload?.dispatch === 'sent' ||
              (errPayload?.retryable === false && /dispatched/i.test(errPayload.hint ?? ''));
            failed.push({
              tabId: tab.tabId,
              error: errMsg,
              ...(reason ? { reason } : {}),
              ...(typeof errPayload?.retryable === 'boolean'
                ? { retryable: errPayload.retryable }
                : {}),
              ...(uncertain ? { uncertain: true } : {}),
              ...(typeof errPayload?.hint === 'string' ? { hint: errPayload.hint } : {}),
            });
          }
        } else {
          closed.push(tab.tabId);
        }
      }

      const summary = {
        ...(statusData.sessionId ? { sessionId: statusData.sessionId } : {}),
        tag: plan.tag,
        matched: matchingTabs.length,
        closed,
        skippedProtected,
        skippedUnowned,
        ...(skippedChanged.length ? { skippedChanged } : {}),
        failed,
        ...(cancelled ? { cancelled: true } : {}),
      };
      const hasFailure = failed.length > 0 || cancelled;
      const textSummary = [
        `Closed ${closed.length}/${matchingTabs.length} tab(s) with exact tag ${JSON.stringify(plan.tag)}`,
        ...(skippedProtected.length
          ? [
              `Skipped ${skippedProtected.length} protected tab(s): ${skippedProtected.map((t) => t.tabId).join(', ')} (pass --force to close)`,
            ]
          : []),
        ...(skippedUnowned.length
          ? [
              `Skipped ${skippedUnowned.length} external (unowned) tab(s): ${skippedUnowned.map((t) => t.tabId).join(', ')} (close explicitly by tabId)`,
            ]
          : []),
        ...(skippedChanged.length
          ? [
              `Skipped ${skippedChanged.length} tab(s) whose tag/session changed concurrently: ${skippedChanged.map((t) => t.tabId).join(', ')}`,
            ]
          : []),
        ...(failed.length
          ? [
              `Failed ${failed.length} tab(s): ${failed.map((f) => `${f.tabId} (${f.error}${f.uncertain ? '; outcome uncertain' : ''})`).join('; ')}`,
            ]
          : []),
        ...(cancelled ? ['Cancelled before processing all matching tabs.'] : []),
      ].join('\n');
      const rendered = jsonOut ? JSON.stringify(summary) : textSummary;
      return {
        exitCode: hasFailure ? 1 : 0,
        stdout: hasFailure ? '' : rendered,
        ...(hasFailure ? { stderr: rendered } : {}),
        data: summary,
      };
    }

    if (plan.kind === 'chain') {
      const timeoutTools = new Set<string>();
      if (
        plan.stepTimeout !== undefined &&
        plan.steps.some((step) => !Object.hasOwn(step.args, 'timeout'))
      ) {
        // Tool schemas are strict and depend on the connected daemon's toolset.
        const { tools } = await client.listTools(undefined, reqOpts);
        for (const { name, inputSchema } of tools) {
          if (inputSchema.properties && Object.hasOwn(inputSchema.properties, 'timeout')) {
            timeoutTools.add(name);
          }
        }
      }
      const stepResults: Array<Record<string, unknown>> = [];
      let failedStepIndex: number | undefined;
      let stopReason: string | undefined;
      let interruptedSteps = 0;

      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i]!;
        if (signal?.aborted) {
          failedStepIndex = i;
          stopReason = 'cancelled';
          stepResults.push({
            index: i,
            tool: step.tool,
            ok: false,
            isError: true,
            error: `Request cancelled before chain step ${i} ("${step.tool}")`,
            uncertain: false,
          });
          break;
        }
        let reply: CallToolResult;
        try {
          const args =
            timeoutTools.has(step.tool) && !Object.hasOwn(step.args, 'timeout')
              ? { ...step.args, timeout: plan.stepTimeout }
              : step.args;
          reply = await callSingleTool(client, step.tool, args, 'chain', signal);
        } catch (callErr) {
          const isCancel = Boolean(signal?.aborted) || isAbortError(callErr, signal);
          failedStepIndex = i;
          stopReason = isCancel ? 'cancelled' : 'call_error';
          stepResults.push({
            index: i,
            tool: step.tool,
            ok: false,
            isError: true,
            error: callErr instanceof Error ? callErr.message : String(callErr),
            uncertain: isUncertainCallError(callErr, signal),
          });
          break;
        }

        const text = extractReplyText(reply);
        const data = reply.structuredContent as Record<string, unknown> | undefined;
        const outcome = classifyChainStepOutcome(step.tool, reply);
        const isInterruptedLike =
          outcome.kind === 'interrupted' || outcome.kind === 'stopped-early';
        if (isInterruptedLike) interruptedSteps++;

        const stepEntry: Record<string, unknown> = {
          index: i,
          tool: step.tool,
          ok: outcome.kind === 'success',
          ...(outcome.kind === 'error' ? { isError: true } : {}),
          ...(isInterruptedLike ? { interrupted: true, interruptReason: outcome.reason } : {}),
          ...(data !== undefined ? { result: data } : text ? { text } : {}),
        };
        stepResults.push(stepEntry);

        if (outcome.kind === 'error') {
          failedStepIndex = i;
          stopReason = 'error';
          break;
        }
        if (isInterruptedLike && plan.stopOnInterrupted) {
          failedStepIndex = i;
          stopReason = outcome.reason;
          break;
        }
      }

      const ok = stopReason === undefined;
      const completedSteps = stepResults.filter((r) => r.ok === true).length;
      const summary: Record<string, unknown> = {
        ok,
        completedSteps,
        executedSteps: stepResults.length,
        ...(interruptedSteps > 0 ? { interruptedSteps } : {}),
        totalSteps: plan.steps.length,
        ...(failedStepIndex !== undefined ? { failedStepIndex, stopReason } : {}),
        stepResults,
      };
      const rendered = jsonOut
        ? JSON.stringify(summary)
        : ok
          ? `Chain completed (${completedSteps}/${plan.steps.length} steps succeeded${interruptedSteps ? `, ${interruptedSteps} interrupted` : ''}).\n${JSON.stringify(summary)}`
          : `Chain stopped at step ${failedStepIndex} (${stopReason}; ${completedSteps}/${plan.steps.length} completed).\n${JSON.stringify(summary)}`;
      return {
        exitCode: ok ? 0 : 1,
        stdout: ok ? rendered : '',
        ...(ok ? {} : { stderr: rendered }),
        data: summary,
      };
    }

    // plan.kind === 'tool'
    const reply = await callSingleTool(
      client,
      plan.toolName,
      plan.toolArgs,
      plan.sourceCommand,
      signal,
    );

    const imageBlock = reply.content.find(
      (c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image',
    );
    let savedReceipt: { path: string; bytes: number; mimeType: string } | undefined;
    if (imageBlock && plan.shotOutputPath) {
      const targetFile = resolve(plan.shotOutputPath);
      const bytes = Buffer.from(imageBlock.data, 'base64');
      if (signal?.aborted) {
        throw new Error(
          `Remote screenshot succeeded (${imageBlock.mimeType}, ${bytes.length} bytes), but local save to "${targetFile}" was cancelled before committing`,
          { cause: signal.reason instanceof Error ? signal.reason : undefined },
        );
      }
      let commitStarted = false;
      try {
        await mkdir(dirname(targetFile), { recursive: true });
        await writeFileAtomic(targetFile, bytes, 0o600, {
          signal,
          onCommitStart: () => {
            commitStarted = true;
          },
        });
      } catch (saveError) {
        if (!commitStarted && isAbortError(saveError, signal)) {
          throw new Error(
            `Remote screenshot succeeded (${imageBlock.mimeType}, ${bytes.length} bytes), but local save to "${targetFile}" was cancelled before committing`,
            { cause: saveError },
          );
        }
        const msg = saveError instanceof Error ? saveError.message : String(saveError);
        throw new Error(
          `Remote screenshot succeeded (${imageBlock.mimeType}, ${bytes.length} bytes), but failed to write local file "${targetFile}": ${msg}`,
          { cause: saveError },
        );
      }
      savedReceipt = {
        path: targetFile,
        bytes: bytes.length,
        mimeType: imageBlock.mimeType,
      };
    }

    const textBlocks = extractReplyText(reply);
    const baseData = reply.structuredContent;
    const mergedData =
      savedReceipt !== undefined
        ? baseData && typeof baseData === 'object' && !Array.isArray(baseData)
          ? { ...(baseData as Record<string, unknown>), saved: savedReceipt }
          : { ...(textBlocks ? { text: textBlocks } : {}), saved: savedReceipt }
        : baseData;

    let outputText: string;
    if (jsonOut) {
      outputText = JSON.stringify(mergedData ?? { text: textBlocks });
    } else if (savedReceipt) {
      const savedLine = `Saved screenshot (${savedReceipt.mimeType}, ${savedReceipt.bytes} bytes) -> ${savedReceipt.path}`;
      outputText = textBlocks ? `${textBlocks}\n${savedLine}` : savedLine;
    } else {
      outputText = textBlocks || JSON.stringify(mergedData ?? {});
    }

    return {
      exitCode: reply.isError ? 1 : 0,
      stdout: reply.isError ? '' : outputText,
      ...(reply.isError ? { stderr: outputText } : {}),
      data: mergedData,
    };
  } finally {
    await client.close().catch(() => {});
  }
}
