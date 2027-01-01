import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import rawCases from '../schema/cases.json' with { type: 'json' };
import type { SchemaCaseFile } from '../schema/cases.ts';
import type { CellValue } from '../cells.ts';
import { AddColumnRequestSchema, ChangeColumnTypeRequestSchema, type ColumnType } from '../columns.ts';
import { FILTER_OPS, LIST_OPS, RANGE_OPS, TEXT_OPS, type FilterOp } from '../query/filters.ts';
import { columnTypeSchema } from '../schema/from-columns.ts';
import { validateCell } from '../schema/validate-cell.ts';
import { col } from '../schema/test-helpers.ts';
import { COLUMN_TYPES } from '../index.ts';
import type { ColumnTypeDescriptor } from '../index.ts';
import { RATING } from './test-fixtures.ts';

const cases = rawCases as unknown as SchemaCaseFile;
const ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const HAS_OPS: readonly FilterOp[] = ['has_any', 'has_all', 'has_none', 'is_empty', 'is_not_empty'];

type Storage = ColumnTypeDescriptor['storage'];
type Facet = ColumnTypeDescriptor['facet'];
const TEXT_LIKE: Storage = { pgType: 'text', shape: 'scalar', compare: 'text_ci', indexes: ['btree', 'trgm'], searchable: true, unique: 'ci_trim', sortable: true };
const RAW: Facet = { supported: true, unnest: false, label: 'raw' };
const NO_FACET: Facet = { supported: false, unnest: false, label: 'raw' };

// The built-in table (plan Task 5a): [type, kind, storage, filterOps, facet].
const BUILTINS: [ColumnType, ColumnTypeDescriptor['kind'], Storage, readonly FilterOp[], Facet][] = [
  ['text', 'user', TEXT_LIKE, TEXT_OPS, RAW],
  ['long_text', 'user', { ...TEXT_LIKE, indexes: ['trgm'], sortable: false }, TEXT_OPS, RAW],
  ['email', 'user', TEXT_LIKE, TEXT_OPS, RAW],
  ['url', 'user', TEXT_LIKE, TEXT_OPS, RAW],
  ['phone', 'user', TEXT_LIKE, TEXT_OPS, RAW],
  ['number', 'user', { pgType: 'numeric', shape: 'scalar', compare: 'numeric', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['currency', 'user', { pgType: 'numeric(18,2)', shape: 'scalar', compare: 'numeric', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['date', 'user', { pgType: 'date', shape: 'scalar', compare: 'date', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['datetime', 'user', { pgType: 'timestamptz', shape: 'scalar', compare: 'timestamptz', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['checkbox', 'user', { pgType: 'boolean', shape: 'scalar', compare: 'boolean', indexes: ['btree'], searchable: false, unique: null, sortable: true }, ['is_true', 'is_false'], { supported: true, unnest: false, label: 'boolean' }],
  ['single_select', 'user', { pgType: 'text', shape: 'scalar', compare: 'text_ci', indexes: ['btree'], searchable: true, unique: 'exact', sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'option' }],
  ['multi_select', 'user', { pgType: 'text[]', shape: 'array', compare: 'text_array', indexes: ['gin'], searchable: true, unique: null, sortable: false }, HAS_OPS, { supported: true, unnest: true, label: 'option' }],
  ['member', 'user', { pgType: 'uuid', shape: 'scalar', compare: 'uuid', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'member' }],
  ['link', 'user', { pgType: 'uuid', shape: 'scalar', compare: 'uuid', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'link' }],
  ['photo_checklist', 'user', { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false }, ['is_empty', 'is_not_empty'], NO_FACET],
  ['location', 'user', { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false }, ['is_empty', 'is_not_empty'], NO_FACET],
  ['sensitive', 'user', { pgType: 'text', shape: 'scalar', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false }, [], NO_FACET],
  ['file', 'user', { pgType: 'jsonb', shape: 'json', compare: 'none', indexes: [], searchable: false, unique: null, sortable: false }, ['is_empty', 'is_not_empty'], NO_FACET],
  ['code_sequence', 'user', { ...TEXT_LIKE, unique: 'exact' }, TEXT_OPS, RAW],
  ['status', 'engine', { pgType: 'text', shape: 'scalar', compare: 'text_ci', indexes: ['btree'], searchable: false, unique: null, sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'option' }],
  ['auto_number', 'system', { pgType: 'bigint', shape: 'scalar', compare: 'numeric', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['created_at', 'system', { pgType: 'timestamptz', shape: 'scalar', compare: 'timestamptz', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['updated_at', 'system', { pgType: 'timestamptz', shape: 'scalar', compare: 'timestamptz', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, RANGE_OPS, NO_FACET],
  ['created_by', 'system', { pgType: 'uuid', shape: 'scalar', compare: 'uuid', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'member' }],
  ['updated_by', 'system', { pgType: 'uuid', shape: 'scalar', compare: 'uuid', indexes: ['btree'], searchable: false, unique: 'exact', sortable: true }, LIST_OPS, { supported: true, unnest: false, label: 'member' }],
];

describe('[types] column type registry', () => {
  test('every built-in ColumnType is registered exactly once, in ColumnType order', () =>
    assert.deepEqual(COLUMN_TYPES.list().map((d) => d.type), ['text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'sensitive', 'code_sequence', 'status', 'auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by']));

  test('FILTER_OPS is the registry view and equals the frozen table', () => {
    for (const d of COLUMN_TYPES.list()) assert.deepEqual(FILTER_OPS[d.type as ColumnType], d.filterOps, d.type);
    assert.deepEqual(FILTER_OPS.multi_select, ['has_any', 'has_all', 'has_none', 'is_empty', 'is_not_empty']);
    assert.ok(Object.isFrozen(FILTER_OPS));
  });

  test('storage matches the spec §2.3 type map', () => {
    const m = Object.fromEntries(COLUMN_TYPES.list().map((d) => [d.type, [d.storage.pgType, d.storage.indexes]]));
    assert.deepEqual(m.currency, ['numeric(18,2)', ['btree']]);
    assert.deepEqual(m.multi_select, ['text[]', ['gin']]);
    assert.deepEqual(m.file, ['jsonb', []]);
    assert.deepEqual(m.text, ['text', ['btree', 'trgm']]);
  });

  test('every built-in: kind, storage, filter ops and facet per the built-in table', () => {
    assert.equal(BUILTINS.length, 25);
    for (const [type, kind, storage, ops, facet] of BUILTINS) {
      const d = COLUMN_TYPES.get(type);
      assert.equal(d.kind, kind, type);
      assert.deepEqual(d.storage, storage, type);
      assert.deepEqual(d.filterOps, ops, type);
      assert.deepEqual(d.facet, facet, type);
      assert.ok(d.label.length > 0, type);
    }
  });

  test('columnTypeSchema and validateCell delegate to the descriptor (same results for every cases.json cell case)', () => {
    for (const c of cases.validateCell) {
      const col1 = col(c.column.type, c.column);
      assert.deepEqual(COLUMN_TYPES.get(col1.type).validate(col1, c.value), validateCell(col1, c.value), c.name);
    }
    for (const t of COLUMN_TYPES.list()) assert.deepEqual(columnTypeSchema(col(t.type as ColumnType)), t.schema(col(t.type as ColumnType)));
  });

  test('format and csv round-trip per type', () => {
    const rows: [ColumnType, CellValue, string][] = [
      ['multi_select', ['a', 'b'], 'a; b'], ['checkbox', false, 'false'], ['currency', 12.5, '12.5'], ['date', '2026-09-27', '2026-09-27'],
      ['link', { id: ID, title: 'VEN-0001' }, 'VEN-0001'], ['file', [{ path: 'p', name: 'a.pdf', size: 1, mime: 'application/pdf' }], 'a.pdf'], ['text', null, ''],
    ];
    for (const [t, v, text] of rows) {
      const c = col(t);
      assert.equal(COLUMN_TYPES.get(t).csv.encode(c, v), text, t);
      assert.equal(COLUMN_TYPES.get(t).format(c, v), text, t);
    }
    assert.deepEqual(COLUMN_TYPES.get('multi_select').csv.decode(col('multi_select'), 'a; b'), ['a', 'b']);
    assert.equal(COLUMN_TYPES.get('member').format(col('member'), ID, { members: new Map([[ID, 'Carol']]) }), 'Carol');
  });

  test('format and csv details: link without title, unknown member, several files, checkbox true, numbers', () => {
    assert.equal(COLUMN_TYPES.get('link').format(col('link'), { id: ID, title: null }), ID);
    assert.equal(COLUMN_TYPES.get('member').format(col('member'), ID), ID);
    assert.equal(COLUMN_TYPES.get('member').format(col('member'), ID, { members: new Map() }), ID);
    const files = [{ path: 'p', name: 'a.pdf', size: 1, mime: 'application/pdf' }, { path: 'q', name: 'b.png', size: 2, mime: 'image/png' }];
    assert.equal(COLUMN_TYPES.get('file').csv.encode(col('file'), files), 'a.pdf; b.png');
    assert.equal(COLUMN_TYPES.get('checkbox').format(col('checkbox'), true), 'true');
    assert.equal(COLUMN_TYPES.get('number').format(col('number'), 3), '3');
    assert.equal(COLUMN_TYPES.get('auto_number').format(col('auto_number'), 42), '42');
    assert.equal(COLUMN_TYPES.get('datetime').format(col('datetime'), '2026-09-27T10:00:00.000Z'), '2026-09-27T10:00:00.000Z');
    for (const d of COLUMN_TYPES.list()) {
      assert.equal(d.format(col(d.type as ColumnType), null), '', d.type);
      assert.equal(d.csv.encode(col(d.type as ColumnType), null), '', d.type);
    }
  });

  test('csv.decode is the inverse where one exists and feeds validate', () => {
    const ms = COLUMN_TYPES.get('multi_select');
    assert.deepEqual(ms.csv.decode(col('multi_select'), ' a ;b;; c '), ['a', 'b', 'c']);
    const cb = COLUMN_TYPES.get('checkbox');
    for (const [text, out] of [['true', true], ['FALSE', false], ['Yes', true], ['no', false], ['1', true], ['0', false]] as const) {
      assert.equal(cb.csv.decode(col('checkbox'), text), out, text);
    }
    assert.equal(cb.csv.decode(col('checkbox'), 'maybe'), 'maybe');
    assert.equal(cb.validate(col('checkbox'), cb.csv.decode(col('checkbox'), 'maybe')).ok, false);
    assert.deepEqual(cb.validate(col('checkbox'), cb.csv.decode(col('checkbox'), 'yes')), { ok: true, value: true });
    assert.equal(COLUMN_TYPES.get('file').csv.decode(col('file'), 'a.pdf'), undefined);
    assert.equal(COLUMN_TYPES.get('text').csv.decode(col('text'), ' hi '), ' hi ');
    assert.equal(COLUMN_TYPES.get('number').csv.decode(col('number'), '12.5'), '12.5');
    assert.deepEqual(COLUMN_TYPES.get('number').validate(col('number'), '12.5'), { ok: true, value: 12.5 });
  });

  test('facet support: select/status/member/link/checkbox/text-likes yes, multi_select unnests, number/date/file no', () => {
    const f = (t: string) => COLUMN_TYPES.get(t).facet;
    assert.deepEqual(f('multi_select'), { supported: true, unnest: true, label: 'option' });
    assert.equal(f('number').supported, false);
    assert.equal(f('file').supported, false);
    assert.equal(f('link').label, 'link');
  });

  test('register adds a type that every view sees; unregister removes it; duplicates and bad descriptors throw', () => {
    const off = COLUMN_TYPES.register(RATING);
    try {
      assert.equal(COLUMN_TYPES.has('rating'), true);
      assert.equal(AddColumnRequestSchema.safeParse({ key: 'r', label: 'R', type: 'rating' }).success, true);
      assert.equal(ChangeColumnTypeRequestSchema.safeParse({ type: 'rating', dryRun: true }).success, true);
      assert.equal(COLUMN_TYPES.list().at(-1), RATING);
      assert.throws(() => COLUMN_TYPES.register(RATING), /duplicate_column_type/);
      assert.deepEqual(COLUMN_TYPES.get('rating').validate(col('number'), 6), { ok: false, message: 'Must be 1 to 5 stars' });
      assert.equal(COLUMN_TYPES.get('rating').csv.encode(col('number'), 3), '★★★');
      assert.equal(COLUMN_TYPES.get('rating').csv.decode(col('number'), '★★★'), 3);
    } finally {
      off();
    }
    assert.equal(COLUMN_TYPES.has('rating'), false);
    assert.throws(() => COLUMN_TYPES.get('rating'), /unknown_column_type: rating/);
    assert.equal(AddColumnRequestSchema.safeParse({ key: 'r', label: 'R', type: 'rating' }).success, false);
    assert.throws(() => COLUMN_TYPES.register({ ...RATING, type: 'Bad Type' }), /invalid_column_type/);
    assert.throws(() => COLUMN_TYPES.register({ ...RATING, type: 'r2', facet: { supported: true, unnest: true, label: 'raw' } }), /invalid_column_type/);
  });

  test('register rejects: bad type, unknown filter op, unnest on a non-array shape, unique on a json shape', () => {
    for (const type of ['', 'r', '1rating', 'Rating', 'rat-ing', `r${'x'.repeat(32)}`]) {
      assert.throws(() => COLUMN_TYPES.register({ ...RATING, type }), /invalid_column_type/, JSON.stringify(type));
    }
    assert.throws(() => COLUMN_TYPES.register({ ...RATING, type: 'r2', filterOps: ['eq', 'like' as FilterOp] }), /invalid_column_type/);
    assert.throws(() => COLUMN_TYPES.register({ ...RATING, type: 'r2', storage: { ...RATING.storage, shape: 'json' } }), /invalid_column_type/);
    assert.throws(() => COLUMN_TYPES.register({ ...RATING, type: 'r2', storage: { ...RATING.storage, shape: 'json', unique: 'ci_trim' } }), /invalid_column_type/);
    assert.equal(COLUMN_TYPES.has('r2'), false);
    // a valid 32-character type is accepted
    const off = COLUMN_TYPES.register({ ...RATING, type: `r${'x'.repeat(31)}` });
    off();
    off(); // idempotent
    assert.equal(COLUMN_TYPES.list().length, 25);
  });

  test('unregister removes only what it registered: a built-in stays', () => {
    assert.throws(() => COLUMN_TYPES.register({ ...COLUMN_TYPES.get('text') }), /duplicate_column_type: text/);
    assert.equal(COLUMN_TYPES.has('text'), true);
  });

  test('list() is a frozen copy', () => {
    const l = COLUMN_TYPES.list();
    assert.ok(Object.isFrozen(l));
    assert.notEqual(COLUMN_TYPES.list(), l);
    const off = COLUMN_TYPES.register(RATING);
    off();
    assert.equal(l.length, 25);
  });

  test('request schemas: an unknown type is rejected with unknown_column_type; a built-in is accepted', () => {
    const r = AddColumnRequestSchema.safeParse({ key: 'r', label: 'R', type: 'nope' });
    assert.equal(r.success, false);
    assert.equal(r.error!.issues[0]!.message, 'unknown_column_type');
    assert.deepEqual(r.error!.issues[0]!.path, ['type']);
    assert.equal(AddColumnRequestSchema.safeParse({ key: 'r', label: 'R', type: 'text' }).success, true);
    assert.equal(ChangeColumnTypeRequestSchema.safeParse({ type: 'nope', dryRun: false }).success, false);
    assert.equal(ChangeColumnTypeRequestSchema.safeParse({ type: 'currency', dryRun: false }).success, true);
  });

  test('descriptors are pure: the column-types modules import nothing from node:*', () => {
    for (const f of ['builtins.ts', 'registry.ts', 'descriptor.ts']) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(src, /from ['"]node:/, f);
      assert.doesNotMatch(src, /import\(['"]node:/, f);
    }
  });
});
