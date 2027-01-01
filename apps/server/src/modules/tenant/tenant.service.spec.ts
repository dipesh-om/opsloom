import { runWithRequestContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import { ENTITY_TABLES, TENANT_ENTITIES, TenantService } from './tenant.service';

describe('[platform] TenantService', () => {
  test('resolveFrom maps each TenantEntity to its table', () => {
    expect(Object.keys(ENTITY_TABLES).sort()).toEqual([...TENANT_ENTITIES].sort());
  });

  test('ids that are not UUIDs are not_found without a database round trip', async () => {
    const withUser = jest.fn();
    const svc = new TenantService({ withUser } as unknown as DbService);
    const ctx = { requestId: 'r', actor: { kind: 'user' as const, userId: '11111111-1111-1111-1111-111111111111', roles: [], attributes: {} } };
    await runWithRequestContext(ctx, async () => {
      await expect(svc.resolveFrom('table', 'not-a-uuid')).rejects.toMatchObject({ code: 'not_found' });
      await expect(svc.resolveWorkspace('')).rejects.toMatchObject({ code: 'not_found' });
    });
    expect(withUser).not.toHaveBeenCalled();
  });

  test('without an authenticated user actor it refuses', async () => {
    const svc = new TenantService({ withUser: jest.fn() } as unknown as DbService);
    await runWithRequestContext({ requestId: 'r', actor: null }, async () => {
      await expect(svc.resolveWorkspace('acme')).rejects.toMatchObject({ code: 'unauthenticated' });
    });
  });
});
