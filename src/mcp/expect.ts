import { z } from 'zod';
import type { Tab } from '../page/tab.ts';
import { query } from '../dom/query.ts';
import { checkElementValueInPage, type ElementValueCheck } from '../dom/browser-runtime.ts';
import { StaleElementError, TimeoutError } from '../errors.ts';
import { isContextGone, isFrameGone, isNodeGone } from '../protocol/errors.ts';
import { budget, delay, poll } from '../utils.ts';
import type { BrowserMcpSession, DownloadEntry, Snapshot, SnapshotLandmark } from './session.ts';
import {
  EnrichedStepError,
  executeWaitCondition,
  frameIdSchema,
  refSchema,
  urlPatternMatches,
  type WaitConditionArgs,
} from './step-executor.ts';

export const locatorSchema = z.union([
  z.strictObject({
    role: z.string().min(1).max(100),
    name: z.string().max(1000).optional(),
    exact: z.boolean().optional(),
  }),
  z.strictObject({ css: z.string().min(1).max(2000) }),
  z.strictObject({ text: z.string().min(1).max(1000), exact: z.boolean().optional() }),
  z.strictObject({ xpath: z.string().min(1).max(2000) }),
]);

export type LocatorInput = z.infer<typeof locatorSchema>;

export const waitStateSchema = z.enum(['attached', 'visible', 'enabled', 'hidden', 'detached']);
export const loadStateSchema = z.enum([
  'interactive',
  'complete',
  'domcontentloaded',
  'load',
  'networkidle',
]);

const targetConditionSchema = z.strictObject({
  target: locatorSchema,
  state: waitStateSchema.optional(),
  frameId: frameIdSchema,
});

const refStateConditionSchema = z.strictObject({
  ref: refSchema,
  state: waitStateSchema.optional(),
  frameId: frameIdSchema,
});

const urlConditionSchema = z.strictObject({
  url: z.string().min(1).max(8192),
  frameId: frameIdSchema,
});

const textGoneConditionSchema = z.strictObject({
  textGone: z.string().min(1).max(1000),
  frameId: frameIdSchema,
});

const loadStateConditionSchema = z.strictObject({
  loadState: loadStateSchema,
  frameId: frameIdSchema,
});

export const conditionSchema = z.union([
  targetConditionSchema,
  refStateConditionSchema,
  urlConditionSchema,
  textGoneConditionSchema,
  loadStateConditionSchema,
]);

export type ConditionInput = z.infer<typeof conditionSchema>;

const modalExpectSchema = z.strictObject({
  modal: z.union([
    z.literal(true),
    z.strictObject({
      name: z.string().min(1).max(500).optional(),
      frameId: frameIdSchema,
    }),
  ]),
});

const newTabExpectSchema = z.strictObject({
  newTab: z.literal(true),
  url: z.string().min(1).max(8192).optional(),
});

const refValueExpectSchema = z.strictObject({
  ref: refSchema,
  value: z.string().max(100_000),
  stableMs: z.number().int().min(0).max(5_000).optional(),
});

const downloadExpectSchema = z.strictObject({
  download: z.union([
    z.literal(true),
    z.strictObject({
      filter: z.string().min(1).max(500).optional(),
    }),
  ]),
});

export function buildActExpectSchema(allowDownload: boolean) {
  return allowDownload
    ? z.union([
        targetConditionSchema,
        refValueExpectSchema,
        refStateConditionSchema,
        urlConditionSchema,
        textGoneConditionSchema,
        loadStateConditionSchema,
        modalExpectSchema,
        newTabExpectSchema,
        downloadExpectSchema,
      ])
    : z.union([
        targetConditionSchema,
        refValueExpectSchema,
        refStateConditionSchema,
        urlConditionSchema,
        textGoneConditionSchema,
        loadStateConditionSchema,
        modalExpectSchema,
        newTabExpectSchema,
      ]);
}

export type ActExpectInput =
  | ConditionInput
  | z.infer<typeof modalExpectSchema>
  | z.infer<typeof newTabExpectSchema>
  | z.infer<typeof refValueExpectSchema>
  | z.infer<typeof downloadExpectSchema>;

export interface ArmedExpectation {
  beforeTabIds: Set<string>;
  beforeDownloadSeq: number;
}

export function armExpectation(session: BrowserMcpSession): ArmedExpectation {
  return {
    beforeTabIds: new Set(session.tabs().map((t) => t.id)),
    beforeDownloadSeq: session.latestDownload,
  };
}

export interface ExpectationVerification {
  matched: boolean;
  kind: 'condition' | 'modal' | 'newTab' | 'value' | 'download';
  interruptedByDialog?: boolean;
  dialog?: unknown;
  modal?: SnapshotLandmark;
  newTab?: { tabId: string; url: string };
  download?: DownloadEntry;
  ref?: string;
  value?: string;
  valueMasked?: boolean;
  valueLength?: number;
  stableMs?: number;
  frameId?: string;
  detail?: Record<string, unknown>;
}

/** Matches `needle` strictly against `snap.activeDialog`'s accessible name or its own subtree nodes. */
function matchesActiveDialogSubtree(snap: Snapshot, needle: string): boolean {
  const dlg = snap.activeDialog;
  if (!dlg) return false;
  if (dlg.name.toLowerCase().includes(needle)) return true;
  const nodes = snap.nodes ?? [];
  const dialogIdx = nodes.findIndex((node) =>
    dlg.ref ? node.ref === dlg.ref : node.role === dlg.role && node.name === dlg.name,
  );
  if (dialogIdx < 0) return false;
  const dialogDepth = nodes[dialogIdx]!.depth ?? 0;
  for (let i = dialogIdx + 1; i < nodes.length; i++) {
    const child = nodes[i]!;
    if ((child.depth ?? 0) <= dialogDepth) break;
    if (child.name.toLowerCase().includes(needle)) return true;
  }
  return false;
}

/** Evaluates a structured `ConditionInput` against `tab` using the existing wait engine. */
export async function executeStructuredCondition(
  session: BrowserMcpSession,
  tab: Tab,
  condition: ConditionInput,
  waitOptions: { timeout: number; signal: AbortSignal },
): Promise<Record<string, unknown>> {
  const tabAlias = session.tabAlias(tab.id);
  if ('target' in condition && 'text' in condition.target) {
    const targetText = condition.target.text;
    const exactMatch = condition.target.exact === true;
    const desired = condition.state ?? 'visible';
    const useElementQuery =
      exactMatch || desired === 'attached' || desired === 'enabled' || desired === 'detached';
    if (useElementQuery) {
      const step = budget(waitOptions, `Wait for text (${desired})`);
      const wantAbsent = desired === 'hidden' || desired === 'detached';
      const visibilityFilter =
        desired === 'attached' || desired === 'detached'
          ? undefined
          : { visible: true, enabled: desired === 'enabled' ? true : undefined };
      const queryVisible = desired === 'attached' || desired === 'detached' ? false : true;
      let matchedEl: Awaited<ReturnType<typeof session.describe>> | undefined;
      await poll(
        async (pollStep) => {
          const openDialog = session.dialog(tab.id);
          if (openDialog) return { interrupted: true as const, dialog: openDialog };
          try {
            const frame = session.frame(tabAlias, condition.frameId);
            const elements = await query(
              frame,
              {
                text: targetText,
                ...(exactMatch ? { exact: true } : {}),
              },
              { limit: 1, visible: queryVisible, ...pollStep },
              undefined,
              visibilityFilter,
            );
            if (wantAbsent)
              return elements.length === 0 ? { interrupted: false as const } : undefined;
            if (!elements.length) return undefined;
            matchedEl = await session.describe(elements[0]!, pollStep);
            return { interrupted: false as const };
          } catch (error) {
            if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
              return undefined;
            throw error;
          }
        },
        step(),
        `text ${JSON.stringify(targetText)} (${desired})`,
      ).then((res) => {
        if (res.interrupted) {
          matchedEl = undefined;
        }
      });
      const openDialog = session.dialog(tab.id);
      if (openDialog) {
        return {
          matched: false,
          interruptedByDialog: true,
          tabId: tabAlias,
          url: tab.url,
          dialog: openDialog,
        };
      }
      return {
        matched: true,
        tabId: tabAlias,
        url: tab.url,
        state: desired,
        text: targetText,
        ...(matchedEl ? { element: matchedEl } : {}),
      };
    }
    const waitArgs: WaitConditionArgs =
      desired === 'hidden'
        ? { textGone: targetText, frameId: condition.frameId }
        : { text: targetText, frameId: condition.frameId };
    return executeWaitCondition(session, tab, waitArgs, waitOptions);
  }

  let waitArgs: WaitConditionArgs;
  if ('target' in condition) {
    const t = condition.target;
    const state = condition.state ?? 'visible';
    if ('css' in t) waitArgs = { css: t.css, state, frameId: condition.frameId };
    else if ('xpath' in t) waitArgs = { xpath: t.xpath, state, frameId: condition.frameId };
    else if ('role' in t) {
      waitArgs = {
        role: t.role,
        ...(t.name !== undefined ? { name: t.name } : {}),
        ...(t.exact !== undefined ? { exact: t.exact } : {}),
        state,
        frameId: condition.frameId,
      };
    } else {
      throw new TypeError('Unsupported locator in wait condition');
    }
  } else if ('ref' in condition) {
    waitArgs = {
      ref: condition.ref,
      state: condition.state ?? 'visible',
      frameId: condition.frameId,
    };
  } else if ('url' in condition) {
    waitArgs = { url: condition.url, frameId: condition.frameId };
  } else if ('textGone' in condition) {
    waitArgs = { textGone: condition.textGone, frameId: condition.frameId };
  } else {
    waitArgs = { loadState: condition.loadState, frameId: condition.frameId };
  }
  return executeWaitCondition(session, tab, waitArgs, waitOptions);
}

/** Verifies a post-action or post-navigation `expect` condition within the remaining timeout budget. */
export async function verifyExpectation(
  session: BrowserMcpSession,
  tab: Tab,
  expect: ActExpectInput,
  armed: ArmedExpectation,
  waitOptions: { timeout: number; signal: AbortSignal },
): Promise<ExpectationVerification> {
  const step = budget(waitOptions, 'Expectation');
  const tabAlias = session.tabAlias(tab.id);

  if ('download' in expect) {
    const filter = expect.download === true ? undefined : expect.download.filter;
    const download = await session.waitForDownload(tabAlias, armed.beforeDownloadSeq, step(), {
      filter,
      advanceCursor: false,
    });
    if (download.state !== 'completed') {
      throw new EnrichedStepError(
        new Error(
          `Expected completed download, got state="${download.state}" (${download.file || download.suggestedFilename})`,
        ),
        { download },
      );
    }
    return { matched: true, kind: 'download', download };
  }

  if ('newTab' in expect) {
    const found = await poll(
      async () => {
        for (const candidate of session.tabs()) {
          if (armed.beforeTabIds.has(candidate.id) || candidate.closed) continue;
          if (expect.url && !urlPatternMatches(expect.url, candidate.url)) continue;
          return candidate;
        }
        return undefined;
      },
      step(),
      expect.url ? `new tab matching ${JSON.stringify(expect.url)}` : 'new tab',
    );
    return {
      matched: true,
      kind: 'newTab',
      newTab: { tabId: session.tabAlias(found.id), url: found.url },
    };
  }

  if ('modal' in expect) {
    const modalName = expect.modal === true ? undefined : expect.modal.name;
    const modalFrameId = expect.modal === true ? undefined : expect.modal.frameId;
    const needle = modalName?.toLowerCase();
    const matched = await poll(
      async (pollStep) => {
        const native = session.dialog(tab.id);
        if (native) {
          if (!needle || native.message.toLowerCase().includes(needle)) {
            return { native };
          }
        }
        try {
          if (typeof session.findActiveModal === 'function') {
            return await session.findActiveModal(tabAlias, modalFrameId, needle, pollStep);
          }
          const snap = await session.snapshot(
            tabAlias,
            {
              frameId: modalFrameId,
              interactiveOnly: true,
              includeBoxes: false,
              limit: 200,
              offset: 0,
            },
            pollStep,
            false,
          );
          if (!snap.activeDialog) return undefined;
          if (!needle) return { modal: snap.activeDialog, frameId: snap.frameId };
          return matchesActiveDialogSubtree(snap, needle)
            ? { modal: snap.activeDialog, frameId: snap.frameId }
            : undefined;
        } catch (error) {
          if (error instanceof StaleElementError || isFrameGone(error) || isContextGone(error))
            return undefined;
          throw error;
        }
      },
      step(),
      modalName ? `modal matching ${JSON.stringify(modalName)}` : 'active modal dialog',
    );
    if ('native' in matched) {
      return { matched: true, kind: 'modal', dialog: matched.native };
    }
    return {
      matched: true,
      kind: 'modal',
      modal: matched.modal,
      frameId: matched.frameId,
    };
  }

  if ('ref' in expect && 'value' in expect) {
    const stableMs = expect.stableMs ?? 300;
    const sampleIntervalMs =
      stableMs > 0 ? Math.min(50, Math.max(15, Math.floor(stableMs / 4))) : 40;
    const deadline = performance.now() + waitOptions.timeout;
    let stableSince: number | undefined;
    let lastCheck: ElementValueCheck | undefined;
    let frameId: string | undefined;

    while (true) {
      waitOptions.signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;

      let check: ElementValueCheck | undefined;
      try {
        const element = session.element(tabAlias, expect.ref);
        frameId = session.frameAlias(element.frame.id);
        const raw = await element.evaluate(checkElementValueInPage, expect.value, {
          world: 'isolated',
          timeout: Math.max(1, Math.floor(remaining)),
          signal: waitOptions.signal,
        });
        if (raw && typeof raw === 'object' && typeof raw.matches === 'boolean') {
          check = raw;
        }
      } catch (error) {
        if (
          error instanceof StaleElementError ||
          isNodeGone(error) ||
          isFrameGone(error) ||
          isContextGone(error)
        ) {
          check = { connected: false, matches: false, isPassword: false, length: 0 };
        } else {
          throw error;
        }
      }

      lastCheck = check;
      const now = performance.now();
      if (check?.connected && check.matches) {
        stableSince ??= now;
        const heldMs = now - stableSince;
        if (stableMs === 0 || heldMs >= stableMs) {
          return {
            matched: true,
            kind: 'value',
            ref: expect.ref,
            ...(check.isPassword
              ? { valueMasked: true }
              : expect.value.length <= 120
                ? { value: expect.value }
                : { valueLength: expect.value.length }),
            stableMs,
            ...(frameId ? { frameId } : {}),
          };
        }
        const waitLeft = Math.min(sampleIntervalMs, stableMs - heldMs, deadline - now);
        if (waitLeft > 0) await delay(Math.ceil(waitLeft), waitOptions.signal);
      } else {
        stableSince = undefined;
        const waitLeft = Math.min(sampleIntervalMs, deadline - now);
        if (waitLeft <= 0) break;
        await delay(Math.ceil(waitLeft), waitOptions.signal);
      }
    }

    if (lastCheck?.isPassword) {
      throw new TimeoutError(
        `Expected password ref ${expect.ref} value to settle for ${stableMs}ms`,
      );
    }
    if (lastCheck?.preview !== undefined && expect.value.length <= 120) {
      throw new TimeoutError(
        `Expected ref ${expect.ref} value ${JSON.stringify(expect.value)} to settle for ${stableMs}ms, last observed ${JSON.stringify(lastCheck.preview)}`,
      );
    }
    throw new TimeoutError(
      `Expected ref ${expect.ref} value (length ${expect.value.length}) to settle for ${stableMs}ms${lastCheck ? `, last observed length ${lastCheck.length}` : ''}`,
    );
  }

  const detail = await executeStructuredCondition(session, tab, expect, waitOptions);
  return {
    matched: detail.matched === true,
    kind: 'condition',
    ...(detail.interruptedByDialog ? { interruptedByDialog: true, dialog: detail.dialog } : {}),
    detail,
  };
}
