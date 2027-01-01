import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import type { SyncMapping } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { assertMatchColumnsReady } from './match-ready';

/** A Kysely over a driver that answers every query with `rows` and counts them: enough to run the run-start re-read without a database. */
function fakeDb(rows: Record<string, unknown>[]): { db: Kysely<DB>; queries: string[] } {
  const queries: string[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(q: { sql: string }): Promise<QueryResult<R>> => {
      queries.push(q.sql);
      return { rows: rows as R[] };
    },
    streamQuery: () => { throw new Error('unused'); },
  };
  const driver: Driver = { init: async () => {}, acquireConnection: async () => conn, beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {}, destroy: async () => {} };
  const db = new Kysely<DB>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver, createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
  return { db, queries };
}
const map = (matchBy?: { columnId: string }): SyncMapping[] => [{ source: '$.d', columnId: '00000000-0000-0000-0000-000000000001', ...(matchBy ? { matchBy } : {}) }];
const WS = '00000000-0000-0000-0000-0000000000aa';
const COL = '00000000-0000-0000-0000-0000000000bb';

describe('[inflow] assertMatchColumnsReady re-reads the match column at run start', () => {
  test('a mapping with no matchBy reads nothing', async () => {
    const { db, queries } = fakeDb([]);
    await assertMatchColumnsReady(db as never, WS, map());
    expect(queries).toHaveLength(0);
  });

  test('one read per matchBy; a unique, ready column passes', async () => {
    const { db, queries } = fakeDb([{ key: 'reference', unique: true, index_status: 'ready' }]);
    await assertMatchColumnsReady(db as never, WS, map({ columnId: COL }));
    expect(queries).toHaveLength(1);
  });

  test('a column that lost unique, or whose index is not ready, is match_column_not_ready', async () => {
    for (const row of [{ key: 'reference', unique: false, index_status: null }, { key: 'reference', unique: true, index_status: 'failed' }]) {
      await expect(assertMatchColumnsReady(fakeDb([row]).db as never, WS, map({ columnId: COL }))).rejects.toMatchObject({ code: 'match_column_not_ready' });
    }
  });

  test('a column that is gone is invalid_config', async () => {
    const err = await assertMatchColumnsReady(fakeDb([]).db as never, WS, map({ columnId: COL })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'invalid_config' });
  });
});
