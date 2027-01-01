import { stripRoleFromPolicy } from './role-refs';

describe('[workflows] stripRoleFromPolicy (a deleted role leaves a failure policy)', () => {
  test('removes the role from notify and keeps the others, in order, and the fallback', () => {
    expect(stripRoleFromPolicy({ notify: ['ops', 'finance', 'audit'], fireTransition: 'mark_failed' }, 'finance')).toEqual({ notify: ['ops', 'audit'], fireTransition: 'mark_failed' });
  });
  test('a notify list that empties is dropped; a fallback-only policy stays', () => {
    expect(stripRoleFromPolicy({ notify: ['ops'], fireTransition: 'mark_failed' }, 'ops')).toEqual({ fireTransition: 'mark_failed' });
  });
  test('a policy with nothing left is null (no empty object stored)', () => {
    expect(stripRoleFromPolicy({ notify: ['ops'] }, 'ops')).toBeNull();
    expect(stripRoleFromPolicy({ notify: ['ops', 'ops'] }, 'ops')).toBeNull();
  });
  test('a policy that does not name the role is returned as it is, and null stays null', () => {
    const p = { notify: ['ops'], fireTransition: 'x' };
    expect(stripRoleFromPolicy(p, 'finance')).toEqual(p);
    expect(stripRoleFromPolicy(null, 'finance')).toBeNull();
    expect(stripRoleFromPolicy({ fireTransition: 'x' }, 'finance')).toEqual({ fireTransition: 'x' });
  });
  test('does not change its input', () => {
    const p = { notify: ['ops', 'finance'] };
    stripRoleFromPolicy(p, 'finance');
    expect(p).toEqual({ notify: ['ops', 'finance'] });
  });
});
