import { Client, Pool, type PoolClient } from 'pg';

/**
 * (02 §4/§10, Rev 7 H10) Raw Kysely handle for tests only. Registered solely by `createTestApp` (`app.get(DB_KYSELY)`);
 * application modules never inject it and `DbService` has no `kysely` property.
 */
export const DB_KYSELY = Symbol('DB_KYSELY');

let admin: Pool | null = null;

function adminPool(): Pool {
  if (admin) return admin;
  const connectionString = process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT;
  if (!connectionString) throw new Error('adminSql needs DATABASE_URL_ADMIN (or DATABASE_URL_DIRECT): a direct superuser connection');
  admin = new Pool({ connectionString, max: 4, application_name: 'wb-test-admin' });
  return admin;
}

/** Direct, privileged SQL for test setup and assertions only (never goes through the service's roles). */
export async function adminSql<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const { rows } = await adminPool().query(sql, params);
  return rows as T[];
}

/**
 * A dedicated, privileged connection for tests that need explicit transaction control (e.g. holding a row lock open
 * across several statements to force a specific interleaving with a service call running concurrently). The caller
 * must `client.release()` when done.
 */
export async function adminClient(): Promise<PoolClient> {
  return adminPool().connect();
}

/** Ends the admin pool (called by `createTestApp().close()`). */
export async function closeAdminSql(): Promise<void> {
  const p = admin;
  admin = null;
  await p?.end();
}

/**
 * Runs `fn` on one dedicated admin connection wrapped in `begin`/`commit` (`rollback` on throw): for admin-only,
 * multi-statement work that needs a `set local` to hold across several statements (e.g. `makeRowsBulk`'s
 * `session_replication_role`). `fn` gets a `query` callable bound to that single connection.
 */
export async function adminTx<T>(
  fn: (query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>) => Promise<T>,
): Promise<T> {
  const client = await adminPool().connect();
  const query = async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> =>
    (await client.query(sql, params)).rows as R[];
  try {
    await client.query('begin');
    const result = await fn(query);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const POOLER_AUTH_ERROR = /authentication credentials are invalid|password authentication failed/i;

/**
 * Right after `db:reset:local` the seed re-sets the wb_service password and Supavisor still holds the old one, so
 * the first pooled connection fails authentication once. Tests warm the pool up with `select 1`, retrying (up to 5
 * times, short delay) only on that error. Test-only: the server's runtime pool does not retry.
 */
export async function warmUpPool(pool: { query(sql: string): Promise<unknown> }, attempts = 5): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('select 1');
      return;
    } catch (err) {
      if (i >= attempts || !POOLER_AUTH_ERROR.test((err as Error)?.message ?? '')) throw err;
      await new Promise((res) => setTimeout(res, 300 * i));
    }
  }
}

/** Runs `private.enqueue_platform_ticks()` the way `SystemSchedulers` does: a wb_service login, no claims, wb_app role. */
export async function runPlatformTick(): Promise<number> {
  const url = new URL(process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL_ADMIN!);
  url.username = 'wb_service';
  url.password = process.env.WB_SERVICE_PASSWORD ?? 'wb_service_local';
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query('begin');
    await c.query('set local role wb_app');
    const { rows } = await c.query('select private.enqueue_platform_ticks() as n');
    await c.query('commit');
    return rows[0].n as number;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
