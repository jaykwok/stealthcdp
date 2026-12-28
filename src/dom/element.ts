import type { Protocol } from 'devtools-protocol';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { access } from 'node:fs/promises';
import {
  ON_LATE_REPLY,
  withSentHook,
  type Session,
  type Command,
  type Params,
  type Result,
  type LedgerOptions,
} from '../protocol/connection.ts';
import type { Frame, World } from '../page/frames.ts';
import { argument } from '../page/js-handle.ts';
import {
  decodeRemoteValue,
  formatExceptionDetails,
  releaseObjectGroup,
  releaseRemoteObjects,
  resolveBackendNode,
  resolveBackendNodes,
  throwEvaluationException,
  type ReleaseGroupRef,
  type ResolveNodeSend,
} from '../page/runtime.ts';
import { isContextGone, isNodeGone, isNoLayoutObject, isObjectGone } from '../protocol/errors.ts';
import { ActionabilityError, ProtocolError, StaleElementError } from '../errors.ts';
import {
  BUILD_CLOSED_SHADOW_LOOKUP_BODY,
  discoverFrameClosedShadowRoots,
  type ClosedShadowRootEntry,
} from './closed-shadow.ts';
import { viewportPointToPage } from './hit-test.ts';
import {
  abortReason,
  bounded,
  budget,
  delay,
  narrower,
  poll,
  scaleForMaxWidth,
  validateMaxWidth,
  type WaitOptions,
} from '../utils.ts';
import {
  checkComposedHit,
  checkElementValueInPage,
  inspectCheckableElement,
  isEditableTargetFocusedInPage,
  isElementEnabled,
  isElementVisible,
  isInComposedTree,
  readElementControlValue,
  readPostEditControlInPage,
  type CheckableInspection,
  type EditableChildTarget,
  type ElementValueCheck,
  type PostEditControlState,
} from './browser-runtime.ts';
import type { QueryOptions, Selector } from './query.ts';
import type { InputAction } from '../input/action.ts';
import type { InputOptions, InputReport } from '../input/behavior.ts';
export type { FillCadence, FillPolicyCadence } from '../input/behavior.ts';
import { targetCoordinate } from '../input/human.ts';
import { project, sessionRoot, unproject, type AncestorLayer, type Point } from './geometry.ts';
export { project } from './geometry.ts';
/** @internal */
export { sessionRoot } from './geometry.ts';
import {
  fillElement,
  selectElement,
  typeElement,
  type EditableHost,
  type EditTargetReceipt,
  type FillOptions,
  type TypeOptions,
} from './editable.ts';
export type { ClearStrategy, FillOptions, TypeOptions } from './editable.ts';
/** @internal */
export { splitFillChunks, type EditTargetReceipt } from './editable.ts';
import { wheelIntoView, type WheelScrollHost } from './wheel-scroll.ts';

export interface ElementEvaluateOptions extends WaitOptions {
  /** Isolated by default; main exposes page-owned properties on the DOM wrapper. */
  world?: World;
}

export interface SetCheckedResult {
  changed: boolean;
  /** What was clicked; absent when the input already had the requested state. */
  clicked?: 'control' | 'label';
}

export type DragMode = 'auto' | 'pointer' | 'html5';

export interface DragOptions extends InputOptions {
  /**
   * Drag dispatch mode:
   * - `'auto'` (default): intercepts HTML5 `dragstart` via `Input.setInterceptDrags` when the
   *   source element starts a native drag, otherwise completes a pointer drag.
   * - `'pointer'`: dispatches pointer `mousePressed` -> `mouseMoved` -> `mouseReleased` only.
   * - `'html5'`: dispatches native HTML5 `dragEnter` -> `dragOver` -> `drop` events via CDP
   *   `Input.dispatchDragEvent`.
   */
  mode?: 'auto' | 'pointer' | 'html5';
  steps?: number;
}

let objectGroupId = 0;
/** The budget of an element operation outside an input action, shared by its CDP steps. */
const operation = new AsyncLocalStorage<() => WaitOptions>();

function isNoLayoutActionability(error: unknown): boolean {
  return error instanceof ActionabilityError && isNoLayoutObject(error.cause);
}

const HIT_POINT_FAST_DECLARATION = `function(el, { x, y }) { const target = el.nodeType === 3 ? (el.parentElement ?? (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null)) : el; if (!target) return false; const hit = target.getRootNode().elementFromPoint(x, y); return (${checkComposedHit.toString()})(hit, el); }`;
const HIT_OBJECT_FAST_DECLARATION = `function(hit){const check=(${checkComposedHit.toString()});const res=check(hit,this);if(res==="closed-shadow")return "closed-shadow";return res===true}`;
const LOCAL_POINT_DECLARATION = `function(el, { u, v, requireEnabled, requireHit }) {
  const isText = el.nodeType === 3;
  const target = isText
    ? (el.parentElement ?? (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null))
    : el;
  if (!target || (target.nodeType !== undefined && target.nodeType !== 1)) {
    return { valid: false, closedShadowHitCheck: false, fragmentIndex: 0, hitX: 0, hitY: 0, u: 0.5, v: 0.5 };
  }
  const style = getComputedStyle(target);
  const visible =
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    style.visibility !== 'collapse' &&
    (typeof target.checkVisibility !== 'function' || target.checkVisibility({ visibilityProperty: true }));
  let rect = target.getBoundingClientRect();
  let fragmentIndex = 0;
  if (isText && typeof document !== 'undefined' && typeof document.createRange === 'function') {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const candidate = rects[i];
      if (candidate.width > 0 && candidate.height > 0) {
        rect = candidate;
        fragmentIndex = i;
        break;
      }
    }
  } else if (typeof target.getClientRects === 'function') {
    const rects = target.getClientRects();
    if (rects.length > 1) {
      for (let i = 0; i < rects.length; i++) {
        const candidate = rects[i];
        if (
          candidate.width > 0 &&
          candidate.height > 0 &&
          candidate.right > 0 &&
          candidate.bottom > 0 &&
          candidate.left < innerWidth &&
          candidate.top < innerHeight
        ) {
          rect = candidate;
          fragmentIndex = i;
          break;
        }
      }
    }
  }
  const x = Math.max(0, rect.left) + (Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) * u;
  const y = Math.max(0, rect.top) + (Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top)) * v;
  let reaches = !requireHit;
  let closedShadowHitCheck = false;
  if (requireHit) {
    const checkHit = (${checkComposedHit.toString()});
    const hit = target.getRootNode().elementFromPoint(x, y);
    const verdict = checkHit(hit, el);
    reaches = verdict === true;
    closedShadowHitCheck = verdict === 'closed-shadow';
  }
  const enabled = !requireEnabled || (!target.matches(':disabled') && target.getAttribute('aria-disabled') !== 'true');
  return {
    valid:
      rect.width > 0 &&
      rect.height > 0 &&
      x >= rect.left &&
      y >= rect.top &&
      x < rect.right &&
      y < rect.bottom &&
      x >= 0 &&
      y >= 0 &&
      x < innerWidth &&
      y < innerHeight &&
      visible &&
      enabled &&
      (reaches || closedShadowHitCheck),
    closedShadowHitCheck,
    fragmentIndex,
    hitX: x,
    hitY: y,
    u: (x - rect.left) / rect.width,
    v: (y - rect.top) / rect.height,
  };
}`;

interface LocalPointState {
  valid: boolean;
  closedShadowHitCheck: boolean;
  fragmentIndex?: number;
  hitX: number;
  hitY: number;
  u: number;
  v: number;
}

export class Element {
  readonly frame: Frame;
  readonly backendNodeId: Protocol.DOM.BackendNodeId;
  readonly generation: number;
  readonly session: Session;
  /** @internal Committed document counter at element creation (survives same-doc context loss). */
  readonly documentCommit: number;
  /** @internal Document loader ID at element creation (preserved across BFCache restores). */
  readonly loaderId: string;
  private readonly activeGroups = new Map<string, ReleaseGroupRef>();

  constructor(
    frame: Frame,
    backendNodeId: Protocol.DOM.BackendNodeId,
    generation: number,
    session: Session,
  ) {
    this.frame = frame;
    this.backendNodeId = backendNodeId;
    this.generation = generation;
    this.session = session;
    this.documentCommit = frame.documentCommit;
    this.loaderId = frame.loaderId;
  }

  /** @internal */
  assertValid(): void {
    if (this.frame.detached)
      throw new StaleElementError('Element belongs to a detached frame', {
        reason: 'frame-detached',
      });
    if (
      this.session.closed ||
      this.frame.generation !== this.generation ||
      this.frame.session !== this.session
    )
      throw new StaleElementError('Element belongs to an expired document/session', {
        reason: 'context-gone',
      });
  }

  private send<M extends Command>(
    session: Session,
    method: M,
    ...params: Params<M>
  ): Promise<Result<M>> {
    const action = this.frame.tab.inputBehavior.current;
    const own = operation.getStore()?.();
    if (!action) return session.sendWith(method, own ?? {}, ...params);
    // Inside an input action, a read's own budget still applies, on top of the action's.
    const sending = action.send(session, method, ...params);
    return own ? bounded(sending, own, 'Element read') : sending;
  }

  private sendObserved<M extends Command>(
    session: Session,
    method: M,
    onSent: (() => void) | undefined,
    ...params: Params<M>
  ): Promise<Result<M>> {
    if (!onSent) return this.send(session, method, ...params);
    const action = this.frame.tab.inputBehavior.current;
    const own = operation.getStore()?.();
    if (!action) return session.sendWith(method, withSentHook(own ?? {}, onSent), ...params);
    const sending = action.sendObserved(session, method, { onSent }, ...params);
    return own ? bounded(sending, own, 'Element read') : sending;
  }

  private async sendNode<M extends Command>(
    method: M,
    params: Params<M>[0],
    opts: {
      session?: Session;
      noLayoutMessage?: string;
      staleMessage?: string;
      staleReason?: 'node-detached' | 'frame-detached';
      onSent?: () => void;
    } = {},
  ): Promise<Result<M>> {
    try {
      return await this.sendObserved(
        opts.session ?? this.session,
        method,
        opts.onSent,
        ...([params] as unknown as Params<M>),
      );
    } catch (error) {
      if (opts.noLayoutMessage && isNoLayoutObject(error))
        throw new ActionabilityError(opts.noLayoutMessage, { cause: error });
      if (isNodeGone(error))
        throw new StaleElementError(opts.staleMessage ?? 'Node no longer exists', {
          cause: error,
          reason: opts.staleReason ?? 'node-detached',
        });
      throw error;
    }
  }

  private sendResolve(session: Session): ResolveNodeSend {
    return (params, opts) => {
      const action = this.frame.tab.inputBehavior.current;
      if (!action) return session.sendWith('DOM.resolveNode', opts, params);
      const onLateReply = opts[ON_LATE_REPLY];
      const own = operation.getStore()?.();
      const sending = onLateReply
        ? action.sendObserved(session, 'DOM.resolveNode', { onLateReply }, params)
        : action.send(session, 'DOM.resolveNode', params);
      return own ? bounded(sending, own, 'Element read') : sending;
    };
  }

  private async releaseGroup(objectGroup: string): Promise<void> {
    const action = this.frame.tab.inputBehavior.current;
    if (action) await action.releaseReadObjects(this.session, { objectGroup });
    else await releaseObjectGroup(this.session, objectGroup);
  }

  /**
   * The remaining budget of the current input action and operation. Nested input calls take this,
   * not the caller's options: the action already calls the caller's guard at each checkpoint.
   */
  private step(): WaitOptions {
    const action = this.frame.tab.inputBehavior.current;
    action?.observe(this.session);
    const own = operation.getStore()?.();
    const outer = action?.step();
    return outer && own ? narrower(outer, own) : (outer ?? own ?? {});
  }

  private async input<T>(
    name: string,
    options: InputOptions,
    task: (action: InputAction) => Promise<T>,
  ): Promise<T> {
    let result!: T;
    await this.frame.tab.inputBehavior.action(name, options, async (action) => {
      this.assertValid();
      for (let frame: Frame | undefined = this.frame; frame; frame = frame.parent)
        action.watch(frame.session, frame.id);
      result = await task(action);
    });
    return result;
  }

  /**
   * Runs `fn` with a handle to the element in the selected world (isolated by default). Objects
   * that `fn` creates in `group` are released together with the handle.
   */
  async withObject<T>(
    fn: (objectId: string, group: string) => Promise<T>,
    options: ElementEvaluateOptions = {},
  ): Promise<T> {
    if (options.world !== undefined && !['main', 'isolated'].includes(options.world))
      throw new TypeError('Invalid execution world');
    return this.read('element handle', options, () =>
      this.withWorldObject(options.world ?? 'isolated', (objectId, group) => fn(objectId, group)),
    );
  }

  /** Internal probes never inherit the world selected by a public evaluation. */
  private withIsolatedObject<T>(
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected = true,
  ): Promise<T> {
    return this.withWorldObject('isolated', fn, checkConnected);
  }

  private async withWorldObject<T>(
    world: World,
    fn: (objectId: string, group: string, context: number) => Promise<T>,
    checkConnected = true,
  ): Promise<T> {
    this.assertValid();
    const context = await this.frame.context(world, this.step());
    const group: ReleaseGroupRef & { released: boolean } = {
      name: `scdp-element-${++objectGroupId}`,
      released: false,
    };
    this.activeGroups.set(group.name, group);
    try {
      const objectId = (await resolveBackendNode(
        this.sendResolve(this.session),
        this.backendNodeId,
        {
          session: this.session,
          wait: operation.getStore()?.() ?? {},
          group,
          objectGroup: group.name,
          executionContextId: context,
          required: true,
          missingMessage: 'Node no longer exists',
        },
      ))!;
      this.assertValid();
      if (checkConnected) {
        const connected = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function(){return this.isConnected}',
          returnByValue: true,
        });
        if (connected.result.value !== true)
          throw new StaleElementError('Element was removed from its document', {
            reason: 'node-detached',
          });
      }
      const wait = this.step();
      return await bounded(fn(objectId, group.name, context), wait, 'Element callback');
    } finally {
      group.released = true;
      this.activeGroups.delete(group.name);
      await this.releaseGroup(group.name);
    }
  }

  private evaluateDeclaration<T = unknown, A = unknown>(
    declaration: string,
    arg?: A,
    options: ElementEvaluateOptions = {},
    onBeforeCall?: () => void | Promise<void>,
    onSent?: () => void,
  ): Promise<T> {
    if (options.world !== undefined && !['main', 'isolated'].includes(options.world))
      throw new TypeError('Invalid execution world');
    return this.read('element handle', options, () =>
      this.withWorldObject(
        options.world ?? 'isolated',
        async (objectId, objectGroup) => {
          const detachedSentinel = `__scdp_detached_${randomUUID()}__`;
          await onBeforeCall?.();
          const result = await this.sendObserved(this.session, 'Runtime.callFunctionOn', onSent, {
            objectId,
            objectGroup,
            functionDeclaration: `function(arg){if(!this.isConnected)throw ${JSON.stringify(detachedSentinel)};return (${declaration})(this,arg)}`,
            arguments: [argument(arg)],
            returnByValue: true,
            awaitPromise: true,
          });
          if (result.exceptionDetails) {
            const desc = formatExceptionDetails(result.exceptionDetails);
            if (desc.includes(detachedSentinel)) {
              releaseRemoteObjects(this.session, [result.exceptionDetails.exception?.objectId]);
              throw new StaleElementError('Element was removed from its document', {
                reason: 'node-detached',
              });
            }
          }
          throwEvaluationException(result, this.session);
          this.assertValid();
          return decodeRemoteValue(result.result) as T;
        },
        false,
      ),
    );
  }

  async evaluate<T = unknown, A = unknown>(
    fn: (element: HTMLElement, arg: A) => T | Promise<T>,
    arg?: A,
    options: ElementEvaluateOptions & {
      /** @internal Synchronous guard invoked right before dispatching the evaluation CDP command. */
      beforeDispatch?: () => void;
      /** @internal Invoked synchronously when the evaluation CDP command reaches the transport. */
      onSent?: () => void;
    } = {},
  ): Promise<T> {
    return this.evaluateDeclaration(
      fn.toString(),
      arg,
      options,
      options.beforeDispatch,
      options.onSent,
    );
  }

  private evaluateIsolated<T = unknown, A = unknown>(
    fn: (element: HTMLElement, arg: A) => T | Promise<T>,
    arg?: A,
  ): Promise<T> {
    return this.evaluate(fn, arg, { world: 'isolated' });
  }

  /** Runs a read under one timeout and signal shared by all of its CDP requests. */
  private read<T>(label: string, options: WaitOptions, fn: () => Promise<T>): Promise<T> {
    if (options.timeout === undefined && !options.signal) return fn();
    const own = budget(options, label),
      outer = operation.getStore();
    return operation.run(outer ? () => narrower(outer(), own()) : own, fn);
  }

  async text(options: WaitOptions = {}): Promise<string> {
    return this.read('text', options, () => this.evaluateIsolated((el) => el.textContent ?? ''));
  }

  async html(options: WaitOptions = {}): Promise<string> {
    return this.read('html', options, () => this.evaluateIsolated((el) => el.outerHTML));
  }

  async attribute(name: string, options: WaitOptions = {}): Promise<string | null> {
    return this.read('attribute', options, () =>
      this.evaluateIsolated((el, key) => el.getAttribute(key), name),
    );
  }

  /**
   * Read-only visibility probe aligned with actionability checks (computed `display`/`visibility`,
   * composed-tree `checkVisibility({ visibilityProperty: true })`, and non-empty bounding box).
   */
  async isVisible(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isVisible', options, () => this.evaluateIsolated(isElementVisible));
  }

  /**
   * Read-only enabled probe aligned with `click()` and `setChecked()` (`:disabled`, including
   * ancestor `<fieldset disabled>`, and `aria-disabled="true"`).
   */
  async isEnabled(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isEnabled', options, () => this.evaluateIsolated(isElementEnabled));
  }

  private async inspectCheckable(message: string): Promise<CheckableInspection> {
    const result = await this.evaluateIsolated(inspectCheckableElement);
    if (!result.ok) throw new ActionabilityError(message);
    return result;
  }

  /**
   * Read-only checked probe for native checkboxes/radios and ARIA checkable elements
   * (`role="checkbox"|"radio"|"switch"|"menuitemcheckbox"|"menuitemradio"` or explicit
   * `aria-checked`). Throws `ActionabilityError` for non-checkable elements.
   */
  async isChecked(options: WaitOptions = {}): Promise<boolean> {
    return this.read('isChecked', options, async () =>
      Boolean(
        (
          await this.inspectCheckable(
            'isChecked() requires a checkbox, radio, or element with aria-checked',
          )
        ).checked,
      ),
    );
  }

  /** Reads the current masked/typed value of a form or editable element in one isolated-world call. */
  async readControlValue(options: WaitOptions = {}): Promise<string | boolean | string[] | null> {
    return this.read('readControlValue', options, () =>
      this.evaluateIsolated(readElementControlValue),
    );
  }

  /** @internal Reads the edited control's value, optional full-value verification, and proxy-buffer state, following `editTarget` when fill/type resolved a wrapper. */
  async readPostEditControlState(
    options: WaitOptions = {},
    editTarget?: EditTargetReceipt,
    expectedValue?: string,
  ): Promise<PostEditControlState> {
    if (editTarget?.editedElement) {
      const arg = expectedValue !== undefined ? { expected: expectedValue } : undefined;
      return editTarget.editedElement.read('readControlValue', options, () =>
        editTarget.editedElement!.evaluateIsolated(readPostEditControlInPage, arg),
      );
    }
    const arg =
      expectedValue !== undefined
        ? {
            ...(editTarget?.childTarget ? { childTarget: editTarget.childTarget } : {}),
            expected: expectedValue,
          }
        : editTarget?.childTarget;
    return this.read('readControlValue', options, () =>
      this.evaluateIsolated(readPostEditControlInPage, arg),
    );
  }

  async describe(options: WaitOptions = {}): Promise<Protocol.DOM.Node> {
    return this.read('describe', options, async () => {
      this.assertValid();
      return (
        await this.sendNode('DOM.describeNode', {
          backendNodeId: this.backendNodeId,
          depth: 1,
          pierce: true,
        })
      ).node;
    });
  }

  async queryAll(selector: Selector, options?: QueryOptions): Promise<Element[]> {
    this.assertValid();
    return this.frame.queryScoped(selector, options, this.backendNodeId);
  }

  async query(selector: Selector, options?: QueryOptions): Promise<Element | undefined> {
    return (await this.queryAll(selector, { ...options, limit: 1 }))[0];
  }

  /**
   * One input action: the timeout, signal and guard cover reading the state, waiting while the
   * control is disabled, the click and waiting up to 2 s for the requested state. Supports native
   * checkbox/radio inputs and ARIA checkable elements (`role="checkbox"|"radio"|"switch"|
   * "menuitemcheckbox"|"menuitemradio"` or explicit `aria-checked`). Clicks the control, or its
   * first rendered `<label>` when a native control cannot be hit directly. The click is never
   * repeated. A checked radio cannot be unchecked.
   */
  async setChecked(checked: boolean, options: InputOptions = {}): Promise<SetCheckedResult> {
    return this.input('setChecked', options, async () => {
      const read = () =>
        this.inspectCheckable('setChecked() requires a checkbox, radio, or ARIA checkable element');
      let state = await read();
      if (state.checked === checked) return { changed: false };
      if (state.radio && !checked)
        throw new ActionabilityError(
          'A radio cannot be unchecked by clicking it; check another radio of its group',
        );
      // A label would still run its own click handlers for a disabled control.
      if (state.disabled)
        state = await poll(
          async () => {
            const next = await read();
            return next.disabled && next.checked !== checked ? undefined : next;
          },
          this.step(),
          'enabled control',
        );
      if (state.checked === checked) return { changed: false };
      if (state.rendered) await this.scrollIntoView(this.step());
      const label = state.native === false ? undefined : await this.labelToClick();
      // Reuse the outer setChecked input action's guard and onFirstDispatch via this.step().
      const clickOpts: InputOptions = this.step();
      if (label)
        // The control can become disabled while the pointer moves; its label would still act.
        await label.clickElement(clickOpts, async () => {
          if ((await read()).disabled)
            throw new ActionabilityError(
              'Control became disabled during pointer movement; click not dispatched',
            );
        });
      else await this.click(clickOpts);
      try {
        await poll(
          async () => ((await read()).checked === checked ? true : undefined),
          narrower(this.step(), { timeout: 2000 }),
          'requested checked state',
        );
      } catch (error) {
        if (error instanceof ActionabilityError) throw error;
        if (error instanceof Error && error.name === 'TimeoutError' && !this.step().signal?.aborted)
          throw new ActionabilityError(
            'Input did not reach requested checked state; the click was not repeated',
            { cause: error },
          );
        throw error;
      }
      return { changed: true, clicked: label ? 'label' : 'control' };
    });
  }

  /** The first rendered label of a control that a click at its center would not reach. */
  private labelToClick(): Promise<Element | undefined> {
    const declaration = `function(){const isVisible=(${isElementVisible.toString()});const inside=(${isInComposedTree.toString()});const box=target=>isVisible(target)?target.getBoundingClientRect():undefined;const el=this;const r=box(el);if(r){const x=r.left+r.width/2,y=r.top+r.height/2;const hit=el.getRootNode().elementFromPoint(x,y);if(inside(hit,el))return null;}return Array.from(el.labels??[]).find(label=>box(label))??null;}`;
    return this.withIsolatedObject(async (objectId, objectGroup) => {
      const result = await this.send(this.session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: declaration,
        objectGroup,
      });
      throwEvaluationException(result);
      if (!result.result.objectId) return undefined;
      const { node } = await this.send(this.session, 'DOM.describeNode', {
        objectId: result.result.objectId,
      });
      return new Element(this.frame, node.backendNodeId, this.generation, this.session);
    });
  }

  async screenshot(
    options: WaitOptions & {
      path?: string;
      format?: 'png' | 'jpeg' | 'webp';
      quality?: number;
      scale?: number;
      maxWidth?: number;
    } = {},
  ): Promise<Buffer> {
    if (options.scale !== undefined && options.maxWidth !== undefined) {
      throw new TypeError('"maxWidth" cannot be combined with "scale"');
    }
    if (options.maxWidth !== undefined) validateMaxWidth(options.maxWidth);
    return this.read('screenshot', options, async () => {
      this.assertValid();
      await this.scrollNodeIntoView();
      if (!(await this.evaluateIsolated(isElementVisible)))
        throw new ActionabilityError('Element is not visible');
      let quad: number[] | undefined;
      try {
        const { model } = await this.sendNode(
          'DOM.getBoxModel',
          { backendNodeId: this.backendNodeId },
          { noLayoutMessage: 'Element is not visible' },
        );
        quad = model.border;
      } catch (error) {
        if (error instanceof ProtocolError && error.code === -32601) {
          // Fallback for minimal CDP mocks that only implement DOM.getContentQuads.
          const { quads } = await this.sendNode(
            'DOM.getContentQuads',
            { backendNodeId: this.backendNodeId },
            { noLayoutMessage: 'Element is not visible' },
          );
          quad = quads[0];
        } else {
          throw error;
        }
      }
      if (!quad || quad.length !== 8) throw new ActionabilityError('Element is not visible');
      const projected = await this.projectToTabViewport(
        [
          { x: quad[0]!, y: quad[1]! },
          { x: quad[2]!, y: quad[3]! },
          { x: quad[4]!, y: quad[5]! },
          { x: quad[6]!, y: quad[7]! },
        ],
        { throwNoLayout: true },
      );
      if (!projected) throw new ActionabilityError('Element is not visible');
      const corners = projected.points;
      const minX = Math.min(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y));
      const maxX = Math.max(...corners.map((c) => c.x));
      const maxY = Math.max(...corners.map((c) => c.y));
      if (maxX <= minX || maxY <= minY) throw new ActionabilityError('Element is not visible');
      const metrics = await this.send(this.frame.tab.session, 'Page.getLayoutMetrics');
      const topLeft = viewportPointToPage(metrics, minX, minY);
      const bottomRight = viewportPointToPage(metrics, maxX, maxY);
      const width = bottomRight.pageX - topLeft.pageX;
      const height = bottomRight.pageY - topLeft.pageY;
      const scale =
        options.scale ??
        (options.maxWidth !== undefined
          ? scaleForMaxWidth(width, metrics, options.maxWidth, true)
          : undefined) ??
        1;
      return this.frame.tab.screenshot({
        ...this.step(),
        path: options.path,
        format: options.format,
        quality: options.quality,
        captureBeyondViewport: true,
        clip: {
          x: topLeft.pageX,
          y: topLeft.pageY,
          width,
          height,
          scale,
        },
      });
    });
  }

  private async projectToTabViewport(
    points: Point[],
    opts: { checkBoundsIndex?: number; requireHit?: boolean; throwNoLayout?: boolean } = {},
  ): Promise<{ points: Point[]; layers: AncestorLayer[] } | undefined> {
    let current = points;
    let frame = this.frame;
    const seen = new Set<string>();
    const layers: AncestorLayer[] = [];
    while (frame.session !== this.frame.tab.session) {
      const root = sessionRoot(frame);
      if (root.detached || !root.parent || seen.has(root.id)) return undefined;
      seen.add(root.id);
      const parent = root.parent;
      let backendNodeId: Protocol.DOM.BackendNodeId;
      let ownerQuad: number[];
      const ownerOpts = {
        session: parent.session,
        noLayoutMessage: 'Element is not visible',
        staleMessage: 'Frame owner no longer exists',
        staleReason: 'frame-detached' as const,
      };
      try {
        ({ backendNodeId } = await this.sendNode(
          'DOM.getFrameOwner',
          { frameId: root.id },
          ownerOpts,
        ));
        const { model } = await this.sendNode('DOM.getBoxModel', { backendNodeId }, ownerOpts);
        ownerQuad = model.content;
      } catch (error) {
        if (!opts.throwNoLayout && isNoLayoutActionability(error)) return undefined;
        throw error;
      }
      const size = await root.evaluate<{ width: number; height: number }>(
        '({width: innerWidth,height: innerHeight})',
        undefined,
        { world: 'isolated', ...this.step() },
      );
      if (opts.checkBoundsIndex !== undefined) {
        const pt = current[opts.checkBoundsIndex]!;
        if (pt.x < 0 || pt.y < 0 || pt.x >= size.width || pt.y >= size.height) return undefined;
      }
      current = current.map((pt) => project(pt, size.width, size.height, ownerQuad));
      if (opts.requireHit && opts.checkBoundsIndex !== undefined) {
        const hit = await this.hitTest(parent.session, current[opts.checkBoundsIndex]!);
        if (hit?.backendNodeId !== backendNodeId && hit?.frameId !== root.id) return undefined;
      }
      layers.push({ root, parent, backendNodeId, ownerQuad, size });
      frame = parent;
    }
    return { points: current, layers };
  }

  async focus(options: WaitOptions = {}): Promise<void> {
    await this.read('focus', options, async () => {
      this.assertValid();
      await this.sendNode('DOM.focus', { backendNodeId: this.backendNodeId });
    });
  }

  async upload(files: string[], options: InputOptions = {}): Promise<void> {
    await this.read('upload', options, async () => {
      if (options.signal?.aborted) throw abortReason(options.signal);
      this.assertValid();
      const paths = files.map((p) => resolve(p));
      for (const path of paths) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        await access(path);
      }
      await options.guard?.({ type: 'step', phase: 'before' });
      this.assertValid();
      await this.sendNode(
        'DOM.setFileInputFiles',
        {
          backendNodeId: this.backendNodeId,
          files: paths,
        },
        { onSent: options.onFirstDispatch ? () => options.onFirstDispatch?.() : undefined },
      );
    });
  }

  private async localPoint(
    u = 0.5,
    v = 0.5,
    {
      requireEnabled = true,
      requireHit = true,
    }: { requireEnabled?: boolean; requireHit?: boolean } = {},
  ): Promise<(Point & { targetWidth: number; layers: AncestorLayer[] }) | undefined> {
    this.assertValid();
    const state = await this.evaluateDeclaration<LocalPointState>(
      LOCAL_POINT_DECLARATION,
      { u, v, requireEnabled, requireHit },
      { world: 'isolated' },
    );
    if (!state.valid) return undefined;
    if (
      state.closedShadowHitCheck &&
      !(await this.isHitPointInside(this.session, { x: state.hitX, y: state.hitY }, true))
    )
      return undefined;
    let quads: Protocol.DOM.Quad[];
    try {
      ({ quads } = await this.sendNode(
        'DOM.getContentQuads',
        { backendNodeId: this.backendNodeId },
        { noLayoutMessage: 'Element does not have a layout object' },
      ));
    } catch (error) {
      if (isNoLayoutActionability(error)) return undefined;
      throw error;
    }
    const quad = quads[state.fragmentIndex ?? 0] ?? quads[0];
    if (!quad) return undefined;
    // CDP returns coordinates in the viewport of the session root, including in-process frame offsets.
    const projected = await this.projectToTabViewport(
      [
        project({ x: state.u, y: state.v }, 1, 1, quad),
        project({ x: 1, y: 0 }, 1, 1, quad),
        project({ x: 0, y: 1 }, 1, 1, quad),
        project({ x: 0, y: 0 }, 1, 1, quad),
      ],
      { checkBoundsIndex: 0, requireHit },
    );
    if (!projected) return undefined;
    const [point, edgeX, edgeY, corner] = projected.points as [Point, Point, Point, Point];
    return {
      ...point,
      layers: projected.layers,
      targetWidth: Math.max(
        1,
        Math.min(
          Math.hypot(edgeX.x - corner.x, edgeX.y - corner.y),
          Math.hypot(edgeY.x - corner.x, edgeY.y - corner.y),
        ),
      ),
    };
  }

  /**
   * Re-verifies an exact root-viewport press coordinate (such as a `pointerGrid`-snapped
   * `checkpoint`) across every ancestor frame and inside the target OOPIF without moving the mouse.
   */
  private async verifyOopifPoint(point: Point, layers: AncestorLayer[]): Promise<boolean> {
    if (!layers.length) return false;
    let current: Point = point;
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i]!;
      const hit = await this.hitTest(layer.parent.session, current);
      if (hit?.backendNodeId !== layer.backendNodeId && hit?.frameId !== layer.root.id)
        return false;
      const mapped = unproject(current, layer.size.width, layer.size.height, layer.ownerQuad);
      if (
        !mapped ||
        mapped.x < 0 ||
        mapped.y < 0 ||
        mapped.x >= layer.size.width ||
        mapped.y >= layer.size.height
      )
        return false;
      current = mapped;
    }
    const rootFrame = layers[0]!.root;
    if (this.frame === rootFrame) {
      return this.isHitPointInside(this.session, current);
    }
    return this.unobscuredInSession(this.session, current);
  }

  /**
   * The topmost node at a viewport point of the session's root frame, possibly inside a shadow
   * tree but never a user-agent one; undefined where there is none.
   */
  private async hitTest(
    session: Session,
    point: Point,
    preFetchedMetrics?: Protocol.Page.GetLayoutMetricsResponse,
  ): Promise<Protocol.DOM.GetNodeForLocationResponse | undefined> {
    // DOM hit testing uses page coordinates; Input dispatch uses visual-viewport coordinates.
    const metrics = preFetchedMetrics ?? (await this.send(session, 'Page.getLayoutMetrics'));
    if (!preFetchedMetrics && session === this.frame.tab.session)
      this.frame.tab.mouse.noteLayoutMetrics(metrics);
    const { pageX, pageY } = viewportPointToPage(metrics, point.x, point.y);
    try {
      return await this.send(session, 'DOM.getNodeForLocation', {
        x: Math.floor(pageX + 1e-9),
        y: Math.floor(pageY + 1e-9),
        includeUserAgentShadowDOM: false,
      });
    } catch (error) {
      if (isNodeGone(error)) return undefined;
      throw error;
    }
  }

  private async readViewportMetrics(fallback: { w: number; h: number }): Promise<{
    metrics: Protocol.Page.GetLayoutMetricsResponse;
    vw: number;
    vh: number;
  }> {
    const tab = this.frame.tab;
    const metrics = await this.send(tab.session, 'Page.getLayoutMetrics');
    tab.mouse.noteLayoutMetrics(metrics);
    return {
      metrics,
      vw: metrics.cssVisualViewport?.clientWidth || fallback.w,
      vh: metrics.cssVisualViewport?.clientHeight || fallback.h,
    };
  }

  private async receivesPointer(
    point: Point & { targetWidth?: number },
    options: WaitOptions,
  ): Promise<boolean> {
    return this.withIsolatedObject(async (objectId) => {
      // Arm the probe right before the final move to the snapped target so intermediate trajectory
      // samples crossing the element cannot report a hit when the resting press point misses it.
      // State gets its own explicit `stateGroup` (omitting `objectGroup` in CDP inherits the
      // receiver's group!) so `withIsolatedObject` releasing `group` cannot invalidate `state`
      // before late-reply cleanup calls `state.remove()`.
      const action = this.frame.tab.inputBehavior.current;
      const stateGroup = `scdp-pointer-probe-${++objectGroupId}`;
      let stateId: string | undefined;
      let disposed = false;
      const cleaned = new Set<string>();
      const cleanupState = (id: string): Promise<void> => {
        if (cleaned.has(id)) return Promise.resolve();
        cleaned.add(id);
        const session = this.session;
        const remove = action
          ? action.sendCleanup(session, 'Runtime.callFunctionOn', {
              objectId: id,
              functionDeclaration: 'function(){this.remove()}',
              returnByValue: true,
            })
          : session.sendWith(
              'Runtime.callFunctionOn',
              { timeout: 1000 },
              {
                objectId: id,
                functionDeclaration: 'function(){this.remove()}',
                returnByValue: true,
              },
            );
        // Queued synchronously right after `remove` so CDP executes them in FIFO order and both
        // `InputAction.cleanup` and `Connection.drain()` wait for listener removal + group release.
        const release = action
          ? action.releaseReadObjects(session, { objectGroup: stateGroup })
          : releaseObjectGroup(session, stateGroup);
        return Promise.all([remove.catch(() => {}), release.catch(() => {})]).then(() => {});
      };
      const arm = async () => {
        if (stateId) {
          await this.send(this.session, 'Runtime.callFunctionOn', {
            objectId: stateId,
            functionDeclaration: 'function(){this.hit=false}',
            returnByValue: true,
          });
          return;
        }
        const params: Protocol.Runtime.CallFunctionOnRequest = {
          objectId,
          objectGroup: stateGroup,
          functionDeclaration:
            'function(){const raw=this;const el=raw.nodeType===3?(raw.parentElement||(raw.parentNode&&raw.parentNode.nodeType===11?raw.parentNode.host:null)):raw;if(!el)return null;const doc=el.ownerDocument;const inside=n=>{for(;n;n=n.assignedSlot??n.parentNode??n.host)if(n===el||n===raw)return true;return false};const state={hit:false,onElMove:()=>{state.hit=true},onDocMove:e=>{state.hit=inside(e.target)},onLeave:()=>{state.hit=false},remove:()=>{el.removeEventListener("mousemove",state.onElMove,true);el.removeEventListener("mouseleave",state.onLeave,false);if(doc&&doc.removeEventListener)doc.removeEventListener("mousemove",state.onDocMove,true)}};el.addEventListener("mousemove",state.onElMove,true);el.addEventListener("mouseleave",state.onLeave,false);if(doc&&doc.addEventListener)doc.addEventListener("mousemove",state.onDocMove,true);return state}',
        };
        const onLateReply = (reply: Protocol.Runtime.CallFunctionOnResponse) => {
          const id = reply?.result?.objectId;
          if (id) void cleanupState(id);
        };
        const own = operation.getStore()?.();
        const raw = action
          ? action.sendObserved(this.session, 'Runtime.callFunctionOn', { onLateReply }, params)
          : this.session.sendWith(
              'Runtime.callFunctionOn',
              { ...(own ?? {}), [ON_LATE_REPLY]: onLateReply } as LedgerOptions,
              params,
            );
        void raw.then(
          (reply) => {
            if (disposed && reply.result.objectId) void cleanupState(reply.result.objectId);
          },
          () => {},
        );
        const { result: state } = await (action && own ? bounded(raw, own, 'Element read') : raw);
        if (!state.objectId)
          throw new StaleElementError('Element pointer probe failed', { reason: 'node-detached' });
        stateId = state.objectId;
      };
      try {
        // OOPIF compositor hit-test data may lag layout after a transform or scroll.
        // Wait for real hover delivery at the final resting point before dispatching the press.
        await this.frame.tab.mouse.reach(point.x, point.y, {
          ...this.step(),
          targetWidth: point.targetWidth,
          beforeFinalMove: arm,
        });
        if (!stateId) return false;
        const end = performance.now() + 100;
        do {
          const r = await this.send(this.session, 'Runtime.callFunctionOn', {
            objectId: stateId,
            functionDeclaration: 'function(){return this.hit}',
            returnByValue: true,
          });
          if (r.result.value === true) return true;
          await delay(10, this.step().signal ?? options.signal);
        } while (performance.now() < end);
        return false;
      } finally {
        disposed = true;
        if (stateId) await cleanupState(stateId);
      }
    });
  }

  /** Root-viewport hit test: true when the point reaches this element (or, in OOPIFs, receives hover). */
  private async unobscured(
    point: Point & { targetWidth?: number },
    options: WaitOptions,
  ): Promise<boolean> {
    const tab = this.frame.tab;
    if (this.session !== tab.session) return this.receivesPointer(point, options);
    return this.unobscuredInSession(tab.session, point);
  }

  /**
   * Shared composed-tree hit check against `this` element, including light-DOM nodes projected
   * into closed shadow `<slot>`s where `hit.assignedSlot` is hidden by DOM encapsulation.
   */
  private async isHitObjectInside(
    session: Session,
    contextId: number,
    objectId: string,
    hitObjectId: string,
    group: string,
    skipFastPath = false,
  ): Promise<boolean> {
    if (!skipFastPath) {
      const result = await this.send(session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: HIT_OBJECT_FAST_DECLARATION,
        arguments: [{ objectId: hitObjectId }],
        returnByValue: true,
      });
      throwEvaluationException(result, session);
      if (result.result.value === true) return true;
      if (result.result.value !== 'closed-shadow') return false;
    }
    const closedEntries = await discoverFrameClosedShadowRoots(
      (method, ...params) => this.send(session, method, ...params),
      { executionContextId: contextId, objectGroup: group },
      { includeOpen: false, ignoreUnsupported: true },
    );
    if (!closedEntries.length) return false;
    const shadowIds = await this.resolveClosedShadowIds(contextId, group, closedEntries);
    if (!shadowIds.length) return false;
    const closedRes = await this.send(session, 'Runtime.callFunctionOn', {
      objectId,
      objectGroup: group,
      functionDeclaration: `function(...__scdp_a){const __scdp_hit=__scdp_a[0];const __scdp_start=1;${BUILD_CLOSED_SHADOW_LOOKUP_BODY}const __scdp_self=this&&this.nodeType===3?(this.parentElement||(this.parentNode&&this.parentNode.nodeType===11?this.parentNode.host:null)||this):this;return __scdp_lookup.isInComposedTree(__scdp_hit,__scdp_self);}`,
      arguments: [{ objectId: hitObjectId }, ...shadowIds.map((id) => ({ objectId: id }))],
      returnByValue: true,
    });
    throwEvaluationException(closedRes);
    return closedRes.result.value === true;
  }

  private async isHitPointInside(
    session: Session,
    point: Point,
    skipFastPath = false,
  ): Promise<boolean> {
    if (!skipFastPath) {
      const fast = await this.evaluateDeclaration<boolean | 'closed-shadow'>(
        HIT_POINT_FAST_DECLARATION,
        point,
        { world: 'isolated' },
      );
      if (fast === true) return true;
      if (fast !== 'closed-shadow') return false;
    }
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const hitRes = await this.send(session, 'Runtime.callFunctionOn', {
        objectId,
        objectGroup: group,
        functionDeclaration: 'function(x,y){return this.getRootNode().elementFromPoint(x,y)||null}',
        arguments: [{ value: point.x }, { value: point.y }],
        returnByValue: false,
      });
      throwEvaluationException(hitRes);
      if (!hitRes.result.objectId) return false;
      return this.isHitObjectInside(
        session,
        contextId,
        objectId,
        hitRes.result.objectId,
        group,
        skipFastPath,
      );
    });
  }

  private async unobscuredInSession(session: Session, point: Point): Promise<boolean> {
    const hit = await this.hitTest(session, point);
    if (!hit) return false;
    if (hit.frameId === this.frame.id && hit.backendNodeId === this.backendNodeId) return true;
    let node = hit.backendNodeId;
    if (hit.frameId !== this.frame.id) {
      // A hit in a frame below this element's frame counts through that frame's owner element;
      // a hit in any other frame covers the element.
      let frame = this.frame.manager.frames.get(hit.frameId);
      while (frame?.parent && frame.parent !== this.frame) frame = frame.parent;
      if (!frame || frame.parent !== this.frame) return false;
      try {
        ({ backendNodeId: node } = await this.send(session, 'DOM.getFrameOwner', {
          frameId: frame.id,
        }));
      } catch (error) {
        if (isNodeGone(error)) return false;
        throw error;
      }
    }
    return this.withIsolatedObject(async (objectId, group, contextId) => {
      const hitObjectId = await resolveBackendNode(this.sendResolve(session), node, {
        session,
        wait: operation.getStore()?.() ?? {},
        group: this.activeGroups.get(group),
        objectGroup: group,
        executionContextId: contextId,
      });
      if (!hitObjectId) return false;
      return this.isHitObjectInside(session, contextId, objectId, hitObjectId, group);
    });
  }

  private async resolveClosedShadowIds(
    contextId: number,
    group: string,
    entries: readonly ClosedShadowRootEntry[],
  ): Promise<Protocol.Runtime.RemoteObjectId[]> {
    if (!entries.length) return [];
    const resolved = await resolveBackendNodes(
      this.sendResolve(this.session),
      entries.map((entry) => entry.shadowRootBackendNodeId),
      {
        session: this.session,
        wait: operation.getStore()?.() ?? {},
        group: this.activeGroups.get(group),
        objectGroup: group,
        executionContextId: contextId,
      },
    );
    return resolved.filter((id): id is Protocol.Runtime.RemoteObjectId => Boolean(id));
  }

  private async scrollNodeIntoView(
    beforeDispatch?: () => void,
    onSent?: () => void,
  ): Promise<void> {
    beforeDispatch?.();
    this.assertValid();
    await this.sendNode(
      'DOM.scrollIntoViewIfNeeded',
      { backendNodeId: this.backendNodeId },
      { noLayoutMessage: 'Element does not have a layout object', onSent },
    );
  }

  private wheelHost(): WheelScrollHost {
    return {
      frame: this.frame,
      session: this.session,
      step: () => this.step(),
      operationWait: () => operation.getStore()?.() ?? {},
      activeGroup: (name) => this.activeGroups.get(name),
      send: (session, method, ...params) => this.send(session, method, ...params),
      sendResolve: (session) => this.sendResolve(session),
      withIsolatedObject: (fn, checkConnected) => this.withIsolatedObject(fn, checkConnected),
      resolveClosedShadowIds: (contextId, group, entries) =>
        this.resolveClosedShadowIds(contextId, group, entries),
      hitTest: (session, point, preFetchedMetrics) =>
        this.hitTest(session, point, preFetchedMetrics),
      readViewportMetrics: (fallback) => this.readViewportMetrics(fallback),
    };
  }

  /**
   * Scrolls like a user (wheel at the pointer) in human mode when the element is in the main
   * frame, then lets Chrome finish if needed.
   */
  async scrollIntoView(
    options: WaitOptions & {
      /** @internal Synchronous guard invoked right before dispatching scroll commands. */
      beforeDispatch?: () => void;
      /** @internal Invoked synchronously when the first scroll command reaches the transport. */
      onSent?: () => void;
    } = {},
  ): Promise<void> {
    // One budget covers the geometry reads, the wheel and Chrome's scroll.
    await this.read('Scroll into view', options, async () => {
      this.assertValid();
      const { mode, scroll } = this.frame.tab.inputBehavior.policy;
      if (scroll === 'wheel' || (scroll === 'auto' && mode === 'human'))
        if (this.frame === this.frame.tab.mainFrame)
          await wheelIntoView(this.wheelHost(), options.beforeDispatch, options.onSent);
      // A no-op when already visible; also covers clipped scroll containers and nested frames.
      await this.scrollNodeIntoView(options.beforeDispatch, options.onSent);
    });
  }

  async click(
    options: InputOptions & { button?: Protocol.Input.MouseButton; clickCount?: number } = {},
  ): Promise<void> {
    await this.clickElement(options);
  }

  private pickTargetUV(): { u: number; v: number } {
    const behavior = this.frame.tab.inputBehavior;
    if (behavior.policy.mode !== 'human') return { u: 0.5, v: 0.5 };
    const inset = behavior.policy.targetInset;
    const rand = () => behavior.random();
    return {
      u: targetCoordinate(rand, inset, 0.5),
      v: targetCoordinate(rand, inset, 0.45),
    };
  }

  private scrollOnce(): (step: WaitOptions) => Promise<boolean> {
    let scrolled = false;
    return async (step: WaitOptions) => {
      if (scrolled) return true;
      try {
        await this.scrollIntoView(step);
      } catch (error) {
        if (isNoLayoutActionability(error)) return false;
        throw error;
      }
      scrolled = true;
      return true;
    };
  }

  private async runWithActionFocusHandle<T, A>(
    declaration: string,
    arg: A,
    options: WaitOptions = {},
  ): Promise<T> {
    const action = this.frame.tab.inputBehavior.current;
    if (!action) {
      return this.evaluateDeclaration<T, A>(declaration, arg, {
        world: 'isolated',
        ...options,
      });
    }
    return this.read('focus check', options, async () => {
      this.assertValid();
      const step = this.step();
      const contextId = await this.frame.context('isolated', step);
      this.assertValid();
      const cacheKey = `${this.session.id}:${this.frame.id}:${this.generation}:${this.backendNodeId}`;
      interface ActionFocusHandle {
        readonly session: Session;
        readonly objectId: string;
        readonly group: { readonly name: string; released: boolean };
        readonly contextId: number;
      }
      let cached = action.getResource<ActionFocusHandle>(cacheKey);
      if (cached && cached.contextId !== contextId) {
        action.deleteResource(cacheKey);
        cached = undefined;
      }
      if (!cached) {
        const group: ReleaseGroupRef & { released: boolean } = {
          name: `scdp-element-${++objectGroupId}`,
          released: false,
        };
        this.activeGroups.set(group.name, group);
        let objectId: string;
        try {
          objectId = (await resolveBackendNode(this.sendResolve(this.session), this.backendNodeId, {
            session: this.session,
            wait: operation.getStore()?.() ?? {},
            group,
            objectGroup: group.name,
            executionContextId: contextId,
            required: true,
            missingMessage: 'Node no longer exists',
          }))!;
          this.assertValid();
        } catch (error) {
          group.released = true;
          this.activeGroups.delete(group.name);
          await this.releaseGroup(group.name);
          throw error;
        }
        this.activeGroups.delete(group.name);
        cached = { session: this.session, objectId, group, contextId };
        const session = this.session;
        action.setResource(cacheKey, cached, (wait) => {
          group.released = true;
          return action.releaseReadObjects(session, { objectGroup: group.name }, wait);
        });
      }
      const detachedSentinel = `__scdp_detached_${randomUUID()}__`;
      let result: Protocol.Runtime.CallFunctionOnResponse;
      try {
        result = await this.send(this.session, 'Runtime.callFunctionOn', {
          objectId: cached.objectId,
          objectGroup: cached.group.name,
          functionDeclaration: `function(arg){if(!this.isConnected)throw ${JSON.stringify(detachedSentinel)};return (${declaration})(this,arg)}`,
          arguments: [argument(arg)],
          returnByValue: true,
          awaitPromise: true,
        });
      } catch (error) {
        if (isObjectGone(error) || isContextGone(error) || isNodeGone(error)) {
          action.deleteResource(cacheKey);
          throw new StaleElementError('Element was removed from its document', {
            cause: error,
            reason: isContextGone(error) ? 'context-gone' : 'node-detached',
          });
        }
        throw error;
      }
      if (result.exceptionDetails) {
        const desc = formatExceptionDetails(result.exceptionDetails);
        if (desc.includes(detachedSentinel)) {
          releaseRemoteObjects(this.session, [result.exceptionDetails.exception?.objectId]);
          action.deleteResource(cacheKey);
          throw new StaleElementError('Element was removed from its document', {
            reason: 'node-detached',
          });
        }
        throwEvaluationException(result, this.session);
      }
      this.assertValid();
      return decodeRemoteValue(result.result) as T;
    });
  }

  private async checkFocusTarget(
    allowDescendant: boolean,
    options: WaitOptions = {},
  ): Promise<boolean> {
    const result = await this.runWithActionFocusHandle<unknown, boolean>(
      isEditableTargetFocusedInPage.toString(),
      allowDescendant,
      options,
    );
    return result === true;
  }

  /**
   * @internal Verifies editable focus and, when `expectedValue` is supplied, performs a full
   * no-preview value comparison in the same `Runtime.callFunctionOn` on the action-scoped handle.
   */
  async checkEditTargetBeforeSubmit(
    options: WaitOptions & { expectedValue?: string; editTarget?: EditTargetReceipt } = {},
  ): Promise<{ focused: boolean; check?: ElementValueCheck }> {
    const { expectedValue, editTarget, ...waitOptions } = options;
    const focusTarget = editTarget?.editedElement ?? this;
    const allowDescendant = !editTarget?.editedElement && Boolean(editTarget?.childIdentityLost);
    if (expectedValue === undefined) {
      return { focused: await focusTarget.checkFocusTarget(allowDescendant, waitOptions) };
    }
    const childTarget =
      !editTarget?.editedElement && editTarget?.childTarget ? editTarget.childTarget : undefined;
    const combinedDeclaration = `function(el,a){var f=(${isEditableTargetFocusedInPage.toString()})(el,a.allowDescendant);if(!f)return {focused:false};return {focused:true,check:(${checkElementValueInPage.toString()})(el,a.check)};}`;
    const res = await focusTarget.runWithActionFocusHandle<
      { focused?: unknown; check?: ElementValueCheck } | undefined,
      {
        allowDescendant: boolean;
        check: { expected: string; childTarget?: EditableChildTarget; includePreview: false };
      }
    >(
      combinedDeclaration,
      {
        allowDescendant,
        check: {
          expected: expectedValue,
          ...(childTarget ? { childTarget } : {}),
          includePreview: false,
        },
      },
      waitOptions,
    );
    return {
      focused: res?.focused === true,
      ...(res?.check ? { check: res.check } : {}),
    };
  }

  /** @internal Verifies the active editable control (or resolved inner child) still holds focus. */
  async assertEditTargetFocused(
    options: WaitOptions = {},
    message = 'Edit target lost focus before submit',
    editTarget?: EditTargetReceipt,
  ): Promise<void> {
    const focusTarget = editTarget?.editedElement ?? this;
    const allowDescendant = !editTarget?.editedElement && Boolean(editTarget?.childIdentityLost);
    const focused = await focusTarget.checkFocusTarget(allowDescendant, options);
    if (!focused) throw new ActionabilityError(message);
  }

  private editableHost(): EditableHost {
    return {
      self: this,
      frame: this.frame,
      session: this.session,
      generation: this.generation,
      assertValid: () => this.assertValid(),
      step: () => this.step(),
      createSiblingElement: (backendNodeId) =>
        new Element(this.frame, backendNodeId, this.generation, this.session),
      send: (session, method, ...params) => this.send(session, method, ...params),
      withIsolatedObject: (fn, checkConnected) => this.withIsolatedObject(fn, checkConnected),
      evaluateIsolated: (fn, arg) => this.evaluateIsolated(fn, arg),
      evaluateDeclaration: (declaration, arg, options, onBeforeCall, onSent) =>
        this.evaluateDeclaration(declaration, arg, options, onBeforeCall, onSent),
      runInput: (name, options, task) => this.input(name, options, task),
      checkFocusOn: (target, allowDescendant, options) =>
        target.checkFocusTarget(allowDescendant, options),
      withFocusTargetObject: (target, fn) =>
        target.withIsolatedObject((objectId) =>
          fn(objectId, (session, method, ...params) => target.send(session, method, ...params)),
        ),
    };
  }

  /** click(), with `check` run again right before the press. */
  private async clickElement(
    options: InputOptions & { button?: Protocol.Input.MouseButton; clickCount?: number },
    check?: () => Promise<void>,
  ): Promise<void> {
    await this.input('click', options, async () => {
      this.assertValid();
      const { u, v } = this.pickTargetUV();
      const oopif = this.session !== this.frame.tab.session;
      const pollBudget =
        options.timeout === undefined ? narrower(this.step(), { timeout: 10_000 }) : this.step();
      const ensureScrolled = this.scrollOnce();
      let confirmedPointer: Point | undefined;
      const point = await poll(
        async (step) => {
          if (!(await ensureScrolled(step))) return undefined;
          const first = await this.localPoint(u, v);
          if (!first) return undefined;
          await delay(32, step.signal);
          const second = await this.localPoint(u, v);
          if (!second || Math.hypot(first.x - second.x, first.y - second.y) > 0.5) return undefined;
          // Root-session hit testing catches overlays covering iframe elements as well as local nodes.
          if (!(await this.unobscured(second, step))) return undefined;
          if (oopif) {
            const pos = this.frame.tab.mouse.position;
            confirmedPointer = { x: pos.x, y: pos.y };
          }
          return second;
        },
        pollBudget,
        'visible, enabled, stable and unobscured element',
      );
      this.assertValid();
      await this.frame.tab.mouse.click(point.x, point.y, {
        ...this.step(),
        button: options.button,
        clickCount: options.clickCount,
        targetWidth: point.targetWidth,
        skipMoveIfAtTarget: oopif && confirmedPointer !== undefined,
        // OOPIF hit confirmation itself moves the pointer; never run it with a held button. A
        // failed check, such as a page removing the element on mousedown, only skips the slip.
        beforeSlip: (x, y) =>
          this.session === this.frame.tab.session
            ? this.unobscured({ x, y }, this.step()).catch(() => false)
            : Promise.resolve(false),
        guard: async (checkpoint) => {
          this.assertValid();
          if (checkpoint.type !== 'mouseDown') return;
          const current = await this.localPoint(u, v);
          if (!current || Math.hypot(current.x - point.x, current.y - point.y) > 0.5)
            throw new ActionabilityError(
              'Target moved or became obstructed during pointer movement; click not dispatched',
            );
          // For OOPIFs, poll() already delivered the pointer to `confirmedPointer` and verified
          // real hover delivery inside the same input lock. Always re-verify the actual press
          // coordinate across ancestor frames and inside the OOPIF (even without `pointerGrid`,
          // transformed/clipped elements can project a quad point away from the bbox hit point),
          // without moving the mouse again.
          const alreadyConfirmed =
            oopif &&
            confirmedPointer !== undefined &&
            Math.hypot(checkpoint.x - confirmedPointer.x, checkpoint.y - confirmedPointer.y) < 0.01;
          const pressPointOk = alreadyConfirmed
            ? await this.verifyOopifPoint({ x: checkpoint.x, y: checkpoint.y }, current.layers)
            : await this.unobscured({ x: checkpoint.x, y: checkpoint.y }, this.step());
          // The press goes where the pointer is, which a pointer grid can set apart from the point.
          if (!pressPointOk)
            throw new ActionabilityError(
              this.session === this.frame.tab.session
                ? 'Pointer is obstructed; click not dispatched'
                : 'Frame pointer hit was lost; click not dispatched',
            );
          await check?.();
          this.assertValid();
        },
      });
    });
  }

  /** Moves the pointer over the element (visible and unobscured) without pressing. */
  async hover(options: InputOptions = {}): Promise<Point> {
    return this.input('hover', options, async () => {
      this.assertValid();
      const { u, v } = this.pickTargetUV();
      const oopif = this.session !== this.frame.tab.session;
      const currentAction = this.frame.tab.inputBehavior.current;
      const pollBudget =
        options.timeout === undefined ? narrower(this.step(), { timeout: 10_000 }) : this.step();
      const ensureScrolled = this.scrollOnce();
      const point = await poll(
        async (step) => {
          if (!(await ensureScrolled(step))) return undefined;
          const local = await this.localPoint(u, v, { requireEnabled: false, requireHit: true });
          if (!local) return undefined;
          // OOPIF hover delivers real pointer movement during `receivesPointer()`; mark only
          // that hit-delivery move as primary hover dispatch so `wheelIntoView` stays excluded.
          const checkHit = () => this.unobscured(local, step);
          return (
            oopif && currentAction
              ? await currentAction.withMoveDispatch(checkHit)
              : await checkHit()
          )
            ? local
            : undefined;
        },
        pollBudget,
        'visible and unobscured element',
      );
      this.assertValid();
      const moveHover = () =>
        this.frame.tab.mouse.move(point.x, point.y, {
          ...this.step(),
          skipMoveIfAtTarget: oopif,
          guard: () => {
            this.assertValid();
          },
        });
      if (currentAction) await currentAction.withMoveDispatch(moveHover);
      else await moveHover();
      return { x: point.x, y: point.y };
    });
  }

  /**
   * Viewport point inside the element, scrolling it into view first and verifying visibility,
   * enabled state, and in-frame hit-testing.
   */
  async clickablePoint(options: WaitOptions = {}): Promise<Point> {
    const own = budget({ ...options, timeout: options.timeout ?? 10_000 }, 'clickablePoint');
    const outer = operation.getStore();
    const step = outer ? () => narrower(outer(), own()) : own;
    return operation.run(step, async () => {
      const ensureScrolled = this.scrollOnce();
      const point = await poll(
        async (remaining) => {
          if (!(await ensureScrolled(remaining))) return undefined;
          return this.localPoint();
        },
        step(),
        'visible element',
      );
      return { x: point.x, y: point.y };
    });
  }

  fill(text: string, options: FillOptions = {}): Promise<void> {
    return fillElement(this.editableHost(), text, options);
  }

  /**
   * Types at the current caret/selection one grapheme at a time. With replace: true it first
   * selects the whole value, as fill() does, so the typed text replaces it; an empty text then
   * deletes the value with Backspace.
   */
  type(text: string | string[], options: TypeOptions = {}): Promise<InputReport> {
    return typeElement(this.editableHost(), text, options);
  }

  select(values: string | string[], options: InputOptions = {}): Promise<string[]> {
    return selectElement(this.editableHost(), values, options);
  }

  /**
   * Drags this element to another `Element` or viewport `{ x, y }` coordinate. Supports pointer
   * dragging (`mode: 'pointer'`), explicit HTML5 drag-and-drop (`mode: 'html5'`), or `'auto'`
   * (default, intercepting HTML5 `dragstart` when triggered and completing via `Input.dispatchDragEvent`).
   */
  async dragTo(
    target: Element | Point,
    options: DragOptions = {},
  ): Promise<{ from: Point; to: Point; html5: boolean }> {
    const { mode = 'auto', steps, ...input } = options;
    if (!['auto', 'pointer', 'html5'].includes(mode)) throw new TypeError('Invalid drag mode');
    return this.input('drag', input, async (action) => {
      if (target instanceof Element) {
        target.assertValid();
        for (let frame: Frame | undefined = target.frame; frame; frame = frame.parent)
          action.watch(frame.session, frame.id);
      }
      const tab = this.frame.tab;
      let from = await this.clickablePoint(this.step());
      const to =
        target instanceof Element
          ? await target.clickablePoint(this.step())
          : { x: target.x, y: target.y };
      // If scrolling `target` into view shifted `this`, re-read `this`'s current viewport point
      // without scrolling `target` back out of view. Fail before pressing the mouse button when
      // `this` is no longer visible or hittable rather than clicking stale coordinates.
      if (target instanceof Element) {
        const refreshed = await this.localPoint();
        if (!refreshed) {
          throw new ActionabilityError(
            'Drag source is no longer visible or hittable after scrolling target into view',
          );
        }
        from = { x: refreshed.x, y: refreshed.y };
      }
      if (mode === 'pointer') {
        await tab.mouse.drag(from, to, steps, this.step());
        return { from, to, html5: false };
      }
      let interceptedData: Protocol.Input.DragData | undefined;
      let interceptEnabled = false;
      const offIntercept = tab.session.on('Input.dragIntercepted', (event) => {
        interceptedData = event.data;
      });
      try {
        try {
          await this.send(tab.session, 'Input.setInterceptDrags', { enabled: true });
          interceptEnabled = true;
        } catch (error) {
          if (!(error instanceof ProtocolError && error.code === -32601)) throw error;
          if (mode === 'html5') interceptEnabled = false;
        }
        if (interceptEnabled) {
          await tab.mouse.move(from.x, from.y, {
            ...this.step(),
            guard: () => {
              this.assertValid();
            },
          });
          await tab.mouse.down('left', this.step());
          try {
            const midX = from.x + (to.x - from.x) * 0.35;
            const midY = from.y + (to.y - from.y) * 0.35;
            await tab.mouse.move(midX, midY, this.step());
            if (!interceptedData && mode === 'auto') {
              if (steps !== undefined && steps > 1 && tab.inputBehavior.policy.mode !== 'human') {
                for (let i = 1; i <= steps; i++) {
                  await tab.mouse.move(
                    midX + ((to.x - midX) * i) / steps,
                    midY + ((to.y - midY) * i) / steps,
                    this.step(),
                  );
                }
              } else {
                await tab.mouse.move(to.x, to.y, this.step());
              }
            }
          } finally {
            await tab.mouse.up({ timeout: 2000 }).catch(() => {});
          }
        } else if (mode === 'auto') {
          await tab.mouse.drag(from, to, steps, this.step());
          return { from, to, html5: false };
        }
        if (interceptedData || mode === 'html5') {
          const dragData: Protocol.Input.DragData = interceptedData ?? {
            items: [{ mimeType: 'text/plain', data: '' }],
            dragOperationsMask: 19,
          };
          let dropped = false;
          let dragDispatched = false;
          const assertDragTargets = async () => {
            await action.check({ type: 'step', phase: 'before' });
            this.assertValid();
            if (target instanceof Element) target.assertValid();
          };
          try {
            await assertDragTargets();
            await this.sendObserved(
              tab.session,
              'Input.dispatchDragEvent',
              () => {
                dragDispatched = true;
              },
              {
                type: 'dragEnter',
                x: to.x,
                y: to.y,
                data: dragData,
              },
            );
            await assertDragTargets();
            await this.send(tab.session, 'Input.dispatchDragEvent', {
              type: 'dragOver',
              x: to.x,
              y: to.y,
              data: dragData,
            });
            await assertDragTargets();
            await this.send(tab.session, 'Input.dispatchDragEvent', {
              type: 'drop',
              x: to.x,
              y: to.y,
              data: dragData,
            });
            dropped = true;
          } finally {
            if (!dropped && (dragDispatched || interceptedData)) {
              await action
                .sendCleanup(tab.session, 'Input.dispatchDragEvent', {
                  type: 'dragCancel',
                  x: to.x,
                  y: to.y,
                  data: dragData,
                })
                .catch(() => {});
            }
          }
          return { from, to, html5: true };
        }
        return { from, to, html5: false };
      } finally {
        offIntercept();
        if (interceptEnabled) {
          await action
            .sendCleanup(tab.session, 'Input.setInterceptDrags', { enabled: false })
            .catch(() => {});
        }
      }
    });
  }
}
