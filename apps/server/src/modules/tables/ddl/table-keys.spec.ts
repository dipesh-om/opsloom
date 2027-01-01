import type { ColumnDTO, ColumnType } from '@wb/types';
import { dropTableKeySql, MAX_KEY_COLUMNS, tableKeyIndexName, tableKeySql, type KeyDef } from './table-keys';

// [platform] SP-CB-08: composite / partial unique keys and plain indexes. Pure SQL generation only.
const TID = '0199a0b2-7c1e-7d3a-9f00-000000000001';
const KID = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const T = { id: TID, schema: 'data_acme', physicalName: 'bookings' };

type PhysCol = ColumnDTO & { physicalName: string };
let n = 0;
function col(type: ColumnType, key: string): PhysCol {
  n += 1;
  return {
    id: `0199a0b2-7c1e-7d3a-9f00-${String(n).padStart(12, '0')}`,
    tableId: TID,
    key,
    label: key,
    type,
    position: n,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    rules: {},
    isSystem: false,
    hidden: false,
    width: null,
    linkTableId: null,
    linkOnDelete: null,
    statusWorkflowId: null,
    indexStatus: 'ready',
    calc: null,
    physicalName: key,
  } as unknown as PhysCol;
}

const def = (over: Partial<KeyDef> = {}): KeyDef => ({ id: KID, unique: true, liveOnly: false, where: null, ...over });

describe('[platform] table key sql (SP-CB-08)', () => {
  it('names a unique key uk_<table hex>_<last 8 hex of the key id> and a plain index ik_', () => {
    expect(tableKeyIndexName(TID, KID, true)).toBe('uk_0199a0b27c1e7d3a9f00000000000001_000000aa');
    expect(tableKeyIndexName(TID, KID, false)).toBe('ik_0199a0b27c1e7d3a9f00000000000001_000000aa');
  });

  it('builds a composite unique index over the columns in order', () => {
    const a = col('text', 'plate');
    const b = col('date', 'day');
    expect(tableKeySql(T, [a, b], def())).toEqual([
      'create unique index "uk_0199a0b27c1e7d3a9f00000000000001_000000aa" on "data_acme"."bookings" (lower(btrim("plate")), "day")',
    ]);
  });

  it('uses the single-column unique expression for a ci_trim type', () => {
    const a = col('email', 'mail');
    const b = col('date', 'day');
    const [s] = tableKeySql(T, [a, b], def());
    expect(s).toContain('(lower(btrim("mail")), "day")');
  });

  it('adds the live-only and equality predicates', () => {
    const a = col('text', 'plate');
    const w = col('single_select', 'kind');
    const [s] = tableKeySql(T, [a], def({ liveOnly: true, where: { column: w, equals: "it's" } }));
    expect(s).toBe(
      `create unique index "uk_0199a0b27c1e7d3a9f00000000000001_000000aa" on "data_acme"."bookings" (lower(btrim("plate"))) where archived_at is null and "kind" = 'it''s'`,
    );
    const [t] = tableKeySql(T, [a], def({ where: { column: col('number', 'qty'), equals: 3 } }));
    expect(t).toMatch(/where "qty" = 3$/);
    const [u] = tableKeySql(T, [a], def({ where: { column: col('checkbox', 'on'), equals: true } }));
    expect(u).toMatch(/where "on" = true$/);
  });

  it('builds a plain index without unique', () => {
    expect(tableKeySql(T, [col('text', 'plate')], def({ unique: false }))[0]).toMatch(/^create index "ik_/);
  });

  it('refuses no columns, too many, repeats, unusable types and non-finite where values', () => {
    expect(() => tableKeySql(T, [], def())).toThrow();
    const many = Array.from({ length: MAX_KEY_COLUMNS + 1 }, (_, i) => col('text', `c${i}`));
    expect(() => tableKeySql(T, many, def())).toThrow();
    const a = col('text', 'plate');
    expect(() => tableKeySql(T, [a, a], def())).toThrow();
    expect(() => tableKeySql(T, [col('multi_select', 'tags')], def())).toThrow(); // cannot be unique
    expect(() => tableKeySql(T, [col('multi_select', 'tags')], def({ unique: false }))).not.toThrow();
    expect(() => tableKeySql(T, [a], def({ where: { column: col('number', 'q'), equals: Number.NaN } }))).toThrow();
  });

  it('two ids minted in the same minute get different names', () => {
    const a = '0199a0b2-7c1e-7d3a-9f00-00000000aaaa';
    const b = '0199a0b2-7c1f-7d3a-9f00-00000000bbbb';
    expect(tableKeyIndexName(TID, a, true)).not.toBe(tableKeyIndexName(TID, b, true));
  });

  it('drops by name, schema qualified', () => {
    expect(dropTableKeySql(T, KID, true)).toEqual(['drop index if exists "data_acme"."uk_0199a0b27c1e7d3a9f00000000000001_000000aa"']);
  });
});
