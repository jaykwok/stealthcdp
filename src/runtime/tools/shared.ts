import { z } from 'zod';
import type { BrowserMcpExtension } from '../policy.ts';
import type { OpAnnotations, OpResult } from '../result.ts';
import type { OperationReqContext, RuntimeOperationRunner } from '../operations.ts';

export interface ToolRegistrationContext {
  readonly runner: RuntimeOperationRunner;
  readonly activeNames: ReadonlySet<string>;
  readonly extensions: ReadonlySet<BrowserMcpExtension>;
  readonly canSaveArtifacts: boolean;
  readonly autoConnectOnObserve: boolean;
  readonly observeRunOpts: { readonly open: true } | undefined;
  readonly requiredTabId: z.ZodString;
  readonly nestedOptionalTabId: z.ZodOptional<z.ZodString>;
  readonly optionalTabId: z.ZodOptional<z.ZodString>;
  readonly timeout: z.ZodDefault<z.ZodNumber>;
  readonly optionalTimeout: z.ZodOptional<z.ZodNumber>;
  has(name: string): boolean;
  define<T extends z.ZodRawShape>(
    name: string,
    spec: {
      description: string;
      inputSchema: z.ZodObject<T>;
      annotations: OpAnnotations;
    },
    execute: (args: z.infer<z.ZodObject<T>>, context: OperationReqContext) => Promise<OpResult>,
  ): void;
}
