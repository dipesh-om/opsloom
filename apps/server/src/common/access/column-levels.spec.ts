import type { AccessLevel, CalcSpec } from '@wb/types';
import { calcCapped, COLUMN_LEVEL_RANK, readsMasked, knownLevel, lowerByLock, maskedColumnsAfterLocks, parseMaskSpec, raisedLevels } from './column-levels';

const spec = (inputs: Record<string, string>, asOf: string | null = null): CalcSpec =>
  ({ rule: 'r', pin: null, inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { column: v }])), asOf: asOf ? { column: asOf } : null }) as CalcSpec;
const plain = (key: string) => ({ key, calc: null, calcHiddenOverride: false });
const calc = (key: string, s: CalcSpec, over = false, reads?: string[], overrideReads?: string[] | null) => ({
  key,
  calc: s,
  calcHiddenOverride: over,
  ...(reads ? { reads: new Set(reads) } : {}),
  // an override is granted for one read set; by default the one the spec has now (explicit mappings and asOf)
  ...(over ? { overrideReads: overrideReads === undefined ? new Set([...Object.values(s.inputs ?? {}).flatMap((x) => ('column' in x ? [x.column] : [])), ...(s.asOf ? [s.asOf.column] : []), ...(reads ?? [])]) : overrideReads ? new Set(overrideReads) : null } : {}),
});
const L = (o: Record<string, AccessLevel>) => o;

const capped = (levels: Parameters<typeof calcCapped>[0], cols: Parameters<typeof calcCapped>[1]) => calcCapped(levels, cols, new Set());

describe('[security] calcCapped (calculated columns inherit their inputs access)', () => {
  test('a calc over a hidden input is hidden; over a read input it is read; own level can only lower', () => {
    const cols = [plain('price'), plain('cost'), calc('margin', spec({ a: 'price', b: 'cost' }))];
    expect(capped(L({ price: 'edit', cost: 'hidden', margin: 'edit' }), cols).margin).toBe('hidden');
    expect(capped(L({ price: 'edit', cost: 'read', margin: 'edit' }), cols).margin).toBe('read');
    expect(capped(L({ price: 'edit', cost: 'edit', margin: 'hidden' }), cols).margin).toBe('hidden');
    expect(capped(L({ price: 'edit', cost: 'edit', margin: 'edit' }), cols).margin).toBe('edit');
  });

  test('transitive: a calc of a calc of a hidden column is hidden, whatever the column order', () => {
    const cols = [calc('b', spec({ x: 'a' })), calc('a', spec({ x: 'cost' })), plain('cost')];
    expect(capped(L({ a: 'edit', b: 'edit', cost: 'hidden' }), cols)).toMatchObject({ a: 'hidden', b: 'hidden' });
  });

  test('auto-bound reads (given as reads) and the asOf column count', () => {
    const cols = [plain('cost'), plain('day'), calc('m1', spec({}), false, ['cost']), calc('m2', spec({}, 'day'))];
    expect(capped(L({ cost: 'hidden', day: 'edit', m1: 'edit', m2: 'edit' }), cols).m1).toBe('hidden');
    expect(capped(L({ cost: 'edit', day: 'hidden', m1: 'edit', m2: 'edit' }), cols).m2).toBe('hidden');
  });

  test('a read of a column missing from the map (deleted) fails closed', () => {
    expect(capped(L({ m: 'edit' }), [calc('m', spec({ a: 'gone' }))]).m).toBe('hidden');
  });

  test('the override lifts the cap to the own level, and the input of an overridden calc no longer propagates', () => {
    const cols = [plain('cost'), calc('m', spec({ a: 'cost' }), true), calc('n', spec({ a: 'm' }))];
    expect(capped(L({ cost: 'hidden', m: 'read', n: 'read' }), cols)).toMatchObject({ m: 'read', n: 'read' });
  });

  test('the override is ineffective once the read set differs from the one it was granted for (a new input, a dropped one)', () => {
    const levels = L({ cost: 'hidden', salary: 'hidden', m: 'read' });
    const granted = ['cost'];
    // same set: lifted
    expect(capped(levels, [plain('cost'), plain('salary'), calc('m', spec({ a: 'cost' }), true, undefined, granted)]).m).toBe('read');
    // a new rule version auto-binds `salary`: the grant no longer covers it, the cap is back
    expect(capped(levels, [plain('cost'), plain('salary'), calc('m', spec({ a: 'cost' }), true, ['salary'], granted)]).m).toBe('hidden');
    // a different explicit input
    expect(capped(levels, [plain('cost'), plain('salary'), calc('m', spec({ a: 'salary' }), true, undefined, granted)]).m).toBe('hidden');
    // a smaller set also differs: the grant was for another calc
    expect(capped(levels, [plain('cost'), calc('m', spec({}), true, undefined, granted)]).m).toBe('read');
  });

  test('an override with no recorded read set (legacy) is ineffective, fail closed', () => {
    expect(capped(L({ cost: 'hidden', m: 'read' }), [plain('cost'), calc('m', spec({ a: 'cost' }), true, undefined, null)]).m).toBe('hidden');
  });

  test('a calc fed by an overridden calc whose grant went stale is capped through it again', () => {
    const cols = [plain('cost'), plain('salary'), calc('m', spec({ a: 'cost' }), true, ['salary'], ['cost']), calc('n', spec({ a: 'm' }))];
    expect(capped(L({ cost: 'hidden', salary: 'hidden', m: 'read', n: 'read' }), cols)).toMatchObject({ m: 'hidden', n: 'hidden' });
  });

  test('a loop does not hang and fails closed', () => {
    const cols = [calc('a', spec({ x: 'b' })), calc('b', spec({ x: 'a' }))];
    expect(capped(L({ a: 'edit', b: 'edit' }), cols)).toEqual({ a: 'edit', b: 'edit' });
    const cols2 = [...cols, plain('c'), calc('d', spec({ x: 'a', y: 'c' }))];
    expect(capped(L({ a: 'edit', b: 'edit', c: 'hidden', d: 'edit' }), cols2).d).toBe('hidden');
  });

  test('non-calc columns and the input map are untouched', () => {
    const input = L({ price: 'edit', cost: 'hidden' });
    expect(capped(input, [plain('price'), plain('cost')])).toEqual({ price: 'edit', cost: 'hidden' });
    expect(input).toEqual({ price: 'edit', cost: 'hidden' });
  });
});

describe('[security] raisedLevels (a calc change may not raise anyone\'s level on any column)', () => {
  const R = (o: Record<string, Record<string, AccessLevel>>) => new Map(Object.entries(o));
  test('no change, or only lowered levels: nothing raised', () => {
    const before = R({ member: { a: 'edit', b: 'read' }, viewer: { a: 'read', b: 'hidden' } });
    expect(raisedLevels(before, before)).toEqual([]);
    expect(raisedLevels(before, R({ member: { a: 'read', b: 'hidden' }, viewer: { a: 'hidden', b: 'hidden' } }))).toEqual([]);
  });
  test('hidden -> read, read -> edit and hidden -> edit are raises; equal ranks are not', () => {
    const before = R({ m: { a: 'hidden', b: 'read', c: 'hidden', d: 'read' } });
    const after = R({ m: { a: 'read', b: 'edit', c: 'edit', d: 'read' } });
    expect(raisedLevels(before, after)).toEqual([
      { role: 'm', key: 'a' },
      { role: 'm', key: 'b' },
      { role: 'm', key: 'c' },
    ]);
  });
  test('a key missing from a map is hidden (fail closed), on either side', () => {
    expect(raisedLevels(R({ m: {} }), R({ m: { a: 'read' } }))).toEqual([{ role: 'm', key: 'a' }]);
    expect(raisedLevels(R({ m: { a: 'read' } }), R({ m: {} }))).toEqual([]);
  });
  test('every role is compared; a role missing from before counts as hidden everywhere; keys like __proto__ are own keys only', () => {
    const before = R({ x: { a: 'edit' } });
    const after = R({ x: { a: 'edit' }, y: { a: 'read' } });
    expect(raisedLevels(before, after)).toEqual([{ role: 'y', key: 'a' }]);
    expect(raisedLevels(R({ m: { a: 'hidden' } }), R({ m: Object.fromEntries([['constructor', 'edit'], ['a', 'hidden']]) as Record<string, AccessLevel> }))).toEqual([{ role: 'm', key: 'constructor' }]);
  });
});

describe('[security] [access] the one rank table and state locks (CE-A3)', () => {
  test('hidden < masked < read < edit', () => {
    const order = Object.entries(COLUMN_LEVEL_RANK).sort((a, b) => a[1] - b[1]).map(([k]) => k);
    expect(order).toEqual(['hidden', 'masked', 'read', 'edit']);
  });

  test('a read lock never raises masked to read; a hidden lock hides it; locks still lower read and edit', () => {
    expect(lowerByLock('masked', 'read')).toBe('masked');
    expect(lowerByLock('masked', 'hidden')).toBe('hidden');
    expect(lowerByLock('edit', 'read')).toBe('read');
    expect(lowerByLock('read', 'read')).toBe('read');
    expect(lowerByLock('read', 'hidden')).toBe('hidden');
    expect(lowerByLock('hidden', 'read')).toBe('hidden');
  });

  test('an unknown level is hidden, including inherited property names', () => {
    expect(knownLevel('masked')).toBe('masked');
    for (const v of ['redacted', '', 'constructor', '__proto__', 'toString', null, undefined, 3]) expect(knownLevel(v)).toBe('hidden');
  });

  test('[security] a stored mask the schema does not accept is the strictest format', () => {
    expect(parseMaskSpec({ kind: 'last', n: 2 })).toEqual({ kind: 'last', n: 2 });
    expect(parseMaskSpec({ kind: 'last' })).toEqual({ kind: 'last', n: 4 });
    for (const bad of [{ kind: 'last', n: 99 }, { kind: 'last', n: 0 }, { kind: 'last', n: 4, extra: 1 }, { kind: 'last', n: null }, { kind: 'last', n: '4' }, { kind: 'first_last', a: '1', b: '2' }, { kind: 'first_last', a: null, b: 2 }, { kind: 'first_last', a: 2 }, { kind: 'first_last', a: 3, b: 3 }, { kind: 'first_last', a: 0, b: 0 }, { kind: 'regex' }, { kind: 'full', n: 1 }, 'full', 7, [], null])
      expect(parseMaskSpec(bad)).toEqual({ kind: 'full' });
  });

  test('a hidden state lock removes the mask key; a read lock leaves it; other columns are untouched', () => {
    const m = { phone: { kind: 'last', n: 4 }, note: { kind: 'full' } } as const;
    expect(maskedColumnsAfterLocks({ ...m }, { phone: 'hidden' })).toEqual({ note: { kind: 'full' } });
    expect(maskedColumnsAfterLocks({ ...m }, { phone: 'read' })).toEqual(m);
    expect(maskedColumnsAfterLocks({ ...m }, {})).toEqual(m);
  });

  test('[security] a calc override never lifts the cap over a masked input, directly or through another calc', () => {
    const margin = calc('margin', spec({ lhs: 'price', rhs: 'cost' }), true);
    const copy = calc('copy', spec({ val: 'margin' }), true);
    const cols = [plain('price'), plain('cost'), margin, copy];
    const levels: Record<string, AccessLevel> = { price: 'read', cost: 'hidden', margin: 'read', copy: 'read' }; // cost masked = hidden here
    // without the masked set the override lifts (the existing behaviour)
    expect(capped(levels, cols)).toEqual({ price: 'read', cost: 'hidden', margin: 'read', copy: 'read' });
    // with cost masked for some role the override is ineffective: both calcs are capped to hidden
    expect(calcCapped(levels, cols, new Set(['cost']))).toEqual({ price: 'read', cost: 'hidden', margin: 'hidden', copy: 'hidden' });
    expect(readsMasked(margin, new Map(cols.map((c) => [c.key, c])), new Set(['cost']))).toBe(true);
    expect(readsMasked(copy, new Map(cols.map((c) => [c.key, c])), new Set(['cost']))).toBe(true); // transitive
    expect(readsMasked(copy, new Map(cols.map((c) => [c.key, c])), new Set(['salary']))).toBe(false);
  });

  test('readsMasked ends on a calc loop', () => {
    const a = calc('a', spec({ val: 'b' }), true);
    const b = calc('b', spec({ val: 'a' }), true);
    const byKey = new Map([a, b].map((c) => [c.key, c]));
    expect(readsMasked(a, byKey, new Set(['x']))).toBe(false);
    expect(readsMasked(a, byKey, new Set(['b']))).toBe(true);
  });
});
