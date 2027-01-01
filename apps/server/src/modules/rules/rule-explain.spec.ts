import { classifyCause, inlineExpressionVersion, inputColumnsOf, mapCalcInputs, roundedTo, rowAsOf, sameValue } from './calc-eval';

const cols = new Set(['km', 'fare', 'day', 'secret']);

describe('[rules] mapCalcInputs', () => {
  const decls = { km: { required: true }, fare: { required: false }, extra: { required: true } };
  test('inputs map by name; an explicit mapping and a constant win', () => {
    const m = mapCalcInputs(decls, { extra: { const: 3 }, km: { column: 'fare' } }, { km: 10, fare: 99 }, cols, new Set());
    expect(m.inputs).toEqual({ km: 99, fare: 99, extra: 3 });
    expect(m.hidden).toEqual([]);
    expect(m.unmapped).toEqual([]);
  });
  test('a hidden column is never read: the input is reported and left out', () => {
    const m = mapCalcInputs(decls, { km: { column: 'secret' }, extra: { const: 1 } }, { secret: 'x', fare: 1 }, cols, new Set(['secret']));
    expect(m.inputs).toEqual({ fare: 1, extra: 1 });
    expect(m.hidden).toEqual([{ name: 'km', column: 'secret', required: true }]);
  });
  test('no source, an unknown column or a source a table does not take is unmapped', () => {
    const m = mapCalcInputs(decls, { km: { column: 'nope' }, fare: { run: 'x' } }, {}, cols, new Set());
    expect(m.unmapped.map((u) => u.name)).toEqual(['km', 'fare', 'extra']);
  });
  test('empty cells are left out', () => {
    expect(mapCalcInputs({ km: { required: true } }, null, { km: null }, cols, new Set()).inputs).toEqual({});
  });
});

describe('[rules] inputColumnsOf', () => {
  test('explicit columns plus every version\'s inputs mapped by name; constants read nothing', () => {
    const got = inputColumnsOf({ km: { column: 'fare' }, extra: { const: 1 } }, [{ km: {} }, { km: {}, secret: {}, nope: {} }], cols);
    expect([...(got ?? [])].sort()).toEqual(['fare', 'secret']);
  });
  test('a source a table does not take fails closed', () => {
    expect(inputColumnsOf({ km: { link: 'l', column: 'x' } }, [], cols)).toBeNull();
    expect(inputColumnsOf({ km: { run: 'x' } }, [], cols)).toBeNull();
  });
});

describe('[rules] rowAsOf', () => {
  test('a date column is used as is; a datetime is a date in the workspace zone', () => {
    expect(rowAsOf({ column: 'day' }, { day: '2026-03-04' }, '2026-09-01T00:00:00Z', null)).toBe('2026-03-04');
    expect(rowAsOf({ column: 'day' }, { day: '2026-03-04T20:00:00Z' }, '2026-09-01T00:00:00Z', 'Asia/Kolkata')).toBe('2026-03-05');
  });
  test('created_at is the default; an empty or unreadable column gives null', () => {
    expect(rowAsOf(null, {}, '2026-09-01T23:30:00Z', 'Asia/Kolkata')).toBe('2026-09-02');
    expect(rowAsOf({ column: 'day' }, { day: null }, '2026-09-01T00:00:00Z', null)).toBeNull();
    expect(rowAsOf({ column: 'day' }, { day: 'soon' }, '2026-09-01T00:00:00Z', null)).toBeNull();
  });
});

describe('[rules] comparing values', () => {
  test('numbers compare as decimals, text stays text, empty equals empty', () => {
    expect(sameValue(0.3, 3e-1)).toBe(true);
    expect(sameValue(10.5, 10.50001)).toBe(false);
    expect(sameValue('007', '7')).toBe(false);
    expect(sameValue(null, undefined)).toBe(true);
    expect(sameValue(null, 0)).toBe(false);
  });
  test('rounded to the column precision', () => {
    expect(roundedTo(10.005, 2)).toBe(10.01);
    expect(roundedTo('abc', 2)).toBe('abc');
    expect(roundedTo(1.2345, null)).toBe(1.2345);
  });
});

describe('[rules] inlineExpressionVersion', () => {
  test('an inline expression is an unnamed expression rule typed from its columns', () => {
    const v = inlineExpressionVersion({ expression: { '+': [{ var: 'a' }, 1] }, pin: null, inputs: { a: { column: 'km' } }, asOf: null }, 'number', (k) => (k === 'km' ? 'number' : undefined));
    expect(v.key).toBeNull();
    expect(v.definition).toMatchObject({ kind: 'expression', inputs: { a: { type: 'number', required: false } }, output: { type: 'number' } });
  });
});

describe('[rules] classifyCause', () => {
  const never = async () => false;
  test('rounding, sign, input missing, rule version, none: in that order', async () => {
    expect(await classifyCause({ stored: 10, computed: 10.01, requiredInputMissing: false, otherVersionMatches: never })).toBe('rounding');
    expect(await classifyCause({ stored: -50, computed: 50, requiredInputMissing: false, otherVersionMatches: never })).toBe('sign');
    expect(await classifyCause({ stored: 5, computed: 9, requiredInputMissing: true, otherVersionMatches: never })).toBe('input missing');
    expect(await classifyCause({ stored: 5, computed: 9, requiredInputMissing: false, otherVersionMatches: async () => true })).toBe('rule version');
    expect(await classifyCause({ stored: 5, computed: 9, requiredInputMissing: false, otherVersionMatches: never })).toBeNull();
  });
  test('zero is not a sign flip, and other versions are only asked when nothing else fits', async () => {
    let asked = 0;
    const ask = async () => (asked++, false);
    expect(await classifyCause({ stored: 0, computed: 0.5, requiredInputMissing: false, otherVersionMatches: ask })).toBeNull();
    expect(asked).toBe(1);
    await classifyCause({ stored: 1, computed: 1.005, requiredInputMissing: false, otherVersionMatches: ask });
    expect(asked).toBe(1);
  });
});
