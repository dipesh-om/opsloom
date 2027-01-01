// Track R: exact assertions that pin the behaviour Stryker's mutants of decimal.ts would otherwise change
// (error codes and messages, the limits at their exact edges, the branches the shared suites never reach).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Dec, DecError, MAX_DIGITS, MAX_SCALE, type DecErrorCode } from './decimal.ts';

const d = (x: number | string | bigint) => Dec.from(x);
const fails = (f: () => unknown, code: DecErrorCode, message: string) =>
  assert.throws(f, (e: unknown) => e instanceof DecError && e.name === 'DecError' && e.code === code && e.message === message);

describe('[rules] decimal mutants: errors are exact', () => {
  test('DecError carries its name, code and message', () => {
    const plain = new DecError('division_by_zero');
    assert.equal(plain.name, 'DecError');
    assert.equal(plain.code, 'division_by_zero');
    assert.equal(plain.message, 'division_by_zero');
    assert.equal(new DecError('limit', 'x').message, 'limit: x');
    assert.ok(plain instanceof Error);
  });

  test('from: non-finite numbers, non-numbers and bad text', () => {
    fails(() => d(NaN), 'invalid_argument', 'invalid_argument: not a finite number');
    fails(() => d(Infinity), 'invalid_argument', 'invalid_argument: not a finite number');
    fails(() => d(-Infinity), 'invalid_argument', 'invalid_argument: not a finite number');
    fails(() => d({} as never), 'invalid_argument', 'invalid_argument: not a number');
    fails(() => d(null as never), 'invalid_argument', 'invalid_argument: not a number');
    fails(() => d(true as never), 'invalid_argument', 'invalid_argument: not a number');
    fails(() => d('abc'), 'invalid_argument', 'invalid_argument: not a decimal number');
  });

  test('tryFrom accepts numbers, strings, bigints and Decs and nothing else', () => {
    assert.equal(Dec.tryFrom(5)?.toString(), '5');
    assert.equal(Dec.tryFrom('2.50')?.toString(), '2.5');
    assert.equal(Dec.tryFrom(7n)?.toString(), '7');
    const x = d('1.5');
    assert.equal(Dec.tryFrom(x), x);
    for (const v of [null, undefined, {}, [], true, Symbol('s'), () => 1, NaN, 'x', Infinity]) assert.equal(Dec.tryFrom(v), null);
  });

  test('parse: exponent limits sit exactly at 100000', () => {
    fails(() => d('1e100001'), 'limit', 'limit: exponent too large');
    fails(() => d('1e-100001'), 'limit', 'limit: exponent too large');
    fails(() => d('1e99999999999999999999'), 'limit', 'limit: exponent too large');
    // A zero is zero whatever the exponent, but the exponent is checked first.
    assert.equal(d('0e100000').toString(), '0');
    assert.equal(d('0e-100000').toString(), '0');
    fails(() => d('0e100001'), 'limit', 'limit: exponent too large');
  });

  test('parse: zeros are trimmed before any limit is applied', () => {
    for (const z of ['0', '000', '0.000', '.000', '0e500', '0e-500', '0.' + '0'.repeat(500), '0'.repeat(500)]) {
      const v = d(z);
      assert.equal(v.c, 0n, z);
      assert.equal(v.s, 0, z);
    }
    assert.equal(d('00012').toString(), '12');
    assert.equal(d('0.00120').toString(), '0.0012');
    assert.equal(d('1200').c, 12n);
    assert.equal(d('1200').s, -2);
    assert.equal(d('5').toString(), '5');
    assert.equal(d('.5').toString(), '0.5');
    assert.equal(d('5.').toString(), '5');
    assert.equal(d('-5').toString(), '-5');
  });

  test('parse: the digit limit counts significant digits only, and is exactly 200', () => {
    assert.equal(MAX_DIGITS, 200);
    const nines = '9'.repeat(200);
    assert.equal(d(nines).toString(), nines);
    assert.equal(d('0'.repeat(150) + '1'.repeat(100)).toString(), '1'.repeat(100));
    assert.equal(d('1'.repeat(100) + '0'.repeat(300)).s, -300);
    assert.equal(d(`0.${'0'.repeat(150)}${'1'.repeat(100)}`).s, 250);
    fails(() => d('1'.repeat(201)), 'limit', 'limit: more than 200 digits');
    fails(() => d(`0.${'1'.repeat(201)}`), 'limit', 'limit: more than 200 digits');
    fails(() => d('0'.repeat(50) + '1'.repeat(201)), 'limit', 'limit: more than 200 digits');
  });

  test('parse: the scale limit is exactly 400', () => {
    assert.equal(MAX_SCALE, 400);
    assert.equal(d('1e400').s, -400);
    assert.equal(d('1e-400').s, 400);
    fails(() => d('1e401'), 'limit', 'limit: number out of range');
    fails(() => d('1e-401'), 'limit', 'limit: number out of range');
    fails(() => d(`0.${'0'.repeat(400)}1`), 'limit', 'limit: number out of range');
    // trailing zeros move the scale, not the digit count
    fails(() => d('1' + '0'.repeat(401)), 'limit', 'limit: number out of range');
    assert.equal(d('1' + '0'.repeat(400)).s, -400);
  });

  test('parse refuses too many digits or too large a scale before any BigInt is built (counted work)', () => {
    const real = globalThis.BigInt;
    let calls = 0;
    globalThis.BigInt = new Proxy(real, {
      apply(target, self, args) {
        calls++;
        return Reflect.apply(target, self, args);
      },
    });
    try {
      for (const text of ['1'.repeat(201), '1'.repeat(100_000), '0.' + '1'.repeat(300), '1e401', '1e-401', '1' + '0'.repeat(401), `0.${'0'.repeat(400)}1`]) {
        assert.throws(() => d(text), (e: unknown) => e instanceof DecError && e.code === 'limit', text.slice(0, 20));
      }
    } finally {
      globalThis.BigInt = real;
    }
    assert.equal(calls, 0);
  });

  test('make: a big coefficient is bounded in digits and scale', () => {
    fails(() => Dec.from(BigInt('1'.repeat(201))), 'limit', 'limit: more than 200 digits');
    assert.equal(Dec.from(BigInt('9'.repeat(200))).toString(), '9'.repeat(200));
    // 200 significant digits with 190 trailing zeros: 390 characters of text, still allowed
    const wide = Dec.from(123456789012345678n * 10n ** 190n);
    assert.equal(wide.c, 123456789012345678n);
    assert.equal(wide.s, -190);
    assert.equal(Dec.from(10n ** 200n).s, -200);
    assert.equal(Dec.from(10n ** 200n).c, 1n);
    const big = d('1.11111111111111111111e300');
    fails(() => big.mul(big), 'limit', 'limit: number out of range');
    const bigSmall = d('1.11111111111111111111e-300');
    fails(() => bigSmall.mul(bigSmall), 'limit', 'limit: number out of range');
    // a big coefficient sits exactly on the scale limit, and one step past it is refused
    const edge = Dec.from(123456789012345678901n).mul(d('1e-400'));
    assert.equal(edge.s, 400);
    fails(() => edge.mul(d('1e-1')), 'limit', 'limit: number out of range');
    assert.equal(Dec.from(123456789012345678901n).mul(d('1e400')).s, -400);
    fails(() => Dec.from(123456789012345678901n).mul(d('1e400')).mul(d(10)), 'limit', 'limit: number out of range');
  });

  test('make: zero from arithmetic is the plain zero at scale 0', () => {
    const z = d('0.50').sub(d('0.5'));
    assert.equal(z.c, 0n);
    assert.equal(z.s, 0);
    const z2 = d('1e-30').sub(d('1e-30'));
    assert.equal(z2.s, 0);
    assert.equal(d('1e20').mul(Dec.ZERO).s, 0);
    assert.equal(d(0n).s, 0);
  });
});

describe('[rules] decimal mutants: alignment, division and rounding edges', () => {
  test('align: scales 400 apart are fine, 401 apart are refused', () => {
    // mod is the one operation whose result stays small however far apart the scales are
    assert.equal(d('1e200').mod(d('1e-200')).toString(), '0');
    assert.equal(d('1e-200').mod(d('1e200')).toString(), '0.' + '0'.repeat(199) + '1');
    fails(() => d('1e-201').mod(d('1e200')), 'limit', 'limit: scales too far apart');
    fails(() => d('1e200').mod(d('1e-201')), 'limit', 'limit: scales too far apart');
    fails(() => d('1e200').add(d('1e-201')), 'limit', 'limit: scales too far apart');
    fails(() => d('1e-201').sub(d('1e200')), 'limit', 'limit: scales too far apart');
    assert.equal(d('1.5').add(d('1e-3')).toString(), '1.501');
    assert.equal(d('1e3').add(d('1e-3')).toString(), '1000.001');
    assert.equal(d('1e-3').add(d('1e3')).toString(), '1000.001');
    assert.equal(d('1e3').sub(d('1e-3')).toString(), '999.999');
    assert.equal(d('1e-3').sub(d('1e3')).toString(), '-999.999');
  });

  test('div: errors and the scale window', () => {
    fails(() => d(1).div(Dec.ZERO), 'division_by_zero', 'division_by_zero');
    fails(() => d(1).div(d(3), NaN), 'invalid_argument', 'invalid_argument: places must be a finite number');
    fails(() => d(1).div(d(3), -Infinity), 'invalid_argument', 'invalid_argument: places must be a finite number');
    // e = places + d.s - this.s: |e| = 1000 is allowed, 1001 is not, in both directions
    assert.equal(d(1).div(d('1e-400'), 600).toString(), '1' + '0'.repeat(400));
    fails(() => d(1).div(d('1e-400'), 601), 'limit', 'limit: scales too far apart');
    assert.equal(d('1e-400').div(d('1e400'), -200).toString(), '0');
    fails(() => d('1e-400').div(d('1e400'), -201), 'limit', 'limit: scales too far apart');
  });

  test('div: a dividend with more places than the result needs (negative shift)', () => {
    assert.equal(d('1.23456789').div(d(3), 2).toString(), '0.41');
    assert.equal(d('10.5').div(d(4), 0).toString(), '3');
    assert.equal(d('-10.5').div(d(4), 0).toString(), '-3');
    assert.equal(d('1.23456789').div(d('0.5'), 3).toString(), '2.469');
    assert.equal(d('0.12345').div(d(2), 3).toString(), '0.062');
    assert.equal(d('1').div(d('1e-5'), -3).toString(), '100000');
    assert.equal(d(7).div(d(2), 0.9).toString(), '4');
  });

  test('mod: zero divisor and aligned operands', () => {
    fails(() => d(5).mod(Dec.ZERO), 'division_by_zero', 'division_by_zero');
    fails(() => d(5).mod(d('0.000')), 'division_by_zero', 'division_by_zero');
    assert.equal(d('7.5').mod(d(2)).toString(), '1.5');
    assert.equal(d('-7.5').mod(d(2)).toString(), '-1.5');
    assert.equal(d(7).mod(d('-2.5')).toString(), '2');
    assert.equal(d(6).mod(d(3)).toString(), '0');
  });

  test('floor and ceil of zero at negative places stay zero', () => {
    for (const p of [-1, -5, -10]) {
      assert.equal(Dec.ZERO.floor(p).toString(), '0');
      assert.equal(Dec.ZERO.ceil(p).toString(), '0');
      assert.equal(Dec.ZERO.round(p).toString(), '0');
    }
  });

  test('floor, ceil and round with places at or beyond the scale return the value itself', () => {
    const x = d('1.5');
    for (const p of [1, 2, 3, 10]) {
      assert.equal(x.floor(p), x);
      assert.equal(x.ceil(p), x);
      assert.equal(x.round(p), x);
    }
    assert.equal(x.floor(0).toString(), '1');
    assert.equal(x.ceil(0).toString(), '2');
    assert.equal(d('-1.5').floor(0).toString(), '-2');
    assert.equal(d('-1.5').ceil(0).toString(), '-1');
    assert.equal(d('1.25').floor(1).toString(), '1.2');
    assert.equal(d('1.25').ceil(1).toString(), '1.3');
    assert.equal(d('-1.25').floor(1).toString(), '-1.3');
    assert.equal(d('-1.25').ceil(1).toString(), '-1.2');
    assert.equal(d('1.25').round(1).toString(), '1.3');
  });

  test('abs returns the same value for non-negatives and the negation for negatives', () => {
    const p = d('2.5');
    assert.equal(p.abs(), p);
    assert.equal(d('-2.5').abs().toString(), '2.5');
    assert.equal(Dec.ZERO.abs().toString(), '0');
    assert.equal(d('-2.5').neg().toString(), '2.5');
  });
});

describe('[rules] decimal mutants: compare, print, convert', () => {
  test('cmp orders by sign, magnitude and digits', () => {
    assert.equal(d(-1).cmp(d(1)), -1);
    assert.equal(d(1).cmp(d(-1)), 1);
    assert.equal(d(-1).cmp(Dec.ZERO), -1);
    assert.equal(Dec.ZERO.cmp(d(-1)), 1);
    assert.equal(Dec.ZERO.cmp(d(1)), -1);
    assert.equal(d(1).cmp(Dec.ZERO), 1);
    assert.equal(Dec.ZERO.cmp(Dec.ZERO), 0);
    assert.equal(d('0.0').cmp(d(0)), 0);
    assert.equal(d('0.25').cmp(d('0.3')), -1);
    assert.equal(d('0.3').cmp(d('0.25')), 1);
    assert.equal(d(-0.25).cmp(d(-0.3)), 1);
    assert.equal(d(-0.3).cmp(d(-0.25)), -1);
    assert.equal(d('123.456').cmp(d('123.457')), -1);
    assert.equal(d('123.457').cmp(d('123.456')), 1);
    assert.equal(d('123.456').cmp(d('123.456')), 0);
    assert.equal(d('9.99').cmp(d('10')), -1);
    assert.equal(d('-9.99').cmp(d('-10')), 1);
    assert.equal(d('-10').cmp(d('-9.99')), -1);
  });

  test('sign, isZero, eq and toJSON', () => {
    assert.equal(d(-3).sign(), -1);
    assert.equal(d(3).sign(), 1);
    assert.equal(Dec.ZERO.sign(), 0);
    assert.equal(Dec.ZERO.isZero(), true);
    assert.equal(d('0.1').isZero(), false);
    assert.equal(d(1).eq(d('1.0')), true);
    assert.equal(d(1).eq(d(2)), false);
    assert.equal(d('1.5').toJSON(), '1.5');
    assert.equal(JSON.stringify({ v: d('-12.5') }), '{"v":"-12.5"}');
    assert.equal(JSON.stringify(Dec.ZERO), '"0"');
  });

  test('toString in plain notation', () => {
    assert.equal(Dec.ZERO.toString(), '0');
    assert.equal(d('-0.05').toString(), '-0.05');
    assert.equal(d('0.05').toString(), '0.05');
    assert.equal(d('12.345').toString(), '12.345');
    assert.equal(d('-12.345').toString(), '-12.345');
    assert.equal(d('1200').toString(), '1200');
    assert.equal(d('-1200').toString(), '-1200');
    assert.equal(d('0.5').toString(), '0.5');
  });

  test('toNumber: exact message past the double range, never -0, fast path edges', () => {
    fails(() => d('1e400').toNumber(), 'limit', 'limit: number out of range');
    fails(() => d('-1e309').toNumber(), 'limit', 'limit: number out of range');
    assert.equal(Object.is(d('-1e-400').toNumber(), 0), true);
    assert.equal(Object.is(d('1e-400').toNumber(), 0), true);
    assert.equal(d('1e22').toNumber(), 1e22);
    assert.equal(d('1e23').toNumber(), 1e23);
    assert.equal(d('1e-22').toNumber(), 1e-22);
    assert.equal(d('1e-23').toNumber(), 1e-23);
    assert.equal(d('-1.5e22').toNumber(), -1.5e22);
    assert.equal(d('9007199254740991').toNumber(), 9007199254740991);
    assert.equal(d('-9007199254740991').toNumber(), -9007199254740991);
    assert.equal(d('9007199254740993').toNumber(), 9007199254740992);
    assert.equal(d('-9007199254740993').toNumber(), -9007199254740992);
    assert.equal(d('12345678901234567890').toNumber(), 12345678901234567000);
    assert.equal(Object.is(Dec.ZERO.toNumber(), 0), true);
  });

  test('the 2^53 edge of make: coefficients just inside and outside strip trailing zeros the same way', () => {
    assert.equal(d(9007199254740991n).toString(), '9007199254740991');
    assert.equal(d(-9007199254740991n).toString(), '-9007199254740991');
    assert.equal(d(9007199254740992n).toString(), '9007199254740992');
    assert.equal(d(9007199254740992n).s, 0);
    assert.equal(d(9007199254740990n).s, -1);
    assert.equal(d(-9007199254740990n).c, -900719925474099n);
    assert.equal(d(90071992547409920n).c, 9007199254740992n);
    assert.equal(d(90071992547409920n).s, -1);
    assert.equal(d(-90071992547409920n).c, -9007199254740992n);
    assert.equal(d(100n).s, -2);
    assert.equal(d(-100n).s, -2);
  });

  test('make: the scale limit is checked on the stripped scale, with its message, in the small-coefficient path', () => {
    // No trailing zero (c = 1): the unstripped scale is the scale.
    fails(() => d('1e-300').mul(d('1e-101')), 'limit', 'limit: number out of range');
    assert.equal(d('1e-300').mul(d('1e-100')).s, 400);
    // Trailing zeros (c = 100, s = 700 - strips to s = 698): the stripped scale is what is compared.
    fails(() => d('2.5e-399').mul(d('4e-300')), 'limit', 'limit: number out of range');
    // c = 100, s = 402 strips to s = 400: allowed exactly at the edge; s = 403 strips to 401: refused.
    const ok = d('2.5e-399').mul(d('4e-2'));
    assert.equal(ok.c, 1n);
    assert.equal(ok.s, 400);
    fails(() => d('2.5e-399').mul(d('4e-3')), 'limit', 'limit: number out of range');
  });

  test('parse: the digit limit is reported before the scale limit', () => {
    fails(() => d('1'.repeat(201) + 'e-1000'), 'limit', 'limit: more than 200 digits');
    fails(() => d('1'.repeat(201) + 'e1000'), 'limit', 'limit: more than 200 digits');
  });
});
