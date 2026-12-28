import type { CallToolResult } from '@modelcontextprotocol/server';
import { checkedInputPolicy, cloneInputPolicy, type InputPolicy } from '../../input/behavior.ts';
import type { Environment } from '../../page/tab.ts';
import { DispatchLedger, type ToolExecution } from '../execution.ts';
import { readState, writeState } from '../state.ts';
import { EnrichedStepError } from '../targets.ts';
import { opCloseBrowser } from './navigate.ts';
import { result, type McpOpsContext } from './schemas.ts';

const isEnvironmentMutation = (method: string): boolean => method.startsWith('Emulation.set');

const isStorageMutation = (method: string): boolean =>
  method === 'Storage.clearDataForOrigin' ||
  method === 'Storage.clearCookies' ||
  method === 'Storage.setCookies' ||
  method === 'Network.deleteCookies' ||
  method === 'Target.closeTarget' ||
  method === 'Page.navigate' ||
  method === 'Runtime.callFunctionOn';

async function runTrackedMutation<T>(
  task: () => Promise<T>,
  predicate: (method: string) => boolean,
  hint: string,
): Promise<T> {
  const ledger = new DispatchLedger();
  try {
    return await ledger.track(task, predicate);
  } catch (error) {
    if (ledger.retryForbidden) {
      throw new EnrichedStepError(error, ledger.errorFields({ hint }));
    }
    throw error;
  }
}

export type AdminCommand =
  | { action: 'close_browser' }
  | { action: 'input_policy_get'; tabId?: string }
  | { action: 'input_policy_set'; tabId?: string; policy: Record<string, unknown> }
  | { action: 'environment_inspect'; tabId?: string; worker?: boolean; webgl?: boolean }
  | {
      action: 'environment_diagnose';
      tabId?: string;
      worker?: boolean;
      webgl?: boolean;
      fontSelectors?: string[];
      network?: boolean;
    }
  | { action: 'environment_set'; tabId?: string; environment: Record<string, unknown> }
  | {
      action: 'environment_align';
      tabId?: string;
      environment?: Record<string, unknown>;
      geoip?: { address: string; fields: Array<'timezone' | 'geolocation'> };
      worker?: boolean;
      webgl?: boolean;
      fontSelectors?: string[];
      network?: boolean;
    }
  | {
      action: 'storage_clear_site_data';
      tabId?: string;
      domains?: string[];
      origins?: string[];
      excludeDomains?: string[];
      excludeOrigins?: string[];
      allKnown?: boolean;
      openTabs?: 'fail' | 'close' | 'blank';
      types?: Array<
        | 'cookies'
        | 'localStorage'
        | 'sessionStorage'
        | 'indexedDB'
        | 'cacheStorage'
        | 'serviceWorkers'
      >;
    }
  | {
      action: 'storage_save';
      tabId?: string;
      name: string;
      include?: Array<'sessionStorage' | 'indexedDB'>;
    }
  | { action: 'storage_restore'; tabId?: string; name: string };

export function validateAdminCommand(
  ops: Pick<McpOpsContext, 'effectiveReadOnly' | 'session'>,
  cmd: AdminCommand,
): void {
  switch (cmd.action) {
    case 'input_policy_set':
      if (ops.effectiveReadOnly) {
        throw new Error('Modifying input_policy is disabled in read-only mode');
      }
      checkedInputPolicy(cmd.policy as InputPolicy);
      return;
    case 'environment_set':
      if (ops.effectiveReadOnly) {
        throw new Error('Modifying environment is disabled in read-only mode');
      }
      return;
    case 'environment_align':
      if (ops.effectiveReadOnly) {
        throw new Error('Modifying environment is disabled in read-only mode');
      }
      if (!cmd.environment && !cmd.geoip) {
        throw new TypeError('environment align requires environment or geoip');
      }
      return;
    case 'storage_clear_site_data': {
      if (ops.effectiveReadOnly)
        throw new Error('browser_admin storage actions are disabled in read-only mode');
      const hasScope = Boolean(cmd.domains?.length || cmd.origins?.length);
      if (!hasScope && cmd.allKnown !== true) {
        throw new TypeError(
          'storage_clear_site_data requires domains, origins, or explicit allKnown: true',
        );
      }
      return;
    }
    case 'storage_save':
    case 'storage_restore':
      if (ops.effectiveReadOnly)
        throw new Error('browser_admin storage actions are disabled in read-only mode');
      if (!ops.session.options.stateDir) {
        throw new Error(
          'browser_admin storage actions are disabled; the host must configure stateDir',
        );
      }
      return;
    default:
      return;
  }
}

export async function opAdmin(
  ops: McpOpsContext,
  cmd: AdminCommand,
  timeout: number,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  validateAdminCommand(ops, cmd);
  const { session, guardAction, principal } = ops;
  const config = session.options;

  if (cmd.action === 'close_browser') {
    return opCloseBrowser(ops, { timeout }, signal, exec);
  }

  if (cmd.action === 'input_policy_get' || cmd.action === 'input_policy_set') {
    const tab = await exec.boundedSignal(
      (resolveSignal) => session.resolveTab(cmd.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
    const tabAlias = session.tabAlias(tab.id);
    if (cmd.action === 'input_policy_set') {
      const validated = checkedInputPolicy(cmd.policy as InputPolicy);
      await exec.guard(
        guardAction,
        {
          action: 'input_policy',
          tabId: tabAlias,
          tab,
          args: { subAction: 'set', tabId: cmd.tabId, policy: cmd.policy },
        },
        signal,
      );
      exec.remaining(signal);
      tab.setInputPolicy(validated);
    }
    return result({ tabId: tabAlias, policy: cloneInputPolicy(tab.inputBehavior.policy) });
  }

  if (
    cmd.action === 'environment_inspect' ||
    cmd.action === 'environment_diagnose' ||
    cmd.action === 'environment_set' ||
    cmd.action === 'environment_align'
  ) {
    const tab = await exec.boundedSignal(
      (resolveSignal) => session.resolveTab(cmd.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
    const tabAlias = session.tabAlias(tab.id);
    const host = config.environmentDiagnostics;
    if (cmd.action === 'environment_inspect') {
      const report = await tab.inspectEnvironment({
        worker: cmd.worker,
        webgl: cmd.webgl,
        ...exec.remaining(signal),
      });
      return result({ tabId: tabAlias, report });
    }
    if (cmd.action === 'environment_diagnose') {
      const inspectOpts = {
        worker: cmd.worker ?? host?.worker ?? true,
        webgl: cmd.webgl ?? host?.webgl ?? false,
        ...(cmd.fontSelectors ? { fontSelectors: cmd.fontSelectors } : {}),
        ...(cmd.network ? { httpProbe: host?.httpProbe, stunServers: host?.stunServers } : {}),
      };
      const diag = await tab.diagnoseEnvironment({ ...inspectOpts, ...exec.remaining(signal) });
      return result({
        tabId: tabAlias,
        diagnostic: diag,
        networkConfigured: !!(host?.httpProbe || host?.stunServers),
      });
    }
    if (cmd.action === 'environment_align') {
      const inspectOpts = {
        worker: cmd.worker ?? host?.worker ?? true,
        webgl: cmd.webgl ?? host?.webgl ?? false,
        ...(cmd.fontSelectors ? { fontSelectors: cmd.fontSelectors } : {}),
        ...(cmd.network ? { httpProbe: host?.httpProbe, stunServers: host?.stunServers } : {}),
      };
      await exec.guard(
        guardAction,
        {
          action: 'environment',
          tabId: tabAlias,
          tab,
          args: { subAction: 'align', ...cmd },
        },
        signal,
      );
      const aligned = await runTrackedMutation(
        () =>
          tab.alignEnvironment(
            {
              ...(cmd.environment ? { environment: cmd.environment as Environment } : {}),
              ...(cmd.geoip ? { geoip: cmd.geoip } : {}),
              inspect: inspectOpts,
              ...exec.remaining(signal),
            },
            config.geoIPResolver,
          ),
        isEnvironmentMutation,
        'Environment overrides were already dispatched; inspect the current environment before retrying.',
      );
      return result({ tabId: tabAlias, alignment: aligned });
    }
    await exec.guard(
      guardAction,
      {
        action: 'environment',
        tabId: tabAlias,
        tab,
        args: { subAction: 'set', tabId: cmd.tabId, environment: cmd.environment },
      },
      signal,
    );
    await runTrackedMutation(
      () => tab.setEnvironment(cmd.environment as Environment, exec.remaining(signal)),
      isEnvironmentMutation,
      'Environment overrides were already dispatched; inspect the current environment before retrying.',
    );
    return result({ tabId: tabAlias, state: tab.environmentState() });
  }

  // storage_clear_site_data | storage_save | storage_restore
  const tab = cmd.tabId
    ? await exec.boundedSignal(
        (resolveSignal) => session.resolveTab(cmd.tabId, resolveSignal),
        'Resolving active tab',
        signal,
      )
    : undefined;
  const browserContext = session.context(tab);
  const subAction =
    cmd.action === 'storage_clear_site_data'
      ? 'clear_site_data'
      : cmd.action === 'storage_save'
        ? 'save'
        : 'restore';
  await exec.guard(
    guardAction,
    {
      action: 'storage_state',
      ...(tab ? { tabId: session.tabAlias(tab.id), tab } : {}),
      args: { subAction, ...cmd },
    },
    signal,
  );
  if (cmd.action === 'storage_clear_site_data') {
    const cleared = await runTrackedMutation(
      () =>
        browserContext.clearSiteData({
          domains: cmd.domains,
          origins: cmd.origins,
          excludeDomains: cmd.excludeDomains,
          excludeOrigins: cmd.excludeOrigins,
          allKnown: cmd.allKnown === true,
          openTabs: cmd.openTabs,
          types: cmd.types,
          ...exec.remaining(signal),
        }),
      isStorageMutation,
      'Site data clearing was already dispatched; inspect storage state before retrying.',
    );
    return result({ cleared });
  }
  if (cmd.action === 'storage_save') {
    const saved = await exec.boundedSignal(
      (saveSignal) =>
        browserContext.storageState({
          include:
            cmd.include ??
            (['indexedDB', ...(tab ? (['sessionStorage'] as const) : [])] as Array<
              'sessionStorage' | 'indexedDB'
            >),
          signal: saveSignal,
        }),
      'Saving storage state',
      signal,
    );
    const saveLedger = new DispatchLedger();
    try {
      await exec.boundedSignal(
        (writeSignal) =>
          writeState(config.stateDir!, principal, cmd.name, saved, config.stateKey, {
            signal: writeSignal,
            onCommitStart: (commit) => {
              saveLedger.markDispatched();
              session.holdCurrent(commit);
            },
          }),
        'Writing storage state',
        signal,
      );
    } catch (error) {
      if (saveLedger.retryForbidden) {
        throw new EnrichedStepError(
          error,
          saveLedger.errorFields({
            hint: 'State file commit was already dispatched; inspect saved state before retrying.',
          }),
        );
      }
      throw error;
    }
    return result({
      saved: cmd.name,
      cookies: saved.cookies.length,
      origins: saved.origins.length,
    });
  }
  const loaded = await exec.runBounded(
    () => readState(config.stateDir!, principal, cmd.name, config.stateKey),
    'Reading storage state',
    signal,
  );
  await runTrackedMutation(
    () =>
      exec.boundedSignal(
        (restoreSignal) =>
          browserContext.restoreStorage(loaded, {
            ...(tab ? { sessionStorageTab: tab } : {}),
            signal: restoreSignal,
          }),
        'Restoring storage state',
        signal,
      ),
    isStorageMutation,
    'Storage restore was already dispatched; inspect storage state before retrying.',
  );
  return result({
    restored: cmd.name,
    cookies: loaded.cookies.length,
    origins: loaded.origins.length,
  });
}
