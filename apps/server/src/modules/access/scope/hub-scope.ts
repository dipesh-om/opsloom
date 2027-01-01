// SP-CB-06: the hub scope of a transition is a narrow, fail-closed rule. Only comparisons that are false when a side is missing may be used
// (never a negation, `if` or `missing`), and a rule that reads a value the root does not hold (an unset attribute, an empty column) is refused.
import type { JsonLogic } from '@wb/types';
import { evalScope, type ScopeRoot } from './evaluate';

export const HUB_SCOPE_OPS: ReadonlySet<string> = new Set(['and', 'or', '==', '===', 'in', '<', '<=', '>', '>=', 'var']);
export const HUB_SCOPE_MESSAGE = `A hub scope may only use ${[...HUB_SCOPE_OPS].filter((o) => o !== 'var').join(', ')} and variables: a negation would let a missing value through.`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The path of a `{"var": …}` node, else null. */
const varPath = (node: Record<string, unknown>): string | null => {
  const v = node.var;
  const p = Array.isArray(v) ? v[0] : v;
  return typeof p === 'string' ? p : null;
};

/** The operators used by a rule that a hub scope may not use (first-seen order, de-duplicated). */
export function hubScopeBadOps(rule: JsonLogic | null): string[] {
  const bad = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObj(node)) return;
    for (const [op, args] of Object.entries(node)) {
      if (!HUB_SCOPE_OPS.has(op)) bad.add(op);
      if (op === 'var') {
        if (varPath({ var: args }) === null) bad.add('var (a computed path)'); // a path built at run time would skip the missing-value check
        continue; // a default is a literal here
      }
      walk(args);
    }
  };
  walk(rule);
  return [...bad];
}

/** Every `{"var": path}` path of a rule, de-duplicated. */
export function hubScopeVarPaths(rule: JsonLogic | null): string[] {
  const paths = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObj(node)) return;
    if ('var' in node) {
      const p = varPath(node);
      if (p !== null) paths.add(p);
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(rule);
  return [...paths];
}

const read = (root: unknown, path: string): unknown => {
  let cur: unknown = root;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
};

/** A hub scope holds only when it uses allowed operators and every variable it reads has a value (not null, not undefined, not an empty string). */
export function evalHubScope(rule: JsonLogic | null, root: ScopeRoot): boolean {
  if (rule === null) return true;
  if (hubScopeBadOps(rule).length > 0) return false;
  for (const p of hubScopeVarPaths(rule)) {
    const v = read(root, p);
    if (v === null || v === undefined || v === '') return false;
  }
  return evalScope(rule, root);
}
