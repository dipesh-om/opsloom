import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { RateLimitService } from '../ratelimit/ratelimit.service';

/** Calls per user, per operation, per clock minute. */
export const RATE_LIMIT_PER_MINUTE = 60;
/** Service identities (workflow, sync, system): N's per-workspace bucket `integrations:<operationId>`; 10 tokens/s refill. */
export const SERVICE_BUCKET = { capacity: 600, refillPerMinute: 600 } as const;
const MINUTE_MS = 60_000;

/**
 * One atomic upsert on `integration_rate`: concurrent takes serialise on the window's row, so N parallel takes allow
 * exactly min(N, 60) per (workspace, actor, operation, minute). Rows of older windows for the same key are purged in the
 * same statement. A rejected take still increments the count (harmless: the window only ever moves forward).
 * Returns true when this call is within the limit.
 */
export async function takeUserSlot(tx: Transaction<DB>, ws: string, actorId: string, operationId: string, now: Date): Promise<boolean> {
  const windowStart = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
  const r = await sql<{ count: number }>`
    with purge as (
      delete from public.integration_rate
      where workspace_id = ${ws}::uuid and actor_id = ${actorId}::uuid and operation_id = ${operationId}::uuid and window_start < ${windowStart})
    insert into public.integration_rate (workspace_id, actor_id, operation_id, window_start, count)
    values (${ws}::uuid, ${actorId}::uuid, ${operationId}::uuid, ${windowStart}, 1)
    on conflict (workspace_id, actor_id, operation_id, window_start) do update set count = integration_rate.count + 1
    returning count`.execute(tx);
  return (r.rows[0]?.count ?? Number.POSITIVE_INFINITY) <= RATE_LIMIT_PER_MINUTE;
}

/** Users take a per-actor slot; every other actor kind shares the operation's workspace bucket. */
@Injectable()
export class IntegrationsRateLimiter {
  constructor(
    private readonly db: DbService,
    private readonly buckets: RateLimitService,
  ) {}

  async take(ctx: TenantContext, operation: { id: string; key: string }, tx?: Transaction<DB>): Promise<void> {
    const limited = () => new PlatformError('rate_limited', `Too many calls to ${operation.key}; try again shortly`);
    if (ctx.actor.kind === 'user' && ctx.actor.userId) {
      const userId = ctx.actor.userId;
      const ok = tx
        ? await takeUserSlot(tx, ctx.workspaceId, userId, operation.id, new Date())
        : await this.db.withTenant(ctx, (t) => takeUserSlot(t, ctx.workspaceId, userId, operation.id, new Date()));
      if (!ok) {
        // the window ends at the next minute boundary
        const retryAfterSeconds = Math.max(1, Math.ceil((MINUTE_MS - (Date.now() % MINUTE_MS)) / 1000));
        throw new PlatformError('rate_limited', limited().message, { retryAfterSeconds });
      }
      return;
    }
    const r = await this.buckets.take(ctx.workspaceId, `integrations:${operation.id}`, SERVICE_BUCKET);
    if (!r.allowed) throw new PlatformError('rate_limited', limited().message, { retryAfterSeconds: r.retryAfterSeconds });
  }
}
