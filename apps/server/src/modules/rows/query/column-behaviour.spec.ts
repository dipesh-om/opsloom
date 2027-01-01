import { COLUMN_TYPES, FilterOpEnum, type ColumnType, type ColumnTypeDescriptor, type FilterClause, type FilterOp } from '@wb/types';
import { RATING } from '@wb/types/column-types/test-fixtures';
import { tableMetaFixture } from '../../access/scope/fixtures';
import { PlatformError } from '../../../common/errors';
import { behaviourOf, castFor, filterOpsOf, type CompareFamily } from './column-behaviour';
import { compileClause } from './filter-compiler';

// Task 15b (Rev 7 H10): the one door to per-type facts in rows/query/.

const FAMILIES: CompareFamily[] = ['text_ci', 'numeric', 'date', 'timestamptz', 'boolean', 'uuid', 'text_array', 'none'];
const OPS = FilterOpEnum.options as readonly FilterOp[];

/** A plausible value per (family, op) so that only the op, never the value, decides whether the compiler throws. */
function valueFor(family: CompareFamily, op: FilterOp): unknown {
  const one = ({ text_ci: 'a', numeric: 1, date: '2026-01-01', timestamptz: '2026-01-01T00:00:00Z', boolean: true, uuid: '0190a3c2-0000-7000-8000-000000000001', text_array: 'a', none: 'a' } as const)[family];
  if (['is_empty', 'is_not_empty', 'is_true', 'is_false'].includes(op)) return undefined;
  if (op === 'between') return [one, one];
  if (['in', 'not_in', 'has_any', 'has_all', 'has_none'].includes(op)) return [one];
  return one;
}

/** A throwaway type of `family` that declares EVERY op (the registry only checks op names). */
function everyOp(family: CompareFamily): ColumnTypeDescriptor {
  const shape = family === 'text_array' ? 'array' : family === 'none' ? 'json' : 'scalar';
  return {
    ...RATING,
    type: `cb_${family}`,
    storage: { ...RATING.storage, compare: family, shape, pgType: 'text', unique: null },
    filterOps: OPS,
    facet: { supported: false, unnest: false, label: 'raw' },
  };
}

describe('[query] column behaviour', () => {
  test('behaviourOf returns the registered descriptor', () => {
    expect(behaviourOf({ type: 'text' })).toBe(COLUMN_TYPES.get('text'));
  });

  test('behaviourOf on an unregistered type is unknown_column (not the registry Error, which would be a 500)', () => {
    let err: unknown;
    try {
      behaviourOf({ type: 'rating', key: 'stars' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PlatformError);
    expect((err as PlatformError).code).toBe('unknown_column');
    expect((err as PlatformError).details).toEqual({ column: 'stars', type: 'rating' });
  });

  test('castFor covers every compare family', () => {
    expect(Object.fromEntries(FAMILIES.map((f) => [f, castFor(f)]))).toEqual({
      text_ci: '::text',
      numeric: '::numeric',
      date: '::date',
      timestamptz: '::timestamptz',
      boolean: '::boolean',
      uuid: '::uuid',
      text_array: '::text[]',
      none: '',
    });
  });

  test('filterOpsOf leaves every built-in its declared ops', () => {
    for (const d of COLUMN_TYPES.list()) expect([d.type, filterOpsOf(d)]).toEqual([d.type, d.filterOps]);
  });

  test.each(FAMILIES)('%s: an op filterOpsOf admits compiles; every other op is refused before the compiler', (family) => {
    const d = everyOp(family);
    const off = COLUMN_TYPES.register(d);
    try {
      const meta = tableMetaFixture({ c: d.type as ColumnType });
      const admitted = filterOpsOf(d);
      expect(admitted.length).toBeGreaterThan(0);
      for (const op of OPS) {
        const compile = () => compileClause(meta, { column: 'c', op, value: valueFor(family, op) } as FilterClause, { tz: 'UTC', now: new Date() });
        if (admitted.includes(op)) expect(compile).not.toThrow();
        else expect(compile).toThrow(); // the compiler has no branch for it (a 500 if params.ts let it through)
      }
    } finally {
      off();
    }
  });

  test("a 'none' type that is not a jsonb list admits no op", () => {
    const d = everyOp('none');
    expect(filterOpsOf({ ...d, storage: { ...d.storage, shape: 'scalar' } })).toEqual([]);
  });
});
