import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { PlatformMembersController } from './members.controller';
import { PLATFORM_AUDIT_DENIED_KEY, PLATFORM_ROUTE_KEY } from './platform-route.decorator';

const proto = PlatformMembersController.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
const meta = (name: string) => ({
  route: Reflect.getMetadata(PLATFORM_ROUTE_KEY, proto[name]) as { permission: string; action: string },
  denied: Reflect.getMetadata(PLATFORM_AUDIT_DENIED_KEY, proto[name]) as string | undefined,
  path: Reflect.getMetadata(PATH_METADATA, proto[name]) as string,
  method: Reflect.getMetadata(METHOD_METADATA, proto[name]) as number,
});

describe('[platform-admin] PlatformMembersController metadata', () => {
  test('list needs view_platform; lookup and both writes need manage_platform_members (owner only)', () => {
    expect(meta('list').route).toEqual({ permission: 'view_platform', action: 'members.list' });
    expect(meta('lookup').route).toEqual({ permission: 'manage_platform_members', action: 'users.lookup' });
    expect(meta('set').route).toEqual({ permission: 'manage_platform_members', action: 'members.set' });
    expect(meta('remove').route).toEqual({ permission: 'manage_platform_members', action: 'members.remove' });
  });
  test('handlers that can raise a 403 from SQL carry @PlatformAuditDenied with the route action', () => {
    expect(meta('set').denied).toBe('members.set');
    expect(meta('remove').denied).toBe('members.remove');
    expect(meta('lookup').denied).toBe('users.lookup');
  });
  test('paths', () => {
    expect([meta('list').path, meta('lookup').path, meta('set').path, meta('remove').path]).toEqual(['members', 'users', 'members/:userId', 'members/:userId']);
  });
});
