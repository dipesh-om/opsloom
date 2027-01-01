import type { Transaction } from 'kysely';
import type { TenantContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { idempotencyActorId, IDEMPOTENCY_ACTOR_IDS, IdempotencyService } from './idempotency.service';

const ctx: TenantContext = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  requestId: 'r',
  actor: { kind: 'user', userId: '00000000-0000-4000-8000-000000000002' },
} as TenantContext;

describe('[platform] IdempotencyService.bind (Rev 7b F4)', () => {
  const service = new IdempotencyService({} as DbService);
  const tx = {} as Transaction<DB>; // never touched by a no-op bind

  test('no key is a no-op: null, and undefined as `@Headers()` yields for a missing header', async () => {
    await expect(service.bind(tx, ctx, null)).resolves.toBeUndefined();
    await expect(service.bind(tx, ctx, undefined as unknown as string | null)).resolves.toBeUndefined();
  });

  test('a key outside an @Idempotent route is a programming error', async () => {
    await expect(service.bind(tx, ctx, 'k-00000001')).rejects.toMatchObject({ code: 'internal' });
  });

  test('actor ids: a user is scoped by its own id, other actor kinds by a fixed per-kind UUID', () => {
    expect(idempotencyActorId(ctx.actor)).toBe('00000000-0000-4000-8000-000000000002');
    expect(idempotencyActorId({ kind: 'workflow' } as TenantContext['actor'])).toBe(IDEMPOTENCY_ACTOR_IDS.workflow);
    expect(new Set(Object.values(IDEMPOTENCY_ACTOR_IDS)).size).toBe(3);
  });
});
