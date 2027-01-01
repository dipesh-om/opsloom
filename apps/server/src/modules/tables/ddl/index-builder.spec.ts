import { assertIndexSpecs } from './index-builder';

const COL = '0199a0b2-7c1e-7d3a-9f00-0000000000cc';
const HEX = COL.replace(/-/g, '');
const REL = '"data_x"."orders"'; // the stored schema.table, non-hex: the check reads it, it does not recompute it from ids

const spec = (rel: string, name = `ix_${HEX}_b`) => ({
  name,
  unique: false,
  sql: `create index concurrently if not exists "${name}" on ${rel} (amount, id)`,
});

describe('[tables] build_index payload check reads the stored table name', () => {
  test('a statement on the stored schema.table passes', () => {
    expect(() => assertIndexSpecs(COL, [spec(REL)], REL)).not.toThrow();
  });

  test('a statement on any other table is refused', () => {
    expect(() => assertIndexSpecs(COL, [spec('"data_x"."other"')], REL)).toThrow(/refused statement/);
    expect(() => assertIndexSpecs(COL, [spec('"data_0199a0b27c1e7d3a9f000000000000aa"."t_0199a0b27c1e7d3a9f000000000000bb"')], REL)).toThrow(/refused statement/);
  });

  test('the (ix|ux)_<hex> index-name check stays', () => {
    expect(() => assertIndexSpecs(COL, [spec(REL, 'ix_other_b')], REL)).toThrow(/refused statement/);
    expect(() => assertIndexSpecs(COL, [{ ...spec(REL, `ux_${HEX}`), unique: true, sql: `create unique index concurrently if not exists "ux_${HEX}" on ${REL} (amount)` }], REL)).not.toThrow();
  });

  test('a statement with a semicolon is refused', () => {
    const s = spec(REL);
    expect(() => assertIndexSpecs(COL, [{ ...s, sql: `${s.sql}; drop table x` }], REL)).toThrow(/refused statement/);
  });
});
