import type { BrowserClosedShadowLookup } from './closed-shadow.ts';

/**
 * @internal Single-source-of-truth browser-side pure functions serialized via `.toString()` into
 * Chromium isolated worlds.
 *
 * CRITICAL CONTRACT (enforced by `scripts/check-browser-runtime.ts` in `npm run check`):
 * Every exported function in this module MUST be 100% self-contained once serialized via
 * `.toString()`. Never reference module-scope constants or imported helpers from inside an
 * exported function body — V8 evaluates `fn.toString()` in the browser's isolated world where
 * Node/module bindings do not exist. Shared sibling helpers may only be referenced when explicitly
 * injected into the serialized body via `withBrowserHelpers(fn, [helper, ...])`.
 */

export function isElementVisible(el: Node): boolean {
  const raw = el as HTMLElement & { parentNode?: Node | null };
  const target = (
    raw.nodeType === 3
      ? (raw.parentElement ??
        (raw.parentNode && raw.parentNode.nodeType === 11
          ? (raw.parentNode as unknown as ShadowRoot).host
          : null))
      : raw
  ) as HTMLElement | null;
  if (!target || (target.nodeType !== undefined && target.nodeType !== 1)) return false;
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(target) : null;
  if (
    style &&
    (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')
  )
    return false;
  if (
    typeof target.checkVisibility === 'function' &&
    !target.checkVisibility({ visibilityProperty: true })
  )
    return false;
  const rect = target.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export function isElementEnabled(el: Node): boolean {
  const raw = el as HTMLElement & { parentNode?: Node | null };
  const target = (
    raw.nodeType === 3
      ? (raw.parentElement ??
        (raw.parentNode && raw.parentNode.nodeType === 11
          ? (raw.parentNode as unknown as ShadowRoot).host
          : null))
      : raw
  ) as HTMLElement | null;
  if (!target || (target.nodeType !== undefined && target.nodeType !== 1)) return false;
  return !target.matches(':disabled') && target.getAttribute('aria-disabled') !== 'true';
}

export function isInComposedTree(target: Node | null, ancestor: Node): boolean {
  const composedParent = (node: Node): Node | null => {
    const slot = (node as Element | Text).assignedSlot;
    if (slot) return slot;
    const parent = node.parentNode;
    if (parent) {
      if (parent.nodeType === 1) {
        const el = parent as Element;
        if (el.shadowRoot) return null;
        if (
          (el.tagName || '').toUpperCase() === 'SLOT' &&
          typeof (el as HTMLSlotElement).assignedNodes === 'function' &&
          (el as HTMLSlotElement).assignedNodes().length > 0
        )
          return null;
      }
      return parent;
    }
    return (node as ShadowRoot).host ?? null;
  };
  for (let n: Node | null = target; n; n = composedParent(n)) if (n === ancestor) return true;
  return false;
}

export interface CheckableInspection {
  readonly ok: boolean;
  readonly native?: boolean;
  readonly checked?: boolean;
  readonly radio?: boolean;
  readonly rendered?: boolean;
  readonly disabled?: boolean;
}

export function inspectCheckableElement(el: HTMLElement): CheckableInspection {
  // setChecked requires checkbox or radio (or ARIA checkable)
  if (el.nodeType !== undefined && el.nodeType !== 1) return { ok: false };
  const disabled = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
  const rendered =
    typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ visibilityProperty: true })
      : true;
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    return {
      ok: true,
      native: true,
      checked: el.checked,
      radio: el.type === 'radio',
      rendered,
      disabled,
    };
  }
  const role = el.getAttribute('role')?.trim().toLowerCase();
  const aria = el.getAttribute('aria-checked');
  if (
    aria !== null ||
    (role !== undefined &&
      ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role))
  ) {
    return {
      ok: true,
      native: false,
      checked: aria === 'true',
      radio: role === 'radio' || role === 'menuitemradio',
      rendered,
      disabled,
    };
  }
  return { ok: false };
}

export interface EditableChildTarget {
  readonly path: readonly number[];
  readonly tag: string;
  readonly id?: string;
  readonly name?: string;
}

export type EditablePrepOutcome =
  | {
      readonly ok: true;
      readonly mode: 'none' | 'dom' | 'shortcut';
      readonly hadSelection: boolean;
      readonly resolvedToChild: boolean;
      readonly childTarget?: EditableChildTarget;
      readonly proxyTextarea?: boolean;
    }
  | { readonly ok: false; readonly error: string };

export interface PrepareEditableOptions {
  op: 'fill' | 'type';
  selectContent: boolean;
  strategy: 'auto' | 'dom' | 'shortcut';
}

function withBrowserHelpers<F extends (...args: never[]) => unknown>(
  fn: F,
  helpers: ReadonlyArray<(...args: never[]) => unknown>,
): F {
  const raw = Function.prototype.toString.call(fn);
  let depth = 0;
  let openBrace = -1;
  for (let i = raw.indexOf('('); i >= 0 && i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) {
      openBrace = raw.indexOf('{', i);
      break;
    }
  }
  const injected = helpers.map((h) => Function.prototype.toString.call(h)).join('\n');
  const serialized = `${raw.slice(0, openBrace + 1)}\n${injected}\n${raw.slice(openBrace + 1)}`;
  Object.defineProperty(fn, 'toString', { value: () => serialized });
  return fn;
}

/**
 * Checks whether `hit` is `rawTarget` (unwrapping text nodes to their parent element or shadow host)
 * or a composed-tree descendant reachable through visible slots/shadow boundaries. Returns
 * `'closed-shadow'` when the walk misses while `rawTarget` lives inside a closed shadow root.
 */
export function checkComposedHit(hit: Node | null, rawTarget: Node): boolean | 'closed-shadow' {
  const raw = rawTarget as HTMLElement & { parentNode?: Node | null };
  const self = (
    raw.nodeType === 3
      ? (raw.parentElement ??
        (raw.parentNode && raw.parentNode.nodeType === 11
          ? (raw.parentNode as unknown as ShadowRoot).host
          : null))
      : raw
  ) as HTMLElement | null;
  if (!self) return false;
  for (
    let n: Node | null = hit;
    n;
    n = (n as Element | Text).assignedSlot ?? n.parentNode ?? (n as ShadowRoot).host ?? null
  ) {
    if (n === self || n === rawTarget) return true;
  }
  if (!hit) return false;
  for (
    let r: Node | null = self.getRootNode();
    r && r.nodeType === 11;
    r = (r as ShadowRoot).host ? (r as ShadowRoot).host.getRootNode() : null
  ) {
    if ((r as ShadowRoot).mode === 'closed') return 'closed-shadow';
  }
  return false;
}

/**
 * Strict W3C/CSS geometry/ARIA predicate for virtualized-editor proxy `<textarea>` buffers whose
 * `.value` only mirrors a local cursor window.
 */
export function isProxyBufferTextarea(node: HTMLElement): boolean {
  if (!(node instanceof HTMLTextAreaElement)) return false;
  if (node.getAttribute?.('role') === 'code' || Boolean(node.closest?.('[role="code"]')))
    return true;
  const rect =
    typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
  if (rect && (rect.width <= 12 || rect.height <= 12)) return true;
  if (typeof getComputedStyle === 'function') {
    const style = getComputedStyle(node);
    const opacity = Number.parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0.05) return true;
    if (
      style.clip === 'rect(0px, 0px, 0px, 0px)' ||
      style.clipPath === 'inset(50%)' ||
      style.clipPath === 'inset(100%)'
    )
      return true;
    if (
      rect &&
      (style.position === 'absolute' || style.position === 'fixed') &&
      (rect.right <= -100 || rect.bottom <= -100)
    )
      return true;
    const body = typeof document !== 'undefined' ? document.body : null;
    for (
      let cur = node.parentElement, depth = 0;
      cur && cur !== body && depth < 6;
      cur = cur.parentElement, depth++
    ) {
      const ps = getComputedStyle(cur);
      const oxHidden =
        ps.overflowX === 'hidden' ||
        ps.overflowX === 'clip' ||
        ps.overflow === 'hidden' ||
        ps.overflow === 'clip';
      const oyHidden =
        ps.overflowY === 'hidden' ||
        ps.overflowY === 'clip' ||
        ps.overflow === 'hidden' ||
        ps.overflow === 'clip';
      if ((oxHidden || oyHidden) && typeof cur.getBoundingClientRect === 'function') {
        const pr = cur.getBoundingClientRect();
        if ((oxHidden && pr.width <= 12) || (oyHidden && pr.height <= 12)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function prepareEditableElement(
  el: HTMLElement,
  opts: PrepareEditableOptions,
): EditablePrepOutcome {
  const { op, selectContent, strategy } = opts;
  const missingMsg =
    op === 'fill'
      ? 'fill() requires an input, textarea or contenteditable element'
      : 'type() requires an enabled editable element';
  const isDisabledOrReadOnly = (node: HTMLElement): boolean =>
    node.matches(':disabled') ||
    node.getAttribute('aria-disabled') === 'true' ||
    (node as HTMLInputElement).readOnly;
  if (el.nodeType !== undefined && el.nodeType !== 1) return { ok: false, error: missingMsg };
  if (isDisabledOrReadOnly(el)) {
    return {
      ok: false,
      error: op === 'fill' ? 'Element is disabled or read-only' : missingMsg,
    };
  }
  if (el instanceof HTMLInputElement) {
    const nonText = [
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit',
    ];
    const inputType = (el.type || 'text').toLowerCase();
    if (nonText.includes(inputType)) {
      if (inputType === 'checkbox' || inputType === 'radio')
        return {
          ok: false,
          error: `${op}() cannot target <input type="${inputType}">; use setChecked() or click()`,
        };
      if (inputType === 'file')
        return { ok: false, error: `${op}() cannot target <input type="file">; use upload()` };
      return { ok: false, error: `${op}() cannot target <input type="${inputType}">` };
    }
  }
  const isHiddenSubtree = (node: HTMLElement, stopAt: HTMLElement): boolean => {
    for (let cur: HTMLElement | null = node; cur; cur = cur.parentElement) {
      if (cur.hidden || cur.hasAttribute('inert') || cur.getAttribute('aria-hidden') === 'true')
        return true;
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden') return true;
      }
      if (cur === stopAt) break;
    }
    return false;
  };
  // Broader heuristic for clearing with Select-All + Backspace instead of DOM `.select()`:
  // includes contenteditable, proxy buffers, offscreen textareas, and [role="application"] hosts.
  const usesShortcutClear = (node: HTMLElement): boolean => {
    if (node.isContentEditable || isProxyBufferTextarea(node)) return true;
    if (!(node instanceof HTMLTextAreaElement)) return false;
    if (node.closest?.('[role="application"]')) return true;
    if (typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect();
      if (rect.right <= 0 || rect.bottom <= 0) return true;
    }
    return false;
  };
  let target: HTMLElement | null =
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable
      ? el
      : null;
  let resolvedToChild = false;
  if (!target && typeof el.querySelectorAll === 'function') {
    const hasInputRole =
      el.matches?.('[role="textbox"], [role="searchbox"], [role="code"], [role="combobox"]') ??
      false;
    const isBroadLandmark =
      !hasInputRole &&
      (el.matches?.(
        'html, body, main, form, section, article, nav, header, footer, aside, [role="main"], [role="form"], [role="navigation"], [role="region"]',
      ) ??
        false);
    if (!isBroadLandmark) {
      const raw = Array.from(
        el.querySelectorAll<HTMLElement>(
          '[contenteditable]:not([contenteditable="false"]), textarea, input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="image"]):not([type="color"]):not([type="range"])',
        ),
      );
      const candidates = raw.filter(
        (node) =>
          !(
            node.isContentEditable &&
            node.parentElement &&
            el.contains(node.parentElement) &&
            node.parentElement.isContentEditable
          ) && !isHiddenSubtree(node, el),
      );
      const isAuxiliary = (node: HTMLElement): boolean => {
        if (node instanceof HTMLInputElement && (node.type || '').toLowerCase() === 'search')
          return true;
        const auxHost = node.closest?.(
          '[role="search"], [role="dialog"], [role="alertdialog"], [role="toolbar"], [role="menubar"]',
        );
        return Boolean(auxHost && auxHost !== el && el.contains(auxHost));
      };
      const nonAux = candidates.filter((c) => !isAuxiliary(c));
      const pool = nonAux.length > 0 ? nonAux : candidates;
      const proxies = pool.filter((c) => isProxyBufferTextarea(c));
      const editables = pool.filter((c) => c.isContentEditable);
      const ariaControls = pool.filter(
        (c) =>
          c.getAttribute('role') === 'textbox' ||
          c.getAttribute('role') === 'code' ||
          c.getAttribute('aria-multiline') === 'true',
      );
      const candidate =
        proxies.length === 1
          ? proxies[0]!
          : editables.length === 1
            ? editables[0]!
            : ariaControls.length === 1
              ? ariaControls[0]!
              : hasInputRole && pool.length === 1
                ? pool[0]!
                : null;
      if (candidate) {
        if (isDisabledOrReadOnly(candidate)) {
          return {
            ok: false,
            error: op === 'fill' ? 'Element is disabled or read-only' : missingMsg,
          };
        }
        target = candidate;
        resolvedToChild = true;
      }
    }
  }
  if (!target) return { ok: false, error: missingMsg };
  const proxyTextarea = isProxyBufferTextarea(target);
  let childTarget: EditableChildTarget | undefined;
  if (resolvedToChild) {
    const path: number[] = [];
    let cur: HTMLElement | null = target;
    while (cur && cur !== el) {
      const parent: HTMLElement | null = cur.parentElement;
      if (!parent || !parent.children) {
        path.length = 0;
        break;
      }
      const idx = Array.prototype.indexOf.call(parent.children, cur);
      if (idx < 0) {
        path.length = 0;
        break;
      }
      path.push(idx);
      cur = parent;
    }
    if (cur === el && path.length > 0) {
      path.reverse();
      const targetId = target.id || undefined;
      const targetName = target.getAttribute?.('name') || undefined;
      childTarget = {
        path,
        tag: (target.tagName || '').toUpperCase(),
        ...(targetId ? { id: targetId } : {}),
        ...(targetName ? { name: targetName } : {}),
      };
    }
  }
  const ok = (mode: 'none' | 'dom' | 'shortcut', hadSelection: boolean): EditablePrepOutcome => ({
    ok: true,
    mode,
    hadSelection,
    resolvedToChild,
    ...(childTarget ? { childTarget } : {}),
    proxyTextarea,
  });
  target.focus();
  if (!selectContent) return ok('none', false);
  const useShortcut = strategy === 'shortcut' || (strategy === 'auto' && usesShortcutClear(target));
  if (useShortcut) return ok('shortcut', true);
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    target.select();
    return ok('dom', (target.value ?? '').length > 0);
  }
  if (target.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return ok('dom', !range.collapsed);
  }
  return { ok: false, error: missingMsg };
}
withBrowserHelpers(prepareEditableElement, [isProxyBufferTextarea]);

/** Resolves an editable child target inside a wrapper element, returning null on any structural mismatch. */
export function resolveEditableChildInPage(
  el: Node,
  childTarget?: EditableChildTarget | null,
): HTMLElement | null {
  if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return null;
  if (!childTarget || !Array.isArray(childTarget.path) || childTarget.path.length === 0) {
    return el as HTMLElement;
  }
  let cur: HTMLElement | undefined = el as HTMLElement;
  for (let i = 0; i < childTarget.path.length; i++) {
    const idx = childTarget.path[i]!;
    const kids = cur?.children;
    if (!kids || idx < 0 || idx >= kids.length) return null;
    cur = kids[idx] as HTMLElement | undefined;
  }
  if (!cur || (cur.nodeType !== undefined && cur.nodeType !== 1)) return null;
  if ((cur.tagName || '').toUpperCase() !== childTarget.tag) return null;
  if (childTarget.id !== undefined && (cur.id || '') !== childTarget.id) return null;
  if (childTarget.name !== undefined && (cur.getAttribute?.('name') || '') !== childTarget.name) {
    return null;
  }
  return cur;
}

export function readElementControlValue(
  el: HTMLElement,
  childTarget?: EditableChildTarget | null,
): string | boolean | string[] | null {
  const target = resolveEditableChildInPage(el, childTarget);
  if (!target) return null;
  if (target instanceof HTMLTextAreaElement) {
    // Virtualized editors mirror only a cursor-window buffer in hidden/collapsed proxy <textarea>s.
    // Omit value rather than returning misleading partial text, while preserving scrolled-off or
    // application-hosted ordinary visible <textarea>s.
    return isProxyBufferTextarea(target) ? null : target.value;
  }
  if (target instanceof HTMLInputElement) {
    const t = (target.type || 'text').toLowerCase();
    if (t === 'password') return target.value ? '••••' : '';
    if (t === 'checkbox' || t === 'radio') return target.checked;
    return target.value;
  }
  if (target instanceof HTMLSelectElement) {
    return target.multiple ? Array.from(target.selectedOptions, (o) => o.value) : target.value;
  }
  const ariaChecked = target.getAttribute?.('aria-checked');
  if (ariaChecked !== null && ariaChecked !== undefined) return ariaChecked === 'true';
  if (target.isContentEditable) return (target.textContent ?? '').slice(0, 500);
  return null;
}
withBrowserHelpers(readElementControlValue, [resolveEditableChildInPage, isProxyBufferTextarea]);

export interface PostEditControlState {
  value: string | boolean | string[] | null;
  isProxy: boolean;
}

/**
 * Reads an edited control's masked/typed value and whether the resolved target is a virtualized
 * proxy `<textarea>`, resolving child identity and checking `isProxyBufferTextarea()` once.
 */
export function readPostEditControlInPage(
  el: HTMLElement,
  childTarget?: EditableChildTarget | null,
): PostEditControlState {
  const target = resolveEditableChildInPage(el, childTarget);
  if (!target) return { value: null, isProxy: false };
  if (target instanceof HTMLTextAreaElement) {
    if (isProxyBufferTextarea(target)) return { value: null, isProxy: true };
    return { value: target.value, isProxy: false };
  }
  if (target instanceof HTMLInputElement) {
    const t = (target.type || 'text').toLowerCase();
    if (t === 'password') return { value: target.value ? '••••' : '', isProxy: false };
    if (t === 'checkbox' || t === 'radio') return { value: target.checked, isProxy: false };
    return { value: target.value, isProxy: false };
  }
  if (target instanceof HTMLSelectElement) {
    return {
      value: target.multiple ? Array.from(target.selectedOptions, (o) => o.value) : target.value,
      isProxy: false,
    };
  }
  const ariaChecked = target.getAttribute?.('aria-checked');
  if (ariaChecked !== null && ariaChecked !== undefined) {
    return { value: ariaChecked === 'true', isProxy: false };
  }
  if (target.isContentEditable) {
    return { value: (target.textContent ?? '').slice(0, 500), isProxy: false };
  }
  return { value: null, isProxy: false };
}
withBrowserHelpers(readPostEditControlInPage, [resolveEditableChildInPage, isProxyBufferTextarea]);

/**
 * Password-safe O(N) visible text probe across light DOM, open shadow roots, and optional
 * discovered closed shadow roots (`shadow.roots`). Zero `eval`/`Function()`, zero external lexical
 * captures, CSP-safe on all sites.
 */
export function hasVisibleTextInTree(
  shadow: BrowserClosedShadowLookup | null,
  needle: string,
): boolean {
  const norm = (value: string): string => value.replace(/\s+/g, ' ').trim();
  const target = norm(needle).toLowerCase();
  if (!target) return true;
  const shown = (node: Node): boolean => {
    const raw = node as HTMLElement & { parentNode?: Node | null };
    const el = (
      raw.nodeType === 3
        ? (raw.parentElement ??
          (raw.parentNode && raw.parentNode.nodeType === 11
            ? (raw.parentNode as unknown as ShadowRoot).host
            : null))
        : raw
    ) as HTMLElement | null;
    if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (
      typeof el.checkVisibility === 'function' &&
      !el.checkVisibility({ visibilityProperty: true })
    )
      return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const seenRoots = new Set<Node>();
  const scanRoot = (root: ParentNode & Node): boolean => {
    if (!root || seenRoots.has(root)) return false;
    seenRoots.add(root);
    if (root.nodeType === 11) {
      const host = (root as ShadowRoot).host as HTMLElement | null;
      if (!host || !host.isConnected || !shown(host)) return false;
    }
    const parts: string[] = [];
    const stack: Node[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType === 3) {
        const text = node.nodeValue;
        if (text && text.trim() && shown(node)) parts.push(text);
        continue;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9) continue;
      if (node.nodeType === 1) {
        const el = node as HTMLElement;
        const tag = (el.tagName || '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE')
          continue;
        const style = getComputedStyle(el);
        if (style.display === 'none') continue;
        if (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement) {
          const type = (el.type || 'text').toLowerCase();
          if (type !== 'password' && type !== 'hidden' && el.value && shown(el)) {
            parts.push(el.value);
          }
        } else if (
          typeof HTMLTextAreaElement !== 'undefined' &&
          el instanceof HTMLTextAreaElement
        ) {
          if (el.value && shown(el)) parts.push(el.value);
        }
        const openSr = el.shadowRoot ?? shadow?.shadowRootOf(el) ?? null;
        if (openSr && scanRoot(openSr)) return true;
      }
      const children = node.childNodes;
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]!);
        }
      }
    }
    if (parts.length > 0 && norm(parts.join(' ')).toLowerCase().includes(target)) return true;
    // Fallback for test stubs that only populate querySelectorAll without childNodes:
    if (!root.childNodes && typeof root.querySelectorAll === 'function') {
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if ((el as HTMLElement).shadowRoot && scanRoot((el as HTMLElement).shadowRoot!))
          return true;
      }
    }
    return false;
  };
  if (typeof document !== 'undefined' && document.body && scanRoot(document.body)) return true;
  if (shadow?.roots) {
    for (const sr of shadow.roots) {
      if (scanRoot(sr)) return true;
    }
  }
  return false;
}

export interface ElementBrief {
  tag: string;
  text: string;
  visible: boolean;
  enabled: boolean;
  inViewport: boolean;
}

export function describeElement(el: HTMLElement): ElementBrief {
  const r = el.getBoundingClientRect();
  const password = el instanceof HTMLInputElement && el.type === 'password';
  return {
    tag: el.tagName.toLowerCase(),
    text: password
      ? ''
      : (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
    visible: isElementVisible(el),
    enabled: isElementEnabled(el),
    inViewport:
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth,
  };
}
withBrowserHelpers(describeElement, [isElementVisible, isElementEnabled]);

export function checkRefState(el: HTMLElement, state: string): boolean {
  if (!el || !el.isConnected) return state === 'detached' || state === 'hidden';
  if (state === 'detached') return false;
  if (state === 'attached') return true;
  if (state === 'visible') return isElementVisible(el);
  if (state === 'enabled') return isElementVisible(el) && isElementEnabled(el);
  if (state === 'hidden') return !isElementVisible(el);
  return false;
}
withBrowserHelpers(checkRefState, [isElementVisible, isElementEnabled]);

export interface FrameObstructionInfo {
  tag: string;
  role: string;
  name: string;
  text: string;
}

export function diagnoseObstructionInFrame(
  shadow: BrowserClosedShadowLookup,
  arg: { sameFrame: boolean },
  nodes: readonly (Node | null)[],
): FrameObstructionInfo | null {
  const rawHit = nodes[0];
  const target = arg.sameFrame ? (nodes[1] ?? null) : null;
  if (!rawHit) return null;
  const el = rawHit.nodeType === 1 ? rawHit : shadow.composedParent(rawHit);
  if (!(el instanceof HTMLElement || el instanceof SVGElement)) return null;
  if (target && shadow.isInComposedTree(rawHit, target)) return null;
  const interactiveTags = new Set([
    'BUTTON',
    'A',
    'INPUT',
    'SELECT',
    'TEXTAREA',
    'SUMMARY',
    'DIALOG',
  ]);
  const interactiveRoles = new Set([
    'button',
    'link',
    'dialog',
    'alertdialog',
    'menu',
    'menuitem',
    'tab',
    'option',
    'checkbox',
    'radio',
    'switch',
  ]);
  let subject: globalThis.Element = el;
  for (
    let n: Node | null = el;
    n instanceof globalThis.Element && n !== document.body && n !== document.documentElement;
    n = shadow.composedParent(n)
  ) {
    const role = (n.getAttribute('role') || '').toLowerCase();
    const tabindex = n.getAttribute('tabindex');
    if (
      interactiveTags.has(n.tagName) ||
      interactiveRoles.has(role) ||
      (tabindex !== null && tabindex !== '' && tabindex !== '-1')
    ) {
      subject = n;
      break;
    }
  }
  const isPassword = subject instanceof HTMLInputElement && subject.type === 'password';
  const role = (subject.getAttribute('role') || '').slice(0, 100);
  const name = (
    subject.getAttribute('aria-label') ||
    subject.getAttribute('title') ||
    subject.getAttribute('alt') ||
    ''
  )
    .trim()
    .slice(0, 200);
  const text = isPassword
    ? ''
    : (subject instanceof HTMLElement ? (subject.innerText ?? '') : (subject.textContent ?? ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
  return { tag: subject.tagName.toLowerCase(), role, name, text };
}

export interface SpaQuietOutcome {
  mutated: boolean;
  resources: number;
}

export function observeSpaQuietWindow(capMs: number): Promise<SpaQuietOutcome> {
  return new Promise((resolve) => {
    const quietMs = Math.min(120, Math.max(20, Math.floor(capMs / 2)));
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let mutated = false;
    let resources = 0;
    let mo: MutationObserver | null = null;
    let po: PerformanceObserver | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      try {
        if (mo && mo.takeRecords().length > 0) mutated = true;
        mo?.disconnect();
      } catch {}
      try {
        po?.disconnect();
      } catch {}
      const outcome: SpaQuietOutcome = { mutated, resources };
      if (typeof requestAnimationFrame === 'function' && document.visibilityState === 'visible') {
        const t = setTimeout(() => resolve(outcome), 16);
        requestAnimationFrame(() => {
          clearTimeout(t);
          resolve(outcome);
        });
      } else {
        resolve(outcome);
      }
    };
    const bump = () => {
      if (done) return;
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, quietMs);
    };
    try {
      if (typeof MutationObserver === 'function' && (document.documentElement || document.body)) {
        mo = new MutationObserver(() => {
          mutated = true;
          bump();
        });
        mo.observe(document.documentElement || document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
    } catch {}
    try {
      if (typeof PerformanceObserver === 'function') {
        po = new PerformanceObserver((list) => {
          resources += list.getEntries().length || 1;
          bump();
        });
        po.observe({ type: 'resource', buffered: false });
      }
    } catch {}
    bump();
    hardTimer = setTimeout(finish, capMs);
  });
}

export interface ClickEffectSnapshot {
  mutated: boolean;
  stateChanged: boolean;
  focusChanged: boolean;
  urlChanged: boolean;
  dialogOpened?: boolean;
}

/** Records pre-click DOM/focus/control baseline inside the isolated world (auto-expiring). */
export function startClickEffectProbe(el: Node, arg: { id: string; ttlMs: number }): boolean {
  if (typeof MutationObserver !== 'function') return false;
  const root = document.documentElement || document.body;
  if (!root) return false;
  const deepActive = (): globalThis.Element | null => {
    let cur: globalThis.Element | null = document.activeElement ?? null;
    while (cur && cur.shadowRoot && cur.shadowRoot.activeElement) {
      cur = cur.shadowRoot.activeElement;
    }
    return cur;
  };
  const readState = (node: Node): string => {
    if (!node || node.nodeType !== 1) return '';
    const e = node as HTMLElement & {
      value?: unknown;
      checked?: unknown;
      selectedIndex?: unknown;
      open?: unknown;
    };
    return JSON.stringify([
      typeof e.value === 'string' ? e.value : null,
      typeof e.checked === 'boolean' ? e.checked : null,
      typeof e.selectedIndex === 'number' ? e.selectedIndex : null,
      typeof e.open === 'boolean' ? e.open : null,
      e.getAttribute?.('aria-expanded') ?? null,
      e.getAttribute?.('aria-selected') ?? null,
      e.getAttribute?.('aria-pressed') ?? null,
      e.getAttribute?.('aria-checked') ?? null,
    ]);
  };
  const visibleDialogs = (): Set<globalThis.Element> => {
    const found = new Set<globalThis.Element>();
    try {
      const list = document.querySelectorAll(
        'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
      );
      for (let i = 0; i < list.length; i++) {
        const d = list[i]!;
        const cs = getComputedStyle(d);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const rect = d.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) found.add(d);
      }
    } catch {}
    return found;
  };
  type ProbeEntry = {
    el: Node;
    mo: MutationObserver;
    mutated: boolean;
    activeBefore: globalThis.Element | null;
    stateBefore: string;
    urlBefore: string;
    dialogsBefore: Set<globalThis.Element>;
    timer: ReturnType<typeof setTimeout>;
  };
  const registry = ((
    globalThis as { __scdpClickProbes?: Map<string, ProbeEntry> }
  ).__scdpClickProbes ??= new Map());
  const prev = registry.get(arg.id);
  if (prev) {
    clearTimeout(prev.timer);
    try {
      prev.mo.disconnect();
    } catch {}
    registry.delete(arg.id);
  }
  const entry: ProbeEntry = {
    el,
    mo: new MutationObserver(() => {
      entry.mutated = true;
    }),
    mutated: false,
    activeBefore: deepActive(),
    stateBefore: readState(el),
    urlBefore: typeof location === 'object' && location ? String(location.href ?? '') : '',
    dialogsBefore: visibleDialogs(),
    timer: setTimeout(
      () => {
        try {
          entry.mo.disconnect();
        } catch {}
        registry.delete(arg.id);
      },
      Math.max(500, arg.ttlMs),
    ),
  };
  const options = {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  };
  entry.mo.observe(root, options);
  const targetRoot = el.getRootNode();
  if (targetRoot.nodeType === 11) entry.mo.observe(targetRoot, options);
  registry.set(arg.id, entry);
  return true;
}

/** Disconnects a click effect probe (flushing pending records) and reports observed page changes. */
export function finishClickEffectProbe(id: string): ClickEffectSnapshot | null {
  type ProbeEntry = {
    el: Node;
    mo: MutationObserver;
    mutated: boolean;
    activeBefore: globalThis.Element | null;
    stateBefore: string;
    urlBefore: string;
    dialogsBefore: Set<globalThis.Element>;
    timer: ReturnType<typeof setTimeout>;
  };
  const registry = (globalThis as { __scdpClickProbes?: Map<string, ProbeEntry> })
    .__scdpClickProbes;
  const entry = registry?.get(id);
  if (!entry) return null;
  registry!.delete(id);
  clearTimeout(entry.timer);
  try {
    if (entry.mo.takeRecords().length > 0) entry.mutated = true;
    entry.mo.disconnect();
  } catch {}
  let cur: globalThis.Element | null = document.activeElement ?? null;
  while (cur && cur.shadowRoot && cur.shadowRoot.activeElement) {
    cur = cur.shadowRoot.activeElement;
  }
  const readState = (node: Node): string => {
    if (!node || node.nodeType !== 1) return '';
    const e = node as HTMLElement & {
      value?: unknown;
      checked?: unknown;
      selectedIndex?: unknown;
      open?: unknown;
    };
    return JSON.stringify([
      typeof e.value === 'string' ? e.value : null,
      typeof e.checked === 'boolean' ? e.checked : null,
      typeof e.selectedIndex === 'number' ? e.selectedIndex : null,
      typeof e.open === 'boolean' ? e.open : null,
      e.getAttribute?.('aria-expanded') ?? null,
      e.getAttribute?.('aria-selected') ?? null,
      e.getAttribute?.('aria-pressed') ?? null,
      e.getAttribute?.('aria-checked') ?? null,
    ]);
  };
  const urlNow = typeof location === 'object' && location ? String(location.href ?? '') : '';
  let dialogOpened = false;
  try {
    const list = document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
    );
    for (let i = 0; i < list.length; i++) {
      const d = list[i]!;
      if (entry.dialogsBefore.has(d)) continue;
      const cs = getComputedStyle(d);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const rect = d.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        dialogOpened = true;
        break;
      }
    }
  } catch {}
  return {
    mutated: entry.mutated,
    stateChanged: !entry.el.isConnected || readState(entry.el) !== entry.stateBefore,
    focusChanged: cur !== entry.activeBefore,
    urlChanged: urlNow !== entry.urlBefore,
    dialogOpened,
  };
}

/** Runs in the isolated world so the page cannot observe or hook `fetch` or the abort registry. */
export async function pageFetch({
  id,
  url,
  init,
  responseType,
  maxBytes,
}: {
  id: string;
  url: string;
  init: Record<string, unknown>;
  responseType: string;
  maxBytes: number;
}): Promise<{
  url: string;
  status: number;
  statusText: string;
  ok: boolean;
  redirected: boolean;
  type: string;
  headers: Record<string, string>;
  body: unknown;
}> {
  const registry = ((
    globalThis as { __scdpFetches?: Map<string, AbortController> }
  ).__scdpFetches ??= new Map());
  const controller = new AbortController();
  registry.set(id, controller);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal } as RequestInit);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    if (reader)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          controller.abort();
          throw new Error(`Response body exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let body: unknown;
    if (responseType === 'base64') {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      body = btoa(binary);
    } else {
      const text = new TextDecoder().decode(bytes);
      body = responseType === 'json' ? JSON.parse(text) : text;
    }
    return {
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      redirected: response.redirected,
      type: response.type,
      headers: Object.fromEntries(response.headers),
      body,
    };
  } finally {
    registry.delete(id);
  }
}

export function abortPageFetch(id: string): boolean {
  const controller = (
    globalThis as { __scdpFetches?: Map<string, AbortController> }
  ).__scdpFetches?.get(id);
  controller?.abort();
  return !!controller;
}

/** Bounded frame-commit helper (background-tab and occluded-window safe). */
export function waitForFrameInPage(arg: {
  frames: number;
  rafTimeoutMs: number;
  hiddenDelayMs: number;
}): Promise<{
  readonly mode: 'raf' | 'hidden-timer' | 'raf-timeout';
  readonly frames: number;
  readonly visibilityState: string;
  readonly elapsedMs: number;
}> {
  return new Promise((resolve) => {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const vis =
      typeof document !== 'undefined' && typeof document.visibilityState === 'string'
        ? document.visibilityState
        : 'visible';
    if (vis !== 'visible' || typeof requestAnimationFrame !== 'function') {
      if (arg.hiddenDelayMs <= 0) {
        resolve({ mode: 'hidden-timer', frames: 0, visibilityState: vis, elapsedMs: 0 });
        return;
      }
      setTimeout(() => {
        resolve({
          mode: 'hidden-timer',
          frames: 0,
          visibilityState: vis,
          elapsedMs: Math.max(0, now() - started),
        });
      }, arg.hiddenDelayMs);
      return;
    }
    let done = false;
    let count = 0;
    let rafId = 0;
    const finish = (mode: 'raf' | 'raf-timeout') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (rafId && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(rafId);
        } catch {}
      }
      resolve({
        mode,
        frames: count,
        visibilityState: vis,
        elapsedMs: Math.max(0, now() - started),
      });
    };
    const timer = setTimeout(() => finish('raf-timeout'), arg.rafTimeoutMs);
    const tick = () => {
      if (done) return;
      rafId = 0;
      count++;
      if (count >= arg.frames) {
        finish('raf');
      } else {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  });
}

export interface ElementReadState {
  tag: string;
  visible: boolean;
  enabled: boolean;
  disabled: boolean;
  readonly: boolean;
  value?: string;
  checked?: boolean;
  selected?: boolean;
  selectedIndex?: number;
  selectedText?: string;
  href?: string;
  text: string;
}

/**
 * Reads structured control state, visibility, and bounded text from a resolved element inside an
 * isolated world without touching `globalThis`. Masks password input values as `'••••'`.
 */
export function readElementStateInPage(el: Node): ElementReadState | null {
  if (!el || el.nodeType !== 1 || !el.isConnected) return null;
  const node = el as HTMLElement & {
    type?: unknown;
    value?: unknown;
    checked?: unknown;
    selected?: unknown;
    selectedIndex?: unknown;
    options?: HTMLOptionsCollection;
    disabled?: unknown;
    readOnly?: unknown;
    href?: unknown;
  };
  const tag = String(node.tagName || '').toLowerCase();
  const visible = isElementVisible(node);
  const ariaDisabled = node.getAttribute?.('aria-disabled') === 'true';
  let fieldsetDisabled = false;
  if (typeof node.closest === 'function') {
    const fs = node.closest('fieldset[disabled]');
    if (fs) {
      const firstLegend = fs.querySelector('legend');
      fieldsetDisabled = !(firstLegend && firstLegend.contains(node));
    }
  }
  const disabled = Boolean(node.disabled === true || ariaDisabled || fieldsetDisabled);
  const readonly = Boolean(
    node.readOnly === true || node.getAttribute?.('aria-readonly') === 'true',
  );
  const out: ElementReadState = {
    tag,
    visible,
    enabled: !disabled,
    disabled,
    readonly,
    text: String(node.innerText ?? node.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500),
  };
  const inputType = typeof node.type === 'string' ? node.type.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    if (tag === 'input' && inputType === 'password') {
      const raw = typeof node.value === 'string' ? node.value : '';
      out.value = raw ? '••••' : '';
    } else if (typeof node.value === 'string') {
      out.value = node.value.slice(0, 1000);
    }
  }
  if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
    out.checked = Boolean(node.checked);
  } else {
    const ariaChecked = node.getAttribute?.('aria-checked');
    if (ariaChecked === 'true' || ariaChecked === 'false') out.checked = ariaChecked === 'true';
  }
  if (tag === 'option') {
    out.selected = Boolean(node.selected);
  } else {
    const ariaSelected = node.getAttribute?.('aria-selected');
    if (ariaSelected === 'true' || ariaSelected === 'false') out.selected = ariaSelected === 'true';
  }
  if (tag === 'select' && typeof node.selectedIndex === 'number') {
    out.selectedIndex = node.selectedIndex;
    const opt = node.options?.[node.selectedIndex];
    if (opt)
      out.selectedText = String(opt.text ?? '')
        .trim()
        .slice(0, 200);
  }
  if (typeof node.href === 'string' && node.href) {
    out.href = node.href.slice(0, 2000);
  } else {
    const rawHref = node.getAttribute?.('href');
    if (rawHref) out.href = rawHref.slice(0, 2000);
  }
  return out;
}
withBrowserHelpers(readElementStateInPage, [isElementVisible]);

export interface ElementValueCheck {
  connected: boolean;
  matches: boolean;
  isPassword: boolean;
  isProxy?: boolean;
  length: number;
  preview?: string;
}

export interface ElementValueCheckArg {
  expected: string;
  childTarget?: EditableChildTarget | null;
  includePreview?: boolean;
}

/**
 * Compares an element's (or its resolved editable child's) full string value against `expected`
 * without truncating or leaking password values.
 */
export function checkElementValueInPage(
  el: Node,
  arg: string | ElementValueCheckArg,
): ElementValueCheck {
  if (!el || el.nodeType !== 1 || !el.isConnected) {
    return { connected: false, matches: false, isPassword: false, length: 0 };
  }
  const expected = typeof arg === 'string' ? arg : arg.expected;
  const childTarget = typeof arg === 'string' ? undefined : arg.childTarget;
  const includePreview = typeof arg === 'string' ? true : arg.includePreview !== false;
  let target: (HTMLElement & { value?: unknown; type?: unknown }) | null = el as HTMLElement & {
    value?: unknown;
    type?: unknown;
  };
  if (childTarget && Array.isArray(childTarget.path) && childTarget.path.length > 0) {
    let cur: HTMLElement | undefined = el as HTMLElement;
    for (let i = 0; i < childTarget.path.length; i++) {
      const idx = childTarget.path[i]!;
      const kids = cur?.children;
      if (!kids || idx < 0 || idx >= kids.length) {
        return { connected: false, matches: false, isPassword: false, length: 0 };
      }
      cur = kids[idx] as HTMLElement | undefined;
    }
    if (
      !cur ||
      (cur.nodeType !== undefined && cur.nodeType !== 1) ||
      cur.isConnected === false ||
      (cur.tagName || '').toUpperCase() !== childTarget.tag ||
      (childTarget.id !== undefined && (cur.id || '') !== childTarget.id) ||
      (childTarget.name !== undefined && (cur.getAttribute?.('name') || '') !== childTarget.name)
    ) {
      return { connected: false, matches: false, isPassword: false, length: 0 };
    }
    target = cur as HTMLElement & { value?: unknown; type?: unknown };
  }
  if (typeof HTMLTextAreaElement !== 'undefined' && isProxyBufferTextarea(target)) {
    return { connected: true, matches: false, isPassword: false, isProxy: true, length: 0 };
  }
  const tag = String(target.tagName ?? '').toLowerCase();
  const isPassword = tag === 'input' && String(target.type ?? '').toLowerCase() === 'password';
  const actual = typeof target.value === 'string' ? target.value : String(target.textContent ?? '');
  return {
    connected: true,
    matches: actual === expected,
    isPassword,
    length: actual.length,
    ...(includePreview && !isPassword && actual.length <= 120 ? { preview: actual } : {}),
  };
}
withBrowserHelpers(checkElementValueInPage, [isProxyBufferTextarea]);

/**
 * Verifies that `el` is still the active editable focus target before inserting text, clearing,
 * or submitting. When `el` is a `contenteditable` host and `childAllowed` is false, allows focus
 * only on editable nodes belonging to that same editing host—rejecting nested `<input>`/`<textarea>`/
 * `<select>`/`<button>` controls, `contenteditable="false"` islands, and nested editing hosts.
 */
export function isEditableTargetFocusedInPage(el: HTMLElement, childAllowed: boolean): boolean {
  if (!el || el.isConnected === false) return false;
  const root = el.getRootNode?.() as Document | ShadowRoot | undefined;
  const active = (root?.activeElement ?? null) as HTMLElement | null;
  if (!active) return false;
  if (active === el) return true;
  if (!el.contains?.(active)) return false;
  if (childAllowed) return true;
  if (el.isContentEditable !== true) return false;
  const tag = String(active.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return false;
  if (active.isContentEditable !== true) return false;
  let cur: HTMLElement | null = active;
  while (cur && cur !== el) {
    if (cur.isContentEditable === false) return false;
    const attr =
      typeof cur.getAttribute === 'function'
        ? cur.getAttribute('contenteditable')
        : cur.contentEditable;
    if (typeof attr === 'string') {
      const lower = attr.toLowerCase();
      if (lower === 'false' || lower === '' || lower === 'true' || lower === 'plaintext-only') {
        return false;
      }
    }
    cur = cur.parentElement ?? null;
  }
  return cur === el;
}
