import {
  checkElementValueInPage,
  type EditableChildTarget,
  type ElementValueCheck,
} from '../../dom/browser-runtime.ts';
import type { Element } from '../../dom/element.ts';
import { ActionabilityError, StaleElementError, TimeoutError } from '../../errors.ts';
import type { Tab } from '../../page/tab.ts';
import { isContextGone, isNodeGone } from '../../protocol/errors.ts';
import { delay } from '../../utils.ts';
import type { BrowserMcpSession } from '../session.ts';
import type { BatchExecutionState, NormalizedValueCheck, ValueStabilityResult } from './schemas.ts';

type ProbeSettlement =
  | { readonly status: 'ok' }
  | { readonly status: 'expired' }
  | {
      readonly status: 'dialog';
      readonly dialog: { type: string; message: string; defaultPrompt: string };
    };

/**
 * Shared post-probe settlement gate used by `verifyElementValueStability` and `pollConditions`:
 * re-checks cancellation, deadline expiry, and newly opened native dialogs after an async probe
 * (and its object-group cleanup) completes so late/interrupted matches cannot be reported as met.
 */
export function settleProbe(options: {
  signal: AbortSignal;
  deadline: number;
  session: BrowserMcpSession;
  tabId: string;
  checkDialog: boolean;
  dialogAborted?: boolean;
}): ProbeSettlement {
  options.signal.throwIfAborted();
  if (performance.now() >= options.deadline) return { status: 'expired' };
  if (options.checkDialog) {
    const dialog = options.session.dialog(options.tabId);
    if (dialog) return { status: 'dialog', dialog };
    if (options.dialogAborted) {
      return {
        status: 'dialog',
        dialog: { type: 'alert', message: '', defaultPrompt: '' },
      };
    }
  }
  return { status: 'ok' };
}

/**
 * Single source of truth for stable value verification (used by both `wait` steps and `expect`).
 * - Follows the resolved `editedElement` (`backendNodeId`) when a wrapper resolved an inner control
 *   so same-path DOM replacement fails fast with `StaleElementError`, and falls back to
 *   `childTarget` when only a child path is available.
 * - Redacts full values whenever `redactValue` OR node-identity sensitivity (`textFile`) is active.
 */
export async function verifyElementValueStability(options: {
  session: BrowserMcpSession;
  tab: Tab;
  element: Element;
  editedElement?: Element;
  childTarget?: EditableChildTarget;
  childIdentityLost?: boolean;
  proxyTextarea?: boolean;
  ref?: string;
  expectedValue: string;
  stableMs?: number;
  redactValue?: boolean;
  waitOptions: { timeout: number; signal: AbortSignal };
}): Promise<ValueStabilityResult> {
  const { session, tab, element, ref, expectedValue, waitOptions } = options;
  const lastEdit = session.lastEditTarget(element);
  const verifyEl = options.editedElement ?? lastEdit?.editedElement ?? element;
  const refLabel = ref ? `ref ${ref}` : 'target element';
  if (options.proxyTextarea ?? (verifyEl === element && Boolean(lastEdit?.proxyTextarea))) {
    throw new ActionabilityError(
      `Cannot verify full value stability on virtualized proxy textarea ${refLabel}; its buffer only mirrors a local cursor window`,
    );
  }
  const childIdentityLost =
    options.childIdentityLost ??
    (verifyEl === element ? Boolean(lastEdit?.childIdentityLost) : false);
  if (childIdentityLost) {
    throw new StaleElementError(
      `Unable to verify edited child element identity for ${ref ? `ref ${ref}` : 'target element'}`,
      { reason: 'node-detached' },
    );
  }
  const childTarget =
    options.childTarget !== undefined
      ? options.childTarget
      : verifyEl === element
        ? lastEdit?.childTarget
        : undefined;
  const redactValue =
    Boolean(options.redactValue) ||
    session.isSensitiveElement(element) ||
    session.isSensitiveElement(verifyEl);
  const stableMs = options.stableMs ?? 300;
  const sampleIntervalMs = stableMs > 0 ? Math.min(50, Math.max(15, Math.floor(stableMs / 4))) : 40;
  const deadline = performance.now() + waitOptions.timeout;
  const frameId = session.frameAlias(verifyEl.frame.id);
  let stableSince: number | undefined;
  let lastCheck: ElementValueCheck | undefined;

  while (true) {
    waitOptions.signal.throwIfAborted();
    const openDialog = session.dialog(tab.id);
    if (openDialog) {
      return {
        matched: false,
        interruptedByDialog: true,
        dialog: openDialog,
        ...(ref ? { ref } : {}),
        stableMs,
        frameId,
      };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;

    if (
      verifyEl.frame.detached ||
      verifyEl.session.closed ||
      verifyEl.frame.generation !== verifyEl.generation ||
      verifyEl.frame.session !== verifyEl.session
    ) {
      throw new StaleElementError(
        `Element expired or document changed while verifying ${refLabel} value stability`,
        { reason: verifyEl.frame.detached ? 'frame-detached' : 'context-gone' },
      );
    }

    const sampleStartedAt = performance.now();
    let checked: ElementValueCheck;
    try {
      const checkArg =
        childTarget || redactValue
          ? {
              expected: expectedValue,
              ...(childTarget ? { childTarget } : {}),
              ...(redactValue ? { includePreview: false } : {}),
            }
          : expectedValue;
      checked = await verifyEl.evaluate(checkElementValueInPage, checkArg, {
        world: 'isolated',
        timeout: Math.max(1, Math.min(Math.floor(remaining), 2000)),
        signal: waitOptions.signal,
      });
      verifyEl.assertValid();
    } catch (error) {
      if (error instanceof StaleElementError || isNodeGone(error) || isContextGone(error)) {
        const reason =
          error instanceof StaleElementError
            ? error.reason
            : isContextGone(error)
              ? 'context-gone'
              : 'node-detached';
        throw new StaleElementError(
          `Element detached or document changed while verifying ${refLabel} value stability`,
          { cause: error, reason },
        );
      }
      throw error;
    }
    const settled = settleProbe({
      signal: waitOptions.signal,
      deadline,
      session,
      tabId: tab.id,
      checkDialog: true,
    });
    if (settled.status === 'expired') break;
    if (settled.status === 'dialog') {
      return {
        matched: false,
        interruptedByDialog: true,
        dialog: settled.dialog,
        ...(ref ? { ref } : {}),
        stableMs,
        frameId,
      };
    }

    if (!checked.connected) {
      throw new StaleElementError(
        `Element was disconnected or replaced while verifying ${refLabel} value stability`,
        { reason: 'node-detached' },
      );
    }
    if (checked.isProxy) {
      throw new ActionabilityError(
        `Cannot verify full value stability on virtualized proxy textarea ${refLabel}; its buffer only mirrors a local cursor window`,
      );
    }

    lastCheck = checked;
    const now = performance.now();
    if (checked.matches) {
      stableSince ??= now;
      const held = Math.max(0, sampleStartedAt - stableSince);
      if (stableMs === 0 || held >= stableMs) {
        return {
          matched: true,
          ...(ref ? { ref } : {}),
          ...(checked.isPassword
            ? { valueMasked: true }
            : !redactValue && expectedValue.length <= 500
              ? { value: expectedValue }
              : {}),
          valueLength: checked.length,
          stableMs,
          frameId,
        };
      }
      const nextWait = Math.min(sampleIntervalMs, stableMs - held, deadline - now);
      if (nextWait <= 0) continue;
      await delay(Math.ceil(nextWait), waitOptions.signal);
    } else {
      stableSince = undefined;
      const waitLeft = Math.min(sampleIntervalMs, deadline - now);
      if (waitLeft <= 0) break;
      await delay(Math.ceil(waitLeft), waitOptions.signal);
    }
  }

  if (lastCheck?.isPassword) {
    throw new TimeoutError(`Expected password ${refLabel} value to settle for ${stableMs}ms`);
  }
  if (!redactValue && lastCheck?.preview !== undefined && expectedValue.length <= 120) {
    throw new TimeoutError(
      `Expected ${refLabel} value ${JSON.stringify(expectedValue)} to settle for ${stableMs}ms, last observed ${JSON.stringify(lastCheck.preview)}`,
    );
  }
  throw new TimeoutError(
    `Expected ${refLabel} value (length ${expectedValue.length}) to settle for ${stableMs}ms${lastCheck ? `, last observed length ${lastCheck.length}` : ''}`,
  );
}

export function resolveValueExpectation(
  session: BrowserMcpSession,
  tab: Tab,
  spec: NormalizedValueCheck,
  batchState: BatchExecutionState | undefined,
  label: string,
): {
  element: Element;
  editedElement: Element;
  childTarget?: EditableChildTarget;
  childIdentityLost: boolean;
  proxyTextarea: boolean;
  ref?: string;
  expectedValue: string;
  redactValue: boolean;
  stableMs: number;
} {
  if (spec.kind === 'matchStep') {
    const record = batchState?.stepInputs.get(spec.matchStepIndex);
    if (!record) {
      throw new StaleElementError(
        `Step ${spec.matchStepIndex} did not resolve a target element for ${label}`,
      );
    }
    if (spec.ref && record.ref && spec.ref !== record.ref) {
      throw new TypeError(
        `${label} (${spec.matchStepIndex}) targeted ref ${record.ref}, which conflicts with ref ${spec.ref}`,
      );
    }
    return {
      element: record.sourceElement,
      editedElement: record.editedElement,
      childTarget: record.childTarget,
      childIdentityLost: Boolean(record.childIdentityLost),
      proxyTextarea: Boolean(record.proxyTextarea),
      ref: record.ref ?? spec.ref,
      expectedValue: record.text,
      redactValue: record.fromFile,
      stableMs: spec.stableMs,
    };
  }
  const element = session.element(tab.id, spec.ref);
  const lastEdit = session.lastEditTarget(element);
  const editedElement = lastEdit?.editedElement ?? element;
  return {
    element,
    editedElement,
    childTarget: editedElement === element ? lastEdit?.childTarget : undefined,
    childIdentityLost: editedElement === element ? Boolean(lastEdit?.childIdentityLost) : false,
    proxyTextarea: Boolean(lastEdit?.proxyTextarea),
    ref: spec.ref,
    expectedValue: spec.value,
    redactValue: false,
    stableMs: spec.stableMs,
  };
}
