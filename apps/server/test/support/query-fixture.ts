import { COLUMN_TYPES, uuidv7, type ColumnDTO, type ColumnOptions, type TableDTO } from '@wb/types';
import { addColumnSql, indexSql } from '../../src/modules/tables/ddl/ddl-builder';
import { indexName, quoteIdent } from '../../src/modules/tables/ddl/physical';
import { adminSql } from './db';
import { columnPhysicalOf, namesOf, newColumnPhysicalName, relOf } from './physical';
import { colReq, makeModule, makeTable, makeWorkspace } from './factories';
import { as } from './http';
import { SEED } from './tokens';

// track-b-query.md "Fixture used by Tasks 3–14": a fresh workspace (alice owner, carol and dave members), module
// `q`, table `vendors` (title `name`) and table `items` with one column per enterable type plus a status column
// added by direct SQL. seedQueryRows still inserts the canonical rows with adminSql on purpose, although A's row endpoints exist now:
// the '' and '{}'/[] cells of the edge-case rows (an empty name/notes, an empty tags array) are values the API refuses or
// normalises, the status column has no workflow, and the suites rely on exact, API-independent row_no order and cell text.
// A's factories have only `makeRowsBulk` (random data), which cannot seed these fixed cells.

export interface QueryFixture {
  ws: string;
  moduleId: string;
  itemsId: string;
  vendorsId: string;
  /** items' columns, by key (includes the `approval` status column added by addStatusColumnForTest). */
  columns: Record<string, ColumnDTO>;
  vendorRows: Record<'V1' | 'V2' | 'V3', string>;
  /** Filled by seedQueryRows, keyed by the row's `name` (the '' row lands at key ''). */
  rowIds: Record<string, string>;
}

/**
 * A `status` column added the way A's DDL would (Task 6), but by direct SQL: the plan's fixture note says
 * `data_columns` row (type 'status', options with the states) + `alter table add column … text` + btree `(c, id)`
 * index. `status_workflow_id` is left null (0004_tables.sql: `status_workflow_id is null or type = 'status'` — no
 * workflow row is required). Returns the new column's id.
 */
export async function addStatusColumnForTest(tableId: string, key: string, states: string[]): Promise<string> {
  const [table] = await adminSql<{ workspace_id: string }>(`select workspace_id from public.data_tables where id = $1`, [tableId]);
  if (!table) throw new Error(`addStatusColumnForTest: unknown table ${tableId}`);
  const ws = table.workspace_id;
  const [{ next }] = await adminSql<{ next: number }>(`select coalesce(max(position), 0) + 1 as next from public.data_columns where table_id = $1`, [tableId]);
  const id = uuidv7();
  const options: ColumnOptions = { choices: states.map((s) => ({ value: s, label: s })) };
  const col: ColumnDTO & { physicalName: string } = {
    id,
    tableId,
    key,
    label: key,
    type: 'status',
    position: next,
    required: false,
    unique: false,
    defaultValue: null,
    options,
    rules: {},
    width: null,
    hidden: false,
    isSystem: false,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    deletedAt: null,
    indexStatus: 'ready',
    calc: null,
    calcStatus: null,
    calcHiddenOverride: false,
    physicalName: newColumnPhysicalName(key),
  };
  await adminSql(
    `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, options)
     values ($1, $2, $3, $4, $4, 'status', $5, $6, $7::jsonb)`,
    [ws, id, tableId, key, col.physicalName, next, JSON.stringify(options)],
  );
  const names = await namesOf(adminSql, tableId);
  for (const stmt of addColumnSql(names, col)) await adminSql(stmt);
  for (const stmt of indexSql(names, col)) await adminSql(stmt);
  return id;
}

/**
 * Generic version of addStatusColumnForTest for any REGISTERED column type (Rev 7 H10, Task 15b): a `data_columns` row,
 * `alter table add column <descriptor.storage.pgType>` and the descriptor's indexes, all by direct SQL. It reads the
 * physical facts from COLUMN_TYPES, not from A's type map (A's DDL builder does not know a registered type), so it
 * works for a type registered in the test only. Returns the new column's id.
 */
export async function addColumnForTest(tableId: string, key: string, type: string): Promise<string> {
  const d = COLUMN_TYPES.get(type);
  const [table] = await adminSql<{ workspace_id: string }>(`select workspace_id from public.data_tables where id = $1`, [tableId]);
  if (!table) throw new Error(`addColumnForTest: unknown table ${tableId}`);
  const ws = table.workspace_id;
  const [{ next }] = await adminSql<{ next: number }>(`select coalesce(max(position), 0) + 1 as next from public.data_columns where table_id = $1`, [tableId]);
  const id = uuidv7();
  const phys = newColumnPhysicalName(key);
  await adminSql(
    `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position)
     values ($1, $2, $3, $4, $4, $5, $6, $7)`,
    [ws, id, tableId, key, type, phys, next],
  );
  const rel = await relOf(adminSql, tableId);
  const c = quoteIdent(phys);
  await adminSql(`alter table ${rel} add column ${c} ${d.storage.pgType}`);
  for (const kind of d.storage.indexes) {
    const name = quoteIdent(indexName(id, kind === 'btree' ? 'b' : kind));
    await adminSql(
      kind === 'btree' ? `create index ${name} on ${rel} (${c}, id)` : kind === 'trgm' ? `create index ${name} on ${rel} using gin (${c} extensions.gin_trgm_ops)` : `create index ${name} on ${rel} using gin (${c})`,
    );
  }
  return id;
}

/** Sets one column's value on the rows found by their `name` (`''` = the row with an empty name); values by direct SQL. */
export async function setCells(tableId: string, key: string, byName: Record<string, unknown>): Promise<void> {
  const [table] = await adminSql<{ workspace_id: string }>(`select workspace_id from public.data_tables where id = $1`, [tableId]);
  if (!table) throw new Error(`setCells: unknown table ${tableId}`);
  const [col] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]);
  const [nameCol] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'name'`, [tableId]);
  if (!col || !nameCol) throw new Error(`setCells: unknown column ${key}`);
  const rel = await relOf(adminSql, tableId);
  for (const [name, value] of Object.entries(byName)) {
    await adminSql(`update ${rel} set ${quoteIdent(col.physical_name)} = $1 where ${quoteIdent(nameCol.physical_name)} = $2`, [value, name]);
  }
}

/** V1/V2/V3 vendor rows, inserted directly (no row write endpoint yet); the title column is `name`. */
async function seedVendorRows(ws: string, vendorsId: string, nameColumnId: string): Promise<Record<'V1' | 'V2' | 'V3', string>> {
  const rel = await relOf(adminSql, vendorsId);
  const col = quoteIdent(await columnPhysicalOf(adminSql, nameColumnId));
  const names: Record<'V1' | 'V2' | 'V3', string> = { V1: 'V1 Acme', V2: 'V2 Beta', V3: 'V3 Gamma' };
  const ids = {} as Record<'V1' | 'V2' | 'V3', string>;
  for (const key of ['V1', 'V2', 'V3'] as const) {
    const [row] = await adminSql<{ id: string }>(`insert into ${rel} (${col}) values ($1) returning id`, [names[key]]);
    ids[key] = row!.id;
  }
  return ids;
}

/** Builds the workspace, module, `vendors` and `items` tables (through A's real API) and the `approval` status column. */
export async function makeQueryFixture(): Promise<QueryFixture> {
  const wsRec = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
  const ws = wsRec.id;
  const mod = await makeModule(ws, 'alice', 'q');

  const vendors = await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name', label: 'Name' })], { moduleId: mod.id });
  const vendorsNameCol = vendors.columns.find((c) => c.key === 'name')!;
  await as('alice').patch(`/v1/tables/${vendors.id}`).send({ titleColumnId: vendorsNameCol.id });

  const items = await makeTable(
    ws,
    'alice',
    'items',
    [
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('long_text', { key: 'notes', label: 'Notes' }),
      colReq('email', { key: 'email', label: 'Email' }),
      colReq('url', { key: 'site', label: 'Site' }),
      colReq('phone', { key: 'phone', label: 'Phone' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
      colReq('currency', { key: 'price', label: 'Price' }),
      colReq('date', { key: 'due', label: 'Due' }),
      colReq('datetime', { key: 'at', label: 'At' }),
      colReq('checkbox', { key: 'done', label: 'Done' }),
      colReq('single_select', {
        key: 'stage',
        label: 'Stage',
        options: { choices: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }] },
      }),
      colReq('multi_select', {
        key: 'tags',
        label: 'Tags',
        options: { choices: [{ value: 'x', label: 'x' }, { value: 'y', label: 'y' }, { value: 'z', label: 'z' }] },
      }),
      colReq('member', { key: 'owner', label: 'Owner' }),
      colReq('link', { key: 'vendor', label: 'Vendor', linkTableId: vendors.id }),
      colReq('file', { key: 'doc', label: 'Doc' }),
    ],
    { moduleId: mod.id },
  );
  const itemsNameCol = items.columns.find((c) => c.key === 'name')!;
  await as('alice').patch(`/v1/tables/${items.id}`).send({ titleColumnId: itemsNameCol.id });

  await addStatusColumnForTest(items.id, 'approval', ['draft', 'review', 'done']);

  const final = await as('alice').get(`/v1/tables/${items.id}`);
  if (final.status !== 200) throw new Error(`makeQueryFixture: GET items failed: ${final.status} ${JSON.stringify(final.body)}`);
  const columns: Record<string, ColumnDTO> = {};
  for (const c of (final.body as TableDTO).columns) columns[c.key] = c;

  const vendorRows = await seedVendorRows(ws, vendors.id, vendorsNameCol.id);

  return { ws, moduleId: mod.id, itemsId: items.id, vendorsId: vendors.id, columns, vendorRows, rowIds: {} };
}

interface Cell {
  value: unknown;
  /** Explicit cast for the placeholder (e.g. 'text[]', 'jsonb'); most columns need none (INSERT infers the type). */
  cast?: string;
}
const v = (value: unknown, cast?: string): Cell => ({ value, cast });

/** Inserts the plan's five canonical `items` rows directly (adminSql), in row_no order (1–5). */
export async function seedQueryRows(fx: QueryFixture): Promise<void> {
  const rel = await relOf(adminSql, fx.itemsId);
  const physByKey = new Map<string, string>();
  for (const [key, c] of Object.entries(fx.columns)) physByKey.set(key, await columnPhysicalOf(adminSql, c.id));
  const phys = (key: string): string => {
    const name = physByKey.get(key);
    if (!name) throw new Error(`seedQueryRows: unknown column ${key}`);
    return name;
  };

  const insertRow = async (cells: Record<string, Cell>): Promise<string> => {
    const byPhysical: Record<string, Cell> = {};
    for (const [key, cell] of Object.entries(cells)) byPhysical[phys(key)] = cell;
    const keys = Object.keys(byPhysical);
    const cols = keys.map((k) => quoteIdent(k)).join(', ');
    const placeholders = keys.map((k, i) => `$${i + 1}${byPhysical[k]!.cast ? `::${byPhysical[k]!.cast}` : ''}`).join(', ');
    const params = keys.map((k) => byPhysical[k]!.value);
    const [row] = await adminSql<{ id: string }>(`insert into ${rel} (${cols}) values (${placeholders}) returning id`, params);
    return row!.id;
  };

  const carol = SEED.users.carol;
  const dave = SEED.users.dave;

  const apple = await insertRow({
    name: v('apple'),
    notes: v('red fruit'),
    email: v('apple@example.com'),
    site: v('https://apple.example.io'),
    phone: v('+1-555-0100'),
    amount: v(10),
    price: v(9.99),
    due: v('2026-09-21'),
    at: v('2026-09-26T20:00:00Z'),
    done: v(true),
    stage: v('a'),
    tags: v(['x', 'y'], 'text[]'),
    owner: v(carol),
    vendor: v(fx.vendorRows.V1),
    approval: v('draft'),
    doc: v(JSON.stringify([{ path: 'test/apple-invoice.pdf', name: 'invoice.pdf', size: 1234, mime: 'application/pdf' }]), 'jsonb'),
  });
  const grape = await insertRow({
    name: v('grape'),
    notes: v(null),
    email: v('grape@example.com'),
    site: v('https://grape.example.com'),
    phone: v('+1-555-0200'),
    amount: v(20),
    price: v(10.0),
    due: v('2026-09-27'),
    at: v('2026-09-27T10:00:00Z'),
    done: v(false),
    stage: v('b'),
    tags: v(['y'], 'text[]'),
    owner: v(dave),
    vendor: v(fx.vendorRows.V2),
    approval: v('review'),
    doc: v(null, 'jsonb'),
  });
  const banana = await insertRow({
    name: v('banana'),
    notes: v('yellow'),
    email: v(null),
    site: v(null),
    phone: v(null),
    amount: v(null),
    price: v(null),
    due: v(null),
    at: v(null),
    done: v(null),
    stage: v(null),
    tags: v(null, 'text[]'),
    owner: v(null),
    vendor: v(null),
    approval: v(null),
    doc: v(null, 'jsonb'),
  });
  const applePie = await insertRow({
    name: v('Apple pie'),
    notes: v('dessert'),
    email: v(null),
    site: v(null),
    phone: v('ext_100'),
    amount: v(30),
    price: v(10.01),
    due: v('2026-09-01'),
    at: v('2026-08-31T23:00:00Z'),
    done: v(true),
    stage: v('a'),
    tags: v(['x', 'z'], 'text[]'),
    owner: v(carol),
    vendor: v(fx.vendorRows.V1),
    approval: v('done'),
    doc: v(null, 'jsonb'),
  });
  const empty = await insertRow({
    name: v(''),
    notes: v(''),
    email: v(null),
    site: v(null),
    phone: v('x\\y'),
    amount: v(20),
    price: v(10),
    due: v('2026-10-05'),
    at: v('2026-10-05T00:00:00Z'),
    done: v(false),
    stage: v('c'),
    tags: v([], 'text[]'),
    owner: v(dave),
    vendor: v(fx.vendorRows.V3),
    approval: v('review'),
    doc: v(null, 'jsonb'),
  });

  fx.rowIds.apple = apple;
  fx.rowIds.grape = grape;
  fx.rowIds.banana = banana;
  fx.rowIds['Apple pie'] = applePie;
  fx.rowIds[''] = empty;

  // Rows insert with created_by/updated_by null (wb_row_before sets them from the session's wb.actor, unset for a
  // superuser insert); this maintenance update sets them without touching any c_* column, so it does not bump
  // `version` or write row_history (wb_row_before only reacts to c_* / archived_at changes).
  await adminSql(`update ${rel} set created_by = $1, updated_by = $1 where id = any($2::uuid[])`, [
    SEED.users.alice,
    [apple, grape, banana, applePie, empty],
  ]);
}

/**
 * Refills B's `@RateLimit` buckets (`route:query-*`) for every workspace this run created. Suites that fire dozens of
 * exports or searches at one workspace call it in `beforeEach`; the limit itself is tested in query_decorators.int-spec.ts.
 */
export async function resetQueryRateBuckets(): Promise<void> {
  await adminSql(`delete from public.rate_buckets where bucket_key like 'route:query-%'`);
}
