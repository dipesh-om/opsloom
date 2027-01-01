import type { Change } from '@wb/config-format';
import type { Actor } from '../../../../common/request-context';
import { CONFIG_ROW_LIMIT, type TableMeta } from '@wb/types';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import { isEngineType } from '../../../tables/ddl/column-types';
import { tableRef } from '../../../tables/ddl/physical';
import type { PhysicalColumnDTO } from '../../../tables/table-catalog';
import { isNeverInRows } from '../../export/export-rows';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import type { ApplyState } from '../apply-state';
import { asApp } from './util';

/**
 * Rows of config-data tables (Task 17). Upserted by the table's row key through the ordinary row path (`RowWriter`: every invariant, trigger and
 * row check runs; nothing is bypassed), inside the apply's transaction, as the person who applies (or the creator of the API key): their table
 * rights decide, so a key can write the rows its creator may. A link to another config table names the target by ITS row key and is resolved
 * in this workspace only (ids differ per workspace). A row the package no longer lists is ARCHIVED (rows are never deleted), and a row that any
 * live link points to is refused (`row_in_use`).
 *
 * No value is ever named in an error, a log or the audit: the table key, column keys, codes and counts only.
 *
 * Not applied, and refused: a value for a column that is personal, masked, restricted, calculated, a system one or a status (engine) one; a link to a table that is not config.
 * Rows of a table the package keeps operational are left alone (turning a table operational never archives its rows).
 */

const refuse = (reason: string, details: Record<string, unknown> = {}): PlatformError => new PlatformError('invalid_definition', 'The rows of this package cannot be applied', { reason, ...details });

/** The collected rows changes of one pass: the writes run once, after every table change, in dependency order. */
const passes = new WeakMap<ApplyState, Change[]>();

/** A write the row path refused, as the error of the package: the code only (a row-path message can name a value's column, never its value, but the details are dropped anyway). */
async function asPackageError<T>(table: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PlatformError) {
      if (e.code === 'forbidden' || e.code === 'row_scope' || e.code === 'not_found') throw new PlatformError('forbidden', 'The rows of this package are outside your table rights', { reason: 'rows_forbidden', table });
      throw refuse(`row_${e.code}`, { table });
    }
    throw e;
  }
}

/**
 * The person whose table rights decide: the applier or the creator of the API key, resolved inside the transaction (a key never acts as a
 * `system` actor, which reads and writes everything). Fails closed when there is no person or the member is no longer active.
 */
async function actorOf(env: ApplyEnv): Promise<Actor> {
  const userId = env.ctx.actor.userId;
  const refuse403 = (): PlatformError => new PlatformError('forbidden', 'The rows of this package are outside your table rights', { reason: 'rows_forbidden' });
  if (!userId) throw refuse403();
  const actor = await env.svc.access.actorForUserIn(env.tx, env.ctx.workspaceId, userId);
  if (!actor.userId) throw refuse403();
  return actor;
}

interface Pending {
  table: string;
  rowId: string;
  column: string;
  target: string;
  targetKey: string;
}

export const rowsApplier: KindApplier = {
  kind: 'rows',
  async apply(change, env) {
    // a removed rows file archives its rows, but only for a table that is still config (a table made operational, or removed, keeps them);
    // every change waits for the one pass (the end of the apply, after the other removals), so removals across tables are checked together (parent and child going in one apply is not "in use")
    if (change.op === 'remove') {
      const des = env.st.desired.tables[change.key]?.table;
      if (des?.data !== 'config' || !change.rows) return;
    }
    const list = passes.get(env.st) ?? [];
    list.push(change);
    passes.set(env.st, list);
    env.st.deferFinal('rows:pass', () => asApp(env, () => run(env)));
  },
};

/** Tables whose rows move, so a table is written after the tables its link columns point at (a cycle or a self link is settled by the second phase). */
function order(tables: string[], env: ApplyEnv): string[] {
  const set = new Set(tables);
  const deps = new Map<string, string[]>();
  for (const t of tables) {
    const cols = env.st.desired.tables[t]?.table.columns ?? [];
    deps.set(t, cols.flatMap((c) => (c.link && c.link.table !== t && set.has(c.link.table) ? [c.link.table] : [])));
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (t: string): void => {
    if (seen.has(t)) return;
    seen.add(t);
    for (const d of [...(deps.get(t) ?? [])].sort()) visit(d);
    out.push(t);
  };
  for (const t of [...tables].sort()) visit(t);
  return out;
}

async function run(env: ApplyEnv): Promise<void> {
  const changes = passes.get(env.st) ?? [];
  passes.delete(env.st);
  env.svc.rowWriter.useTransactionAccess(env.tx);
  const byTable = new Map(changes.map((c) => [c.key, c]));
  await assertRowLimits(byTable, env);
  const pending: Pending[] = [];
  const tables = order([...byTable.keys()], env);
  for (const table of tables) {
    const c = byTable.get(table)!;
    if (c.op === 'remove' || env.st.desired.tables[table]?.table.data !== 'config') continue;
    await upsert(table, c, env, pending);
  }
  await settleLinks(env, pending);
  const removals = tables.flatMap((t) => {
    const c = byTable.get(t)!;
    return env.st.desired.tables[t]?.table.data === 'config' && c.rows && c.rows.removed.length > 0 ? [{ table: t, keys: c.rows.removed }] : [];
  });
  await archiveAll(removals, env);
}

/** The server's row limit of a config table (CONFIG_ROW_LIMIT): a package that would take it past the limit is refused before anything is written. */
async function assertRowLimits(byTable: Map<string, Change>, env: ApplyEnv): Promise<void> {
  for (const [table, c] of byTable) {
    if (c.op === 'remove' || env.st.desired.tables[table]?.table.data !== 'config') continue;
    const want = env.st.desired.tables[table]?.rows?.rows.length ?? 0;
    if (want > CONFIG_ROW_LIMIT) throw refuse('config_row_limit', { table, limit: CONFIG_ROW_LIMIT, rows: want });
  }
}

interface Loaded {
  meta: TableMeta;
  keyCol: PhysicalColumnDTO;
  /** The columns a config row may carry, by key. */
  allowed: Map<string, PhysicalColumnDTO>;
}

async function load(table: string, env: ApplyEnv): Promise<Loaded> {
  const meta = await env.svc.catalog.load(env.tx, env.st.tableId(table), { workspaceId: env.ctx.workspaceId });
  if (meta.table.dataRole !== 'config' || !meta.table.rowKeyColumnId) throw refuse('table_not_config', { table });
  const cols = [...meta.columnsByKey.values()] as PhysicalColumnDTO[];
  const restricted = new Set(
    (await sql<{ column_id: string }>`select distinct column_id from public.column_access where workspace_id = ${env.ctx.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and level in ('masked', 'hidden')`.execute(env.tx)).rows.map((r) => r.column_id),
  );
  const configIds = new Set(
    (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${env.ctx.workspaceId}::uuid and data_role = 'config' and archived_at is null`.execute(env.tx)).rows.map((r) => r.id),
  );
  // the export's column set: not system, not calculated, not masked, restricted, personal or file, not a status (engine) column (only the workflow
  // writes one, and the export leaves it out too); a link only to a config table
  const allowed = new Map(
    cols
      .filter((c) => !c.isSystem && c.calc == null && !isEngineType(c.type) && !isNeverInRows({ type: c.type, mask: c.mask, restricted: restricted.has(c.id) }) && (c.type !== 'link' || (c.linkTableId != null && configIds.has(c.linkTableId))))
      .map((c) => [c.key, c]),
  );
  const keyCol = cols.find((c) => c.id === meta.table.rowKeyColumnId);
  if (!keyCol || !allowed.has(keyCol.key)) throw refuse('row_key_not_config', { table });
  return { meta, keyCol, allowed };
}

/** The rows of `keys` the table holds, by key: a live row first, else the newest archived one. */
async function idsByKey(l: Loaded, keys: readonly string[], env: ApplyEnv): Promise<Map<string, { id: string; archived: boolean }>> {
  const out = new Map<string, { id: string; archived: boolean }>();
  if (keys.length === 0) return out;
  const { rel, guard } = tableRef(l.meta);
  const k = sql.id(l.keyCol.physicalName);
  const rows = (
    await sql<{ id: string; k: string; archived: boolean }>`
      select id, ${k}::text as k, archived_at is not null as archived from ${rel}
      where ${guard} and ${k}::text = any (${keys as string[]}::text[])
      order by (archived_at is null) desc, created_at desc, id`.execute(env.tx)
  ).rows;
  for (const r of rows) if (!out.has(r.k)) out.set(r.k, { id: r.id, archived: r.archived });
  return out;
}

async function upsert(table: string, change: Change, env: ApplyEnv, pending: Pending[]): Promise<void> {
  const desired = env.st.desired.tables[table]!.rows?.rows ?? [];
  const rows = change.rows;
  if (!rows) return;
  const l = await load(table, env);
  const rowKeyOf = (r: Record<string, unknown>): string => String(r[(env.st.desired.tables[table]!.table.rowKey)!]);
  const want = new Set([...rows.added, ...rows.changed]);
  const todo = desired.filter((r) => want.has(rowKeyOf(r))).sort((a, b) => (rowKeyOf(a) < rowKeyOf(b) ? -1 : 1));
  if (todo.length === 0) return;
  // a value for a column a config row may not carry is refused before anything is written
  const foreign = new Set<string>();
  for (const r of todo) for (const k of Object.keys(r)) if (!l.allowed.has(k)) foreign.add(k);
  if (foreign.size > 0) throw refuse('row_column_not_config', { table, columns: [...foreign].sort() });
  const existing = await idsByKey(l, [...want], env);
  const actor = await actorOf(env);
  const linkTargets = new Map<string, { loaded: Loaded; table: string }>();
  const before = new Map((env.st.current.tables[table]?.rows?.rows ?? []).map((r) => [rowKeyOf(r), r]));
  for (const r of todo) {
    const key = rowKeyOf(r);
    const values: Record<string, unknown> = {};
    const later: Pending[] = [];
    const at = existing.get(key);
    // a row the table holds (live) sends the key and the columns that differ: a column the person may only read, or that a state locks, and that the package leaves as it is, never refuses the row
    const was = at && !at.archived ? before.get(key) : undefined;
    for (const [ckey, col] of l.allowed) {
      const v = r[ckey];
      if (was && ckey !== l.keyCol.key && isDeepStrictEqual(v ?? null, was[ckey] ?? null)) continue;
      if (col.type === 'link') {
        if (v === undefined || v === null) {
          values[ckey] = null;
          continue;
        }
        if (typeof v !== 'string') throw refuse('row_link_invalid', { table, column: ckey });
        const target = await linkTarget(col, env, linkTargets);
        const found = await idsByKey(target.loaded, [v], env);
        const hit = found.get(v);
        if (hit && !hit.archived) values[ckey] = hit.id;
        else {
          values[ckey] = null;
          later.push({ table, rowId: '', column: ckey, target: target.table, targetKey: v });
        }
        continue;
      }
      values[ckey] = v === undefined ? null : v;
    }
    const written = await asPackageError(table, async () => {
      if (at?.archived) await env.svc.rowWriter.setArchived(env.tx, l.meta, [at.id], false, 'api', actor, { events: 'page', silent: true });
      return env.svc.rowWriter.write(env.tx, l.meta, at?.id ?? null, values as never, 'api', actor, { silent: true });
    });
    for (const p of later) pending.push({ ...p, rowId: written.id });
  }
}

async function linkTarget(col: PhysicalColumnDTO, env: ApplyEnv, cache: Map<string, { loaded: Loaded; table: string }>): Promise<{ loaded: Loaded; table: string }> {
  const hit = cache.get(col.id);
  if (hit) return hit;
  const meta = await env.svc.catalog.load(env.tx, col.linkTableId!, { workspaceId: env.ctx.workspaceId });
  const key = meta.table.key;
  if (meta.table.dataRole !== 'config') throw refuse('row_link_target_not_config', { table: key, column: col.key });
  const loaded = await load(key, env);
  const entry = { loaded, table: key };
  cache.set(col.id, entry);
  return entry;
}

/** The links whose target row did not exist when the row was written (a cycle, a self link, a target further down the order): set now that every row is in. */
async function settleLinks(env: ApplyEnv, pending: Pending[]): Promise<void> {
  if (pending.length === 0) return;
  const loaded = new Map<string, Loaded>();
  const of = async (t: string): Promise<Loaded> => loaded.get(t) ?? (loaded.set(t, await load(t, env)), loaded.get(t)!);
  const resolved = new Map<string, Map<string, { id: string; archived: boolean }>>();
  for (const target of new Set(pending.map((p) => p.target))) {
    resolved.set(target, await idsByKey(await of(target), [...new Set(pending.filter((p) => p.target === target).map((p) => p.targetKey))], env));
  }
  const missing = new Map<string, number>();
  for (const p of pending) {
    const hit = resolved.get(p.target)!.get(p.targetKey);
    if (!hit || hit.archived) missing.set(`${p.table}.${p.column}`, (missing.get(`${p.table}.${p.column}`) ?? 0) + 1);
  }
  if (missing.size > 0) throw refuse('row_link_unresolved', { links: [...missing].map(([column, rows]) => ({ column, rows })).sort((a, b) => (a.column < b.column ? -1 : 1)) });
  const actor = await actorOf(env);
  const rows = new Map<string, Pending[]>();
  for (const p of pending) rows.set(`${p.table}\u0000${p.rowId}`, [...(rows.get(`${p.table}\u0000${p.rowId}`) ?? []), p]);
  for (const list of rows.values()) {
    const first = list[0]!;
    const values = Object.fromEntries(list.map((p) => [p.column, resolved.get(p.target)!.get(p.targetKey)!.id]));
    await asPackageError(first.table, async () => void (await env.svc.rowWriter.write(env.tx, (await of(first.table)).meta, first.rowId, values as never, 'api', actor, { updateOnly: true, silent: true })));
  }
}

/** Archives the rows of every table in `items` (by row key). A row that a live row outside this same set links to is refused. */
async function archiveAll(items: { table: string; keys: readonly string[] }[], env: ApplyEnv): Promise<void> {
  if (items.length === 0) return;
  env.svc.rowWriter.useTransactionAccess(env.tx);
  const plan: { table: string; l: Loaded; ids: string[] }[] = [];
  for (const { table, keys } of items) {
    if (keys.length === 0) continue;
    const l = await load(table, env);
    const found = await idsByKey(l, keys, env);
    const ids = keys.flatMap((k) => (found.has(k) && !found.get(k)!.archived ? [found.get(k)!.id] : []));
    if (ids.length > 0) plan.push({ table, l, ids });
  }
  const going = new Set(plan.flatMap((p) => p.ids));
  for (const p of plan) await assertUnlinked(p.table, p.l, p.ids, going, env);
  if (plan.length === 0) return;
  const actor = await actorOf(env);
  for (const p of plan) await asPackageError(p.table, () => env.svc.rowWriter.setArchived(env.tx, p.l.meta, p.ids, true, 'api', actor, { events: 'page', silent: true }));
}

/** A row that a live row of any table links to cannot go: counts and table keys only. */
async function assertUnlinked(table: string, l: Loaded, ids: string[], going: ReadonlySet<string>, env: ApplyEnv): Promise<void> {
  const ws = env.ctx.workspaceId;
  const refs = (
    await sql<{ tid: string; tkey: string; pname: string; version: string | number; col: string }>`
      select t.id tid, t.key tkey, t.physical_name pname, t.schema_version version, c.physical_name col
      from public.data_columns c join public.data_tables t on t.id = c.table_id and t.workspace_id = c.workspace_id
      where c.workspace_id = ${ws}::uuid and c.link_table_id = ${l.meta.table.id}::uuid and c.deleted_at is null and t.archived_at is null
      order by t.key, c.position`.execute(env.tx)
  ).rows;
  let links = 0;
  const tables = new Set<string>();
  for (const r of refs) {
    const { rel, guard } = tableRef({ id: r.tid, schema: l.meta.schema, physicalName: r.pname, schemaVersion: Number(r.version) });
    const n = Number((await sql<{ n: string }>`select count(*) n from ${rel} where ${guard} and archived_at is null and ${sql.id(r.col)} = any (${ids}::uuid[]) and id <> all (${[...going]}::uuid[])`.execute(env.tx)).rows[0]?.n ?? 0);
    if (n > 0) {
      links += n;
      tables.add(r.tkey);
    }
  }
  if (links > 0) throw new PlatformError('invalid_definition', 'A row that is still linked cannot be removed', { reason: 'row_in_use', table, rows: ids.length, links, tables: [...tables].sort() });
}
