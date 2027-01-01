import { effectiveBlankBelow } from './report-overrides';

describe('[reports] k_min effective blanking threshold', () => {
  it('is undefined with no override or only null overrides (blanking off)', () => {
    expect(effectiveBlankBelow([])).toBeUndefined();
    expect(effectiveBlankBelow([null, null])).toBeUndefined();
  });
  it('is the largest of the workspace floor and every override k', () => {
    expect(effectiveBlankBelow([3], 5)).toBe(5);
    expect(effectiveBlankBelow([3, 12, null], 5)).toBe(12);
    expect(effectiveBlankBelow([8], 10)).toBe(10);
  });
  it('defaults the floor to 5 and caps at 100', () => {
    expect(effectiveBlankBelow([2])).toBe(5);
    expect(effectiveBlankBelow([100], 100)).toBe(100);
  });
});
