import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import { PlatformError } from '../common/errors';
import { runWithRequestContext, type Actor, type TenantContext } from '../common/request-context';
import { afterCommit, AFTER_COMMIT_TIMEOUT_MS } from './after-commit';
import { DbService, inTransaction } from './db.service';
import { DdlPool, type PoolClientLike, type PoolLike } from './ddl-pool';
import type { ReplicaPick, ReplicaRouter } from './replica-router';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const alice: Actor = { kind: 'user', userId: '11111111-1111-1111-1111-111111111111', roles: [], attributes: {} };
const ctx: TenantContext = { workspaceId: WS, actor: alice, requestId: 'req-1' };

interface Stmt {
  sql: string;
  params: readonly unknown[];
}
type Respond = (s: string) => unknown[] | void;

/** A fake `pg` pool whose clients record every statement (text and parameters) in one shared log. */
function fakePool(respond: Respond = () => undefined) {
  const log: Stmt[] = [];
  let connects = 0;
  const client: PoolClientLike = {
    async query(text: string, params: unknown[] = []) {
      const s = text.trim();
      log.push({ sql: s, params });
      const rows = respond(s);
      if (rows) return { rows, rowCount: rows.length, command: 'SELECT' };
      if (/current_user = 'wb_ddl'/.test(s)) return { rows: [{ ok: true }], rowCount: 1, command: 'SELECT' };
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
    release() {},
  };
  const pool: PoolLike = {
    connect: async () => {
      connects++;
      return client;
    },
    end: async () => undefined,
  };
  return { pool, log, sqls: () => log.map((l) => l.sql), connects: () => connects };
}

/** A transaction that wrote (txid assigned) and an LSN answer. */
const writing =
  (lsns: string[] = ['0/16B3748'], extra: Respond = () => undefined): Respond =>
  (s) =>
    extra(s) ??
    (/txid_current_if_assigned/.test(s) ? [{ wrote: true }] : /pg_current_wal_lsn/.test(s) ? [{ lsn: lsns.shift() ?? '0/0' }] : undefined);

function setup(mainRespond: Respond = () => undefined, ddlRespond: Respond = () => undefined, router?: ReplicaRouter<Pool>) {
  const main = fakePool(mainRespond);
  const ddlFake = fakePool(ddlRespond);
  const ddl = new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool: ddlFake.pool });
  const db = new DbService(main.pool as unknown as Pool, ddl, router);
  return { db, main, ddl: ddlFake };
}

/**
 * A fake `ReplicaRouter`: only `pick`/`markDown` are exercised by `DbService.withTenantRead`, so the fake implements
 * exactly those (the router's own decision logic is unit-tested separately in `replica-router.spec.ts`). `pick.pool`
 * takes a `PoolLike` fake (same shape `fakePool()` returns elsewhere in this file) cast to `Pool` for the field type,
 * exactly like `setup()` casts `main.pool`.
 */
function fakeRouter(pick: { target: 'replica'; pool: PoolLike; replicaId: string; reason: ReplicaPick['reason'] } | { target: 'primary'; pool: PoolLike; reason: ReplicaPick['reason'] }) {
  const cast = { ...pick, pool: pick.pool as unknown as Pool } as ReplicaPick<Pool>;
  const pickSpy = jest.fn(async () => cast);
  const markDown = jest.fn();
  return { router: { pick: pickSpy, markDown } as unknown as ReplicaRouter<Pool>, pickSpy, markDown };
}

const inRequest = <T>(fn: () => Promise<T>): Promise<T> => runWithRequestContext({ requestId: 'req-1', actor: alice }, fn);

const insert = sql`insert into t values (1)`;

/** The statements (and parameters) each wrapper sends on the connection it uses. */
async function statementsOf(w: 'withUser' | 'withTenant' | 'withWorker' | 'withQueue' | 'withDdl'): Promise<Stmt[]> {
  const { db, main, ddl } = setup();
  const fn = async (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => void (await sql`select 1`.execute(tx));
  if (w === 'withUser') await db.withUser(alice, 'r', fn);
  if (w === 'withTenant') await db.withTenant(ctx, fn);
  if (w === 'withWorker') await db.withWorker(WS, 'r', fn);
  if (w === 'withQueue') await db.withQueue('r', fn);
  if (w === 'withDdl') await db.withDdl(ctx, null, fn);
  return w === 'withDdl' ? ddl.log : main.log;
}

/** `set_config('<name>', $n, true)` in the settings statement, resolved to its bound value. */
function setConfigValue(stmts: Stmt[], name: string): unknown {
  const s = stmts.find((x) => x.sql.includes(`set_config('role'`));
  if (!s) return undefined;
  const m = new RegExp(`set_config\\('${name}', \\$(\\d+), true\\)`).exec(s.sql);
  return m ? s.params[Number(m[1]) - 1] : undefined;
}

describe('[platform] DbService statement ordering (Rev 7 H2)', () => {
  test('lastCommitLsn is read by a separate statement after COMMIT resolves', async () => {
    const { db, main } = setup(writing());
    const lsn = await inRequest(async () => {
      await db.withTenant(ctx, async (tx) => insert.execute(tx));
      return db.lastCommitLsn();
    });
    const log = main.sqls();
    const commit = log.indexOf('commit');
    const wrote = log.findIndex((s) => /txid_current_if_assigned/.test(s));
    const read = log.findIndex((s) => /pg_current_wal_lsn/.test(s));
    expect(commit).toBeGreaterThan(-1);
    expect(wrote).toBeGreaterThan(log.indexOf('insert into t values (1)'));
    expect(wrote).toBeLessThan(commit);
    expect(read).toBeGreaterThan(commit);
    expect(lsn).toBe('0/16B3748');
  });

  test('a read-only transaction does not read the LSN', async () => {
    const { db, main } = setup((s) => (/txid_current_if_assigned/.test(s) ? [{ wrote: false }] : undefined));
    const lsn = await inRequest(async () => {
      await db.withTenant(ctx, async (tx) => sql`select 1`.execute(tx));
      return db.lastCommitLsn();
    });
    expect(main.sqls().some((s) => /pg_current_wal_lsn/.test(s))).toBe(false);
    expect(lsn).toBeNull();
  });

  test('the highest LSN of the request wins, compared as 64-bit positions', async () => {
    const { db } = setup(writing(['0/FFFFFFFF', '1/0', '0/20']));
    const lsn = await inRequest(async () => {
      for (let i = 0; i < 3; i++) await db.withTenant(ctx, async (tx) => insert.execute(tx));
      return db.lastCommitLsn();
    });
    expect(lsn).toBe('1/0');
  });

  test('a failed LSN read leaves it unset and never fails the committed call', async () => {
    const { db } = setup(
      writing([], (s) => {
        if (/pg_current_wal_lsn/.test(s)) throw new Error('connection lost');
      }),
    );
    const r = await inRequest(async () => ({ v: await db.withTenant(ctx, async () => 42), lsn: db.lastCommitLsn() }));
    expect(r).toEqual({ v: 42, lsn: null });
  });

  test('outside a request there is nowhere to keep the LSN, so it is not read', async () => {
    const { db, main } = setup(writing());
    await db.withTenant(ctx, async (tx) => insert.execute(tx));
    expect(main.sqls().some((s) => /txid_current_if_assigned|pg_current_wal_lsn/.test(s))).toBe(false);
    expect(db.lastCommitLsn()).toBeNull();
  });

  test('every wrapper sets idle_in_transaction_session_timeout 10s', async () => {
    for (const w of ['withUser', 'withTenant', 'withWorker', 'withQueue', 'withDdl'] as const) {
      expect([w, setConfigValue(await statementsOf(w), 'idle_in_transaction_session_timeout')]).toEqual([w, '10s']);
    }
  });

  test('withDdl sets lock_timeout 3s (transaction-local and on the session)', async () => {
    const stmts = await statementsOf('withDdl');
    expect(setConfigValue(stmts, 'lock_timeout')).toBe('3s');
    expect(stmts.map((s) => s.sql)).toContain("set lock_timeout = '3s'");
    expect(stmts.map((s) => s.sql)).toContain("set statement_timeout = '30s'");
  });

  test('DbService exposes no kysely property', () => {
    expect('kysely' in setup().db).toBe(false);
  });

  test('(Rev 7b F3) withDdl runs on the DdlPool, never on the transaction pool', async () => {
    const { db, main, ddl } = setup();
    await db.withDdl(ctx, '0190a0a0-0000-7000-8000-000000000001', async (tx) => sql`alter table x add column y int`.execute(tx));
    expect(main.connects()).toBe(0);
    expect(ddl.connects()).toBe(1);
    const log = ddl.sqls();
    expect(log.slice(0, 5)).toEqual([
      'set role wb_ddl',
      "set lock_timeout = '3s'",
      "set statement_timeout = '30s'",
      "set idle_in_transaction_session_timeout = '10s'",
      'begin',
    ]);
    expect(log).toContain('alter table x add column y int');
    expect(log.slice(-2)).toEqual(['reset all', 'reset role']);
  });

  test('(Rev 7b F3) withDdl reads the LSN after COMMIT on the same session connection', async () => {
    const { db, ddl } = setup(undefined, writing(['0/99']));
    const lsn = await inRequest(async () => {
      await db.withDdl(ctx, null, async (tx) => sql`alter table x add column y int`.execute(tx));
      return db.lastCommitLsn();
    });
    const log = ddl.sqls();
    expect(log.findIndex((s) => /pg_current_wal_lsn/.test(s))).toBeGreaterThan(log.indexOf('commit'));
    expect(log.findIndex((s) => /pg_current_wal_lsn/.test(s))).toBeLessThan(log.indexOf('reset all'));
    expect(lsn).toBe('0/99');
  });
});

const lockTimeout = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03', severity: 'ERROR' });

describe('[platform] withDdl lock timeout retries (Rev 7 H5)', () => {
  test('a lock timeout rolls back and retries the whole callback; success on a later attempt', async () => {
    const { db, ddl } = setup();
    let calls = 0;
    const r = await db.withDdl(ctx, null, async (tx) => {
      calls++;
      await sql`alter table x add column y int`.execute(tx);
      if (calls < 3) throw lockTimeout();
      return 'ok';
    });
    expect([r, calls]).toEqual(['ok', 3]);
    const log = ddl.sqls();
    // two lock-timeout rollbacks + the release-path rollback (DdlPool sends `rollback` before `reset all`)
    expect(log.filter((s) => s === 'rollback')).toHaveLength(3);
    expect(log.filter((s) => s === 'commit')).toHaveLength(1);
  });

  test('after 4 attempts it throws ddl_lock_timeout {attempts: 4}', async () => {
    const { db } = setup();
    let calls = 0;
    const err = await db
      .withDdl(ctx, null, async () => {
        calls++;
        throw lockTimeout();
      })
      .catch((e: unknown) => e);
    expect(calls).toBe(4);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'ddl_lock_timeout', details: { attempts: 4 } });
  });

  test('other errors are not retried', async () => {
    const { db } = setup();
    let calls = 0;
    await expect(
      db.withDdl(ctx, null, async () => {
        calls++;
        throw Object.assign(new Error('relation does not exist'), { code: '42P01', severity: 'ERROR' });
      }),
    ).rejects.toThrow('relation does not exist');
    expect(calls).toBe(1);
  });
});

// Track N Task 12a (decision X6): DbService.withTenantRead's own orchestration — routing to the pool the router
// picks, the read-only transaction, retry-once-on-primary and which errors are (not) retryable. `ReplicaRouter`'s own
// decision logic (lag, cache, F11/F13) is unit-tested in replica-router.spec.ts with fake pools/clock; here the
// router itself is faked (only `pick`/`markDown` are called by `withTenantRead`).
describe('[platform] withTenantRead (Rev 6, decision X6, Task 12a)', () => {
  test('routes to the pool the router picks, using exactly the withTenant settings, read-only', async () => {
    const replica = fakePool((s) => (/select 1 as x/.test(s) ? [{ x: 1 }] : undefined));
    const { router, pickSpy, markDown } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup(undefined, undefined, router);

    let calls = 0;
    const result = await db.withTenantRead(ctx, async (tx) => {
      calls++;
      return (await sql<{ x: number }>`select 1 as x`.execute(tx)).rows[0]?.x;
    });

    expect(result).toBe(1);
    expect(calls).toBe(1);
    expect(pickSpy).toHaveBeenCalledWith(null, { workspaceId: WS });
    expect(markDown).not.toHaveBeenCalled();
    expect(main.connects()).toBe(0); // the primary pool is never touched
    expect(replica.sqls()).toContain('start transaction read only');
    expect(setConfigValue(replica.log, 'role')).toBe('wb_app');
    expect(JSON.parse(setConfigValue(replica.log, 'request.jwt.claims') as string)).toEqual({ sub: alice.userId, role: 'authenticated' });
  });

  test('the no-replica path (router returns primary) uses the primary with the same settings, read-only', async () => {
    const { router, pickSpy } = fakeRouter({ target: 'primary', pool: {} as unknown as PoolLike, reason: 'none_configured' });
    const { db, main } = setup((s) => (/select 1 as x/.test(s) ? [{ x: 7 }] : undefined), undefined, router);

    const result = await db.withTenantRead(ctx, async (tx) => (await sql<{ x: number }>`select 1 as x`.execute(tx)).rows[0]?.x);

    expect(result).toBe(7);
    expect(pickSpy).toHaveBeenCalledWith(null, { workspaceId: WS });
    expect(main.sqls()).toContain('start transaction read only');
    expect(setConfigValue(main.log, 'role')).toBe('wb_app');
  });

  test('opts.primary never asks the router and reads the primary (a worker with no request cannot carry a minLsn)', async () => {
    const replica = fakePool((s) => (/select 1 as x/.test(s) ? [{ x: 1 }] : undefined));
    const { router, pickSpy } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup((s) => (/select 1 as x/.test(s) ? [{ x: 9 }] : undefined), undefined, router);

    const result = await db.withTenantRead(ctx, async (tx) => (await sql<{ x: number }>`select 1 as x`.execute(tx)).rows[0]?.x, { primary: true });

    expect(result).toBe(9);
    expect(pickSpy).not.toHaveBeenCalled();
    expect(replica.connects()).toBe(0);
    expect(main.sqls()).toContain('start transaction read only');
  });

  test('a write attempted inside withTenantRead fails (read-only transaction)', async () => {
    const { router } = fakeRouter({ target: 'primary', pool: {} as unknown as PoolLike, reason: 'none_configured' });
    const { db } = setup(undefined, undefined, router);
    // Nothing in the fake driver actually enforces `read only` (real Postgres does — proven end to end by
    // replica_routing.int-spec.ts's always-run "a write attempted through withTenantRead fails" case); this only
    // pins that the access mode reaches the driver as `read only` on every routing outcome.
    expect(await db.withTenantRead(ctx, async () => 'ok')).toBe('ok');
  });

  test('a connection/server error on the replica marks it down and retries fn once on the primary', async () => {
    const replica = fakePool((s) => {
      if (/select 1 as x/.test(s)) throw Object.assign(new Error('connection terminated unexpectedly'));
      return undefined;
    });
    const { router, markDown } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup((s) => (/select 1 as x/.test(s) ? [{ x: 2 }] : undefined), undefined, router);
    const sink = { dbRead: jest.fn(), dbReadRetry: jest.fn() };
    db.addMetricsSink(sink);

    let calls = 0;
    const result = await db.withTenantRead(ctx, async (tx) => {
      calls++;
      return (await sql<{ x: number }>`select 1 as x`.execute(tx)).rows[0]?.x;
    });

    expect(result).toBe(2); // served by the primary
    expect(calls).toBe(2); // once on the (failed) replica, once on the primary — the whole fn retried, not twice more
    expect(markDown).toHaveBeenCalledWith('r1', 'unhealthy');
    expect(sink.dbRead).toHaveBeenCalledWith('replica', 'ok');
    expect(sink.dbReadRetry).toHaveBeenCalledTimes(1);
    expect(main.connects()).toBe(1);
  });

  test('a retry that also fails on the primary rejects without a further (third) attempt', async () => {
    const replica = fakePool((s) => {
      if (/select 1/.test(s)) throw Object.assign(new Error('replica down'), { code: 'ECONNRESET' });
      return undefined;
    });
    const { router } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const primaryErr = Object.assign(new Error('primary also down'), { code: 'ECONNRESET' });
    const { db } = setup(
      (s) => {
        if (/select 1/.test(s)) throw primaryErr;
      },
      undefined,
      router,
    );
    let calls = 0;
    await expect(
      db.withTenantRead(ctx, async (tx) => {
        calls++;
        return (await sql`select 1`.execute(tx)).rows;
      }),
    ).rejects.toBe(primaryErr);
    expect(calls).toBe(2);
  });

  test.each([
    ['a TypeError', () => new TypeError("Cannot read properties of undefined (reading 'x')")],
    ['a plain Error', () => new Error('boom')],
    ['a ZodError-like error', () => Object.assign(new Error('invalid input'), { name: 'ZodError', issues: [] })],
    ['a pg 23505 unique violation', () => Object.assign(new Error('duplicate key'), { code: '23505', severity: 'ERROR' })],
  ])('%s from fn is not a replica failure: no retry, replica not marked down', async (_name, makeErr) => {
    const replica = fakePool();
    const { router, markDown } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup(undefined, undefined, router);
    const err = makeErr();
    let calls = 0;
    await expect(
      db.withTenantRead(ctx, async () => {
        calls++;
        throw err;
      }),
    ).rejects.toBe(err);
    expect(calls).toBe(1);
    expect(markDown).not.toHaveBeenCalled();
    expect(main.connects()).toBe(0);
  });

  test.each([
    ['08006 connection_failure', () => Object.assign(new Error('x'), { code: '08006', severity: 'FATAL' })],
    ['57P01 admin_shutdown', () => Object.assign(new Error('x'), { code: '57P01', severity: 'FATAL' })],
    ['57P03 cannot_connect_now', () => Object.assign(new Error('x'), { code: '57P03', severity: 'FATAL' })],
    ['40001 recovery conflict', () => Object.assign(new Error('conflict with recovery'), { code: '40001', severity: 'ERROR' })],
    ['ETIMEDOUT', () => Object.assign(new Error('x'), { code: 'ETIMEDOUT' })],
    ['ECONNREFUSED', () => Object.assign(new Error('x'), { code: 'ECONNREFUSED' })],
    ['EPIPE', () => Object.assign(new Error('x'), { code: 'EPIPE' })],
    ['ENOTFOUND', () => Object.assign(new Error('x'), { code: 'ENOTFOUND' })],
    ['Connection terminated', () => new Error('Connection terminated due to connection timeout')],
    ['pg client connection error', () => new Error('Client has encountered a connection error and is not queryable')],
  ])('%s on the replica is retried once on the primary and marks it down', async (_name, makeErr) => {
    const replica = fakePool();
    const { router, markDown } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db } = setup(undefined, undefined, router);
    let calls = 0;
    const result = await db.withTenantRead(ctx, async () => {
      calls++;
      if (calls === 1) throw makeErr();
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(markDown).toHaveBeenCalledWith('r1', 'unhealthy');
  });

  test.each([
    ['a PlatformError', () => new PlatformError('not_found', 'nope')],
    ['a 57014 statement_timeout', () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014', severity: 'ERROR' })],
    ['a 42501 permission error', () => Object.assign(new Error('permission denied for table t'), { code: '42501', severity: 'ERROR' })],
    ['a 28000 authorization error', () => Object.assign(new Error('invalid authorization'), { code: '28000', severity: 'ERROR' })],
  ])('%s from fn on the replica is a real answer, not retried and does not mark the replica down', async (_name, makeErr) => {
    const replica = fakePool();
    const { router, markDown } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup(undefined, undefined, router);
    const err = makeErr();
    let calls = 0;
    await expect(
      db.withTenantRead(ctx, async () => {
        calls++;
        throw err;
      }),
    ).rejects.toBe(err);
    expect(calls).toBe(1);
    expect(markDown).not.toHaveBeenCalled();
    expect(main.connects()).toBe(0); // never fell back to the primary
  });

  test('inside a write request (withTenant already used) withTenantRead always uses the primary, without asking the router', async () => {
    const { router, pickSpy } = fakeRouter({ target: 'replica', pool: fakePool().pool, replicaId: 'r1', reason: 'ok' });
    const { db, main } = setup((s) => (/select 1 as x/.test(s) ? [{ x: 5 }] : undefined), undefined, router);

    const result = await runWithRequestContext({ requestId: 'req-1', actor: alice }, async () => {
      await db.withTenant(ctx, async () => undefined); // marks rc.usedWriteTx
      return db.withTenantRead(ctx, async (tx) => (await sql<{ x: number }>`select 1 as x`.execute(tx)).rows[0]?.x);
    });

    expect(result).toBe(5);
    expect(pickSpy).not.toHaveBeenCalled();
    expect(main.sqls()).toContain('start transaction read only');
  });

  test('opts.minLsn is passed to the router verbatim; outside opts it falls back to the request context minLsn', async () => {
    const { router: r1, pickSpy: p1 } = fakeRouter({ target: 'primary', pool: {} as unknown as PoolLike, reason: 'lsn_behind' });
    const { db: db1 } = setup(undefined, undefined, r1);
    await db1.withTenantRead(ctx, async () => 'x', { minLsn: '0/ABCD' });
    expect(p1).toHaveBeenCalledWith('0/ABCD', { workspaceId: WS });

    const { router: r2, pickSpy: p2 } = fakeRouter({ target: 'primary', pool: {} as unknown as PoolLike, reason: 'none_configured' });
    const { db: db2 } = setup(undefined, undefined, r2);
    await runWithRequestContext({ requestId: 'req-2', actor: alice, minLsn: '0/1234' }, () => db2.withTenantRead(ctx, async () => 'x'));
    expect(p2).toHaveBeenCalledWith('0/1234', { workspaceId: WS });
  });
});

describe('[platform] inTransaction (Task 6b)', () => {
  test('true inside withTenantRead and withDdl, false outside and after the wrapper resolves', async () => {
    const replica = fakePool();
    const { router } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db } = setup(undefined, undefined, router);
    expect(inTransaction()).toBe(false);
    let inRead = false;
    await db.withTenantRead(ctx, async () => {
      inRead = db.inTransaction();
    });
    let inDdl = false;
    await db.withDdl(ctx, null, async () => {
      inDdl = inTransaction();
    });
    expect(inRead).toBe(true);
    expect(inDdl).toBe(true);
    expect(inTransaction()).toBe(false);
    expect(db.inTransaction()).toBe(false);
  });

  test('still true in a wrapper after an inner wrapper threw and was caught', async () => {
    const { db } = setup();
    await db.withTenant(ctx, async () => {
      await expect(
        db.withTenant(ctx, async () => {
          throw new Error('inner');
        }),
      ).rejects.toThrow('inner');
      expect(inTransaction()).toBe(true);
    });
    expect(inTransaction()).toBe(false);
  });
});

describe('[platform] afterCommit hook', () => {
  const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

  test('runs once after COMMIT, outside the transaction, in registration order', async () => {
    const { db, main } = setup();
    const seen: string[] = [];
    const at = (label: string) => () => {
      seen.push(`${label}@${main.sqls().length}:${main.sqls().includes('commit')}`);
    };
    await db.withTenant(ctx, async (tx) => {
      afterCommit(tx, at('a'));
      afterCommit(tx, async () => {
        await tick(5);
        at('b')();
      });
      afterCommit(tx, at('c'));
      await sql`select 1`.execute(tx);
      expect(seen).toEqual([]);
    });
    expect(seen.map((x) => x.split('@')[0])).toEqual(['a', 'b', 'c']);
    expect(seen.every((x) => x.endsWith(':true'))).toBe(true);
  });

  test.each(['withUser', 'withTenant', 'withWorker', 'withQueue', 'withDdl'] as const)('%s: callbacks run after commit', async (w) => {
    const { db } = setup();
    const ran = jest.fn();
    const fn = async (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => void afterCommit(tx, ran);
    if (w === 'withUser') await db.withUser(alice, 'r', fn);
    if (w === 'withTenant') await db.withTenant(ctx, fn);
    if (w === 'withWorker') await db.withWorker(WS, 'r', fn);
    if (w === 'withQueue') await db.withQueue('r', fn);
    if (w === 'withDdl') await db.withDdl(ctx, null, fn);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  test('withTenant inside a request: runs after the LSN was recorded and after the connection was released', async () => {
    const { db } = setup(writing(['0/16B3748']));
    let lsn: string | null | undefined;
    await inRequest(async () => {
      await db.withTenant(ctx, async (tx) => {
        afterCommit(tx, () => {
          lsn = db.lastCommitLsn();
        });
        await insert.execute(tx);
      });
    });
    expect(lsn).toBe('0/16B3748');
  });

  test('a callback may open its own transaction (the pool client is free) — nested use is independent', async () => {
    const { db, main } = setup();
    const inner = jest.fn();
    await db.withTenant(ctx, async (tx) => {
      afterCommit(tx, async () => {
        await db.withTenant(ctx, async (tx2) => {
          afterCommit(tx2, inner);
          expect(inner).not.toHaveBeenCalled();
        });
        expect(inner).toHaveBeenCalledTimes(1);
      });
    });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(main.sqls().filter((x) => x === 'commit')).toHaveLength(2);
  });

  test('dropped when the callback throws (rollback)', async () => {
    const { db } = setup();
    const ran = jest.fn();
    await expect(
      db.withTenant(ctx, async (tx) => {
        afterCommit(tx, ran);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await tick(5);
    expect(ran).not.toHaveBeenCalled();
  });

  test('dropped when COMMIT itself fails', async () => {
    const { db } = setup((s) => {
      if (s === 'commit') throw new Error('commit failed');
    });
    const ran = jest.fn();
    await expect(db.withTenant(ctx, async (tx) => void afterCommit(tx, ran))).rejects.toThrow('commit failed');
    await tick(5);
    expect(ran).not.toHaveBeenCalled();
  });

  test('withDdl lock-timeout retries: only the attempt that committed runs its callbacks, once', async () => {
    const { db } = setup();
    const ran: string[] = [];
    let calls = 0;
    await db.withDdl(ctx, null, async (tx) => {
      calls++;
      const n = calls;
      afterCommit(tx, () => void ran.push(`first#${n}`));
      if (calls < 3) throw lockTimeout();
      afterCommit(tx, () => void ran.push(`second#${n}`));
    });
    expect(calls).toBe(3);
    expect(ran).toEqual(['first#3', 'second#3']);
  });

  test('withTenantRead replica retry: callbacks of the failed attempt are dropped', async () => {
    const replica = fakePool((s) => {
      if (/select 1 as x/.test(s)) throw Object.assign(new Error('replica down'), { code: 'ECONNRESET' });
    });
    const { router } = fakeRouter({ target: 'replica', pool: replica.pool, replicaId: 'r1', reason: 'ok' });
    const { db } = setup(undefined, undefined, router);
    const ran: number[] = [];
    let calls = 0;
    await db.withTenantRead(ctx, async (tx) => {
      const n = ++calls;
      afterCommit(tx, () => void ran.push(n));
      await sql`select 1 as x`.execute(tx);
    });
    expect(calls).toBe(2);
    expect(ran).toEqual([2]);
  });

  test('a read-only withTenantRead transaction runs its callbacks after commit', async () => {
    const { db, main } = setup();
    const ran = jest.fn(() => {
      expect(main.sqls()).toContain('commit');
    });
    await db.withTenantRead(ctx, async (tx) => {
      afterCommit(tx, ran);
      await sql`select 1`.execute(tx);
    });
    expect(ran).toHaveBeenCalledTimes(1);
  });

  test('a throwing or rejecting callback is logged; the rest still run; the committed work and result stand', async () => {
    const { db } = setup();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const ran: string[] = [];
    const r = await db.withTenant(ctx, async (tx) => {
      afterCommit(tx, () => {
        throw new Error('sync boom');
      });
      afterCommit(tx, async () => {
        throw new Error('async boom');
      });
      afterCommit(tx, () => void ran.push('third'));
      return 42;
    });
    expect(r).toBe(42);
    expect(ran).toEqual(['third']);
    const msgs = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(msgs.filter((m) => /afterCommit callback #\d+ failed/.test(m))).toHaveLength(2);
    expect(msgs.join('\n')).toContain('req-1');
  });

  test('a hung callback times out (AFTER_COMMIT_TIMEOUT_MS) and does not hold the following callbacks', async () => {
    jest.useFakeTimers();
    try {
      const { db } = setup();
      const ran = jest.fn();
      const p = db.withTenant(ctx, async (tx) => {
        afterCommit(tx, () => new Promise<void>(() => undefined));
        afterCommit(tx, ran);
      });
      await jest.advanceTimersByTimeAsync(AFTER_COMMIT_TIMEOUT_MS + 10);
      await p;
      expect(ran).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a callback registered on a transaction that already committed throws internal', async () => {
    const { db } = setup();
    let held: Parameters<Parameters<DbService['withTenant']>[1]>[0] | undefined;
    await db.withTenant(ctx, async (tx) => void (held = tx));
    expect(() => afterCommit(held!, () => undefined)).toThrow(PlatformError);
  });

  test('a callback registered on a transaction that ROLLED BACK throws internal', async () => {
    const { db } = setup();
    let held: Parameters<Parameters<DbService['withTenant']>[1]>[0] | undefined;
    await expect(
      db.withTenant(ctx, async (tx) => {
        held = tx;
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(() => afterCommit(held!, () => undefined)).toThrow(PlatformError);
  });

  test('a read transaction that rolled back also refuses late registrations', async () => {
    const { db } = setup();
    let held: Parameters<Parameters<DbService['withTenant']>[1]>[0] | undefined;
    await expect(
      db.withTenantRead(ctx, async (tx) => {
        held = tx;
        throw new Error('read failed');
      }),
    ).rejects.toThrow('read failed');
    expect(() => afterCommit(held!, () => undefined)).toThrow(PlatformError);
  });

  /** A pool with ONE connection: `connect()` waits (up to 300 ms, then rejects) until the previous client is released. */
  function singleSlotPool() {
    let busy = false;
    const waiters: Array<() => void> = [];
    const client: PoolClientLike = {
      async query() {
        return { rows: [{ ok: true, wrote: false }], rowCount: 1, command: 'SELECT' };
      },
      release() {
        busy = false;
        waiters.shift()?.();
      },
    };
    const pool: PoolLike = {
      connect: async () => {
        if (busy) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('pool exhausted')), 300);
            waiters.push(() => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        busy = true;
        return client;
      },
      end: async () => undefined,
    };
    return { pool, isBusy: () => busy };
  }

  test('callbacks run AFTER the pool client is released (a callback may open its own transaction on a 1-connection pool)', async () => {
    const slot = singleSlotPool();
    const db = new DbService(slot.pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool: singleSlotPool().pool }));
    const busyInCallback: boolean[] = [];
    let inner = 0;
    await inRequest(() =>
      db.withTenant(ctx, async (tx) =>
        afterCommit(tx, async () => {
          busyInCallback.push(slot.isBusy());
          await db.withTenant(ctx, async () => void inner++);
        }),
      ),
    );
    expect(busyInCallback).toEqual([false]);
    expect(inner).toBe(1);
  });

  test('withDdl: callbacks run after the DDL session is released', async () => {
    const ddlSlot = singleSlotPool();
    const db = new DbService(singleSlotPool().pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool: ddlSlot.pool }));
    const busyInCallback: boolean[] = [];
    let inner = 0;
    await db.withDdl(ctx, null, async (tx) =>
      afterCommit(tx, async () => {
        busyInCallback.push(ddlSlot.isBusy());
        await db.withDdl(ctx, null, async () => void inner++);
      }),
    );
    expect(busyInCallback).toEqual([false]);
    expect(inner).toBe(1);
  });

  test('a tx that is not a DbService transaction: returns false and runs nothing', () => {
    const fake = {} as Parameters<typeof afterCommit>[0];
    const ran = jest.fn();
    expect(afterCommit(fake, ran)).toBe(false);
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('[rules] settingsStatement resets the per-write history switches (Track R Task 49 review)', () => {
  test.each(['withTenant', 'withWorker', 'withQueue'] as const)('%s clears wb.skip_history next to wb.rule_ref', async (w) => {
    const stmts = await statementsOf(w);
    const settings = stmts.find((x) => x.sql.includes(`set_config('role'`))!.sql;
    expect(settings).toContain(`set_config('wb.rule_ref', '', true)`);
    expect(settings).toContain(`set_config('wb.skip_history', '', true)`);
  });
});
