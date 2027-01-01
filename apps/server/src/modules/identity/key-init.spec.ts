import type { Pool } from 'pg';
import { JwksStore } from './jwks-store';

/** A pool whose one client keeps `identity.jwks` in memory and answers the statements JwksStore sends. */
function fakePool(initial: number) {
  const rows: Record<string, unknown>[] = Array.from({ length: initial }, (_, i) => ({ id: `k${i}`, public_key: '{}', private_key: 'enc', created_at: new Date(i), expires_at: null }));
  const stmts: string[] = [];
  const sqls: string[] = [];
  const client = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      stmts.push(sql.split(' ')[0]);
      sqls.push(sql);
      if (sql.startsWith('select id')) return Promise.resolve({ rows: rows.slice(-1) });
      if (sql.startsWith('insert')) {
        const r = { id: `k${rows.length}`, public_key: params![0], private_key: params![1], created_at: new Date(), expires_at: null };
        rows.push(r);
        return Promise.resolve({ rows: [r] });
      }
      return Promise.resolve({ rows: [] });
    }),
    release: jest.fn(),
  };
  const pool = { connect: () => Promise.resolve(client), query: () => Promise.resolve({ rows: rows.map((r) => r) }) } as unknown as Pool;
  return { pool, rows, stmts, sqls };
}

describe('[security] key init: JwksStore.createJwk is idempotent', () => {
  test('empty table: inserts exactly one key, under the advisory lock, in one transaction', async () => {
    const f = fakePool(0);
    const k = await new JwksStore(f.pool).createJwk({ publicKey: '{"kty":"EC"}', privateKey: 'enc' });
    expect(f.rows).toHaveLength(1);
    expect(k).toMatchObject({ alg: 'ES256', crv: 'P-256', publicKey: '{"kty":"EC"}' });
    expect(f.stmts[0]).toBe('begin');
    expect(f.stmts.at(-1)).toBe('commit');
    expect(f.sqls[1]).toBe("select pg_advisory_xact_lock(hashtext('identity.jwks'))"); // before the existence check
    expect(f.sqls.findIndex((q) => q.startsWith('select id'))).toBeGreaterThan(1);
  });

  test('a key already present: nothing is inserted, the existing key is returned (a second init is a no-op)', async () => {
    const f = fakePool(1);
    const store = new JwksStore(f.pool);
    const a = await store.createJwk({ publicKey: 'new', privateKey: 'new' });
    const b = await store.createJwk({ publicKey: 'new2', privateKey: 'new2' });
    expect(f.rows).toHaveLength(1);
    expect(a.id).toBe('k0');
    expect(b.id).toBe('k0');
    expect(f.stmts).not.toContain('insert');
  });

  test('two inits in sequence on an empty table leave one key', async () => {
    const f = fakePool(0);
    const store = new JwksStore(f.pool);
    await store.createJwk({ publicKey: 'a', privateKey: 'a' });
    await store.createJwk({ publicKey: 'b', privateKey: 'b' });
    expect(f.rows).toHaveLength(1);
  });
});
