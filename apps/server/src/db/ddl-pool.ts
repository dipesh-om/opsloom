import { Logger } from '@nestjs/common';
import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { DB } from './schema.generated';

/** The subset of `pg.PoolClient` the DDL session uses (a fake in unit tests). */
export interface PoolClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null; command?: string }>;
  release(destroy?: boolean | Error): void;
}

/** The subset of `pg.Pool` DdlPool uses. */
export interface PoolLike {
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
}

export interface DdlSessionOptions {
  requestId: string;
  /** Session `lock_timeout`, default `'3s'`. */
  lockTimeout?: string;
  /** Session `statement_timeout`, default `'0'` (autocommit DDL such as `CREATE INDEX CONCURRENTLY`); withDdl passes `'30s'`. */
  statementTimeout?: string;
}

export interface DdlSession {
  /** Runs one statement after asserting `current_user` is `wb_ddl` or `wb_app` (throws `ddl_role_mismatch` without running it). */
  exec<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
  /** `begin … commit` on the session connection; every statement inside is preceded by the same assertion. */
  transaction<T>(fn: (tx: Transaction<DB>) => Promise<T>): Promise<T>;
}

/** Transaction pooler ports (Supavisor transaction mode: hosted/self-hosted 6543, local CLI stack 55329). */
const TRANSACTION_POOLER_PORTS = new Set(['6543', '55329']);
const DURATION_RE = /^\d{1,9}(us|ms|s|min|h|d)?$/;
/**
 * wb_ddl, or wb_app: Track A's withDdl bodies deliberately `withRole(tx, 'wb_app', …)` for tenant-walled metadata
 * (data_tables, audit_log; wb_ddl has no grants there). Human decision 2026-09-29. Any other role, including the
 * pool's login role after `reset role`, fails. DdlExecutor.run asserts wb_ddl itself before any DDL.
 */
const ROLE_ASSERT = "select current_user = 'wb_ddl' or current_user = 'wb_app' as ok";
/** Transaction control statements are not DDL and must run even when the role check would fail (e.g. rollback). */
const CONTROL_RE = /^\s*(begin|start transaction|commit|rollback|savepoint|release)\b/i;

const IDLE_IN_TRANSACTION_TIMEOUT = '10s';

function duration(name: string, v: string): string {
  if (!DURATION_RE.test(v)) throw new Error(`DdlPool: invalid ${name} ${JSON.stringify(v)}`);
  return v;
}

export function assertSessionMode(url: string | undefined): string {
  if (!url) throw new Error('DATABASE_URL_DDL is required');
  let port: string;
  try {
    port = new URL(url).port || '5432';
  } catch {
    throw new Error('DATABASE_URL_DDL must be a valid URL');
  }
  if (TRANSACTION_POOLER_PORTS.has(port)) throw new Error('DATABASE_URL_DDL must be a session-mode connection');
  return url;
}

/**
 * (Rev 7b F3) The session-mode connection pool for DDL (`DATABASE_URL_DDL`: direct Postgres or a session-mode pooler,
 * never the transaction pooler). Each checkout gets `set role wb_ddl`, `lock_timeout`, `statement_timeout` and
 * `idle_in_transaction_session_timeout` at session level — safe because the connection is held for the whole
 * checkout — and `reset all; reset role` before it is returned; a failed reset destroys the client. Every statement is
 * preceded by `select current_user = 'wb_ddl' or current_user = 'wb_app'`, so a statement never runs as another role. Used only by
 * `DbService.withDdl` and autocommit DDL (A's executor: `CREATE INDEX CONCURRENTLY`, …; D's lazy sequences).
 */
export class DdlPool {
  readonly #pool: PoolLike;
  readonly #logger = new Logger('DdlPool');

  constructor(env: { DATABASE_URL_DDL?: string }, opts: { max?: number; pool?: PoolLike } = {}) {
    const connectionString = assertSessionMode(env.DATABASE_URL_DDL);
    if (opts.pool) {
      this.#pool = opts.pool;
      return;
    }
    const pool = new Pool({
      connectionString,
      max: opts.max ?? 4,
      application_name: 'wb-server-ddl',
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
    pool.on('error', (err) => this.#logger.warn(`idle client error: ${err.message}`));
    // A checked-out client killed between statements (idle-in-transaction timeout) must not crash the process.
    pool.on('connect', (client) => client.on('error', (err) => this.#logger.warn(`client error: ${err.message}`)));
    this.#pool = pool;
  }

  async withSession<T>(opts: DdlSessionOptions, fn: (s: DdlSession) => Promise<T>): Promise<T> {
    const lockTimeout = duration('lockTimeout', opts.lockTimeout ?? '3s');
    const statementTimeout = duration('statementTimeout', opts.statementTimeout ?? '0');
    const client = await this.#pool.connect();
    try {
      await client.query('set role wb_ddl');
      await client.query(`set lock_timeout = '${lockTimeout}'`);
      await client.query(`set statement_timeout = '${statementTimeout}'`);
      await client.query(`set idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION_TIMEOUT}'`);
      return await fn(sessionOf(client));
    } finally {
      await this.#release(client, opts.requestId);
    }
  }

  /** One DDL statement outside a transaction (`CREATE INDEX CONCURRENTLY`, `VALIDATE CONSTRAINT`, `create sequence …`). */
  async autocommit(stmt: string, opts: { requestId: string; lockTimeout?: string }): Promise<void> {
    await this.withSession({ requestId: opts.requestId, lockTimeout: opts.lockTimeout }, async (s) => {
      await s.exec(stmt);
    });
  }

  async end(): Promise<void> {
    await this.#pool.end();
  }

  async #release(client: PoolClientLike, requestId: string): Promise<void> {
    try {
      // a callback that died mid-transaction leaves it open (`reset` would then be part of it): roll back first, a no-op
      // (warning only) when no transaction is open
      await client.query('rollback');
      await client.query('reset all');
      await client.query('reset role');
    } catch (err) {
      this.#logger.warn(`session reset failed, destroying the connection (request ${requestId}): ${(err as Error).message}`);
      client.release(true);
      return;
    }
    client.release();
  }
}

/** Wraps the checked-out client so every non-control statement is preceded by the role assertion. */
function sessionOf(client: PoolClientLike): DdlSession {
  const guarded: PoolClientLike = {
    async query(text, params) {
      if (!CONTROL_RE.test(text)) {
        const { rows } = await client.query(ROLE_ASSERT);
        if ((rows[0] as { ok?: boolean } | undefined)?.ok !== true) throw new Error('ddl_role_mismatch');
      }
      return client.query(text, params);
    },
    release() {},
  };
  // A Kysely whose "pool" is this one connection (never ended; nothing to destroy).
  const db = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: { connect: async () => guarded, end: async () => undefined } as never }),
  });
  return {
    async exec<R>(text: string, params: unknown[] = []) {
      return (await guarded.query(text, params)).rows as R[];
    },
    transaction: (fn) => db.transaction().execute(fn),
  };
}
