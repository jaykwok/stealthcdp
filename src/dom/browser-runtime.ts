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

export type EditablePrepOutcome =
  | {
      readonly ok: true;
      readonly mode: 'none' | 'dom' | 'shortcut';
      readonly hadSelection: boolean;
      readonly resolvedToChild: boolean;
    }
  | { readonly ok: false; readonly error: string };

export function prepareEditableElement(
  el: HTMLElement,
  opts: { op: 'fill' | 'type'; selectContent: boolean; strategy: 'auto' | 'dom' | 'shortcut' },
): EditablePrepOutcome {
  const { op, selectContent, strategy } = opts;
  const missingMsg =
    op === 'fill'
      ? 'fill() requires an input, textarea or contenteditable element'
      : 'type() requires an enabled editable element';
  if (el.nodeType !== undefined && el.nodeType !== 1) return { ok: false, error: missingMsg };
  if (
    el.matches(':disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    (el as HTMLInputElement).readOnly
  ) {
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
  const isDisabledOrReadOnly = (node: HTMLElement): boolean =>
    node.matches(':disabled') ||
    node.getAttribute('aria-disabled') === 'true' ||
    (node as HTMLInputElement).readOnly;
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
  const isProxyTextarea = (node: HTMLElement): boolean => {
    if (!(node instanceof HTMLTextAreaElement)) return false;
    if (
      node.getAttribute('role') === 'code' ||
      Boolean(node.closest?.('[role="code"], [role="application"]'))
    )
      return true;
    if (typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 12 || rect.height <= 12 || rect.right <= 0 || rect.bottom <= 0) return true;
    }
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
      const proxies = pool.filter((c) => isProxyTextarea(c));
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
  target.focus();
  if (!selectContent) {
    return { ok: true, mode: 'none', hadSelection: false, resolvedToChild };
  }
  const useShortcut =
    strategy === 'shortcut' ||
    (strategy === 'auto' && (target.isContentEditable || isProxyTextarea(target)));
  if (useShortcut) {
    return { ok: true, mode: 'shortcut', hadSelection: true, resolvedToChild };
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    target.select();
    return {
      ok: true,
      mode: 'dom',
      hadSelection: (target.value ?? '').length > 0,
      resolvedToChild,
    };
  }
  if (target.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return { ok: true, mode: 'dom', hadSelection: !range.collapsed, resolvedToChild };
  }
  return { ok: false, error: missingMsg };
}

export function readElementControlValue(el: HTMLElement): string | boolean | string[] | null {
  if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return null;
  if (el instanceof HTMLInputElement) {
    const t = (el.type || 'text').toLowerCase();
    if (t === 'password') return el.value ? '••••' : '';
    if (t === 'checkbox' || t === 'radio') return el.checked;
    return el.value;
  }
  if (el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLSelectElement) {
    return el.multiple ? Array.from(el.selectedOptions, (o) => o.value) : el.value;
  }
  const ariaChecked = el.getAttribute?.('aria-checked');
  if (ariaChecked !== null && ariaChecked !== undefined) return ariaChecked === 'true';
  if (el.isContentEditable) return (el.textContent ?? '').slice(0, 500);
  return null;
}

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

/**
 * Fast isolated-world pre-check: returns `true` only when the root subtree contains at least one
 * element that could legally host an author shadow root (custom element with `-` or one of the
 * HTML spec's attachShadow-eligible tags) without already exposing an open `.shadowRoot`.
 * Avoids sending `DOM.describeNode({ depth: -1, pierce: true })` on plain HTML pages!
 */
export function mayContainClosedShadowHost(root?: Element | Document): boolean {
  const scope = root ?? (typeof document !== 'undefined' ? document : null);
  if (!scope || typeof scope.querySelectorAll !== 'function') return false;
  const standardHosts = new Set([
    'article',
    'aside',
    'blockquote',
    'body',
    'div',
    'footer',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'main',
    'nav',
    'p',
    'section',
    'span',
  ]);
  if (scope.nodeType === 1) {
    const self = scope as Element;
    const selfTag = (self.tagName || '').toLowerCase();
    if (!self.shadowRoot && (selfTag.includes('-') || standardHosts.has(selfTag))) return true;
  }
  const elements = scope.querySelectorAll('*');
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    if (el.shadowRoot) continue;
    const tag = (el.tagName || '').toLowerCase();
    if (tag.includes('-') || standardHosts.has(tag)) return true;
  }
  return false;
}
