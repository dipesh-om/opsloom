import {
  deletedColumnName,
  constraintName,
  indexName,
  qualifiedName,
  quoteIdent,
  quoteLiteral,
  schemaName,
  sequenceName,
  uuidHex,
  assertPhysicalKey,
  matviewRelSql,
  guards,
  guardsSql,
  tableRef,
  tableRefSql,
} from './physical';
import * as physical from './physical';
import { PostgresDialect, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, Kysely, sql } from 'kysely';

const CID = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const IDENT_RE = /^[a-z0-9_]{1,63}$/;

describe('[tables] physical identifiers', () => {
  test('the schema is data_<workspace key>; the key is validated', () => {
    expect(schemaName('acme')).toBe('data_acme');
    expect(schemaName('a'.repeat(58))).toHaveLength(63);
    for (const bad of ['Bad', '', '1a', 'a-b', 'a'.repeat(59), 'a"b', 'naïve', null, 42]) expect(() => schemaName(bad as string)).toThrow();
  });

  test('the id-based generators are gone (type-level and runtime)', () => {
    // @ts-expect-error tableName was deleted in the flip
    void physical.tableName;
    // @ts-expect-error columnName was deleted in the flip
    void physical.columnName;
    // @ts-expect-error the id-based qualifiedTable was deleted in the flip
    void physical.qualifiedTable;
    // @ts-expect-error the id-based qualifiedSequence was deleted in the flip
    void physical.qualifiedSequence;
    for (const gone of ['tableName', 'columnName', 'qualifiedTable', 'qualifiedSequence']) expect(gone in physical).toBe(false);
  });

  test('names that are still derived from uuids', () => {
    expect(deletedColumnName(CID)).toBe('d_0199a0b27c1e7d3a9f000000000000aa');
    expect(deletedColumnName(CID.toUpperCase())).toBe('d_0199a0b27c1e7d3a9f000000000000aa');
    expect(sequenceName(CID)).toBe('s_0199a0b27c1e7d3a9f000000000000aa');
    expect(() => sequenceName('x"; drop table y; --')).toThrow();
  });

  test.each([[''], ['not-a-uuid'], ['0199a0b27c1e7d3a9f000000000000aa'], [' 0199a0b2-7c1e-7d3a-9f00-0000000000aa'], [null], [42]])(
    'non-UUID input %p throws',
    (v) => {
      for (const fn of [deletedColumnName, sequenceName, uuidHex]) expect(() => fn(v as string)).toThrow();
    },
  );

  test('index names stay under 63 chars', () => expect(indexName('0199a0b27c1e7d3a9f000000000000aa', 'trgm').length).toBeLessThanOrEqual(63));

  test.each([
    ['b', 'ix_0199a0b27c1e7d3a9f000000000000aa_b'],
    ['trgm', 'ix_0199a0b27c1e7d3a9f000000000000aa_trgm'],
    ['gin', 'ix_0199a0b27c1e7d3a9f000000000000aa_gin'],
    ['ux', 'ux_0199a0b27c1e7d3a9f000000000000aa'],
    ['row_no', 'ux_0199a0b27c1e7d3a9f000000000000aa_row_no'],
    ['ext', 'ux_0199a0b27c1e7d3a9f000000000000aa_ext'],
    ['search', 'ix_0199a0b27c1e7d3a9f000000000000aa_search'],
    ['created_at', 'ix_0199a0b27c1e7d3a9f000000000000aa_created_at'],
    ['updated_at', 'ix_0199a0b27c1e7d3a9f000000000000aa_updated_at'],
    ['created_by', 'ix_0199a0b27c1e7d3a9f000000000000aa_created_by'],
    ['updated_by', 'ix_0199a0b27c1e7d3a9f000000000000aa_updated_by'],
  ] as const)('indexName(kind %s) → %s', (kind, name) => {
    expect(indexName('0199a0b27c1e7d3a9f000000000000aa', kind)).toBe(name);
    expect(indexName(CID, kind)).toBe(name); // a dashed uuid works too
    expect(name).toMatch(IDENT_RE);
  });

  test('indexName rejects anything but a uuid or its 32-hex form, and unknown kinds', () => {
    expect(() => indexName('0199a0b27c1e7d3a9f000000000000a', 'b')).toThrow();
    expect(() => indexName('0199a0b27c1e7d3a9f000000000000ag', 'b')).toThrow();
    expect(() => indexName('x"; drop', 'b')).toThrow();
    expect(() => indexName('0199a0b27c1e7d3a9f000000000000aa', 'evil"' as never)).toThrow();
  });

  test('constraint names', () => {
    expect(constraintName(CID, 'opts')).toBe('ck_0199a0b27c1e7d3a9f000000000000aa_opts');
    expect(constraintName(CID, 'req')).toBe('ck_0199a0b27c1e7d3a9f000000000000aa_req');
    expect(constraintName(CID, 'fk')).toBe('fk_0199a0b27c1e7d3a9f000000000000aa');
    expect(() => constraintName('nope', 'fk')).toThrow();
  });

  test('quoteIdent only accepts generated-name shaped identifiers', () => {
    expect(quoteIdent('c_0199a0b27c1e7d3a9f000000000000aa')).toBe('"c_0199a0b27c1e7d3a9f000000000000aa"');
    for (const bad of ['', 'A', 'a"b', 'a b', 'a'.repeat(64), 'naïve']) expect(() => quoteIdent(bad)).toThrow();
  });

  test('quoteLiteral doubles quotes, escapes backslashes with E-syntax and refuses NUL', () => {
    expect(quoteLiteral('abc')).toBe("'abc'");
    expect(quoteLiteral("it's")).toBe("'it''s'");
    expect(quoteLiteral('a\\b')).toBe("E'a\\\\b'");
    expect(quoteLiteral("'); drop table x; --")).toBe("'''); drop table x; --'");
    expect(() => quoteLiteral('a\u0000b')).toThrow();
  });
});

describe('[tables] assertPhysicalKey', () => {
  test('rejects reserved keys with 422 validation_failed "<key> is reserved"', () => {
    for (const [kind, key] of [['column', 'version'], ['column', 'select'], ['table', 's_x'], ['table', 'order'], ['column', 'constructor'], ['column', '_x']] as const) {
      expect(() => assertPhysicalKey(kind, key)).toThrow(`${key} is reserved`);
      try {
        assertPhysicalKey(kind, key);
      } catch (e) {
        expect(e).toMatchObject({ code: 'validation_failed', status: 422 });
      }
    }
  });
  test('accepts ordinary keys', () => {
    expect(() => assertPhysicalKey('column', 'amount')).not.toThrow();
    expect(() => assertPhysicalKey('table', 'orders')).not.toThrow();
  });
});

describe('[tables] matviewRelSql', () => {
  test('schema-qualified and quoted; an invalid identifier throws', () => {
    expect(matviewRelSql({ schema: 'data_acme', physicalName: 'orders' })).toBe('"data_acme"."orders"');
    expect(() => matviewRelSql({ schema: 'data_acme', physicalName: 'a"b' })).toThrow();
    expect(() => matviewRelSql({ schema: 'Data', physicalName: 'orders' })).toThrow();
  });
});

describe('[tables] qualified names from stored names (Task 7a)', () => {
  test('qualifiedName(schema, name) quotes stored names', () => {
    expect(qualifiedName('data_x', 'orders')).toBe('"data_x"."orders"');
    expect(qualifiedName('data_x', sequenceName(CID))).toBe('"data_x"."s_0199a0b27c1e7d3a9f000000000000aa"');
  });
});

describe('[tables] tableRef emits the schema-version guard', () => {
  const meta = { id: '0199a0b2-7c1e-7d3a-9f00-0000000000bb', schema: 'data_x', physicalName: 't_x', schemaVersion: 7 };
  const db = new Kysely<unknown>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  });
  const compile = (f: ReturnType<typeof sql>) => f.compile(db);

  test('rel is the qualified relation; guard calls assert_schema_version with parameters', () => {
    const { rel, guard } = tableRef(meta);
    const q = compile(sql`select 1 from ${rel} where ${guard}`);
    expect(q.sql).toBe('select 1 from "data_x"."t_x" where private.assert_schema_version($1::uuid, $2::bigint)');
    expect(q.parameters).toEqual([meta.id, 7]);
  });

  test('a TableMeta-shaped input uses table.id', () => {
    const { guard } = tableRef({ table: { id: meta.id } as never, schema: 'data_x', physicalName: 't_x', schemaVersion: 3 });
    expect(compile(sql`select ${guard}`).parameters).toEqual([meta.id, 3]);
  });

  test('tableRefSql passes both values through the placeholder function, never inlined', () => {
    const seen: unknown[] = [];
    const r = tableRefSql(meta, (v) => (seen.push(v), `$${seen.length}`));
    expect(r.rel).toBe('"data_x"."t_x"');
    expect(r.guard).toBe('private.assert_schema_version($1::uuid, $2::bigint)');
    expect(seen).toEqual([meta.id, 7]);
  });

  const other = { id: '0199a0b2-7c1e-7d3a-9f00-0000000000cc', schema: 'data_x', physicalName: 't_y', schemaVersion: 2 };

  test('guards ANDs one guard per distinct table id (deduped), values as parameters', () => {
    const q = compile(sql`select 1 where ${guards(meta, other, { ...meta, schemaVersion: 7 })}`);
    expect(q.sql).toBe(
      'select 1 where (private.assert_schema_version($1::uuid, $2::bigint) and private.assert_schema_version($3::uuid, $4::bigint))',
    );
    expect(q.parameters).toEqual([meta.id, 7, other.id, 2]);
  });

  test('guards with a single table, and with none', () => {
    expect(compile(sql`select ${guards(meta)}`).parameters).toEqual([meta.id, 7]);
    expect(() => guards()).toThrow('at least one');
  });

  test('guardsSql dedupes, uses the placeholder function and never inlines a value (injection-safe)', () => {
    const seen: unknown[] = [];
    const evil = { ...other, schemaVersion: "1); drop table x; --" as unknown as number };
    const out = guardsSql([meta, evil, meta], (v) => (seen.push(v), `$${seen.length}`));
    expect(out).toBe('(private.assert_schema_version($1::uuid, $2::bigint) and private.assert_schema_version($3::uuid, $4::bigint))');
    expect(out).not.toContain('drop');
    expect(seen).toEqual([meta.id, 7, other.id, "1); drop table x; --"]);
  });
});
