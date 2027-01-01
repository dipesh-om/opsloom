import { checkRowShape, fingerprint, invitationBlocks, isPhoneLikeKey, wouldHoldUnmask } from './member-rules';

describe('[security] [migration] the member row rules', () => {
  const ok = { key: 'staff-1', phone: '+15550100001' };

  test('a phone is never a key', () => {
    for (const k of ['+15550100001', '15550100001', '+1 (555) 010-0001', '555.010.0001']) expect(isPhoneLikeKey(k)).toBe(true);
    for (const k of ['staff-17', 'a'.repeat(64), '12345', 'abc1234567890']) expect(isPhoneLikeKey(k)).toBe(false);
    expect(checkRowShape({ ...ok, key: '+15550100002' })).toBe('key_is_phone');
  });

  test('owner and admin are refused as role and as role key; member works', () => {
    expect(checkRowShape({ ...ok, role: 'owner' })).toBe('owner_or_admin_refused');
    expect(checkRowShape({ ...ok, role: 'admin' })).toBe('owner_or_admin_refused');
    for (const k of ['owner', 'admin', 'member']) expect(checkRowShape({ ...ok, roleKeys: [k] })).toBe('owner_or_admin_refused');
    expect(checkRowShape({ ...ok, role: 'member' })).toBeNull();
    expect(checkRowShape(ok)).toBeNull();
    expect(checkRowShape({ ...ok, roleKeys: ['Bad Key'] })).toBe('unknown_role');
  });

  test('a missing phone is no_phone and a bad one is invalid_phone, even with an email', () => {
    expect(checkRowShape({ key: 'a' })).toBe('no_phone');
    expect(checkRowShape({ key: 'a', email: 'x@example-co.test' })).toBe('no_phone');
    expect(checkRowShape({ key: 'a', phone: '12345' })).toBe('invalid_phone');
  });

  test('the fingerprint is stable under order, changes with what it covers and ignores the rest', () => {
    const base = { status: 'active', roleKeys: ['b', 'a'], attributes: { hubs: ['x', 'y'], other: 1 } };
    const f = fingerprint(base, ['hubs']);
    expect(fingerprint({ ...base, roleKeys: ['a', 'b'] }, ['hubs'])).toBe(f);
    expect(fingerprint(base, ['hubs', 'hubs'])).toBe(f);
    expect(fingerprint({ ...base, status: 'suspended' }, ['hubs'])).not.toBe(f);
    expect(fingerprint({ ...base, roleKeys: ['a'] }, ['hubs'])).not.toBe(f);
    expect(fingerprint({ ...base, attributes: { ...base.attributes, hubs: ['x'] } }, ['hubs'])).not.toBe(f);
    expect(fingerprint({ ...base, attributes: { ...base.attributes, other: 2, added_later: true } }, ['hubs'])).toBe(f);
    expect(fingerprint({ ...base, attributes: { hubs: { b: 1, a: 2 } } }, ['hubs'])).toBe(fingerprint({ ...base, attributes: { hubs: { a: 2, b: 1 } } }, ['hubs']));
  });

  test('unmask is judged on effective permissions, the member role row included', () => {
    const roles = (memberPerms: string[]) => [{ key: 'member', permissions: memberPerms }, { key: 'plain', permissions: ['read_rows'] }, { key: 'sees', permissions: ['unmask_data'] }] as never;
    expect(wouldHoldUnmask([], roles(['unmask_data']))).toBe(true);
    expect(wouldHoldUnmask(['sees'], roles([]))).toBe(true);
    expect(wouldHoldUnmask(['plain'], roles([]))).toBe(false);
    expect(wouldHoldUnmask([], roles([]))).toBe(false);
  });

  test('an invitation blocks only while pending, for the real email or the stand-in address', () => {
    const now = new Date('2026-01-10T00:00:00Z');
    const pending = { email: 'p15550100001@phone.invalid', acceptedAt: null, revokedAt: null, expiresAt: new Date('2026-01-20T00:00:00Z') };
    const s = 'p15550100001@phone.invalid';
    expect(invitationBlocks(pending, now, undefined, s)).toBe(true);
    expect(invitationBlocks({ ...pending, email: 'a@example-co.test' }, now, 'A@Example-co.test', s)).toBe(true);
    expect(invitationBlocks({ ...pending, email: 'a@example-co.test' }, now, undefined, s)).toBe(false);
    expect(invitationBlocks({ ...pending, acceptedAt: now }, now, undefined, s)).toBe(false);
    expect(invitationBlocks({ ...pending, revokedAt: now }, now, undefined, s)).toBe(false);
    expect(invitationBlocks({ ...pending, expiresAt: new Date('2026-01-01T00:00:00Z') }, now, undefined, s)).toBe(false);
    expect(invitationBlocks({ ...pending, email: 'b@example-co.test' }, now, 'a@example-co.test', s)).toBe(false);
  });
});
