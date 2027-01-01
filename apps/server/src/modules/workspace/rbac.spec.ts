import { PERMISSION_KEYS, type RoleDTO, SYSTEM_ROLE_KEYS } from '@wb/types';
import {
  assertAccessGrantable,
  assertCustomKeys,
  assertGrantableRoles,
  assertRolePermissionsGrantable,
  effectiveRoles,
  isAdmin,
  type MemberAuth,
  permissionsOf,
  resolvePermissions,
} from './rbac';

describe('[access] RBAC core', () => {
  const dave: MemberAuth = { userId: 'd', role: 'member', roleKeys: ['clerk'], status: 'active' };
  const roles = [
    { key: 'member', name: 'Member', permissions: [] },
    { key: 'clerk', name: 'Clerk', permissions: ['invite_members'] },
    { key: 'hr', name: 'HR', permissions: ['manage_members', 'invite_members'] },
  ] as unknown as RoleDTO[];

  const noUnmask = PERMISSION_KEYS.filter((k) => k !== 'unmask_data');
  test('owner and admin hold all permissions except unmask_data (SP-CB-09)', () => {
    expect(resolvePermissions({ ...dave, role: 'admin' }, roles)).toEqual(noUnmask);
    expect(resolvePermissions({ ...dave, role: 'owner', roleKeys: [] }, roles)).toEqual(noUnmask);
  });
  test('owner/admin get unmask_data only from a custom role that lists it; the stored owner/admin rows do not count', () => {
    const withUnmask = [
      ...roles,
      { key: 'revealer', name: 'Revealer', permissions: ['unmask_data'] },
      { key: 'owner', name: 'Owner', permissions: [...PERMISSION_KEYS] },
      { key: 'admin', name: 'Admin', permissions: [...PERMISSION_KEYS] },
    ] as unknown as RoleDTO[];
    expect(resolvePermissions({ ...dave, role: 'admin', roleKeys: [] }, withUnmask)).toEqual(noUnmask);
    expect(resolvePermissions({ ...dave, role: 'owner', roleKeys: [] }, withUnmask)).toEqual(noUnmask);
    expect(resolvePermissions({ ...dave, role: 'admin', roleKeys: ['revealer'] }, withUnmask)).toEqual([...PERMISSION_KEYS]);
    expect(resolvePermissions({ ...dave, role: 'admin', roleKeys: ['revealer'], status: 'suspended' }, withUnmask)).toEqual([]);
  });
  test('member permissions are the union of base + custom roles in catalog order', () =>
    expect(resolvePermissions(dave, roles)).toEqual(['invite_members']));
  test('union keeps catalog order across roles', () =>
    expect(resolvePermissions({ ...dave, roleKeys: ['clerk', 'hr'] }, roles)).toEqual(['invite_members', 'manage_members']));
  test('suspended member has no roles and no permissions', () => {
    expect(effectiveRoles({ ...dave, status: 'suspended' })).toEqual([]);
    expect(resolvePermissions({ ...dave, status: 'suspended' }, roles)).toEqual([]);
    expect(resolvePermissions({ ...dave, role: 'admin', status: 'suspended' }, roles)).toEqual([]);
  });
  test('effectiveRoles is base role then custom keys', () => expect(effectiveRoles(dave)).toEqual(['member', 'clerk']));
  test('isAdmin: owner and admin only', () => {
    expect(isAdmin({ ...dave, role: 'owner' })).toBe(true);
    expect(isAdmin({ ...dave, role: 'admin' })).toBe(true);
    expect(isAdmin(dave)).toBe(false);
  });
  test('rule 1: non-admin cannot hand out a role with permissions they lack', () =>
    expect(() => assertGrantableRoles(dave, ['invite_members'], ['hr'], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' })));
  test('rule 1: the error names the role', () =>
    expect(() => assertGrantableRoles(dave, ['invite_members'], ['hr'], roles)).toThrow('"HR"'));
  test('rule 1: non-admin can hand out a role within their permissions', () =>
    expect(() => assertGrantableRoles(dave, ['invite_members'], ['clerk', 'member'], roles)).not.toThrow());
  test('rule 1: unknown role key → unknown_role', () =>
    expect(() => assertGrantableRoles(dave, ['invite_members'], ['ghost'], roles)).toThrow(expect.objectContaining({ code: 'unknown_role' })));
  test('rule 1: admin can hand out any custom role', () =>
    expect(() => assertGrantableRoles({ ...dave, role: 'admin' }, [...PERMISSION_KEYS], ['hr'], roles)).not.toThrow());
  test('rule 1: a non-admin can never hand out owner or admin, whatever their stored permissions', () => {
    const withSystem = [...roles, { key: 'owner', name: 'Owner', permissions: [] }, { key: 'admin', name: 'Admin', permissions: [] }] as unknown as RoleDTO[];
    for (const k of ['owner', 'admin'])
      expect(() => assertGrantableRoles(dave, [...PERMISSION_KEYS], [k], withSystem)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
  });
  test('rule 1: a role with an unknown stored permission is not grantable by a non-admin', () => {
    const odd = [{ key: 'odd', name: 'Odd', permissions: ['invite_members', 'bogus'] }] as unknown as RoleDTO[];
    expect(() => assertGrantableRoles(dave, [...PERMISSION_KEYS], ['odd'], odd)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
  });
  test('suspended admin is not an admin for the anti-escalation rules', () => {
    const sAdmin: MemberAuth = { ...dave, role: 'admin', status: 'suspended' };
    expect(isAdmin(sAdmin)).toBe(false);
    expect(() => assertGrantableRoles(sAdmin, [], ['hr'], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertRolePermissionsGrantable(sAdmin, [], ['manage_members'])).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertAccessGrantable(sAdmin, 'admin')).toThrow(expect.objectContaining({ code: 'not_grantable' }));
  });
  test('rule 2: unknown permission keys are never treated as held', () =>
    expect(() => assertRolePermissionsGrantable(dave, ['invite_members'], ['bogus' as never])).toThrow(expect.objectContaining({ code: 'not_grantable' })));
  test('rule 2: non-admin cannot create a role with permissions they lack', () =>
    expect(() => assertRolePermissionsGrantable(dave, ['invite_members'], ['manage_members'])).toThrow(
      expect.objectContaining({ code: 'not_grantable' }),
    ));
  test('rule 2: non-admin can create a role within their permissions; admin any', () => {
    expect(() => assertRolePermissionsGrantable(dave, ['invite_members'], ['invite_members'])).not.toThrow();
    expect(() => assertRolePermissionsGrantable({ ...dave, role: 'owner' }, [], ['manage_members'])).not.toThrow();
  });
  test('rule 3: custom-role arrays refuse system keys', () => {
    for (const k of SYSTEM_ROLE_KEYS) expect(() => assertCustomKeys([k], roles)).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertCustomKeys(['ghost'], roles)).toThrow(expect.objectContaining({ code: 'unknown_role' }));
    expect(() => assertCustomKeys(['clerk', 'hr'], roles)).not.toThrow();
  });
  test('rule 7: non-admin cannot change access for a role they hold, base role included', () => {
    expect(() => assertAccessGrantable(dave, 'clerk')).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertAccessGrantable(dave, 'member')).toThrow(expect.objectContaining({ code: 'not_grantable' }));
    expect(() => assertAccessGrantable(dave, 'approver')).not.toThrow();
    expect(() => assertAccessGrantable({ ...dave, role: 'admin' }, 'admin')).not.toThrow();
  });
});

describe('[platform] permissionsOf', () => {
  test('owner and admin hold all PERMISSION_KEYS but unmask_data, in catalog order', () => {
    const noUnmask = PERMISSION_KEYS.filter((k) => k !== 'unmask_data');
    expect(permissionsOf('owner', [])).toEqual(noUnmask);
    expect(permissionsOf('admin', [])).toEqual(noUnmask);
    expect(permissionsOf('admin', [['unmask_data']])).toEqual([...PERMISSION_KEYS]);
  });

  test('a member holds the union of its roles in catalog order; unknown keys are dropped', () => {
    expect(permissionsOf('member', [['view_audit', 'nope'], ['manage_tables'], []])).toEqual(['manage_tables', 'view_audit']);
    expect(permissionsOf('member', [])).toEqual([]);
  });
});
