import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Frame } from '../page/frames.ts';
import type { Environment, Tab } from '../page/tab.ts';
import type { Element } from '../dom/element.ts';
import { query } from '../dom/query.ts';
import { sanitizeDownloadFilename } from '../browser/download.ts';
import { writeFileAtomic } from '../fs-utils.ts';
import {
  ActionBlockedError,
  ActionabilityError,
  HandoffActiveError,
  StaleElementError,
  TimeoutError,
} from '../errors.ts';
import {
  checkedInputPolicy,
  cloneInputPolicy,
  InputActionError,
  InputBlockedError,
  type InputPolicy,
} from '../input/behavior.ts';
import { isFrameGone } from '../protocol/errors.ts';
import { bounded, budget, type WaitOptions } from '../utils.ts';
import { STATE_NAME_RE } from './auth.ts';
import {
  evaluateScript,
  MAX_ARGUMENT_LENGTH,
  MAX_SAVE_RESULT_LENGTH,
  MAX_SCRIPT_LENGTH,
} from './evaluate.ts';
import {
  renderConsoleEntries,
  renderFindElements,
  renderNetworkEntries,
  renderReadItems,
} from './format.ts';
import { markedScreenshot, renderMarksLegend } from './marks.ts';
import {
  ArtifactSaveError,
  MAX_STREAM_ARTIFACT_BYTES,
  resolveScriptFile,
  saveArtifactStream,
  saveEvaluateArtifact,
  validateSaveArtifactOptions,
  type SaveArtifactOptions,
} from './scripts.ts';
import {
  actWaitOutcomes,
  BrowserMcpSession,
  inputBlockedCause,
  matchesPattern,
  type BrowserActionContext,
  type SnapshotOptions,
} from './session.ts';
import { scaleForMaxWidth } from './snapshot.ts';
import { readState, writeState } from './state.ts';
import {
  delayPairSchema,
  EnrichedStepError,
  executeInteractionStep,
  executeWaitCondition,
  fillDelayPairSchema,
  inputWasSent,
  ModifierReleaseError,
  resolveSelector,
  stepsPairSchema,
  validateInteractionStep,
  type ExecutableStep,
} from './step-executor.ts';
import {
  armExpectation,
  executeStructuredCondition,
  verifyExpectation,
  type ActExpectInput,
  type ConditionInput,
  type LocatorInput,
} from './expect.ts';

export type SnapshotMode = 'interactive' | 'viewport' | 'full' | 'diff';

export const MAX_SCREENSHOT_BYTES = 4_500_000;

export const readAnnotations: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const writeAnnotations: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const navigateAnnotations: ToolAnnotations = {
  ...writeAnnotations,
  destructiveHint: false,
};

export const httpOrBlankUrl = z
  .string()
  .max(8192)
  .refine((value) => {
    if (value === 'about:blank') return true;
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, 'Use an absolute HTTP(S) URL or about:blank');

export const waitUntilSchema = z
  .enum(['commit', 'domcontentloaded', 'load', 'networkidle'])
  .default('load')
  .describe('Navigation milestone; networkidle waits for 500 ms without network requests');

export const waitForEnum = z.enum(['none', 'auto', 'settle', 'load']);
export const waitForDesc =
  'After acting: auto waits briefly for navigation; settle also waits for SPA DOM/resource quiet; load expects navigation; none returns immediately';

export const withSnapshotSchema = z
  .boolean()
  .default(false)
  .describe('Also return a fresh snapshot of the resulting page');

export const snapshotModeEnum = z.enum(['interactive', 'viewport', 'full', 'diff']);

export const snapshotModeSchema = snapshotModeEnum
  .default('interactive')
  .describe(
    'Snapshot mode when snapshot:true (start with interactive on a new page, then prefer diff for compact incremental updates; diff auto-falls back to interactive after navigation)',
  );

export const saveAsArtifactSchema = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(255)
      .describe('Plain destination file name inside downloadDir (no path separators)'),
    overwrite: z
      .boolean()
      .optional()
      .describe('When true, atomically replace an existing file instead of auto-suffixing'),
    encoding: z
      .enum(['auto', 'utf8', 'base64'])
      .optional()
      .describe(
        'How to encode a string return value (auto writes strings as utf8 and objects as JSON)',
      ),
  })
  .describe(
    'Write script output (JSON, text, base64, Blob, or ArrayBuffer) directly inside downloadDir',
  );

export const scriptArgSchema = z
  .unknown()
  .default(null)
  .refine((value) => {
    try {
      return (
        z.json().safeParse(value).success && JSON.stringify(value).length <= MAX_ARGUMENT_LENGTH
      );
    } catch {
      return false;
    }
  }, `arg must be JSON data within ${MAX_ARGUMENT_LENGTH} JSON characters`)
  .describe('JSON input available as arg in the script; defaults to null');

export const inputPolicySchema = z.strictObject({
  mode: z.enum(['instant', 'human']).optional(),
  seed: z.number().int().min(0).max(0xffff_ffff).optional(),
  moveDuration: delayPairSchema.optional(),
  moveSteps: stepsPairSchema.optional(),
  pause: delayPairSchema.optional(),
  pressDelay: delayPairSchema.optional(),
  keyDelay: delayPairSchema.optional(),
  scrollSteps: stepsPairSchema.optional(),
  wheelProfile: z.enum(['trackpad', 'wheel']).optional(),
  wheelNotch: z.number().min(1).max(1000).optional(),
  pointerGrid: z
    .union([
      z.literal('auto'),
      z.literal(false),
      z.strictObject({
        scale: z.number().min(0.25).max(20),
        phase: z.strictObject({ x: z.number(), y: z.number() }).optional(),
      }),
    ])
    .optional(),
  lateMoves: z.enum(['send', 'skip']).optional(),
  targetInset: z.number().min(0).max(0.45).optional(),
  typing: z.enum(['auto', 'keys', 'insertText']).optional(),
  scroll: z.enum(['auto', 'wheel', 'dom']).optional(),
  activateTab: z.enum(['auto', 'never']).optional(),
  fillCadence: z.enum(['instant', 'chunked', 'auto']).optional(),
  fillDelay: fillDelayPairSchema.optional(),
  presentationRecovery: z.union([z.literal(false), z.number().min(10).max(60_000)]).optional(),
});

export const environmentSchema = z.strictObject({
  viewport: z
    .strictObject({
      width: z.number().int().min(1).max(16384),
      height: z.number().int().min(1).max(16384),
      deviceScaleFactor: z.number().min(0).max(8).optional(),
      mobile: z.boolean().optional(),
      screenWidth: z.number().int().min(1).max(16384).optional(),
      screenHeight: z.number().int().min(1).max(16384).optional(),
    })
    .optional(),
  timezone: z.string().min(1).max(100).optional(),
  locale: z.string().min(1).max(64).optional(),
  acceptLanguage: z.string().min(1).max(200).optional(),
  userAgent: z.string().max(1000).optional(),
  geolocation: z
    .strictObject({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracy: z.number().min(0).max(100_000).optional(),
    })
    .optional(),
});

export const geoipSchema = z.strictObject({
  address: z.string().max(200),
  fields: z.array(z.enum(['timezone', 'geolocation'])).max(2),
});

export const storageTypesSchema = z
  .array(
    z.enum([
      'cookies',
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'cacheStorage',
      'serviceWorkers',
    ]),
  )
  .max(6);

export const storageNameSchema = z.string().regex(STATE_NAME_RE);

export const scriptSourceSchema = z.string().min(1).max(MAX_SCRIPT_LENGTH);
export const scriptFileSchema = z
  .string()
  .min(1)
  .max(500)
  .describe('Relative .js/.mjs path inside the host-configured scriptDir');

export function result(data: Record<string, unknown>, text?: string): CallToolResult {
  return {
    content: [{ type: 'text', text: text ?? JSON.stringify(data) }],
    structuredContent: data,
  };
}

function inputBlockedHint(error: InputBlockedError): string {
  return error.message.includes('still in progress')
    ? 'Input cleanup is still in progress; wait briefly and inspect page state before acting again.'
    : 'Input is blocked on this connection; inspect session state or open a new connection instead of refreshing refs.';
}

function classifyActionabilityHint(
  message: string,
  obscuredBy?: unknown,
): { retryable: boolean; hint: string } {
  if (/checkbox|radio|setChecked/i.test(message)) {
    return {
      retryable: false,
      hint: 'Use browser_act steps with action="check" or action="click" for checkboxes and radio buttons.',
    };
  }
  if (
    /cannot target|requires a <select>|not a <select>|select\(\)|available options/i.test(message)
  ) {
    return {
      retryable: false,
      hint: 'Wrong action or option for this control; use browser_act steps with action="click" or check available options.',
    };
  }
  if (obscuredBy || /obscured|intercept|hit-test|pointer/i.test(message)) {
    return {
      retryable: true,
      hint: 'Target is obscured (see obscuredBy if present); close the overlay, scroll, or wait for animations before retrying.',
    };
  }
  if (/disabled|readonly|read-only/i.test(message)) {
    return {
      retryable: false,
      hint: 'Target control is disabled or read-only; satisfy page prerequisites first.',
    };
  }
  return {
    retryable: true,
    hint: 'Ensure the element is visible, stable, and enabled, or refresh snapshot refs before retrying.',
  };
}

export function toolError(
  rawError: unknown,
  extraOverride?: Record<string, unknown>,
): CallToolResult {
  const error = rawError instanceof EnrichedStepError ? rawError.inner : rawError;
  const extra =
    rawError instanceof EnrichedStepError ? { ...rawError.extra, ...extraOverride } : extraOverride;
  const name = error instanceof Error ? error.name : 'Error';
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 4000);
  const stale =
    error instanceof StaleElementError
      ? error
      : error instanceof InputActionError && error.cause instanceof StaleElementError
        ? error.cause
        : undefined;
  const blockedCause = inputBlockedCause(error);
  const causeError =
    error instanceof InputActionError && error.cause instanceof Error
      ? error.cause.name
      : blockedCause?.name;
  let retryable = false;
  let hint: string | undefined;
  if (error instanceof InputActionError) {
    const sent = inputWasSent(error);
    if (error.cause instanceof InputBlockedError) {
      retryable = false;
      hint = inputBlockedHint(error.cause);
    } else if (!sent && error.cause instanceof ActionabilityError) {
      ({ retryable, hint } = classifyActionabilityHint(error.cause.message, extra?.obscuredBy));
    } else {
      retryable = !sent;
      hint = retryable
        ? 'No input events were dispatched; refresh snapshot/refs or adjust the target and retry.'
        : 'Some input events were already dispatched; inspect page state before acting again.';
    }
  } else if (error instanceof StaleElementError) {
    retryable = true;
    hint = extra?.staleCandidates
      ? 'Ref expired; see staleCandidates for live matching refs on the current page, or refresh page observation.'
      : 'Refresh page observation to get current refs.';
  } else if (error instanceof ActionabilityError) {
    ({ retryable, hint } = classifyActionabilityHint(message, extra?.obscuredBy));
  } else if (error instanceof TimeoutError) {
    const alreadyActed = message.startsWith('Action completed, but');
    retryable = !alreadyActed;
    hint = alreadyActed
      ? 'The action already ran; inspect page state before acting again.'
      : 'Wait for the page condition or increase timeout and retry.';
  } else if (error instanceof InputBlockedError) {
    retryable = false;
    hint = inputBlockedHint(error);
  } else if (error instanceof ActionBlockedError) {
    retryable = false;
    hint = error.hint ?? 'This action was blocked by host policy; do not attempt to bypass it.';
  } else if (error instanceof HandoffActiveError) {
    retryable = true;
    hint = 'Wait for the remote handoff to end with browser_handoff({ action: "wait" }).';
  }
  const effectiveHint =
    extra?.retryable === false && retryable && typeof extra.hint !== 'string'
      ? 'Earlier input or steps already ran; inspect page state before acting again.'
      : hint;
  const data: Record<string, unknown> = {
    error: name,
    message,
    retryable,
    ...(stale?.reason ? { reason: stale.reason } : {}),
    ...(error instanceof ActionBlockedError && error.reason ? { reason: error.reason } : {}),
    ...(error instanceof ActionBlockedError && error.action ? { action: error.action } : {}),
    ...(error instanceof HandoffActiveError && error.handoffId
      ? { handoffId: error.handoffId }
      : {}),
    ...(causeError ? { causeError } : {}),
    ...(blockedCause?.message ? { causeMessage: blockedCause.message } : {}),
    ...(error instanceof ModifierReleaseError
      ? {
          clickCompleted: error.clickCompleted,
          ...(error.cause instanceof Error
            ? { causeError: error.cause.name, causeMessage: error.cause.message }
            : {}),
        }
      : {}),
    ...(error instanceof InputActionError ? { partialInput: error.report } : {}),
    ...(effectiveHint ? { hint: effectiveHint } : {}),
    ...extra,
  };
  return { ...result(data), isError: true };
}

export async function saveScreenshotFile(
  dir: string | undefined,
  readOnly: boolean | undefined,
  name: string,
  bytes: Buffer,
): Promise<string> {
  if (!dir || readOnly)
    throw new Error('Saving screenshots requires downloadDir and non-readOnly mode');
  if (!name || sanitizeDownloadFilename(name, '') !== name)
    throw new TypeError('saveAs must be a plain file name');
  const resolvedDir = resolve(dir);
  await mkdir(resolvedDir, { recursive: true });
  const realDir = await realpath(resolvedDir);
  const dest = resolve(realDir, name);
  const rel = relative(realDir, dest);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.includes('/') ||
    rel.includes('\\') ||
    rel.includes(sep) ||
    isAbsolute(rel)
  ) {
    throw new TypeError('saveAs must be a plain file name');
  }
  await writeFileAtomic(dest, bytes, 0o600);
  return name;
}

export function snapshotOptionsForMode(
  mode: SnapshotMode,
  targetFrameId: string | undefined,
  rootRef: string | undefined,
  defaultIncludeBoxes: boolean,
): SnapshotOptions {
  const isInteractive = mode === 'interactive' || mode === 'diff';
  return {
    frameId: targetFrameId,
    root: rootRef,
    interactiveOnly: isInteractive,
    viewportOnly: mode === 'viewport',
    includeBoxes: isInteractive ? false : defaultIncludeBoxes,
    limit: 200,
    offset: 0,
  };
}

export interface McpOpsContext {
  session: BrowserMcpSession;
  principal: string;
  effectiveReadOnly: boolean;
  canCapture: boolean;
  defaultToolTimeout: number;
  chunkedToolTimeout: number;
  limit: number;
  defaultIncludeBoxes: boolean;
  guardAction: (ctx: BrowserActionContext) => Promise<void>;
}

export async function attachSnapshot(
  ops: McpOpsContext,
  tab: Tab,
  data: Record<string, unknown>,
  opts: {
    snapshot: boolean;
    snapshotMode: SnapshotMode;
    snapshotRoot?: string;
    preferredFrame?: Frame;
    expectModal?: { modal: import('./session.ts').SnapshotLandmark; frameId: string };
    waitStep: () => WaitOptions;
  },
): Promise<CallToolResult> {
  const { session, defaultIncludeBoxes } = ops;
  if (!opts.snapshot || tab.closed || session.dialog(tab.id)) return result(data);
  const preferred =
    opts.preferredFrame && !opts.preferredFrame.detached && tab.frames.includes(opts.preferredFrame)
      ? opts.preferredFrame.id
      : undefined;
  const capture = (targetFrameId?: string, rootRef?: string, mode = opts.snapshotMode) =>
    session.snapshot(
      tab.id,
      snapshotOptionsForMode(mode, targetFrameId, rootRef, defaultIncludeBoxes),
      opts.waitStep(),
    );

  // Explicit `snapshotRoot: "activeDialog"` MUST stay scoped to the active modal subtree and never
  // silently fall back to a full-page snapshot (which would defeat token bounding).
  if (opts.snapshotRoot === 'activeDialog') {
    try {
      let modalRef = opts.expectModal?.modal.ref ?? undefined;
      let modalFrameId = opts.expectModal?.frameId;
      let matchedWithoutRef = Boolean(opts.expectModal && !modalRef);
      if (!opts.expectModal) {
        let found = await session.findActiveModal(tab.id, preferred, undefined, opts.waitStep());
        if (!found && preferred && preferred !== tab.mainFrame.id) {
          found = await session.findActiveModal(
            tab.id,
            tab.mainFrame.id,
            undefined,
            opts.waitStep(),
          );
        }
        matchedWithoutRef = Boolean(found && !found.modal.ref);
        modalRef = found?.modal.ref ?? undefined;
        modalFrameId = found?.frameId;
      }
      if (!modalRef) {
        return result({
          ...data,
          snapshotError: matchedWithoutRef
            ? 'Active modal dialog matched without a DOM ref for snapshotRoot="activeDialog"; run browser_snapshot to observe the page'
            : 'No active modal dialog found for snapshotRoot="activeDialog"; run browser_snapshot to observe the page',
        });
      }
      const modeForRoot: SnapshotMode =
        opts.snapshotMode === 'diff' ? 'interactive' : opts.snapshotMode;
      const snapshot = await session.snapshot(
        tab.id,
        {
          ...snapshotOptionsForMode(modeForRoot, modalFrameId, modalRef, defaultIncludeBoxes),
          requireActiveDialogRoot: true,
        },
        opts.waitStep(),
      );
      const enriched = snapshot.activeDialog
        ? { ...data, activeDialog: snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return result({
        ...data,
        snapshotError: `${detail}; run browser_snapshot to observe the page`,
      });
    }
  }

  const useDiff = opts.snapshotMode === 'diff' && !opts.snapshotRoot;
  const captureDiff = (targetFrameId?: string) => {
    const base = snapshotOptionsForMode('diff', targetFrameId, undefined, defaultIncludeBoxes);
    const inherited = session.latestInteractiveDiffScope(tab.id, targetFrameId);
    const diffOpts: SnapshotOptions = inherited
      ? {
          ...base,
          excludeDisabled: inherited.excludeDisabled,
          limit: inherited.limit,
          includeBoxes: inherited.includeBoxes,
        }
      : base;
    return session.snapshotDiff(tab.id, diffOpts, opts.waitStep());
  };
  const withFallback = async <T>(
    canRetry: boolean,
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await primary();
    } catch (error) {
      if (canRetry && error instanceof StaleElementError && !tab.closed) return fallback();
      throw error;
    }
  };
  try {
    if (useDiff) {
      const outcome = await withFallback(
        Boolean(preferred),
        () => captureDiff(preferred),
        () => captureDiff(undefined),
      );
      if (outcome.isDiff) {
        const enriched = outcome.snapshot.activeDialog
          ? { ...data, activeDialog: outcome.snapshot.activeDialog }
          : data;
        return result(
          { ...enriched, snapshotDiff: outcome.diff },
          `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotDiffText(outcome.diff)}`,
        );
      }
      const enriched = outcome.snapshot.activeDialog
        ? { ...data, activeDialog: outcome.snapshot.activeDialog }
        : data;
      return result(
        { ...enriched, snapshot: outcome.snapshot },
        `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(outcome.snapshot)}`,
      );
    }
    const snapshot = await withFallback(
      Boolean(preferred || opts.snapshotRoot),
      () => capture(preferred, opts.snapshotRoot),
      () => capture(undefined, undefined),
    );
    const enriched = snapshot.activeDialog
      ? { ...data, activeDialog: snapshot.activeDialog }
      : data;
    return result(
      { ...enriched, snapshot },
      `${JSON.stringify(enriched)}\n\n${BrowserMcpSession.snapshotText(snapshot)}`,
    );
  } catch (error) {
    return result({
      ...data,
      snapshotError: error instanceof Error ? error.message : String(error),
    });
  }
}

function isSameDocumentUrl(current: string, target: string): boolean {
  if (current === target) return true;
  try {
    const a = new URL(current);
    const b = new URL(target);
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export async function opTabs(
  ops: McpOpsContext,
  filterOrOptions: string | { filter?: string; verbose?: boolean } | undefined,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { filter, verbose } =
    typeof filterOrOptions === 'string'
      ? { filter: filterOrOptions, verbose: false }
      : { filter: filterOrOptions?.filter, verbose: filterOrOptions?.verbose === true };
  const status = await ops.session.statusWithActivity(signal, verbose ? 'full' : 'compact');
  if (!filter) return result(status);
  const filtered = status.tabs.filter(
    (t) => matchesPattern(t.url, filter) || matchesPattern(t.title ?? '', filter),
  );
  return result({
    ...status,
    totalTabs: status.tabs.length,
    tabs: filtered,
  });
}

export async function opNavigate(
  ops: McpOpsContext,
  args: {
    action: 'open' | 'goto' | 'back' | 'forward' | 'reload' | 'close_tab' | 'close_browser';
    tabId?: string;
    url?: string;
    background?: boolean;
    waitUntil: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
    reloadIfSameDocument?: boolean;
    expect?: ConditionInput;
    snapshot: boolean;
    snapshotMode: SnapshotMode;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction, limit } = ops;
  const navAction = args.action;
  if (args.background !== undefined && navAction !== 'open') {
    throw new TypeError('background is only supported with action="open"');
  }
  const navTimeout =
    (navAction === 'close_tab' || navAction === 'close_browser') && args.timeout >= limit
      ? undefined
      : args.timeout;
  const waitStep = budget({ timeout: navTimeout, signal }, `browser_navigate (${navAction})`);

  const finishWithExpect = async (tab: Tab, baseData: Record<string, unknown>) => {
    let payload = baseData;
    if (args.expect) {
      try {
        const step = waitStep();
        const detail = await executeStructuredCondition(session, tab, args.expect, {
          timeout: step.timeout ?? args.timeout,
          signal: step.signal!,
        });
        payload = {
          ...baseData,
          expectation: detail.matched === true ? 'met' : 'interrupted',
          verification: detail,
        };
      } catch (error) {
        return toolError(error, {
          dispatch: 'sent',
          actionCompleted: true,
          failedPhase: 'expect',
          expectation: error instanceof TimeoutError ? 'timeout' : 'failed',
          retryable: false,
          ...baseData,
        });
      }
    }
    return attachSnapshot(ops, tab, payload, {
      snapshot: args.snapshot,
      snapshotMode: args.snapshotMode,
      waitStep,
    });
  };

  switch (navAction) {
    case 'open': {
      const targetUrl = args.url ?? 'about:blank';
      await guardAction({ action: 'open', args, signal });
      const tab = await session.newTab(signal, targetUrl, {
        waitUntil: args.waitUntil,
        ...(args.background ? { background: true } : {}),
        ...waitStep(),
      });
      return finishWithExpect(tab, session.tabInfo(tab, 'compact'));
    }
    case 'goto': {
      if (!args.url) throw new TypeError('browser_navigate action="goto" requires url');
      const tab = await session.resolveTab(args.tabId, signal);
      await guardAction({
        action: 'goto',
        tabId: session.tabAlias(tab.id),
        tab,
        args,
        signal,
      });
      const genBefore = tab.mainFrame.generation;
      if (args.reloadIfSameDocument && isSameDocumentUrl(tab.url, args.url)) {
        if (tab.url !== args.url) {
          await tab.goto(args.url, { waitUntil: args.waitUntil, ...waitStep() });
        }
        // Only reload when goto did NOT already trigger a full document replacement.
        if (!tab.closed && tab.mainFrame.generation === genBefore) {
          await guardAction({
            action: 'reload',
            tabId: session.tabAlias(tab.id),
            tab,
            args,
            signal,
          });
          await tab.reload({ waitUntil: args.waitUntil, ...waitStep() });
        }
      } else {
        await tab.goto(args.url, { waitUntil: args.waitUntil, ...waitStep() });
      }
      return finishWithExpect(tab, session.tabInfo(tab, 'compact'));
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const tab = await session.resolveTab(args.tabId, signal);
      await guardAction({
        action: navAction,
        tabId: session.tabAlias(tab.id),
        tab,
        args,
        signal,
      });
      const navOpts = { waitUntil: args.waitUntil, ...waitStep() };
      const moved =
        navAction === 'reload'
          ? await tab.reload(navOpts)
          : await tab.go(navAction === 'back' ? -1 : 1, navOpts);
      return finishWithExpect(tab, {
        moved: moved !== undefined,
        ...session.tabInfo(tab, 'compact'),
      });
    }
    case 'close_tab': {
      if (!args.tabId) {
        throw new TypeError('close_tab requires an explicit tabId (e.g. "t1")');
      }
      if (args.tabId === 'active') {
        throw new TypeError(
          'browser_close_tab requires an explicit tabId such as "t1", not "active"',
        );
      }
      const tab = await session.resolveTab(args.tabId, signal);
      const closed = session.tabAlias(tab.id);
      await guardAction({ action: 'close_tab', tabId: closed, tab, args, signal });
      const closeWait = waitStep();
      try {
        await bounded(tab.close(), closeWait, 'Closing tab');
      } catch (closeError) {
        if (closeError instanceof TimeoutError) {
          return toolError(closeError, {
            retryable: false,
            hint: 'Close tab was already dispatched; check open tabs before acting again.',
          });
        }
        throw closeError;
      }
      return result({ closed });
    }
    case 'close_browser': {
      await guardAction({ action: 'close_browser', args, signal });
      waitStep();
      await session.release();
      return result({ connected: false });
    }
  }
}

export async function opSnapshot(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    mode: SnapshotMode;
    frameId?: string;
    root?: string;
    includeBoxes?: boolean;
    excludeDisabled?: boolean;
    since?: string;
    includeViewportChurn?: boolean;
    limit?: number;
    offset: number;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, defaultIncludeBoxes } = ops;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  const useDiff = args.mode === 'diff' || args.since !== undefined;
  const effectiveInteractive = args.mode === 'interactive' || args.mode === 'diff';
  const effectiveViewport = args.mode === 'viewport';
  const inheritedScope =
    args.mode === 'diff' && args.since === undefined && !args.root && args.offset === 0
      ? session.latestInteractiveDiffScope(tabAlias, args.frameId)
      : undefined;
  const effectiveBoxes =
    args.includeBoxes ??
    inheritedScope?.includeBoxes ??
    (effectiveInteractive ? false : defaultIncludeBoxes);
  const effectiveExcludeDisabled = args.excludeDisabled ?? inheritedScope?.excludeDisabled;
  const effectiveLimit = args.limit ?? inheritedScope?.limit ?? 200;
  const snapOpts: SnapshotOptions = {
    frameId: args.frameId,
    root: args.root,
    interactiveOnly: effectiveInteractive,
    viewportOnly: effectiveViewport,
    includeBoxes: effectiveBoxes,
    ...(effectiveExcludeDisabled !== undefined
      ? { excludeDisabled: effectiveExcludeDisabled }
      : {}),
    ...(args.since !== undefined ? { since: args.since } : {}),
    ...(args.includeViewportChurn !== undefined
      ? { includeViewportChurn: args.includeViewportChurn }
      : {}),
    limit: effectiveLimit,
    offset: args.offset,
  };
  if (useDiff) {
    if (args.root || args.offset > 0)
      throw new TypeError('"diff" / "since" cannot be combined with "root" or non-zero "offset"');
    const outcome = await session.snapshotDiff(tabAlias, snapOpts, {
      timeout: args.timeout,
      signal,
    });
    if (outcome.isDiff) {
      return result({ diff: outcome.diff }, BrowserMcpSession.snapshotDiffText(outcome.diff));
    }
    return result(outcome.snapshot, BrowserMcpSession.snapshotText(outcome.snapshot));
  }
  const snapshot = await session.snapshot(tabAlias, snapOpts, {
    timeout: args.timeout,
    signal,
  });
  return result(snapshot, BrowserMcpSession.snapshotText(snapshot));
}

export async function opFind(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    target: LocatorInput;
    frameId?: string;
    allFrames: boolean;
    visible?: boolean;
    enabled?: boolean;
    limit?: number;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session } = ops;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  if (args.allFrames && args.frameId)
    throw new TypeError('Give either "frameId" or "allFrames", not both');

  const resolvedSelector = resolveSelector(args.target, true)!;
  const waitStep = budget({ timeout: args.timeout, signal }, 'Finding elements');
  const findLimit = Math.min(args.limit ?? 20, 50);
  const frames = args.allFrames ? tab.frames : [session.frame(tabAlias, args.frameId)];
  const isRole = typeof resolvedSelector === 'object' && 'role' in resolvedSelector;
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
      if (isRole) {
        const matches = await session.findByRole(frame, resolvedSelector, waitStep(), filterOpts);
        for (const m of matches) {
          preKnownAx.set(m.element, { role: m.role, name: m.name });
          if (collected.length < findLimit) collected.push(m.element);
        }
      } else {
        const matches = await query(frame, resolvedSelector, {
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
  signal.throwIfAborted();
  const elements = await session.describeMany(
    collected,
    waitStep(),
    preKnownAx.size ? preKnownAx : undefined,
  );
  return result({ tabId: tabAlias, elements }, renderFindElements(tabAlias, elements));
}

export async function opRead(
  ops: McpOpsContext,
  args: { tabId?: string; refs: readonly string[]; timeout: number },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session } = ops;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  const items = await session.readRefs(tabAlias, args.refs, { timeout: args.timeout, signal });
  return result({ tabId: tabAlias, items }, renderReadItems(tabAlias, items));
}

export async function opWaitStructured(
  ops: McpOpsContext,
  args: { tabId?: string; condition?: ConditionInput; ms?: number; timeout: number },
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (args.condition === undefined && args.ms === undefined) {
    throw new TypeError('browser_wait requires either "condition" or "ms"');
  }
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const waitStep = budget({ timeout: args.timeout, signal }, 'browser_wait');
  if (args.ms !== undefined && args.condition === undefined) {
    return result(
      await executeWaitCondition(
        ops.session,
        tab,
        { ms: args.ms },
        { timeout: args.timeout, signal },
      ),
    );
  }
  if (args.ms !== undefined) {
    const msStep = waitStep();
    await executeWaitCondition(
      ops.session,
      tab,
      { ms: args.ms },
      { timeout: msStep.timeout ?? args.timeout, signal: msStep.signal! },
    );
  }
  const condStep = waitStep();
  return result(
    await executeStructuredCondition(ops.session, tab, args.condition!, {
      timeout: condStep.timeout ?? args.timeout,
      signal: condStep.signal!,
    }),
  );
}

export async function opScreenshot(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    ref?: string;
    fullPage: boolean;
    marks?: 'interactive' | 'all';
    includeFrames: boolean;
    format: 'png' | 'jpeg' | 'webp';
    quality?: number;
    scale?: number;
    maxWidth?: number;
    saveAs?: string;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, limit } = ops;
  const config = session.options;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  const shotTimeout = args.timeout < limit ? args.timeout : undefined;
  const waitStep = budget({ timeout: shotTimeout, signal }, 'Screenshot');
  if (args.includeFrames && !args.marks)
    throw new TypeError('"includeFrames" applies only when "marks" is set');
  if (args.maxWidth !== undefined && (args.fullPage || args.ref || args.scale !== undefined))
    throw new TypeError('"maxWidth" cannot be combined with "fullPage", "ref", or "scale"');
  if (args.marks) {
    if (args.ref || args.fullPage)
      throw new TypeError('"marks" cannot be combined with "ref" or "fullPage"');
    const marksWait = waitStep();
    const marked = await bounded(
      markedScreenshot(
        session,
        tabAlias,
        args.marks,
        {
          scale: args.scale,
          maxWidth: args.maxWidth,
          includeFrames: args.includeFrames,
        },
        marksWait.signal!,
      ),
      marksWait,
      'Screenshot',
    );
    const savedFile = args.saveAs
      ? await saveScreenshotFile(
          config.downloadDir,
          ops.effectiveReadOnly,
          args.saveAs,
          marked.image,
        )
      : undefined;
    const meta = {
      tabId: tabAlias,
      marks: marked.legend,
      truncated: marked.truncated,
      ...(savedFile ? { savedAs: savedFile } : {}),
    };
    return {
      content: [
        { type: 'image', data: marked.image.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: renderMarksLegend(tabAlias, marked.legend, marked.truncated) },
      ],
      structuredContent: meta,
    };
  }

  let format = args.format;
  let bytes: Buffer;
  if (args.ref) {
    if (args.fullPage) throw new TypeError('Cannot combine "ref" and "fullPage"');
    const el = session.element(tabAlias, args.ref);
    const shotWait = waitStep();
    bytes = await bounded(
      el.screenshot({ format, quality: args.quality, ...shotWait }),
      shotWait,
      'Element screenshot',
    );
  } else {
    let effectiveScale = args.scale;
    if (effectiveScale === undefined && args.maxWidth !== undefined) {
      const metrics = await tab.session
        .sendWith('Page.getLayoutMetrics', waitStep())
        .catch(() => undefined);
      const cssW =
        metrics?.cssVisualViewport?.clientWidth ?? metrics?.cssLayoutViewport?.clientWidth ?? 0;
      effectiveScale = scaleForMaxWidth(cssW, metrics, args.maxWidth, true);
    }
    const tabShotWait = waitStep();
    bytes = await bounded(
      tab.screenshot({
        format,
        quality: args.quality,
        fullPage: args.fullPage,
        scale: effectiveScale,
        ...tabShotWait,
      }),
      tabShotWait,
      'Screenshot',
    );
    if (bytes.byteLength > MAX_SCREENSHOT_BYTES && format === 'png' && args.scale === undefined) {
      format = 'jpeg';
      const fallbackWait = waitStep();
      bytes = await bounded(
        tab.screenshot({
          format: 'jpeg',
          quality: args.quality ?? 80,
          fullPage: args.fullPage,
          scale: 0.75,
          ...fallbackWait,
        }),
        fallbackWait,
        'Screenshot',
      );
    }
  }
  const savedFile = args.saveAs
    ? await saveScreenshotFile(config.downloadDir, ops.effectiveReadOnly, args.saveAs, bytes)
    : undefined;
  const mimeType =
    format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const meta = {
    tabId: tabAlias,
    mimeType,
    bytes: bytes.byteLength,
    ...(savedFile ? { savedAs: savedFile } : {}),
  };
  return {
    content: [
      { type: 'image', data: bytes.toString('base64'), mimeType },
      { type: 'text', text: JSON.stringify(meta) },
    ],
    structuredContent: meta,
  };
}

function stepTargetRef(step: ExecutableStep): string | undefined {
  if ('ref' in step && typeof step.ref === 'string') return step.ref;
  if (step.action === 'drag') {
    if (typeof step.from === 'string') return step.from;
    if ('ref' in step.from) return step.from.ref;
  }
  return undefined;
}

function stepRefs(step: ExecutableStep): string[] {
  const refs: string[] = [];
  if ('ref' in step && typeof step.ref === 'string') refs.push(step.ref);
  if (step.action === 'drag') {
    if (typeof step.from === 'string') refs.push(step.from);
    else if ('ref' in step.from) refs.push(step.from.ref);
    if (typeof step.to === 'string') refs.push(step.to);
    else if ('ref' in step.to) refs.push(step.to.ref);
  }
  return refs;
}

export async function opActSteps(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    steps: ExecutableStep[];
    waitFor?: 'none' | 'auto' | 'settle' | 'load';
    expect?: ActExpectInput;
    snapshot: boolean;
    snapshotMode: SnapshotMode;
    snapshotRoot?: string;
    timeout?: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction, defaultToolTimeout, chunkedToolTimeout, limit } = ops;
  if (ops.effectiveReadOnly) {
    throw new Error('browser_act is disabled in read-only / inspect mode');
  }
  const stepsToRun = args.steps;
  const tab = await session.resolveTab(args.tabId, signal);
  const policyFillCadence = tab.inputBehavior.policy.fillCadence;
  const policyIsChunked =
    policyFillCadence === 'chunked' ||
    (policyFillCadence === 'auto' && tab.inputBehavior.policy.mode === 'human');
  const usesChunkedFill = stepsToRun.some(
    (s) => s.action === 'fill' && (s.cadence === 'chunked' || (!s.cadence && policyIsChunked)),
  );
  const computedDefaultTimeout =
    stepsToRun.length > 1 || usesChunkedFill ? chunkedToolTimeout : defaultToolTimeout;
  const effectiveTimeout = args.timeout ?? computedDefaultTimeout;
  const waitStep = budget({ timeout: effectiveTimeout, signal }, 'Browser action');

  // Local zero-side-effect preflight before dispatching step 0: verify referenced refs belong to
  // `tab` (read-only lookup, preserving wait/expect hidden/detached semantics) and pre-validate
  // upload file paths for multi-step batches within the shared budget.
  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    for (const ref of stepRefs(stepItem)) {
      if (!session.hasRef(tab, ref)) {
        return toolError(
          new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
          {
            failedStepIndex: i,
            failedStepAction: stepItem.action,
            completedSteps: 0,
            stepResults: [],
          },
        );
      }
    }
  }
  if (args.expect && 'ref' in args.expect && typeof args.expect.ref === 'string') {
    if (!session.hasRef(tab, args.expect.ref)) {
      return toolError(
        new StaleElementError('Unknown or expired ref; take a fresh snapshot or find'),
        {
          failedPhase: 'expect',
          completedSteps: 0,
          stepResults: [],
        },
      );
    }
  }
  if (stepsToRun.length > 1) {
    for (let i = 0; i < stepsToRun.length; i++) {
      const stepItem = stepsToRun[i]!;
      if (stepItem.action !== 'upload') continue;
      try {
        const uploadWait = waitStep();
        await bounded(session.uploadPaths(stepItem.files), uploadWait, 'Validating upload files');
      } catch (uploadError) {
        const isTimeout = uploadError instanceof TimeoutError;
        return toolError(uploadError, {
          failedStepIndex: i,
          failedStepAction: 'upload',
          completedSteps: 0,
          stepResults: [],
          ...(isTimeout
            ? {
                retryable: true,
                hint: 'No steps were dispatched; upload file validation timed out before step 0. Increase timeout or verify the file path and retry.',
              }
            : { retryable: false }),
        });
      }
    }
  }

  const openerBefore = args.snapshot ? session.openerTab(tab) : undefined;
  const armed = args.expect ? armExpectation(session) : undefined;
  let lastPreferredFrame: Frame | undefined;

  const defaultStepWaitFor = (stepItem: ExecutableStep) =>
    stepItem.action === 'scroll' ||
    stepItem.action === 'upload' ||
    stepItem.action === 'wait' ||
    ((stepItem.action === 'fill' || stepItem.action === 'type') && !stepItem.submit)
      ? 'none'
      : 'auto';

  const stepResults: Array<Record<string, unknown>> = [];
  const batchNewTabs = new Map<string, { tabId: string; url: string }>();
  const batchDownloads = new Map<number, Record<string, unknown>>();
  let stopReason: 'navigated' | 'dialog' | 'tabClosed' | undefined;
  let partialStopped = false;
  let finalSummary: Record<string, unknown> = {};
  const initialGen = tab.mainFrame.generation;

  for (let i = 0; i < stepsToRun.length; i++) {
    const stepItem = stepsToRun[i]!;
    const isLast = i === stepsToRun.length - 1;
    try {
      const stepWait = waitStep();
      const innerTimeout =
        stepsToRun.length === 1 &&
        stepItem.action === 'upload' &&
        args.timeout === undefined &&
        effectiveTimeout >= limit
          ? undefined
          : stepWait.timeout;
      let watchFrame: Frame | undefined;
      const targetRef = stepTargetRef(stepItem);
      if (targetRef) {
        try {
          const f = session.lookupRef(tab.id, targetRef).element.frame;
          if (f !== tab.mainFrame && !f.detached) watchFrame = f;
        } catch {}
      }
      let finalizeStep:
        ((ctx: import('./session.ts').ActFinalizeContext) => Promise<void>) | undefined;
      const { result: stepReceipt, summary } = await session.act(
        tab,
        {
          waitFor: isLast ? (args.waitFor ?? defaultStepWaitFor(stepItem)) : 'none',
          timeout: stepWait.timeout!,
          signal: stepWait.signal!,
          watchFrame,
          finalize: async (ctx) => {
            await finalizeStep?.(ctx);
          },
        },
        async () => {
          const out = await executeInteractionStep({
            session,
            tab,
            step: stepItem,
            timeout: innerTimeout,
            signal: stepWait.signal!,
            guardAction,
            registerFinalize: (fn) => {
              finalizeStep = fn;
            },
            batch: { stepIndex: i, totalSteps: stepsToRun.length },
          });
          if (out.preferredFrame) lastPreferredFrame = out.preferredFrame;
          return out.receipt;
        },
      );
      finalSummary = summary;
      for (const openedTab of summary.newTabs) batchNewTabs.set(openedTab.tabId, openedTab);
      if (summary.downloads) {
        for (const dl of summary.downloads) batchDownloads.set(dl.sequence, dl);
      }
      const partialStop = (
        stepReceipt as { interruptedBy?: 'navigated' | 'dialog' | 'tabClosed' } | undefined
      )?.interruptedBy;
      const stepNavigated = Boolean(summary.navigated) || tab.mainFrame.generation !== initialGen;
      const stepDialog =
        Boolean(summary.dialog) || Boolean(summary.pending) || Boolean(session.dialog(tab.id));
      const stepTabClosed = Boolean(summary.tabClosed) || tab.closed;
      if (partialStop) {
        stopReason = partialStop;
        partialStopped = true;
        const { interruptedBy: _, ...restReceipt } = stepReceipt as Record<string, unknown>;
        finalSummary = { ...restReceipt, ...finalSummary };
        break;
      }
      stepResults.push({
        index: i,
        ...(stepReceipt ?? {}),
        ...(summary.pending ? { pending: true } : {}),
      });
      if (!isLast) {
        if (stepTabClosed) {
          stopReason = 'tabClosed';
          break;
        }
        if (stepDialog) {
          stopReason = 'dialog';
          break;
        }
        if (stepNavigated) {
          stopReason = 'navigated';
          break;
        }
      }
    } catch (stepError) {
      const postWait =
        stepError && typeof stepError === 'object' ? actWaitOutcomes.get(stepError) : undefined;
      let postPartial: 'navigated' | 'dialog' | 'tabClosed' | undefined;
      let postPartialFields: Record<string, unknown> | undefined;
      if (postWait) {
        for (const openedTab of postWait.summary.newTabs)
          batchNewTabs.set(openedTab.tabId, openedTab);
        if (postWait.summary.downloads) {
          for (const dl of postWait.summary.downloads) batchDownloads.set(dl.sequence, dl);
        }
        const postReceipt = postWait.result as Record<string, unknown> | undefined;
        postPartial = postReceipt?.interruptedBy as
          'navigated' | 'dialog' | 'tabClosed' | undefined;
        if (postPartial) {
          const { interruptedBy: _, ...restReceipt } = postReceipt!;
          postPartialFields = restReceipt;
        } else {
          stepResults.push({
            index: i,
            ...(postReceipt ?? {}),
          });
        }
      }
      const dispatchedInput = stepsToRun.slice(0, i + 1).some((item) => item.action !== 'wait');
      return toolError(stepError, {
        ...(postPartialFields ?? {}),
        ...(postWait
          ? {
              ...(dispatchedInput ? { dispatch: 'sent' } : {}),
              actionCompleted: !postPartial,
              failedPhase: 'wait',
              ...(postPartial ? { stoppedEarly: true, stopReason: postPartial } : {}),
            }
          : {}),
        failedStepIndex: i,
        failedStepAction: stepItem.action,
        completedSteps: stepResults.filter((r) => !r.pending).length,
        stepResults,
        ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
        ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
        ...(i > 0 || (postWait && dispatchedInput) ? { retryable: false } : {}),
      });
    }
  }

  const completedSteps = stepResults.filter((r) => !r.pending).length;
  const pendingSteps = stepResults.length - completedSteps;
  const remainingSteps = stopReason
    ? Math.max(
        0,
        stepsToRun.length - (partialStopped ? stepResults.length + 1 : stepResults.length),
      )
    : 0;
  const payload: Record<string, unknown> = {
    completedSteps,
    ...(pendingSteps > 0 ? { pendingSteps } : {}),
    totalSteps: stepsToRun.length,
    ...(stopReason
      ? {
          stoppedEarly: true,
          stopReason,
          remainingSteps,
        }
      : {}),
    stepResults,
    ...finalSummary,
    ...(batchNewTabs.size ? { newTabs: [...batchNewTabs.values()] } : {}),
    ...(batchDownloads.size ? { downloads: [...batchDownloads.values()] } : {}),
  };

  const hasInputStep = stepsToRun
    .slice(0, stepResults.length)
    .some((item) => item.action !== 'wait');

  let expectModal: { modal: import('./session.ts').SnapshotLandmark; frameId: string } | undefined;
  if (args.expect && armed && remainingSteps === 0 && pendingSteps === 0 && !partialStopped) {
    try {
      const expectWait = waitStep();
      const verification = await verifyExpectation(session, tab, args.expect, armed, {
        timeout: expectWait.timeout ?? effectiveTimeout,
        signal: expectWait.signal!,
      });
      if (hasInputStep) payload.dispatch = 'sent';
      payload.expectation = verification.matched ? 'met' : 'interrupted';
      payload.verification = verification;
      if (verification.download) payload.download = verification.download;
      if (verification.modal) {
        payload.activeDialog = verification.modal;
        if (verification.frameId) {
          expectModal = { modal: verification.modal, frameId: verification.frameId };
          try {
            lastPreferredFrame = session.frame(tab.id, verification.frameId);
          } catch {}
        }
      }
      if (verification.newTab) payload.newTab = verification.newTab;
    } catch (expectError) {
      return toolError(expectError, {
        ...(hasInputStep ? { dispatch: 'sent' } : {}),
        actionCompleted: pendingSteps === 0 && !partialStopped,
        failedPhase: 'expect',
        expectation: expectError instanceof TimeoutError ? 'timeout' : 'failed',
        retryable: false,
        ...payload,
      });
    }
  }

  if (finalSummary.dialog) return result(payload);
  if (finalSummary.tabClosed) {
    const candidate = args.snapshot ? (session.openerTab(tab) ?? openerBefore) : undefined;
    const opener = candidate && !candidate.closed ? candidate : undefined;
    if (!opener || session.dialog(opener.id)) return result(payload);
    return attachSnapshot(ops, opener, payload, {
      snapshot: true,
      snapshotMode: args.snapshotMode,
      ...(args.snapshotRoot === 'activeDialog' ? { snapshotRoot: 'activeDialog' } : {}),
      waitStep,
    });
  }
  return attachSnapshot(ops, tab, payload, {
    snapshot: args.snapshot,
    snapshotMode: args.snapshotMode,
    snapshotRoot:
      args.snapshotRoot === 'activeDialog'
        ? 'activeDialog'
        : finalSummary.navigated
          ? undefined
          : args.snapshotRoot,
    preferredFrame: finalSummary.navigated ? undefined : lastPreferredFrame,
    expectModal,
    waitStep,
  });
}

export function prevalidateSteps(
  steps: readonly ExecutableStep[],
  options?: { allowUpload?: boolean },
): CallToolResult | undefined {
  for (let i = 0; i < steps.length; i++) {
    const stepItem = steps[i]!;
    try {
      if (stepItem.action === 'upload' && options?.allowUpload === false) {
        throw new Error('Uploads are disabled; the host must configure an upload directory');
      }
      validateInteractionStep(stepItem);
    } catch (validationError) {
      return toolError(validationError, {
        failedStepIndex: i,
        failedStepAction: stepItem.action,
        completedSteps: 0,
        stepResults: [],
        retryable: false,
      });
    }
  }
  return undefined;
}

export async function opEvaluate(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    frameId?: string;
    ref?: string;
    script?: string;
    scriptFile?: string;
    arg: unknown;
    world: 'isolated' | 'main';
    saveAs?: SaveArtifactOptions;
    timeout: number;
    allowInline: boolean;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  if (ops.effectiveReadOnly) {
    throw new Error('Script evaluation is disabled in read-only / inspect mode');
  }
  if (args.allowInline) {
    if ((args.script === undefined) === (args.scriptFile === undefined)) {
      throw new TypeError('Provide exactly one of "script" or "scriptFile"');
    }
  } else if (args.scriptFile === undefined) {
    throw new TypeError('"scriptFile" is required');
  }
  // Validate static saveAs destination options before executing any page script.
  if (args.saveAs) {
    validateSaveArtifactOptions(config.downloadDir, ops.effectiveReadOnly, args.saveAs);
  }

  const source =
    args.scriptFile !== undefined
      ? await resolveScriptFile(config.scriptDir, args.scriptFile, [
          config.downloadDir,
          config.stateDir,
        ])
      : args.script!;
  const scriptSha256 = createHash('sha256').update(source, 'utf8').digest('hex');

  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  const element = args.ref ? session.element(tabAlias, args.ref) : undefined;
  const rawFrameId = args.frameId ? session.resolveFrameId(args.frameId) : undefined;
  if (element && rawFrameId && element.frame.id !== rawFrameId)
    throw new StaleElementError('ref belongs to a different frame');
  const frame = element?.frame ?? session.frame(tabAlias, args.frameId);
  await guardAction({
    action: 'evaluate',
    tabId: tabAlias,
    tab,
    ...(element ? { element } : {}),
    args: { ...args, scriptSha256 },
    signal,
  });

  let evaluated;
  try {
    evaluated = await evaluateScript(frame, source, args.arg, {
      world: args.world,
      timeout: args.timeout,
      signal,
      element,
      ...(args.saveAs
        ? {
            maxResultLength: MAX_SAVE_RESULT_LENGTH,
            acceptBinary: true,
            streamBinary: {
              maxBytes: MAX_STREAM_ARTIFACT_BYTES,
              saveStream: (meta, pump, assertCurrent) =>
                saveArtifactStream(
                  config.downloadDir,
                  ops.effectiveReadOnly,
                  args.saveAs!,
                  meta,
                  pump,
                  MAX_STREAM_ARTIFACT_BYTES,
                  assertCurrent,
                ),
            },
          }
        : {}),
    });
  } catch (evalError) {
    if (evalError instanceof ArtifactSaveError) {
      return toolError(evalError.cause ?? evalError, {
        failedPhase: 'save',
        scriptCompleted: true,
        retryable: false,
      });
    }
    throw evalError;
  }

  if (args.saveAs) {
    if (evaluated.type === 'streamed') {
      return result({ saved: true, tabId: tabAlias, ...evaluated.artifact });
    }
    try {
      const saved = await saveEvaluateArtifact(
        config.downloadDir,
        ops.effectiveReadOnly,
        evaluated,
        args.saveAs,
      );
      return result({ saved: true, tabId: tabAlias, ...saved });
    } catch (saveError) {
      return toolError(saveError, {
        failedPhase: 'save',
        scriptCompleted: true,
        retryable: false,
      });
    }
  }
  return result(evaluated as Record<string, unknown>);
}

export async function opDownloads(
  ops: McpOpsContext,
  args: {
    action: 'list' | 'wait' | 'get';
    tabId?: string;
    after?: number;
    filter?: string;
    id?: string;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session } = ops;
  if (args.action === 'list') {
    const resolvedTabId = args.tabId
      ? session.tabAlias((await session.resolveTab(args.tabId, signal)).id)
      : undefined;
    return result({
      downloads: session.downloadList({
        ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
        ...(args.filter ? { filter: args.filter } : {}),
      }),
      latestSequence: session.latestDownload,
    });
  }
  if (args.action === 'get') {
    if (!args.id) throw new TypeError('downloads action="get" requires id (guid or sequence)');
    const entry = session.getDownload(args.id);
    if (!entry) throw new Error(`Unknown download: ${args.id}`);
    return result({ download: entry });
  }
  const tab = await session.resolveTab(args.tabId, signal);
  const entry = await session.waitForDownload(
    session.tabAlias(tab.id),
    args.after,
    { timeout: args.timeout, signal },
    { ...(args.filter ? { filter: args.filter } : {}) },
  );
  return result({ download: entry });
}

export async function opNetworkRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    filter?: string;
    onlyErrors?: boolean;
    resourceTypes?: string[];
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.captured(
    tabAlias,
    {
      filter: args.filter,
      onlyErrors: args.onlyErrors,
      resourceTypes: args.resourceTypes,
      limit: args.limit,
    },
    50,
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderNetworkEntries(data));
}

export async function opNetworkBody(
  ops: McpOpsContext,
  args: { tabId?: string; requestId: string; maxBytes?: number; timeout: number },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  return result(
    await ops.session.networkBody(
      tabAlias,
      args.requestId,
      args.maxBytes,
      {
        timeout: args.timeout,
        signal,
      },
      ops.canCapture,
    ),
  );
}

export async function opConsoleRead(
  ops: McpOpsContext,
  args: {
    tabId?: string;
    levels?: Array<'verbose' | 'info' | 'warning' | 'error'>;
    onlyErrors?: boolean;
    filter?: string;
    limit: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  const data = ops.session.consoleRead(
    tabAlias,
    {
      levels: args.levels,
      onlyErrors: args.onlyErrors,
      filter: args.filter,
      limit: args.limit,
    },
    ops.canCapture,
  );
  return result({ tabId: tabAlias, ...data }, renderConsoleEntries(data));
}

export async function opCapture(
  ops: McpOpsContext,
  args: {
    channel: 'network' | 'console';
    action: 'start' | 'stop' | 'clear';
    tabId?: string;
    includeRuntime?: boolean;
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const tab = await ops.session.resolveTab(args.tabId, signal);
  const tabAlias = ops.session.tabAlias(tab.id);
  if (args.channel === 'network') {
    const capturing = await ops.session.capture(tabAlias, args.action);
    return result({ tabId: tabAlias, channel: 'network', capturing });
  }
  const status = await ops.session.consoleCapture(
    tabAlias,
    args.action,
    { includeRuntime: args.includeRuntime },
    { timeout: args.timeout, signal },
  );
  return result({ tabId: tabAlias, channel: 'console', ...status });
}

export async function opInputPolicy(
  ops: McpOpsContext,
  args: {
    subAction: 'get' | 'set';
    tabId?: string;
    policy?: Record<string, unknown>;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  if (args.subAction === 'set') {
    if (ops.effectiveReadOnly)
      throw new Error('Modifying input_policy is disabled in read-only mode');
    if (!args.policy) throw new TypeError('input_policy set requires policy');
    const validated = checkedInputPolicy(args.policy as InputPolicy);
    await guardAction({ action: 'input_policy', tabId: tabAlias, tab, args, signal });
    tab.setInputPolicy(validated);
  }
  return result({
    tabId: tabAlias,
    policy: cloneInputPolicy(tab.inputBehavior.policy),
  });
}

export async function opEnvironment(
  ops: McpOpsContext,
  args: {
    subAction: 'inspect' | 'diagnose' | 'set' | 'align';
    tabId?: string;
    environment?: Record<string, unknown>;
    worker?: boolean;
    webgl?: boolean;
    fontSelectors?: string[];
    network?: boolean;
    geoip?: { address: string; fields: Array<'timezone' | 'geolocation'> };
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  const tab = await session.resolveTab(args.tabId, signal);
  const tabAlias = session.tabAlias(tab.id);
  const host = config.environmentDiagnostics;
  const inspectOpts = {
    worker: args.worker ?? host?.worker ?? true,
    webgl: args.webgl ?? host?.webgl ?? false,
    ...(args.fontSelectors ? { fontSelectors: args.fontSelectors } : {}),
    ...(args.network ? { httpProbe: host?.httpProbe, stunServers: host?.stunServers } : {}),
  };
  if (args.subAction === 'inspect') {
    const report = await tab.inspectEnvironment({
      worker: args.worker,
      webgl: args.webgl,
      timeout: args.timeout,
      signal,
    });
    return result({ tabId: tabAlias, report });
  }
  if (args.subAction === 'diagnose') {
    const diag = await tab.diagnoseEnvironment({
      ...inspectOpts,
      timeout: args.timeout,
      signal,
    });
    return result({
      tabId: tabAlias,
      diagnostic: diag,
      networkConfigured: !!(host?.httpProbe || host?.stunServers),
    });
  }
  if (ops.effectiveReadOnly) throw new Error('Modifying environment is disabled in read-only mode');
  if (args.subAction === 'align') {
    if (!args.environment && !args.geoip)
      throw new TypeError('environment align requires environment or geoip');
    await guardAction({ action: 'environment', tabId: tabAlias, tab, args, signal });
    const aligned = await tab.alignEnvironment(
      {
        ...(args.environment ? { environment: args.environment as Environment } : {}),
        ...(args.geoip ? { geoip: args.geoip } : {}),
        inspect: inspectOpts,
        timeout: args.timeout,
        signal,
      },
      config.geoIPResolver,
    );
    return result({ tabId: tabAlias, alignment: aligned });
  }
  if (!args.environment) throw new TypeError('environment set requires environment');
  await guardAction({ action: 'environment', tabId: tabAlias, tab, args, signal });
  await tab.setEnvironment(args.environment as Environment, {
    timeout: args.timeout,
    signal,
  });
  return result({ tabId: tabAlias, state: tab.environmentState() });
}

export async function opStorageState(
  ops: McpOpsContext,
  args: {
    subAction: 'save' | 'restore' | 'clear_site_data';
    tabId?: string;
    name?: string;
    include?: Array<'sessionStorage' | 'indexedDB'>;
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
    timeout: number;
  },
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { session, guardAction, principal } = ops;
  const config = session.options;
  if (ops.effectiveReadOnly) throw new Error('storage_state is disabled in read-only mode');
  if (args.subAction === 'clear_site_data') {
    const hasScope = Boolean(args.domains?.length || args.origins?.length);
    if (!hasScope && args.allKnown !== true) {
      throw new TypeError(
        'storage_clear_site_data requires domains, origins, or explicit allKnown: true',
      );
    }
  }
  const tab = args.tabId ? await session.resolveTab(args.tabId, signal) : undefined;
  const browserContext = session.context(tab);
  await guardAction({
    action: 'storage_state',
    ...(tab ? { tabId: session.tabAlias(tab.id), tab } : {}),
    args,
    signal,
  });
  if (args.subAction === 'clear_site_data') {
    const cleared = await browserContext.clearSiteData({
      domains: args.domains,
      origins: args.origins,
      excludeDomains: args.excludeDomains,
      excludeOrigins: args.excludeOrigins,
      allKnown: args.allKnown === true,
      openTabs: args.openTabs,
      types: args.types,
      timeout: args.timeout,
      signal,
    });
    return result({ cleared });
  }
  if (!config.stateDir)
    throw new Error('storage_state is disabled; the host must configure stateDir');
  if (!args.name) throw new TypeError(`storage_state "${args.subAction}" requires name`);
  if (args.subAction === 'save') {
    const saved = await bounded(
      browserContext.storageState({
        include:
          args.include ??
          (['indexedDB', ...(tab ? (['sessionStorage'] as const) : [])] as Array<
            'sessionStorage' | 'indexedDB'
          >),
      }),
      { timeout: args.timeout, signal },
      'Saving storage state',
    );
    await writeState(config.stateDir, principal, args.name, saved, config.stateKey);
    return result({
      saved: args.name,
      cookies: saved.cookies.length,
      origins: saved.origins.length,
    });
  }
  if (args.subAction === 'restore') {
    const loaded = await readState(config.stateDir, principal, args.name, config.stateKey);
    await bounded(
      browserContext.restoreStorage(loaded, { ...(tab ? { sessionStorageTab: tab } : {}) }),
      { timeout: args.timeout, signal },
      'Restoring storage state',
    );
    return result({
      restored: args.name,
      cookies: loaded.cookies.length,
      origins: loaded.origins.length,
    });
  }
  throw new TypeError(`Unsupported storage_state operation: ${String(args.subAction)}`);
}
