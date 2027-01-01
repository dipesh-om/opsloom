import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { tryGetRequestContext } from '../../../common/request-context';
import { DdlPool } from '../../../db/ddl-pool';
import { isPgError } from '../../../db/pg-errors';
import type { DB } from '../../../db/schema.generated';
import { provisionSql } from '../../platform/db-roles.logic';
import { workspaceSchemaSql } from '../../tables/ddl/ddl-builder';
import { qualifiedName, uuidHex } from '../../tables/ddl/physical';
import { WorkspaceSchemas } from '../../tables/workspace-schemas';

/** `data_<workspace key>` (read, never computed) and `s_wf_<workflow uuid without dashes>` (Rev 7 H4), quoted. */
const quoted = (schema: string, workflowId: string): string => qualifiedName(schema, `s_wf_${uuidHex(workflowId)}`);

/** Concurrent first starts race on `create schema` / `create sequence` catalog inserts. */
const RACE_CODES = new Set(['23505', '42P06', '42P07', '40P01']);
/** Total tries under lock contention (1 + 3 retries, as `DbService.withDdl`). */
const LOCK_ATTEMPTS = 4;
/** `lock_not_available` (lock_timeout), or a concurrent GRANT/REVOKE on the schema's catalog tuple. */
const isLockBusy = (err: unknown): boolean =>
  isPgError(err) && (err.code === '55P03' || (err.code === 'XX000' && /tuple concurrently updated/i.test(err.message)));

/**
 * Per-workflow run numbers (Rev 7 H4, Task 7b; Rev 7b F12): `nextval` of `data_<ws>.s_wf_<workflow>`. The sequence is
 * created lazily on the first start, through the session-mode DDL pool as `wb_ddl`, never inside an app-pool
 * transaction (no cross-role work in the workflow-create transaction) and never with a lock on `workflows`. Gaps are
 * allowed (a start that rolls back after `nextval` leaves one).
 */
@Injectable()
export class RunSequence {
  readonly #known = new Set<string>();

  constructor(private readonly ddl: DdlPool) {}

  /**
   * `create sequence if not exists` (and the workspace's data schema when the workspace has no table yet), idempotent
   * and safe to run concurrently: a catalog race is retried, since the loser's statement then finds the object.
   */
  async ensureRunSequence(schema: string, ws: string, workflowId: string): Promise<void> {
    const seq = quoted(schema, workflowId);
    const requestId = tryGetRequestContext()?.requestId ?? randomUUID();
    let lockAttempts = 1;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.ddl.withSession({ requestId }, async (s) => {
          if ((await s.exec<{ r: string | null }>('select to_regclass($1)::text as r', [seq]))[0]?.r != null) return;
          // one transaction: another start must never see the sequence before wb_app may use it
          await s.exec('begin');
          try {
            // one creator at a time per workspace (concurrent GRANT/REVOKE on one schema fail with "tuple concurrently updated")
            await s.exec('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`wb_run_seq:${ws}`]);
            if ((await s.exec<{ r: string | null }>('select to_regclass($1)::text as r', [seq]))[0]?.r != null) {
              await s.exec('commit');
              return;
            }
            // a workspace without tables has no data schema yet; when it exists, table DDL (A) created it with these grants
            if ((await s.exec('select 1 from pg_namespace where nspname = $1', [schema])).length === 0) {
              for (const stmt of [...workspaceSchemaSql(schema), ...provisionSql(ws, schema)]) await s.exec(stmt);
            }
            await s.exec(`create sequence if not exists ${seq} as bigint minvalue 1 no cycle`);
            await s.exec(`grant usage on sequence ${seq} to wb_app`);
            await s.exec('commit');
          } catch (err) {
            await s.exec('rollback');
            throw err;
          }
        });
        return;
      } catch (err) {
        if (isPgError(err) && RACE_CODES.has(err.code ?? '') && attempt < 5) {
          await new Promise((r) => setTimeout(r, Math.random() * 40 * attempt));
          continue;
        }
        if (isLockBusy(err)) {
          // mirror DbService.withDdl: lock_timeout / catalog-tuple contention retries, then ddl_lock_timeout
          if (lockAttempts >= LOCK_ATTEMPTS) throw new PlatformError('ddl_lock_timeout', 'The workspace is busy; try again', { attempts: lockAttempts });
          lockAttempts++;
          await new Promise((r) => setTimeout(r, Math.random() * 250 * 2 ** (lockAttempts - 2)));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * `nextval` in `tx`. Until this process knows the sequence exists, `to_regclass` looks it up first (null, never an
   * error); when it is missing (the first start of this workflow) the sequence is created outside `tx` through the DDL
   * pool and `nextval` follows. A failed `nextval::regclass` lookup is deliberately not used as the probe: on the same
   * backend a transaction that began before the create keeps missing the new relation after such a failure, whereas
   * `to_regclass` leaves no negative entry behind (found in the Task 7 int tests).
   */
  async nextRunNo(tx: Transaction<DB>, ws: string, workflowId: string): Promise<number> {
    return (await this.nextRunNos(tx, ws, workflowId, 1))[0]!;
  }

  /** `count` consecutive `nextRunNo`s in one statement (T11b: an import adopts hundreds of runs of one workflow per call), in ascending order. */
  async nextRunNos(tx: Transaction<DB>, ws: string, workflowId: string, count: number): Promise<number[]> {
    const schema = await WorkspaceSchemas.of(tx, ws);
    const seq = quoted(schema, workflowId);
    if (!this.#known.has(seq)) {
      const found = (await sql<{ r: string | null }>`select to_regclass(${seq})::text as r`.execute(tx)).rows[0]?.r ?? null;
      if (found === null) {
        await this.ensureRunSequence(schema, ws, workflowId);
        // Postgres only processes catalog invalidations (a schema or relation created by another session after this
        // transaction began) when a relation lock is taken. Locking one this transaction has not touched makes the
        // new sequence, and the workspace schema when this was its first object, resolvable here.
        await sql`select 1 from pg_catalog.pg_sequence limit 0`.execute(tx);
      }
      this.#known.add(seq);
    }
    const r = await sql<{ n: string | null }>`select nextval(to_regclass(${seq}))::text as n from generate_series(1, ${count}::int)`.execute(tx);
    if (r.rows.length !== count || r.rows.some((x) => x.n === null)) throw new PlatformError('internal', 'The run sequence does not exist');
    return r.rows.map((x) => Number(x.n)).sort((x, y) => x - y);
  }
}
