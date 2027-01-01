import type { PermissionKey } from '@wb/types';
import { lastValueFrom, of } from 'rxjs';
import { PermissionService } from './permission.service';
import { RequireAnyPermission, RequirePermissionInterceptor } from './require-permission';

const service = (held: PermissionKey[]): PermissionService => {
  const s = new PermissionService({ withTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn({}) } as never);
  jest.spyOn(s, 'permissionsIn').mockResolvedValue(held);
  return s;
};
const ctx = {} as never;
jest.mock('../tenant/tenant.guard', () => ({ tenantContext: () => ({}) }));

describe('[platform] RequireAnyPermission: any one key is enough', () => {
  test('either key lets the caller through, and the held keys are returned', async () => {
    await expect(service(['run_inflow_import']).requireAny(ctx, ['manage_inflow', 'run_inflow_import'])).resolves.toEqual(['run_inflow_import']);
    await expect(service(['manage_inflow']).requireAny(ctx, ['manage_inflow', 'run_inflow_import'])).resolves.toEqual(['manage_inflow']);
  });

  test('neither key: 403 missing_permission naming the FIRST key', async () => {
    await expect(service(['view_inflow_runs']).requireAny(ctx, ['manage_inflow', 'run_inflow_import'])).rejects.toMatchObject({ code: 'missing_permission', details: { permission: 'manage_inflow' } });
  });

  test('a key outside the list does not count (view_inflow_runs is not an import right)', async () => {
    await expect(service(['view_inflow_runs', 'manage_tables']).requireAny(ctx, ['run_inflow_import'])).rejects.toMatchObject({ details: { permission: 'run_inflow_import' } });
  });
});

describe('[platform] RequireAnyPermission: sharp edges closed', () => {
  test('an empty list is refused when the decorator is applied (it would otherwise guard nothing)', () => {
    expect(() => (RequireAnyPermission as (...p: PermissionKey[]) => unknown)()).toThrow(/at least one/);
  });

  test('a route that also carries RequirePermission needs BOTH: the weaker any-of never replaces the exact key', async () => {
    const permissions = { require: jest.fn().mockResolvedValue(undefined), requireAny: jest.fn().mockResolvedValue([]) };
    const reflector = { getAllAndOverride: (key: string) => (key === 'wb:require-permission' ? 'manage_inflow' : ['run_inflow_import']) };
    const interceptor = new RequirePermissionInterceptor(reflector as never, permissions as never);
    const next = { handle: () => of('ok') };
    await expect(lastValueFrom(interceptor.intercept({ getHandler: () => null, getClass: () => null } as never, next as never))).resolves.toBe('ok');
    expect(permissions.require).toHaveBeenCalledWith({}, 'manage_inflow');
    expect(permissions.requireAny).toHaveBeenCalledWith({}, ['run_inflow_import']);
  });
});
