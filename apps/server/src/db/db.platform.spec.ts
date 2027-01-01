import { sql } from 'kysely';
import type { Pool } from 'pg';
import { PlatformError } from '../common/errors';
import { runWithRequestContext, type Actor } from '../common/request-context';
import { DbService } from './db.service';
import { DdlPool, type PoolClientLike, type PoolLike } from './ddl-pool';

const WS = 'bbbbbbbb-0000-0000-0000-000000000001';
const quinn: Actor = { kind: 'user', userId: '18181818-1818-1818-1818-181818181818', roles: [], attributes: {} };

function setup() {
  const log: { sql: string; params: readonly unknown[] }[] = [];
  const client: PoolClientLike = {
    async query(text: string, params: unknown[] = []) {
      log.push({ sql: text.trim(), params });
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
    release() {},
  };
  const pool: PoolLike = { connect: async () => client, end: async () => undefined };
  const db = new DbService(pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool }));
  return { db, log };
}

const settings = (log: { sql: string; params: readonly unknown[] }[]) => {
  const s = log.find((x) => x.sql.includes(`set_config('role'`))!;
  const claimsIdx = /set_config\('request\.jwt\.claims', \$(\d+), true\)/.exec(s.sql)![1];
  return { role: s.params[Number(/set_config\('role', \$(\d+), true\)/.exec(s.sql)![1]) - 1], claims: JSON.parse(String(s.params[Number(claimsIdx) - 1])) as Record<string, unknown> };
};

describe('[platform-admin] DbService platform wrappers (unit)', () => {
  test('withPlatform: user claims, no workspace, wb_app', async () => {
    const { db, log } = setup();
    await db.withPlatform({ actor: quinn, requestId: 'r' }, (tx) => sql`select 1`.execute(tx));
    expect(settings(log)).toEqual({ role: 'wb_app', claims: { sub: quinn.userId, role: 'authenticated' } });
  });
  test('withPlatform refuses a non-user actor', async () => {
    const { db } = setup();
    await expect(db.withPlatform({ actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'r' }, async () => 1)).rejects.toBeInstanceOf(PlatformError);
  });
  test('withPlatformWorker: worker claims for that one workspace plus the admin sub; platform_assert is the first statement', async () => {
    const { db, log } = setup();
    await db.withPlatformWorker({ actor: quinn, requestId: 'r' }, WS, 'platform_admin', (tx) => sql`select 2`.execute(tx));
    expect(settings(log)).toEqual({ role: 'wb_app', claims: { role: 'wb_worker', workspace_id: WS, sub: quinn.userId, wb_platform: true } });
    const sqls = log.map((l) => l.sql);
    const settingsAt = sqls.findIndex((s) => s.includes(`set_config('role'`));
    expect(sqls[settingsAt + 1]).toMatch(/private\.platform_assert\(\$1\)/);
    expect(log[settingsAt + 1].params).toEqual(['platform_admin']);
    expect(sqls[settingsAt + 2]).toBe('select 2');
  });
  test('withPlatformWorker records the commit LSN inside a request, so the post-commit push is fresh', async () => {
    const log: string[] = [];
    const client: PoolClientLike = {
      async query(text: string) {
        log.push(text);
        if (/txid_current_if_assigned/.test(text)) return { rows: [{ wrote: true }], rowCount: 1, command: 'SELECT' };
        if (/pg_current_wal_lsn/.test(text)) return { rows: [{ lsn: '0/16B3748' }], rowCount: 1, command: 'SELECT' };
        return { rows: [], rowCount: 0, command: 'SELECT' };
      },
      release() {},
    };
    const pool: PoolLike = { connect: async () => client, end: async () => undefined };
    const db = new DbService(pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool }));
    const lsn = await runWithRequestContext({ requestId: 'r', actor: quinn }, async () => {
      await db.withPlatformWorker({ actor: quinn, requestId: 'r' }, WS, 'platform_admin', (tx) => sql`select 2`.execute(tx));
      return db.lastCommitLsn();
    });
    expect(lsn).toBe('0/16B3748');
  });
  test('withPlatformWorker: a failing assert stops before the callback', async () => {
    const client: PoolClientLike = {
      async query(t: string) {
        if (/platform_assert/.test(t)) throw Object.assign(new Error('platform_forbidden'), { code: '42501', severity: 'ERROR' });
        return { rows: [], rowCount: 0, command: 'SELECT' };
      },
      release() {},
    };
    const pool: PoolLike = { connect: async () => client, end: async () => undefined };
    const db = new DbService(pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool }));
    let ran = false;
    await expect(db.withPlatformWorker({ actor: quinn, requestId: 'r' }, WS, 'platform_owner', async () => { ran = true; })).rejects.toMatchObject({ code: '42501' });
    expect(ran).toBe(false);
  });
  test('withPlatformWorker refuses an actor without a user id', async () => {
    const { db } = setup();
    await expect(db.withPlatformWorker({ actor: { kind: 'user', userId: null, roles: [], attributes: {} }, requestId: 'r' }, WS, 'platform_admin', async () => 1)).rejects.toBeInstanceOf(PlatformError);
  });
});
