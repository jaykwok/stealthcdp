import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Element } from '../../dom/element.ts';
import { query } from '../../dom/query.ts';
import { StaleElementError } from '../../errors.ts';
import { isFrameGone } from '../../protocol/errors.ts';
import {
  executeNormalizedWaitStep,
  normalizeCondition,
  waitForDocumentCondition,
  type ConditionInput,
  type NormalizedDocumentCondition,
} from '../conditions/index.ts';
import type { ToolExecution } from '../execution.ts';
import { renderFindElements, renderReadItems } from '../format.ts';
import { matchesPattern, type FrameLocator, type FrameTarget } from '../policy.ts';
import {
  locatorToSelector,
  normalizeLocator,
  validateFrameTarget,
  type LocatorInput,
  type NormalizedLocator,
} from '../targets.ts';
import { result, type McpOpsContext } from './schemas.ts';

export async function opTabs(
  ops: McpOpsContext,
  options: {
    filter?: string;
    tag?: string;
    onlyOwned?: boolean;
    onlyCurrentConnection?: boolean;
    verbose?: boolean;
  } = {},
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { filter, tag, onlyOwned, onlyCurrentConnection, verbose } = {
    filter: options.filter,
    tag: options.tag,
    onlyOwned: options.onlyOwned === true,
    onlyCurrentConnection: options.onlyCurrentConnection === true,
    verbose: options.verbose === true,
  };
  if (onlyCurrentConnection && !ops.connectionId) {
    throw new TypeError('onlyCurrentConnection requires a persistent socket or stdio connection');
  }
  const status = await ops.session.statusWithActivity(signal, verbose ? 'full' : 'compact');
  if (!filter && !tag && !onlyOwned && !onlyCurrentConnection) return result(status);
  const filtered = status.tabs.filter((t) => {
    if (filter && !matchesPattern(t.url, filter) && !matchesPattern(t.title ?? '', filter)) {
      return false;
    }
    if (tag && (!t.tag || !matchesPattern(t.tag, tag))) {
      return false;
    }
    if (onlyOwned && !t.owned) {
      return false;
    }
    if (
      onlyCurrentConnection &&
      ops.session.getTabMeta(t.tabId).creatorConnectionId !== ops.connectionId
    ) {
      return false;
    }
    return true;
  });
  const activeTabId =
    status.activeTabId && filtered.some((t) => t.tabId === status.activeTabId)
      ? status.activeTabId
      : null;
  return result({
    ...status,
    activeTabId,
    totalTabs: status.tabs.length,
    tabs: filtered,
  });
}

export interface ValidatedFindArgs {
  readonly normalizedTarget: NormalizedLocator;
  readonly frameTarget: FrameTarget;
}

export function validateFindArgs(args: {
  target: LocatorInput;
  frameId?: string;
  frame?: FrameLocator;
  allFrames: boolean;
}): ValidatedFindArgs {
  const normalizedTarget = normalizeLocator(args.target, 'browser_find.target');
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'browser_find.frame');
  if (args.allFrames && (args.frameId !== undefined || args.frame !== undefined)) {
    throw new TypeError('Give either "frameId"/"frame" or "allFrames", not both');
  }
  return { normalizedTarget, frameTarget };
}

export async function opFind(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    target: LocatorInput;
    frameId?: string;
    frame?: FrameLocator;
    allFrames: boolean;
    visible?: boolean;
    enabled?: boolean;
    limit?: number;
  },
  signal: AbortSignal,
  exec: ToolExecution,
  validated?: ValidatedFindArgs,
): Promise<CallToolResult> {
  const { normalizedTarget, frameTarget } = validated ?? validateFindArgs(args);
  const { session } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const waitStep = exec.step(signal);
  const findLimit = Math.min(args.limit ?? 20, 50);
  const frames = args.allFrames ? tab.frames : [session.resolveFrameTarget(tabAlias, frameTarget)];
  const collected: Element[] = [];
  const preKnownAx = new Map<Element, { role: string; name: string }>();
  for (const frame of frames) {
    if (collected.length >= findLimit) break;
    if (args.allFrames && frame.detached) continue;
    const remaining = findLimit - collected.length;
    const filterOpts = {
      limit: remaining,
      ...(args.visible !== undefined ? { visible: args.visible } : {}),
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
    };
    try {
      if (normalizedTarget.kind === 'role') {
        const matches = await session.findByRole(
          frame,
          {
            role: normalizedTarget.role,
            ...(normalizedTarget.name !== undefined ? { name: normalizedTarget.name } : {}),
            ...(normalizedTarget.exact !== undefined ? { exact: normalizedTarget.exact } : {}),
          },
          waitStep(),
          filterOpts,
        );
        for (const m of matches) {
          preKnownAx.set(m.element, { role: m.role, name: m.name });
          if (collected.length < findLimit) collected.push(m.element);
        }
      } else {
        const matches = await query(frame, locatorToSelector(normalizedTarget), {
          ...filterOpts,
          ...waitStep(),
        });
        for (const el of matches) {
          if (collected.length < findLimit) collected.push(el);
        }
      }
    } catch (error) {
      if (args.allFrames && (error instanceof StaleElementError || isFrameGone(error))) continue;
      throw error;
    }
  }
  exec.signal.throwIfAborted();
  if (frameTarget.frame && frames.length === 1) {
    session.assertLogicalFrameMatches(frames[0]!, frameTarget.frame, 'while finding elements');
  }
  const elements = await session.describeMany(
    collected,
    waitStep(),
    preKnownAx.size ? preKnownAx : undefined,
  );
  if (frameTarget.frame && frames.length === 1) {
    session.assertLogicalFrameMatches(frames[0]!, frameTarget.frame, 'while finding elements');
  }
  return result({ tabId: tabAlias, elements }, renderFindElements(tabAlias, elements));
}

export async function opRead(
  ops: McpOpsContext,
  args: { tabId?: string; refs: readonly string[] },
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  const { session } = ops;
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const items = await session.readRefs(tabAlias, args.refs, exec.remaining(signal));
  return result({ tabId: tabAlias, items }, renderReadItems(tabAlias, items));
}

export interface ValidatedWaitArgs {
  readonly normalizedCondition?: NormalizedDocumentCondition;
}

export function validateWaitArgs(args: {
  condition?: ConditionInput;
  ms?: number;
}): ValidatedWaitArgs {
  if (args.condition === undefined && args.ms === undefined) {
    throw new TypeError('browser_wait requires either "condition" or "ms"');
  }
  const normalizedCondition =
    args.condition !== undefined
      ? normalizeCondition(args.condition, 'browser_wait.condition')
      : undefined;
  return { normalizedCondition };
}

export async function opWaitStructured(
  ops: McpOpsContext,
  args: { tabId?: string; condition?: ConditionInput; ms?: number },
  signal: AbortSignal,
  exec: ToolExecution,
  validated?: ValidatedWaitArgs,
): Promise<CallToolResult> {
  const { normalizedCondition } = validated ?? validateWaitArgs(args);
  const tab = await exec.boundedSignal(
    (resolveSignal) => ops.session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  if (args.ms !== undefined && normalizedCondition === undefined) {
    const msStep = exec.remaining(signal);
    return result(
      await executeNormalizedWaitStep(
        ops.session,
        tab,
        { kind: 'delay', ms: args.ms },
        { timeout: msStep.timeout!, signal: msStep.signal! },
      ),
    );
  }
  if (args.ms !== undefined) {
    const msStep = exec.remaining(signal);
    const delayed = await executeNormalizedWaitStep(
      ops.session,
      tab,
      { kind: 'delay', ms: args.ms },
      { timeout: msStep.timeout!, signal: msStep.signal! },
    );
    if (delayed.interruptedByDialog) return result(delayed);
  }
  const condStep = exec.remaining(signal);
  return result(
    await waitForDocumentCondition(ops.session, tab, normalizedCondition!, {
      timeout: condStep.timeout!,
      signal: condStep.signal!,
    }),
  );
}
