import type { CliConnectionFlags } from './daemon.ts';
import type { CliStdin } from './parse.ts';

export interface ChainStepPlan {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

export type CliPlan =
  | { kind: 'daemon'; rest: readonly string[] }
  | {
      kind: 'tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      shotOutputPath?: string;
      sourceCommand: string;
    }
  | {
      kind: 'close_by_tag';
      tag: string;
      force: boolean;
      timeout?: number;
    }
  | {
      kind: 'chain';
      steps: readonly ChainStepPlan[];
      stepTimeout?: number;
      stopOnInterrupted: boolean;
    }
  | { kind: 'tools' }
  | { kind: 'describe'; toolName: string }
  | { kind: 'resource_list' }
  | { kind: 'resource_read'; uri: string };

export interface BuiltCliCommand {
  plan: CliPlan;
  connection: CliConnectionFlags;
  jsonOut: boolean;
}

export interface CommandHelpSpec {
  readonly name: string;
  readonly group:
    'navigation' | 'observation' | 'interaction' | 'scripts' | 'telemetry' | 'protocol' | 'daemon';
  readonly summary: string;
  readonly usage: string;
  readonly options?: readonly string[];
  readonly notes?: readonly string[];
  /** Executable argv examples (without leading `stealthcdp`) verified by unit tests. */
  readonly examples: readonly (readonly string[])[];
  readonly boolFlags: readonly string[];
  readonly valueFlags: readonly string[];
  readonly multiValueFlags?: readonly string[];
}

export interface CommandContext {
  readonly cmd: string;
  readonly flags: Map<string, string | boolean>;
  readonly multiFlags: Map<string, string[]>;
  readonly positionals: readonly string[];
  readonly tabId?: string;
  readonly timeout?: number;
  readonly stdin: CliStdin;
  readonly signal?: AbortSignal;
  assertMaxPositionals(max: number, usage: string): void;
  assertNoRemainingFlags(label?: string): void;
}

export interface CommandDefinition {
  readonly spec: CommandHelpSpec;
  readonly build: (ctx: CommandContext) => Promise<CliPlan> | CliPlan;
}
