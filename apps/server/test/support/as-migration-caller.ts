import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { DB } from '../../src/db/schema.generated';

/**
 * Database sessions as the server opens them, for tests of the gate in `private.link_or_create_user` (and of D2's members writer):
 * a connection as the real login `wb_service` (DATABASE_URL), then, in one transaction, the transaction-local settings `DbService`
 * applies: the role `wb_app`, `request.jwt.claims`, and, for a migration caller, `wb.migration_key`. `session_user` stays `wb_service`,
 * which is what the function's gate reads. Never a superuser: a gate test run as one would pass for the wrong reason.
 *
 * It does not open a migration window, mint the key, or create the principal: a test builds those fixtures itself (D2's members writer needs its own).
 *
 * `wb.migration_key` is set only by `MigrationService#gate` in production; this helper stands in for that one setter in tests.
 */
let pool: Pool | null = null;
let db: Kysely<DB> | null = null;

function handle(): Kysely<DB> {
  if (db) return db;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('as-migration-caller needs DATABASE_URL (the wb_service login)');
  pool = new Pool({ connectionString, max: 4, application_name: 'wb-test-migration-caller' });
  db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  return db;
}

export interface SessionOptions {
  /** `request.jwt.claims`: a user (`{sub, role: 'authenticated'}`), a worker (`{role: 'wb_worker', workspace_id}`), or none (`{}`). */
  claims?: Record<string, unknown>;
  /** Set `wb.migration_key` to this value; `null` or absent leaves it unset (reads back NULL); `''` sets the empty string (reads back ''). */
  migrationKey?: string | null;
}

/** One transaction as `wb_service` with role `wb_app`, the given claims and, when named, `wb.migration_key`. */
export async function asSession<T>(opts: SessionOptions, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
  return handle().transaction().execute(async (tx) => {
    await sql`select set_config('role', 'wb_app', true), set_config('request.jwt.claims', ${JSON.stringify(opts.claims ?? {})}, true)`.execute(tx);
    if (opts.migrationKey != null) await sql`select set_config('wb.migration_key', ${opts.migrationKey}, true)`.execute(tx);
    return fn(tx);
  });
}

/** The migration caller of `ws`: the worker claims a system actor gets, and the key id the migration gate sets once its own checks pass. */
export function asMigrationCaller<T>(ws: string, keyId: string, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
  return asSession({ claims: { role: 'wb_worker', workspace_id: ws }, migrationKey: keyId }, fn);
}

/** Ends the pool (call in `afterAll`). */
export async function closeMigrationCallerPool(): Promise<void> {
  const d = db;
  db = null;
  pool = null;
  await d?.destroy();
}
