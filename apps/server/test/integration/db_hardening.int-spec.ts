import { sql } from 'kysely';
import { Client, Pool } from 'pg';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { runWithRequestContext } from '../../src/common/request-context';
import { parseEnv } from '../../src/config/env';
import { DbService } from '../../src/db/db.service';
import { DdlPool } from '../../src/db/ddl-pool';
import { lsnValue } from '../../src/db/lsn';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, warmUpPool } from '../support/db';
import { dataSchemaOf, dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

// Revision 7 H2/H5 and Revision 7b F3 (Review Focus 11): DbService hardening against the real stack. On this
// self-hosted stack DATABASE_URL is the Supavisor transaction pooler and DATABASE_URL_DDL the session pooler.

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** Holds `lock table <t> in access exclusive mode` on its own superuser connection until `release()`. */
async function holdLock(table: string): Promise<{ release(): Promise<void> }> {
  const c = new Client({ connectionString: process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT, application_name: 'wb-test-locker' });
  await c.connect();
  await c.query('begin');
  await c.query(`lock table ${table} in access exclusive mode`);
  let done = false;
  return {
    async release() {
      if (done) return;
      done = true;
      await c.query('commit');
      await c.end();
    },
  };
}

const columnsOf = async (schema: string, table: string) =>
  (
    await adminSql<{ column_name: string }>(`select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by 1`, [
      schema,
      table,
    ])
  ).map((r) => r.column_name);

describe('[platform] DbService hardening', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let schema: string;
  let ctx: TenantContext;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice')).id;
    schema = dataSchemaOf(ws);
    ctx = { workspaceId: ws, actor: alice, requestId: 'req-hardening' };
    await adminSql(`create table ${schema}.t_x (a int)`);
    await adminSql(`alter table ${schema}.t_x owner to wb_ddl`);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('withDdl retries a lock timeout and succeeds once the lock is released', async () => {
    const lock = await holdLock(`${schema}.t_x`);
    const timer = setTimeout(() => void lock.release(), 4_000);
    let attempts = 0;
    try {
      await db.withDdl(ctx, null, async (tx) => {
        attempts++;
        await sql.raw(`alter table ${schema}.t_x add column retried int`).execute(tx);
      });
    } finally {
      clearTimeout(timer);
      await lock.release();
    }
    expect(attempts).toBe(2);
    expect(await columnsOf(schema, 't_x')).toContain('retried');
  }, 30_000);

  test('withDdl gives up after 4 attempts with 503 ddl_lock_timeout', async () => {
    const lock = await holdLock(`${schema}.t_x`);
    let attempts = 0;
    const started = Date.now();
    try {
      const err = await db
        .withDdl(ctx, null, async (tx) => {
          attempts++;
          await sql.raw(`alter table ${schema}.t_x add column never int`).execute(tx);
        })
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'ddl_lock_timeout', details: { attempts: 4 }, status: 503 });
    } finally {
      await lock.release();
    }
    expect(attempts).toBe(4);
    // 4 × lock_timeout 3 s plus at most 250 + 500 + 1000 ms of jitter
    expect(Date.now() - started).toBeGreaterThanOrEqual(12_000);
    expect(await columnsOf(schema, 't_x')).not.toContain('never');
  }, 30_000);

  test('an idle transaction is terminated after 10 s', async () => {
    await expect(
      db.withTenant(ctx, async (tx) => {
        await sql`select 1`.execute(tx);
        await sleep(11_000);
        await sql`select 1`.execute(tx);
      }),
    ).rejects.toThrow();
    // the pool stays healthy for the next call
    const r = await db.withTenant(ctx, async (tx) => (await sql<{ one: number }>`select 1 as one`.execute(tx)).rows[0].one);
    expect(r).toBe(1);
  }, 25_000);

  // pg-pool listens for 'error' only on idle clients; DbModule/DdlPool attach a listener to every client, so a backend
  // killed while its client is checked out rejects the transaction instead of crashing the process (unhandled 'error').
  test('a backend killed mid-transaction rejects the call and the process survives (transaction pool)', async () => {
    await expect(
      db.withTenant(ctx, async (tx) => {
        const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx)).rows[0];
        await adminSql(`select pg_terminate_backend($1)`, [pid]);
        await sleep(300); // let the FATAL reach the idle, checked-out client
        await sql`select 1`.execute(tx);
      }),
    ).rejects.toThrow();
    const r = await db.withTenant(ctx, async (tx) => (await sql<{ one: number }>`select 1 as one`.execute(tx)).rows[0].one);
    expect(r).toBe(1);
  });

  test('a backend killed mid-session rejects the call and the process survives (DdlPool)', async () => {
    const ddlPool = t.app.get(DdlPool);
    await expect(
      ddlPool.withSession({ requestId: 'r' }, async (s) => {
        const [{ pid }] = await s.exec<{ pid: number }>('select pg_backend_pid() pid');
        await adminSql(`select pg_terminate_backend($1)`, [pid]);
        await sleep(300);
        await s.exec('select 1');
      }),
    ).rejects.toThrow();
    await ddlPool.withSession({ requestId: 'r' }, async (s) => expect((await s.exec<{ u: string }>('select current_user u'))[0].u).toBe('wb_ddl'));
  });

  test('the commit LSN is read after a write, at or below the primary LSN seen right after; reads leave it unset', async () => {
    const primary = async () => (await adminSql<{ lsn: string }>(`select pg_current_wal_lsn()::text lsn`))[0].lsn;
    await runWithRequestContext({ requestId: 'req-lsn', actor: alice }, async () => {
      await db.withTenant(ctx, async (tx) => sql`select count(*) from public.workspace_members`.execute(tx));
      expect(db.lastCommitLsn()).toBeNull();
      const before = await primary();
      // txid_current() assigns an xid, so the commit writes WAL like any row write
      await db.withTenant(ctx, async (tx) => sql`select txid_current()`.execute(tx));
      const lsn = db.lastCommitLsn();
      const after = await primary();
      expect(lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/i);
      expect(lsnValue(lsn!)! >= lsnValue(before)!).toBe(true);
      expect(lsnValue(lsn!)! <= lsnValue(after)!).toBe(true);
      // withDdl records its commit LSN too (on the session connection)
      await db.withDdl(ctx, null, async (tx) => sql.raw(`alter table ${schema}.t_x add column lsn_probe int`).execute(tx));
      expect(lsnValue(db.lastCommitLsn()!)! >= lsnValue(lsn!)!).toBe(true);
    });
  });

  describe('(Rev 7b F3) DdlPool session hygiene on single-connection pools', () => {
    let main: Pool;
    let rawDdl: Pool;
    let ddl: DdlPool;
    let own: DbService;

    beforeAll(async () => {
      const env = parseEnv(process.env);
      main = new Pool({ connectionString: env.DATABASE_URL, max: 1, application_name: 'wb-test-main' });
      rawDdl = new Pool({ connectionString: env.DATABASE_URL_DDL, max: 1, application_name: 'wb-server-ddl' });
      for (const p of [main, rawDdl]) p.on('connect', (c) => c.on('error', () => undefined));
      await warmUpPool(main);
      await warmUpPool(rawDdl);
      ddl = new DdlPool(env, { pool: rawDdl });
      own = new DbService(main, ddl);
    });
    afterAll(async () => {
      await main?.end();
      await rawDdl?.end();
    });

    const sessionState = async () =>
      (
        await rawDdl.query<{ cu: string; su: string; lt: string; st: string; idle: string; pid: number }>(
          `select current_user cu, session_user su, current_setting('lock_timeout') lt, current_setting('statement_timeout') st,
             current_setting('idle_in_transaction_session_timeout') idle, pg_backend_pid() pid`,
        )
      ).rows[0];

    test('DDL session settings never leak to the transaction pool, and a checkout starts clean', async () => {
      const defaults = (await main.query<{ lt: string; st: string }>(`select current_setting('lock_timeout') lt, current_setting('statement_timeout') st`)).rows[0];
      const clean = await sessionState();

      await ddl.autocommit(`create index concurrently if not exists t_x_a_idx on ${schema}.t_x (a)`, { requestId: 'r', lockTimeout: '3s' });
      await own.withDdl(ctx, null, async (tx) => sql.raw(`alter table ${schema}.t_x add column leak_probe int`).execute(tx));

      const inTx = await own.withTenant(ctx, async (tx) =>
        (
          await sql<{ lt: string; st: string; u: string; su: string }>`select current_setting('lock_timeout') lt,
            current_setting('statement_timeout') st, current_user u, session_user su`.execute(tx)
        ).rows[0],
      );
      expect(inTx).toEqual({ lt: defaults.lt, st: defaults.st, u: 'wb_app', su: 'wb_service' });
      const bare = (await main.query<{ u: string; lt: string }>(`select current_user u, current_setting('lock_timeout') lt`)).rows[0];
      expect(bare).toEqual({ u: 'wb_service', lt: defaults.lt });

      // the same DDL backend (max 1, session mode) after `reset all; reset role`
      const after = await sessionState();
      expect(after.pid).toBe(clean.pid);
      expect(after).toEqual(clean);
      expect(after.cu).toBe(after.su);
      expect(after.cu).not.toBe('wb_ddl');
    });

    test('a statement after a role change inside the session is refused (current_user assertion)', async () => {
      await expect(
        ddl.withSession({ requestId: 'r' }, async (s) => {
          expect((await s.exec<{ u: string }>('select current_user u'))[0].u).toBe('wb_ddl');
          await s.exec('reset role');
          await s.exec(`create table ${schema}.t_refused (a int)`);
        }),
      ).rejects.toThrow('ddl_role_mismatch');
      expect((await adminSql<{ r: string | null }>(`select to_regclass($1)::text r`, [`${schema}.t_refused`]))[0].r).toBeNull();
      expect((await sessionState()).cu).not.toBe('wb_ddl');
    });

    test('CREATE INDEX CONCURRENTLY runs through autocommit on the session connection', async () => {
      await ddl.autocommit(`create index concurrently t_x_retried_idx on ${schema}.t_x (retried)`, { requestId: 'r' });
      const { pid } = await sessionState();
      const idx = await adminSql<{ valid: boolean; owner: string }>(
        `select i.indisvalid valid, c.relowner::regrole::text owner from pg_index i join pg_class c on c.oid = i.indexrelid
          where c.oid = to_regclass($1)`,
        [`${schema}.t_x_retried_idx`],
      );
      expect(idx).toEqual([{ valid: true, owner: 'wb_ddl' }]);
      const act = await adminSql<{ xact_start: Date | null }>(`select xact_start from pg_stat_activity where pid = $1`, [pid]);
      expect(act).toEqual([{ xact_start: null }]);
    });

    test('a DDL session role cannot run a statement in a transaction after reset role either', async () => {
      await expect(
        ddl.withSession({ requestId: 'r' }, (s) =>
          s.transaction(async (tx) => {
            await sql`reset role`.execute(tx);
            await sql.raw(`create table ${schema}.t_refused_tx (a int)`).execute(tx);
          }),
        ),
      ).rejects.toThrow('ddl_role_mismatch');
      expect((await adminSql<{ r: string | null }>(`select to_regclass($1)::text r`, [`${schema}.t_refused_tx`]))[0].r).toBeNull();
    });
  });
});
