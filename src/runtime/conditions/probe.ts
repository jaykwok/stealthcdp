import { checkRefState, hasVisibleTextInTree } from '../../dom/browser-runtime.ts';
import { Element } from '../../dom/element.ts';
import { query } from '../../dom/query.ts';
import { ActionabilityError, StaleElementError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import { isContextGone, isFrameGone, isNodeGone } from '../../protocol/errors.ts';
import type { WaitOptions } from '../../utils.ts';
import type { FrameTarget } from '../policy.ts';
import type { BrowserMcpSession } from '../session.ts';
import {
  captureDocumentPin,
  describeFrameTarget,
  EnrichedStepError,
  hasExplicitFrameTarget,
  isDocumentPinValid,
  locatorToSelector,
  matchSingleFrame,
  urlPatternMatches,
  type DocumentPin,
} from '../targets.ts';
import { modalGoneFrameKey } from './normalize.ts';
import type {
  ArmedExpectation,
  ElementWaitState,
  ExpectationVerification,
  FrameCommitBaseline,
  NormalizedExpectBranch,
} from './schemas.ts';

function isRecoverableProbeError(error: unknown): boolean {
  return (
    error instanceof StaleElementError ||
    isFrameGone(error) ||
    isContextGone(error) ||
    isNodeGone(error)
  );
}

/**
 * Single-source visible-text probe piercing open and closed Shadow DOM.
 * NEVER coerces probe exceptions into `false`.
 */
async function probeVisibleTextOnce(
  session: BrowserMcpSession,
  frame: Frame,
  needle: string,
  pollStep: () => WaitOptions,
): Promise<boolean | 'pending'> {
  let fast: boolean;
  try {
    fast = Boolean(
      await frame.evaluate(
        `(${hasVisibleTextInTree.toString()})(null, ${JSON.stringify(needle)})`,
        undefined,
        { world: 'isolated', ...pollStep() },
      ),
    );
  } catch (error) {
    if (isRecoverableProbeError(error)) return 'pending';
    throw error;
  }
  if (fast) return true;
  try {
    const closed = await session
      .worldPoolFor(frame.session)
      .world(frame.id)
      .withClosedShadowRoots(hasVisibleTextInTree, needle, pollStep());
    return Boolean(closed);
  } catch (error) {
    if (isRecoverableProbeError(error)) return 'pending';
    throw error;
  }
}

export type ProbeOutcome =
  | { status: 'matched'; verification: ExpectationVerification; matchedFrame?: Frame }
  | { status: 'pending' };

export interface ProbeContext {
  readonly session: BrowserMcpSession;
  readonly tab: Tab;
  readonly tabAlias: string;
  readonly armed?: ArmedExpectation;
  readonly commitBaseline?: Map<string, FrameCommitBaseline>;
  readonly inAnyOf?: boolean;
}

function isCommittedNewDocument(
  frame: Frame,
  commitBaseline: Map<string, FrameCommitBaseline>,
): boolean {
  const entry = commitBaseline.get(frame.id);
  if (entry && entry.frame === frame) return frame.documentCommit > entry.documentCommit;
  return frame.documentCommit > 0 || Boolean(frame.loaderId);
}

function isDocumentGoneForElement(element: Element): boolean {
  return (
    element.frame.detached ||
    element.session.closed ||
    element.frame.session !== element.session ||
    element.frame.documentCommit !== element.documentCommit
  );
}

function isConfirmedAbsentError(error: unknown, element: Element): boolean {
  if (isDocumentGoneForElement(element)) return true;
  if (isNodeGone(error)) return true;
  return (
    error instanceof StaleElementError &&
    (error.reason === 'node-detached' || error.reason === 'frame-detached')
  );
}

async function probeRefState(
  session: BrowserMcpSession,
  tab: Tab,
  ref: string,
  desired: ElementWaitState,
  expectedFrame: Frame | undefined,
  pollStep: () => WaitOptions,
): Promise<
  | { matched: false }
  | { matched: true; frame: Frame; elementDesc?: Record<string, unknown>; stillLive: boolean }
> {
  const { element } = session.lookupRef(tab.id, ref);
  if (expectedFrame && element.frame.id !== expectedFrame.id) {
    throw new StaleElementError('ref belongs to a different frame');
  }
  const docGone = isDocumentGoneForElement(element);
  if (desired === 'detached' || desired === 'hidden') {
    if (docGone) return { matched: true, frame: element.frame, stillLive: false };
    const probeEl =
      element.frame.generation === element.generation
        ? element
        : new Element(
            element.frame,
            element.backendNodeId,
            element.frame.generation,
            element.session,
          );
    try {
      const ok = await probeEl.evaluate(checkRefState, desired, {
        world: 'isolated',
        ...pollStep(),
      });
      if (!ok) return { matched: false };
      return { matched: true, frame: element.frame, stillLive: true };
    } catch (error) {
      if (isConfirmedAbsentError(error, element)) {
        return { matched: true, frame: element.frame, stillLive: false };
      }
      if (isRecoverableProbeError(error)) {
        return { matched: false };
      }
      throw error;
    }
  }
  if (docGone || element.frame.generation !== element.generation) return { matched: false };
  try {
    const ok = await element.evaluate(checkRefState, desired, { world: 'isolated', ...pollStep() });
    if (!ok) return { matched: false };
    const desc = await session.describe(element, pollStep());
    element.assertValid();
    return {
      matched: true,
      frame: element.frame,
      elementDesc: desc as unknown as Record<string, unknown>,
      stillLive: true,
    };
  } catch (error) {
    if (isRecoverableProbeError(error)) return { matched: false };
    throw error;
  }
}

export function dialogMatchesFrame(
  session: BrowserMcpSession,
  tab: Tab,
  frameTarget: FrameTarget,
  dialogFrameId: string | undefined,
): Frame | 'unscoped' | undefined {
  if (!hasExplicitFrameTarget(frameTarget)) return 'unscoped';
  if (!dialogFrameId) return undefined;
  const matched = matchSingleFrame(session, tab, frameTarget);
  return matched && matched.id === dialogFrameId ? matched : undefined;
}

function isProbePinStillValid(
  session: BrowserMcpSession,
  tab: Tab,
  pin: DocumentPin | undefined,
  allowDetached = false,
): boolean {
  if (!pin) return true;
  if (allowDetached && pin.frame.detached) return true;
  return isDocumentPinValid(session, tab, pin);
}

/**
 * Single-source atomic single-tick condition probe used by ALL 5 wait/expect entry points:
 * `browser_wait`, `browser_navigate.expect`, `browser_act` wait steps, `browser_act.expect`,
 * and `browser_act.expect.anyOf`.
 */
export async function probeConditionOnce(
  branch: NormalizedExpectBranch,
  ctx: ProbeContext,
  pollStep: () => WaitOptions,
): Promise<ProbeOutcome> {
  const { session, tab, tabAlias, armed, commitBaseline, inAnyOf } = ctx;

  if (branch.kind === 'newTab') {
    const candidates = armed?.newTabScope
      ? session.attributedNewTabs(armed.newTabScope)
      : session.tabs().filter((candidate) => !armed?.beforeTabIds.has(candidate.id));
    for (const candidate of candidates) {
      if (candidate.closed) continue;
      if (branch.url && !urlPatternMatches(branch.url, candidate.url)) continue;
      return {
        status: 'matched',
        verification: {
          matched: true,
          kind: 'newTab',
          newTab: { tabId: session.tabAlias(candidate.id), url: candidate.url },
        },
      };
    }
    return { status: 'pending' };
  }

  if (branch.kind === 'download') {
    const beforeSeq = armed?.beforeDownloadSeq ?? 0;
    const list = session.downloadList({
      tabId: tabAlias,
      ...(branch.filter ? { filter: branch.filter } : {}),
    });
    const completed = list.find((d) => d.sequence > beforeSeq && d.state === 'completed');
    if (completed) {
      return {
        status: 'matched',
        verification: { matched: true, kind: 'download', download: completed },
      };
    }
    if (!inAnyOf) {
      const terminated = list.find(
        (d) => d.sequence > beforeSeq && d.state !== 'inProgress' && d.state !== 'completed',
      );
      if (terminated) {
        throw new EnrichedStepError(
          new Error(
            `Expected completed download, got state="${terminated.state}" (${terminated.file || terminated.suggestedFilename})`,
          ),
          { download: terminated },
        );
      }
    }
    return { status: 'pending' };
  }

  if (branch.kind === 'modal') {
    const needle = branch.name?.toLowerCase();
    const native = session.dialog(tab.id);
    if (native && (!needle || native.message.toLowerCase().includes(needle))) {
      const dialogScope = dialogMatchesFrame(
        session,
        tab,
        branch.frameTarget,
        session.dialogFrameId(tab.id),
      );
      if (dialogScope) {
        return {
          status: 'matched',
          ...(dialogScope !== 'unscoped' ? { matchedFrame: dialogScope } : {}),
          verification: {
            matched: true,
            kind: 'modal',
            dialog: native,
            ...(dialogScope !== 'unscoped' ? { frameId: session.frameAlias(dialogScope.id) } : {}),
          },
        };
      }
    }
    const frame = matchSingleFrame(session, tab, branch.frameTarget);
    if (!frame) return { status: 'pending' };
    const pin = captureDocumentPin(frame, branch.frameTarget);
    try {
      const found = await session.findActiveModal(tabAlias, frame.id, needle, pollStep());
      if (!found) return { status: 'pending' };
      if (!isProbePinStillValid(session, tab, pin)) return { status: 'pending' };
      return {
        status: 'matched',
        matchedFrame: frame,
        verification: {
          matched: true,
          kind: 'modal',
          modal: found.modal,
          frameId: found.frameId,
        },
      };
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
  }

  if (branch.kind === 'modalGone') {
    if (session.dialog(tab.id)) return { status: 'pending' };
    const explicit = hasExplicitFrameTarget(branch.frameTarget);
    const frameKey = modalGoneFrameKey(branch.frameTarget);
    const frame = matchSingleFrame(session, tab, branch.frameTarget);
    if (!frame) {
      if (explicit) {
        const prev = armed?.seenModalFrames?.get(frameKey);
        if (!prev || !prev.detached) return { status: 'pending' };
      }
      return {
        status: 'matched',
        verification: { matched: true, kind: 'modalGone' },
      };
    }
    if (explicit) armed?.seenModalFrames?.set(frameKey, frame);
    const pin = captureDocumentPin(frame, branch.frameTarget);
    try {
      const active = await session.findActiveModal(tabAlias, frame.id, undefined, pollStep());
      if (active) return { status: 'pending' };
      if (session.dialog(tab.id)) return { status: 'pending' };
      if (frame.detached) {
        return { status: 'matched', verification: { matched: true, kind: 'modalGone' } };
      }
      if (!isProbePinStillValid(session, tab, pin)) return { status: 'pending' };
      return {
        status: 'matched',
        matchedFrame: frame,
        verification: {
          matched: true,
          kind: 'modalGone',
          frameId: session.frameAlias(frame.id),
        },
      };
    } catch (error) {
      if (isRecoverableProbeError(error)) {
        if (explicit && frame.detached) {
          return { status: 'matched', verification: { matched: true, kind: 'modalGone' } };
        }
        return { status: 'pending' };
      }
      throw error;
    }
  }

  // branch.kind === 'document'
  const hasExplicitFrame = hasExplicitFrameTarget(branch.frameTarget);

  if (
    branch.ref !== undefined &&
    !branch.newDocument &&
    !branch.url &&
    !branch.loadState &&
    !branch.textGone
  ) {
    let expectedFrame: Frame | undefined;
    let framePin: DocumentPin | undefined;
    if (hasExplicitFrame) {
      expectedFrame = matchSingleFrame(session, tab, branch.frameTarget);
      if (!expectedFrame) {
        const isNegativeState = branch.state === 'detached' || branch.state === 'hidden';
        let storedFrame: Frame | undefined;
        if (isNegativeState) {
          try {
            storedFrame = session.lookupRef(tabAlias, branch.ref).element.frame;
          } catch {
            storedFrame = undefined;
          }
        }
        if (!isNegativeState || !storedFrame?.detached) return { status: 'pending' };
      } else {
        framePin = captureDocumentPin(expectedFrame, branch.frameTarget);
      }
    }
    const probed = await probeRefState(
      session,
      tab,
      branch.ref,
      branch.state,
      expectedFrame,
      pollStep,
    );
    if (!probed.matched) return { status: 'pending' };
    if (!isProbePinStillValid(session, tab, framePin, !probed.stillLive)) {
      return { status: 'pending' };
    }
    const frameAlias = session.frameAlias(probed.frame.id);
    return {
      status: 'matched',
      ...(probed.stillLive ? { matchedFrame: probed.frame } : {}),
      verification: {
        matched: true,
        kind: 'condition',
        frameId: frameAlias,
        detail: {
          matched: true,
          tabId: tabAlias,
          url: tab.url,
          ref: branch.ref,
          state: branch.state,
          frameId: frameAlias,
          ...(probed.elementDesc ? { element: probed.elementDesc } : {}),
        },
      },
    };
  }

  const frame = matchSingleFrame(session, tab, branch.frameTarget);
  if (!frame) return { status: 'pending' };
  if (branch.newDocument === true) {
    if (!commitBaseline) {
      throw new ActionabilityError(
        'newDocument wait requires a preceding input step that dispatched an action',
      );
    }
    if (!isCommittedNewDocument(frame, commitBaseline)) return { status: 'pending' };
  }

  const pin = captureDocumentPin(frame, branch.frameTarget);
  const frameAlias = session.frameAlias(frame.id);
  const readCurrentUrl = () => (hasExplicitFrame ? frame.url : tab.url);

  const matchedUrl = readCurrentUrl();
  if (branch.url !== undefined && !urlPatternMatches(branch.url, matchedUrl)) {
    return { status: 'pending' };
  }

  if (branch.loadState !== undefined) {
    const requireComplete =
      branch.loadState === 'complete' ||
      branch.loadState === 'load' ||
      branch.loadState === 'networkidle';
    let ready: boolean;
    try {
      ready = await frame.evaluate(
        (needComplete) => {
          const s = document.readyState;
          return needComplete ? s === 'complete' : s === 'interactive' || s === 'complete';
        },
        requireComplete,
        { world: 'isolated', ...pollStep() },
      );
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
    if (!ready) return { status: 'pending' };
    if (branch.loadState === 'networkidle' && frame.networkIdleLoader !== frame.loaderId) {
      return { status: 'pending' };
    }
  }

  const detail: Record<string, unknown> = {
    matched: true,
    tabId: tabAlias,
    url: matchedUrl,
    ...(hasExplicitFrame || branch.newDocument ? { frameId: frameAlias } : {}),
    ...(branch.newDocument ? { newDocument: true } : {}),
    ...(branch.loadState ? { loadState: branch.loadState } : {}),
  };

  if (branch.ref !== undefined) {
    const probed = await probeRefState(session, tab, branch.ref, branch.state, frame, pollStep);
    if (!probed.matched) return { status: 'pending' };
    detail.ref = branch.ref;
    detail.state = branch.state;
    if (probed.elementDesc) detail.element = probed.elementDesc;
  }

  if (branch.target !== undefined) {
    const desired = branch.state;
    const wantAbsent = desired === 'hidden' || desired === 'detached';
    const visibilityFilter =
      desired === 'attached' || desired === 'detached'
        ? undefined
        : { visible: true, enabled: desired === 'enabled' ? true : undefined };
    try {
      if (branch.target.kind === 'text') {
        const exactMatch = branch.target.exact === true;
        const useElementQuery =
          exactMatch || desired === 'attached' || desired === 'enabled' || desired === 'detached';
        if (!useElementQuery) {
          const present = await probeVisibleTextOnce(session, frame, branch.target.text, pollStep);
          if (present === 'pending' || present !== !wantAbsent) return { status: 'pending' };
          if (wantAbsent) detail.textGone = branch.target.text;
          else detail.text = branch.target.text;
        } else {
          const elements = await query(
            frame,
            locatorToSelector(branch.target),
            { limit: 1, visible: desired !== 'attached' && desired !== 'detached', ...pollStep() },
            undefined,
            visibilityFilter,
          );
          if (wantAbsent) {
            if (elements.length !== 0) return { status: 'pending' };
            detail.state = desired;
            detail.text = branch.target.text;
          } else {
            if (!elements.length) return { status: 'pending' };
            detail.state = desired;
            detail.text = branch.target.text;
            detail.element = await session.describe(elements[0]!, pollStep());
          }
        }
      } else if (branch.target.kind === 'role') {
        const matches = await session.findByRole(
          frame,
          {
            role: branch.target.role,
            ...(branch.target.name !== undefined ? { name: branch.target.name } : {}),
            ...(branch.target.exact !== undefined ? { exact: branch.target.exact } : {}),
          },
          pollStep(),
          { limit: 1, ...visibilityFilter },
        );
        if (wantAbsent) {
          if (matches.length !== 0) return { status: 'pending' };
          detail.state = desired;
        } else {
          if (!matches.length) return { status: 'pending' };
          const first = matches[0]!;
          detail.state = desired;
          detail.element = await session.describe(first.element, pollStep(), {
            role: first.role,
            name: first.name,
          });
        }
      } else {
        const elements = await query(
          frame,
          locatorToSelector(branch.target),
          { limit: 1, ...pollStep() },
          undefined,
          visibilityFilter,
        );
        if (wantAbsent) {
          if (elements.length !== 0) return { status: 'pending' };
          detail.state = desired;
        } else {
          if (!elements.length) return { status: 'pending' };
          detail.state = desired;
          detail.element = await session.describe(elements[0]!, pollStep());
        }
      }
    } catch (error) {
      if (isRecoverableProbeError(error)) return { status: 'pending' };
      throw error;
    }
  }

  if (branch.textGone !== undefined) {
    const present = await probeVisibleTextOnce(session, frame, branch.textGone, pollStep);
    if (present === 'pending' || present === true) return { status: 'pending' };
    detail.textGone = branch.textGone;
  }

  if (!isProbePinStillValid(session, tab, pin)) return { status: 'pending' };
  const finalUrl = readCurrentUrl();
  if (branch.url !== undefined && !urlPatternMatches(branch.url, finalUrl)) {
    return { status: 'pending' };
  }
  detail.url = finalUrl;

  return {
    status: 'matched',
    matchedFrame: frame,
    verification: {
      matched: true,
      kind: 'condition',
      ...(hasExplicitFrame || branch.newDocument ? { frameId: frameAlias } : {}),
      detail,
    },
  };
}

export function describeConditionForTimeout(branch: NormalizedExpectBranch): string {
  if (branch.kind === 'modal') {
    return branch.name ? `modal matching ${JSON.stringify(branch.name)}` : 'active modal dialog';
  }
  if (branch.kind === 'modalGone') return 'active modal dialog to close';
  if (branch.kind === 'newTab') {
    return branch.url ? `new tab matching ${JSON.stringify(branch.url)}` : 'new tab';
  }
  if (branch.kind === 'download') {
    return branch.filter ? `download matching ${JSON.stringify(branch.filter)}` : 'download';
  }
  const parts: string[] = [];
  if (branch.newDocument) parts.push(`new document in ${describeFrameTarget(branch.frameTarget)}`);
  if (branch.url) parts.push(`URL ${JSON.stringify(branch.url)}`);
  if (branch.loadState) parts.push(`loadState "${branch.loadState}"`);
  if (branch.ref) parts.push(`ref ${branch.ref} (${branch.state})`);
  if (branch.target) parts.push(`${JSON.stringify(branch.target)} (${branch.state})`);
  if (branch.textGone) parts.push(`textGone ${JSON.stringify(branch.textGone)}`);
  return parts.join(' + ') || 'condition';
}
