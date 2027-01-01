import type { ColumnDTO } from '@wb/types';
import { calcPlaces, fitToColumn, inlineExpressionVersion, inputColumnsOf, mapCalcInputs } from './calc-eval';

const col = (type: string, over: Partial<ColumnDTO> = {}): ColumnDTO => ({ type, required: false, isSystem: false, options: {}, rules: {}, ...over }) as never;

describe('[rules] calcPlaces', () => {
  test('rules.precision beats options.precision beats the default; a currency defaults to 2, a number to none', () => {
    expect(calcPlaces(col('number'))).toBeNull();
    expect(calcPlaces(col('currency'))).toBe(2);
    expect(calcPlaces(col('number', { options: { precision: 3 } }))).toBe(3);
    expect(calcPlaces(col('number', { options: { precision: 3 }, rules: { precision: 1 } }))).toBe(1);
  });
  test('rules.integer forces 0 places', () => {
    expect(calcPlaces(col('number', { rules: { integer: true }, options: { precision: 3 } }))).toBe(0);
    expect(calcPlaces(col('currency', { rules: { integer: true } }))).toBe(0);
  });
  test('a currency never keeps more places than its storage scale (numeric(18,2))', () => {
    expect(calcPlaces(col('currency', { options: { precision: 4 } }))).toBe(2);
    expect(calcPlaces(col('currency', { rules: { precision: 1 } }))).toBe(1);
  });
  test('other types have none', () => {
    expect(calcPlaces(col('text'))).toBeNull();
  });
});

describe('[rules] fitToColumn', () => {
  test('rounds once, half away from zero, to the places of the column', () => {
    expect(fitToColumn(col('currency'), 1.005)).toEqual({ ok: true, value: 1.01 });
    expect(fitToColumn(col('currency'), -1.005)).toEqual({ ok: true, value: -1.01 });
    expect(fitToColumn(col('number', { rules: { integer: true } }), 2.5)).toEqual({ ok: true, value: 3 });
    expect(fitToColumn(col('number', { options: { precision: 1 } }), 0.25)).toEqual({ ok: true, value: 0.3 });
    expect(fitToColumn(col('number'), 0.1 + 0.2)).toEqual({ ok: true, value: 0.30000000000000004 });
  });
  test('an empty value stays empty', () => {
    expect(fitToColumn(col('number'), null)).toEqual({ ok: true, value: null });
  });
  test('a currency at or over 10^16 does not fit, nor does a value over a max rule or under a min rule', () => {
    expect(fitToColumn(col('currency'), 1e16).ok).toBe(false);
    expect(fitToColumn(col('currency'), -1e16).ok).toBe(false);
    expect(fitToColumn(col('number', { rules: { max: 10 } }), 11).ok).toBe(false);
    expect(fitToColumn(col('number', { rules: { min: 0 } }), -1).ok).toBe(false);
    expect(fitToColumn(col('number', { rules: { min: 0, max: 10 } }), 5)).toEqual({ ok: true, value: 5 });
  });
  test('rounding comes before the rules: 10.004 under max 10 and precision 2 is 10', () => {
    expect(fitToColumn(col('number', { rules: { max: 10, precision: 2 } }), 10.004)).toEqual({ ok: true, value: 10 });
  });
  test('the failure message says nothing about the value', () => {
    const r = fitToColumn(col('number', { rules: { max: 10 } }), 123456);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('123456');
  });
  test('a value of the wrong shape for the column does not fit', () => {
    expect(fitToColumn(col('number'), 'abc').ok).toBe(false);
    expect(fitToColumn(col('checkbox'), true)).toEqual({ ok: true, value: true });
  });
});

describe('[rules] mapCalcInputs: a previous source', () => {
  const decls = { was: { required: false }, amount: { required: true } };
  const mapping = { was: { previous: 'amount' }, amount: { column: 'amount' } };
  const keys = new Set(['amount', 'remark']);
  const none = new Set<string>();

  test('[rules] a previous input reads the previous value, a column input the new one', () => {
    const r = mapCalcInputs(decls, mapping, { amount: 20 }, keys, none, { amount: 10 });
    expect(r.inputs).toEqual({ was: 10, amount: 20 });
  });
  test('[rules] on an insert (previous null) or an empty previous value the input is left out', () => {
    expect(mapCalcInputs(decls, mapping, { amount: 20 }, keys, none, null).inputs).toEqual({ amount: 20 });
    expect(mapCalcInputs(decls, mapping, { amount: 20 }, keys, none, null).unmapped).toEqual([]);
    expect(mapCalcInputs(decls, mapping, { amount: 20 }, keys, none, { amount: null }).inputs).toEqual({ amount: 20 });
    expect(mapCalcInputs(decls, mapping, { amount: 20 }, keys, none).inputs).toEqual({ amount: 20 });
  });
  test('[rules] an unknown or deleted column is unmapped, as for column', () => {
    const r = mapCalcInputs({ was: { required: true } }, { was: { previous: 'gone' } }, {}, keys, none, { gone: 1 });
    expect(r.inputs).toEqual({});
    expect(r.unmapped).toEqual([{ name: 'was', required: true }]);
  });
  test('[rules] a hidden column is reported hidden, its previous value is never read', () => {
    const r = mapCalcInputs({ was: { required: true } }, { was: { previous: 'amount' } }, {}, keys, new Set(['amount']), { amount: 10 });
    expect(r.inputs).toEqual({});
    expect(r.hidden).toEqual([{ name: 'was', column: 'amount', required: true }]);
  });
  test('[rules] a previous source is never auto-mapped by name', () => {
    const r = mapCalcInputs({ amount: { required: false } }, {}, { amount: 20 }, keys, none, { amount: 10 });
    expect(r.inputs).toEqual({ amount: 20 });
  });
});

describe('[rules] inputColumnsOf: a previous source', () => {
  const keys = new Set(['amount', 'remark']);
  test('[rules] the column a previous source names is read (not null: a null would fail open)', () => {
    expect([...(inputColumnsOf({ was: { previous: 'amount' } }, [{ was: {} }], keys) ?? [])]).toEqual(['amount']);
    expect(inputColumnsOf({ was: { previous: 'amount' }, r: { column: 'remark' } }, [], keys)).toEqual(new Set(['amount', 'remark']));
  });
  test('[rules] a source it does not know still gives null', () => {
    expect(inputColumnsOf({ x: { link: 'l', column: 'c' } } as never, [], keys)).toBeNull();
  });
});

describe('[rules] inlineExpressionVersion: a previous source', () => {
  test('[rules] a previous input is typed from its column, like a column input', () => {
    const v = inlineExpressionVersion({ expression: { '==': [{ var: 'was' }, { var: 'amount' }] }, inputs: { was: { previous: 'amount' }, amount: { column: 'amount' } } } as never, 'checkbox', (k) => (k === 'amount' ? 'currency' : undefined));
    expect(v.definition.inputs).toMatchObject({ was: { type: 'currency' }, amount: { type: 'currency' } });
  });
});
