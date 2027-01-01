// Direct, privileged SQL for e2e suites: assertions and time shifts only (e.g. "the audit row exists", "move this
// invitation's expiry into the past"). Test data is set up through the platform (`./api.ts`), never here.
import pg from 'pg';

let pool: pg.Pool | null = null;

/** True for a loopback host or a unix-socket directory only; anything else (preprod, Cloud SQL) is never reachable from e2e. */
export function isLoopbackConnection(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const socketDir = u.searchParams.get('host');
  if (socketDir) return socketDir.startsWith('/');
  const host = decodeURIComponent(u.hostname).replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function adminPool(): pg.Pool {
  if (pool) return pool;
  const connectionString = process.env.DB_URL ?? process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('adminSql needs DB_URL (or DATABASE_URL_DIRECT / DATABASE_URL from .env.stack): a direct superuser connection');
  if (!isLoopbackConnection(connectionString)) throw new Error('adminSql refuses a database that is not on this machine (127.0.0.1, localhost, ::1 or a unix socket): e2e never writes to a shared or remote database');
  pool = new pg.Pool({ connectionString, max: 2, application_name: 'wb-e2e-admin' });
  return pool;
}

/** Runs `sql` with `params` on a lazily created pool (`DB_URL`, falling back to `DATABASE_URL_DIRECT`). */
export async function adminSql<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const { rows } = await adminPool().query(sql, params);
  return rows as T[];
}

/** Ends the pool (call from an `afterAll`); the next `adminSql` opens a new one. */
export async function closeAdminSql(): Promise<void> {
  const p = pool;
  pool = null;
  await p?.end();
}
