import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { selectRowById } from './row-sql';

const ID = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const ROW = '0199a0b2-7c1e-7d3a-9f00-0000000000cc';
// non-hex fixture: the names come from the meta, never from a uuid
const meta = { table: { id: ID }, schema: 'data_x', physicalName: 'orders', schemaVersion: 3 } as never;

const db = new Kysely<unknown>({
  dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
});

describe('[engine] selectRowById names the data table through tableRef', () => {
  test('select * with the guard in the WHERE, ahead of the id test', () => {
    const q = selectRowById(meta, ROW).compile(db);
    expect(q.sql).toBe('select * from "data_x"."orders" where private.assert_schema_version($1::uuid, $2::bigint) and id = $3::uuid');
    expect(q.parameters).toEqual([ID, 3, ROW]);
  });

  test('live adds the archived filter; columns replaces the select list', () => {
    const q = selectRowById(meta, ROW, { live: true, columns: sql`version` }).compile(db);
    expect(q.sql).toBe('select version from "data_x"."orders" where private.assert_schema_version($1::uuid, $2::bigint) and id = $3::uuid and archived_at is null');
  });
});
