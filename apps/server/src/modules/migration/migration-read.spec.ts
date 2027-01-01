import { COLUMN_TYPES } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type RawBuilder } from 'kysely';
import { columnRef, distinctIds, eqPredicate, eqRefusal, isColumnKey, isProtected, presenceRefusal, runCountsByState, tableRefKind, valueRefusal, workflowRefKind } from './migration-read';

// The pure helpers of the migration read surface: table and column references, the protected-column rule, the eq rule and its bound predicate.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const k = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } });
const compiled = (b: RawBuilder<unknown>) => {
  const c = b.compile(k);
  return { sql: c.sql, parameters: [...c.parameters] };
};
const d = (type: string) => COLUMN_TYPES.get(type);
const INJECTIONS = ['x"; DROP TABLE y; --', "a' OR '1'='1", 'Name', 'a b', '', 'a.b', '__proto__x', 'é'];

describe('[security] [access] migration read helpers', () => {
  test('a table is named by its id or its key; any other string names none', () => {
    expect(tableRefKind('0190a3b2-0000-7000-8000-000000000001')).toBe('id');
    expect(tableRefKind('orders_2024')).toBe('key');
    for (const s of INJECTIONS) expect(tableRefKind(s)).toBeNull();
  });

  test('a column is named by its key only', () => {
    expect(isColumnKey('amount')).toBe(true);
    for (const s of INJECTIONS) expect(isColumnKey(s)).toBe(false);
  });

  test('a column reference is the stored physical name, quoted; anything else throws', () => {
    expect(compiled(columnRef('amount')).sql).toBe('"amount"');
    for (const s of INJECTIONS.filter((x) => x !== '__proto__x')) expect(() => columnRef(s)).toThrow('invalid stored column name');
  });

  test('protected: a sealed type, a mask or column access that masks or hides', () => {
    expect(isProtected({ type: 'text', mask: null }, false)).toBe(false);
    expect(isProtected({ type: 'sensitive', mask: null }, false)).toBe(true);
    expect(isProtected({ type: 'phone', mask: { kind: 'last', n: 4 } }, false)).toBe(true);
    expect(isProtected({ type: 'text', mask: null }, true)).toBe(true);
  });

  test('eq: refused on protected, free-text, array and json columns; allowed on scalars', () => {
    expect(eqRefusal({ type: 'text', mask: null, calc: null }, d('text'), true)).toBe('column_protected');
    expect(eqRefusal({ type: 'sensitive', mask: null, calc: null }, d('sensitive'), false)).toBe('column_protected');
    for (const t of ['long_text', 'multi_select', 'file', 'photo_checklist', 'location']) expect(eqRefusal({ type: t as 'text', mask: null, calc: null }, d(t), false)).toBe('eq_not_supported');
    for (const t of ['text', 'number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'status', 'member', 'link', 'code_sequence', 'auto_number', 'created_at']) {
      expect(eqRefusal({ type: t as 'text', mask: null, calc: null }, d(t), false)).toBeNull();
    }
  });

  test('a calculated column refuses eq and distinct (column_computed), a protected one first says column_protected', () => {
    const calc = { expression: { var: 'x' }, pin: null, inputs: { x: { column: 'amount' } }, asOf: null } as never;
    expect(valueRefusal({ type: 'number', mask: null, calc }, false)).toBe('column_computed');
    expect(eqRefusal({ type: 'number', mask: null, calc }, d('number'), false)).toBe('column_computed');
    expect(valueRefusal({ type: 'number', mask: null, calc }, true)).toBe('column_protected');
    expect(valueRefusal({ type: 'number', mask: null, calc: null }, false)).toBeNull();
  });

  test('presence: refused on a sealed column and on a calculation reading a protected column; answered otherwise', () => {
    expect(presenceRefusal({ type: 'sensitive' }, false)).toBe('column_protected');
    expect(presenceRefusal({ type: 'number' }, true)).toBe('column_protected');
    expect(presenceRefusal({ type: 'phone' }, false)).toBeNull();
    expect(presenceRefusal({ type: 'text' }, false)).toBeNull();
  });

  test('eq: the value is bound and cast to the column family, never put into the SQL text', () => {
    const col = columnRef('c');
    expect(compiled(eqPredicate(col, d('number'), 12.5)!)).toEqual({ sql: '"c" = $1::numeric', parameters: ['12.5'] });
    expect(compiled(eqPredicate(col, d('number'), '-3.25')!)).toEqual({ sql: '"c" = $1::numeric', parameters: ['-3.25'] });
    expect(compiled(eqPredicate(col, d('text'), "a' OR '1'='1")!)).toEqual({ sql: 'lower("c") = lower($1::text)', parameters: ["a' OR '1'='1"] });
    expect(compiled(eqPredicate(col, d('single_select'), 'a')!)).toEqual({ sql: '"c" = $1::text', parameters: ['a'] });
    expect(compiled(eqPredicate(col, d('checkbox'), true)!)).toEqual({ sql: '"c" = $1::boolean', parameters: [true] });
    expect(compiled(eqPredicate(col, d('date'), '2024-02-29')!)).toEqual({ sql: '"c" = $1::date', parameters: ['2024-02-29'] });
    expect(compiled(eqPredicate(col, d('datetime'), '2024-02-29T10:00:00Z')!).sql).toBe('"c" = $1::timestamptz');
    expect(compiled(eqPredicate(col, d('member'), '0190a3b2-0000-7000-8000-000000000001')!).sql).toBe('"c" = $1::uuid');
  });

  test('eq: a value that does not fit the family is refused before any SQL', () => {
    const col = columnRef('c');
    expect(eqPredicate(col, d('number'), 'abc')).toBeNull();
    expect(eqPredicate(col, d('number'), '1; drop table y')).toBeNull();
    expect(eqPredicate(col, d('number'), true)).toBeNull();
    expect(eqPredicate(col, d('number'), Number.NaN)).toBeNull();
    expect(eqPredicate(col, d('text'), 5)).toBeNull();
    expect(eqPredicate(col, d('checkbox'), 'true')).toBeNull();
    expect(eqPredicate(col, d('date'), '2023-02-29')).toBeNull();
    expect(eqPredicate(col, d('date'), 'yesterday')).toBeNull();
    expect(eqPredicate(col, d('datetime'), '2024-01-01')).toBeNull();
    expect(eqPredicate(col, d('member'), 'not-a-uuid')).toBeNull();
  });

  test('legacy ids: each once, in the order first named', () => {
    expect(distinctIds(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
  });

  test('a workflow is named by its id (a uuid) or else by its key', () => {
    expect(workflowRefKind('0190a3b2-0000-7000-8000-000000000001')).toBe('id');
    for (const s of ['orders', ...INJECTIONS]) expect(workflowRefKind(s)).toBe('key');
  });

  test('run counts by state: every state of the definition (0 without runs), every other key a run is in, summing to count', () => {
    expect(runCountsByState(['open', 'done', 'closed'], [{ key: 'done', n: 2 }, { key: 'old', n: 1 }])).toEqual({ count: 3, byState: { closed: 0, done: 2, old: 1, open: 0 } });
    expect(runCountsByState([], [])).toEqual({ count: 0, byState: {} });
    expect(runCountsByState(['a'], [])).toEqual({ count: 0, byState: { a: 0 } });
    const r = runCountsByState(['__proto__', 'constructor'], [{ key: '__proto__', n: 4 }]);
    expect(r.count).toBe(4);
    expect(Object.keys(r.byState)).toEqual(['__proto__', 'constructor']);
    expect(Object.values(r.byState)).toEqual([4, 0]);
    expect(Object.keys(r.byState)).toEqual(Object.keys(runCountsByState(['constructor', '__proto__'], [{ key: '__proto__', n: 4 }]).byState));
  });
});
