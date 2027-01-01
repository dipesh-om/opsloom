import type { Transaction } from 'kysely';
import { type TenantContext, tryGetRequestContext } from '../../../common/request-context';
import type { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';

/**
 * (Task 15a, spec §2.12.1, decision X6) Where a query read may run. The default is the primary (`withTenant`):
 * `QueryService` is also called from write paths (L's `query` binding, D's checks) and "a read inside a write request
 * never uses a replica". The HTTP controllers pass `'replica-ok'` for the five heavy reads.
 */
export interface ReadOpts {
  read?: 'replica-ok';
}

/** The data transaction of a read: `withTenantRead` when the caller allows a replica, else `withTenant`. */
export function readTx<T>(db: DbService, ctx: TenantContext, read: ReadOpts['read'], fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
  return read === 'replica-ok' ? db.withTenantRead(ctx, fn) : db.withTenant(ctx, fn);
}

/**
 * Runs a read-only PRIMARY step (table meta, workspace time zone, effective access, saved view, link targets, `viewAs`
 * checks) without letting it count as "this request wrote". `withTenant` flags the request (`rc.usedWriteTx`) because
 * it cannot know the callback only reads, and `withTenantRead` then always reads the primary: every HTTP read would
 * silently skip the replica behind the access lookup. Authorisation reads stay on the primary on purpose (a lagging
 * replica must not answer "is this user still allowed"); only the flag is put back, and only when it was clear before
 * the step, so a request that really wrote earlier still reads the primary. `fn` must not write; as a backstop, a
 * step during which the request recorded a commit LSN (`rc.lastCommitLsn` changed: some `withTenant`/`withDdl` of this
 * request committed a write, whether `fn`'s own or a concurrent one) keeps the flag set.
 */
export async function keepReplicaEligible<T>(read: ReadOpts['read'], fn: () => Promise<T>): Promise<T> {
  const rc = tryGetRequestContext();
  if (read !== 'replica-ok' || !rc || rc.usedWriteTx) return fn();
  const lsnBefore = rc.lastCommitLsn;
  try {
    return await fn();
  } finally {
    if (rc.lastCommitLsn === lsnBefore) rc.usedWriteTx = false;
  }
}
