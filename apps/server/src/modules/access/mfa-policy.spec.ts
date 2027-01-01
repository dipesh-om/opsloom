import { normalizePolicyRoles, pendingMembers, policyCovers } from './mfa-policy';

describe('[security] second-factor policy matcher (SP1-01c)', () => {
  test('no policy covers nobody; any listed role among [base, ...keys] covers', () => {
    expect(policyCovers(undefined, ['owner'])).toBe(false);
    expect(policyCovers([], ['owner'])).toBe(false);
    expect(policyCovers(['admin'], ['member'])).toBe(false);
    expect(policyCovers(['admin', 'auditor'], ['member', 'auditor'])).toBe(true);
    expect(policyCovers(['owner'], [])).toBe(false);
  });

  test('keys are deduplicated in first-seen order and unknown ones are split off', () => {
    const known = new Set(['owner', 'admin', 'member', 'auditor']);
    expect(normalizePolicyRoles(['admin', 'ghost', 'admin', 'auditor'], known)).toEqual({ kept: ['admin', 'auditor'], unknown: ['ghost'] });
  });

  test('pending = covered members without a second factor', () => {
    const m = (userId: string, role: 'owner' | 'admin' | 'member', enabled: boolean, roleKeys: string[] = []) => ({ userId, role, roleKeys, enabled });
    const members = [m('a', 'owner', true), m('b', 'admin', false), m('c', 'member', false, ['auditor']), m('d', 'member', false)];
    expect(pendingMembers(['admin', 'auditor'], members).map((x) => x.userId)).toEqual(['b', 'c']);
  });
});
