import type { TableFile } from '@wb/config-format';
import type { AlterTableRequest, TableSettings } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { same, splitKey } from './util';

type Settings = NonNullable<TableFile['settings']>;

const unknownForm = (key: string): PlatformError => new PlatformError('invalid_config', 'The package refers to an object the workspace does not have', { reason: 'unknown_reference', kind: 'form', key });

/**
 * The stored settings of a table from the file's: forms and columns named by key become the ids the table stores (the columns exist by
 * the time this runs: it is a deferred step). The birthday rule, the record layout and the count pills are stored as written.
 */
function storedSettings(table: string, s: Settings | undefined, env: ApplyEnv): TableSettings {
  if (!s) return {};
  const out: Record<string, unknown> = {};
  const formId = (key: string): string => env.st.ids.forms.get(key) ?? (() => { throw unknownForm(key); })();
  if (s.createForm !== undefined) out.createFormId = formId(s.createForm);
  if (s.editForm !== undefined) out.editFormId = formId(s.editForm);
  if (s.recordLayout !== undefined) out.recordLayout = s.recordLayout;
  if (s.countPills !== undefined) out.countPills = s.countPills;
  if (s.birthdayRule !== undefined) out.birthdayRule = s.birthdayRule;
  if (s.relatedViews !== undefined) {
    out.relatedViews = s.relatedViews.map((v) => {
      const source =
        v.source.kind === 'step'
          ? { kind: 'step', statusColumnId: env.st.columnId(table, v.source.statusColumn) }
          : (() => {
              const [relTable, linkCol] = splitKey(v.source.linkColumn);
              return {
                kind: 'link',
                linkColumnId: env.st.columnId(relTable, linkCol),
                ...(v.source.groupBy !== undefined ? { groupBy: env.st.columnId(relTable, v.source.groupBy) } : {}),
                ...(v.source.order !== undefined ? { order: v.source.order } : {}),
              };
            })();
      const relTable = v.source.kind === 'link' ? splitKey(v.source.linkColumn)[0] : table;
      return {
        key: v.key,
        label: v.label,
        source,
        ...(v.columns !== undefined ? { columns: v.columns.map((c) => env.st.columnId(relTable, c)) } : {}),
        ...(v.filters !== undefined ? { filters: v.filters } : {}),
        placements: v.placements,
      };
    });
  }
  return out as TableSettings;
}

/** The role every table of the package ends with, by table id: links between config tables are judged by these, whatever order the tables are flipped in. */
export function desiredRoles(env: ApplyEnv): Map<string, 'config' | 'operational'> {
  const out = new Map<string, 'config' | 'operational'>();
  for (const [k, b] of Object.entries(env.st.desired.tables)) {
    const id = env.st.ids.tables.get(k);
    if (id !== undefined) out.set(id, b.table.data === 'config' ? 'config' : 'operational');
  }
  return out;
}

/** What differs between the table now (`cur`, absent for a new one) and the package's, as the alter request. Runs after the columns exist. */
async function finish(key: string, env: ApplyEnv): Promise<void> {
  const des = env.st.desired.tables[key]!.table;
  const cur = env.st.current.tables[key]?.table;
  const id = env.st.tableId(key);
  const req: AlterTableRequest = {};
  if (cur && cur.name !== des.name) req.name = des.name;
  if (cur && cur.singularName !== des.singularName) req.singularName = des.singularName;
  if (cur && cur.recordPrefix !== des.recordPrefix) req.recordPrefix = des.recordPrefix;
  if (cur && (cur.icon ?? null) !== (des.icon ?? null)) req.icon = des.icon ?? null;
  if (cur && (cur.color ?? null) !== (des.color ?? null)) req.color = des.color ?? null;
  if (!cur || cur.position !== des.position) req.position = des.position;
  if (!cur ? des.settings !== undefined : !same(cur.settings, des.settings)) req.settings = storedSettings(key, des.settings, env) as AlterTableRequest['settings'];
  if (!cur ? des.titleColumn != null : (cur.titleColumn ?? null) !== (des.titleColumn ?? null)) req.titleColumnId = des.titleColumn != null ? env.st.columnId(key, des.titleColumn) : null;
  if (!cur ? (des.checks?.length ?? 0) > 0 : !same(cur.checks ?? [], des.checks ?? [])) req.checks = des.checks ?? [];
  if (des.data !== (cur?.data ?? 'operational')) req.dataRole = des.data;
  if ((des.rowKey ?? null) !== (cur?.rowKey ?? null)) req.rowKeyColumn = des.rowKey !== undefined ? env.st.columnId(key, des.rowKey) : null;
  if (Object.keys(req).length > 0) env.st.addPost((await env.svc.tables.alterTableInTx(env.tx, env.ctx, id, req, { roles: desiredRoles(env) })).post);
}

/**
 * Tables. A new table is created in its module (the builder's own create: the physical table, its triggers and indexes in this transaction), a
 * changed one has its name, singular name, record prefix, icon, color, position, settings and checks updated, and a removed one is ARCHIVED
 * (its rows stay; the package no longer has it). What names columns (title column, row key, settings) is written after the columns exist.
 * Not applied by this slice, and refused before anything is written: a rename of a table, a move to another module, a description (the
 * builder keeps none), a config table without a row key or an operational one with one. The data role and the row key are applied by `alterTableInTx` (Task 17).
 */
export const tableApplier: KindApplier = {
  kind: 'table',
  unsupported(change, { current, desired }) {
    if (change.op === 'rename') return 'table_rename';
    if (change.op === 'remove') return undefined;
    const des = desired.tables[change.key]?.table;
    const cur = current.tables[change.key]?.table;
    if (des && cur && cur.module !== des.module) return 'table_module_move';
    if (des && (des.description ?? null) !== (cur?.description ?? null)) return 'table_description';
    // The data role and the row key (Task 17) apply only when the file is coherent: config data names its row key and operational data has none. What
    // the workspace holds decides the rest, inside the transaction (`alterTableInTx`: personal columns, rows already there, links), and a refusal there rolls back.
    if (des && ((des.data === 'config') !== (des.rowKey !== undefined))) return 'table_data_role';
    return undefined;
  },
  async apply(change, env) {
    const key = change.key;
    if (change.op === 'remove') {
      env.st.addPost((await env.svc.tables.archiveTableInTx(env.tx, env.ctx, env.st.tableId(key))).post);
      return;
    }
    const des = env.st.desired.tables[key]?.table;
    if (!des) return;
    if (change.op === 'add') {
      const { id, post } = await env.svc.tables.createTableInTx(env.tx, env.ctx, env.st.moduleId(des.module), {
        key,
        name: des.name,
        singularName: des.singularName,
        recordPrefix: des.recordPrefix,
        ...(des.icon != null ? { icon: des.icon } : {}),
        ...(des.color != null ? { color: des.color } : {}),
      });
      env.st.ids.tables.set(key, id);
      env.st.addPost(post);
    }
    env.st.defer(() => finish(key, env));
  },
};
