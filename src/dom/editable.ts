import type { Protocol } from 'devtools-protocol';
import { ActionabilityError, StaleElementError } from '../errors.ts';
import type { InputAction } from '../input/action.ts';
import {
  resolveEffectiveFillCadence,
  validateFillCadence,
  type FillCadence,
  type InputCheckpoint,
  type InputOptions,
  type InputReport,
} from '../input/behavior.ts';
import type { KeyboardTypeOptions } from '../input/input.ts';
import type { Frame } from '../page/frames.ts';
import { throwEvaluationException } from '../page/runtime.ts';
import type { Command, Params, Result, Session } from '../protocol/connection.ts';
import { isContextGone, isNodeGone, isObjectGone } from '../protocol/errors.ts';
import { abortReason, delay, GRAPHEME_SEGMENTER, type WaitOptions } from '../utils.ts';
import {
  applyDomSelect,
  applyFallbackSelect,
  focusSelectElement,
  inspectSelectElement,
  isEditableTargetFocusedInPage,
  prepareEditableElement,
  resolveEditableChildInPage,
  type ApplyDomSelectOutcome,
  type EditableChildTarget,
} from './browser-runtime.ts';
import type { Element, ElementEvaluateOptions } from './element.ts';

/**
 * How `fill()` and `type({ replace: true })` clear existing content before writing:
 * - `'auto'` (default): uses DOM selection for standard visible `<input>`/`<textarea>` controls and
 *   platform Select-All (`Meta+a` on macOS, `Control+a` elsewhere) + `Backspace` for visually hidden
 *   or ARIA proxy `<textarea>` editors and `contenteditable` editing hosts.
 * - `'dom'`: always uses `el.select()` / Range selection.
 * - `'shortcut'`: always clears via platform Select-All (`Meta+a` on macOS, `Control+a` elsewhere)
 *   followed by `Backspace`.
 */
export type ClearStrategy = 'auto' | 'dom' | 'shortcut';

/** @internal Immutable receipt of the editable target resolved by `Element.fill()` / `Element.type()`. */
export interface EditTargetReceipt {
  readonly editedElement?: Element;
  readonly childTarget?: EditableChildTarget;
  readonly childIdentityLost: boolean;
  readonly proxyTextarea: boolean;
}

export interface FillOptions extends InputOptions {
  /** How existing content is cleared before inserting text. Defaults to `'auto'`. */
  clearStrategy?: ClearStrategy;
  /**
   * Text insertion cadence override (defaults to `tab.inputBehavior.policy.fillCadence`, which
   * defaults to `'instant'`). `'instant'` issues one `Input.insertText`; `'chunked'` streams
   * indent-safe word chunks via `Input.insertText` with light seeded jitter (configured via
   * `InputPolicy.fillDelay`, default `[12, 36]` ms) and mid-insertion focus checks.
   */
  cadence?: FillCadence;
  /** @internal Fail before mutating when wrapper redirection cannot resolve the inner editable node ID. */
  requireResolvedChildIdentity?: boolean;
  /** @internal Invoked synchronously once `prepareEditable` resolves the target editable control. */
  onEditTarget?: (receipt: EditTargetReceipt) => void;
}

export interface TypeOptions extends KeyboardTypeOptions {
  /** Select the whole value first, so the typed text replaces it. */
  replace?: boolean;
  /** Clearing strategy used when `replace: true`. Defaults to `'auto'`. */
  clearStrategy?: ClearStrategy;
  /** @internal Fail before mutating when wrapper redirection cannot resolve the inner editable node ID. */
  requireResolvedChildIdentity?: boolean;
  /** @internal Invoked synchronously once `prepareEditable` resolves the target editable control. */
  onEditTarget?: (receipt: EditTargetReceipt) => void;
}

const DEFAULT_FILL_CHUNK_SIZE: [number, number] = [12, 28];
const INTRA_LINE_BREAK_RE = /^[ \t,;)}\].]$/;
const OPEN_DELIMITER_RE = /^[({["'`]$/;
const isLineBreakCluster = (cluster: string): boolean =>
  cluster === '\n' || cluster === '\r' || cluster === '\r\n';
const DEFAULT_MAX_AUTO_CHUNKS = 45;

/** @internal */
export function splitFillChunks(
  text: string,
  chunkSize: [number, number] = DEFAULT_FILL_CHUNK_SIZE,
  rand: () => number = Math.random,
  autoChunkSize = false,
  maxAutoChunks = DEFAULT_MAX_AUTO_CHUNKS,
): string[] {
  const cps = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  const n = cps.length;
  if (n === 0) return [];
  let [minSize, maxSize] = chunkSize;
  if (autoChunkSize && n > 700) {
    const target = Math.ceil(n / Math.max(1, maxAutoChunks - 5));
    minSize = Math.max(minSize, Math.round(target * 0.7));
    maxSize = Math.max(maxSize, Math.round(target * 1.3));
  }
  // Precompute leading-indentation positions and last non-whitespace index in O(N) so we never cut
  // adjacent to a newline, inside leading line indentation (auto-indent stacking), immediately
  // after an opening bracket/quote (auto-close pairing), or leaving a 1-grapheme tail chunk.
  const inLeadingIndent = new Uint8Array(n);
  let leading = true;
  let lastNonWs = -1;
  for (let i = 0; i < n; i++) {
    const ch = cps[i]!;
    inLeadingIndent[i] = leading ? 1 : 0;
    if (isLineBreakCluster(ch)) {
      leading = true;
    } else if (ch !== ' ' && ch !== '\t') {
      leading = false;
      lastNonWs = i;
    }
  }
  const avoidSingleCharChunk = minSize >= 2;
  const isForbiddenCut = (cut: number): boolean => {
    if (cut <= 0 || cut >= n || cut > lastNonWs) return true;
    if (avoidSingleCharChunk && cut >= n - 1) return true;
    const prev = cps[cut - 1]!;
    const next = cps[cut]!;
    if (isLineBreakCluster(prev) || isLineBreakCluster(next)) return true;
    if (inLeadingIndent[cut]) return true;
    if (OPEN_DELIMITER_RE.test(prev)) return true;
    return false;
  };
  const chunks: string[] = [];
  let offset = 0;
  while (offset < n) {
    const span = minSize + Math.floor(rand() * (maxSize - minSize + 1));
    if (offset + span >= n) {
      chunks.push(cps.slice(offset).join(''));
      break;
    }
    const target = offset + span;
    const minBreak = offset + Math.max(avoidSingleCharChunk ? 2 : 1, Math.floor(span * 0.6));
    const maxBreak = Math.min(n - 1, offset + Math.ceil(span * 1.25));
    let cut = -1;
    // 1. Prefer an intra-line word/punctuation boundary near target.
    for (let idx = target; idx <= maxBreak; idx++) {
      if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!) && !isForbiddenCut(idx)) {
        cut = idx;
        break;
      }
    }
    if (cut === -1) {
      for (let idx = target - 1; idx >= minBreak; idx--) {
        if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!) && !isForbiddenCut(idx)) {
          cut = idx;
          break;
        }
      }
    }
    // 2. Otherwise take target if safe, or advance forward past any newline + leading indent + first token.
    if (cut === -1) {
      if (!isForbiddenCut(target)) {
        cut = target;
      } else {
        for (let idx = target + 1; idx < n; idx++) {
          if (!isForbiddenCut(idx)) {
            if (INTRA_LINE_BREAK_RE.test(cps[idx - 1]!)) {
              cut = idx;
              break;
            }
            if (cut === -1) cut = idx;
            // Keep extending a short distance to finish the current identifier/token if possible.
            if (idx - cut >= 12) break;
          }
        }
      }
    }
    if (cut === -1 || cut <= offset) {
      chunks.push(cps.slice(offset).join(''));
      break;
    }
    chunks.push(cps.slice(offset, cut).join(''));
    offset = cut;
  }
  if (!autoChunkSize || chunks.length <= maxAutoChunks) return chunks;
  // Coalesce adjacent chunks (removing boundaries never introduces forbidden cuts).
  const merged: string[] = [];
  const targetMerged = Math.max(maxSize, Math.ceil(n / maxAutoChunks));
  for (const piece of chunks) {
    const prev = merged.at(-1);
    if (prev !== undefined && prev.length + piece.length <= targetMerged) {
      merged[merged.length - 1] = prev + piece;
    } else {
      merged.push(piece);
    }
  }
  return merged;
}

export interface EditableHost {
  readonly self: Element;
  readonly frame: Frame;
  readonly session: Session;
  readonly generation: number;
  assertValid(): void;
  step(): WaitOptions;
  createSiblingElement(backendNodeId: Protocol.DOM.BackendNodeId): Element;
  send<M extends Command>(session: Session, method: M, ...params: Params<M>): Promise<Result<M>>;
  withIsolatedObject<T>(
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected?: boolean,
  ): Promise<T>;
  evaluateIsolated<T = unknown, A = unknown>(
    fn: (element: HTMLElement, arg: A) => T | Promise<T>,
    arg?: A,
  ): Promise<T>;
  evaluateDeclaration<T = unknown, A = unknown>(
    declaration: string,
    arg?: A,
    options?: ElementEvaluateOptions,
    onBeforeCall?: () => void | Promise<void>,
    onSent?: () => void,
  ): Promise<T>;
  runInput<T>(
    name: string,
    options: InputOptions,
    task: (action: InputAction) => Promise<T>,
  ): Promise<T>;
  checkFocusOn(target: Element, allowDescendant: boolean, options?: WaitOptions): Promise<boolean>;
  withFocusTargetObject<T>(
    target: Element,
    fn: (objectId: string, send: EditableHost['send']) => Promise<T>,
  ): Promise<T>;
}

async function resolveEditableChildElement(
  host: EditableHost,
  childTarget: EditableChildTarget,
): Promise<{ element?: Element; error?: unknown }> {
  try {
    const backendNodeId = await host.withIsolatedObject(async (objectId, group) => {
      const res = await host.send(host.session, 'Runtime.callFunctionOn', {
        objectId,
        objectGroup: group,
        functionDeclaration: `function(t){return (${resolveEditableChildInPage.toString()})(this,t)}`,
        arguments: [{ value: childTarget }],
        returnByValue: false,
      });
      throwEvaluationException(res, host.session);
      const childObjId = res.result.objectId;
      if (!childObjId) return undefined;
      const described = await host.send(host.session, 'DOM.describeNode', {
        objectId: childObjId,
        depth: 0,
      });
      return described.node.backendNodeId;
    });
    if (typeof backendNodeId === 'number' && backendNodeId > 0) {
      return { element: host.createSiblingElement(backendNodeId) };
    }
    return {};
  } catch (error) {
    // Plain edits degrade gracefully via childTarget; textFile fails fast with `error`.
    return { error };
  }
}

async function prepareEditable(
  host: EditableHost,
  op: 'fill' | 'type',
  selectContent: boolean,
  strategy: ClearStrategy,
  requireResolvedChildIdentity: boolean,
  onEditTarget?: (receipt: EditTargetReceipt) => void,
): Promise<{
  mode: 'none' | 'dom' | 'shortcut';
  hadSelection: boolean;
  resolvedToChild: boolean;
  receipt: EditTargetReceipt;
}> {
  const outcome = await host.evaluateIsolated(prepareEditableElement, {
    op,
    selectContent,
    strategy,
  });
  if (!outcome || typeof outcome !== 'object' || outcome.ok === false) {
    throw new ActionabilityError(
      outcome && typeof outcome === 'object' && 'error' in outcome
        ? String(outcome.error)
        : op === 'fill'
          ? 'fill() requires an input, textarea or contenteditable element'
          : 'type() requires an enabled editable element',
    );
  }
  const resolvedToChild = outcome.resolvedToChild === true;
  const childTarget = resolvedToChild ? outcome.childTarget : undefined;
  const proxyTextarea = outcome.proxyTextarea === true;
  let editedElement: Element | undefined;
  let childIdentityLost = false;
  let childResolutionCause: unknown;
  if (resolvedToChild && childTarget) {
    const resolved = await resolveEditableChildElement(host, childTarget);
    editedElement = resolved.element;
    childResolutionCause = resolved.error;
    if (!editedElement) childIdentityLost = true;
  } else if (resolvedToChild) {
    childIdentityLost = true;
  }
  const receipt: EditTargetReceipt = {
    ...(editedElement ? { editedElement } : {}),
    ...(childTarget ? { childTarget } : {}),
    childIdentityLost,
    proxyTextarea,
  };
  onEditTarget?.(receipt);
  if (requireResolvedChildIdentity && childIdentityLost) {
    throw new ActionabilityError(
      'Cannot edit wrapper control: inner editable element identity could not be resolved',
      childResolutionCause !== undefined ? { cause: childResolutionCause } : undefined,
    );
  }
  return {
    mode: outcome.mode,
    hadSelection: outcome.hadSelection,
    resolvedToChild,
    receipt,
  };
}

async function assertEditableFocused(
  host: EditableHost,
  receipt: EditTargetReceipt,
  resolvedToChild: boolean,
  message: string,
): Promise<void> {
  // When a wrapper already resolved its specific inner editable child, verify focus on that
  // exact child via the shared browser-runtime predicate so sibling or nested controls inside
  // the same wrapper/contenteditable cannot receive the write.
  const focusTarget = receipt.editedElement ?? host.self;
  const allowDescendant = !receipt.editedElement && resolvedToChild;
  const focused = await host.checkFocusOn(focusTarget, allowDescendant);
  if (!focused) throw new ActionabilityError(message);
}

async function clearWithShortcut(host: EditableHost, options: InputOptions): Promise<void> {
  const selectAll = host.frame.tab.keyboard.mac ? 'Meta+a' : 'Control+a';
  await host.frame.tab.keyboard.press(selectAll, options);
  await host.frame.tab.keyboard.press('Backspace', options);
}

export async function fillElement(
  host: EditableHost,
  text: string,
  options: FillOptions = {},
): Promise<void> {
  const {
    clearStrategy = 'auto',
    cadence,
    requireResolvedChildIdentity,
    onEditTarget,
    ...input
  } = options;
  if (!['auto', 'dom', 'shortcut'].includes(clearStrategy))
    throw new TypeError('Invalid clearStrategy');
  const effectiveCadence = resolveEffectiveFillCadence(
    host.frame.tab.inputBehavior.policy,
    cadence,
    text,
  );
  validateFillCadence(effectiveCadence, false);
  await host.runInput('fill', input, async () => {
    if (input.signal?.aborted) throw abortReason(input.signal);
    const { mode, hadSelection, resolvedToChild, receipt } = await prepareEditable(
      host,
      'fill',
      true,
      clearStrategy,
      requireResolvedChildIdentity === true,
      onEditTarget,
    );
    host.assertValid();
    if (input.signal?.aborted) throw abortReason(input.signal);
    const fillGuard = () => {
      host.assertValid();
    };
    const checkFocus = () =>
      assertEditableFocused(
        host,
        receipt,
        resolvedToChild,
        'Fill target lost focus before insertion',
      );
    const insertContent = async () => {
      if (effectiveCadence !== 'chunked') {
        await host.frame.tab.keyboard.insertText(text, {
          ...host.step(),
          guard: fillGuard,
        });
        return;
      }
      const behavior = host.frame.tab.inputBehavior;
      const rand = () => behavior.random();
      const chunks = splitFillChunks(text, DEFAULT_FILL_CHUNK_SIZE, rand, true);
      if (chunks.length <= 1) {
        await host.frame.tab.keyboard.insertText(text, {
          ...host.step(),
          guard: fillGuard,
        });
        return;
      }
      const [minDelay, maxDelay] = behavior.policy.fillDelay;
      const focusTarget = receipt.editedElement ?? host.self;
      const allowDescendant = !receipt.editedElement && resolvedToChild;
      await host.withFocusTargetObject(focusTarget, async (objectId, send) => {
        const verifyChunkFocus = async (completedChunks: number, insertedChars: number) => {
          let reply: Protocol.Runtime.CallFunctionOnResponse;
          try {
            reply = await send(focusTarget.session, 'Runtime.callFunctionOn', {
              objectId,
              functionDeclaration: `function(childAllowed){return (${isEditableTargetFocusedInPage.toString()})(this,childAllowed)}`,
              arguments: [{ value: allowDescendant }],
              returnByValue: true,
            });
          } catch (error) {
            if (isNodeGone(error) || isContextGone(error) || isObjectGone(error)) {
              throw new StaleElementError(
                completedChunks === 0
                  ? 'Fill target became detached before insertion'
                  : `Fill target became detached mid-insertion after ${completedChunks}/${chunks.length} chunks (${insertedChars} chars)`,
                { cause: error, reason: isContextGone(error) ? 'context-gone' : 'node-detached' },
              );
            }
            throw error;
          }
          throwEvaluationException(reply, focusTarget.session);
          if (reply.result.value !== true) {
            throw new ActionabilityError(
              completedChunks === 0
                ? 'Fill target lost focus before insertion'
                : `Fill target lost focus mid-insertion after ${completedChunks}/${chunks.length} chunks (${insertedChars} chars)`,
            );
          }
        };
        let insertedChars = 0;
        const activeAction = behavior.current;
        for (let i = 0; i < chunks.length; i++) {
          host.assertValid();
          if (input.signal?.aborted) throw abortReason(input.signal);
          // Re-verify focus on every chunk including chunk 0 so focus loss during
          // withIsolatedObject() / DOM.resolveNode cannot misdeliver the first chunk.
          await verifyChunkFocus(i, insertedChars);
          const stepWait = host.step();
          await host.frame.tab.keyboard.insertText(chunks[i]!, {
            ...stepWait,
            guard: fillGuard,
          });
          insertedChars += Array.from(chunks[i]!).length;
          if (i < chunks.length - 1) {
            const waitAfter = host.step();
            let pause = Math.round(minDelay + rand() * (maxDelay - minDelay));
            if (waitAfter.timeout !== undefined && Number.isFinite(waitAfter.timeout)) {
              pause = Math.min(pause, Math.max(0, waitAfter.timeout));
            }
            if (pause > 0) {
              if (activeAction) await activeAction.pace(pause);
              else await delay(pause, waitAfter.signal ?? input.signal);
            }
          }
        }
      });
    };
    if (mode === 'shortcut') {
      const clearGuard = async (checkpoint: InputCheckpoint) => {
        fillGuard();
        if (checkpoint.type === 'keyDown' || checkpoint.type === 'char') {
          await assertEditableFocused(
            host,
            receipt,
            resolvedToChild,
            'Fill target lost focus before clearing',
          );
          fillGuard();
        }
      };
      await clearWithShortcut(host, { ...host.step(), guard: clearGuard });
      if (text !== '') {
        await checkFocus();
        await insertContent();
      }
      if (input.signal?.aborted) throw abortReason(input.signal);
      return;
    }
    await checkFocus();
    if (text === '') {
      if (hadSelection) {
        await host.frame.tab.keyboard.press('Backspace', {
          ...host.step(),
          guard: fillGuard,
        });
      }
    } else {
      await insertContent();
    }
    if (input.signal?.aborted) throw abortReason(input.signal);
  });
}

export async function typeElement(
  host: EditableHost,
  text: string | string[],
  options: TypeOptions = {},
): Promise<InputReport> {
  const {
    replace,
    clearStrategy = 'auto',
    requireResolvedChildIdentity,
    onEditTarget,
    ...input
  } = options;
  const {
    guard: _guard,
    onFirstDispatch: _onFirstDispatch,
    timeout: _timeout,
    signal: _signal,
    commandTimeout: _commandTimeout,
    cleanupTimeout: _cleanupTimeout,
    ...keyboardTypeExtra
  } = input;
  if (!['auto', 'dom', 'shortcut'].includes(clearStrategy))
    throw new TypeError('Invalid clearStrategy');
  return host.runInput('type', input, async () => {
    if (input.signal?.aborted) throw abortReason(input.signal);
    host.assertValid();
    const {
      mode,
      hadSelection: selected,
      resolvedToChild,
      receipt,
    } = await prepareEditable(
      host,
      'type',
      replace === true,
      clearStrategy,
      requireResolvedChildIdentity === true,
      onEditTarget,
    );
    const typeGuard = async (checkpoint: InputCheckpoint) => {
      host.assertValid();
      if (!['keyDown', 'char', 'text'].includes(checkpoint.type)) return;
      await assertEditableFocused(
        host,
        receipt,
        resolvedToChild,
        'Typing target lost focus; no further text inserted',
      );
      host.assertValid();
    };
    const pressOptions = (): InputOptions => ({ ...host.step(), guard: typeGuard });
    const typeOptions = (): KeyboardTypeOptions => ({
      ...keyboardTypeExtra,
      ...host.step(),
      guard: typeGuard,
    });
    const isEmpty = (typeof text === 'string' ? text : text.join('')) === '';
    if (mode === 'shortcut') {
      await clearWithShortcut(host, pressOptions());
      if (isEmpty) return host.frame.tab.keyboard.type('', typeOptions());
    } else if (selected && isEmpty) {
      await host.frame.tab.keyboard.press('Backspace', pressOptions());
    }
    return host.frame.tab.keyboard.type(text, typeOptions());
  });
}

export async function selectElement(
  host: EditableHost,
  values: string | string[],
  options: InputOptions = {},
): Promise<string[]> {
  const requested = Array.isArray(values) ? values : [values];
  return host.runInput('select', options, async (action) => {
    const human = host.frame.tab.inputBehavior.policy.mode === 'human';
    const inspected = await host.evaluateIsolated(inspectSelectElement, { requested, human });
    if (!inspected.ok) throw new ActionabilityError(inspected.error);
    if (inspected.mode === 'noop') return inspected.values;
    if (inspected.mode === 'keyboard') {
      // Re-verify the guard after node resolution and immediately before focusing `<select>`.
      // Only a clean `false` (element did not take focus) falls back to DOM selection; abort,
      // timeout, guard rejection, or context loss propagates directly. Preparatory focus does not
      // trigger `notifyExternalDispatch()` so `dispatch: 'sent'` / `retryable: false` still align
      // with the first mutating keystroke or DOM fallback RPC.
      const focused = await host.evaluateDeclaration<boolean, undefined>(
        focusSelectElement.toString(),
        undefined,
        { world: 'isolated' },
        async () => {
          await action.check({ type: 'step', phase: 'before' });
          host.assertValid();
        },
      );
      if (focused) {
        const key = inspected.delta > 0 ? 'ArrowDown' : 'ArrowUp';
        const stepsCount = Math.abs(inspected.delta);
        for (let i = 0; i < stepsCount; i++) {
          await host.frame.tab.keyboard.press(key, {
            ...host.step(),
            guard: async (checkpoint) => {
              host.assertValid();
              // Re-verify focus on every keyDown before invoking the caller guard once so a
              // sibling control taking focus stops keyboard selection and skips DOM fallback.
              if (checkpoint.type === 'keyDown') {
                const stillFocused = await host.checkFocusOn(host.self, false);
                if (!stillFocused) {
                  throw new ActionabilityError(
                    'Select target lost focus before keyboard selection',
                  );
                }
                host.assertValid();
              }
            },
          });
        }
        const verified = await host.evaluateDeclaration<
          string[] | undefined,
          { targetValue: string; targetIndex: number }
        >(
          applyFallbackSelect.toString(),
          { targetValue: inspected.targetValue, targetIndex: inspected.targetIndex },
          { world: 'isolated' },
          async () => {
            await action.check({ type: 'step', phase: 'before' });
            host.assertValid();
          },
        );
        if (!verified)
          throw new ActionabilityError('Requested select option changed or became disabled');
        return verified;
      }
    }
    // Re-verify the guard (including logical frame uniqueness) after acquiring input and resolving
    // the node, right before the mutating DOM selection RPC.
    const applied = await host.evaluateDeclaration<ApplyDomSelectOutcome, { requested: string[] }>(
      applyDomSelect.toString(),
      { requested },
      { world: 'isolated' },
      async () => {
        await action.check({ type: 'step', phase: 'before' });
        host.assertValid();
      },
      () => action.notifyExternalDispatch(),
    );
    if (!applied.ok) throw new ActionabilityError(applied.error);
    return applied.values;
  });
}
