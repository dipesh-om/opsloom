// The uuid columns of an included table that are not users, and the person references inside json. Together with the `user` lists in
// table-lists.ts they place every uuid and uuid[] column that is not a foreign key; the catalog integration test fails for a column on none.
import type { CatalogColumn } from './catalog';
import { EXCLUDED, INCLUDED } from './table-lists';

/** Plain ids (not users), copied as they are: column -> what it points at (a table, or a note when no table holds it). */
export const PLAIN: Record<string, Record<string, string>> = {
  'public.audit_log': {
    trace_id: 'a trace id (no table holds it)',
  },
  'public.config_deployments': {
    api_key_id: 'public.api_keys (not exported; the import drops the key)',
  },
  'public.connectors': {
  },
  'public.data_columns': {
    calc_cursor: 'a row of a data table (data_<key>)',
    calc_run: 'a recalculation run id (no table holds it)',
  },
  'public.data_table_keys': {
    column_ids: 'public.data_columns',
  },
  'public.events': {
    emitter_id: 'public.emitters',
    root_run_id: 'public.workflow_runs',
    row_id: 'a row of a data table (data_<key>)',
    run_id: 'public.workflow_runs',
    table_id: 'public.data_tables',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.inflow_connections': {
  },
  'public.inflow_runs': {
    approved_run_id: 'public.inflow_runs',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.integration_calls': {
    row_id: 'a row of a data table (data_<key>)',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.ledger_accounts': {
    owner_row_id: 'a row of a data table (data_<key>)',
    owner_table_id: 'public.data_tables',
  },
  'public.ledger_entries': {
    run_id: 'public.workflow_runs',
    transfer_group: 'a transfer group id (no table holds it)',
  },
  'public.notifications': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.payment_connectors': {
  },
  'public.payment_requests': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.payment_terminals': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.reports': {
    source_table_ids: 'public.data_tables',
  },
  'public.row_assignees': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.row_attachments': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.row_comments': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.row_file_uploads': {
    column_id: 'public.data_columns',
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.row_followers': {
    row_id: 'a row of a data table (data_<key>)',
  },
  'public.row_history': {
    migration_batch_id: 'public.migration_batches (not exported; no foreign key, the history row keeps the id)',
    row_id: 'a row of a data table (data_<key>)',
    run_id: 'public.workflow_runs',
    sync_run_id: 'public.inflow_runs',
  },
  'public.rule_usages': {
    consumer_id: 'the row named by consumer_kind (a column, row check, sync, workflow version, form version or rule)',
  },
  'public.run_history': {
    from_state_id: 'public.states',
    to_state_id: 'public.states',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.run_timers': {
    trace_id: 'a trace id (no table holds it)',
  },
  'public.trace_keys': {
    ref_id: 'the run, job or sync named by key_kind',
    row_id: 'a row of a data table (data_<key>)',
    table_id: 'public.data_tables',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.trace_links': {
    from_id: 'the record named by from_kind / to_kind',
    to_id: 'the record named by from_kind / to_kind',
    to_table_id: 'public.data_tables',
    trace_id: 'a trace id (no table holds it)',
  },
  'public.workflow_runs': {
    row_id: 'a row of a data table (data_<key>)',
    trace_id: 'a trace id (no table holds it)',
  },
};

/** A person reference inside a json value: `path` is a list of keys from the root of the column; `*` is every value of that object. */
export interface JsonPath {
  table: string;
  column: string;
  path: string[];
}

/** Json values that can hold a user id. The mapper replaces a uuid string at one of these paths only when it is a key of the map. */
export const JSON_PATHS: JsonPath[] = [
  { table: 'public.workspace_members', column: 'attributes', path: ['*'] }, // a `member` attribute (for example reports_to) stores the user id
  { table: 'public.workflow_test_samples', column: 'actor', path: ['id'] }, // the recorded actor: id, roles, attributes
  { table: 'public.workflow_test_samples', column: 'actor', path: ['attributes', '*'] }, // a member attribute of the recorded actor
];

/** Json that carries user ids on purpose and is copied unchanged, with the reason. */
export const JSON_PLAIN: { table: string; column: string; reason: string }[] = [
  { table: 'public.row_history', column: 'changes', reason: 'history keeps who acted then' },
  { table: 'public.run_history', column: 'changes', reason: 'history keeps who acted then' },
];

/** Foreign keys to these tables point at a person, so the column must be on `user`. */
// a person is also a foreign key to a member of the workspace
const USER_TABLES = ['public.profiles', 'identity.users', 'public.workspace_members'];

/**
 * Every uuid and uuid[] column of an included table is a foreign key (to a table of the same workspace), on `user`, on `plain` with the
 * table it points at, generated or dropped. A foreign key to a user table must be on `user`.
 */
export function uuidColumnProblems(columns: CatalogColumn[]): string[] {
  const problems: string[] = [];
  for (const c of columns) {
    const inc = INCLUDED[c.table];
    if (!inc || (c.type !== 'uuid' && c.type !== 'uuid[]') || c.column === 'id') continue; // a table's own id is the row's identity, not a reference
    if (inc.drop && c.column in inc.drop) continue; // not exported: the target takes the default
    const isUser = inc.user?.includes(c.column) ?? false;
    if (c.fk !== null && c.fk !== undefined) {
      for (const fk of c.fk.split(',')) {
        if (c.column === 'workspace_id') continue; // the workspace itself, and the first column of the composite foreign keys
        if (USER_TABLES.includes(fk)) {
          if (!isUser) problems.push(`column ${c.table}.${c.column} points at ${fk} and is not on user`);
        } else if (EXCLUDED[fk]) problems.push(`column ${c.table}.${c.column} points at ${fk}, which is not exported: drop the column in table-lists.ts`);
      }
      continue;
    }
    const placed = isUser || PLAIN[c.table]?.[c.column] !== undefined || (inc.generated?.includes(c.column) ?? false);
    if (!placed) {
      problems.push(
        `column ${c.table}.${c.column} (${c.type}) is not a foreign key and is on none of user, plain, generated: add it to table-lists.ts (user) or user-columns.ts (PLAIN, with the table it points at)`,
      );
    }
  }
  return problems;
}

/** PLAIN against the whole catalog: an entry for a column that is gone, or that is also on user or drop. */
export function plainProblems(columns: CatalogColumn[]): string[] {
  const problems: string[] = [];
  const byTable = new Map<string, Set<string>>();
  for (const c of columns) byTable.set(c.table, (byTable.get(c.table) ?? new Set()).add(c.column));
  for (const [table, cols] of Object.entries(PLAIN)) {
    const inc = INCLUDED[table];
    for (const column of Object.keys(cols)) {
      if (byTable.has(table) && !byTable.get(table)!.has(column)) problems.push(`column ${table}.${column} is on PLAIN but not in the catalog`);
      if (inc?.user?.includes(column) || (inc?.drop && column in inc.drop)) problems.push(`column ${table}.${column} is on PLAIN and also on user or drop`);
    }
  }
  return problems;
}
