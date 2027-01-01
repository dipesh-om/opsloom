import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ColumnAccessInputSchema, ColumnAccessLevelEnum, ColumnAccessSchema, ColumnDTOSchema, EffectiveAccessSchema, MaskSpecSchema, maskValue, UpdateColumnRequestSchema } from './index.ts';

describe('[access] [types] MaskSpec (CE-A3)', () => {
  const ok = (v: unknown) => MaskSpecSchema.safeParse(v).success;
  test('the closed list of formats', () => {
    assert.ok(ok({ kind: 'full' }) && ok({ kind: 'email' }) && ok({ kind: 'last', n: 3 }) && ok({ kind: 'first_last', a: 2, b: 2 }));
    assert.deepEqual(MaskSpecSchema.parse({ kind: 'last' }), { kind: 'last', n: 4 }); // n defaults to 4
  });
  test('reveal is bounded: n at most 4, a + b between 1 and 4, no unknown kinds or keys', () => {
    assert.ok(!ok({ kind: 'last', n: 5 }) && !ok({ kind: 'last', n: 0 }));
    assert.ok(!ok({ kind: 'first_last', a: 3, b: 2 }) && !ok({ kind: 'first_last', a: 0, b: 0 }));
    assert.ok(!ok({ kind: 'regex', pattern: '.*' }) && !ok({ kind: 'full', extra: 1 }) && !ok(null));
  });
  test('masked is a stored level; EffectiveAccess.columns keeps three levels and maskedColumns is optional', () => {
    assert.ok(ColumnAccessLevelEnum.safeParse('masked').success);
    assert.ok(ColumnAccessSchema.safeParse({ tableId: 't', columnId: 'c', roleKey: 'r', level: 'masked' }).success);
    const base = { tableId: 't', actions: ['view'], transitions: {}, startable: [], canManage: false };
    assert.ok(!EffectiveAccessSchema.safeParse({ ...base, columns: { a: 'masked' } }).success);
    assert.ok(EffectiveAccessSchema.safeParse({ ...base, columns: { a: 'hidden' } }).success);
    assert.ok(EffectiveAccessSchema.safeParse({ ...base, columns: { a: 'hidden' }, maskedColumns: { a: { kind: 'full' } } }).success);
  });
  test('ColumnDTO carries an optional mask', () => {
    assert.ok('mask' in ColumnDTOSchema.shape);
    assert.ok(ColumnDTOSchema.shape.mask.safeParse(undefined).success && ColumnDTOSchema.shape.mask.safeParse(null).success);
  });
});

describe('[access] [security] maskValue (CE-A3)', () => {
  const D = '•';
  test('full is always ten dots', () => {
    for (const v of ['a', 'ab', '9000000008', 'x'.repeat(500)]) assert.equal(maskValue({ kind: 'full' }, v), D.repeat(10));
  });
  test('last n: dots then the last n characters, equal width for different lengths', () => {
    const s = { kind: 'last', n: 4 } as const;
    assert.equal(maskValue(s, '9000000008'), `${D.repeat(6)}0008`);
    assert.equal(maskValue(s, '90000000081234'), `${D.repeat(6)}1234`);
    assert.equal(maskValue(s, '90000000081234')!.length, maskValue(s, '98765432')!.length);
  });
  test('first_last: first a, dots, last b', () => {
    assert.equal(maskValue({ kind: 'first_last', a: 2, b: 2 }, 'AABCP1234Q'), `AA${D.repeat(6)}4Q`);
    assert.equal(maskValue({ kind: 'first_last', a: 0, b: 3 }, 'ABCDEFGH'), `${D.repeat(7)}FGH`);
    assert.equal(maskValue({ kind: 'first_last', a: 3, b: 0 }, 'ABCDEFGH'), `ABC${D.repeat(7)}`);
  });
  test('email: the first character and nine dots; the domain and the @ position never show', () => {
    assert.equal(maskValue({ kind: 'email' }, 'ravi@acme.example.com'), `r${D.repeat(9)}`);
    assert.equal(maskValue({ kind: 'email' }, 'a@b.co'), `a${D.repeat(9)}`);
  });
  test('a value not clearly longer than the reveal is fully masked', () => {
    assert.equal(maskValue({ kind: 'last', n: 4 }, '1234567'), D.repeat(10));
    assert.equal(maskValue({ kind: 'last', n: 4 }, '12345678'), `${D.repeat(6)}5678`);
    assert.equal(maskValue({ kind: 'first_last', a: 2, b: 2 }, 'ABCDEFG'), D.repeat(10));
    assert.equal(maskValue({ kind: 'email' }, 'x'), D.repeat(10));
  });
  test('null, undefined and empty stay null; a very long or astral value keeps the width', () => {
    for (const v of [null, undefined, '']) assert.equal(maskValue({ kind: 'last', n: 2 }, v), null);
    const long = maskValue({ kind: 'last', n: 4 }, 'z'.repeat(5000))!;
    assert.equal(Array.from(long).length, 10);
    assert.equal(maskValue({ kind: 'last', n: 2 }, '😀😀😀😀'), `${D.repeat(8)}😀😀`);
  });
  test('a ZWJ sequence or combining mark can split a cluster but never shows more than four code points', () => {
    const fam = '👨‍👩‍👧‍👦'; // 7 code points
    const out = maskValue({ kind: 'last', n: 4 }, `abcdefgh${fam}`)!;
    assert.equal(Array.from(out).length, 10);
    assert.ok(Array.from(out).filter((c) => c !== D).length <= 4);
    assert.equal(maskValue({ kind: 'full' }, '1e21'), D.repeat(10));
  });
  test('never reveals more than four characters, whatever the spec', () => {
    const specs = [{ kind: 'last', n: 4 }, { kind: 'first_last', a: 2, b: 2 }, { kind: 'first_last', a: 4, b: 0 }, { kind: 'email' }, { kind: 'full' }] as const;
    for (const sp of specs) for (const v of ['0123456789', 'abcdefghijklmnop']) assert.ok(Array.from(maskValue(sp, v)!).filter((c) => c !== D).length <= 4);
  });
  test('the write schemas accept masked and a mask format, and still refuse unknown levels', () => {
    const base = { columnId: 'c', roleKey: 'member' };
    assert.ok(ColumnAccessInputSchema.safeParse({ ...base, level: 'masked' }).success);
    assert.ok(ColumnAccessInputSchema.safeParse({ ...base, level: null }).success);
    assert.ok(!ColumnAccessInputSchema.safeParse({ ...base, level: 'partial' }).success);
    assert.ok(UpdateColumnRequestSchema.safeParse({ mask: { kind: 'last', n: 2 } }).success && UpdateColumnRequestSchema.safeParse({ mask: null }).success);
    assert.ok(!UpdateColumnRequestSchema.safeParse({ mask: { kind: 'last', n: 9 } }).success);
  });
});
