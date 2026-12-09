import type { BrowserClosedShadowLookup } from './closed-shadow.ts';

/**
 * @internal Single-source-of-truth browser-side pure functions serialized via `.toString()` into
 * Chromium isolated worlds.
 *
 * CRITICAL CONTRACT (enforced by `scripts/check-browser-runtime.ts` in `npm run check`):
 * Every exported function in this module MUST be 100% self-contained. Never reference module-scope
 * constants, imported helpers, or sibling functions from inside an exported function body — V8
 * evaluates `fn.toString()` in the browser's isolated world where Node/module bindings do not exist.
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
  const style = getComputedStyle(target);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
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

export function readElementControlValue(
  el: HTMLElement,
  childTarget?: EditableChildTarget | null,
): string | boolean | string[] | null {
  if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return null;
  let target: HTMLElement = el;
  if (childTarget && Array.isArray(childTarget.path) && childTarget.path.length > 0) {
    let cur: HTMLElement | undefined = el;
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
    target = cur;
  }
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
withBrowserHelpers(readElementControlValue, [isProxyBufferTextarea]);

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
