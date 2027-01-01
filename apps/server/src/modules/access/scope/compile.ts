// compileScope: JSONLogic row scope → parameterized SQL predicate over a generated table (spec §5.3, track K Task 8,
// conventions C14). The SQL must select exactly the rows `evalScope` (evaluate.ts, the specification) accepts.
//
// Conventions:
// - the generated table is aliased "r"; columns are qualified ("r"."c_<uuid>", "r"."id", "r"."created_by");
// - identifiers come only from TableMeta physical names, double-quote quoted; values are always parameters
//   ($1…$n local to the predicate, literals cast by column type); embed only via `predicateSql` (it renumbers);
// - actor values are `ActorParam` markers until `bindActor`, which also folds nodes whose actor value is missing
//   (`==` → false, `!=` → true, ordering / `in` → false) and pure-actor nodes (`in: ['approver', actor.roles]`);
// - a predicate may evaluate to NULL for a row, which WHERE treats as false (= the evaluator). `!` compiles to
//   `(…) is not true`, so three-valued logic never leaks through negation; wrap a predicate the same way if you
//   negate it yourself;
// - one level of link traversal is a correlated subquery on the linked table aliased "l".
import { tableRefSql } from '../../tables/ddl/physical';
import type { AttributeDefinitionDTO, ColumnDTO, ColumnType, JsonLogic, SqlPredicate, TableMeta } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { Actor } from '../../../common/request-context';
import { evalScope, isNumericString, isoInstant, scopeActor, type ScopeRoot } from './evaluate';
import { assertDerivedPlacement, assertNoRuleCalls } from './refs';

/** Brand checked by `predicateSql` (src/common/access/predicate.ts) to refuse unbound predicates. */
export const ACTOR_PARAM_BRAND = Symbol.for('wb.access.actorParam');

/**
 * A marker in `SqlPredicate.params` for an actor value, replaced by `bindActor`. `path` is `id`, `roles` or
 * `attributes.<key>`; `test` is set for a pure-actor boolean node (bound to its evaluated truth value). Markers inside
 * compiled predicates also carry the SQL type they are compared with (`target`, private so it stays out of equality
 * and serialization), so plain substitution of a copied predicate coerces exactly like the planned path.
 */
export class ActorParam {
  readonly #target: Target | undefined;
  constructor(
    readonly path: string,
    readonly test?: JsonLogic,
    target?: Target,
  ) {
    this.#target = target;
  }
  get target(): Target | undefined {
    return this.#target;
  }
  get [ACTOR_PARAM_BRAND](): true {
    return true;
  }
}

type SqlType = 'text' | 'numeric' | 'date' | 'timestamptz' | 'boolean' | 'uuid' | 'text[]';
/** `table` (uuid targets only) is the table whose row ids the compared column holds, when known. */
export type Target = { scalar: SqlType; table?: string; member?: true } | { array: SqlType; table?: string };

const SQL_TYPE: Record<ColumnType, SqlType | null> = {
  text: 'text',
  long_text: 'text',
  email: 'text',
  url: 'text',
  phone: 'text',
  single_select: 'text',
  status: 'text',
  number: 'numeric',
  currency: 'numeric',
  auto_number: 'numeric',
  code_sequence: 'text',
  date: 'date',
  datetime: 'timestamptz',
  created_at: 'timestamptz',
  updated_at: 'timestamptz',
  checkbox: 'boolean',
  member: 'uuid',
  created_by: 'uuid',
  updated_by: 'uuid',
  link: 'uuid',
  multi_select: 'text[]',
  file: null,
  photo_checklist: null,
  location: null,
  sensitive: null,
};
const ORDERABLE = new Set<SqlType>(['text', 'numeric', 'date', 'timestamptz']);
/** System columns that exist on every generated table (spec §2.4), used when TableMeta does not list them. */
const SYSTEM_FALLBACK: Record<string, ColumnType | 'id'> = {
  id: 'id',
  row_no: 'auto_number',
  created_at: 'created_at',
  created_by: 'created_by',
  updated_at: 'updated_at',
  updated_by: 'updated_by',
};

/** The target a scalar column offers an actor value; `member` marks columns that hold user ids (`member`, `created_by`, `updated_by`). */
const MEMBER_COLUMNS: ReadonlySet<string> = new Set(['member', 'created_by', 'updated_by']);
const scalarTarget = (c: { type: SqlType; refTable?: string; colType: string }): Target => ({
  scalar: c.type,
  table: c.refTable,
  ...(MEMBER_COLUMNS.has(c.colType) ? { member: true as const } : {}),
});

type Part = string | { lit: unknown; cast?: string } | { actor: ActorParam; target: Target };

interface ColRef {
  sql: string;
  type: SqlType;
  colType: ColumnType | 'id';
  name: string; // "row.region" for messages
  refTable?: string; // uuid columns: the table whose row ids the column holds (link target, or the table of a system `id`)
  link?: { on: string; meta: TableMeta }; // `select 1 from "data_…"."t_…" "l" where "l"."id" = "r"."c_<link>"`
}

type Operand =
  | { k: 'col'; ref: ColRef }
  | { k: 'lit'; v: unknown }
  | { k: 'list'; v: unknown[] }
  | { k: 'actor'; p: ActorParam }
  | { k: 'assignees' };

type Node =
  | { k: 'const'; v: boolean }
  | { k: 'and' | 'or'; xs: Node[] }
  | { k: 'not' | 'is'; x: Node }
  | { k: 'leaf'; parts: Part[]; bound?: Part[]; onActorNull?: boolean; link?: { on: string; meta: TableMeta; nullResult: boolean } }
  | { k: 'actorTest'; p: ActorParam };

interface Uses {
  attrs: { key: string; target: Target | null; where: string }[];
  /** `actor.reports.<key>` / `actor.team.<key>` reads: the key must be a defined `member` attribute. */
  derived: { list: 'reports' | 'team'; key: string; where: string }[];
  lits: { value: unknown; type: SqlType; where: string }[];
}

const fail = (message: string): never => {
  throw new PlatformError('scope_not_compilable', message);
};
const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const show = (v: unknown) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const args = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const isScalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

class Compiler {
  readonly uses: Uses = { attrs: [], derived: [], lits: [] };

  constructor(
    private readonly table: TableMeta,
    private readonly links: Map<string, TableMeta> | undefined,
  ) {}

  // ---------------------------------------------------------------- boolean positions

  bool(x: unknown): Node {
    if (x === true || x === false) return { k: 'const', v: x };
    if (!isObj(x) || Object.keys(x).length !== 1) return fail(`${show(x)} is not a boolean condition`);
    const [op] = Object.keys(x);
    const xs = args(x[op]);
    switch (op) {
      case 'and':
      case 'or':
        // json-logic: an empty and/or yields undefined → falsy
        return xs.length === 0 ? { k: 'const', v: false } : { k: op, xs: xs.map((c) => this.bool(c)) };
      case '!':
      case '!!':
        if (xs.length !== 1) fail(`operator ${op} takes one operand`);
        return { k: op === '!' ? 'not' : 'is', x: this.bool(xs[0]) };
      case '==':
      case '!=':
        if (xs.length !== 2) fail(`operator ${op} needs two operands: ${show(x)}`);
        return this.equality(op, x, xs[0], xs[1]);
      case '<':
      case '<=':
      case '>':
      case '>=':
        if (xs.length === 2) return this.ordering(op, x, xs[0], xs[1]);
        if (xs.length === 3) return { k: 'and', xs: [this.ordering(op, x, xs[0], xs[1]), this.ordering(op, x, xs[1], xs[2])] };
        return fail(`operator ${op} needs two or three operands: ${show(x)}`);
      case 'in':
        if (xs.length !== 2) fail(`operator in needs two operands: ${show(x)}`);
        return this.inNode(x, xs[0], xs[1]);
      case 'var': {
        const o = this.operand(x);
        if (o.k === 'actor') return this.actorTest(x, o.p);
        if (o.k === 'col' && o.ref.type === 'boolean') return this.leaf([o.ref.sql, ' is true'], o.ref, false);
        return fail(`${show(x)} is not a boolean (only checkbox columns can stand alone)`);
      }
      default:
        return fail(`operator ${op} is not compilable`);
    }
  }

  // ---------------------------------------------------------------- operands

  operand(x: unknown): Operand {
    if (isScalar(x)) return { k: 'lit', v: x };
    if (Array.isArray(x)) {
      if (!x.every(isScalar)) fail(`a literal list may only hold literal values: ${show(x)}`);
      return { k: 'list', v: x };
    }
    if (!isObj(x) || Object.keys(x).length !== 1) return fail(`${show(x)} is not a compilable operand`);
    const [op] = Object.keys(x);
    if (op !== 'var') return fail(`operator ${op} is not compilable`);
    const va = args(x.var);
    if (va.length > 1) fail(`var with a default is not compilable: ${show(x)}`);
    const path = va[0];
    if (typeof path !== 'string' || path === '') return fail(`var ${show(path)} is not compilable`);
    if (path.startsWith('row.')) return this.rowVar(path);
    if (path === 'actor.id' || path === 'actor.roles') {
      const p = new ActorParam(path.slice('actor.'.length));
      return { k: 'actor', p };
    }
    const m = /^actor\.attributes\.([^.]+)$/.exec(path);
    if (m) return { k: 'actor', p: new ActorParam(`attributes.${m[1]}`) };
    const d = /^actor\.(reports|team)\.([^.]+)$/.exec(path);
    if (d) return { k: 'actor', p: new ActorParam(`${d[1]}.${d[2]}`) };
    if (path.startsWith('actor')) return fail(`unknown actor variable ${path} (use actor.id, actor.roles, actor.attributes.<key>, actor.reports.<key> or actor.team.<key>)`);
    return fail(`unknown variable ${path} (use row.<key> or actor.<…>)`);
  }

  private rowVar(path: string): Operand {
    const parts = path.slice('row.'.length).split('.');
    if (parts.some((p) => p === '')) fail(`unknown column ${path}`);
    if (parts.length === 1 && parts[0] === 'assignees') return { k: 'assignees' };
    if (parts[0] === '_status') {
      if (parts.length !== 2) fail(`${path}: use row._status.<status column key>`);
      const c = this.column(this.table, parts[1], path);
      if (c.colType !== 'status') fail(`${path}: ${parts[1]} is not a status column`);
      return { k: 'col', ref: c };
    }
    if (parts.length === 1) {
      const c = this.column(this.table, parts[0], path);
      if (c.colType === 'status') fail(`${path} is a status column: use row._status.${parts[0]}`);
      return { k: 'col', ref: c };
    }
    const link = this.column(this.table, parts[0], `row.${parts[0]}`);
    if (link.colType !== 'link') fail(`${path}: row.${parts[0]} is not a link column`);
    const status = parts[1] === '_status'; // row.<link>._status.<status column key>: the linked row's status, one hop like any linked column
    if (parts.length > (status ? 3 : 2)) fail(`${path}: link traversal is limited to one level (row.<link>.<key>)`);
    const linked = this.linkedMeta(parts[0], `row.${parts[0]}`);
    if (parts[1] === 'assignees') fail(`${path}: assignees of a linked row are not compilable`);
    if (status && parts.length !== 3) fail(`${path}: use row.<link>._status.<status column key>`);
    const inner = this.column(linked, status ? parts[2] : parts[1], path, '"l"');
    if (status && inner.colType !== 'status') fail(`${path}: ${parts[2]} is not a status column`);
    // the table and its guard are built at render time (`render`, leaf): the guard is ANDed at the predicate's top level
    return { k: 'col', ref: { ...inner, link: { on: link.sql, meta: linked } } };
  }

  private linkedMeta(key: string, name: string): TableMeta {
    const col = this.table.columnsByKey.get(key)!;
    const byKey = this.links?.get(key);
    const meta = byKey ?? [...(this.links?.values() ?? [])].find((m) => m.table.id === col.linkTableId);
    if (!meta) return fail(`link ${name} needs its linked table (links not loaded)`);
    if (meta.table.id !== col.linkTableId || meta.table.workspaceId !== this.table.table.workspaceId) {
      fail(`link ${name}: the supplied links entry is not the linked table`);
    }
    return meta;
  }

  private column(meta: TableMeta, key: string, name: string, alias = '"r"'): ColRef {
    const c: (ColumnDTO & { physicalName: string }) | undefined = meta.columnsByKey.get(key);
    if (c && !c.deletedAt) {
      if (c.type === 'file' || c.type === 'photo_checklist' || c.type === 'location') fail(`${name}: ${c.type === 'file' ? 'file' : c.type === 'location' ? 'location' : 'photo checklist'} columns are not compilable`);
      const ref: ColRef = { sql: `${alias}.${q(c.physicalName)}`, type: SQL_TYPE[c.type]!, colType: c.type, name };
      if (c.type === 'link' && c.linkTableId) ref.refTable = c.linkTableId;
      return ref;
    }
    const sys = Object.hasOwn(SYSTEM_FALLBACK, key) ? SYSTEM_FALLBACK[key] : undefined;
    if (!c && sys) {
      const ref: ColRef = { sql: `${alias}.${q(key)}`, type: sys === 'id' ? 'uuid' : SQL_TYPE[sys]!, colType: sys, name };
      if (sys === 'id') ref.refTable = meta.table.id;
      return ref;
    }
    return fail(`unknown column ${name}`);
  }

  // ---------------------------------------------------------------- comparison nodes

  private leaf(parts: Part[], ref: ColRef | null, nullResult: boolean, extra: { bound?: Part[]; onActorNull?: boolean } = {}): Node {
    const n: Node = { k: 'leaf', parts, ...extra };
    if (ref?.link) n.link = { on: ref.link.on, meta: ref.link.meta, nullResult };
    return n;
  }

  private lit(v: unknown, type: SqlType, where: string): Part {
    this.uses.lits.push({ value: v, type, where });
    return { lit: v, cast: type };
  }

  private actorPart(p: ActorParam, target: Target, where: string): Part {
    const d = derivedPath(p.path);
    if (d) this.uses.derived.push({ ...d, where });
    if (p.path.startsWith('attributes.')) this.uses.attrs.push({ key: p.path.slice('attributes.'.length), target, where });
    return { actor: new ActorParam(p.path, undefined, target), target };
  }

  /** A node without row references: literal-only folds now, anything with an actor value binds later. */
  private rowless(node: unknown, ops: Operand[]): Node {
    const actors = ops.filter((o): o is Extract<Operand, { k: 'actor' }> => o.k === 'actor');
    if (actors.length === 0) return { k: 'const', v: evalScope(node as JsonLogic, EMPTY_ROOT) };
    return this.actorTest(node, actors[0].p);
  }

  private actorTest(node: unknown, first: ActorParam): Node {
    this.collectAttrs(node);
    return { k: 'actorTest', p: new ActorParam(first.path, node as JsonLogic) };
  }

  private collectAttrs(node: unknown): void {
    if (Array.isArray(node)) node.forEach((n) => this.collectAttrs(n));
    else if (isObj(node)) {
      for (const [op, v] of Object.entries(node)) {
        const p = op === 'var' ? args(v)[0] : undefined;
        const m = typeof p === 'string' ? /^actor\.attributes\.([^.]+)$/.exec(p) : null;
        if (m) this.uses.attrs.push({ key: m[1], target: null, where: p as string });
        else this.collectAttrs(v);
      }
    }
  }

  private equality(op: '==' | '!=', node: unknown, x: unknown, y: unknown): Node {
    let a = this.operand(x);
    let b = this.operand(y);
    if (a.k === 'assignees' || b.k === 'assignees') fail(`row.assignees can only be used with in: ${show(node)}`);
    if (a.k !== 'col' && b.k === 'col') [a, b] = [b, a];
    if (a.k !== 'col') return this.rowless(node, [a, b]);
    const c = a.ref;
    const eq = op === '==';
    if (b.k === 'lit' && b.v === null) return this.leaf([c.sql, eq ? ' is null' : ' is not null'], c, eq);
    if (c.type === 'text[]') fail(`${c.name}: a multi_select column only compares with null; use in`);
    if (b.k === 'list') return fail(`${c.name}: compare with a list using in: ${show(node)}`);
    if (b.k === 'lit') return this.leaf([c.sql, eq ? ' = ' : ' is distinct from ', this.lit(b.v, c.type, c.name)], c, !eq);
    if (b.k === 'actor') {
      const ap = this.actorPart(b.p, scalarTarget(c), c.name);
      return eq
        ? this.leaf([c.sql, ' = ', ap], c, false, { onActorNull: false })
        : this.leaf(['(', c.sql, ' = ', ap, ') is not true'], c, true, { bound: [c.sql, ' is distinct from ', ap], onActorNull: true });
    }
    const d = (b as Extract<Operand, { k: 'col' }>).ref;
    this.sameType(c, d, node);
    const ref = c.link ?? d.link ? { ...c, link: c.link ?? d.link } : c;
    return eq ? this.leaf([c.sql, ' = ', d.sql], ref, false) : this.leaf(['(', c.sql, ' = ', d.sql, ') is not true'], ref, true);
  }

  private sameType(c: ColRef, d: ColRef, node: unknown) {
    if (c.type !== d.type) fail(`${c.name} and ${d.name} have different types: ${show(node)}`);
    if (c.link && d.link) fail(`only one linked value per comparison: ${show(node)}`);
  }

  private orderable(c: ColRef) {
    if (c.colType === 'long_text') fail(`${c.name}: ordering on long_text columns is not compilable`);
    if (!ORDERABLE.has(c.type)) fail(`${c.name}: ordering on ${c.colType} columns is not compilable`);
  }

  private ordering(op: string, node: unknown, x: unknown, y: unknown): Node {
    let a = this.operand(x);
    let b = this.operand(y);
    if (a.k === 'assignees' || b.k === 'assignees') fail(`row.assignees can only be used with in: ${show(node)}`);
    if (a.k !== 'col' && b.k === 'col') {
      [a, b] = [b, a];
      op = FLIP[op];
    }
    if (a.k !== 'col') return this.rowless({ [op]: [x, y] }, [a, b]);
    const c = a.ref;
    this.orderable(c);
    const lhs = c.type === 'text' ? `${c.sql} collate "C"` : c.sql;
    if (b.k === 'lit' && b.v === null) return { k: 'const', v: false }; // null never satisfies an ordering
    if (b.k === 'list') return fail(`${c.name}: cannot order against a list: ${show(node)}`);
    if (b.k === 'lit') return this.leaf([lhs, ` ${op} `, this.lit(b.v, c.type, c.name)], c, false);
    if (b.k === 'actor') return this.leaf([lhs, ` ${op} `, this.actorPart(b.p, scalarTarget(c), c.name)], c, false, { onActorNull: false });
    const d = (b as Extract<Operand, { k: 'col' }>).ref;
    this.sameType(c, d, node);
    this.orderable(d);
    return this.leaf([lhs, ` ${op} `, d.sql], c.link ?? d.link ? { ...c, link: c.link ?? d.link } : c, false);
  }

  /** `in` over a derived actor list (`actor.reports.<k>` / `actor.team.<k>`): the needle is a member column, or row.assignees (overlap). */
  private derivedIn(node: unknown, needle: Operand, hay: Extract<Operand, { k: 'actor' }>): Node {
    if (needle.k === 'assignees') {
      const ids = this.actorPart(hay.p, { array: 'uuid' }, 'row.assignees');
      return this.leaf(
        [
          'exists (select 1 from "public"."row_assignees" "a" where "a"."workspace_id" = ',
          { lit: this.table.table.workspaceId, cast: 'uuid' },
          ' and "a"."table_id" = ',
          { lit: this.table.table.id, cast: 'uuid' },
          ' and "a"."row_id" = "r"."id" and "a"."user_id" = any(',
          ids,
          '))',
        ],
        null,
        false,
        { onActorNull: false },
      );
    }
    if (needle.k !== 'col' || !MEMBER_COLUMNS.has(needle.ref.colType)) {
      return fail(`actor.${hay.p.path}: the value tested must be a member column, created_by, updated_by or row.assignees: ${show(node)}`);
    }
    const c = needle.ref;
    return this.leaf([c.sql, ' = any(', this.actorPart(hay.p, { array: c.type, table: c.refTable }, c.name), ')'], c, false, { onActorNull: false });
  }

  private inNode(node: unknown, x: unknown, y: unknown): Node {
    const needle = this.operand(x);
    const hay = this.operand(y);
    if (needle.k === 'actor' && derivedPath(needle.p.path)) return fail(`a derived actor list can only be the second operand of in: ${show(node)}`);
    if (hay.k === 'actor' && derivedPath(hay.p.path)) return this.derivedIn(node, needle, hay);
    if (needle.k === 'list' || needle.k === 'assignees') return fail(`in: the first operand must be a single value: ${show(node)}`);
    if (hay.k === 'assignees') {
      if (needle.k === 'col') return fail(`in row.assignees: the value must be a literal user id or actor.id: ${show(node)}`);
      if (needle.k === 'lit' && needle.v === null) return { k: 'const', v: false };
      const user = needle.k === 'lit' ? this.lit(needle.v, 'uuid', 'row.assignees') : this.actorPart(needle.p, { scalar: 'uuid', member: true }, 'row.assignees');
      return this.leaf(
        [
          'exists (select 1 from "public"."row_assignees" "a" where "a"."workspace_id" = ',
          { lit: this.table.table.workspaceId, cast: 'uuid' },
          ' and "a"."table_id" = ',
          { lit: this.table.table.id, cast: 'uuid' },
          ' and "a"."row_id" = "r"."id" and "a"."user_id" = ',
          user,
          ')',
        ],
        null,
        false,
        needle.k === 'actor' ? { onActorNull: false } : {},
      );
    }
    if (hay.k === 'col') {
      const h = hay.ref;
      if (h.type !== 'text[]') return fail(`in: ${h.name} is not a multi_select column (use a list, row.assignees or a multi_select): ${show(node)}`);
      if (needle.k === 'lit') {
        if (needle.v === null) return { k: 'const', v: false };
        return this.leaf([this.lit(needle.v, 'text', h.name), ' = any(', h.sql, ')'], h, false);
      }
      if (needle.k === 'actor') return this.leaf([this.actorPart(needle.p, { scalar: 'text' }, h.name), ' = any(', h.sql, ')'], h, false, { onActorNull: false });
      const n = needle.ref;
      if (n.type !== 'text') fail(`in: ${n.name} cannot be a member of ${h.name}: ${show(node)}`);
      if (n.link && h.link) fail(`only one linked value per comparison: ${show(node)}`);
      return this.leaf([n.sql, ' = any(', h.sql, ')'], n.link ? n : h, false);
    }
    if (hay.k === 'lit') return fail(`in: the second operand must be a list, row.assignees or a multi_select column: ${show(node)}`);
    if (needle.k !== 'col') return this.rowless(node, [needle, hay]);
    const c = needle.ref;
    if (c.type === 'text[]') fail(`in: ${c.name} is a multi_select column; test membership as in: [value, ${c.name}]`);
    if (hay.k === 'list') {
      this.uses.lits.push(...hay.v.filter((v) => v !== null).map((value) => ({ value, type: c.type, where: c.name })));
      return this.leaf([c.sql, ' = any(', { lit: hay.v, cast: `${c.type}[]` }, ')'], c, false);
    }
    return this.leaf([c.sql, ' = any(', this.actorPart(hay.p, { array: c.type, table: c.refTable }, c.name), ')'], c, false, { onActorNull: false });
  }
}

const EMPTY_ROOT: ScopeRoot = { row: { id: '', created_by: null, assignees: [], _status: {} }, actor: { id: null, roles: [], attributes: {} } };

// ------------------------------------------------------------------ rendering

const PLANS = new WeakMap<SqlPredicate, Node>();

function derivedPath(path: string): { list: 'reports' | 'team'; key: string } | null {
  const m = /^(reports|team)\.(.+)$/.exec(path);
  return m ? { list: m[1] as 'reports' | 'team', key: m[2] } : null;
}

function actorValue(actor: Actor, path: string): unknown {
  const d = derivedPath(path);
  if (d) {
    const lists = actor.derived?.[d.list];
    if (!lists || !Object.hasOwn(lists, d.key)) throw new PlatformError('derived_list_unresolved', `actor.${d.list}.${d.key} was not resolved for this actor`);
    return lists[d.key];
  }
  if (path === 'id') return actor.userId;
  if (path === 'roles') return actor.roles;
  if (path.startsWith('attributes.')) return actor.attributes[path.slice('attributes.'.length)];
  return undefined;
}

/** An actor value as the parameter for a column of `type`; null when missing or not representable. */
function scalarFor(v: unknown, type: SqlType): unknown {
  if (v === null || v === undefined || Array.isArray(v) || typeof v === 'object') return v instanceof Date && type !== 'boolean' ? v.toISOString() : null;
  switch (type) {
    case 'text':
      return typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
    case 'numeric':
      return (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && isNumericString(v)) ? v : null;
    case 'boolean':
      return typeof v === 'boolean' ? v : null;
    case 'uuid':
      return typeof v === 'string' ? v : null;
    case 'date':
    case 'timestamptz':
      return typeof v === 'string' && isoInstant(v) !== null ? v : null;
    default:
      return null;
  }
}

function boundValue(p: ActorParam, target: Target, actor: Actor): unknown {
  const v = actorValue(actor, p.path);
  // A member attribute holding a non-uuid where a uuid is compared is ill-typed (missing), never a cast error in SQL.
  const ok = (e: unknown, type: SqlType) => (p.path.startsWith('attributes.') && type === 'uuid' && !(typeof e === 'string' && UUID_RE.test(e)) ? null : scalarFor(e, type));
  if ('scalar' in target) return ok(v, target.scalar);
  return Array.isArray(v) ? v.map((e) => ok(e, target.array)) : null;
}

type Out = { c: boolean } | { s: string; wrapped: boolean };

function render(node: Node, params: unknown[], actor: Actor | null, guards: string[]): Out {
  switch (node.k) {
    case 'const':
      return { c: node.v };
    case 'actorTest':
      if (actor) return { c: evalScope(node.p.test!, { row: EMPTY_ROOT.row, actor: scopeActor(actor) }) };
      params.push(node.p);
      return { s: `$${params.length}::boolean`, wrapped: false };
    case 'and':
    case 'or': {
      const absorbing = node.k === 'or';
      const start = params.length;
      const guardStart = guards.length;
      const parts: string[] = [];
      for (const x of node.xs) {
        const mark = params.length;
        const guardMark = guards.length;
        const o = render(x, params, actor, guards);
        if ('c' in o) {
          params.length = mark;
          guards.length = guardMark;
          if (o.c === absorbing) {
            params.length = start;
            guards.length = guardStart; // drop params of earlier children of an absorbed node
            return { c: absorbing };
          }
          continue;
        }
        parts.push(o.s);
      }
      if (parts.length === 0) return { c: !absorbing };
      if (parts.length === 1) return { s: parts[0], wrapped: false };
      return { s: `(${parts.join(` ${node.k} `)})`, wrapped: true };
    }
    case 'not':
    case 'is': {
      const o = render(node.x, params, actor, guards);
      if ('c' in o) return { c: node.k === 'not' ? !o.c : o.c };
      return { s: `${o.wrapped ? o.s : `(${o.s})`} ${node.k === 'not' ? 'is not true' : 'is true'}`, wrapped: false };
    }
    case 'leaf': {
      const parts = actor && node.bound ? node.bound : node.parts;
      const values: unknown[] = [];
      const pieces: (string | number)[] = [];
      for (const p of parts) {
        if (typeof p === 'string') pieces.push(p);
        else if ('lit' in p) {
          values.push(p.lit);
          pieces.push(values.length);
          if (p.cast) pieces.push(`::${p.cast}`);
        } else {
          const v = actor ? boundValue(p.actor, p.target, actor) : p.actor;
          if (actor && v === null) return { c: node.onActorNull ?? false };
          values.push(v);
          pieces.push(values.length);
        }
      }
      const base = params.length;
      params.push(...values);
      let s = pieces.map((p) => (typeof p === 'number' ? `$${base + p}` : p)).join('');
      if (node.link) {
        // the guard's two values follow the leaf's own; the guard is ANDed at the predicate's top level (`toPredicate`),
        // never inside this correlated EXISTS
        const seen = GUARDED.get(guards) ?? new Map<string, TableMeta>();
        GUARDED.set(guards, seen);
        const { rel, guard } = tableRefSql(node.link.meta, (v) => {
          if (seen.has(node.link!.meta.table.id)) return `$${params.length + 1}`; // placeholder only; trimmed below
          params.push(v);
          return `$${params.length}`;
        });
        if (!seen.has(node.link.meta.table.id)) {
          seen.set(node.link.meta.table.id, node.link.meta);
          guards.push(guard);
        }
        const prefix = `select 1 from ${rel} "l" where "l"."id" = ${node.link.on}`;
        s = node.link.nullResult ? `not exists (${prefix} and (${s}) is not true)` : `exists (${prefix} and ${s})`;
      }
      return { s, wrapped: false };
    }
  }
}
/** Tables whose schema-version guard a predicate already carries (one per distinct table), keyed by its guard list. */
const GUARDED = new WeakMap<string[], Map<string, TableMeta>>();
const LINKED = new WeakMap<SqlPredicate, TableMeta[]>();

/** The linked tables a compiled scope predicate names, one per distinct table (callers may `guards(base, ...linked)`). */
export function scopeLinkedTables(pred: SqlPredicate): TableMeta[] {
  return LINKED.get(pred) ?? [];
}
function toPredicate(node: Node, actor: Actor | null): SqlPredicate {
  const params: unknown[] = [];
  const guards: string[] = [];
  const o = render(node, params, actor, guards);
  if ('c' in o) return { sql: String(o.c), params: [] };
  if (guards.length === 0) return { sql: o.s, params };
  // one schema-version guard per linked table named, ANDed at the predicate's TOP level (never inside an OR / EXISTS where
  // it might not be evaluated); the guard comes first, so a caller's `where` evaluates it before the row condition
  const pred = { sql: `(${guards.join(' and ')} and ${o.s})`, params };
  LINKED.set(pred, [...(GUARDED.get(guards)?.values() ?? [])]);
  return pred;
}

// ------------------------------------------------------------------ public API

function compileInternal(scope: JsonLogic, table: TableMeta, links?: Map<string, TableMeta>): { node: Node; uses: Uses } {
  assertNoRuleCalls(scope); // before anything else: a rule call is never compilable, and the refusal says why
  assertDerivedPlacement(scope); // a derived actor list may only grant: refused before it can sit under a negation
  const c = new Compiler(table, links);
  return { node: c.bool(scope), uses: c.uses };
}

/** JSONLogic row scope → SqlPredicate (unbound; actor values are ActorParam markers). Throws scope_not_compilable. */
export function compileScope(scope: JsonLogic, table: TableMeta, links?: Map<string, TableMeta>): SqlPredicate {
  const { node } = compileInternal(scope, table, links);
  const pred = toPredicate(node, null);
  PLANS.set(pred, node);
  return pred;
}

/**
 * Replaces ActorParam markers with the actor's values. For predicates from `compileScope` this re-renders the plan:
 * a node whose actor value is missing becomes `false` (`!=`: `true`) and pure-actor nodes become constants. For
 * a predicate without a plan (copied / composed), markers are substituted in place with the same typed coercion
 * (missing or ill-typed → null); the unbound SQL is null-safe, so the rows selected are the same as the planned
 * path's. A marker without a type (not produced by `compileScope`) is refused rather than guessed.
 */
export function bindActor(pred: SqlPredicate, actor: Actor): SqlPredicate {
  const node = PLANS.get(pred);
  if (node) return toPredicate(node, actor);
  return {
    sql: pred.sql,
    params: pred.params.map((p, i) => {
      if (!(p instanceof ActorParam)) return p;
      if (p.test !== undefined) return evalScope(p.test, { row: EMPTY_ROOT.row, actor: scopeActor(actor) });
      if (!p.target) throw new Error(`bindActor: parameter $${i + 1} (actor.${p.path}) has no compiled type`);
      return boundValue(p, p.target, actor);
    }),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_ZONED_RE = /[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/i;

function literalFits(v: unknown, type: SqlType): string | null {
  if (v === null) return null;
  switch (type) {
    case 'text':
      return typeof v === 'string' ? null : 'a text value';
    case 'numeric': // a JSON number: a numeric string would compare as text in the evaluator
      return typeof v === 'number' && Number.isFinite(v) ? null : 'a number';
    case 'boolean':
      return typeof v === 'boolean' ? null : 'true or false';
    case 'uuid':
      return typeof v === 'string' && UUID_RE.test(v) ? null : 'an id (uuid)';
    case 'date':
      return typeof v === 'string' && ISO_DATE_RE.test(v) && isoInstant(v) !== null ? null : 'a date (YYYY-MM-DD)';
    case 'timestamptz': // explicit zone: a zone-less literal would depend on the session / process time zone
      return typeof v === 'string' && ISO_ZONED_RE.test(v) && isoInstant(v) !== null ? null : 'an ISO date-time with a zone (…Z or ±hh:mm)';
    default:
      return 'a comparable value';
  }
}

/**
 * Whether an attribute definition compares with a target. A table-sourced select / multi_select holds row ids: it fits
 * only a uuid target of the same table (link column, `row.id`, or those one link away). Unsourced attributes never fit
 * uuid targets.
 */
const ATTR_FITS: Record<AttributeDefinitionDTO['type'], (t: Target, def: Pick<AttributeDefinitionDTO, 'source'>) => boolean> = {
  text: (t) => 'scalar' in t && t.scalar === 'text',
  select: (t, d) => (d.source ? 'scalar' in t && t.scalar === 'uuid' && t.table?.toLowerCase() === d.source.table.toLowerCase() : 'scalar' in t && t.scalar === 'text'),
  number: (t) => 'scalar' in t && t.scalar === 'numeric',
  boolean: (t) => 'scalar' in t && t.scalar === 'boolean',
  date: (t) => 'scalar' in t && (t.scalar === 'date' || t.scalar === 'timestamptz'),
  // A member id compares only with columns that hold user ids (`member`, `created_by`, `updated_by`).
  member: (t) => 'scalar' in t && t.member === true,
  multi_select: (t, d) => (d.source ? 'array' in t && t.array === 'uuid' && t.table?.toLowerCase() === d.source.table.toLowerCase() : 'array' in t && t.array === 'text'),
};

/**
 * Save-time check (Tasks 11, 12): compiles (scope_not_compilable), requires every `actor.attributes.<k>` to be defined
 * (unknown_attribute) and of a type that compares with its column, and every literal to fit its column's type.
 */
export function validateScope(
  scope: JsonLogic,
  table: TableMeta,
  links: Map<string, TableMeta> | undefined,
  attributes: AttributeDefinitionDTO[],
): void {
  const { uses } = compileInternal(scope, table, links);
  const defs = new Map(attributes.map((a) => [a.key, a]));
  for (const u of uses.attrs) {
    const def = defs.get(u.key);
    if (!def) throw new PlatformError('unknown_attribute', `actor.attributes.${u.key} is not a defined attribute`);
    if (u.target && !ATTR_FITS[def.type](u.target, def)) {
      fail(`actor.attributes.${u.key} (${def.type}) cannot be compared with ${u.where}`);
    }
  }
  for (const u of uses.derived) {
    const def = defs.get(u.key);
    if (!def) throw new PlatformError('unknown_attribute', `actor.${u.list}.${u.key} is not a defined attribute`);
    if (def.type !== 'member') fail(`actor.${u.list}.${u.key}: ${u.key} is a ${def.type} attribute; derived lists need a member attribute`);
  }
  for (const l of uses.lits) {
    const want = literalFits(l.value, l.type);
    if (want) fail(`${l.where} expects ${want}, got ${show(l.value)}`);
  }
}
