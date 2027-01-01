// Canonical row-scope semantics (spec §5.3, track K Task 8). This evaluator IS the specification: `compileScope` must
// produce SQL that selects exactly the rows for which `evalScope` is true (proven in Task 9). It is also used for
// explain and for workflow transition / start conditions, which may use operators outside the compilable subset.
//
// Base: json-logic-js. The comparison operators `==`, `!=`, `<`, `<=`, `>`, `>=` and `in` are replaced by the
// table's semantics (below) by rewriting the rule onto private operator names before `apply`, so the process-wide
// json-logic-js operator table keeps its stock operators for anybody else.
//
// Semantics of the overridden operators (two-valued; the SQL side uses `is not true` under negation to match):
// - normalization: a link value `{id, …}` (LinkRef or a linked-row object) is its id; a `Date` is an instant; a
//   string that is an ISO date/datetime compares as an instant (against a non-ISO string both compare as text); if
//   one side is a number the other must be a number or a numeric string and they compare numerically; UUID strings
//   compare case-insensitively; otherwise strict.
// - `==` with a *literal* `null` operand: true iff the other side is null/missing (SQL `is null`).
// - `==` otherwise: a null/missing operand never matches (so a member without `region` never matches
//   `row.region == actor.attributes.region`, Review Focus 1). `!=` is exactly `!(==)`.
// - `<`, `<=`, `>`, `>=` (also the 3-operand "between" form): a null/missing operand never matches; values that do
//   not normalize to the same kind (number / instant / string) never match.
// - `in: [needle, haystack]`: haystack must be an array (row multi_select, row.assignees, actor.roles, literal list,
//   actor multi_select attribute); true iff some element `==` needle; a null needle or non-array haystack is false.
//   (json-logic's substring form of `in` is deliberately not supported.)
import * as jsonLogic from 'json-logic-js';
import type { JsonLogic } from '@wb/types';
import type { Actor } from '../../../common/request-context';
import { PlatformError } from '../../../common/errors';
import { assertDerivedPlacement, assertNoRuleCalls, scopeRefs, type ScopeRefs } from './refs';

export interface ScopeRoot {
  /**
   * Row values by column key plus system fields. A link column's value may be its id, a `LinkRef` or the linked row
   * as an object `{id, <key>: value, …}` (needed for one-level traversal `row.<link>.<key>`).
   */
  row: Record<string, unknown> & { id: string; created_by: string | null; assignees: string[]; _status: Record<string, string | null> };
  /** `id` is null for non-user actors (workflow / inflow / system). */
  actor: {
    id: string | null;
    roles: string[];
    attributes: Record<string, unknown>;
    /** Derived lists per attribute key (`actor.reports.<key>` / `actor.team.<key>`); absent until resolved. */
    reports?: Record<string, string[]>;
    team?: Record<string, string[]>;
  };
}

/** The `actor` part of a ScopeRoot for a request actor. */
export const scopeActor = (actor: Actor): ScopeRoot['actor'] => ({
  id: actor.userId,
  roles: actor.roles,
  attributes: actor.attributes,
  ...(actor.derived ? { reports: actor.derived.reports, team: actor.derived.team } : {}),
});

/**
 * A scope that reads a derived list the actor was never resolved for is a caller bug, not an empty list (an empty list
 * would silently deny, or under a future change grant): `derived_list_unresolved`.
 */
export function assertDerivedResolved(refs: Pick<ScopeRefs, 'actorReports' | 'actorTeam'>, actor: { reports?: Record<string, unknown>; team?: Record<string, unknown> }): void {
  for (const k of refs.actorReports) if (!actor.reports || !Object.hasOwn(actor.reports, k)) throw new PlatformError('derived_list_unresolved', `actor.reports.${k} was not resolved for this actor`);
  for (const k of refs.actorTeam) if (!actor.team || !Object.hasOwn(actor.team, k)) throw new PlatformError('derived_list_unresolved', `actor.team.${k} was not resolved for this actor`);
}
const REFS = new WeakMap<object, ScopeRefs>();

const OP = { eq: '__wb_scope_eq', ne: '__wb_scope_ne', cmp: '__wb_scope_cmp', in: '__wb_scope_in' } as const;
const ORDERING = new Set(['<', '<=', '>', '>=']);
/** Operators whose later arguments are evaluated against element data (not the root): left untouched. */
const SCOPED = new Set(['filter', 'map', 'reduce', 'all', 'none', 'some']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/i;
const NUMERIC_RE = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

type Norm = { k: 'num'; v: number } | { k: 'time'; v: number } | { k: 'str'; v: string } | { k: 'bool'; v: boolean } | { k: 'other'; v: unknown };

function isNil(v: unknown): v is null | undefined {
  return v === null || v === undefined;
}

function unwrap(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && 'id' in v) return (v as { id: unknown }).id;
  return v;
}

/** Instant (epoch ms) of an ISO date / datetime string, else null. Date-only strings are UTC midnight. */
export function isoInstant(s: string): number | null {
  if (ISO_DATE_RE.test(s)) {
    const t = Date.parse(`${s}T00:00:00Z`);
    return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s ? null : t;
  }
  if (ISO_DATETIME_RE.test(s)) {
    const t = Date.parse(s.replace(' ', 'T'));
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export const isNumericString = (s: string): boolean => NUMERIC_RE.test(s);

function norm(raw: unknown): Norm {
  const v = unwrap(raw);
  if (typeof v === 'number') return { k: 'num', v };
  if (typeof v === 'bigint') return { k: 'num', v: Number(v) };
  if (typeof v === 'boolean') return { k: 'bool', v };
  if (v instanceof Date) return { k: 'time', v: v.getTime() };
  if (typeof v === 'string') {
    const t = isoInstant(v);
    if (t !== null) return { k: 'time', v: t };
    return { k: 'str', v: UUID_RE.test(v) ? v.toLowerCase() : v };
  }
  return { k: 'other', v };
}

/** Brings a pair to one comparable kind, or null when they are not comparable. */
function pair(a: unknown, b: unknown): [Norm, Norm] | null {
  let x = norm(a);
  let y = norm(b);
  if (x.k === 'num' && y.k === 'str' && isNumericString(y.v)) y = { k: 'num', v: Number(y.v) };
  else if (y.k === 'num' && x.k === 'str' && isNumericString(x.v)) x = { k: 'num', v: Number(x.v) };
  if (x.k !== y.k) {
    // An ISO-looking string against a plain string (a text column): compare as text, as SQL does.
    const ra = unwrap(a);
    const rb = unwrap(b);
    const textual = (n: Norm) => n.k === 'time' || n.k === 'str';
    if (typeof ra === 'string' && typeof rb === 'string' && textual(x) && textual(y)) return [{ k: 'str', v: ra }, { k: 'str', v: rb }];
    return null;
  }
  if (x.k === 'num' && (Number.isNaN(x.v) || Number.isNaN(y.v as number))) return null;
  return [x, y];
}

function equal(a: unknown, b: unknown): boolean {
  if (isNil(a) || isNil(b)) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
  }
  const p = pair(a, b);
  if (!p) return false;
  const [x, y] = p;
  return x.k === 'other' ? Object.is(x.v, y.v) : x.v === y.v;
}

function compare(op: string, a: unknown, b: unknown): boolean {
  if (isNil(a) || isNil(b) || Array.isArray(a) || Array.isArray(b)) return false;
  const p = pair(a, b);
  if (!p || p[0].k === 'other' || p[0].k === 'bool') return false;
  const x = p[0].v as number | string;
  const y = p[1].v as number | string;
  switch (op) {
    case '<':
      return x < y;
    case '<=':
      return x <= y;
    case '>':
      return x > y;
    default:
      return x >= y;
  }
}

function eqOp(a: unknown, b: unknown, aNullLit: boolean, bNullLit: boolean): boolean {
  if (aNullLit || bNullLit) return aNullLit ? isNil(unwrap(b)) : isNil(unwrap(a));
  return equal(a, b);
}

jsonLogic.add_operation(OP.eq, eqOp);
jsonLogic.add_operation(OP.ne, (a: unknown, b: unknown, an: boolean, bn: boolean) => !eqOp(a, b, an, bn));
jsonLogic.add_operation(OP.cmp, (op: string, ...xs: unknown[]) => {
  for (let i = 0; i + 1 < xs.length; i++) if (!compare(op, xs[i], xs[i + 1])) return false;
  return xs.length >= 2;
});
jsonLogic.add_operation(OP.in, (needle: unknown, haystack: unknown) => {
  // An array needle is an overlap test. Only `row.assignees` produces one in a compilable scope; the SQL compiler refuses any other
  // array needle, so a transition / start condition may overlap lists the compiler would not.
  if (Array.isArray(needle)) return Array.isArray(haystack) && needle.some((n) => haystack.some((h) => equal(n, h))); // overlap (row.assignees)
  if (isNil(unwrap(needle)) || !Array.isArray(haystack)) return false;
  return haystack.some((h) => equal(needle, h));
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const args = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

/** Rewrites the table's operators onto the private ones (pure; returns a new rule). */
function rewrite(logic: unknown): unknown {
  if (Array.isArray(logic)) return logic.map(rewrite);
  if (!isObj(logic) || Object.keys(logic).length !== 1) return logic;
  const [op] = Object.keys(logic);
  const xs = args(logic[op]);
  if (op === 'var') return logic;
  if (SCOPED.has(op)) return { [op]: [rewrite(xs[0]), ...xs.slice(1)] };
  if (op === '==' || op === '!=') {
    const [a, b] = xs;
    return { [op === '==' ? OP.eq : OP.ne]: [rewrite(a), rewrite(b), a === null, b === null] };
  }
  if (ORDERING.has(op)) return { [OP.cmp]: [op, ...xs.map(rewrite)] };
  if (op === 'in') return { [OP.in]: xs.map(rewrite) };
  return { [op]: xs.map(rewrite) };
}

/** The canonical semantics: null / true scope = all rows, false = none. */
export function evalScope(logic: JsonLogic | null, root: ScopeRoot): boolean {
  if (logic === null || logic === true) return true;
  if (logic === false) return false;
  assertDerivedPlacement(logic);
  if (typeof logic === 'object') {
    let refs = REFS.get(logic);
    if (!refs) REFS.set(logic, (refs = scopeRefs(logic)));
    if (refs.actorReports.length > 0 || refs.actorTeam.length > 0) assertDerivedResolved(refs, root.actor);
  }
  assertNoRuleCalls(logic); // explicit 422, not whatever json-logic-js does with an operator it does not know
  return jsonLogic.truthy(jsonLogic.apply(rewrite(logic) as jsonLogic.RulesLogic<jsonLogic.AdditionalOperation>, root));
}
