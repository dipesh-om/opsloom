import { deniedCoalesceKey } from './platform-denied-key';

describe('[security] denied-audit coalesce key', () => {
  const t = new Date('2026-10-03T12:34:56.000Z');
  test('non-members coalesce per hour', () => expect(deniedCoalesceKey('not_platform_member', t)).toBe('2026-10-03T12'));
  test('every other denial is per minute', () => {
    for (const c of ['missing_permission', 'mfa_required', 'forbidden']) expect(deniedCoalesceKey(c, t)).toBe('2026-10-03T12:34');
  });
  test('the next minute is a new bucket, the next minute for a non-member is not', () => {
    const u = new Date('2026-10-03T12:35:00.000Z');
    expect(deniedCoalesceKey('missing_permission', u)).not.toBe(deniedCoalesceKey('missing_permission', t));
    expect(deniedCoalesceKey('not_platform_member', u)).toBe(deniedCoalesceKey('not_platform_member', t));
  });
});
