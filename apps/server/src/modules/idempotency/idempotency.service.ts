import { Injectable, Logger } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { ZodType } from 'zod';
import { PlatformError } from '../../common/errors';
import { type Actor, type ActorKind, type RequestContext, type TenantContext, tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { beforeCommit } from '../../db/pre-commit';
import type { DB } from '../../db/schema.generated';

/**
 * (Rev 7b F4) `request_idempotency.actor_id` for actors without a user id: one fixed UUID per actor kind, so keys stay
 * scoped `(workspace_id, actor_id, key)` for every caller. A `user` actor always uses its own `userId`.
 */
export const IDEMPOTENCY_ACTOR_IDS: Readonly<Record<Exclude<ActorKind, 'user'>, string>> = Object.freeze({
  workflow: 'ffffffff-1d3e-4000-8000-000000000001',
  inflow: 'ffffffff-1d3e-4000-8000-000000000002',
  system: 'ffffffff-1d3e-4000-8000-000000000003',
});

export function idempotencyActorId(actor: Actor): string {
  if (actor.kind === 'user') {
    if (!actor.userId) throw new PlatformError('internal', 'user actor without userId');
    return actor.userId;
  }
  return IDEMPOTENCY_ACTOR_IDS[actor.kind];
}

/** A committed (or concurrently committed) `request_idempotency` row, as the interceptor needs it. */
export interface StoredRequest {
  requestHash: string;
  status: 'in_progress' | 'done';
  responseStatus: number | null;
  response: unknown;
}

/**
 * Thrown by `bind` when a repeat of an already committed request reaches `bind` (it committed after the
 * interceptor's check): the effect transaction rolls back and `IdempotencyInterceptor` replays `stored`.
 */
export class IdempotentReplay extends Error {
  constructor(readonly stored: StoredRequest) {
    super('idempotent_replay');
    this.name = 'IdempotentReplay';
  }
}

/** What the interceptor leaves for `bind` in the request context (one decorated route per request). */
export interface IdempotencyState {
  route: string;
  /** null: the request is a dry run (`dryRun: true`), which ignores the key. */
  key: string | null;
  requestHash: string;
  /** The route's `@Contract` response schema; null → no content. */
  responseSchema: ZodType | null;
  /** Read at pre-commit time: the status the response will be sent with (Nest sets it before the handler runs). */
  responseStatus: () => number;
  /** Set by `bind`; the interceptor refuses a keyed request whose handler never bound (`idempotency_not_bound`). */
  bound: boolean;
  /** The serialized response `bind`'s pre-commit hook stored. */
  stored?: { value: unknown };
}

// Keyed by the request's context object (common/request-context), so the state dies with the request.
const STATES = new WeakMap<RequestContext, IdempotencyState>();

export function setIdempotencyState(rc: RequestContext, state: IdempotencyState): void {
  STATES.set(rc, state);
}
function getIdempotencyState(rc: RequestContext | undefined): IdempotencyState | undefined {
  return rc ? STATES.get(rc) : undefined;
}

export const idempotencyMismatch = (): PlatformError =>
  new PlatformError('idempotency_mismatch', 'This Idempotency-Key was used for a different request (method, path or body)');
export const idempotencyInProgress = (): PlatformError => new PlatformError('idempotency_in_progress', 'A request with this Idempotency-Key is still in progress');

/** 02 §3 IdempotencyInterceptor / IdempotencyService (Rev 7 H6, Rev 7b F4). */
@Injectable()
export class IdempotencyService {
  readonly #logger = new Logger('IdempotencyService');

  constructor(private readonly db: DbService) {}

  /** The interceptor's one short read of `(ws, actor_id, key)`; only committed rows are visible. */
  async lookup(ctx: TenantContext, key: string): Promise<StoredRequest | null> {
    return this.db.withTenant(ctx, (tx) => this.#read(tx, ctx, key));
  }

  /**
   * (frozen, Rev 7b F4) Called by the handler inside the transaction that commits its effect, before its writes.
   * `key === null` (no header) and dry runs are no-ops. Otherwise takes the key's transaction advisory lock (not
   * available → 409 `idempotency_in_progress`), inserts the `in_progress` row and registers a pre-commit hook that
   * stores the transaction callback's result (serialized through the route's `@Contract` response schema) with
   * `status = 'done'`, so the effect and the stored response commit together; a rollback leaves no row. A row that
   * committed after the interceptor's check → 422 `idempotency_mismatch` or an `IdempotentReplay`.
   */
  async bind(tx: Transaction<DB>, ctx: TenantContext, key: string | null): Promise<void> {
    // `== null`: a handler passing `@Headers('idempotency-key')` straight through gets `undefined` for a missing header
    if (key == null) return;
    const state = getIdempotencyState(tryGetRequestContext());
    if (!state) throw new PlatformError('internal', 'IdempotencyService.bind outside an @Idempotent route');
    state.bound = true;
    if (state.key === null) return; // dry run: nothing stored, nothing replayed
    if (state.key !== key) throw new PlatformError('internal', 'IdempotencyService.bind with another key than the request header');

    const ws = ctx.workspaceId;
    const actorId = idempotencyActorId(ctx.actor);
    const lock = await sql<{ ok: boolean }>`
      select pg_try_advisory_xact_lock(hashtextextended(${`idem:${ws}:${actorId}:${key}`}, 0)) as ok`.execute(tx);
    if (lock.rows[0]?.ok !== true) throw idempotencyInProgress();

    const inserted = await tx
      .insertInto('request_idempotency')
      .values({ workspace_id: ws, actor_id: actorId, key, request_hash: state.requestHash, status: 'in_progress' })
      .onConflict((oc) => oc.doNothing())
      .returning('key')
      .executeTakeFirst();
    if (!inserted) {
      // Committed after the interceptor's check (we hold the lock, so it is not in progress anywhere).
      const row = await this.#read(tx, ctx, key);
      if (!row) throw new PlatformError('internal', 'request_idempotency conflict without a row');
      if (row.requestHash !== state.requestHash) throw idempotencyMismatch();
      if (row.status !== 'done') throw idempotencyInProgress();
      throw new IdempotentReplay(row);
    }

    const registered = beforeCommit(
      tx,
      async (result) => {
        const value = this.serializeResponse(state, result);
        await tx
          .updateTable('request_idempotency')
          .set({
            status: 'done',
            response_status: state.responseStatus(),
            response: value === null ? null : sql<string>`cast(${JSON.stringify(value)} as jsonb)`,
          })
          .where('workspace_id', '=', ws)
          .where('actor_id', '=', actorId)
          .where('key', '=', key)
          .execute();
        state.stored = { value };
      },
      { last: true },
    );
    if (!registered) throw new PlatformError('internal', 'IdempotencyService.bind needs a DbService transaction');
  }

  async #read(tx: Transaction<DB>, ctx: TenantContext, key: string): Promise<StoredRequest | null> {
    const row = await tx
      .selectFrom('request_idempotency')
      .select(['request_hash', 'status', 'response_status', 'response'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('actor_id', '=', idempotencyActorId(ctx.actor))
      .where('key', '=', key)
      .executeTakeFirst();
    if (!row) return null;
    return {
      requestHash: row.request_hash,
      status: row.status as StoredRequest['status'],
      responseStatus: row.response_status,
      response: row.response,
    };
  }

  /** The response as the client receives it: JSON, through the `@Contract` response schema when it parses. */
  serializeResponse(state: IdempotencyState, result: unknown): unknown {
    if (state.responseSchema === null || result === undefined) return null;
    const json: unknown = JSON.parse(JSON.stringify(result));
    const parsed = state.responseSchema.safeParse(json);
    if (parsed.success) return JSON.parse(JSON.stringify(parsed.data ?? null));
    this.#logger.warn(`${state.route}: response does not match its @Contract schema; stored as returned`);
    return json;
  }
}
