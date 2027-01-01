import type { Change, TableFile } from '@wb/config-format';
import type { AddColumnRequest, UpdateColumnRequest } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { same, splitKey } from './util';
import { desiredRoles } from './table';

type ColumnFile = TableFile['columns'][number];

const keyOf = (fromKey: string): string => (fromKey.includes('.') ? splitKey(fromKey)[1] : fromKey);
const without = (o: ColumnFile['options'], k: 'choices'): Record<string, unknown> => {
  const { [k]: _dropped, ...rest } = o ?? {};
  return rest;
};

/**
 * The renames that must move first: a column whose key is the new key of another rename (columns that trade keys, or a chain run backwards). Such a column
 * is renamed to a key nobody holds (`parkColumn`) before the appliers run, so the unique key never sees a clash; its own rename then starts from there.
 */
export function parkedRenames(changes: readonly Change[]): Change[] {
  const renames = changes.filter((c) => c.kind === 'column' && c.op === 'rename' && c.fromKey !== undefined);
  const byFrom = new Map(renames.map((c) => [`${splitKey(c.key)[0]}.${keyOf(c.fromKey!)}`, c]));
  return [...new Set(renames.flatMap((c) => {
    const holder = byFrom.get(c.key);
    return holder && holder !== c ? [holder] : [];
  }))];
}

export async function parkColumn(change: Change, env: ApplyEnv): Promise<void> {
  const t = splitKey(change.key)[0];
  const from = keyOf(change.fromKey!);
  const id = env.st.columnId(t, from);
  // a plain name (a random-looking one would read as a secret in the rename journal the export carries)
  let n = 1;
  while (env.st.ids.columns.has(`${t}.swap_${n}`) || env.st.desired.tables[t]?.table.columns.some((x) => x.key === `swap_${n}`)) n++;
  env.st.addPost((await env.svc.columnRename.renameColumnInTx(env.tx, env.ctx, id, `swap_${n}`, false)).post);
  env.st.ids.columns.set(`${t}.swap_${n}`, id);
  env.st.parked.set(`${t}.${from}`, id);
}

/** Sets the exact positions the package gives the columns of a table (once per table and pass, after every column of the pass exists). */
async function positions(table: string, env: ApplyEnv): Promise<void> {
  const cols = env.st.desired.tables[table]?.table.columns ?? [];
  const list = cols.map((c) => ({ columnId: env.st.columnId(table, c.key), position: c.position }));
  env.st.addPost((await env.svc.tables.setColumnPositionsInTx(env.tx, env.ctx, env.st.tableId(table), list)).post);
}

const violators = (table: string, column: string, what: string): PlatformError => new PlatformError('constraint_violators', 'Existing rows break the constraint', { reason: what, column: `${table}.${column}` });

/**
 * Columns. A new column is added with everything `addColumn` takes (type, constraints, default, options, rules, width, link target, formula);
 * what it has beyond that (hidden, mask, lifted formula cap) follows in an update. A changed column gets only the fields that differ, each
 * through the builder's own call: label, width, hidden, formula, mask, required, unique, the choices of a select; a rename is
 * `renameColumn` (every place that names the key is rewritten, the journal records it). A removed column is deleted.
 * NOT applied, refused before anything is written: a change of type, default value, rules, link target or options other than choices of an
 * existing column, and a change of a status column. A new status column is not made here: the binding of its workflow makes it (a status column of the
 * table file must be the one that binding names).
 */
export const columnApplier: KindApplier = {
  kind: 'column',
  unsupported(change, { current, desired }) {
    if (change.op === 'remove') return undefined;
    const [t, c] = splitKey(change.key);
    const des = desired.tables[t]?.table.columns.find((x) => x.key === c);
    if (!des) return undefined;
    if (des.statusWorkflow !== undefined || des.type === 'status') {
      // a status column is made by the binding of its workflow (a new one only; a change of an existing one is refused)
      if (change.op !== 'add') return 'column_status_workflow';
      const binding = des.type === 'status' && des.statusWorkflow !== undefined ? desired.workflows[des.statusWorkflow]?.workflow.bindings?.[0] : undefined;
      const fresh = des.statusWorkflow !== undefined && (current.workflows[des.statusWorkflow]?.workflow.bindings ?? []).length === 0;
      const plain = !des.required && !des.unique && des.defaultValue == null && des.mask === undefined && des.calc === undefined && !des.calcHiddenOverride && des.rules === undefined && !des.link;
      if (!(binding?.table === t && binding.statusColumn === c && fresh && plain)) return 'column_status_workflow';
      // the binding makes the column after the views and the forms are applied: one of those that names it would fail half way, so it is refused here
      const views = Object.values(desired.tables[t]?.views ?? {});
      const inView = views.some(
        (v) => [...(v.filters ?? []), ...(v.sorts ?? [])].some((x) => (x as { column?: string }).column === c) || (v.columns ?? []).some((x) => x.key === c) || (v.groupBy as unknown) === c,
      );
      const inForm = Object.values(desired.forms).some((f) => f.table === t && (f.sections ?? []).some((sec) => sec.fields.some((x) => (x as { column?: string }).column === c)));
      // a related view on it is saved with the table, before the binding has made the column (the step source and the columns of a link source)
      const inRelated = Object.values(desired.tables).some((tb) =>
        (tb.table.settings?.relatedViews ?? []).some((rv) =>
          rv.source.kind === 'step'
            ? tb.table.key === t && rv.source.statusColumn === c
            : splitKey(rv.source.linkColumn)[0] === t && ((rv.columns ?? []).includes(c) || rv.source.groupBy === c || (rv.filters ?? []).some((x) => (x as { column?: string }).column === c)),
        ),
      );
      return inView || inForm || inRelated ? 'column_status_used_before_binding' : undefined;
    }
    if (change.op === 'add') return undefined;
    const from = change.op === 'rename' && change.fromKey !== undefined ? keyOf(change.fromKey) : c;
    const cur = current.tables[t]?.table.columns.find((x) => x.key === from);
    if (!cur) return undefined;
    if (cur.type !== des.type) return 'column_type_change';
    if (!same(cur.defaultValue ?? null, des.defaultValue ?? null)) return 'column_default_change';
    if (!same(cur.rules, des.rules)) return 'column_rules_change';
    if (!same(cur.link, des.link)) return 'column_link_change';
    if (!same(without(cur.options, 'choices'), without(des.options, 'choices'))) return 'column_options_change';
    return undefined;
  },
  async apply(change, env) {
    const [t, c] = splitKey(change.key);
    if (change.op === 'remove') {
      env.st.addPost((await env.svc.tables.deleteColumnInTx(env.tx, env.ctx, env.st.columnId(t, c))).post);
      env.st.ids.columns.delete(change.key);
      return;
    }
    const des = env.st.desired.tables[t]?.table.columns.find((x) => x.key === c);
    if (!des) return;
    const tableId = env.st.tableId(t);
    env.st.deferOnce(`positions:${t}`, () => positions(t, env));
    // a new status column is made by the binding of its workflow (the workflow applier, which sets its id; its position follows with the others)
    if (change.op === 'add' && (des.statusWorkflow !== undefined || des.type === 'status')) return;

    if (change.op === 'add') {
      const req: AddColumnRequest = {
        key: des.key,
        label: des.label,
        type: des.type,
        ...(des.required ? { required: true } : {}),
        ...(des.unique ? { unique: true } : {}),
        ...(des.defaultValue != null ? { defaultValue: des.defaultValue } : {}),
        ...(des.options !== undefined ? { options: des.options } : {}),
        ...(des.rules !== undefined ? { rules: des.rules } : {}),
        ...(des.width != null ? { width: des.width } : {}),
        ...(des.link ? { linkTableId: env.st.tableId(des.link.table), linkOnDelete: des.link.onDelete } : {}),
        ...(des.calc !== undefined ? { calc: des.calc } : {}),
      };
      const col = await env.svc.tables.addColumnInTx(env.tx, env.ctx, tableId, req, { roles: desiredRoles(env) });
      env.st.ids.columns.set(change.key, col.id);
      const after: UpdateColumnRequest = {};
      if (des.hidden) after.hidden = true;
      if (des.mask !== undefined) after.mask = des.mask;
      if (des.calcHiddenOverride) after.calcHiddenOverride = true;
      if (Object.keys(after).length > 0) env.st.addPost((await env.svc.tables.updateColumnInTx(env.tx, env.ctx, col.id, after, desiredRoles(env))).post);
      return;
    }

    let from = c;
    if (change.op === 'rename' && change.fromKey !== undefined) {
      from = keyOf(change.fromKey);
      const id = env.st.parked.get(`${t}.${from}`) ?? env.st.columnId(t, from);
      env.st.addPost((await env.svc.columnRename.renameColumnInTx(env.tx, env.ctx, id, c, false)).post);
      env.st.parked.delete(`${t}.${from}`);
      // the old key may already name another column that took it over (columns that trade keys)
      if (env.st.ids.columns.get(`${t}.${from}`) === id) env.st.ids.columns.delete(`${t}.${from}`);
      env.st.ids.columns.set(change.key, id);
    }
    const cur = env.st.current.tables[t]?.table.columns.find((x) => x.key === from);
    if (!cur) return;
    const id = env.st.columnId(t, c);
    const upd: UpdateColumnRequest = {};
    if (cur.label !== des.label) upd.label = des.label;
    if ((cur.width ?? null) !== (des.width ?? null)) upd.width = des.width ?? null;
    if ((cur.hidden ?? false) !== (des.hidden ?? false)) upd.hidden = des.hidden ?? false;
    if (!same(cur.calc ?? null, des.calc ?? null)) upd.calc = des.calc ?? null;
    if ((cur.calcHiddenOverride ?? false) !== (des.calcHiddenOverride ?? false)) upd.calcHiddenOverride = des.calcHiddenOverride ?? false;
    if (!same(cur.mask ?? null, des.mask ?? null)) upd.mask = des.mask ?? null;
    if (Object.keys(upd).length > 0) env.st.addPost((await env.svc.tables.updateColumnInTx(env.tx, env.ctx, id, upd, desiredRoles(env))).post);
    for (const f of ['required', 'unique'] as const) {
      // a code_sequence column is always unique (the database enforces it), whatever the file says
      const want = f === 'unique' && des.type === 'code_sequence' ? true : (des[f] ?? false);
      if ((cur[f] ?? false) === want) continue;
      const run = f === 'required' ? env.svc.tables.setRequiredInTx.bind(env.svc.tables) : env.svc.tables.setUniqueInTx.bind(env.svc.tables);
      const r = await run(env.tx, env.ctx, id, { value: want }, desiredRoles(env));
      if (!r.result.applied) throw violators(t, c, f);
      env.st.addPost(r.post);
    }
    if (!same(cur.options?.choices, des.options?.choices)) {
      env.st.addPost((await env.svc.tables.setColumnOptionsInTx(env.tx, env.ctx, id, { choices: des.options?.choices ?? [] })).post);
    }
  },
};
