import { sql } from 'kysely';
import { DdlPool, type PoolClientLike, type PoolLike } from './ddl-pool';

const ASSERT = "select current_user = 'wb_ddl' or current_user = 'wb_app' as ok";
const SESSION_URL = 'postgresql://wb_service:x@127.0.0.1:5432/postgres';

/** A fake `pg` pool with one client that records every statement; `respond` may return rows or throw. */
function fakePool(respond: (sql: string, n: number) => unknown[] | void = () => undefined) {
  const log: string[] = [];
  const released: (boolean | Error | undefined)[] = [];
  let asserts = 0;
  let role = 'wb_service'; // the pool's login role
  const client: PoolClientLike = {
    async query(text: string) {
      const s = text.trim();
      log.push(s);
      const setRole = /^set role (\w+)$/.exec(s);
      if (setRole) role = setRole[1]!;
      if (s === 'reset role') role = 'wb_service';
      const isAssert = /current_user = 'wb_ddl'/.test(s);
      if (isAssert) asserts++;
      const rows = respond(s, asserts);
      if (rows) return { rows, rowCount: rows.length, command: 'SELECT' };
      if (isAssert) {
        // evaluate `current_user = '<r>' [or current_user = '<r>']…` against the modelled session role
        const allowed = [...s.matchAll(/current_user = '(\w+)'/g)].map((m) => m[1]);
        return { rows: [{ ok: allowed.includes(role) }], rowCount: 1, command: 'SELECT' };
      }
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
    release(destroy?: boolean | Error) {
      released.push(destroy);
    },
  };
  const pool: PoolLike = { connect: async () => client, end: async () => undefined };
  return { pool, log, released };
}

const ddlOf = (pool: PoolLike) => new DdlPool({ DATABASE_URL_DDL: SESSION_URL }, { pool });

describe('[platform] DdlPool session hygiene (Rev 7b F3)', () => {
  test('applies role and timeouts per checkout and resets them on release', async () => {
    const f = fakePool();
    await ddlOf(f.pool).withSession({ requestId: 'r' }, async (s) => s.exec('alter table x add column y int'));
    expect(f.log.slice(0, 4)).toEqual([
      'set role wb_ddl',
      "set lock_timeout = '3s'",
      "set statement_timeout = '0'",
      "set idle_in_transaction_session_timeout = '10s'",
    ]);
    expect(f.log.slice(-3)).toEqual(['rollback', 'reset all', 'reset role']);
    expect(f.released).toEqual([undefined]);
  });

  test('custom lock and statement timeouts are applied; malformed values are refused before checkout', async () => {
    const f = fakePool();
    const p = ddlOf(f.pool);
    await p.withSession({ requestId: 'r', lockTimeout: '500ms', statementTimeout: '30s' }, async () => undefined);
    expect(f.log.slice(1, 3)).toEqual(["set lock_timeout = '500ms'", "set statement_timeout = '30s'"]);
    await expect(p.withSession({ requestId: 'r', lockTimeout: "1s'; drop table x; --" }, async () => undefined)).rejects.toThrow(/lockTimeout/);
    expect(f.log.join('\n')).not.toContain('drop table');
  });

  test('asserts current_user = wb_ddl before every statement and refuses to run on a mismatch', async () => {
    // the second assertion answers false (e.g. the first statement was `reset role`)
    const f = fakePool((s, n) => (/current_user = 'wb_ddl'/.test(s) ? [{ ok: n < 2 }] : undefined));
    await expect(
      ddlOf(f.pool).withSession({ requestId: 'r' }, async (s) => {
        await s.exec('reset role');
        await s.exec('create table data_x.t (a int)');
      }),
    ).rejects.toThrow('ddl_role_mismatch');
    const body = f.log.slice(4, -3);
    expect(body).toEqual([ASSERT, 'reset role', ASSERT]);
    expect(f.log).not.toContain('create table data_x.t (a int)');
    expect(f.log.slice(-3)).toEqual(['rollback', 'reset all', 'reset role']);
  });

  test('accepts wb_ddl and wb_app (Track A switches to wb_app inside withDdl); every other role is refused', async () => {
    const f = fakePool();
    await ddlOf(f.pool).withSession({ requestId: 'r' }, async (s) => {
      await s.exec('alter table x add column y int'); // wb_ddl
      await s.exec('set role wb_app');
      await s.exec('select 1 from data_tables'); // wb_app
    });
    expect(f.log).toContain('select 1 from data_tables');
    for (const bad of ['reset role', 'set role postgres', 'set role authenticated']) {
      const g = fakePool();
      await expect(
        ddlOf(g.pool).withSession({ requestId: 'r' }, async (s) => {
          await s.exec(bad);
          await s.exec('select 2 from must_not_run');
        }),
      ).rejects.toThrow('ddl_role_mismatch');
      expect(g.log).not.toContain('select 2 from must_not_run');
    }
  });

  test('transaction(): the assertion runs after begin and before each statement inside', async () => {
    const f = fakePool();
    await ddlOf(f.pool).withSession({ requestId: 'r' }, (s) => s.transaction(async (tx) => sql`alter table x add column y int`.execute(tx)));
    expect(f.log.slice(4, -3)).toEqual(['begin', ASSERT, 'alter table x add column y int', 'commit']);
  });

  test('a failed reset destroys the client instead of returning it', async () => {
    const f = fakePool((s) => {
      if (s === 'reset all') throw new Error('connection terminated');
    });
    await ddlOf(f.pool).withSession({ requestId: 'r' }, async () => undefined);
    expect(f.released).toEqual([true]);
  });

  test('the session is reset and released when the callback throws', async () => {
    const f = fakePool();
    await expect(
      ddlOf(f.pool).withSession({ requestId: 'r' }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(f.log.slice(-3)).toEqual(['rollback', 'reset all', 'reset role']);
    expect(f.released).toEqual([undefined]);
  });

  test('autocommit runs one asserted statement with no BEGIN', async () => {
    const f = fakePool();
    await ddlOf(f.pool).autocommit('create index concurrently i on x (y)', { requestId: 'r', lockTimeout: '5s' });
    expect(f.log).toEqual([
      'set role wb_ddl',
      "set lock_timeout = '5s'",
      "set statement_timeout = '0'",
      "set idle_in_transaction_session_timeout = '10s'",
      ASSERT,
      'create index concurrently i on x (y)',
      'rollback',
      'reset all',
      'reset role',
    ]);
  });

  test('startup refuses a transaction-pooler URL', () => {
    expect(() => new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:55329/postgres' })).toThrow('session-mode');
    expect(() => new DdlPool({ DATABASE_URL_DDL: 'postgresql://u.t:p@db.example.com:6543/postgres' })).toThrow(
      'DATABASE_URL_DDL must be a session-mode connection',
    );
  });

  test('startup refuses a missing URL', () => {
    expect(() => new DdlPool({ DATABASE_URL_DDL: undefined })).toThrow('DATABASE_URL_DDL is required');
  });
});
