import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { tryGetRequestContext } from '../../../common/request-context';
import { PlatformError } from '../../../common/errors';
import { DdlPool } from '../../../db/ddl-pool';
import type { DB } from '../../../db/schema.generated';

export type TxRole = 'wb_ddl' | 'wb_app';

const TX_ROLES: ReadonlySet<string> = new Set<TxRole>(['wb_ddl', 'wb_app']);

/**
 * Runs `fn` with the transaction's role switched to `role` (`set_config('role', …, true)`, i.e. `set local role`) and
 * afterwards restores the role that was current before (the session user → `none`). Metadata writes inside a
 * `withDdl` transaction run as `wb_app` (RLS applies); DDL inside a service transaction runs as `wb_ddl`.
 *
 * If `fn` throws, the restore is still attempted; when the transaction is already aborted the restore fails too and
 * the original error is rethrown (the rollback discards the transaction-local role anyway).
 */
export async function withRole<T>(tx: Transaction<DB>, role: TxRole, fn: () => Promise<T>): Promise<T> {
  if (!TX_ROLES.has(role)) throw new PlatformError('internal', `unknown transaction role ${JSON.stringify(role)}`);
  const { cu, su } = (
    await sql<{ cu: string; su: string }>`select current_user::text cu, session_user::text su, set_config('role', ${role}, true)`.execute(tx)
  ).rows[0];
  const restore = (): Promise<unknown> => sql`select set_config('role', ${cu === su ? 'none' : cu}, true)`.execute(tx);
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    await restore().catch(() => undefined);
    throw err;
  }
  await restore();
  return result;
}

/** Asserts that the transaction currently runs as `wb_ddl`; DDL never runs as any other role. */
async function assertDdlRole(tx: Transaction<DB>): Promise<void> {
  const { cu } = (await sql<{ cu: string }>`select current_user::text cu`.execute(tx)).rows[0];
  if (cu !== 'wb_ddl') throw new PlatformError('internal', `DDL must run as wb_ddl, not ${cu}`);
}

/**
 * The only executor of builder-generated DDL (ddl-builder.ts). Statements are plain SQL built from generated
 * identifiers only, so they run through `sql.raw`. (Rev 7b F3, Task 15a) gains `autocommit` delegating to N's DdlPool.
 */
@Injectable()
export class DdlExecutor {
  constructor(private readonly pool: DdlPool) {}

  /**
   * (Rev 7b F3) One statement outside any transaction (`CREATE INDEX CONCURRENTLY`, `VALIDATE CONSTRAINT`) on the
   * session-mode `DdlPool`: `lock_timeout` 3 s, `current_user = 'wb_ddl'` asserted first. A never opens its own client.
   */
  autocommit(stmt: string, requestId?: string): Promise<void> {
    return this.pool.autocommit(stmt, { requestId: requestId ?? tryGetRequestContext()?.requestId ?? 'ddl', lockTimeout: '3s' });
  }

  withRole<T>(tx: Transaction<DB>, role: TxRole, fn: () => Promise<T>): Promise<T> {
    return withRole(tx, role, fn);
  }

  /** Runs the statements in order in `tx`, after asserting `current_user = 'wb_ddl'`. */
  async run(tx: Transaction<DB>, stmts: readonly string[]): Promise<void> {
    await assertDdlRole(tx);
    for (const stmt of stmts) await sql.raw(stmt).execute(tx);
  }
}
