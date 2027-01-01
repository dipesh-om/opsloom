import { PlatformError } from '../../../common/errors';
import { minorToRupees, parseRupeesMinor, rupeesToMinor } from './money';

// Track H Task 3: exact paise <-> rupee-string math (Cashfree takes rupees on the wire; no floats anywhere).
describe('[integrations] payments money', () => {
  test('[integrations] rupeesToMinor is exact', () => {
    expect(rupeesToMinor('0.10')).toBe(10);
    expect(rupeesToMinor('123.45')).toBe(12345);
    expect(rupeesToMinor('1')).toBe(100);
    expect(rupeesToMinor('1.5')).toBe(150);
  });

  test.each(['1.234', '-1', '1e2', '', 'NaN', '0', '0.00', ' 1', '1.', '.5', '+1', '1,5'])('[integrations] rupeesToMinor rejects bad input %j', (s) => {
    expect(() => rupeesToMinor(s)).toThrow(PlatformError);
    try {
      rupeesToMinor(s);
    } catch (e) {
      expect((e as PlatformError).code).toBe('type_mismatch');
    }
  });

  test('[integrations] rupeesToMinor rejects an amount beyond the safe integer range', () => {
    expect(() => rupeesToMinor('90071992547409.92')).toThrow(PlatformError);
  });

  test('[integrations] parseRupeesMinor is the non-throwing form: numbers and strings, null for anything rupeesToMinor rejects', () => {
    expect(parseRupeesMinor(100.5)).toBe(10050);
    expect(parseRupeesMinor(0.1)).toBe(10);
    expect(parseRupeesMinor('1.15')).toBe(115);
    for (const v of [1.005, 1e21, 0, -1, 'abc', null, undefined, Number.NaN, Infinity, {}, '90071992547409.92']) expect(parseRupeesMinor(v)).toBeNull();
  });

  test('[integrations] minorToRupees round-trips', () => {
    expect(minorToRupees(5)).toBe('0.05');
    // 1..10^9: the first 2000, a stride across the range and the top end
    const sample: number[] = [];
    for (let n = 1; n <= 2000; n++) sample.push(n);
    for (let n = 2001; n <= 1_000_000_000; n += 7_654_321) sample.push(n);
    sample.push(999_999_999, 1_000_000_000);
    for (const n of sample) expect(rupeesToMinor(minorToRupees(n))).toBe(n);
  });

  test('[integrations] minorToRupees rejects non-positive and non-integer input', () => {
    for (const n of [0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) expect(() => minorToRupees(n)).toThrow(PlatformError);
  });

  test('[integrations] no float arithmetic', () => {
    expect(minorToRupees(1)).toBe('0.01');
    expect(minorToRupees(29)).toBe('0.29');
    expect(minorToRupees(115)).toBe('1.15');
    expect(minorToRupees(1000000007)).toBe('10000000.07');
    expect(minorToRupees(12345)).toBe('123.45');
    expect(minorToRupees(100)).toBe('1.00');
    expect(minorToRupees(150)).toBe('1.50');
  });
});
