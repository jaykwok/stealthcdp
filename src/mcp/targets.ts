import { z } from 'zod';
import { ActionabilityError, StaleElementError } from '../errors.ts';
import type { Frame } from '../page/frames.ts';
import type { Tab } from '../page/tab.ts';
import type { Session } from '../protocol/connection.ts';
import type { Element } from '../dom/element.ts';
import { query, type Selector } from '../dom/query.ts';
import { matchGlob, type WaitOptions } from '../utils.ts';
import type { FrameLocator, FrameTarget } from './policy.ts';
import type { RefMeta } from './registry.ts';
import type { BrowserMcpSession } from './session.ts';

/** Wrapper preserving an underlying action error alongside structured diagnostic fields. */
export class EnrichedStepError extends Error {
  readonly inner: unknown;
  readonly extra: Record<string, unknown>;
  constructor(inner: unknown, extra: Record<string, unknown>) {
    super(inner instanceof Error ? inner.message : String(inner), { cause: inner });
    this.inner = inner;
    this.extra = extra;
  }
}

/** Linear non-backtracking `*` glob match, or plain substring match when no `*` is given. */
export function urlPatternMatches(pattern: string, actual: string): boolean {
  return matchGlob(pattern, actual, false);
}

export const refSchema = z.string().regex(/^e\d{1,9}$/);
export const frameIdSchema = z.string().min(1).max(200).optional();
export const frameLocatorSchema = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  url: z.string().min(1).max(2000).optional(),
});
export type FrameLocatorInput = z.infer<typeof frameLocatorSchema>;

export const locatorSchema = z.strictObject({
  role: z.string().min(1).max(100).optional(),
  name: z.string().max(1000).optional(),
  exact: z.boolean().optional(),
  css: z.string().min(1).max(2000).optional(),
  text: z.string().min(1).max(1000).optional(),
  xpath: z.string().min(1).max(2000).optional(),
});
export type LocatorInput = z.infer<typeof locatorSchema>;

export type NormalizedLocator =
  | { kind: 'role'; role: string; name?: string; exact?: boolean }
  | { kind: 'css'; css: string }
  | { kind: 'text'; text: string; exact?: boolean }
  | { kind: 'xpath'; xpath: string };

/** Converts a non-role `NormalizedLocator` into a DOM `query()` selector. */
export function locatorToSelector(
  target: Exclude<NormalizedLocator, { kind: 'role' }>,
): Exclude<Selector, { role: string }> {
  if (target.kind === 'css') return { css: target.css };
  if (target.kind === 'xpath') return { xpath: target.xpath };
  return { text: target.text, ...(target.exact !== undefined ? { exact: target.exact } : {}) };
}

export function hasExplicitFrameTarget(target: FrameTarget): boolean {
  return target.frameId !== undefined || target.frame !== undefined;
}

export function describeFrameTarget(target: FrameTarget): string {
  if (target.frame) return `frame ${JSON.stringify(target.frame)}`;
  if (target.frameId) return `frame ${target.frameId}`;
  return 'main frame';
}

/** Validates mutually exclusive `frameId` vs logical `frame` inputs before execution. */
export function validateFrameTarget(
  frameId: string | undefined,
  frame: FrameLocator | undefined,
  label = 'frame',
): FrameTarget {
  if (frameId !== undefined && frame !== undefined) {
    throw new TypeError(`Give either "frameId" or "frame", not both (${label})`);
  }
  if (frame !== undefined && frame.name === undefined && frame.url === undefined) {
    throw new TypeError(`"${label}" requires at least one of "name" or "url"`);
  }
  return {
    ...(frameId !== undefined ? { frameId } : {}),
    ...(frame !== undefined ? { frame } : {}),
  };
}

/** Normalizes a flat `LocatorInput` into a strict internal discriminated union. */
export function normalizeLocator(input: LocatorInput, label = 'target'): NormalizedLocator {
  const kinds = [
    input.role !== undefined,
    input.css !== undefined,
    input.text !== undefined,
    input.xpath !== undefined,
  ].filter(Boolean).length;
  if (kinds !== 1) {
    throw new TypeError(`${label} requires exactly one of "role", "css", "text", or "xpath"`);
  }
  if (input.name !== undefined && input.role === undefined) {
    throw new TypeError(`"name" in ${label} applies only with "role"`);
  }
  if (input.exact !== undefined && input.role === undefined && input.text === undefined) {
    throw new TypeError(`"exact" in ${label} applies only with "role" or "text"`);
  }
  if (input.role !== undefined) {
    const trimmedRole = input.role.trim();
    if (!trimmedRole) {
      throw new TypeError(`${label}.role requires a non-empty role`);
    }
    return {
      kind: 'role',
      role: trimmedRole,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.exact !== undefined ? { exact: input.exact } : {}),
    };
  }
  if (input.css !== undefined) {
    if (!input.css.trim()) throw new TypeError(`${label}.css requires a non-empty selector`);
    return { kind: 'css', css: input.css };
  }
  if (input.text !== undefined) {
    if (!input.text.trim()) throw new TypeError(`${label}.text requires non-empty text`);
    return {
      kind: 'text',
      text: input.text,
      ...(input.exact !== undefined ? { exact: input.exact } : {}),
    };
  }
  if (!input.xpath!.trim()) throw new TypeError(`${label}.xpath requires a non-empty expression`);
  return { kind: 'xpath', xpath: input.xpath! };
}

/**
 * Single-source frame matcher for polling and validation:
 * returns `undefined` on 0 matches, the unique `Frame` on 1 match, and throws `ActionabilityError`
 * immediately when a logical `frame` matches more than one live child iframe.
 */
export function matchSingleFrame(
  session: BrowserMcpSession,
  tab: Tab,
  frameTarget: FrameTarget,
): Frame | undefined {
  const matches = session.matchFrames(tab, frameTarget);
  if (matches.length > 1) {
    const list = matches
      .map(
        (f) =>
          `${session.frameAlias(f.id)}${f.name ? ` name=${JSON.stringify(f.name)}` : ''} (${f.url || 'about:blank'})`,
      )
      .join('; ');
    throw new ActionabilityError(
      `Ambiguous frame selector matched ${matches.length} frames: ${list}. Narrow "frame" or pass an explicit "frameId".`,
    );
  }
  return matches[0];
}

/** Immutable snapshot of a frame's active document identity and optional logical selector. */
export interface DocumentPin {
  readonly frame: Frame;
  readonly session: Session;
  readonly generation: number;
  readonly documentCommit: number;
  readonly frameTarget?: FrameTarget;
}

/** Captures the current committed document identity of `frame` for post-async or post-guard checks. */
export function captureDocumentPin(frame: Frame, frameTarget?: FrameTarget): DocumentPin {
  return {
    frame,
    session: frame.session,
    generation: frame.generation,
    documentCommit: frame.documentCommit,
    ...(frameTarget && hasExplicitFrameTarget(frameTarget) ? { frameTarget } : {}),
  };
}

/**
 * Returns `true` iff `pin` still points to the exact same live frame, CDP session, generation,
 * and cross-document commit, AND (when created from a logical `frame`) still uniquely matches
 * that logical frame target. Throws `ActionabilityError` if a logical frame became ambiguous.
 */
export function isDocumentPinValid(
  session: BrowserMcpSession,
  tab: Tab,
  pin: DocumentPin,
): boolean {
  if (
    tab.closed ||
    pin.frame.detached ||
    pin.session.closed ||
    pin.frame.session !== pin.session ||
    pin.frame.generation !== pin.generation ||
    pin.frame.documentCommit !== pin.documentCommit
  ) {
    return false;
  }
  if (pin.frameTarget) {
    const matched = matchSingleFrame(session, tab, pin.frameTarget);
    if (!matched || matched !== pin.frame) return false;
  }
  return true;
}

/**
 * Asserts that `pin` is still valid before dispatching a side-effecting action or script.
 * Throws `ActionabilityError` if a logical frame became ambiguous, or `StaleElementError`
 * if the frame detached, navigated, switched sessions, or stopped matching its logical selector.
 */
export function assertDocumentPin(
  session: BrowserMcpSession,
  tab: Tab,
  pin: DocumentPin,
  label = 'operation',
): void {
  if (tab.closed || pin.frame.detached) {
    throw new StaleElementError(`Frame detached before ${label}`, {
      reason: 'frame-detached',
    });
  }
  if (
    pin.session.closed ||
    pin.frame.session !== pin.session ||
    pin.frame.generation !== pin.generation ||
    pin.frame.documentCommit !== pin.documentCommit
  ) {
    throw new StaleElementError(`Document changed before ${label}`, {
      reason: 'context-gone',
    });
  }
  if (pin.frameTarget) {
    const matched = matchSingleFrame(session, tab, pin.frameTarget);
    if (!matched || matched !== pin.frame) {
      throw new StaleElementError(
        `Frame no longer matches ${describeFrameTarget(pin.frameTarget)} before ${label}`,
        { reason: 'context-gone' },
      );
    }
  }
}

/**
 * Returns the canonical serialized full URL (preserving hash) for strict destination comparisons
 * such as `reloadIfSameDocument`. Falls back to the raw string if not parseable as a URL.
 */
export function canonicalHref(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * Re-verifies full `DocumentPin` identity (including main-frame ownership when unscoped) and,
 * when provided, exact URL stability before dispatching a relative or document-bound command.
 */
export function assertDocumentStable(
  session: BrowserMcpSession,
  tab: Tab,
  pin: DocumentPin,
  label = 'operation',
  expectedUrl?: string,
): void {
  assertDocumentPin(session, tab, pin, label);
  if (!pin.frameTarget && tab.mainFrame !== pin.frame) {
    throw new StaleElementError(`Main frame changed before ${label}`, {
      reason: 'context-gone',
    });
  }
  if (expectedUrl !== undefined && tab.url !== expectedUrl) {
    throw new StaleElementError(`Page URL changed before ${label}`, {
      reason: 'context-gone',
    });
  }
}

/**
 * Resolves a unique visible element for dynamic `click`/`fill`/`select`/`check` actions.
 * Enforces document pin continuity, returns structured `candidates` on ambiguity (>1 visible match),
 * and distinguishes hidden matches from missing elements.
 */
export async function resolveUniqueTarget(
  session: BrowserMcpSession,
  tab: Tab,
  frameTarget: FrameTarget,
  target: NormalizedLocator,
  wait: WaitOptions,
): Promise<{
  element: Element;
  ref: string;
  frame: Frame;
  frameId: string;
  pin: DocumentPin;
  meta?: RefMeta;
}> {
  const frame = session.resolveFrameTarget(tab.id, frameTarget);
  const frameAlias = session.frameAlias(frame.id);
  const pin = captureDocumentPin(frame, frameTarget);

  let visibleElements: Element[] = [];
  const axByElement = new Map<Element, { role: string; name: string }>();
  if (target.kind === 'role') {
    const matches = await session.findByRole(
      frame,
      {
        role: target.role,
        ...(target.name !== undefined ? { name: target.name } : {}),
        ...(target.exact !== undefined ? { exact: target.exact } : {}),
      },
      wait,
      { limit: 2, visible: true },
    );
    assertDocumentPin(session, tab, pin, 'resolving dynamic target');
    for (const m of matches) {
      axByElement.set(m.element, { role: m.role, name: m.name });
      visibleElements.push(m.element);
    }
  } else {
    visibleElements = await query(frame, locatorToSelector(target), {
      limit: 2,
      visible: true,
      ...wait,
    });
    assertDocumentPin(session, tab, pin, 'resolving dynamic target');
  }

  if (visibleElements.length === 1) {
    const element = visibleElements[0]!;
    element.assertValid();
    assertDocumentPin(session, tab, pin, 'resolving dynamic target');
    const ax = axByElement.get(element);
    const meta: RefMeta | undefined = ax ? { role: ax.role, name: ax.name } : undefined;
    const ref = session.addRef(element, meta);
    return { element, ref, frame, frameId: frameAlias, pin, meta };
  }

  if (visibleElements.length > 1) {
    const candidates = await session
      .describeMany(
        visibleElements,
        { timeout: Math.min(500, wait.timeout ?? 500), signal: wait.signal },
        axByElement.size ? axByElement : undefined,
      )
      .catch(() => []);
    throw new EnrichedStepError(
      new ActionabilityError(
        `Ambiguous target ${JSON.stringify(target)} matched multiple visible elements in frame ${frameAlias}; narrow the target or use an explicit ref`,
        { reason: 'target-ambiguous' },
      ),
      candidates.length ? { candidates } : {},
    );
  }

  // Distinguish "no element at all" vs "matched hidden element(s)" for clearer agent recovery.
  // Never swallow probe errors (e.g., navigation, disconnect, timeout) into target-not-found, and
  // re-verify document identity before classifying as a skippable target miss.
  let hiddenCount = 0;
  const probeWait: WaitOptions = {
    timeout: Math.min(400, wait.timeout ?? 400),
    signal: wait.signal,
  };
  if (target.kind === 'role') {
    const attached = await session.findByRole(
      frame,
      {
        role: target.role,
        ...(target.name !== undefined ? { name: target.name } : {}),
        ...(target.exact !== undefined ? { exact: target.exact } : {}),
      },
      probeWait,
      { limit: 2 },
    );
    hiddenCount = attached.length;
  } else {
    const attached = await query(frame, locatorToSelector(target), {
      limit: 2,
      visible: false,
      ...probeWait,
    });
    hiddenCount = attached.length;
  }
  wait.signal?.throwIfAborted();
  assertDocumentPin(session, tab, pin, 'resolving dynamic target');
  if (hiddenCount > 0) {
    throw new ActionabilityError(
      `Target ${JSON.stringify(target)} matched ${hiddenCount > 1 ? 'hidden elements' : 'a hidden element'} in frame ${frameAlias} (not visible)`,
      { reason: 'target-hidden' },
    );
  }
  throw new ActionabilityError(
    `Target ${JSON.stringify(target)} matched no element in frame ${frameAlias}`,
    { reason: 'target-not-found' },
  );
}
