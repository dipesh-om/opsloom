import type { RoleDTO } from '@wb/types';
import { assertGrantableScope, assertNoManageMembersRole, assertRoleScopeUnchanged, callerMemberScope } from './member-scope';
import type { MemberAuth } from './rbac';

const role = (key: string, permissions: string[], memberScope: string | null = null): RoleDTO =>
  ({ key, name: key, description: null, permissions, isSystem: false, position: 0, memberScope }) as unknown as RoleDTO;
const roles = [
  role('member', []),
  role('hub_lead', ['manage_members'], 'reports_to'),
  role('region_lead', ['manage_members'], 'region_head'),
  role('hr', ['manage_members']),
  role('clerk', ['invite_members']),
];
const dave = (roleKeys: string[], over: Partial<MemberAuth> = {}): MemberAuth => ({ userId: 'd', role: 'member', roleKeys, status: 'active', ...over });

describe('[access] scoped member management: the caller scope', () => {
  test('owner and admin are never scoped', () => {
    expect(callerMemberScope(dave([], { role: 'owner' }), roles)).toBeNull();
    expect(callerMemberScope(dave(['hub_lead'], { role: 'admin' }), roles)).toBeNull();
  });
  test('a role without a scope covers the whole workspace', () => expect(callerMemberScope(dave(['hr']), roles)).toBeNull());
  test('a scoped role confines the caller to that attribute', () => expect(callerMemberScope(dave(['hub_lead']), roles)).toEqual(['reports_to']));
  test('two scoped roles give both attributes, sorted and without duplicates', () =>
    expect(callerMemberScope(dave(['region_lead', 'hub_lead', 'hub_lead']), roles)).toEqual(['region_head', 'reports_to']));
  test('an unscoped role next to a scoped one wins (permissions are a union)', () => expect(callerMemberScope(dave(['hub_lead', 'hr']), roles)).toBeNull());
  test('a role that does not grant manage_members does not widen a scoped caller', () =>
    expect(callerMemberScope(dave(['hub_lead', 'clerk']), roles)).toEqual(['reports_to']));
  test('no role grants manage_members: an empty scope, so nobody (fail closed)', () => expect(callerMemberScope(dave(['clerk']), roles)).toEqual([]));
  test('a role key that no longer exists grants nothing', () => expect(callerMemberScope(dave(['ghost', 'hub_lead']), roles)).toEqual(['reports_to']));
  test('a suspended caller has an empty scope', () => expect(callerMemberScope(dave(['hr'], { status: 'suspended' }), roles)).toEqual([]));
});

describe('[access] scoped member management: handing out roles', () => {
  test('an unscoped caller may hand out any role', () => expect(() => assertGrantableScope(null, ['hr', 'hub_lead'], roles)).not.toThrow());
  test('a scoped caller may hand out a role without manage_members', () => expect(() => assertGrantableScope(['reports_to'], ['clerk'], roles)).not.toThrow());
  test('a scoped caller may hand out a manage_members role scoped to their own attribute', () =>
    expect(() => assertGrantableScope(['reports_to'], ['hub_lead'], roles)).not.toThrow());
  test('a scoped caller may not hand out an unscoped manage_members role', () =>
    expect(() => assertGrantableScope(['reports_to'], ['hr'], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' })));
  test('a scoped caller may not hand out a manage_members role scoped to another attribute', () =>
    expect(() => assertGrantableScope(['reports_to'], ['region_lead'], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' })));
});

describe('[access] scoped member management: writing a role', () => {
  const mm = { permissions: ['manage_members'], memberScope: 'reports_to' };
  const none = { permissions: ['invite_members'], memberScope: null };
  test('an unscoped caller may write any scope', () => expect(() => assertRoleScopeUnchanged(null, none, mm)).not.toThrow());
  test('a scoped caller may leave manage_members and its scope as they are', () => {
    expect(() => assertRoleScopeUnchanged(['reports_to'], mm, { ...mm, permissions: ['manage_members', 'invite_members'] })).not.toThrow();
    expect(() => assertRoleScopeUnchanged(['reports_to'], none, { permissions: ['export_data'], memberScope: null })).not.toThrow();
  });
  test('a scoped caller may not add manage_members, remove it, or change its scope', () => {
    for (const [before, after] of [
      [none, mm],
      [null, mm],
      [mm, none],
      [mm, { ...mm, memberScope: null }],
      [mm, { ...mm, memberScope: 'region_head' }],
      [{ permissions: ['manage_members'], memberScope: null }, mm],
    ] as const) expect(() => assertRoleScopeUnchanged(['reports_to'], before, after)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
  });
});

describe('[access] scoped member management: default roles', () => {
  test('a scoped caller may not put any manage_members role in the defaults', () => {
    expect(() => assertNoManageMembersRole(['reports_to'], ['hub_lead'], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertNoManageMembersRole(['reports_to'], ['clerk'], roles)).not.toThrow();
    expect(() => assertNoManageMembersRole(null, ['hr'], roles)).not.toThrow();
  });
});
