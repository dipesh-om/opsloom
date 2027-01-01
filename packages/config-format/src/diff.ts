import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ObjectKind, PackageModel, RenameEntry } from './model.ts';
import { objectId } from './model.ts';

export type { RenameEntry } from './model.ts';

export interface FieldDiff { path: string; before: unknown; after: unknown }
/** Row keys only, sorted. Never carries cell values. */
export interface RowDiff { added: string[]; changed: string[]; removed: string[] }
/**
 * Set on an `add` or `rename` that the server cannot take: an object it holds but whose export omitted it (see `OmittedRef`) is the add's or
 * rename's target, or is on the rename chain leading to it.
 * `reason` is a stable code, `server_omitted_<export reason>` (for example `server_omitted_unpublished`). No values, no secrets.
 */
export interface Blocked { reason: string }
export interface Change {
  op: 'add' | 'change' | 'remove' | 'rename';
  id: string;
  kind: ObjectKind;
  key: string;
  fromKey?: string;
  fields?: FieldDiff[];
  rows?: RowDiff;
  /** Present only on an `add` or `rename` that collides with, or descends from, an object the server omitted from its export. Plan reports it, apply must refuse it. */
  blocked?: Blocked;
}

/** One entry of `GET /config/export`'s `omitted` list (structurally `ConfigOmitted` from @wb/types). Kept loose so new server kinds and reasons do not break the diff. */
export interface OmittedRef { kind: string; key: string; reason: string }

/**
 * Export `omitted` kind to the diff's ObjectKind. `connection` is deliberately NOT mapped: its key is a connection key (of a connection no sync
 * uses), a different namespace from inflow keys, and such a connection cannot appear in a package at all (the format holds a connection only
 * inside an inflow). Mapping it would wrongly block an unrelated inflow that shares the key. Any kind not listed here is ignored: the diff
 * cannot place it, so it cannot collide with a desired object.
 */
const OMITTED_KIND: Record<string, ObjectKind> = {
  workflow: 'workflow', form: 'form', function: 'function', rule: 'rule', report: 'report', inflow: 'inflow',
};

/** Stable identity of a journal entry, recorded per environment once applied. */
export function renameHash(e: RenameEntry): string {
  return createHash('sha256').update([e.kind, e.from, e.to].join('\u0000')).digest('hex');
}

interface Marker { rk: 'state' | 'transition' | 'operation'; origin: string; final: string; entries: number[] }
interface Obj {
  kind: ObjectKind;
  key: string;
  data: unknown;
  /** Set when this object was re-keyed by a journal rename: the original, pre-rename key (kept across chains). */
  renamedFrom?: string;
  /** Journal entry indexes that renamed this object. */
  entries: number[];
  /** True once `data` is a private clone that may be mutated. */
  owned: boolean;
  /** Renames folded into this object (state, transition, operation). */
  markers: Marker[];
  rowKey?: string;
}

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function flatten(model: PackageModel): Map<string, Obj> {
  const out = new Map<string, Obj>();
  const put = (kind: ObjectKind, key: string, data: unknown, extra: Partial<Obj> = {}): void => {
    out.set(objectId(kind, key), { kind, key, data, entries: [], owned: false, markers: [], ...extra });
  };
  put('settings', 'settings', model.settings);
  for (const a of model.attributes) put('attribute', a.key, a);
  for (const [k, r] of Object.entries(model.roles)) put('role', k, r);
  for (const [t, b] of Object.entries(model.tables)) {
    const { columns, ...rest } = b.table as unknown as Plain & { columns: Plain[] };
    put('table', t, rest);
    for (const c of columns) put('column', `${t}.${String(c.key)}`, c);
    put('tableAccess', t, b.access);
    for (const [v, view] of Object.entries(b.views)) put('view', `${t}.${v}`, view);
    if (b.rows) put('rows', t, b.rows.rows, { rowKey: b.table.rowKey });
  }
  for (const [k, w] of Object.entries(model.workflows)) put('workflow', k, { ...w.workflow, transitions: w.transitions, samples: w.samples });
  for (const [k, f] of Object.entries(model.forms)) put('form', k, f);
  for (const [k, f] of Object.entries(model.functions)) put('function', k, { meta: f.meta, code: f.code, tests: f.tests });
  for (const [k, r] of Object.entries(model.rules)) put('rule', k, { rule: r.rule, tests: r.tests });
  for (const [k, r] of Object.entries(model.reports)) put('report', k, r);
  for (const [k, c] of Object.entries(model.connectors)) put('connector', k, { ...c.connector, enabled: c.connector.enabled ?? true, operations: c.operations });
  for (const [k, i] of Object.entries(model.inflows)) put('inflow', k, { connection: i.connection, sync: i.sync, mapping: i.mapping });
  for (const [k, a] of Object.entries(model.accessTests)) put('accessTest', k, a);
  return out;
}

const keyed = (a: unknown): a is Plain[] => Array.isArray(a) && a.length > 0 && a.every((x) => isPlain(x) && typeof x.key === 'string');

function diffValue(path: string, a: unknown, b: unknown, out: FieldDiff[]): void {
  if (isPlain(a) && isPlain(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cmp)) diffValue(path ? `${path}.${k}` : k, a[k], b[k], out);
  } else if (keyed(a) && keyed(b)) {
    const ma = new Map(a.map((x) => [x.key as string, x]));
    const mb = new Map(b.map((x) => [x.key as string, x]));
    for (const k of [...new Set([...ma.keys(), ...mb.keys()])].sort(cmp)) diffValue(`${path}[${k}]`, ma.get(k), mb.get(k), out);
  } else if (!isDeepStrictEqual(a, b)) {
    out.push({ path, before: a, after: b });
  }
}

function fieldDiffs(a: unknown, b: unknown): FieldDiff[] {
  const out: FieldDiff[] = [];
  diffValue('', a, b, out);
  return out.sort((x, y) => cmp(x.path, y.path));
}

/** A rows file that cannot be keyed: `code` is stable (`row_key_missing`, `row_key_duplicate`, `row_key_column_missing`); the message names the table and the row position, never a value. */
export class RowKeyError extends Error {
  readonly code: 'row_key_missing' | 'row_key_duplicate' | 'row_key_column_missing';
  readonly table: string;
  constructor(code: 'row_key_missing' | 'row_key_duplicate' | 'row_key_column_missing', table: string, message: string) {
    super(message);
    this.name = 'RowKeyError';
    this.code = code;
    this.table = table;
  }
}

/** Row keys only. Throws (naming the table, never a cell value) when the rows cannot be keyed reliably. */
function rowDiff(table: string, a: Plain[], b: Plain[], rowKey: string | undefined): RowDiff {
  const index = (rows: Plain[]): Map<string, Plain> => {
    const m = new Map<string, Plain>();
    if (rows.length > 0 && rowKey === undefined) throw new RowKeyError('row_key_column_missing', table, `rows of table ${table}: the table has no rowKey column`);
    for (const [i, r] of rows.entries()) {
      const v = r[rowKey!];
      if (v === undefined || v === null || v === '') throw new RowKeyError('row_key_missing', table, `rows of table ${table}: row ${i} has no value for the row key column ${rowKey}`);
      const k = String(v);
      if (m.has(k)) throw new RowKeyError('row_key_duplicate', table, `rows of table ${table}: duplicate row key at row ${i}`);
      m.set(k, r);
    }
    return m;
  };
  const ia = index(a);
  const ib = index(b);
  const d: RowDiff = { added: [], changed: [], removed: [] };
  for (const [k, r] of ib) {
    const old = ia.get(k);
    if (old === undefined) d.added.push(k);
    else if (!isDeepStrictEqual(old, r)) d.changed.push(k);
  }
  for (const k of ia.keys()) if (!ib.has(k)) d.removed.push(k);
  d.added.sort(cmp); d.changed.sort(cmp); d.removed.sort(cmp);
  return d;
}

/** Where the object's own `key` field lives inside its diffed data. */
const KEY_PATH: Partial<Record<ObjectKind, string[]>> = {
  table: ['key'], column: ['key'], role: ['key'], form: ['key'], report: ['key'], connector: ['key'],
  workflow: ['workflow', 'key'], function: ['meta', 'key'], rule: ['rule', 'key'],
};

const own = (o: Obj): Plain | undefined => {
  if (!isPlain(o.data)) return undefined;
  if (!o.owned) { o.data = structuredClone(o.data); o.owned = true; }
  return o.data as Plain;
};

function setOwnKey(o: Obj, local: string): void {
  const path = KEY_PATH[o.kind];
  if (!path) return;
  let d = own(o);
  for (const seg of path.slice(0, -1)) { d = d && isPlain(d[seg]) ? (d[seg] as Plain) : undefined; }
  if (d) d[path[path.length - 1]!] = local;
}

const VALID_NESTED: Record<Marker['rk'], { parent: ObjectKind; field: string }> = {
  state: { parent: 'workflow', field: 'states' },
  transition: { parent: 'workflow', field: 'transitions' },
  operation: { parent: 'connector', field: 'operations' },
};

/** Whether the column that now holds `o`'s original key is itself a renamed column (so that key is taken over, not left behind). */
function tradesPlaces(cur: Map<string, Obj>, o: Obj): boolean {
  const there = cur.get(objectId('column', o.renamedFrom!));
  return there !== undefined && there !== o && there.renamedFrom !== undefined && there.renamedFrom !== there.key;
}

/**
 * Pairs journal renames with `desired` by re-keying objects of a working copy of `current`.
 *
 * The journal is chronological and `current` is the state before every unapplied entry, so entries are applied to the working copy in journal
 * order (a child may be renamed before its parent, and chains a -> b -> c work). Pairing against `desired` is judged afterwards: a renamed object
 * must end at a key present in `desired` while its original key is absent from it, otherwise its entries are excluded and the pass reruns
 * (a dead-end chain rolls back completely instead of leaving phantom intermediate keys). Top-level objects are judged before columns and
 * nested markers, so a rolled-back table does not drag its legitimately renamed columns with it unnoticed.
 *
 *  - table / column / workflow / form / function / rule / report / connector / role: ONE 'rename' change (key = final key, fromKey = original
 *    key). A table rename moves its columns, views, access and rows along (they are dependents, not separate renames); a column or other child
 *    renamed explicitly keeps its own pre-rename key as fromKey (for example 'fa.fee', not the table's new name).
 *  - state / transition / operation: folded into the owning workflow / connector as a marker field diff `renames.<kind>.<original>` ->
 *    `<final>`; the item is re-keyed in the working copy so the rest of the diff stays clean. Chains collapse to original -> final.
 *
 * Limitation: keys are `<parent>.<child>` strings, so entries whose from/to do not split into exactly two dot-free parts (or whose parents
 * differ) are ambiguous and ignored.
 */
function applyRenames(current: PackageModel, des: Map<string, Obj>, renames: RenameEntry[], applied: Set<string>): Map<string, Obj> {
  const pending: { i: number; e: RenameEntry }[] = [];
  renames.forEach((e, i) => { if (!applied.has(renameHash(e))) pending.push({ i, e }); });
  const excluded = new Set<number>();
  for (;;) {
    const cur = flatten(current);
    const children = new Map<string, Set<string>>(); // `${kind}|${table}` -> full keys
    for (const o of cur.values()) {
      if (o.kind !== 'column' && o.kind !== 'view') continue;
      const t = o.key.slice(0, o.key.indexOf('.'));
      const ck = `${o.kind}|${t}`;
      (children.get(ck) ?? children.set(ck, new Set()).get(ck)!).add(o.key);
    }
    const move = (kind: ObjectKind, from: string, to: string, i: number): Obj | undefined => {
      const fid = objectId(kind, from);
      const tid = objectId(kind, to);
      const o = cur.get(fid);
      if (!o || cur.has(tid)) return undefined;
      cur.delete(fid);
      o.key = to;
      o.renamedFrom ??= from;
      o.entries.push(i);
      cur.set(tid, o);
      return o;
    };
    const moveTableChildren = (from: string, to: string): void => {
      for (const kind of ['column', 'view'] as const) {
        const set = children.get(`${kind}|${from}`);
        if (!set) continue;
        children.delete(`${kind}|${from}`);
        const moved = new Set<string>();
        for (const k of set) {
          const nk = `${to}${k.slice(from.length)}`;
          const o = cur.get(objectId(kind, k))!;
          cur.delete(objectId(kind, k));
          o.key = nk;
          cur.set(objectId(kind, nk), o);
          moved.add(nk);
        }
        children.set(`${kind}|${to}`, moved);
      }
      for (const kind of ['tableAccess', 'rows'] as const) {
        const o = cur.get(objectId(kind, from));
        if (!o || cur.has(objectId(kind, to))) continue;
        cur.delete(objectId(kind, from));
        o.key = to;
        cur.set(objectId(kind, to), o);
      }
    };
    const nested = (rk: Marker['rk'], e: RenameEntry, i: number): void => {
      const f = e.from.split('.');
      const t = e.to.split('.');
      if (f.length !== 2 || t.length !== 2 || f[0] !== t[0] || !f[1] || !t[1] || f[1] === t[1]) return;
      const { parent, field } = VALID_NESTED[rk];
      const po = cur.get(objectId(parent, f[0]));
      const d = po && own(po);
      if (!po || !d) return;
      if (rk === 'state') {
        const states = d[field] as Plain[] | undefined;
        const item = states?.find((s) => s.key === f[1]);
        if (!item || states!.some((s) => s.key === t[1])) return;
        item.key = t[1];
      } else {
        const rec = d[field] as Plain | undefined;
        if (!rec || !Object.hasOwn(rec, f[1]) || Object.hasOwn(rec, t[1])) return;
        const item = rec[f[1]];
        delete rec[f[1]];
        rec[t[1]] = isPlain(item) && 'key' in item ? { ...item, key: t[1] } : item;
      }
      const m = po.markers.find((x) => x.rk === rk && x.final === f[1]);
      if (m) { m.final = t[1]; m.entries.push(i); } else po.markers.push({ rk, origin: f[1], final: t[1], entries: [i] });
    };

    for (const { i, e } of pending) {
      if (excluded.has(i) || e.from === e.to) continue;
      switch (e.kind) {
        case 'table': {
          const o = move('table', e.from, e.to, i);
          if (o) { setOwnKey(o, e.to); moveTableChildren(e.from, e.to); }
          break;
        }
        case 'column': {
          const f = e.from.split('.');
          const t = e.to.split('.');
          if (f.length !== 2 || t.length !== 2 || f[0] !== t[0]) break;
          const o = move('column', e.from, e.to, i);
          if (o) {
            setOwnKey(o, t[1]!);
            const set = children.get(`column|${f[0]}`);
            set?.delete(e.from);
            set?.add(e.to);
          }
          break;
        }
        case 'state': nested('state', e, i); break;
        case 'transition': nested('transition', e, i); break;
        case 'operation': nested('operation', e, i); break;
        default: { const o = move(e.kind, e.from, e.to, i); if (o) setOwnKey(o, e.to); }
      }
    }

    // Judge: top-level objects first, then columns and nested markers.
    const bad: number[] = [];
    const net = (o: Obj): boolean => o.renamedFrom !== undefined && o.renamedFrom !== o.key;
    for (const [id, o] of cur) {
      if (o.kind === 'column' || !net(o)) continue;
      if (!des.has(id) || des.has(objectId(o.kind, o.renamedFrom!))) bad.push(...o.entries);
    }
    if (bad.length === 0) {
      for (const [id, o] of cur) {
        // a column may end where another column began, when that other column moved on (two columns that trade keys): its original key is then not left behind
        if (o.kind === 'column' && net(o) && (!des.has(id) || (des.has(objectId('column', o.renamedFrom!)) && !tradesPlaces(cur, o)))) bad.push(...o.entries);
        for (const m of o.markers) {
          if (m.origin === m.final) continue;
          const { field } = VALID_NESTED[m.rk];
          const dd = des.get(id)?.data;
          const ds = isPlain(dd) ? dd[field] : undefined;
          const has = (k: string): boolean => (Array.isArray(ds) ? ds.some((s) => isPlain(s) && s.key === k) : isPlain(ds) && Object.hasOwn(ds, k));
          if (!has(m.final) || has(m.origin)) bad.push(...m.entries);
        }
      }
    }
    if (bad.length === 0) return cur;
    for (const i of bad) excluded.add(i);
  }
}

/**
 * Diffs two packages at object granularity. Deterministic: sorted by id.
 *
 * `opts.omitted` is the export's omitted list: objects the server HAS but could not represent in `current`. A desired object in that list that
 * is absent from `current` would otherwise diff as a plain add and collide or duplicate on apply, so it comes out as an `add` carrying
 * `blocked: { reason }`. Rules: an object present in `current` is unaffected; an omitted entry with no desired object yields nothing (the
 * server's current model never had it, so there is nothing to remove); objects that merely reference an omitted object keep their normal
 * change (the reference check belongs to lint and plan). The first omitted entry per id (by sorted reason) wins, so the output does not
 * depend on the list's order.
 *
 * Renames: a pending journal rename is judged by its whole chain (a -> b -> c, same kind, unapplied entries only). A rename change is blocked when
 * any chain node other than its original key is omitted (INTO an omitted key: the target collides on apply; via an omitted middle step: the
 * server's b is not what the journal assumed). A desired add is blocked likewise when any node of its chain is omitted, including a rename
 * SOURCE the server holds but omitted (the rename could not be paired, so it would otherwise silently become a plain add and drop the user's
 * rename). The reason is that of the first omitted node walking back from the target.
 *
 * Contract for consumers (plan = Task 18, apply = Task 16, rename journal = Task 14):
 *  - Plan lists every change with `blocked` as a blocking finding using `blocked.reason` as the code, and builds no apply plan while one exists.
 *  - That code is NOT overridable with `--accept`, in any environment, dev included. Apply refuses a plan containing a blocked change.
 *  - Task 16's in-transaction recompute must use `exportStateInTx` and pass its `omitted` here. `exportModelInTx` discards it, which would
 *    silently turn blocked changes back into plain adds.
 *  - A change whose references point at an omitted object is a separate lint/plan finding. The user's fix is to publish, un-archive or
 *    otherwise make the object exportable, then pull.
 *  - Known server gaps (not this function's to fix): an archived table is not listed in `omitted`, and an inflow whose connection is missing is
 *    skipped without being listed, so neither can be blocked here.
 */
export function diffPackages(current: PackageModel, desired: PackageModel, opts: { appliedRenames: Set<string>; omitted?: readonly OmittedRef[] }): Change[] {
  const blockedBy = new Map<string, string>();
  for (const o of [...(opts.omitted ?? [])].sort((a, b) => cmp(a.reason, b.reason))) {
    const kind = OMITTED_KIND[o.kind];
    if (kind === undefined) continue;
    const id = objectId(kind, o.key);
    if (!blockedBy.has(id)) blockedBy.set(id, `server_omitted_${o.reason}`);
  }
  // to -> from over the unapplied journal entries, per kind, for chain walks.
  const prev = new Map<string, string>();
  for (const e of desired.renames) if (!opts.appliedRenames.has(renameHash(e)) && e.from !== e.to) prev.set(objectId(e.kind, e.to), e.from);
  const omittedOnChain = (kind: ObjectKind, key: string, skip?: string): string | undefined => {
    const seen = new Set<string>();
    for (let k: string | undefined = key; k !== undefined && !seen.has(k); k = prev.get(objectId(kind, k))) {
      seen.add(k);
      const r = k === skip ? undefined : blockedBy.get(objectId(kind, k));
      if (r !== undefined) return r;
    }
    return undefined;
  };
  const des = flatten(desired);
  const cur = applyRenames(current, des, desired.renames, opts.appliedRenames);
  const changes: Change[] = [];
  for (const id of [...new Set([...cur.keys(), ...des.keys()])].sort(cmp)) {
    const c = cur.get(id);
    const d = des.get(id);
    const o = (d ?? c)!;
    if (o.kind === 'rows') {
      const rowKey = d?.rowKey ?? c?.rowKey;
      const rows = rowDiff(o.key, (c?.data as Plain[]) ?? [], (d?.data as Plain[]) ?? [], rowKey);
      if (!c) changes.push({ op: 'add', id, kind: 'rows', key: o.key, rows });
      else if (!d) changes.push({ op: 'remove', id, kind: 'rows', key: o.key, rows });
      else if (rows.added.length + rows.changed.length + rows.removed.length) changes.push({ op: 'change', id, kind: 'rows', key: o.key, rows });
      continue;
    }
    if (!d && c) { changes.push({ op: 'remove', id, kind: c.kind, key: c.key }); continue; }
    if (!d || !c) {
      const reason = omittedOnChain(o.kind, o.key);
      changes.push({ op: 'add', id, kind: o.kind, key: o.key, ...(reason !== undefined ? { blocked: { reason } } : {}) });
      continue;
    }
    const fields = fieldDiffs(c.data, d.data);
    for (const m of c.markers) if (m.origin !== m.final) fields.push({ path: `renames.${m.rk}.${m.origin}`, before: m.origin, after: m.final });
    fields.sort((x, y) => cmp(x.path, y.path));
    if (c.renamedFrom !== undefined && c.renamedFrom !== c.key) {
      const reason = omittedOnChain(d.kind, d.key, c.renamedFrom);
      changes.push({ op: 'rename', id, kind: d.kind, key: d.key, fromKey: c.renamedFrom, ...(fields.length ? { fields } : {}), ...(reason !== undefined ? { blocked: { reason } } : {}) });
    }
    else if (fields.length) changes.push({ op: 'change', id, kind: d.kind, key: d.key, fields });
  }
  return changes;
}
