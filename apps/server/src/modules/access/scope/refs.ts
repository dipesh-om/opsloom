import type { JsonLogic } from '@wb/types';
import { PlatformError } from '../../../common/errors';

/** What a JSONLogic rule (scope, condition, start condition) refers to. */
export interface ScopeRefs {
  /** `row.<…>` variable paths as written (e.g. `row.region`). */
  rowVars: string[];
  /** Attribute keys read through `actor.attributes.<key>[.…]` (and through a derived list, which reads the same attribute). */
  actorAttributes: string[];
  /** Role keys tested as `{"in": ["<key>", {"var": "actor.roles"}]}`. */
  roles: string[];
  /** Keys read through `actor.reports.<key>` (the actor's active direct reports). */
  actorReports: string[];
  /** Keys read through `actor.team.<key>` (the actor's active transitive reports). */
  actorTeam: string[];
}

const ATTR_PREFIX = 'actor.attributes.';
const REPORTS_PREFIX = 'actor.reports.';
const TEAM_PREFIX = 'actor.team.';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The path of a `{"var": …}` node (`"a.b"`, `["a.b", default]`), else null. */
function varPath(node: unknown): string | null {
  if (!isObj(node) || Object.keys(node).length !== 1 || !('var' in node)) return null;
  const v = node.var;
  const p = Array.isArray(v) ? v[0] : v;
  return typeof p === 'string' ? p : null;
}

/**
 * Walks every `{"var": …}` of a rule (spec §5.3; shared by attribute-delete checks, Task 8's `validateScope` and the
 * workflow-access checks). Pure; results are de-duplicated in first-seen order. `null` / booleans refer to nothing.
 */
export function scopeRefs(logic: JsonLogic | null): ScopeRefs {
  const rowVars = new Set<string>();
  const attrs = new Set<string>();
  const roles = new Set<string>();
  const reports = new Set<string>();
  const team = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isObj(node)) return;
    const path = varPath(node);
    if (path !== null) {
      if (path.startsWith('row.')) rowVars.add(path);
      else if (path.startsWith(REPORTS_PREFIX) || path.startsWith(TEAM_PREFIX)) {
        const reportsPath = path.startsWith(REPORTS_PREFIX);
        const key = path.slice((reportsPath ? REPORTS_PREFIX : TEAM_PREFIX).length).split('.')[0];
        if (key) {
          (reportsPath ? reports : team).add(key);
          attrs.add(key); // reading a list reads the attribute: unknown-attribute, in-use and type-change checks all follow
        }
      } else if (path.startsWith(ATTR_PREFIX)) {
        const key = path.slice(ATTR_PREFIX.length).split('.')[0];
        if (key) attrs.add(key);
      }
      walk(node.var); // a default may itself be a rule
      return;
    }
    for (const [op, args] of Object.entries(node)) {
      if (op === 'in' && Array.isArray(args) && typeof args[0] === 'string' && varPath(args[1]) === 'actor.roles') roles.add(args[0]);
      walk(args);
    }
  };
  walk(logic);
  return { rowVars: [...rowVars], actorAttributes: [...attrs], roles: [...roles], actorReports: [...reports], actorTeam: [...team] };
}

/** The derived list a `{"var": …}` path names (`actor.reports.<key>` / `actor.team.<key>`), else null. */
function derivedVar(node: unknown): { list: 'reports' | 'team'; key: string } | null {
  const p = varPath(node);
  if (p === null) return null;
  for (const [prefix, list] of [[REPORTS_PREFIX, 'reports'], [TEAM_PREFIX, 'team']] as const) {
    if (p.startsWith(prefix)) return { list, key: p.slice(prefix.length).split('.')[0] };
    if (p === prefix.slice(0, -1)) return { list, key: '' }; // `actor.team` / `actor.reports` as a whole: every list at once
  }
  if (p === 'actor') return { list: 'team', key: '' }; // the whole actor object holds the lists too
  return null;
}

const COMPUTED_VAR = 'a variable path in an access condition must be a literal string, not computed';
const DERIVED_ONLY_GRANTS = 'derived actor lists can only grant: use them as the haystack of "in", at the top of the scope or under and / or';

/**
 * Derived actor lists may only widen access (design ce-a5-reports-lookup.md §3): a list can be empty or truncated, which
 * under negation would turn a smaller list into MORE access. So `{"in": [needle, actor.reports.<k> | actor.team.<k>]}`
 * is legal only as the scope root or a direct operand of `and` / `or`, recursively through those only (the branches of an
 * `if` follow the `if`'s own position, its conditions never grant). Anywhere else, or with `grantOnly` false (a
 * restriction / deny context), is `scope_not_compilable`. Pure.
 */
export function assertDerivedPlacement(logic: unknown, grantOnly = true): void {
  const visit = (node: unknown, grant: boolean): void => {
    if (Array.isArray(node)) {
      for (const x of node) visit(x, false);
      return;
    }
    if (!isObj(node)) return;
    if (derivedVar(node)) throw new PlatformError('scope_not_compilable', DERIVED_ONLY_GRANTS);
    if ('var' in node && Object.keys(node).length === 1) {
      // a path that is computed ({"var": {"cat": …}}) could name a derived list where no scan can see it: never allowed
      const first = Array.isArray(node.var) ? node.var[0] : node.var;
      if (typeof first !== 'string' && typeof first !== 'number') throw new PlatformError('scope_not_compilable', COMPUTED_VAR);
      return visit(node.var, false);
    }
    for (const [op, raw] of Object.entries(node)) {
      const xs = Array.isArray(raw) ? raw : [raw];
      if (op === 'in' && xs.length === 2 && derivedVar(xs[1])) {
        if (!grant) throw new PlatformError('scope_not_compilable', DERIVED_ONLY_GRANTS);
        visit(xs[0], false);
      } else if (op === 'and' || op === 'or') xs.forEach((x) => visit(x, grant));
      else if (op === 'if') {
        // [cond, then, cond, then, …, else]: values sit at odd positions and a trailing else; conditions never grant
        xs.forEach((x, i) => visit(x, grant && (i % 2 === 1 || i === xs.length - 1)));
      }
      else xs.forEach((x) => visit(x, false));
    }
  };
  visit(logic, grantOnly);
}

/**
 * The first rule operator (`rule` or `param`, Track R) anywhere in a JSONLogic condition, nested in any argument, list or `var`
 * default; null when there is none. Access conditions and scopes are evaluated and compiled by the access module's own
 * evaluator, which has no rules: a rule call there would never run, so it is refused where a condition is saved. Pure.
 */
export function findRuleCall(logic: unknown): 'rule' | 'param' | null {
  const stack: unknown[] = [logic];
  let guard = 0;
  while (stack.length > 0) {
    if (guard++ >= 1_000_000) throw new PlatformError('invalid_definition', 'The condition is too large to check');
    const node = stack.pop();
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (!isObj(node)) continue;
    const keys = Object.keys(node);
    if (keys.length === 1 && (keys[0] === 'rule' || keys[0] === 'param')) return keys[0];
    for (const k of keys) stack.push(node[k]);
  }
  return null;
}

/** The message of the refusal (422 `invalid_definition`). */
export const RULE_IN_ACCESS_MESSAGE = 'Access conditions cannot call rules';

/** 422 `invalid_definition` "Access conditions cannot call rules" for a `rule` (or `param`) anywhere in the condition, however deeply nested (Track R Task 56). */
export function assertNoRuleCalls(logic: unknown): void {
  const found = findRuleCall(logic);
  if (found !== null) throw new PlatformError('invalid_definition', RULE_IN_ACCESS_MESSAGE, { operator: found });
}
