import type { JobContext } from '../jobs/consumer.decorator';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { QueueMessage } from '@wb/types';
import { PurgeConsumer } from './purge.consumer';
import { WorkspaceSchemas } from './workspace-schemas';

// rowTriggerConfig (a generator, Task 7a) still insists that names match ids; this spec is about the consumer's own names
jest.mock('./ddl/ddl-builder', () => ({ ...jest.requireActual('./ddl/ddl-builder'), rowTriggerConfig: () => ({ ws: 'x', table: 'x', search: [], keys: {} }) }));

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const TID = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const CID = '0199a0b2-7c1e-7d3a-9f00-0000000000cc';

type Run = { sql: string; params: readonly unknown[] };

/** A Kysely whose driver records every statement and answers it from `answer` (rows, default none). */
function recorder(answer: (q: Run) => Record<string, unknown>[]): { tx: never; log: Run[] } {
  const log: Run[] = [];
  class Conn {
    async executeQuery(q: CompiledQuery) {
      const run = { sql: q.sql.trim().replace(/\s+/g, ' '), params: q.parameters };
      log.push(run);
      return { rows: answer(run) };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no streaming');
    }
  }
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return new Conn() as never;
    }
  }
  const db = new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  });
  return { tx: db as never, log };
}

const msg = (kind: string, payload: unknown): QueueMessage => ({ workspaceId: WS, kind, jobId: TID, idempotencyKey: 'k', depth: 0, rootRunId: null, payload }) as QueueMessage;

// non-hex fixture names: a site passes only if it reads the STORED names, not ids
const META = {
  table: { id: TID, workspaceId: WS },
  schema: 'data_x',
  physicalName: 'orders',
  schemaVersion: 4,
  columnsByKey: new Map([['amount', { id: CID, key: 'amount', type: 'decimal', physicalName: 'amount', isSystem: false, searchable: false }]]),
};

function build(rows: (q: Run) => Record<string, unknown>[], vault?: unknown) {
  const { tx, log } = recorder(rows);
  const ran: string[] = [];
  const ddl = { withRole: async (_t: unknown, _r: string, fn: () => Promise<unknown>) => fn(), run: async (_t: unknown, stmts: string[]) => void ran.push(...stmts) };
  const catalog = { load: async () => META };
  const events = { dispatch: async () => undefined };
  const consumer = new PurgeConsumer(ddl as never, catalog as never, events as never, undefined, undefined, undefined, undefined, vault as never);
  return { consumer, ctx: { tx } as unknown as JobContext, log, ran };
}

describe('[tables] purge consumer reads stored physical names', () => {
  beforeEach(() => {
    jest.spyOn(WorkspaceSchemas, 'of').mockResolvedValue('data_x');
  });
  afterEach(() => jest.restoreAllMocks());

  test('purge_column drops the stored column name from the stored table and recomputes search_text through alias r', async () => {
    let batch = 0;
    const { consumer, ctx, log, ran } = build((q) => {
      if (q.sql.includes("type = 'sensitive'")) return []; // the table has no sensitive column, so no vault is needed
      if (q.sql.includes('from public.data_columns')) return [{ tbl: 'orders', deleted: true }];
      if (q.sql.includes('to_regclass')) return [{ reg: '"data_x"."orders"' }];
      if (q.sql.startsWith('select id from')) return batch++ === 0 ? [{ id: TID }] : [];
      return [];
    });
    await consumer.handle(msg('purge_column', { tableId: TID, columnId: CID }), ctx);
    expect(ran).toContain('alter table "data_x"."orders" drop column if exists "d_0199a0b27c1e7d3a9f000000000000cc"');
    expect(ran.some((s) => s.includes('drop column if exists "amount"'))).toBe(false);
    const reg = log.find((l) => l.sql.includes('to_regclass'));
    expect(reg?.params).toContain('"data_x"."orders"');
    const upd = log.find((l) => l.sql.startsWith('update "data_x"."orders"'));
    expect(upd?.sql).toContain('as r set search_text');
    expect(upd?.sql).toContain('to_jsonb(r.*)');
    expect(log.some((l) => /t_[0-9a-f]{32}|c_[0-9a-f]{32}/.test(l.sql) && !l.sql.includes('wb_shadow'))).toBe(false);
  });

  test('purge_column is a no-op when the column row is gone (table purged first)', async () => {
    const { consumer, ctx, ran } = build(() => []);
    await consumer.handle(msg('purge_column', { tableId: TID, columnId: CID }), ctx);
    expect(ran).toEqual([]);
  });

  test('purge_rows deletes from the stored table name', async () => {
    const { consumer, ctx, log } = build((q) => {
      if (q.sql.includes('from public.data_tables')) return [{ tbl: 'orders' }];
      if (q.sql.includes('to_regclass')) return [{ reg: '"data_x"."orders"' }];
      return [];
    });
    await consumer.handle(msg('purge_rows', { tableId: TID, rowIds: [TID] }), ctx);
    const del = log.find((l) => l.sql.startsWith('delete from'));
    expect(del?.sql).toContain('delete from "data_x"."orders" where id = any(');
  });

  // SP-CB-01: a table with a sensitive column never loses rows while their vault entries would be left behind
  const TOKEN = '0198a3c2-1111-7222-8333-444455556666';
  const sensitiveTable = (q: Run): Record<string, unknown>[] => {
    if (q.sql.includes('from public.data_tables')) return [{ tbl: 'orders' }];
    if (q.sql.includes("type = 'sensitive'")) return [{ id: CID, physical_name: 'c_x', deleted: false }];
    if (q.sql.includes('to_regclass')) return [{ reg: '"data_x"."orders"' }];
    if (q.sql.startsWith('select "c_x" as cell')) return [{ cell: `${TOKEN}.1234` }, { cell: null }];
    return [];
  };

  test('purge_rows removes the vault entry of each sensitive cell before the delete', async () => {
    const removed: string[] = [];
    const vault = { delete: async (_tx: unknown, _ws: string, token: string) => void removed.push(token) };
    const { consumer, ctx, log } = build(sensitiveTable, vault);
    await consumer.handle(msg('purge_rows', { tableId: TID, rowIds: [TID] }), ctx);
    expect(removed).toEqual([TOKEN]);
    expect(log.some((l) => l.sql.startsWith('delete from "data_x"."orders"'))).toBe(true);
  });

  test('purge_rows with a sensitive column and no vault refuses and deletes nothing', async () => {
    const { consumer, ctx, log } = build(sensitiveTable);
    await expect(consumer.handle(msg('purge_rows', { tableId: TID, rowIds: [TID] }), ctx)).rejects.toThrow(/cannot be removed/);
    expect(log.some((l) => l.sql.startsWith('delete from "data_x"'))).toBe(false);
  });
});
