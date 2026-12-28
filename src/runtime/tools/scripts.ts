import { z } from 'zod';
import {
  fetchBodySchema,
  fetchHeadersSchema,
  fetchMethodSchema,
  fetchRejectContentTypesSchema,
  fetchSaveAsSchema,
  fetchUrlSchema,
  opFetch,
  validateFetchArgs,
  type FetchOpArgs,
} from '../fetch.ts';
import {
  actSnapshotSchema,
  opDownloads,
  opEvaluate,
  readAnnotations,
  saveAsArtifactSchema,
  scriptArgSchema,
  scriptFileSchema,
  scriptSourceSchema,
  toolError,
  validateDownloadsArgs,
  validateEvaluateArgs,
  writeAnnotations,
} from '../ops/index.ts';
import { frameIdSchema, frameLocatorSchema, refSchema } from '../targets.ts';
import type { ToolRegistrationContext } from './shared.ts';

export function registerScriptOperations(ctx: ToolRegistrationContext): void {
  const { runner, canSaveArtifacts, optionalTabId, timeout, has, define } = ctx;
  const { ops, runTool } = runner;
  const config = ops.session.options;

  if (has('browser_downloads')) {
    define(
      'browser_downloads',
      {
        description:
          'List, inspect, or wait for downloads in downloadDir (with path, sizeBytes, sha256). Explicit after/filter does not advance the per-tab cursor.',
        inputSchema: z.strictObject({
          action: z.enum(['list', 'wait', 'get']).default('list'),
          tabId: optionalTabId,
          after: z.number().int().min(0).optional(),
          filter: z
            .string()
            .min(1)
            .max(500)
            .optional()
            .describe('Substring or * glob matching file or suggestedFilename'),
          id: z.string().min(1).max(200).optional().describe('Download guid or sequence (for get)'),
          timeout,
        }),
        annotations: readAnnotations,
      },
      async (args, context) => {
        try {
          validateDownloadsArgs(args);
        } catch (error) {
          return toolError(error);
        }
        return runTool(context, (signal, exec) => opDownloads(ops, args, signal, exec), {
          interrupt: true,
          timeout: args.timeout,
          label: 'Downloads',
        });
      },
    );
  }

  if (has('browser_evaluate')) {
    const evalShape = {
      tabId: optionalTabId,
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      ref: refSchema.optional().describe('Optional element ref bound as el in the script'),
      script: scriptSourceSchema.optional(),
      ...(config.scriptDir ? { scriptFile: scriptFileSchema.optional() } : {}),
      arg: scriptArgSchema,
      world: z
        .enum(['isolated', 'main'])
        .default('isolated')
        .describe('isolated (default) or main'),
      ...(canSaveArtifacts ? { saveAs: saveAsArtifactSchema.optional() } : {}),
      snapshot: actSnapshotSchema,
      timeout,
    };
    const evalSourceDesc = config.scriptDir
      ? 'inline script or whitelisted scriptFile'
      : 'inline script';
    const evalSaveDesc = canSaveArtifacts ? ' Supports saveAs:{name} inside downloadDir.' : '';
    define(
      'browser_evaluate',
      {
        description: `Run async JS (${evalSourceDesc}) in Chrome (isolated world by default; return JSON/text/Blob/ArrayBuffer).${evalSaveDesc} Optional follow-up snapshot.`,
        inputSchema: z.strictObject(evalShape),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        const evalArgs = {
          ...(args as Omit<Parameters<typeof opEvaluate>[1], 'allowInline'>),
          allowInline: true,
        };
        let validated: ReturnType<typeof validateEvaluateArgs>;
        try {
          validated = validateEvaluateArgs(ops, evalArgs);
        } catch (error) {
          return toolError(error, { failedPhase: 'preflight', scriptCompleted: false });
        }
        return runTool(
          context,
          (signal, exec) => opEvaluate(ops, evalArgs, signal, exec, validated),
          {
            mode: 'tab',
            tabId: args.tabId,
            timeout: args.timeout,
            label: 'Script evaluation',
            onError: (error) =>
              toolError(error, { failedPhase: 'preflight', scriptCompleted: false }),
          },
        );
      },
    );
  }

  if (has('browser_fetch')) {
    const fetchShape = {
      tabId: optionalTabId,
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      url: fetchUrlSchema.describe('HTTP(S) URL or relative path resolved on the frame origin'),
      method: fetchMethodSchema.optional().describe('HTTP method (default GET)'),
      headers: fetchHeadersSchema.optional().describe('Optional request headers'),
      body: fetchBodySchema.optional().describe('Optional UTF-8 request body'),
      credentials: z
        .enum(['omit', 'same-origin', 'include'])
        .optional()
        .describe('Credentials mode (default same-origin)'),
      mode: z.enum(['cors', 'no-cors', 'same-origin']).optional(),
      cache: z
        .enum(['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached'])
        .optional(),
      redirect: z.enum(['follow', 'error', 'manual']).optional(),
      referrer: z.string().max(2048).optional(),
      referrerPolicy: z.string().max(64).optional(),
      responseType: z
        .enum(['text', 'json', 'base64'])
        .optional()
        .describe('Inline body decoding (default text; cannot combine with saveAs)'),
      maxBytes: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Maximum response body bytes (default 262144 inline; up to 100 MiB with saveAs)'),
      requireOk: z
        .boolean()
        .optional()
        .describe('Fail on non-2xx HTTP status (defaults to true with saveAs, false inline)'),
      rejectContentTypes: fetchRejectContentTypesSchema.optional(),
      ...(canSaveArtifacts ? { saveAs: fetchSaveAsSchema.optional() } : {}),
      timeout,
    };
    define(
      'browser_fetch',
      {
        description: canSaveArtifacts
          ? 'Execute an authenticated fetch() in the frame isolated world on the shared per-tab read lane (concurrent with other browser_fetch calls on the same tab). Supports inline text/json/base64 or streaming binary saveAs directly into downloadDir.'
          : 'Execute an authenticated fetch() in the frame isolated world on the shared per-tab read lane (concurrent with other browser_fetch calls on the same tab).',
        inputSchema: z.strictObject(fetchShape),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        const fetchArgs = args as FetchOpArgs;
        let validated: ReturnType<typeof validateFetchArgs>;
        try {
          validated = validateFetchArgs(ops, fetchArgs);
        } catch (error) {
          return toolError(error, { failedPhase: 'preflight' });
        }
        return runTool(
          context,
          (signal, exec) => opFetch(ops, fetchArgs, signal, exec, validated),
          {
            mode: 'tab_shared',
            tabId: fetchArgs.tabId,
            timeout: fetchArgs.timeout,
            label: 'Page fetch',
            onError: (error) => toolError(error, { failedPhase: 'preflight' }),
          },
        );
      },
    );
  }

  if (has('browser_run_script')) {
    const runScriptShape = {
      tabId: optionalTabId,
      frameId: frameIdSchema,
      frame: frameLocatorSchema.optional(),
      ref: refSchema.optional().describe('Optional element ref bound as el in the script'),
      scriptFile: scriptFileSchema,
      arg: scriptArgSchema,
      world: z.enum(['isolated', 'main']).default('isolated'),
      concurrency: z
        .enum(['serial', 'parallel'])
        .default('serial')
        .describe('serial (default) or parallel (shared read lane; no ref/snapshot)'),
      ...(canSaveArtifacts ? { saveAs: saveAsArtifactSchema.optional() } : {}),
      snapshot: actSnapshotSchema,
      timeout,
    };
    define(
      'browser_run_script',
      {
        description: canSaveArtifacts
          ? 'Run a host-whitelisted .js/.mjs script from scriptDir in Chrome without exposing arbitrary inline script evaluation. Supports arg, optional ref as el, world, concurrency, optional saveAs artifact writing, and optional follow-up snapshot.'
          : 'Run a host-whitelisted .js/.mjs script from scriptDir in Chrome without exposing arbitrary inline script evaluation. Supports arg, optional ref as el, world, concurrency, and optional follow-up snapshot.',
        inputSchema: z.strictObject(runScriptShape),
        annotations: writeAnnotations,
      },
      async (args, context) => {
        const evalArgs = {
          ...(args as Omit<Parameters<typeof opEvaluate>[1], 'allowInline'>),
          allowInline: false,
        };
        let validated: ReturnType<typeof validateEvaluateArgs>;
        try {
          validated = validateEvaluateArgs(ops, evalArgs);
        } catch (error) {
          return toolError(error, { failedPhase: 'preflight', scriptCompleted: false });
        }
        return runTool(
          context,
          (signal, exec) => opEvaluate(ops, evalArgs, signal, exec, validated),
          {
            mode: args.concurrency === 'parallel' ? 'tab_shared' : 'tab',
            tabId: args.tabId,
            timeout: args.timeout,
            label: 'Script evaluation',
            onError: (error) =>
              toolError(error, { failedPhase: 'preflight', scriptCompleted: false }),
          },
        );
      },
    );
  }
}
