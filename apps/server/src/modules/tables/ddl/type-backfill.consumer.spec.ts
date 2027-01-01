import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { QueueMessage } from '@wb/types';
import { WorkspaceSchemas } from '../workspace-schemas';
import { TypeBackfillConsumer } from './type-backfill.consumer';

// Generators (Task 7a) and the neighbours of the swap are not what this spec is about; the swap's own names are.
jest.mock('./ddl-builder', () => ({
  ...jest.requireActual('./ddl-builder'),
  triggersSql: () => [],
  dropShadowTriggerSql: () => [],
  dropShadowColumnSql: () => [],
}));
jest.mock('./schema-version', () => ({ bumpSchemaVersion: jest.fn(async () => 5) }));
jest.mock('../ddl-audit', () => ({ writeDdlAudit: jest.fn(async () => undefined) }));
jest.mock('../calc/calc-retype', () => ({ retypeProblems: jest.fn(async () => ({ calc: [], check: [] })) }));
jest.mock('../calc/calc-recompute-retype', () => ({ calcColumnsAfterRetype: jest.fn(async () => []), enqueueRetypeRecompute: jest.fn(async () => undefined) }));

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const TID = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const CID = '0199a0b2-7c1e-7d3a-9f00-0000000000cc';
const RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000dd';
const HEX = CID.replace(/-/g, '');

type Run = { sql: string; params: readonly unknown[] };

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

// non-hex stored names: a site passes only if it reads them
const COLUMN = { id: CID, tableId: TID, key: 'amount', label: 'Amount', type: 'text', physicalName: 'amount', required: false, unique: false, options: {}, isSystem: false, deletedAt: null, position: 1 };

function build(opts: { deleted?: boolean } = {}) {
  const { tx, log } = recorder((q) => {
    if (q.sql.includes('pg_depend') || q.sql.includes('report_column_refs')) return []; // the swap's report check: no report
    if (q.sql.includes('current_user')) return [{ cu: 'wb_ddl', su: 'postgres' }];
    // the stored name of a deleted column is its tombstone
    if (q.sql.includes('from public.data_columns c')) return [{ type: 'text', col: opts.deleted ? `d_${HEX}` : 'amount', tbl: 'orders', version: '4', deleted: opts.deleted === true }];
    if (q.sql.startsWith('select id from')) return [{ id: TID }];
    if (q.sql.includes('pg_attribute')) return [{ c: `wb_shadow:${RUN}` }];
    if (q.sql.includes('pg_index')) return ((q.params[1] ?? q.params[0]) as string[]).map((relname) => ({ relname, indisvalid: true }));
    return [];
  });
  const ran: string[] = [];
  const ddl = { run: async (_t: unknown, stmts: string[]) => void ran.push(...stmts), autocommit: async (stmt: string) => void ran.push(stmt) };
  const meta2 = { table: { id: TID, workspaceId: WS }, schema: 'data_x', physicalName: 'orders', schemaVersion: 4, columnsByKey: new Map([['amount', { ...COLUMN, type: 'number' }]]) };
  const catalog = { loadByColumn: async () => ({ meta: meta2, column: COLUMN }), load: async () => meta2 };
  const db = { withDdl: async (_t: unknown, _id: string, fn: (t: unknown) => unknown) => fn(tx), withWorker: async (_w: string, _r: string, fn: (t: unknown) => unknown) => fn(tx) };
  const ended: string[] = [];
  const swap = { holds: async () => true, end: async () => void ended.push('end') };
  const jobs = { enqueue: async () => undefined };
  const router = { replayedPast: async () => true };
  const commitLsn = { lastCommitLsn: async () => '0/1' };
  const moduleRef = { get: () => ({}) };
  const c = new TypeBackfillConsumer(db as never, ddl as never, catalog as never, swap as never, jobs as never, router as never, commitLsn as never, moduleRef as never);
  return { c, log, ran, ended };
}

const msg = (phase: string, extra: object = {}): QueueMessage =>
  ({
    workspaceId: WS, kind: 'change_type_backfill', jobId: RUN, idempotencyKey: 'k', depth: 0, rootRunId: null,
    payload: { tableId: TID, columnId: CID, fromType: 'text', toType: 'number', options: {}, forceNull: false, runId: RUN, phase, afterId: null, flagged: true, round: 0, ...extra },
  }) as QueueMessage;

describe('[tables] type-change backfill reads stored physical names', () => {
  beforeEach(() => {
    jest.spyOn(WorkspaceSchemas, 'of').mockResolvedValue('data_x');
    (jest.requireMock('./schema-version').bumpSchemaVersion as jest.Mock).mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  test('the swap names the stored table and column: failure scan, drop, rename n_<hex> to the stored name', async () => {
    const { c, log, ran } = build();
    const m = msg('swap');
    await c.perform(await c.prepare({} as never, m), { requestId: 'r', signal: new AbortController().signal } as never);

    const scan = log.find((l) => l.sql.includes('"amount" is not null and "n_'));
    expect(scan?.sql).toContain('from "data_x"."orders"');
    expect(scan?.sql).toContain('assert_schema_version'); // one guard for the one table it names
    expect(ran).toContain('alter table "data_x"."orders" drop column "amount"');
    expect(ran).toContain(`alter table "data_x"."orders" rename column "n_${HEX}" to "amount"`);
    expect(ran.some((s) => s.startsWith('alter index "data_x".') && s.includes(`rename to "ix_${HEX}_`))).toBe(true);
    expect(ran.join('\n')).not.toMatch(/data_0199|t_0199|"c_0199/);
  });

  test('the inspection and the post-swap check look the shadow up by the stored relation', async () => {
    const { c, log } = build();
    await c.perform(await c.prepare({} as never, msg('swap')), { requestId: 'r', signal: new AbortController().signal } as never);
    const regs = log.filter((l) => l.sql.includes('to_regclass'));
    expect(regs.length).toBeGreaterThan(0);
    for (const r of regs) expect(r.params).toContain('"data_x"."orders"');
  });

  test('the backfill update targets the stored column and table', async () => {
    const { c, log } = build();
    await c.perform(await c.prepare({} as never, msg('backfill', { flagged: false })), { requestId: 'r', signal: new AbortController().signal } as never);
    const upd = log.find((l) => l.sql.startsWith('update "data_x"."orders" set "n_'));
    expect(upd?.sql).toContain('"amount" is not null');
    expect(upd?.sql).toContain('assert_schema_version');
  });

  const ctx = { requestId: 'r', signal: new AbortController().signal } as never;

  test('a swap message after a delete commits nothing: no rename, no type update, no version bump, and the flag goes back', async () => {
    const { c, log, ran, ended } = build({ deleted: true });
    await c.perform(await c.prepare({} as never, msg('swap')), ctx);
    expect(ran.filter((st) => /rename column|drop column "(amount|d_)/.test(st))).toEqual([]);
    expect(log.some((l) => l.sql.startsWith('update public.data_columns'))).toBe(false);
    expect(log.some((l) => l.sql.includes('is not null and "n_'))).toBe(false); // not even the failure scan
    expect((jest.requireMock('./schema-version').bumpSchemaVersion as jest.Mock).mock.calls).toEqual([]);
    expect(ended).toEqual(['end']);
  });

  test('a backfill message after a delete updates no row', async () => {
    const { c, log } = build({ deleted: true });
    await c.perform(await c.prepare({} as never, msg('backfill', { flagged: false })), ctx);
    expect(log.some((l) => l.sql.startsWith('update "data_x"'))).toBe(false);
  });

  test('a live column is still active: the same messages do run (the stop is the deleted flag, not the mocks)', async () => {
    const { c, log, ran } = build();
    await c.perform(await c.prepare({} as never, msg('swap')), ctx);
    expect(ran).toContain(`alter table "data_x"."orders" rename column "n_${HEX}" to "amount"`);
    expect(log.some((l) => l.sql.startsWith('update public.data_columns'))).toBe(true);
  });
});
