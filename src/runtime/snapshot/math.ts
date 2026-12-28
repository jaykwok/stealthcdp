import { normalizeText } from '../../utils.ts';
import { isHiddenIgnored, type AXNode } from './ax-utils.ts';

export const MATH_ROOT_ROLES = new Set(['MathMLMath', 'math']);

const MAX_FOLDED_TEXT = 300;

export function tightenDelimiters(text: string): string {
  return text
    .replace(/([A-Za-z0-9\])])\s+\(/g, '$1(')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s+([,.;:!?])/g, '$1');
}

export function foldMathText(root: AXNode, byId: ReadonlyMap<string, AXNode>): string {
  const normalizeMath = (s: string) =>
    normalizeText(s.replace(/[\u{1D400}-\u{1D7FF}]/gu, (ch) => ch.normalize('NFKC')));
  const direct = tightenDelimiters(normalizeMath(String(root.name?.value ?? '')));
  if (direct) {
    return direct.length > MAX_FOLDED_TEXT
      ? `${direct.slice(0, MAX_FOLDED_TEXT - 1).trimEnd()}…`
      : direct;
  }
  const seen = new Set<string>();
  const wrapCompound = (s: string) =>
    s.length > 1 && /[\s+\-*/=^_]/.test(s) && !(s.startsWith('(') && s.endsWith(')'))
      ? `(${s})`
      : s;
  const render = (cur: AXNode, depth: number): string => {
    if (depth > 32 || seen.has(cur.nodeId) || (cur.ignored && isHiddenIgnored(cur))) return '';
    seen.add(cur.nodeId);
    const role = String(cur.role?.value ?? '');
    if (!cur.ignored && role === 'StaticText') {
      return normalizeMath(String(cur.name?.value ?? ''));
    }
    const childNodes = (cur.childIds ?? [])
      .map((id) => byId.get(id))
      .filter((c): c is AXNode => Boolean(c) && !(c!.ignored && isHiddenIgnored(c!)));
    const childTexts = childNodes.map((c) => render(c, depth + 1)).filter(Boolean);
    if (!childTexts.length) return '';
    if (role === 'MathMLSup' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}^${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSub' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}_${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSubSup' && childTexts.length === 3) {
      return `${wrapCompound(childTexts[0]!)}_${wrapCompound(childTexts[1]!)}^${wrapCompound(childTexts[2]!)}`;
    }
    if (role === 'MathMLFraction' && childTexts.length === 2) {
      return `${wrapCompound(childTexts[0]!)}/${wrapCompound(childTexts[1]!)}`;
    }
    if (role === 'MathMLSquareRoot') {
      return `sqrt(${tightenDelimiters(childTexts.join(' '))})`;
    }
    if (role === 'MathMLRoot' && childTexts.length === 2) {
      return `root(${childTexts[1]!}, ${childTexts[0]!})`;
    }
    return tightenDelimiters(normalizeText(childTexts.join(' ')));
  };
  const joined = tightenDelimiters(normalizeText(render(root, 0)));
  return joined.length > MAX_FOLDED_TEXT
    ? `${joined.slice(0, MAX_FOLDED_TEXT - 1).trimEnd()}…`
    : joined;
}
