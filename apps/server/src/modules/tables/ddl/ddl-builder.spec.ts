import { COLUMN_TYPES, type ColumnDTO, type ColumnType, type TableDTO, type TableMeta } from '@wb/types';
import {
  addColumnSql,
  createTableSql,
  dropIndexesSql,
  dropOptionsCheckSql,
  dropRequiredSql,
  dropUniqueSql,
  dropShadowColumnSql,
  dropShadowTriggerSql,
  dropWorkspaceSchemaSql,
  indexSql,
  optionsCheckSql,
  requiredSql,
  shadowColumnSql,
  shadowMarkerSql,
  shadowTriggerSql,
  systemIndexesSql,
  uniqueIndexSql,
  triggersSql,
  workspaceSchemaSql,
} from './ddl-builder';
import { shadowColumnName, shadowIndexName, shadowTriggerName } from './physical';
import { conversion } from './type-change';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const TID = '0199a0b2-7c1e-7d3a-9f00-000000000001';
const TID2 = '0199a0b2-7c1e-7d3a-9f00-000000000002';
const SCHEMA = 'data_acme';
/** The stored names of the table under test (readable: the key is the physical name). */
const T = { id: TID, schema: SCHEMA, physicalName: 'orders' };
const T2 = { id: TID2, schema: SCHEMA, physicalName: 'vendors' };

type PhysCol = ColumnDTO & { physicalName: string };
let seq = 0;
function col(type: ColumnType, over: Partial<PhysCol> = {}): PhysCol {
  seq += 1;
  const id = over.id ?? `0199a0b2-7c1e-7d3a-9f00-${String(seq).padStart(12, '0')}`;
  return {
    id,
    tableId: TID,
    key: `${type}_${seq}`,
    label: type,
    type,
    position: seq,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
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
    physicalName: `c_${id.replace(/-/g, '')}`, // any stored name works: the builders echo it (readable keys: see the last test)
    ...over,
  };
}
function meta(cols: PhysCol[]): TableMeta {
  const table = { id: TID, workspaceId: WS, columns: cols } as unknown as TableDTO;
  return {
    table,
    schema: SCHEMA,
    physicalName: 'orders',
    columnsByKey: new Map(cols.map((c) => [c.key, c])),
    schemaVersion: 1,
    hasRowSubscribers: false,
    rowSequence: `${SCHEMA}.s_${TID.replace(/-/g, '')}`,
  };
}
const QT = `"data_acme"."orders"`;

/** Every quoted identifier in the output is a generated name; every literal is a known one. */
function assertOnlyGeneratedIdentifiers(stmts: string[]): void {
  for (const s of stmts) {
    for (const m of s.matchAll(/"([^"]*)"/g)) {
      // ignore identifiers inside the JSON literal of a trigger config
      if (s.includes('execute function')) continue;
      expect(m[1]).toMatch(/^(data|t|c|s|ix|ux|ck|fk)_[0-9a-f]{32}(_[a-z_]+)?$|^(data_acme|orders|vendors)$/);
    }
  }
}

describe('[tables] DDL builder', () => {
  test('workspace schema: owned by wb_ddl, usage for wb_app only; drop cascades', () => {
    const s = workspaceSchemaSql(SCHEMA).join('\n');
    expect(s).toContain('create schema if not exists "data_acme" authorization wb_ddl');
    expect(s).toContain('grant usage on schema "data_acme" to wb_app');
    expect(s).toContain('revoke all on schema "data_acme" from public, anon, authenticated');
    expect(s).not.toMatch(/grant [^\n]*(anon|authenticated)/);
    expect(dropWorkspaceSchemaSql(SCHEMA)).toEqual(['drop schema if exists "data_acme" cascade']);
    expect(() => workspaceSchemaSql('No Good')).toThrow();
  });

  test('createTable has the §2.4 shape', () => {
    const stmts = createTableSql(T, WS);
    const s = stmts.join('\n');
    for (const frag of [
      'id uuid primary key default private.uuid_v7()',
      'row_no bigint not null',
      'version int not null default 1',
      'archived_at timestamptz',
      'search_text text',
      '_external_key text',
      '_source_id uuid',
      '_row_hash text',
      '_last_seen_sync_run uuid',
      'enable row level security',
      'grant select, insert, update on',
      'to wb_app',
    ])
      expect(s).toContain(frag);
    expect(s).toMatch(/create unique index "ux_[0-9a-f]{32}_row_no"/);
    expect(s).toMatch(/create sequence "data_acme"\."s_[0-9a-f]{32}" as bigint/); // Rev 7 H4
    expect(s).toMatch(/row_no bigint not null default nextval\('"data_acme"\."s_[0-9a-f]{32}"'::regclass\)/);
    expect(s).toMatch(/alter sequence .* owned by .*\.row_no/);
    expect(s).toMatch(/grant usage on sequence .* to wb_app/);
    expect(s).toContain('where _external_key is not null');
    // pg_trgm lives in schema extensions (0001), so the opclass is schema-qualified
    expect(s).toMatch(/using gin \(search_text (extensions\.)?gin_trgm_ops\)/);
    expect(s).toMatch(
      /create policy tenant_wall .* to wb_app using \(\(select private\.is_member\('aaaaaaaa-0000-0000-0000-000000000001'::uuid\)\)\)/s,
    );
    expect(s).toContain(
      "with check ((select private.is_member('aaaaaaaa-0000-0000-0000-000000000001'::uuid)))",
    );
    expect(s).toContain('for all to wb_app');
    expect(s).not.toMatch(/grant .* (anon|authenticated)/);
    expect(s).not.toMatch(/grant [^\n]*delete/);
    assertOnlyGeneratedIdentifiers(stmts);
  });

  test('createTable orders the sequence first and the columns as §2.4', () => {
    const stmts = createTableSql(T, WS);
    expect(stmts[0]).toMatch(/^create sequence/);
    expect(stmts[1]).toMatch(/^create table/);
    const cols = [...stmts[1].matchAll(/^\s+([a-z_]+) /gm)].map((m) => m[1]);
    expect(cols).toEqual([
      'id', 'row_no', 'created_at', 'created_by', 'updated_at', 'updated_by', 'version', 'archived_at',
      'search_text', '_external_key', '_source_id', '_row_hash', '_last_seen_sync_run',
    ]);
    expect(s(stmts)).toContain(`create unique index "ux_0199a0b27c1e7d3a9f00000000000001_ext" on ${QT} (_source_id, _external_key)`);
  });

  test('system indexes are (column, id) btrees', () => {
    const s = systemIndexesSql(T);
    expect(s).toEqual([
      `create index "ix_0199a0b27c1e7d3a9f00000000000001_created_at" on ${QT} (created_at, id)`,
      `create index "ix_0199a0b27c1e7d3a9f00000000000001_updated_at" on ${QT} (updated_at, id)`,
      `create index "ix_0199a0b27c1e7d3a9f00000000000001_created_by" on ${QT} (created_by, id)`,
      `create index "ix_0199a0b27c1e7d3a9f00000000000001_updated_by" on ${QT} (updated_by, id)`,
    ]);
  });

  test('indexSql on a system column indexes its fixed column; auto_number relies on ux_<table>_row_no', () => {
    expect(indexSql(T, col('updated_by', { isSystem: true, physicalName: 'updated_by' }))).toEqual([
      `create index "ix_0199a0b27c1e7d3a9f00000000000001_updated_by" on ${QT} (updated_by, id)`,
    ]);
    expect(indexSql(T, col('auto_number', { isSystem: true, physicalName: 'row_no' }))).toEqual([]);
  });

  test('btree indexes are (column, id) for keyset paging', () =>
    expect(indexSql(T, col('number')).join('\n')).toMatch(/\("c_[0-9a-f]{32}", id\)/));

  test('text gets btree + trigram, multi_select gin, file nothing', () => {
    const c = col('text');
    const hex = c.id.replace(/-/g, '');
    expect(indexSql(T, c)).toEqual([
      `create index "ix_${hex}_b" on ${QT} ("c_${hex}", id)`,
      `create index "ix_${hex}_trgm" on ${QT} using gin ("c_${hex}" extensions.gin_trgm_ops)`,
    ]);
    const m = col('multi_select');
    const mh = m.id.replace(/-/g, '');
    expect(indexSql(T, m)).toEqual([`create index "ix_${mh}_gin" on ${QT} using gin ("c_${mh}")`]);
    expect(indexSql(T, col('file'))).toEqual([]);
  });

  test('indexSql can build concurrently (Task 15a)', () =>
    expect(indexSql(T, col('date'), { concurrently: true })[0]).toMatch(/^create index concurrently "ix_/));

  test('addColumn adds one physical column of the mapped type', () => {
    const c = col('currency');
    expect(addColumnSql(T, c)).toEqual([`alter table ${QT} add column "${c.physicalName}" numeric(18,2)`]);
    expect(addColumnSql(T, col('multi_select'))[0]).toMatch(/ text\[\]$/);
  });

  describe('a registered descriptor pgType is allow-listed before it reaches DDL (Task 15f)', () => {
    const base = COLUMN_TYPES.get('number');
    test.each([
      'text; drop table x',
      'uuid references x',
      'text default 1',
      'smallint check (true)',
      'text collate "C"',
      'Text',
      '',
      'numeric(18,2) not null',
    ])('%j → refused', (pgType) => {
      const off = COLUMN_TYPES.register({ ...base, type: 'pg_probe', storage: { ...base.storage, pgType } });
      try {
        expect(() => addColumnSql(T, col('pg_probe' as ColumnType))).toThrow(/not an allowed Postgres type/);
        expect(() => indexSql(T, col('pg_probe' as ColumnType))).toThrow(/not an allowed Postgres type/);
      } finally {
        off();
      }
    });
    test.each(['smallint', 'int4', 'numeric(10, 3)', 'varchar(40)', 'text[]', 'double precision', 'timestamp with time zone'])('%j → accepted', (pgType) => {
      const off = COLUMN_TYPES.register({ ...base, type: 'pg_probe', storage: { ...base.storage, pgType } });
      try {
        const c = col('pg_probe' as ColumnType);
        expect(addColumnSql(T, c)).toEqual([`alter table ${QT} add column "${c.physicalName}" ${pgType}`]);
      } finally {
        off();
      }
    });
    test('an unknown index kind is refused', () => {
      const off = COLUMN_TYPES.register({ ...base, type: 'pg_probe', storage: { ...base.storage, indexes: ['hash' as 'btree'] } });
      try {
        expect(() => indexSql(T, col('pg_probe' as ColumnType))).toThrow(/unknown index kind/);
      } finally {
        off();
      }
    });
    test('an unregistered type is refused', () => expect(() => addColumnSql(T, col('nope' as ColumnType))).toThrow(/unknown_column_type/));
  });

  test('link columns get a FK with the chosen on-delete', () => {
    expect(addColumnSql(T, col('link', { linkOnDelete: 'set_null' }), T2).join('\n')).toMatch(
      /references "data_acme"\."vendors"\(id\) on delete set null/,
    );
    expect(addColumnSql(T, col('link', { linkOnDelete: 'restrict' }), T2)[0]).toMatch(/on delete restrict$/);
    expect(addColumnSql(T, col('link', { linkOnDelete: 'cascade' }), T2)[0]).toMatch(/on delete cascade$/);
    const c = col('link');
    expect(addColumnSql(T, c, T2)[0]).toBe(
      `alter table ${QT} add column "${c.physicalName}" uuid constraint "fk_${c.id.replace(/-/g, '')}" references "data_acme"."vendors"(id) on delete set null`,
    );
    expect(() => addColumnSql(T, col('link'))).toThrow(/target/);
  });

  test('addColumn refuses system types and an invalid physical name', () => {
    expect(() => addColumnSql(T, col('created_at'))).toThrow();
    expect(() => addColumnSql(T, col('text', { physicalName: 'c_x"; drop' }))).toThrow();
  });

  test('optionsCheckSql rebuilds the choice check with escaped literals', () => {
    const c = col('single_select', { options: { choices: [{ value: 'a', label: 'A' }, { value: "o'brien", label: 'O' }] } });
    const hex = c.id.replace(/-/g, '');
    expect(optionsCheckSql(T, c)).toEqual([
      `alter table ${QT} drop constraint if exists "ck_${hex}_opts"`,
      `alter table ${QT} add constraint "ck_${hex}_opts" check ("c_${hex}" = any (array['a', 'o''brien']::text[]))`,
    ]);
    const m = col('multi_select', { options: { choices: [{ value: 'x', label: 'X' }] } });
    expect(optionsCheckSql(T, m)[1]).toMatch(/check \("c_[0-9a-f]{32}" <@ array\['x'\]::text\[\]\)$/);
    expect(optionsCheckSql(T, col('status'))).toHaveLength(1); // no choices yet → only the drop
    expect(() => optionsCheckSql(T, col('text'))).toThrow();
  });

  test('requiredSql: not null, plus a non-empty check for multi_select and file', () => {
    const c = col('text');
    const hex = c.id.replace(/-/g, '');
    expect(requiredSql(T, c)).toEqual([`alter table ${QT} alter column "c_${hex}" set not null`]);
    const m = col('multi_select');
    const mh = m.id.replace(/-/g, '');
    expect(requiredSql(T, m)).toEqual([
      `alter table ${QT} alter column "c_${mh}" set not null`,
      `alter table ${QT} add constraint "ck_${mh}_req" check (cardinality("c_${mh}") > 0)`,
    ]);
    const f = col('file');
    expect(requiredSql(T, f)[1]).toMatch(/check \(jsonb_array_length\("c_[0-9a-f]{32}"\) > 0\)$/);
    expect(() => requiredSql(T, col('created_at', { isSystem: true, physicalName: 'created_at' }))).toThrow();
  });

  test('uniqueIndexSql: ux_<col> on lower(btrim(c)) for text-likes, (c) otherwise; refused for multi_select/file/status/checkbox', () => {
    for (const type of ['text', 'long_text', 'email', 'url', 'phone'] as const) {
      const c = col(type);
      const hex = c.id.replace(/-/g, '');
      expect(uniqueIndexSql(T, c)).toEqual([`create unique index "ux_${hex}" on ${QT} (lower(btrim("c_${hex}")))`]);
    }
    const n = col('number');
    const nh = n.id.replace(/-/g, '');
    expect(uniqueIndexSql(T, n)).toEqual([`create unique index "ux_${nh}" on ${QT} ("c_${nh}")`]);
    expect(uniqueIndexSql(T, col('date'), { concurrently: true })[0]).toMatch(/^create unique index concurrently "ux_/);
    for (const type of ['multi_select', 'file', 'status', 'checkbox'] as const) expect(() => uniqueIndexSql(T, col(type))).toThrow();
  });

  test('optionsCheckSql notValid adds the check not valid', () => {
    const c = col('status', { options: { choices: [{ value: 'draft', label: 'Draft' }] } });
    expect(optionsCheckSql(T, c, { notValid: true })[1]).toMatch(/check \("c_[0-9a-f]{32}" = any \(array\['draft'\]::text\[\]\)\) not valid$/);
  });

  test('dropRequiredSql drops not null and the non-empty check; dropUniqueSql drops uq_<col> and ux_<col>', () => {
    const c = col('multi_select');
    const hex = c.id.replace(/-/g, '');
    expect(dropRequiredSql(T, c)).toEqual([
      `alter table ${QT} alter column "c_${hex}" drop not null`,
      `alter table ${QT} drop constraint if exists "ck_${hex}_req"`,
    ]);
    expect(dropUniqueSql(T, c)).toEqual([
      `alter table ${QT} drop constraint if exists "uq_${hex}"`,
      `drop index if exists "data_acme"."ux_${hex}"`,
    ]);
    const sys = col('created_at', { isSystem: true, physicalName: 'created_at' });
    expect(() => dropRequiredSql(T, sys)).toThrow();
    expect(() => dropUniqueSql(T, sys)).toThrow();
  });

  test('dropIndexesSql drops the current type’s per-type indexes only (Task 8)', () => {
    const text = col('text');
    const th = text.id.replace(/-/g, '');
    expect(dropIndexesSql(T, text)).toEqual([
      `drop index if exists "data_acme"."ix_${th}_b"`,
      `drop index if exists "data_acme"."ix_${th}_trgm"`,
    ]);
    const multi = col('multi_select');
    expect(dropIndexesSql(T, multi)).toEqual([`drop index if exists "data_acme"."ix_${multi.id.replace(/-/g, '')}_gin"`]);
    const file = col('file');
    expect(dropIndexesSql(T, file)).toEqual([]); // no indexes for file
    const sys = col('created_at', { isSystem: true, physicalName: 'created_at' });
    expect(() => dropIndexesSql(T, sys)).toThrow();
  });

  test('dropOptionsCheckSql drops ck_<col>_opts without adding a replacement', () => {
    const c = col('single_select');
    const hex = c.id.replace(/-/g, '');
    expect(dropOptionsCheckSql(T, c)).toEqual([`alter table ${QT} drop constraint if exists "ck_${hex}_opts"`]);
  });

  test('triggersSql passes the search and key config', () => {
    const s = triggersSql(meta([col('text', { key: 'name' }), col('number', { key: 'amount' })])).join('\n');
    expect(s).toContain('"search":["c_');
    expect(s).toContain('"name"');
    expect(s).toContain('wb_row_before');
    expect(s).toContain('wb_row_after');
  });

  test('[security] triggersSql lists the sensitive columns (row history never records their cell) and leaves the list out otherwise', () => {
    const none = triggersSql(meta([col('text', { key: 'name' })])).join('\n');
    expect(none).not.toContain('"sensitive"');
    const s = triggersSql(meta([col('text', { key: 'name' }), col('sensitive', { key: 'uid' })])).join('\n');
    expect(s).toMatch(/"sensitive":\["c_[0-9a-f]+"\]/);
    expect(s).not.toMatch(/"search":\[[^\]]*"c_[0-9a-f]+","c_[0-9a-f]+"/);
  });

  test('triggersSql: exact statements; system and deleted columns are left out; searchable in position order', () => {
    const name = col('text', { key: 'name', position: 2 });
    const tags = col('multi_select', { key: 'tags', position: 1 });
    const amount = col('number', { key: 'amount', position: 3 });
    const gone = col('text', { key: 'gone', position: 4, deletedAt: '2026-09-27T00:00:00Z' });
    const sys = col('created_at', { key: 'created_at', isSystem: true, physicalName: 'created_at' });
    const stmts = triggersSql(meta([name, tags, amount, gone, sys]));
    const cfg = JSON.stringify({
      ws: WS,
      table: TID,
      search: [tags.physicalName, name.physicalName],
      keys: { [tags.physicalName]: 'tags', [name.physicalName]: 'name', [amount.physicalName]: 'amount' },
    });
    expect(stmts).toEqual([
      `drop trigger if exists wb_row_before on ${QT}`,
      `drop trigger if exists wb_row_after on ${QT}`,
      `create trigger wb_row_before before insert or update on ${QT} for each row execute function private.row_before_write('${cfg}')`,
      `create trigger wb_row_after after insert or update on ${QT} for each row execute function private.row_after_write('${cfg}')`,
    ]);
  });

  test('triggersSql refuses an invalid key or an invalid physical name', () => {
    expect(() => triggersSql(meta([col('text', { key: "x'); drop" })]))).toThrow();
    expect(() => triggersSql(meta([col('text', { physicalName: 'Bad Name' })]))).toThrow();
    const m = meta([col('text')]);
    expect(() => triggersSql({ ...m, table: { ...m.table, workspaceId: 'nope' } })).toThrow();
  });
});

describe('[tables] shadow-column type change fragments (Task 15b)', () => {
  const RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000ff';

  test('the shadow column, its temporary index names and the run marker come from the column id only', () => {
    const c = col('text');
    const hex = c.id.replace(/-/g, '');
    expect(shadowColumnName(c.id)).toBe(`n_${hex}`);
    expect(shadowTriggerName(c.id)).toBe(`wb_shadow_${hex}`);
    expect(shadowIndexName(c.id, 'b')).toBe(`ix_${hex}_b_n`);
    expect(shadowIndexName(c.id, 'ux')).toBe(`ux_${hex}_n`);
    expect(shadowColumnSql(T, c, 'number')).toEqual([`alter table "data_acme"."orders" add column "n_${hex}" numeric`]);
    expect(shadowMarkerSql(T, c, RUN)).toEqual([`comment on column "data_acme"."orders"."n_${hex}" is 'wb_shadow:${RUN}'`]);
    expect(() => shadowMarkerSql(T, c, "x'; drop table t; --")).toThrow();
  });

  test('the trigger assigns the converted value to n_ only, the body is one literal, search_path is empty', () => {
    const c = col('text');
    const hex = c.id.replace(/-/g, '');
    const conv = conversion('text', 'number')!;
    const [fn, trg] = shadowTriggerSql(T, c, conv);
    expect(fn).toContain(`create function "data_acme"."wb_shadow_${hex}"() returns trigger language plpgsql set search_path = ''`);
    expect(fn).toContain(`new."n_${hex}" := case when`);
    expect(fn).toContain(`new."c_${hex}"`);
    expect(trg).toBe(
      `create trigger "wb_shadow_${hex}" before insert or update of "c_${hex}" on "data_acme"."orders" for each row execute function "data_acme"."wb_shadow_${hex}"()`,
    );
    // a choice value with quotes and a backslash stays inside the literal
    const sel = shadowTriggerSql(T, c, conversion('text', 'single_select', { options: ["it's", 'a\\b'] })!)[0];
    expect(sel).toContain("it''''s"); // the inner literal's quote, doubled again by the outer literal
    expect(sel).toMatch(/as E'/);
  });

  test('cleanup drops the trigger before its function and the column; shadow indexes are built on n_ with _n names', () => {
    const c = col('text');
    const hex = c.id.replace(/-/g, '');
    expect(dropShadowTriggerSql(T, c)).toEqual([
      `drop trigger if exists "wb_shadow_${hex}" on "data_acme"."orders"`,
      `drop function if exists "data_acme"."wb_shadow_${hex}"()`,
    ]);
    expect(dropShadowColumnSql(T, c)).toEqual([`alter table "data_acme"."orders" drop column if exists "n_${hex}"`]);
    const n = col('number');
    const nHex = n.id.replace(/-/g, '');
    expect(indexSql(T, n, { concurrently: true, shadow: true })).toEqual([
      `create index concurrently "ix_${nHex}_b_n" on "data_acme"."orders" ("n_${nHex}", id)`,
    ]);
    const u = col('number', { unique: true });
    expect(uniqueIndexSql(T, u, { concurrently: true, shadow: true })[0]).toContain(`unique index concurrently "ux_${u.id.replace(/-/g, '')}_n"`);
  });
});

function s(stmts: string[]): string {
  return stmts.join('\n');
}

describe('[tables] DDL builder reads stored physical names (Task 7a)', () => {
  const HEX = TID.replace(/-/g, '');
  test('createTableSql(schema, physicalName, tableId) names the stored schema and table', () => {
    const sql = createTableSql({ id: TID, schema: 'data_x', physicalName: 'orders' }, WS).join('\n');
    expect(sql).toContain('create table "data_x"."orders"');
    expect(sql).toContain(`"data_x"."s_${HEX}"`);
  });
  test('workspace schema SQL takes the schema name', () => {
    expect(workspaceSchemaSql('data_x')[0]).toContain('"data_x"');
    expect(dropWorkspaceSchemaSql('data_x')[0]).toContain('"data_x"');
  });
  test('stored column and table names reach the DDL (non-hex)', () => {
    const c = col('number', { physicalName: 'amount' });
    expect(addColumnSql({ id: TID, schema: 'data_x', physicalName: 'orders' }, c)[0]).toBe('alter table "data_x"."orders" add column "amount" numeric');
    expect(systemIndexesSql({ id: TID, schema: 'data_x', physicalName: 'orders' })[0]).toContain('on "data_x"."orders"');
    expect(() => addColumnSql({ id: TID, schema: 'data_x', physicalName: 'orders' }, col('number', { physicalName: 'Bad Name' }))).toThrow();
  });
  test('readable keys: a TableMeta names the table, columns keep their key as the physical name', () => {
    const amount = col('number', { key: 'amount', physicalName: 'amount' });
    const m = meta([amount]);
    expect(addColumnSql(m, amount)[0]).toBe('alter table "data_acme"."orders" add column "amount" numeric');
    expect(uniqueIndexSql(m, amount)[0]).toContain('on "data_acme"."orders" ("amount")');
    expect(requiredSql(m, amount)[0]).toBe('alter table "data_acme"."orders" alter column "amount" set not null');
    expect(shadowColumnSql(m, amount, 'text')[0]).toBe(`alter table "data_acme"."orders" add column "n_${amount.id.replace(/-/g, '')}" text`);
  });
});
