import { CheckFailure } from '@wb/forms/logic';
import { visibleIf } from './form-server-checks';

describe('[forms] visibleIf', () => {
  it('shows with no rule, follows a passing or failing rule', () => {
    expect(visibleIf(null, {})).toBe(true);
    expect(visibleIf(undefined, {})).toBe(true);
    expect(visibleIf({ '==': [{ var: 'a' }, 1] }, { a: 1 })).toBe(true);
    expect(visibleIf({ '==': [{ var: 'a' }, 1] }, { a: 2 })).toBe(false);
  });

  it('does not hide a field on a rule error: the computed value is not computed (CheckFailure)', () => {
    expect(() => visibleIf({ nope: [1] }, {})).toThrow(CheckFailure);
    // `rule` needs a rule source the server-side check does not have; an error, never a silent "hidden"
    expect(() => visibleIf({ rule: ['r', {}] }, {})).toThrow(CheckFailure);
  });
});
