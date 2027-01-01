import { Logger } from '@nestjs/common';
import { isUuid } from '@wb/types';
import { Pool } from 'pg';
import { PlatformError } from '../../common/errors';

/** The subset of `pg.PoolClient` the report session uses (a fake in unit tests). */
export interface ReportClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(destroy?: boolean | Error): void;
}
export interface ReportPoolLike {
  connect(): Promise<ReportClientLike>;
  end(): Promise<void>;
}

/** One statement at a time on the session's connection, inside the report transaction. */
export interface ReportSession {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<R[]>;
}

/** Runs `fn` as a report transaction on the connection the caller already holds (`tryWorkspaceLock`). */
export type ReportTransaction = <T>(fn: (s: ReportSession) => Promise<T>) => Promise<T>;

export type ReportLock<T> = { acquired: true; value: T } | { acquired: false };

/** Advisory-lock class of the per-workspace report lock: `pg_try_advisory_lock(REPORT_LOCK_CLASS, hashtext(<ws>))` (§7.5 step 2). */
export const REPORT_LOCK_CLASS = 0x52505254;

const LOCK_TIMEOUT = '3s';
const STATEMENT_TIMEOUT = '600s';
const IDLE_IN_TRANSACTION_TIMEOUT = '120s';

/**
 * `wb.report_ws` is read by the `report_refresh` policies (migration 0027) as a uuid. Only a canonical uuid reaches the
 * database, and it goes in as a bound parameter of `set_config`, never as text in a statement.
 */
export function assertReportWorkspace(ws: string): string {
  if (typeof ws !== 'string' || !isUuid(ws)) throw new PlatformError('internal', 'report session: workspace id is not a uuid');
  return ws.toLowerCase();
}

/**
 * (Task 22, spec §7.4) The session-mode pool for report work (populate, refresh, EXPLAIN, analyze): 2 connections on
 * `DATABASE_URL_DDL`, role `wb_ddl`, never the transaction pooler. Each session is one transaction:
 * `begin; set local lock_timeout 3s, statement_timeout 600s, wb.report_ws = <uuid>`, then the caller's work, then commit.
 * Nothing is set at session level but the role, which is reset (like `DdlPool`) before the connection is returned.
 * A third caller waits for a connection (it does not hold a `DdlPool` one while a refresh runs).
 */
export class ReportPool {
  readonly #pool: ReportPoolLike;
  readonly #logger = new Logger('ReportPool');

  constructor(env: { DATABASE_URL_DDL?: string }, opts: { max?: number; pool?: ReportPoolLike } = {}) {
    if (opts.pool) {
      this.#pool = opts.pool;
      return;
    }
    const url = env.DATABASE_URL_DDL;
    if (!url) throw new Error('DATABASE_URL_DDL is required');
    const pool = new Pool({
      connectionString: url,
      max: opts.max ?? 2,
      application_name: 'wb-server-report',
      // a third caller waits for a free connection; a refresh may hold both for minutes
      connectionTimeoutMillis: 0,
      idleTimeoutMillis: 30_000,
    });
    pool.on('error', (err) => this.#logger.warn(`idle client error: ${err.message}`));
    pool.on('connect', (client) => client.on('error', (err) => this.#logger.warn(`client error: ${err.message}`)));
    this.#pool = pool as unknown as ReportPoolLike;
  }

  /** `begin … commit` with the report settings; a throw rolls back. */
  async withSession<T>(ws: string, fn: (s: ReportSession) => Promise<T>, opts: { acquireTimeoutMs?: number } = {}): Promise<T> {
    const wsId = assertReportWorkspace(ws);
    const client = await this.#connect(opts.acquireTimeoutMs);
    try {
      await client.query('set role wb_ddl');
      return await this.#transaction(client, wsId, fn);
    } finally {
      await this.#release(client);
    }
  }

  /**
   * `pg_try_advisory_lock` on one connection, released in `finally`. While held, `run(fn)` runs report transactions on
   * that same connection (so a populate under the lock never needs a second one). `{acquired: false}` when another
   * session of the workspace holds it; the caller re-queues itself.
   */
  async tryWorkspaceLock<T>(ws: string, fn: (run: ReportTransaction) => Promise<T>): Promise<ReportLock<T>> {
    const wsId = assertReportWorkspace(ws);
    const client = await this.#pool.connect();
    let locked = false;
    try {
      await client.query('set role wb_ddl');
      const got = (await client.query('select pg_try_advisory_lock($1::int, hashtext($2::text)) as ok', [REPORT_LOCK_CLASS, wsId])).rows[0] as { ok: boolean };
      if (got.ok !== true) return { acquired: false };
      locked = true;
      const value = await fn((f) => this.#transaction(client, wsId, f));
      return { acquired: true, value };
    } finally {
      let destroy = false;
      if (locked) {
        try {
          await client.query('rollback'); // a failed transaction would make the unlock fail
          await client.query('select pg_advisory_unlock($1::int, hashtext($2::text))', [REPORT_LOCK_CLASS, wsId]);
        } catch (err) {
          this.#logger.warn(`workspace lock release failed, destroying the connection: ${(err as Error).message}`);
          destroy = true; // closing the session releases the lock
        }
      }
      if (destroy) client.release(true);
      else await this.#release(client);
    }
  }

  async end(): Promise<void> {
    await this.#pool.end();
  }

  /** A connection; with `timeoutMs` a caller that would wait longer (both connections held by builds) gets 503 `queue_backpressure` instead of hanging a request. */
  async #connect(timeoutMs?: number): Promise<ReportClientLike> {
    if (!timeoutMs) return this.#pool.connect();
    const pending = this.#pool.connect();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    try {
      const got = await Promise.race([pending, timedOut]);
      if (got !== 'timeout') return got;
    } finally {
      clearTimeout(timer);
    }
    // the connection that arrives later goes straight back
    void pending.then((c) => c.release(), () => undefined);
    throw new PlatformError('queue_backpressure', 'Report builds are busy; try again shortly.', { retryAfterSeconds: 5 });
  }

  async #transaction<T>(client: ReportClientLike, wsId: string, fn: (s: ReportSession) => Promise<T>): Promise<T> {
    await client.query('begin');
    try {
      await client.query(
        `select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true),
                set_config('idle_in_transaction_session_timeout', $3, true), set_config('wb.report_ws', $4, true),
                set_config('search_path', 'pg_catalog, pg_temp', true)`,
        [LOCK_TIMEOUT, STATEMENT_TIMEOUT, IDLE_IN_TRANSACTION_TIMEOUT, wsId],
      );
      const result = await fn({ query: async <R>(text: string, params?: unknown[]) => (await client.query(text, params)).rows as R[] });
      await client.query('commit');
      return result;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    }
  }

  async #release(client: ReportClientLike): Promise<void> {
    try {
      await client.query('rollback');
      await client.query('reset all');
      await client.query('reset role');
    } catch (err) {
      this.#logger.warn(`session reset failed, destroying the connection: ${(err as Error).message}`);
      client.release(true);
      return;
    }
    client.release();
  }
}
