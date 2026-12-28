import type { CliConnectionFlags, CliConnectionOverride } from '../daemon.ts';
import { parseNumberFlag, takeBoolFlag, takeStringFlag } from '../parse.ts';

export const CONN_BOOL = ['--json'] as const;
export const CONN_VALUE = ['--lease-id', '--socket-path', '--token-env'] as const;
export const TAB_TIMEOUT_VALUE = ['--tab-id', '--timeout'] as const;

export function takeConnectionFlags(
  flags: Map<string, string | boolean>,
  override?: CliConnectionOverride,
): {
  connection: CliConnectionFlags;
  jsonOut: boolean;
  tabId?: string;
  timeout?: number;
} {
  const jsonOut = takeBoolFlag(flags, '--json') === true;
  const leaseId = takeStringFlag(flags, '--lease-id') ?? override?.leaseId ?? 'cli';
  const explicitSocketPath = takeStringFlag(flags, '--socket-path');
  if (explicitSocketPath !== undefined && !explicitSocketPath.trim()) {
    throw new TypeError('Option --socket-path requires a non-empty path');
  }
  const socketPath = explicitSocketPath ?? override?.path;
  const tokenEnv = takeStringFlag(flags, '--token-env') ?? 'STEALTHCDP_MCP_TOKEN';
  const tabId = takeStringFlag(flags, '--tab-id');
  const timeoutRaw = takeStringFlag(flags, '--timeout');
  const timeout = timeoutRaw !== undefined ? parseNumberFlag('--timeout', timeoutRaw) : undefined;
  return {
    connection: { leaseId, socketPath, tokenEnv },
    jsonOut,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
}
