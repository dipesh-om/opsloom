// INTERIM (03-interface-resolutions.md "Track K notes", Task 9): stands in for A's `TablesService.createTable`
// (`makeTable`) and row writer (`makeRows`) — Track A had not merged when Track K needed real generated tables to
// prove compiled-scope SQL equals `evalScope` on actual rows. Builds `data_tables` / `data_columns` catalogue rows
// (public schema) and a physical `data_<ws>.t_<hex>` table shaped like spec §2.4 via `adminSql` (the superuser
// admin connection, which — like `postgres` in the migrations — also holds the `wb_ddl` role), closely matching
// A's real DDL builder (track-a-tables-rows.md Task 2: system columns, one `c_<hex>` column per `data_columns` row,
// `unique(row_no)`, a per-table `s_<hex>` sequence, a `tenant_wall` RLS policy that embeds the workspace id as a
// validated literal — the physical table itself carries no `workspace_id` column — grants to `wb_app`, `(col, id)`
// btree / gin indexes) so the parity this proves carries over once K rebases onto A's `makeTable`/`makeRows`
// (03: "K's suites switch to A's makeTable/makeRows where practical"). Not used by production code.
import { randomUUID } from 'node:crypto';
import type { ColumnDTO, ColumnType, TableMeta } from '@wb/types';
import { adminSql } from './db';
import { dataSchemaOf, newColumnPhysicalName, newTablePhysicalName } from './physical';

type MetaColumn = ColumnDTO & { physicalName: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex = (uuid: string): string => uuid.replaceAll('-', '');
const q = (ident: string): string => `"${ident.replaceAll('"', '""')}"`;
const assertUuid = (v: string, what: string): string => {
  if (!UUID_RE.test(v)) throw new Error(`access-tables: ${what} is not a uuid: ${v}`);
  return v;
};

/** spec §2.3 physical type for the column types `makeAccessTable` supports (a subset of A's full `COLUMN_PHYSICAL`). */
const PG_TYPE: Partial<Record<ColumnType, string>> = {
  text: 'text',
  long_text: 'text',
  email: 'text',
  url: 'text',
  phone: 'text',
  single_select: 'text',
  status: 'text',
  number: 'numeric',
  currency: 'numeric(18,2)',
  date: 'date',
  datetime: 'timestamptz',
  checkbox: 'boolean',
  member: 'uuid',
  link: 'uuid',
  multi_select: 'text[]',
};

const SYSTEM: [string, ColumnType][] = [
  ['row_no', 'auto_number'],
  ['created_at', 'created_at'],
  ['updated_at', 'updated_at'],
  ['created_by', 'created_by'],
  ['updated_by', 'updated_by'],
];

function systemColumn(key: string, type: ColumnType, tableId: string, position: number): MetaColumn {
  return {
    id: randomUUID(),
    tableId,
    key,
    label: key,
    type,
    position,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    width: null,
    hidden: false,
    isSystem: true,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: 'ready',
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    physicalName: key,
  };
}

export type AccessColumnSpec = ColumnType | { link: string };

export interface MakeAccessTableOptions {
  /** Reuses an existing module (same module for `orders`/`vendors` in a workspace); a fresh one is created if omitted. */
  moduleId?: string;
  /** Linked tables by the key `{link: '<key>'}` refers to (so `{link: 'vendors'}` resolves `linkTargets.get('vendors')`). */
  linkTargets?: Map<string, TableMeta>;
}

/**
 * Creates a module (or reuses `opts.moduleId`), a `data_tables` catalogue row, one `data_columns` row per entry of
 * `columns`, and the physical `data_<ws>.t_<hex>` table (spec §2.4): the fixed system columns, one `c_<hex>` column
 * per user column typed per §2.3, `unique(row_no)` backed by a per-table `s_<hex>` sequence, a `tenant_wall` RLS
 * policy `using (private.is_member('<ws>'::uuid))` to `wb_app` (matching A's DDL builder, track-a-tables-rows.md
 * Task 2 — the physical table has no `workspace_id` column, so the workspace id is embedded as a validated literal,
 * not compared against a column), `select/insert/update` grants to `wb_app`, and a `(col, id)` btree index per
 * scalar column (`gin` for `multi_select`) so scoped queries plan with an index (Task 9's "no seq scan" case).
 * Owned by `wb_ddl` (the admin connection holds that role, like `postgres` in the migrations).
 */
export async function makeAccessTable(
  ws: string,
  key: string,
  columns: Record<string, AccessColumnSpec>,
  opts: MakeAccessTableOptions = {},
): Promise<TableMeta> {
  assertUuid(ws, 'workspace id');
  const moduleId =
    opts.moduleId ??
    (
      await adminSql<{ id: string }>(`insert into public.modules (workspace_id, key, name) values ($1, $2, $2) returning id`, [
        ws,
        `m_${hex(randomUUID()).slice(0, 12)}`,
      ])
    )[0].id;

  const tableId = randomUUID();
  const physicalName = newTablePhysicalName(key);
  const schema = dataSchemaOf(ws);

  await adminSql(`insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name) values ($1, $2, $3, $4, $4, $5)`, [
    ws,
    tableId,
    moduleId,
    key,
    physicalName,
  ]);

  // A's real `TableCatalog.load` (which this fixture's tables are read through, 03 "Track K notes") expects the five
  // system columns as real `data_columns` rows (`is_system` true, `physical_name` = key) rather than synthesized —
  // A's `TablesService.createTable` writes them the same way (`tables.service.ts`'s `SYSTEM_COLUMNS`).
  const cols: MetaColumn[] = [];
  for (const [k, t] of SYSTEM) {
    const col = systemColumn(k, t, tableId, cols.length);
    await adminSql(
      `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, is_system)
       values ($1, $2, $3, $4, $4, $5, $4, $6, true)`,
      [ws, col.id, tableId, k, t, cols.length],
    );
    cols.push(col);
  }
  const columnDdl: string[] = [];
  const indexDdl: string[] = [];
  let position = SYSTEM.length;

  for (const [colKey, spec] of Object.entries(columns)) {
    const isLink = typeof spec === 'object';
    const type: ColumnType = isLink ? 'link' : spec;
    const linked = isLink ? opts.linkTargets?.get(spec.link) : undefined;
    if (isLink && !linked) throw new Error(`makeAccessTable(${key}): linkTargets is missing '${spec.link}' for column '${colKey}'`);
    const pgType = PG_TYPE[type];
    if (!pgType) throw new Error(`makeAccessTable(${key}): no physical type registered for column type '${type}'`);

    const columnId = randomUUID();
    const physicalColumn = newColumnPhysicalName(colKey);
    const linkTableId = linked?.table.id ?? null;

    await adminSql(
      `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, link_table_id)
       values ($1, $2, $3, $4, $4, $5, $6, $7, $8)`,
      [ws, columnId, tableId, colKey, type, physicalColumn, position, linkTableId],
    );
    cols.push({
      id: columnId,
      tableId,
      key: colKey,
      label: colKey,
      type,
      position,
      required: false,
      unique: false,
      defaultValue: null,
      options: {},
      rules: {},
      width: null,
      hidden: false,
      isSystem: false,
      linkTableId,
      linkOnDelete: isLink ? 'set_null' : null,
      statusWorkflowId: null,
      deletedAt: null,
      indexStatus: 'ready',
      calc: null,
      calcStatus: null,
      calcHiddenOverride: false,
      physicalName: physicalColumn,
    });

    let def = `${q(physicalColumn)} ${pgType}`;
    if (linked) def += ` references ${q(linked.schema)}.${q(linked.physicalName)}(id) on delete set null`;
    columnDdl.push(def);
    indexDdl.push(
      type === 'multi_select'
        ? `create index on ${q(schema)}.${q(physicalName)} using gin (${q(physicalColumn)});`
        : `create index on ${q(schema)}.${q(physicalName)} using btree (${q(physicalColumn)}, id);`,
    );
    position++;
  }

  const sequenceName = `s_${hex(tableId)}`;
  const ddl = `
    set local role wb_ddl;
    create sequence ${q(schema)}.${q(sequenceName)} as bigint minvalue 1 no cycle;
    create table ${q(schema)}.${q(physicalName)} (
      id uuid primary key default private.uuid_v7(),
      row_no bigint not null default nextval('${schema}.${sequenceName}'::regclass),
      created_at timestamptz not null default now(),
      created_by uuid,
      updated_at timestamptz not null default now(),
      updated_by uuid,
      version int not null default 1,
      archived_at timestamptz,
      search_text text,
      _external_key text,
      _source_id uuid,
      _row_hash text,
      _last_seen_sync_run uuid,
      ${columnDdl.map((d) => `${d},`).join('\n      ')}
      unique (row_no)
    );
    alter sequence ${q(schema)}.${q(sequenceName)} owned by ${q(schema)}.${q(physicalName)}.row_no;
    grant usage on sequence ${q(schema)}.${q(sequenceName)} to wb_app;
    create unique index on ${q(schema)}.${q(physicalName)} (_source_id, _external_key) where _external_key is not null;
    ${indexDdl.join('\n    ')}
    alter table ${q(schema)}.${q(physicalName)} enable row level security;
    create policy tenant_wall on ${q(schema)}.${q(physicalName)} for all to wb_app
      using ((select private.is_member('${ws}'::uuid))) with check ((select private.is_member('${ws}'::uuid)));
    grant select, insert, update on ${q(schema)}.${q(physicalName)} to wb_app;
    reset role;
  `;
  await adminSql(ddl);

  return {
    table: {
      id: tableId,
      workspaceId: ws,
      moduleId,
      key,
      name: key,
      singularName: key,
      icon: null,
      color: null,
      position: 0,
      recordPrefix: key.slice(0, 3).toUpperCase(),
      checks: [],
      titleColumnId: null,
      settings: {},
      archivedAt: null,
      ddlInProgress: false,
      columns: cols,
      workflows: [],
    },
    schema,
    physicalName,
    columnsByKey: new Map(cols.map((c) => [c.key, c])),
    schemaVersion: 1,
    hasRowSubscribers: false,
    rowSequence: `${schema}.${sequenceName}`,
  };
}

export interface AccessRowInput {
  /** Defaults to `private.uuid_v7()`. */
  id?: string;
  createdBy?: string | null;
  /** By column key; link accepts the linked row's id, multi_select a string array, date a `YYYY-MM-DD` string. */
  values?: Record<string, unknown>;
}

/** Inserts rows into a table `makeAccessTable` built, returning their ids in input order. */
export async function insertAccessRows(table: TableMeta, rows: AccessRowInput[]): Promise<string[]> {
  const ids: string[] = [];
  for (const row of rows) {
    const cols: string[] = ['created_by'];
    const vals: unknown[] = [row.createdBy ?? null];
    if (row.id) {
      cols.push('id');
      vals.push(row.id);
    }
    for (const [k, v] of Object.entries(row.values ?? {})) {
      const col = table.columnsByKey.get(k);
      if (!col || col.isSystem) throw new Error(`insertAccessRows(${table.table.key}): unknown column '${k}'`);
      cols.push(col.physicalName);
      vals.push(v);
    }
    const list = cols.map((c) => q(c)).join(', ');
    const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
    const [r] = await adminSql<{ id: string }>(
      `insert into ${q(table.schema)}.${q(table.physicalName)} (${list}) values (${placeholders}) returning id`,
      vals,
    );
    ids.push(r.id);
  }
  return ids;
}

/** A `public.row_assignees` row for `rowId` (spec §2.7); `statusColumnId` null = the row-level (not per-status) assignee list. */
export async function assignAccessRow(ws: string, table: TableMeta, rowId: string, userId: string, statusColumnId: string | null = null): Promise<void> {
  await adminSql(`insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id) values ($1, $2, $3, $4, $5)`, [
    ws,
    table.table.id,
    rowId,
    statusColumnId,
    userId,
  ]);
}
