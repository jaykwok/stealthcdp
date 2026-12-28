import { ActionabilityError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import type { FrameTarget, NewTabAttributionScope } from '../policy.ts';
import type { BrowserMcpSession } from '../session.ts';
import { hasExplicitFrameTarget, normalizeLocator, validateFrameTarget } from '../targets.ts';
import type {
  ActExpectBranchInput,
  ActExpectInput,
  ArmedExpectation,
  BatchExecutionState,
  ConditionInput,
  FrameCommitBaseline,
  MatchStepCandidate,
  NavigationBaseline,
  NormalizedActExpect,
  NormalizedDocumentCondition,
  NormalizedExpectBranch,
  NormalizedValueCheck,
  NormalizedWaitStep,
  WaitStepInput,
} from './schemas.ts';

function captureCommitBaseline(tab: Tab): Map<string, FrameCommitBaseline> {
  return new Map(tab.frames.map((f) => [f.id, { frame: f, documentCommit: f.documentCommit }]));
}

export function recordDispatchedBaseline(
  batchState: BatchExecutionState | undefined,
  tab: Tab,
): void {
  if (!batchState) return;
  batchState.ledger.markDispatched();
  batchState.navigationBaseline = { kind: 'dispatched', commits: captureCommitBaseline(tab) };
}

export function recordNoOpBaseline(
  batchState: BatchExecutionState | undefined,
  reason: string,
): void {
  if (!batchState) return;
  batchState.navigationBaseline = { kind: 'not-dispatched', reason };
}

export function requireDispatchedBaseline(
  baseline: NavigationBaseline | undefined,
): Map<string, FrameCommitBaseline> {
  if (!baseline || baseline.kind === 'unavailable') {
    throw new ActionabilityError(
      'newDocument wait requires a preceding input step that dispatched an action (e.g. click/fill followed by {"action":"wait","newDocument":true,"target":{"css":"#done"}})',
    );
  }
  if (baseline.kind === 'not-dispatched') {
    throw new ActionabilityError(baseline.reason);
  }
  return baseline.commits;
}

function validateMatchStepReference(
  steps: readonly MatchStepCandidate[],
  matchStepIndex: number,
  currentIndex: number,
  explicitRef: string | undefined,
  label: string,
): void {
  if (!Number.isInteger(matchStepIndex) || matchStepIndex < 0 || matchStepIndex >= currentIndex) {
    throw new TypeError(
      `${label} (${matchStepIndex}) must reference an earlier step index (0..${Math.max(0, currentIndex - 1)})`,
    );
  }
  const prior = steps[matchStepIndex];
  if (!prior) {
    throw new TypeError(`${label} (${matchStepIndex}) does not reference a valid step`);
  }
  const isReplaceEdit =
    prior.action === 'fill' ||
    (prior.action === 'type' &&
      prior.replace === true &&
      (prior.ref !== undefined || prior.target !== undefined));
  if (!isReplaceEdit) {
    throw new TypeError(
      `${label} (${matchStepIndex}) must reference an earlier "fill" or "type" (with replace: true and ref) step (e.g. {"action":"wait","matchStepIndex":0,"stableMs":300})`,
    );
  }
  if (prior.optional === true) {
    throw new TypeError(
      `${label} (${matchStepIndex}) cannot reference an optional step (step ${matchStepIndex} may be skipped)`,
    );
  }
  if (explicitRef !== undefined && typeof prior.ref === 'string' && prior.ref !== explicitRef) {
    throw new TypeError(
      `${label} (${matchStepIndex}) targets ref ${prior.ref}, which conflicts with ref ${explicitRef}`,
    );
  }
}

/** Shared validation and normalization for value-stability checks in both `wait` steps and `expect`. */
function normalizeValueStabilityCheck(options: {
  value: string | undefined;
  matchStepIndex: number | undefined;
  stableMs: number | undefined;
  ref: string | undefined;
  hasIncompatibleFields: boolean;
  incompatibleMessage: string;
  label: string;
  steps?: readonly MatchStepCandidate[];
  currentIndex?: number;
  missingStepsMessage: string;
  missingRefMessage: string;
}): NormalizedValueCheck {
  const { value, matchStepIndex, ref, label } = options;
  if (value !== undefined && matchStepIndex !== undefined) {
    throw new TypeError(`Give either "value" or "matchStepIndex" in ${label}, not both`);
  }
  if (value === undefined && matchStepIndex === undefined) {
    throw new TypeError(`"stableMs" in ${label} requires "value" or "matchStepIndex"`);
  }
  if (options.hasIncompatibleFields) {
    throw new TypeError(options.incompatibleMessage);
  }
  const stableMs = options.stableMs ?? 300;
  if (value !== undefined) {
    if (ref === undefined) throw new TypeError(options.missingRefMessage);
    return { kind: 'value', ref, value, stableMs };
  }
  if (!options.steps) {
    throw new TypeError(options.missingStepsMessage);
  }
  validateMatchStepReference(
    options.steps,
    matchStepIndex!,
    options.currentIndex ?? options.steps.length,
    ref,
    `${label}.matchStepIndex`,
  );
  return {
    kind: 'matchStep',
    ...(ref !== undefined ? { ref } : {}),
    matchStepIndex: matchStepIndex!,
    stableMs,
  };
}

/** Normalizes `browser_wait.condition` or `browser_navigate.expect` into a strict internal document condition. */
export function normalizeCondition(
  input: ConditionInput,
  label = 'condition',
): NormalizedDocumentCondition {
  const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasLoadState = input.loadState !== undefined;
  const count = [hasTarget, hasRef, hasUrl, hasTextGone, hasLoadState].filter(Boolean).length;
  if (count === 0) {
    throw new TypeError(
      `${label} requires one of "target", "ref", "url", "textGone", or "loadState"`,
    );
  }
  if (count > 1) {
    throw new TypeError(
      `${label} accepts only one condition kind ("target", "ref", "url", "textGone", or "loadState")`,
    );
  }
  if (input.state !== undefined && !hasTarget && !hasRef) {
    throw new TypeError(`"state" in ${label} requires "target" or "ref"`);
  }
  if (hasTarget) {
    return {
      kind: 'document',
      frameTarget,
      target: normalizeLocator(input.target!, `${label}.target`),
      state: input.state ?? 'visible',
    };
  }
  if (hasRef) {
    return {
      kind: 'document',
      frameTarget,
      ref: input.ref!,
      state: input.state ?? 'visible',
    };
  }
  if (hasUrl) {
    return { kind: 'document', frameTarget, url: input.url!, state: 'visible' };
  }
  if (hasTextGone) {
    return { kind: 'document', frameTarget, textGone: input.textGone!, state: 'visible' };
  }
  return { kind: 'document', frameTarget, loadState: input.loadState!, state: 'visible' };
}

/** Normalizes a `browser_act` `wait` step (allowing single-document compound combinations with `newDocument`). */
export function normalizeWaitStep(
  input: WaitStepInput,
  batch?: { steps: readonly MatchStepCandidate[]; stepIndex: number },
): NormalizedWaitStep {
  const label = 'wait step';
  const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
  const hasFrame = hasExplicitFrameTarget(frameTarget);
  const hasValue = input.value !== undefined;
  const hasMatchStep = input.matchStepIndex !== undefined;
  const hasStableMs = input.stableMs !== undefined;
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasLoadState = input.loadState !== undefined;
  const hasNewDocument = input.newDocument === true;

  if (hasValue || hasMatchStep || hasStableMs) {
    return normalizeValueStabilityCheck({
      value: input.value,
      matchStepIndex: input.matchStepIndex,
      stableMs: input.stableMs,
      ref: input.ref,
      hasIncompatibleFields:
        input.ms !== undefined ||
        hasTarget ||
        input.state !== undefined ||
        hasUrl ||
        hasTextGone ||
        hasLoadState ||
        hasNewDocument ||
        hasFrame,
      incompatibleMessage: `Value stability check ("value"/"matchStepIndex"/"stableMs") cannot be combined with other wait fields in ${label} (put "frame" on the referenced fill step, then use {"action":"wait","matchStepIndex":0,"stableMs":300})`,
      label,
      steps: batch?.steps,
      currentIndex: batch?.stepIndex,
      missingStepsMessage: `"matchStepIndex" is only supported in browser_act wait steps`,
      missingRefMessage: `"value" in ${label} requires "ref"`,
    });
  }

  if (hasNewDocument) {
    if (!batch) {
      throw new TypeError(`"newDocument" is only supported in browser_act wait steps`);
    }
    const hasPrecedingAction = batch.steps
      .slice(0, batch.stepIndex)
      .some((prior) => prior.action !== 'wait');
    if (!hasPrecedingAction) {
      throw new TypeError(
        `"newDocument" in ${label} requires at least one preceding non-wait step that triggers navigation (e.g. click/fill followed by {"action":"wait","newDocument":true,"target":{"css":"#done"}})`,
      );
    }
    if (hasRef) {
      throw new TypeError(
        `"newDocument" cannot be combined with "ref" (refs belong to the previous document); use "target"`,
      );
    }
  }

  if (hasRef && hasTarget) {
    throw new TypeError(`Give either "ref" or "target" in ${label}, not both`);
  }
  if (input.state !== undefined && !hasTarget && !hasRef) {
    throw new TypeError(`"state" in ${label} requires "target" or "ref"`);
  }

  const hasDocCondition =
    hasTarget || hasRef || hasUrl || hasTextGone || hasLoadState || hasNewDocument;
  if (!hasDocCondition) {
    if (input.ms === undefined) {
      throw new TypeError(
        `${label} requires at least one condition ("ms", "target", "ref", "url", "textGone", "loadState", "newDocument", "value", or "matchStepIndex")`,
      );
    }
    if (hasFrame) {
      throw new TypeError(`"frameId"/"frame" in ${label} requires a page condition`);
    }
    return { kind: 'delay', ms: input.ms };
  }

  return {
    kind: 'document',
    frameTarget,
    ...(hasNewDocument ? { newDocument: true } : {}),
    ...(hasUrl ? { url: input.url! } : {}),
    ...(hasLoadState ? { loadState: input.loadState! } : {}),
    ...(hasTarget ? { target: normalizeLocator(input.target!, `${label}.target`) } : {}),
    ...(hasRef ? { ref: input.ref! } : {}),
    state: input.state ?? 'visible',
    ...(hasTextGone ? { textGone: input.textGone! } : {}),
    ...(input.ms !== undefined ? { delayMs: input.ms } : {}),
  };
}

function normalizeExpectBranch(
  input: ActExpectBranchInput,
  options: { allowDownload: boolean; label: string },
): NormalizedExpectBranch {
  const { allowDownload, label } = options;
  const hasTarget = input.target !== undefined;
  const hasRef = input.ref !== undefined;
  const hasUrl = input.url !== undefined;
  const hasTextGone = input.textGone !== undefined;
  const hasModal = input.modal !== undefined;
  const hasModalGone = input.modalGone !== undefined;
  const hasNewTab = input.newTab !== undefined;
  const hasDownload = input.download !== undefined;

  const kinds = [
    hasTarget,
    hasRef,
    hasUrl,
    hasTextGone,
    hasModal,
    hasModalGone,
    hasNewTab,
    hasDownload,
  ].filter(Boolean).length;
  if (kinds === 0) {
    throw new TypeError(
      `${label} requires one condition ("target", "ref", "url", "textGone", "modal", "modalGone", "newTab"${allowDownload ? ', or "download"' : ''})`,
    );
  }
  if (kinds > 1) {
    throw new TypeError(`${label} accepts only one condition kind`);
  }

  if (hasDownload) {
    if (!allowDownload) {
      throw new TypeError('expect.download requires downloadDir to be configured on the server');
    }
    if (input.state !== undefined || input.frameId !== undefined || input.frame !== undefined) {
      throw new TypeError(
        `${label}.download cannot be combined with "state", "frameId", or "frame"`,
      );
    }
    const filter = typeof input.download === 'object' ? input.download.filter : undefined;
    return { kind: 'download', ...(filter !== undefined ? { filter } : {}) };
  }

  if (hasNewTab) {
    if (input.state !== undefined || input.frameId !== undefined || input.frame !== undefined) {
      throw new TypeError(`${label}.newTab cannot be combined with "state", "frameId", or "frame"`);
    }
    const url = typeof input.newTab === 'object' ? input.newTab.url : undefined;
    return { kind: 'newTab', ...(url !== undefined ? { url } : {}) };
  }

  if (hasModal) {
    if (input.state !== undefined) {
      throw new TypeError(`${label}.modal cannot be combined with "state"`);
    }
    const frameTarget = validateFrameTarget(input.frameId, input.frame, `${label}.frame`);
    const name = typeof input.modal === 'object' ? input.modal.name : undefined;
    return {
      kind: 'modal',
      ...(name !== undefined ? { name } : {}),
      frameTarget,
    };
  }

  if (hasModalGone) {
    if (input.state !== undefined) {
      throw new TypeError(`${label}.modalGone cannot be combined with "state"`);
    }
    return {
      kind: 'modalGone',
      frameTarget: validateFrameTarget(input.frameId, input.frame, `${label}.frame`),
    };
  }

  return normalizeCondition(
    {
      ...(hasTarget ? { target: input.target } : {}),
      ...(hasRef ? { ref: input.ref } : {}),
      ...(input.state !== undefined ? { state: input.state } : {}),
      ...(hasUrl ? { url: input.url } : {}),
      ...(hasTextGone ? { textGone: input.textGone } : {}),
      ...(input.frameId !== undefined ? { frameId: input.frameId } : {}),
      ...(input.frame !== undefined ? { frame: input.frame } : {}),
    },
    label,
  );
}

/** Strictly validates and normalizes `browser_act.expect` once during batch preflight. */
export function normalizeActExpect(
  input: ActExpectInput,
  options: { allowDownload: boolean; steps?: readonly MatchStepCandidate[] },
): NormalizedActExpect {
  const { allowDownload, steps } = options;
  if (input.anyOf !== undefined) {
    const otherKeys = Object.entries(input).filter(([k, v]) => k !== 'anyOf' && v !== undefined);
    if (otherKeys.length > 0) {
      throw new TypeError(
        '"anyOf" in expect cannot be combined with other top-level expect fields',
      );
    }
    if (input.anyOf.length < 2 || input.anyOf.length > 5) {
      throw new TypeError('"anyOf" in expect requires 2 to 5 branches');
    }
    return {
      kind: 'anyOf',
      branches: input.anyOf.map((branch, idx) =>
        normalizeExpectBranch(branch, { allowDownload, label: `expect.anyOf[${idx}]` }),
      ),
    };
  }

  const hasValueCheck =
    input.value !== undefined || input.matchStepIndex !== undefined || input.stableMs !== undefined;
  if (hasValueCheck) {
    return normalizeValueStabilityCheck({
      value: input.value,
      matchStepIndex: input.matchStepIndex,
      stableMs: input.stableMs,
      ref: input.ref,
      hasIncompatibleFields:
        input.target !== undefined ||
        input.state !== undefined ||
        input.url !== undefined ||
        input.textGone !== undefined ||
        input.loadState !== undefined ||
        input.modal !== undefined ||
        input.modalGone !== undefined ||
        input.newTab !== undefined ||
        input.download !== undefined ||
        input.frameId !== undefined ||
        input.frame !== undefined,
      incompatibleMessage:
        'Value stability expect ("value"/"matchStepIndex"/"stableMs") cannot be combined with other expect conditions',
      label: 'expect',
      steps,
      missingStepsMessage: 'expect "matchStepIndex" requires browser_act steps',
      missingRefMessage: 'expect "value" requires "ref"',
    });
  }

  if (input.loadState !== undefined) {
    if (
      input.target !== undefined ||
      input.ref !== undefined ||
      input.state !== undefined ||
      input.url !== undefined ||
      input.textGone !== undefined ||
      input.modal !== undefined ||
      input.modalGone !== undefined ||
      input.newTab !== undefined ||
      input.download !== undefined
    ) {
      throw new TypeError('"loadState" in expect cannot be combined with other conditions');
    }
    return {
      kind: 'document',
      loadState: input.loadState,
      frameTarget: validateFrameTarget(input.frameId, input.frame, 'expect.frame'),
      state: 'visible',
    };
  }

  return normalizeExpectBranch(input, { allowDownload, label: 'expect' });
}

/** Collects all explicit `ref` strings referenced by a normalized `expect` for preflight ownership checks. */
export function collectExpectRefs(normalized: NormalizedActExpect): string[] {
  if (normalized.kind === 'document') return normalized.ref ? [normalized.ref] : [];
  if (normalized.kind === 'value') return [normalized.ref];
  if (normalized.kind === 'matchStep') return normalized.ref ? [normalized.ref] : [];
  if (normalized.kind === 'anyOf') {
    const refs: string[] = [];
    for (const b of normalized.branches) {
      if (b.kind === 'document' && b.ref) refs.push(b.ref);
    }
    return refs;
  }
  return [];
}

export function modalGoneFrameKey(frameTarget: FrameTarget): string {
  if (frameTarget.frameId !== undefined) return `id:${frameTarget.frameId}`;
  if (frameTarget.frame !== undefined) {
    return `frame:${frameTarget.frame.name ?? ''}|${frameTarget.frame.url ?? ''}`;
  }
  return 'main';
}

export function armExpectation(
  session: BrowserMcpSession,
  tab?: Tab,
  normalizedExpect?: NormalizedActExpect,
  newTabScope?: NewTabAttributionScope,
): ArmedExpectation {
  const seenModalFrames = new Map<string, Frame>();
  if (tab && normalizedExpect) {
    const recordIfPresent = (branch: NormalizedExpectBranch) => {
      if (branch.kind !== 'modalGone' || !hasExplicitFrameTarget(branch.frameTarget)) return;
      try {
        const matches = session.matchFrames(tab, branch.frameTarget);
        if (matches.length === 1 && !matches[0]!.detached) {
          seenModalFrames.set(modalGoneFrameKey(branch.frameTarget), matches[0]!);
        }
      } catch {}
    };
    if (normalizedExpect.kind === 'anyOf') {
      for (const b of normalizedExpect.branches) recordIfPresent(b);
    } else if (normalizedExpect.kind !== 'value' && normalizedExpect.kind !== 'matchStep') {
      recordIfPresent(normalizedExpect);
    }
  }
  return {
    beforeTabIds: new Set(session.tabs().map((t) => t.id)),
    beforeDownloadSeq: session.latestDownload,
    seenModalFrames,
    ...(newTabScope ? { newTabScope } : {}),
  };
}
