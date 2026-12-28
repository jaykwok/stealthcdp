import { z } from 'zod';
import {
  environmentSchema,
  geoipSchema,
  inputPolicySchema,
  opAdmin,
  storageNameSchema,
  storageTypesSchema,
  toolError,
  validateAdminCommand,
  writeAnnotations,
  type AdminCommand,
} from '../ops/index.ts';
import type { ToolRegistrationContext } from './shared.ts';

export function registerAdminOperations(ctx: ToolRegistrationContext): void {
  const { runner, nestedOptionalTabId, timeout, has, define } = ctx;
  const { ops, runTool } = runner;
  const { session, limit } = ops;
  const config = session.options;

  if (!has('browser_admin')) return;

  const adminCommands = [
    z.strictObject({ action: z.literal('close_browser') }),
    z.strictObject({ action: z.literal('input_policy_get'), tabId: nestedOptionalTabId }),
    z.strictObject({
      action: z.literal('input_policy_set'),
      tabId: nestedOptionalTabId,
      policy: inputPolicySchema,
    }),
    z.strictObject({
      action: z.literal('environment_inspect'),
      tabId: nestedOptionalTabId,
      worker: z.boolean().optional(),
      webgl: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal('environment_diagnose'),
      tabId: nestedOptionalTabId,
      worker: z.boolean().optional(),
      webgl: z.boolean().optional(),
      fontSelectors: z.array(z.string().max(2000)).max(16).optional(),
      network: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal('environment_set'),
      tabId: nestedOptionalTabId,
      environment: environmentSchema,
    }),
    z.strictObject({
      action: z.literal('environment_align'),
      tabId: nestedOptionalTabId,
      environment: config.geoIPResolver ? environmentSchema.optional() : environmentSchema,
      ...(config.geoIPResolver ? { geoip: geoipSchema.optional() } : {}),
      worker: z.boolean().optional(),
      webgl: z.boolean().optional(),
      fontSelectors: z.array(z.string().max(2000)).max(16).optional(),
      network: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal('storage_clear_site_data'),
      tabId: nestedOptionalTabId,
      domains: z.array(z.string().max(500)).max(50).optional(),
      origins: z.array(z.string().max(500)).max(50).optional(),
      excludeDomains: z.array(z.string().max(500)).max(50).optional(),
      excludeOrigins: z.array(z.string().max(500)).max(50).optional(),
      allKnown: z.boolean().optional(),
      openTabs: z.enum(['fail', 'close', 'blank']).optional(),
      types: storageTypesSchema.optional(),
    }),
    ...(config.stateDir
      ? [
          z.strictObject({
            action: z.literal('storage_save'),
            tabId: nestedOptionalTabId,
            name: storageNameSchema,
            include: z
              .array(z.enum(['sessionStorage', 'indexedDB']))
              .max(2)
              .optional(),
          }),
          z.strictObject({
            action: z.literal('storage_restore'),
            tabId: nestedOptionalTabId,
            name: storageNameSchema,
          }),
        ]
      : []),
  ] as const;

  define(
    'browser_admin',
    {
      description: config.stateDir
        ? 'Session administration: close_browser, input_policy_get/set, environment_inspect/diagnose/set/align, storage_clear_site_data, and storage_save/restore.'
        : 'Session administration: close_browser, input_policy_get/set, environment_inspect/diagnose/set/align, and storage_clear_site_data.',
      inputSchema: z.strictObject({
        command: z.discriminatedUnion(
          'action',
          adminCommands as unknown as [
            (typeof adminCommands)[number],
            ...(typeof adminCommands)[number][],
          ],
        ),
        timeout,
      }),
      annotations: writeAnnotations,
    },
    async (args, context) => {
      const cmd = args.command as AdminCommand;
      try {
        validateAdminCommand(ops, cmd);
      } catch (error) {
        return toolError(error);
      }
      const isExclusive =
        cmd.action === 'close_browser' ||
        cmd.action === 'storage_clear_site_data' ||
        cmd.action === 'storage_save' ||
        cmd.action === 'storage_restore';
      return runTool(context, (signal, exec) => opAdmin(ops, cmd, args.timeout, signal, exec), {
        mode: isExclusive ? 'exclusive' : 'tab',
        ...(cmd.action === 'close_browser' ? { blockInterrupts: true } : {}),
        ...('tabId' in cmd && !isExclusive ? { tabId: cmd.tabId } : {}),
        timeout: cmd.action === 'close_browser' && args.timeout >= limit ? undefined : args.timeout,
        label: `browser_admin (${cmd.action})`,
      });
    },
  );
}
