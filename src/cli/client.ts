import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { writeFileAtomic } from '../fs-utils.ts';
import { BrowserMcpSocketClientTransport } from '../mcp/socket.ts';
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

function formatMissingToolError(
  toolName: string,
  sourceCommand: string,
  toolArgs: Record<string, unknown>,
  cause: unknown,
): Error {
  if (toolName === 'browser_run_script') {
    return new Error(
      'Connected daemon does not expose "browser_run_script". Start the daemon with --script-dir <dir> --extensions run_script (run "stealthcdp daemon stop" first if a daemon is already running).',
      { cause },
    );
  }
  if (toolName === 'browser_evaluate' && sourceCommand === 'eval' && toolArgs.scriptFile) {
    return new Error(
      'Connected daemon does not expose "browser_evaluate". If the daemon runs in whitelisted script mode, use "stealthcdp run <scriptFile>" instead; otherwise restart the daemon with the evaluate extension ("stealthcdp daemon stop").',
      { cause },
    );
  }
  if (toolName === 'browser_response_body') {
    return new Error(
      'Connected daemon does not expose "browser_response_body". Restart the daemon with --allow-network-body and the network extension ("stealthcdp daemon stop").',
      { cause },
    );
  }
  return new Error(
    `Connected daemon does not expose "${toolName}". Ensure the daemon uses the required toolset/extensions and matches StealthCDP ${PACKAGE.version}; run "stealthcdp daemon stop" to restart it after upgrading.`,
    { cause },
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

    // plan.kind === 'tool'
    let reply: CallToolResult;
    try {
      reply = (await client.callTool(
        { name: plan.toolName, arguments: plan.toolArgs },
        reqOpts,
      )) as CallToolResult;
    } catch (callError) {
      if (isAbortError(callError, signal)) {
        throw new Error(
          `Request cancelled while executing "${plan.toolName}"; remote action outcome may be unknown — inspect page state before retrying`,
          { cause: callError },
        );
      }
      const msg = callError instanceof Error ? callError.message : String(callError);
      if (/Tool .+ not found/i.test(msg)) {
        throw formatMissingToolError(plan.toolName, plan.sourceCommand, plan.toolArgs, callError);
      }
      throw callError;
    }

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

    const textBlocks = reply.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n');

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
