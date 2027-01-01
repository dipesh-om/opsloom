import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Dec } from './decimal.ts';

/** The common binary rounding, half away from zero: the reference the exact decimals are compared with. */
const round2 = (x: number): number => (Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-7)) / 100 + 0;

describe('[rules] decimal arithmetic is exact', () => {
  const d = (x: number | string) => Dec.from(x);
  test('shortest text form in, exact sums out', () => {
    assert.equal(d(0.1).add(d(0.2)).toNumber(), 0.3);
    assert.equal(d(1e-7).toString(), '0.0000001');
    assert.equal(d(1.5e21).toString(), '1500000000000000000000');
  });
  test('division keeps 20 places half away, then rounding', () => {
    assert.equal(d(10).div(d(3)).toString(), '3.33333333333333333333');
    assert.equal(d(2).div(d(3)).toString(), '0.66666666666666666667');
    assert.equal(d(10).div(d(3)).mul(d(3)).round(2).toNumber(), 10);
    assert.throws(() => d(1).div(d(0)), /division_by_zero/);
  });
  test('round, floor and ceil to places, half away from zero, never -0', () => {
    assert.equal(d(2.345).round(2).toNumber(), 2.35);
    assert.equal(d(-0.005).round(2).toNumber(), -0.01);
    assert.equal(Object.is(d(-0.004).round(2).toNumber(), -0), false);
    assert.equal(d(1234.5).round(-2).toNumber(), 1200);
    assert.equal(d(-1.21).floor(1).toNumber(), -1.3);
    assert.equal(d(-1.29).ceil(1).toNumber(), -1.2);
    assert.equal(d(1.005).round(99).toNumber(), 1.005);
  });
  test('mod follows the dividend sign', () => assert.equal(d(-7).mod(d(3)).toNumber(), -1));
  test('invalid and oversized input is refused', () => {
    for (const bad of [NaN, Infinity, 'abc', '', '1.2.3', '0x10']) assert.throws(() => d(bad as never), /invalid_argument/);
    assert.equal(Dec.tryFrom('nope'), null);
    assert.equal(d(' +.5 ').toString(), '0.5');
    assert.throws(() => d('9'.repeat(201)), /limit/);
    assert.equal(d(0).toString(), '0');
    assert.equal(d('-0.0').toString(), '0');
  });
  test('binary round2 agrees on the fixture values', () => {
    for (const x of [4550.004, 4550.005, -4550.005, 1024.995, 0.125]) assert.equal(d(x).round(2).toNumber(), round2(x));
  });
  test('round trip: Dec.from(String(n)).toNumber() === n for finite doubles', () =>
    fc.assert(fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (n) => Object.is(Dec.from(n).toNumber(), n === 0 ? 0 : n))));
});

describe('[rules] decimal edge cases and limits (review of Task 3)', () => {
  const d = (x: number | string | bigint) => Dec.from(x);
  const cpuMs = (): number => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }; // process CPU time: does not grow when other processes compete for the cores
  const fast = (f: () => unknown, ms = 20_000) => {
    const t = cpuMs();
    try {
      f();
    } catch {
      /* the time is what is checked */
    }
    assert.ok(cpuMs() - t < ms, `took ${Math.round(cpuMs() - t)} ms of CPU`);
  };

  test('division rounds half away from zero for every sign combination', () => {
    const cases: [number, number, string][] = [
      [7, 2, '4'], [-7, 2, '-4'], [7, -2, '-4'], [-7, -2, '4'],
      [5, 2, '3'], [-5, 2, '-3'], [5, -2, '-3'], [-5, -2, '3'],
      [1, 3, '0'], [-1, 3, '0'], [2, 3, '1'], [-2, 3, '-1'], [2, -3, '-1'], [-2, -3, '1'],
    ];
    for (const [a, b, q] of cases) assert.equal(d(a).div(d(b), 0).toString(), q, `${a} / ${b}`);
    assert.equal(d(-2).div(d(3)).toString(), '-0.66666666666666666667');
    assert.equal(d(2).div(d(-3)).toString(), '-0.66666666666666666667');
    assert.equal(d(-2).div(d(-3)).toString(), '0.66666666666666666667');
    assert.equal(d(-10).div(d(3)).toString(), '-3.33333333333333333333');
    assert.equal(d(1).div(d(8)).toString(), '0.125');
    assert.equal(d(1200).div(d('0.0003')).toString(), '4000000');
  });

  test('floor and ceil on negatives and at negative places', () => {
    assert.equal(d(-1250).round(-2).toString(), '-1300');
    assert.equal(d(-1250).floor(-2).toString(), '-1300');
    assert.equal(d(-1250).ceil(-2).toString(), '-1200');
    assert.equal(d(-1200).floor(-2).toString(), '-1200');
    assert.equal(d(-0.5).floor().toString(), '-1');
    assert.equal(d(-0.5).ceil().toNumber(), 0);
    assert.equal(Object.is(d(-0.5).ceil().toNumber(), -0), false);
    assert.equal(d(1200).round(-3).toString(), '1000');
    assert.equal(d(1500).round(-3).toString(), '2000');
  });

  test('places are clamped like roundHalfAway, including ±Infinity; NaN means 0', () => {
    assert.equal(d('1.123456789012').round(Infinity).toString(), '1.123456789');
    assert.equal(d('12345678901').round(-Infinity).toString(), '10000000000');
    assert.equal(d(2.5).round(NaN).toString(), '3');
    assert.equal(d(2.567).round(1.9).toString(), '2.6');
  });

  test('numbers enter through their shortest text, exponent forms included', () => {
    assert.equal(d(1e21).toString(), '1000000000000000000000');
    assert.equal(d(-1e-7).toString(), '-0.0000001');
    assert.equal(d(-0).toString(), '0');
    assert.equal(Object.is(d(-0).toNumber(), 0), true);
    assert.equal(d(5e-324).toNumber(), 5e-324);
    assert.equal(d(Number.MAX_VALUE).toNumber(), Number.MAX_VALUE);
    assert.equal(d(-Number.MAX_VALUE).toNumber(), -Number.MAX_VALUE);
    assert.equal(d('-0e5').toString(), '0');
    for (const bad of [-Infinity, '1e', 'e5', '-', '.', '1 2', '١']) assert.throws(() => d(bad as never), /invalid_argument/);
  });

  test('a large scale stays large: equality and compare do not depend on the representation', () => {
    assert.equal(d(1200).eq(d('1200.000')), true);
    assert.equal(d('12e2').eq(d(1200)), true);
    assert.equal(d(1200).cmp(d(1201)), -1);
    assert.equal(d('1e300').cmp(d('1e-300')), 1);
    assert.equal(d('-1e300').cmp(d('1e-300')), -1);
    assert.equal(d('-1e300').cmp(d('-1e-300')), -1);
    assert.equal(d('1e-300').cmp(d('2e-300')), -1);
    assert.equal(d('1e-300').cmp(Dec.ZERO), 1);
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.double({ noNaN: true, noDefaultInfinity: true }), (a, b) =>
        d(a).cmp(d(b)) === (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  test('long numeric text is refused at once (no regex or trailing-zero blow-up)', () => {
    fast(() => d('1'.repeat(100_000) + 'x'));
    fast(() => d('1' + '0'.repeat(100_000)));
    fast(() => d('1' + '0'.repeat(100_000) + '1'));
    fast(() => d('0.' + '0'.repeat(100_000) + '1'));
    fast(() => d(10n ** 100_000n));
    assert.throws(() => d('1'.repeat(100_000) + 'x'), /invalid_argument/);
    assert.throws(() => d('1' + '0'.repeat(100_000)), /limit/);
    assert.throws(() => d(10n ** 100_000n), /limit/);
    assert.equal(d('1' + '0'.repeat(300)).toString(), '1' + '0'.repeat(300));
  });

  test('the scale is bounded, so repeated products cannot build huge strings', () => {
    assert.throws(() => d('1e-300').mul(d('1e-300')), /limit/);
    assert.throws(() => d('1e300').mul(d('1e300')), /limit/);
    fast(() => {
      let x = d('1e-100');
      for (let i = 0; i < 10_000; i++) x = x.mul(d('1e-100'));
    });
  });

  test('toNumber refuses values outside the double range instead of returning Infinity', () => {
    assert.throws(() => d('1e400').toNumber(), /limit/);
    assert.throws(() => d('-1e400').toNumber(), /limit/);
    assert.equal(d('1e400').toString(), '1' + '0'.repeat(400));
  });

  test('div with non-finite places is invalid_argument, not a RangeError', () => {
    assert.throws(() => d(1).div(d(3), NaN), /invalid_argument/);
    assert.throws(() => d(1).div(d(3), Infinity), /invalid_argument/);
  });

  // roundHalfAway (@wb/forms) shifts the decimal text and then rounds a double, so it is exact only while
  // |x·10^p| stays well inside 2^53 (it drifts near 2^53, returns NaN past 1e21 and multiplies in binary for
  // exponent forms). Dec.round is exact everywhere, so they agree on that range and Dec is right outside it.
  test('round agrees with roundHalfAway (@wb/forms) where that is exact', async () => {
    const { roundHalfAway } = await import('../../forms/src/logic/logic.ts');
    fc.assert(
      fc.property(fc.integer({ min: -1e9, max: 1e9 }), fc.integer({ min: 0, max: 6 }), fc.integer({ min: -10, max: 4 }), (i, k, p) => {
        const x = i / 10 ** k;
        return d(x).round(p).toNumber() === roundHalfAway(x, p);
      }),
      { numRuns: 20_000 },
    );
  });

  // round2 rounds Math.round(|x|·100 + 1e-7) in binary: it matches exact rounding for amounts with
  // up to 3 decimals below 1e7, but past ~1e8 a half-paisa tie can go down (317109936.465 → .46, Dec .47), and a
  // value within 1e-7 paisa below a tie goes up (0.0049999999 → 0.01, Dec 0). Track T's generators must stay in
  // range or record those as known differences.
  test('round(2) agrees with binary round2 for money below 1e7 with up to 3 decimals', () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e10 + 1, max: 1e10 - 1 }), (i) => {
        const x = i / 1000;
        return d(x).round(2).toNumber() === round2(x);
      }),
      { numRuns: 20_000 },
    );
    assert.equal(d(317109936.465).round(2).toNumber(), 317109936.47);
    assert.equal(round2(317109936.465), 317109936.46);
  });
});

describe('[rules] the fast paths for doubles agree with the general parser (speed work, spec §12.5)', () => {
  // Dec.from(number) has quick routes for plain short doubles and whole hundredths; Dec.from(String(n)) always parses.
  const same = (n: number) => {
    const a = Dec.from(n);
    const b = Dec.from(String(n));
    assert.equal(a.c, b.c);
    assert.equal(a.s, b.s);
  };
  test('whole-paise money, whole numbers, tiny and huge doubles', () => {
    for (const n of [0, -0, 1, -1, 0.1, 0.05, 0.5, 100, 1200, -1200, 12345.67, 1e15, 1e21, 1e-7, 5e-324, 123456789012345, 9007199254740993, 0.1 + 0.2, 1e13, 9999999999999.99]) same(n);
    fc.assert(fc.property(fc.integer({ min: -1e13, max: 1e13 }), (p) => same(p / 100)));
    fc.assert(fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), same));
    fc.assert(fc.property(fc.integer({ min: -1e9, max: 1e9 }), fc.integer({ min: 0, max: 15 }), (i, k) => same(i / 10 ** k)));
  });
  test('toNumber of a coefficient/scale pair equals Number of its text', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 60n), max: 2n ** 60n }), fc.integer({ min: -30, max: 30 }), (c, s) => {
        const d = Dec.from(c).mul(Dec.from(`1e${-s}`));
        const ref = Number(d.toString());
        assert.equal(Object.is(d.toNumber(), ref === 0 ? 0 : ref), true);
      }),
    );
  });
});
