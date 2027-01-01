import type { Change } from '@wb/config-format';
import type { CheckFinding, Verdict } from '@wb/types';
import { type TableMeta } from '@wb/types';
import { sql } from 'kysely';
import { uniqueModeOf } from '../../tables/ddl/column-types';
import { emptyCellSql, optionsInUse, requiredViolatorCount, uniqueViolatorCount } from '../../tables/ddl/constraints';
import { withRole } from '../../tables/ddl/ddl-executor';
import { tableRef } from '../../tables/ddl/physical';
import { TableCatalog, type PhysicalColumnDTO } from '../../tables/table-catalog';
import type { CheckInput, PlanCheck } from '../plan/checks';

/** At most this many record keys per finding (the same cap as the violator samples of the builder). */
const KEYS = 20;

/** A scan that runs longer than this is cancelled (the statement fails, and the plan or the apply fails with a code). It bounds what a check can hold on the primary. */
const SCAN_TIMEOUT_MS = 30_000;
/** Ids per query (`= any (...)`): a bigger set is read in chunks. */
const CHUNK = 1000;

const catalog = new TableCatalog();

/** The change touches an existing object this check cannot read (a table or a column the target does not hold under that key): never a silent pass. */
const cannot = (objectId: string, what: string): CheckFinding => find('blocks', objectId, 'could_not_check', `The data check could not run: ${what}`);

const chunks = <T>(xs: readonly T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let k = 0; k < xs.length; k += n) out.push(xs.slice(k, k + n));
  return out;
};

const find = (verdict: Verdict, objectId: string, code: string, message: string, count?: number, recordKeys?: string[]): CheckFinding => ({
  check: 'data_safety',
  verdict,
  objectId,
  code,
  message,
  ...(count !== undefined ? { count } : {}),
  ...(recordKeys !== undefined && recordKeys.length > 0 ? { recordKeys: recordKeys.slice(0, KEYS) } : {}),
});

const split = (key: string): [string, string] => {
  const i = key.indexOf('.');
  return i < 0 ? [key, ''] : [key.slice(0, i), key.slice(i + 1)];
};

/** The live table of the workspace with this key and its metadata, or null when the target has none. */
async function metaOf(i: CheckInput, table: string): Promise<TableMeta | null> {
  const r = (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${i.ctx.workspaceId}::uuid and key = ${table} and archived_at is null`.execute(i.tx)).rows[0];
  return r ? catalog.load(i.tx, r.id, { workspaceId: i.ctx.workspaceId }) : null;
}

/** The first record keys (`table #row_no`, by record number) of the rows `where` selects: the number, never a field value. */
async function firstKeys(i: CheckInput, meta: TableMeta, where: ReturnType<typeof sql>): Promise<string[]> {
  const { rel, guard } = tableRef(meta);
  const rows = await withRole(i.tx, 'wb_app', async () => (await sql<{ n: string }>`select row_no n from ${rel} where ${guard} and (${where}) order by row_no limit ${KEYS}`.execute(i.tx)).rows);
  return rows.map((r) => `${meta.table.key} #${r.n}`);
}

/** The first rows (by record number) that sit in a group of equal values (`lower(btrim())` for a case-insensitive type), the way `uniqueViolatorCount` counts them. */
async function firstDuplicateKeys(i: CheckInput, meta: TableMeta, col: PhysicalColumnDTO): Promise<string[]> {
  const { rel, guard } = tableRef(meta);
  const c = sql.id(col.physicalName);
  const key = uniqueModeOf(col.type) === 'ci_trim' ? sql`lower(btrim(${c}))` : c;
  const rows = await withRole(i.tx, 'wb_app', async () =>
    (
      await sql<{ n: string }>`
        with k as (select row_no, ${key} k from ${rel} where ${guard} and ${key} is not null),
             d as (select k from k group by k having count(*) > 1)
        select k.row_no n from k join d on d.k = k.k order by k.row_no limit ${KEYS}`.execute(i.tx)
    ).rows,
  );
  return rows.map((r) => `${meta.table.key} #${r.n}`);
}

/** Rows (archived included) whose cell is not empty, as the number and the first record keys. */
async function held(i: CheckInput, meta: TableMeta, col: PhysicalColumnDTO): Promise<{ count: number; keys: string[] }> {
  const { rel, guard } = tableRef(meta);
  const c = sql.id(col.physicalName);
  const empty = emptyCellSql(col, c);
  return withRole(i.tx, 'wb_app', async () => {
    const n = Number((await sql<{ n: string }>`select count(*) n from ${rel} where ${guard} and not (${empty})`.execute(i.tx)).rows[0]?.n ?? 0);
    const keys = n === 0 ? [] : (await sql<{ n: string }>`select row_no n from ${rel} where ${guard} and not (${empty}) order by row_no limit ${KEYS}`.execute(i.tx)).rows.map((r) => `${meta.table.key} #${r.n}`);
    return { count: n, keys };
  });
}

const choicesOf = (c: { options?: { choices?: { value: string }[] } } | undefined): string[] => (c?.options?.choices ?? []).map((x) => x.value);

/** Removing a column or a table, changing a column's type, and the constraints and choices a column gains or loses. */
async function columns(i: CheckInput, out: CheckFinding[]): Promise<void> {
  const added = i.changes.filter((c) => c.kind === 'column' && c.op === 'add');
  const removedTables = new Set(i.changes.filter((c) => c.kind === 'table' && c.op === 'remove').map((c) => c.key));
  // a table renamed in this package: its live table still carries the old key, while its column changes carry the new one
  const wasTable = new Map(i.changes.filter((c) => c.kind === 'table' && c.op === 'rename' && c.fromKey !== undefined).map((c) => [c.key, c.fromKey!]));
  for (const c of i.changes) {
    if (c.kind === 'table' && c.op === 'remove') {
      const meta = await metaOf(i, c.key);
      if (!meta) {
        out.push(cannot(c.id, 'the table to remove is not found in the workspace'));
        continue;
      }
      const { rel, guard } = tableRef(meta);
      const n = Number((await withRole(i.tx, 'wb_app', async () => (await sql<{ n: string }>`select count(*) n from ${rel} where ${guard}`.execute(i.tx)).rows[0]))?.n ?? 0);
      if (n > 0) out.push(find('blocks', c.id, 'column_has_data', `The table holds ${n} rows and the package no longer has it`, n));
      out.push(find('warns', c.id, 'irreversible', 'The table is removed together with its columns and views'));
      continue;
    }
    if (c.kind !== 'column') continue;
    const [t, des] = split(c.key);
    if (removedTables.has(t)) continue; // the table's own finding covers its columns
    const fromParts = c.op === 'rename' && c.fromKey !== undefined ? split(c.fromKey.includes('.') ? c.fromKey : `${t}.${c.fromKey}`) : undefined;
    const from = fromParts ? fromParts[1] : des;
    const ct = fromParts ? fromParts[0] : (wasTable.get(t) ?? t); // the table's key in the target today
    const curCol = i.current.tables[ct]?.table.columns.find((x) => x.key === from);
    const desCol = i.desired.tables[t]?.table.columns.find((x) => x.key === des);
    if (c.op === 'add') continue; // a new column holds nothing yet
    if (!curCol) {
      out.push(cannot(c.id, 'the column is not in the state the plan was made against'));
      continue;
    }
    const meta = await metaOf(i, ct);
    const col = meta?.columnsByKey.get(from);
    if (!meta || !col) {
      out.push(cannot(c.id, 'the table or the column is not found in the workspace'));
      continue;
    }

    if (c.op === 'remove') {
      const h = await held(i, meta, col);
      const twin = added.some((a) => split(a.key)[0] === t && i.desired.tables[t]?.table.columns.find((x) => x.key === split(a.key)[1])?.type === curCol.type);
      if (h.count > 0) {
        out.push(find('blocks', c.id, 'column_has_data', `The column holds data in ${h.count} rows${twin ? '; if it was renamed, use wb rename so the data moves with it' : ''}`, h.count, h.keys));
        if (twin) for (const a of added) if (split(a.key)[0] === t && i.desired.tables[t]?.table.columns.find((x) => x.key === split(a.key)[1])?.type === curCol.type) out.push(find('safe', a.id, 'rename_hint', `If this column replaces ${c.key} (same type), use wb rename column ${c.key} ${a.key} instead of removing and adding`));
      }
      out.push(find('warns', c.id, 'irreversible', 'The column is removed; its data is purged for good when the dropped column is purged'));
      continue;
    }
    if (!desCol) continue;

    if (curCol.type !== desCol.type) {
      const h = await held(i, meta, col);
      if (h.count > 0) out.push(find('blocks', c.id, 'column_has_data', `The type changes and ${h.count} rows hold values`, h.count, h.keys));
    }
    // a changed type is judged by column_has_data above; the constraints are judged on the type the column has today, which may not allow them
    const sameType = curCol.type === desCol.type;
    if (sameType && desCol.required && !curCol.required) {
      const n = await requiredViolatorCount(i.tx, meta, col);
      if (n > 0) out.push(find('blocks', c.id, 'required_violations', `${n} rows have no value and the column becomes required`, n, await firstKeys(i, meta, emptyCellSql(col, sql.id(col.physicalName)))));
    }
    if (sameType && desCol.unique && !curCol.unique) {
      const n = await uniqueViolatorCount(i.tx, meta, col);
      if (n > 0) out.push(find('blocks', c.id, 'unique_violations', `${n} rows share a value and the column becomes unique`, n, await firstDuplicateKeys(i, meta, col)));
    }
    const keep = choicesOf(desCol);
    const gone = choicesOf(curCol).filter((v) => !keep.includes(v));
    if (gone.length > 0 && (col.type === 'single_select' || col.type === 'multi_select')) {
      const used = await optionsInUse(i.tx, meta, col, keep);
      const n = used.reduce((a, u) => a + u.count, 0);
      if (n > 0) {
        const { rel, guard } = tableRef(meta);
        const cell = sql.id(col.physicalName);
        const rows = await withRole(i.tx, 'wb_app', async () =>
          col.type === 'multi_select'
            ? (await sql<{ n: string }>`select row_no n from ${rel} where ${guard} and ${cell} && ${used.map((u) => u.value)}::text[] order by row_no limit ${KEYS}`.execute(i.tx)).rows
            : (await sql<{ n: string }>`select row_no n from ${rel} where ${guard} and ${cell} = any (${used.map((u) => u.value)}::text[]) order by row_no limit ${KEYS}`.execute(i.tx)).rows,
        );
        out.push(find('blocks', c.id, 'choice_in_use', `${used.length} removed choices are held by ${n} cells; keep them with archived: true instead of removing them`, n, rows.map((r) => `${t} #${r.n}`)));
      }
    }
  }
}

/** A workflow change or rename, as the key the workflow has in the target today and the key it gets. A removed state or transition is only a field of this change (`states[<key>]`). */
const workflowChanges = (i: CheckInput): { c: Change; from: string }[] =>
  i.changes.filter((c) => c.kind === 'workflow' && (c.op === 'change' || c.op === 'rename')).map((c) => ({ c, from: c.op === 'rename' && c.fromKey !== undefined ? c.fromKey : c.key }));

/** The origin -> final keys of the renames of one kind (`state`, `operation`) that a change carries as marker fields (`renames.<kind>.<origin>`). */
function renamed(c: Change, kind: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of c.fields ?? []) if (f.path.startsWith(`renames.${kind}.`) && typeof f.before === 'string' && typeof f.after === 'string') m.set(f.before, f.after);
  return m;
}

/** States the target has today that the package no longer has (a renamed state is not removed). */
function removedStates(i: CheckInput, c: Change, from: string): string[] {
  const now = i.current.workflows[from]?.workflow.states ?? [];
  const keep = new Set((i.desired.workflows[c.key]?.workflow.states ?? []).map((s) => s.key));
  const ren = renamed(c, 'state');
  return now.map((s) => s.key).filter((k) => !keep.has(ren.get(k) ?? k));
}

/** Removed states that rows of the bound status column still hold (the same count as the workflow validator's `status_state_in_use`). */
async function states(i: CheckInput, out: CheckFinding[]): Promise<void> {
  for (const { c, from } of workflowChanges(i)) {
    const gone = removedStates(i, c, from);
    if (gone.length === 0) continue;
    for (const state of gone) {
      let n = 0;
      const keys: string[] = [];
      for (const b of i.current.workflows[from]?.workflow.bindings ?? []) {
        const meta = await metaOf(i, b.table);
        const col = meta?.columnsByKey.get(b.statusColumn);
        if (!meta || !col) {
          out.push(cannot(`state:${from}.${state}`, 'the table or the status column of the binding is not found in the workspace'));
          continue;
        }
        const { rel, guard } = tableRef(meta);
        const cell = sql.id(col.physicalName);
        const k = await withRole(i.tx, 'wb_app', async () => Number((await sql<{ n: string }>`select count(*) n from ${rel} where ${guard} and ${cell} = ${state}`.execute(i.tx)).rows[0]?.n ?? 0));
        if (k === 0) continue;
        n += k;
        const rows = await withRole(i.tx, 'wb_app', async () => (await sql<{ n: string }>`select row_no n from ${rel} where ${guard} and ${cell} = ${state} order by row_no limit ${KEYS}`.execute(i.tx)).rows);
        keys.push(...rows.map((r) => `${meta.table.key} #${r.n}`));
      }
      if (n > 0) out.push(find('blocks', `state:${from}.${state}`, 'state_in_use', `${n} rows still hold the removed state`, n, keys));
    }
  }
}

/** Runs still open on a workflow whose states or transitions change: they stay on the version they started on. */
async function openRuns(i: CheckInput, out: CheckFinding[]): Promise<void> {
  const keys = new Set<string>();
  for (const c of i.changes) if (c.kind === 'workflow' && c.op !== 'add') keys.add(c.op === 'rename' && c.fromKey !== undefined ? c.fromKey : c.key);
  for (const key of [...keys].sort()) {
    const r = (
      await sql<{ n: string; nos: string[] }>`
        select count(*) n, (array_agg(r.run_no order by r.run_no))[1:${KEYS}] nos
        from public.workflow_runs r join public.workflows w on w.id = r.workflow_id and w.workspace_id = r.workspace_id
        where r.workspace_id = ${i.ctx.workspaceId}::uuid and w.key = ${key} and r.status = 'running'`.execute(i.tx)
    ).rows[0];
    const n = Number(r?.n ?? 0);
    if (n > 0) out.push(find('warns', `workflow:${key}`, 'open_runs_on_old_version', `${n} runs are open and stay on the version they started on`, n, (r?.nos ?? []).map((x) => `${key} #${x}`)));
  }
}

/** Config rows the package drops that another row still links to. */
async function linkedRows(i: CheckInput, out: CheckFinding[]): Promise<void> {
  const rowChanges = i.changes.filter((c): c is Change & { rows: NonNullable<Change['rows']> } => c.kind === 'rows' && (c.rows?.removed.length ?? 0) > 0);
  if (rowChanges.length === 0) return;
  const going = new Set<string>();
  const found = new Map<string, { meta: TableMeta; ids: Map<string, string> }>();
  for (const c of rowChanges) {
    const meta = await metaOf(i, c.key);
    const keyCol = meta ? [...meta.columnsByKey.values()].find((x) => x.id === meta.table.rowKeyColumnId) : undefined;
    if (!meta || !keyCol) {
      out.push(cannot(c.id, 'the config table or its row key column is not found in the workspace'));
      continue;
    }
    const { rel, guard } = tableRef(meta);
    const k = sql.id(keyCol.physicalName);
    const rows: { id: string; k: string }[] = [];
    for (const part of chunks(c.rows.removed)) {
      rows.push(...(await withRole(i.tx, 'wb_app', async () => (await sql<{ id: string; k: string }>`select id, ${k}::text k from ${rel} where ${guard} and archived_at is null and ${k}::text = any (${part}::text[])`.execute(i.tx)).rows)));
    }
    found.set(c.key, { meta, ids: new Map(rows.map((r) => [r.k, r.id])) });
    for (const r of rows) going.add(r.id);
  }
  for (const c of rowChanges) {
    const f = found.get(c.key);
    if (!f || f.ids.size === 0) continue;
    const refs = (
      await sql<{ tid: string; pname: string; version: string | number; col: string }>`
        select t.id tid, t.physical_name pname, t.schema_version version, c.physical_name col
        from public.data_columns c join public.data_tables t on t.id = c.table_id and t.workspace_id = c.workspace_id
        where c.workspace_id = ${i.ctx.workspaceId}::uuid and c.link_table_id = ${f.meta.table.id}::uuid and c.deleted_at is null and t.archived_at is null
        order by t.key, c.position`.execute(i.tx)
    ).rows;
    const ids = [...f.ids.values()];
    const goingIds = [...going];
    const linked = new Set<string>();
    let n = 0;
    // a count for the number and a capped distinct list for the keys: how many rows link is never read into memory
    for (const r of refs) {
      const { rel, guard } = tableRef({ id: r.tid, schema: f.meta.schema, physicalName: r.pname, schemaVersion: Number(r.version) });
      const col = sql.id(r.col);
      for (const part of chunks(ids)) {
        await withRole(i.tx, 'wb_app', async () => {
          n += Number((await sql<{ n: string }>`select count(*) n from ${rel} where ${guard} and archived_at is null and ${col} = any (${part}::uuid[]) and id <> all (${goingIds}::uuid[])`.execute(i.tx)).rows[0]?.n ?? 0);
          if (linked.size < KEYS) {
            const hit = (await sql<{ target: string }>`select distinct ${col}::text target from ${rel} where ${guard} and archived_at is null and ${col} = any (${part}::uuid[]) and id <> all (${goingIds}::uuid[]) limit ${KEYS}`.execute(i.tx)).rows;
            for (const h of hit) linked.add(h.target);
          }
        });
      }
    }
    if (n > 0) {
      const keys = [...f.ids].filter(([, id]) => linked.has(id)).map(([k]) => `${c.key} #${k}`);
      out.push(find('blocks', c.id, 'config_row_linked', `${n} rows still link to config rows the package drops; keep the rows with archived: true instead of removing them`, n, keys));
    }
  }
}

/**
 * What still names `needle` (a quoted `connector.` prefix, or a quoted whole `connector.operation`): preCalls of transitions and connector emitters of every live
 * version (published, or with a running run: it keeps executing on its own version, like `liveVersionIds`; a retired version is live only that way), invokers, inflow syncs, and actions of published forms.
 */
async function references(i: CheckInput, needle: string): Promise<{ total: number; text: string }> {
  const ws = i.ctx.workspaceId;
  const n = async (q: ReturnType<typeof sql<{ n: string }>>): Promise<number> => Number((await q.execute(i.tx)).rows[0]?.n ?? 0);
  const live = sql`(v.status = 'published' or exists (select 1 from public.workflows w where w.id = v.workflow_id and w.workspace_id = v.workspace_id and w.published_version_id = v.id)
    or exists (select 1 from public.workflow_runs r where r.version_id = v.id and r.workspace_id = v.workspace_id and r.status = 'running'))`;
  const transitions = await n(sql`
    select count(*) n from public.transitions t join public.workflow_versions v on v.id = t.version_id and v.workspace_id = t.workspace_id
    where t.workspace_id = ${ws}::uuid and ${live} and position(${needle} in t.pre_calls::text) > 0`);
  const emitters = await n(sql`
    select count(*) n from public.emitters e join public.workflow_versions v on v.id = e.version_id and v.workspace_id = e.workspace_id
    where e.workspace_id = ${ws}::uuid and ${live} and position(${needle} in e.config::text) > 0`);
  const invokers = await n(sql`select count(*) n from public.invokers where workspace_id = ${ws}::uuid and position(${needle} in (config::text || coalesce(input_mapping::text, ''))) > 0`);
  const inflows = await n(sql`select count(*) n from public.inflow_syncs where workspace_id = ${ws}::uuid and position(${needle} in (params::text || mapping::text)) > 0`);
  const forms = await n(sql`select count(*) n from public.form_versions where workspace_id = ${ws}::uuid and status = 'published' and position(${needle} in coalesce((definition -> 'actions')::text, '')) > 0`);
  return {
    total: transitions + emitters + invokers + inflows + forms,
    text: `${transitions} transitions and ${emitters} emitters of live versions, ${invokers} invokers, ${inflows} inflows, ${forms} published form versions`,
  };
}

/** Connectors, or single operations of a connector that stays, which the package drops while a live workflow version, an invoker, an inflow or a published form still names them (an operation is `connector.operation`). */
async function connectors(i: CheckInput, out: CheckFinding[]): Promise<void> {
  for (const c of i.changes) {
    if (c.kind === 'connector' && c.op === 'remove') {
      const r = await references(i, `"${c.key}.`);
      if (r.total > 0) out.push(find('blocks', c.id, 'connector_in_use', `${r.total} references remain: ${r.text}`, r.total));
    }
    if (c.kind === 'connector' && (c.op === 'change' || c.op === 'rename')) {
      const from = c.op === 'rename' && c.fromKey !== undefined ? c.fromKey : c.key;
      const keep = new Set(Object.keys(i.desired.connectors[c.key]?.operations ?? {}));
      const ren = renamed(c, 'operation');
      for (const op of Object.keys(i.current.connectors[from]?.operations ?? {})) {
        if (keep.has(ren.get(op) ?? op)) continue;
        const r = await references(i, `"${from}.${op}"`);
        if (r.total > 0) out.push(find('blocks', `operation:${from}.${op}`, 'connector_in_use', `${r.total} references to the removed operation remain: ${r.text}`, r.total));
      }
    }
  }
}

/**
 * What a plan would do to data the workspace holds. Reads only (the plan's transaction is read only), as the tenant. Rows inside a workflow the package drops are not
 * checked: a dropped workflow takes its runs with it by design, and only the data tables, the config rows and the live references of a connector are guarded here.
 * A change to an existing object this check cannot read is `could_not_check` (blocking), never a pass; a scan that throws fails the plan (or the apply) with a code. A finding carries a code, the object's id, a
 * count and at most 20 record keys (`table #row_no`, config row keys): never a value of a field, never a secret.
 */
export const dataSafetyCheck: PlanCheck = {
  name: 'data_safety',
  async run(i) {
    // the rows of a data table are read where the schema-version guard can run (read committed), the way the export reads the config rows
    return i.reader(async (tx) => {
      const at = { ...i, tx };
      const out: CheckFinding[] = [];
      // the scans are cancelled after SCAN_TIMEOUT_MS; the setting is put back at the end (an apply runs this in its own long transaction)
      const before = (await sql<{ v: string }>`select current_setting('statement_timeout') v`.execute(tx)).rows[0]?.v ?? '0';
      await sql`select set_config('statement_timeout', ${String(SCAN_TIMEOUT_MS)}, true)`.execute(tx);
      await columns(at, out);
      await states(at, out);
      await openRuns(at, out);
      await linkedRows(at, out);
      await connectors(at, out);
      await sql`select set_config('statement_timeout', ${before}, true)`.execute(tx);
      return out;
    });
  },
};
