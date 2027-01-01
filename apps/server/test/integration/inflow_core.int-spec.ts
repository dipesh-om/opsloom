import { Logger } from '@nestjs/common';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type InflowConnection, INFLOW_SCHEDULE_PRESETS, type InflowSync, type QueueMessage, type TableDTO, type TableMeta, uuidv7 } from '@wb/types';
import { CompiledQuery, sql, type Transaction } from 'kysely';
import { afterCommit } from '../../src/db/after-commit';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { PlatformError } from '../../src/common/errors';
import type { TenantContext } from '../../src/common/request-context';
import type { JobContext } from '../../src/modules/jobs/consumer.decorator';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import type { InflowConnectorImpl } from '../../src/modules/inflow/registry/connector';
import { InflowRegistry } from '../../src/modules/inflow/registry/registry';
import { extractRecords } from '../../src/modules/inflow/runtime/json-path';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { InflowJobHooks } from '../../src/modules/inflow/runtime/job-hooks';
import { InflowPageWorker } from '../../src/modules/inflow/runtime/page.worker';
import { InflowAlerts } from '../../src/modules/inflow/runtime/alerts';
import { InflowFinishWorker } from '../../src/modules/inflow/runtime/finish.worker';
import { InflowReapedWorker } from '../../src/modules/inflow/runtime/reaped.worker';
import { type Pagination } from '../../src/modules/inflow/runtime/pagination';
import { InflowRateBucket } from '../../src/modules/inflow/runtime/rate-bucket';
import { InflowRunsService } from '../../src/modules/inflow/runtime/runs.service';
import { mapRecord, type MappedRecord } from '../../src/modules/inflow/mapping/mapping';
import { InflowQuotas } from '../../src/modules/inflow/runtime/quotas';
import { InflowUpserter, keyLookupQuery, type UpsertCounts } from '../../src/modules/inflow/runtime/upserter';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { getRun, makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { drainQueue, readQueue } from '../support/jobs';
import { pauseWorkspace } from '../support/outbox';
import { captureRealtime } from '../support/realtime-capture';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';

// Track E Task 7: upserter and row quota (Task 8b adds the page event publishing around it).
describe('[inflow] upsert', () => {
  let t: TestApp;
  let db: DbService;
  let catalog: TableCatalog;
  let upserter: InflowUpserter;
  let quotas: InflowQuotas;
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let sync: InflowSync;
  let keylessSync: InflowSync;
  const col: Record<string, string> = {};
  const utcToday = (): string => new Date().toISOString().slice(0, 10);

  const baseSync = (over: Partial<InflowSync>): InflowSync => ({
    id: uuidv7(),
    tableId: '',
    connectionId: uuidv7(),
    name: 'S',
    stream: 'endpoint',
    params: {},
    filters: null,
    trigger: 'manual',
    scheduleCron: null,
    mapping: [
      { source: '$.id', columnId: '' },
      { source: '$.name', columnId: '' },
      { source: '$.amount', columnId: '' },
    ],
    upsertKeyColumnId: null,
    mode: 'full',
    cursorField: null,
    cursorValue: null,
    onDelete: 'keep',
    enabled: true,
    webhookUrl: null,
    ...over,
  } as InflowSync);

  const rec = (id: number, name: string, amount: unknown = 1): Record<string, unknown> => ({ id, name, amount });

  async function mapAll(s: InflowSync, records: unknown[]): Promise<MappedRecord[]> {
    return Promise.all(records.map((r) => mapRecord(r, s, meta.table.columns, async () => ({ ok: false as const, message: 'no transforms' }))));
  }
  /** One page in its own worker transaction, like the page worker's `finish` phase. */
  async function upsert(s: InflowSync, runId: string, records: unknown[]): Promise<UpsertCounts> {
    const mapped = await mapAll(s, records);
    return db.withWorker(ws, `req-${runId}`, async (tx) => upserter.upsertBatch(tx, meta, s, runId, mapped, records));
  }
  const physicalRow = async (extId: string): Promise<Record<string, unknown> | undefined> =>
    (await adminSql(`select * from ${meta.schema}.${meta.physicalName} where ${meta.columnsByKey.get('ext_id')!.physicalName} = $1`, [extId]))[0];
  const setQuota = (over: { rows_per_day?: number; runs_per_hour?: number }) =>
    adminSql(`update workspace_quotas set rows_per_day = coalesce($2, rows_per_day), runs_per_hour = coalesce($3, runs_per_hour) where workspace_id = $1`, [
      ws,
      over.rows_per_day ?? null,
      over.runs_per_hour ?? null,
    ]);
  const usage = async (): Promise<{ day: string; rows: number }[]> => adminSql(`select day::text as day, rows from inflow_usage where workspace_id = $1 order by day`, [ws]);
  const rowCount = async (): Promise<number> => Number((await adminSql(`select count(*) n from ${meta.schema}.${meta.physicalName}`))[0]!.n);

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    catalog = t.app.get(TableCatalog);
    upserter = t.app.get(InflowUpserter);
    quotas = t.app.get(InflowQuotas);
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'upsert_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await db.withWorker(ws, 'meta', (tx) => catalog.load(tx, table.id, { workspaceId: ws }));
    const mapping = [
      { source: '$.id', columnId: col.ext_id! },
      { source: '$.name', columnId: col.name! },
      { source: '$.amount', columnId: col.amount! },
    ];
    sync = baseSync({ tableId: table.id, mapping, upsertKeyColumnId: col.ext_id! });
    keylessSync = baseSync({ tableId: table.id, mapping, upsertKeyColumnId: null });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    await adminSql(`delete from inflow_usage where workspace_id = $1`, [ws]);
    await setQuota({ rows_per_day: 100000, runs_per_hour: 120 });
  });

  test('inserts new keys, updates changed rows, counts unchanged; system columns set', async () => {
    const r1 = uuidv7();
    const r2 = uuidv7();
    await upsert(sync, r1, [rec(1, 'A'), rec(2, 'B')]);
    const c = await upsert(sync, r2, [rec(1, 'A'), rec(2, 'B2'), rec(3, 'C')]);
    expect(c).toMatchObject({ inserted: 1, updated: 1, unchanged: 1, failed: 0 });
    expect(c.rowIds).toHaveLength(2);
    expect(await physicalRow('2')).toMatchObject({ _source_id: sync.id, _external_key: '2', _last_seen_sync_run: r2 });
    expect(await physicalRow('1')).toMatchObject({ _last_seen_sync_run: r2 });
  });

  test('unchanged row: version and updated_at untouched, no row event, _last_seen_sync_run refreshed', async () => {
    const r1 = uuidv7();
    const r2 = uuidv7();
    await upsert(sync, r1, [rec(1, 'A')]);
    const before = (await physicalRow('1'))!;
    const c = await upsert(sync, r2, [rec(1, 'A')]);
    const after = (await physicalRow('1'))!;
    expect(c).toMatchObject({ inserted: 0, updated: 0, unchanged: 1, rowIds: [] });
    expect(after.version).toBe(before.version);
    expect(after.updated_at).toEqual(before.updated_at);
    expect(after._last_seen_sync_run).toBe(r2);
  });

  test('duplicate key twice in one run: second occurrence skipped and counted unchanged; also across pages of the run', async () => {
    const r1 = uuidv7();
    const c = await upsert(sync, r1, [rec(1, 'A'), rec(1, 'A-again')]);
    expect(c).toMatchObject({ inserted: 1, updated: 0, unchanged: 1, failed: 0 });
    expect((await physicalRow('1'))!.version).toBe(1);
    const c2 = await upsert(sync, r1, [rec(1, 'A-third')]);
    expect(c2).toMatchObject({ inserted: 0, updated: 0, unchanged: 1 });
    expect((await physicalRow('1'))!.version).toBe(1);
  });

  test('rows with cell errors are failed with reason and a scrubbed <= 2 KB sample; others commit', async () => {
    const big = 'x'.repeat(5000);
    const records = [rec(1, 'ok'), { id: 2, name: 'bad', amount: 'not-a-number', blob: big }, { name: 'no key', amount: 1 }];
    const mapped = await mapAll(sync, records);
    const c = await db.withWorker(ws, 'req-err', (tx) => upserter.upsertBatch(tx, meta, sync, uuidv7(), mapped, records, { needles: ['x'.repeat(10)] }));
    expect(c).toMatchObject({ inserted: 1, failed: 2 });
    expect(c.errors).toHaveLength(2);
    expect(c.errors[0]!.reason).toMatch(/amount/);
    expect(Buffer.byteLength(JSON.stringify(c.errors[0]!.sample))).toBeLessThanOrEqual(2048);
    expect(JSON.stringify(c.errors[0]!.sample)).not.toContain('x'.repeat(10));
    expect(c.errors[1]!.reason).toMatch(/Upsert key is empty/);
    expect(await physicalRow('1')).toBeDefined();
    expect(await physicalRow('2')).toBeUndefined();
  });

  test('a row rejected by the database (duplicate of another unique column) fails alone; the batch survives', async () => {
    const c = await upsert(keylessSync, uuidv7(), [rec(1, 'A')]);
    expect(c.inserted).toBe(1);
    // key-less sync inserting the same unique ext_id again violates the unique index: failed, not a 500 and not a dead transaction.
    const c2 = await upsert(keylessSync, uuidv7(), [rec(1, 'dup'), rec(9, 'fine')]);
    expect(c2).toMatchObject({ inserted: 1, failed: 1 });
    expect(await physicalRow('9')).toBeDefined();
  });

  test('append mode (no upsert key) inserts every record', async () => {
    const c = await upsert(keylessSync, uuidv7(), [rec(1, 'A'), rec(2, 'A'), rec(3, 'A')]);
    expect(c).toMatchObject({ inserted: 3, updated: 0, unchanged: 0 });
    expect(await rowCount()).toBe(3);
  });

  test('page mode: origin inflow, no per-row wb_events (the caller publishes one rows.upserted); row history carries the sync run', async () => {
    // Row events are only produced for a table with a subscriber, so give it one (and prove the catalog sees it): without
    // one this test could not fail. The count is scoped to this table (`payload.tableId`), not the shared queue.
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_created', $4, true)`, [ws, uuidv7(), wf, table.id]);
    const reload = async (): Promise<void> => {
      meta = await db.withWorker(ws, 'meta', (tx) => catalog.load(tx, table.id, { workspaceId: ws }));
    };
    const ownRows = async (): Promise<number> =>
      (await readQueue('wb_events')).filter((m) => /^row\./.test(String(m.kind ?? '')) && (m.payload as { tableId?: string } | undefined)?.tableId === table.id).length;
    try {
      await reload();
      expect(meta.hasRowSubscribers).toBe(true);
      const before = await ownRows();
      const r1 = uuidv7();
      const c = await upsert(sync, r1, [rec(1, 'A'), rec(2, 'B')]);
      expect(await ownRows()).toBe(before);
      expect(c.rowIds).toHaveLength(2);
      expect((await physicalRow('1'))!.id).toBe(c.rowIds[0]);
    } finally {
      await adminSql(`delete from public.invokers where workspace_id = $1 and table_id = $2`, [ws, table.id]);
      await reload();
    }
  });

  test('rows_per_day quota exceeded → quota_exceeded, nothing from the batch committed, usage unchanged', async () => {
    await setQuota({ rows_per_day: 3 });
    await upsert(sync, uuidv7(), [rec(1, 'A'), rec(2, 'B')]);
    expect(await usage()).toEqual([{ day: utcToday(), rows: 2 }]);
    const err = await upsert(sync, uuidv7(), [rec(3, 'C'), rec(4, 'D')]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect((err as PlatformError).code).toBe('quota_exceeded');
    expect(await usage()).toEqual([{ day: utcToday(), rows: 2 }]);
    expect(await rowCount()).toBe(2);
    expect(await physicalRow('3')).toBeUndefined();
  });

  test('upsert matches on the key column even for rows created in the UI (claims _source_id)', async () => {
    const created = await adminSql(
      `insert into ${meta.schema}.${meta.physicalName} (${meta.columnsByKey.get('ext_id')!.physicalName}, ${meta.columnsByKey.get('name')!.physicalName}) values ('7', 'by hand') returning id`,
    );
    const c = await upsert(sync, uuidv7(), [rec(7, 'from inflow')]);
    expect(c).toMatchObject({ inserted: 0, updated: 1 });
    expect(await rowCount()).toBe(1);
    expect(await physicalRow('7')).toMatchObject({ id: created[0]!.id, _source_id: sync.id, _external_key: '7' });
  });

  test('filtered (skipped) records are neither written nor counted', async () => {
    const s = baseSync({ ...sync, id: uuidv7(), filters: { '>': [{ var: 'amount' }, 5] } });
    const c = await upsert(s, uuidv7(), [rec(1, 'low', 1), rec(2, 'high', 10)]);
    expect(c).toMatchObject({ inserted: 1, unchanged: 0, failed: 0 });
    expect(await physicalRow('1')).toBeUndefined();
  });

  describe('review fixes', () => {
    const P = (k: string): string => meta.columnsByKey.get(k)!.physicalName;
    const tbl = (): string => `${meta.schema}.${meta.physicalName}`;
    const uiRow = async (extId: string, name: string, amount: number | null = null): Promise<string> =>
      (await adminSql(`insert into ${tbl()} (${P('ext_id')}, ${P('name')}, ${P('amount')}) values ($1,$2,$3) returning id`, [extId, name, amount]))[0]!.id as string;

    test('no-op update of a UI-created row (same values): claimed and seen, counted unchanged, not in rowIds, not charged, survives on_delete mark', async () => {
      const id = await uiRow('7', 'same', 1);
      const r1 = uuidv7();
      const c = await upsert(sync, r1, [rec(7, 'same', 1)]);
      expect(c).toMatchObject({ inserted: 0, updated: 0, unchanged: 1, failed: 0, rowIds: [] });
      const row = (await physicalRow('7'))!;
      expect(row).toMatchObject({ id, _source_id: sync.id, _external_key: '7', _last_seen_sync_run: r1 });
      expect(row._row_hash).not.toBeNull();
      expect(await usage()).toEqual([]);
      // the mark policy archives rows owned by the sync and not seen by the run: this one was seen and owned by the run
      const survivors = await adminSql(`select id from ${tbl()} where _source_id = $1 and _last_seen_sync_run is distinct from $2`, [sync.id, r1]);
      expect(survivors).toEqual([]);
    });

    test('equal hash on a row owned by another sync is claimed (consistent with the update path)', async () => {
      const other = baseSync({ ...sync, id: uuidv7() });
      await upsert(other, uuidv7(), [rec(1, 'A')]);
      const r2 = uuidv7();
      const c = await upsert(sync, r2, [rec(1, 'A')]);
      expect(c).toMatchObject({ inserted: 0, updated: 0, unchanged: 1, rowIds: [] });
      expect(await physicalRow('1')).toMatchObject({ _source_id: sync.id, _external_key: '1', _last_seen_sync_run: r2 });
    });

    describe('key lookup uses the unique index comparison', () => {
      const keyed = async (type: 'text' | 'number' | 'currency' | 'datetime' | 'member', keyRow: string, mkRec: (k: string, name: string) => Record<string, unknown>, k1: string, k2: string) => {
        const tb = await makeTable(ws, 'alice', `k_${type}_${uuidv7().slice(-6)}`, [
          colReq(type as never, { key: 'kk', label: 'K', unique: true }),
          colReq('text', { key: 'name', label: 'Name' }),
        ]);
        const m = await db.withWorker(ws, 'kmeta', (tx) => catalog.load(tx, tb.id, { workspaceId: ws }));
        const cols = Object.fromEntries(tb.columns.map((c) => [c.key, c.id]));
        const s = baseSync({ tableId: tb.id, upsertKeyColumnId: cols.kk!, mapping: [{ source: '$.k', columnId: cols.kk! }, { source: '$.name', columnId: cols.name! }] });
        const run = async (records: unknown[]) => {
          const mapped = await Promise.all(records.map((r) => mapRecord(r, s, m.table.columns, async () => ({ ok: false as const, message: 'x' }))));
          return db.withWorker(ws, `k-${uuidv7()}`, (tx) => upserter.upsertBatch(tx, m, s, uuidv7(), mapped, records));
        };
        const first = await run([mkRec(k1, 'one')]);
        const second = await run([mkRec(k2, 'two')]);
        void keyRow;
        return { first, second, count: Number((await adminSql(`select count(*) n from ${m.schema}.${m.physicalName}`))[0]!.n) };
      };
      const k = (k: string, name: string): Record<string, unknown> => ({ k, name });

      test('ci_trim text: "  ABC " matches stored "abc" (one row, updated)', async () => {
        const r = await keyed('text', '', k, 'abc', '  ABC ');
        expect(r.count).toBe(1);
        expect(r.second).toMatchObject({ inserted: 0, updated: 1, failed: 0 });
      });
      test('currency: 5 then 5.00 is the same row', async () => {
        const r = await keyed('currency', '', (kk, name) => ({ k: Number(kk), name }), '5', '5.00');
        expect(r.count).toBe(1);
        expect(r.second).toMatchObject({ inserted: 0, updated: 1, failed: 0 });
      });
      test('datetime: the same instant in a different ISO spelling is the same row', async () => {
        const r = await keyed('datetime', '', k, '2026-03-05T10:00:00Z', '2026-03-05T10:00:00.000Z');
        expect(r.count).toBe(1);
        expect(r.second).toMatchObject({ inserted: 0, failed: 0 });
      });
      test('uuid (member column): upper-case spelling matches the stored lower-case value', async () => {
        const u = SEED.users.alice;
        const r = await keyed('member', '', k, u, u.toUpperCase());
        expect(r.count).toBe(1);
        expect(r.second).toMatchObject({ inserted: 0, failed: 0 });
      });
      test('two spellings of one ci_trim key in a single batch: the second is unchanged, one row', async () => {
        const c = await upsert(sync, uuidv7(), [rec(1, 'A'), { id: ' 1 ', name: 'A2', amount: 1 }]);
        expect(c).toMatchObject({ inserted: 1, unchanged: 1, failed: 0 });
        expect(await rowCount()).toBe(1);
      });
      test('the lookup does not cast the key column (the unique index stays usable)', async () => {
        await upsert(sync, uuidv7(), [rec(1, 'A')]);
        const q = keyLookupQuery(meta, meta.columnsByKey.get('ext_id')!, ['1']);
        const plan = await db.withWorker(ws, 'explain', async (tx) => {
          const cq = q.compile(tx);
          expect(cq.sql).not.toMatch(/"c_[a-z0-9_]*"\s*::\s*text/);
          await sql`set local enable_seqscan = off`.execute(tx);
          const r = await tx.executeQuery(CompiledQuery.raw(`explain ${cq.sql}`, [...cq.parameters]));
          return JSON.stringify(r.rows);
        });
        expect(plan).toMatch(/ux_/);
      });
    });

    test('archived matches come back unarchived (unchanged and changed) and are counted and in rowIds', async () => {
      const r1 = uuidv7();
      await upsert(sync, r1, [rec(1, 'A'), rec(2, 'B')]);
      await adminSql(`update ${tbl()} set archived_at = now()`);
      const c = await upsert(sync, uuidv7(), [rec(1, 'A'), rec(2, 'B-changed')]);
      expect(c).toMatchObject({ inserted: 0, updated: 2, failed: 0 });
      expect(c.rowIds).toHaveLength(2);
      expect(new Set(c.rowIds).size).toBe(2);
      expect(await rowCount()).toBe(2);
      expect((await adminSql(`select count(*) n from ${tbl()} where archived_at is not null`))[0]!.n).toBe('0');
      expect(await physicalRow('2')).toMatchObject({ [P('name')]: 'B-changed' });
    });

    test('a restore that collides with a live-only table key fails that row only (the batch goes on)', async () => {
      expect((await as('alice').put(`/v1/tables/${table.id}/keys/live_name`).send({ columns: ['name'], liveOnly: true })).status).toBe(200);
      try {
        await upsert(sync, uuidv7(), [rec(1, 'A')]);
        await adminSql(`update ${tbl()} set archived_at = now()`);
        await upsert(sync, uuidv7(), [rec(2, 'A')]); // a live row now holds the name
        const c = await upsert(sync, uuidv7(), [rec(1, 'A'), rec(3, 'C')]);
        expect(c).toMatchObject({ inserted: 1, failed: 1 });
        expect(c.errors[0]!.reason).not.toMatch(/uk_/);
        expect((await adminSql(`select count(*) n from ${tbl()} where archived_at is not null`))[0]!.n).toBe('1');
      } finally {
        await as('alice').delete(`/v1/tables/${table.id}/keys/live_name`);
      }
    });

    test('error reasons are scrubbed and capped at ~500 bytes', async () => {
      const secret = 'supersecret-token';
      const records = [{ id: 1, name: 'n', amount: `${secret}${'y'.repeat(3000)}` }];
      const mapped = await mapAll(sync, records);
      mapped[0]!.errors = { amount: `bad value ${secret} ${'z'.repeat(3000)}` };
      const c = await db.withWorker(ws, 'req-reason', (tx) => upserter.upsertBatch(tx, meta, sync, uuidv7(), mapped, records, { needles: [secret] }));
      expect(c.failed).toBe(1);
      expect(c.errors[0]!.reason).not.toContain(secret);
      expect(Buffer.byteLength(c.errors[0]!.reason)).toBeLessThanOrEqual(500);
    });

    test('a failed first occurrence does not mark the key seen: the second occurrence is attempted', async () => {
      // the first occurrence fails mapping, the second is valid
      const c = await upsert(sync, uuidv7(), [{ id: 1, name: 'bad', amount: 'nope' }, rec(1, 'good')]);
      expect(c).toMatchObject({ inserted: 1, failed: 1, unchanged: 0 });
      expect(await physicalRow('1')).toMatchObject({ [P('name')]: 'good' });
    });

    test('batch-level errors (table_archived) are re-thrown, not counted as per-row failures', async () => {
      await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [table.id]);
      try {
        await expect(upsert(sync, uuidv7(), [rec(1, 'A'), rec(2, 'B')])).rejects.toMatchObject({ code: 'table_archived' });
      } finally {
        await adminSql(`update public.data_tables set archived_at = null where id = $1`, [table.id]);
      }
    });

    test('rowsToday uses the database clock and day', async () => {
      await adminSql(`insert into inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date, 9)`, [ws]);
      expect(await db.withWorker(ws, 'rt', (tx) => quotas.rowsToday(tx, ws))).toBe(9);
    });
  });

  describe('quota accounting and the date parser (inflow_usage.day)', () => {
    test('consumeRows accumulates on one UTC-day row; the day is read as YYYY-MM-DD text, never a Date', async () => {
      await db.withWorker(ws, 'q1', (tx) => quotas.consumeRows(tx, ws, 5));
      await db.withWorker(ws, 'q2', (tx) => quotas.consumeRows(tx, ws, 7));
      const u = await usage();
      expect(u).toEqual([{ day: utcToday(), rows: 12 }]);
      expect(typeof u[0]!.day).toBe('string');
      expect(await db.withWorker(ws, 'q3', (tx) => quotas.rowsToday(tx, ws))).toBe(12);
    });
    test('a row seeded for today is continued (not duplicated); yesterday and tomorrow rows are not counted as today', async () => {
      await adminSql(`insert into inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date, 40), ($1, (now() at time zone 'utc')::date - 1, 999), ($1, (now() at time zone 'utc')::date + 1, 555)`, [ws]);
      expect(await db.withWorker(ws, 'q4', (tx) => quotas.rowsToday(tx, ws))).toBe(40);
      await db.withWorker(ws, 'q5', (tx) => quotas.consumeRows(tx, ws, 2));
      expect(await db.withWorker(ws, 'q6', (tx) => quotas.rowsToday(tx, ws))).toBe(42);
      expect((await usage()).length).toBe(3);
    });
    test('yesterday\'s usage does not count against today\'s limit', async () => {
      await setQuota({ rows_per_day: 10 });
      await adminSql(`insert into inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date - 1, 10)`, [ws]);
      await db.withWorker(ws, 'q7', (tx) => quotas.consumeRows(tx, ws, 10));
      await expect(db.withWorker(ws, 'q8', (tx) => quotas.consumeRows(tx, ws, 1))).rejects.toMatchObject({ code: 'quota_exceeded' });
    });
  });

  describe('runs per hour', () => {
    const seedRuns = async (n: number, ageMinutes: number): Promise<void> => {
      const s = (await adminSql(`select id from inflow_syncs where workspace_id = $1 limit 1`, [ws]))[0];
      let syncId = s?.id as string | undefined;
      if (!syncId) {
        const conn = uuidv7();
        syncId = uuidv7();
        await adminSql(`insert into inflow_connections (workspace_id, id, connector_key, name, config) values ($1,$2,'rest','c','{}')`, [ws, conn]);
        await adminSql(
          `insert into inflow_syncs (workspace_id, id, table_id, connection_id, name, stream, mode, trigger, on_delete) values ($1,$2,$3,$4,'s','endpoint','full','manual','keep')`,
          [ws, syncId, table.id, conn],
        );
      }
      for (let i = 0; i < n; i++) {
        await adminSql(`insert into inflow_runs (workspace_id, id, sync_id, trigger, status, created_at) values ($1,$2,$3,'manual','succeeded', now() - ($4 || ' minutes')::interval)`, [
          ws,
          uuidv7(),
          syncId,
          String(ageMinutes),
        ]);
      }
    };
    afterEach(async () => {
      await adminSql(`delete from inflow_runs where workspace_id = $1`, [ws]);
    });
    test('runs in the last hour at the limit → quota_exceeded; older runs do not count', async () => {
      await setQuota({ runs_per_hour: 3 });
      await seedRuns(5, 90);
      await db.withWorker(ws, 'r1', (tx) => quotas.assertRunAllowed(tx, ws));
      await seedRuns(2, 10);
      await db.withWorker(ws, 'r2', (tx) => quotas.assertRunAllowed(tx, ws));
      await seedRuns(1, 5);
      await expect(db.withWorker(ws, 'r3', (tx) => quotas.assertRunAllowed(tx, ws))).rejects.toMatchObject({ code: 'quota_exceeded' });
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Track E Task 8: rate bucket, Run now, idempotent pages, backoff. The fetches go through the real `RestConnector`
// (Task 10) and `InflowHttp` (the real transport, limits, classification and scrubbing) to a local upstream.

interface Seen {
  path: string;
  query: Record<string, string>;
}

describe('[inflow] runs', () => {
  jest.setTimeout(60_000);
  const PAGINATION: Pagination = { kind: 'page', param: 'page', sizeParam: 'size' };
  let t: TestApp;
  let db: DbService;
  let worker: InflowPageWorker;
  let runs: InflowRunsService;
  let upstream: Server;
  let base: string;
  let seen: Seen[];
  let flakySeen: Set<string>;
  let idleDuringFetch: number[];
  // Task 9 upstream state: `/gone` omits these ids, `/inc` serves 45 + extraItems, `badId` makes one record invalid, `failFromPage` answers 404 from that page on
  let goneIds: number[];
  let extraItems: number;
  let badId: number | null;
  let failFromPage: number | null;
  let emptySource: boolean;
  const AUTH_KEY = 'auth-key-987654';
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let conn: InflowConnection;
  let maxAttempts: number;
  const col: Record<string, string> = {};

  const items = (total = 250): Record<string, unknown>[] => Array.from({ length: total }, (_, i) => ({ id: i + 1, name: `item ${i + 1}`, amount: i + 1, updated_at: `2026-09-01T00:${String(i % 60).padStart(2, '0')}:00Z` }));
  const page = (q: URLSearchParams, all: Record<string, unknown>[]): unknown => {
    const p = Number(q.get('page') ?? 1);
    const size = Number(q.get('size') ?? 100);
    const bad = q.get('bad');
    const data = all.slice((p - 1) * size, p * size).map((r) => (bad !== null && String(r.id) === bad ? { ...r, amount: 'oops' } : r));
    return { data, total: all.length };
  };

  /**
   * The real `RestConnector` (registered by InflowModule) behind the app's registry, with what the run tests need on
   * top: a rate limit on the manifest (the token bucket tests), a `leak` switch that throws an error quoting the
   * secret, a `foreignUrl` switch that hands `InflowHttp` a URL directly (the cross-origin refusal), and the defaults
   * these tests were written against (`$.data` records, page pagination, `since` sent on incremental runs).
   * `registry.get` is shadowed on the instance, as `inflow_connections` does: the registry has no replace API.
   */
  function shadowRestWithRateLimit(reg: InflowRegistry, perMinute: number): void {
    const real = reg.get('rest');
    const original = reg.get.bind(reg);
    const wrapped: InflowConnectorImpl = {
      manifest: { ...real.manifest, rateLimit: { requestsPerMinute: perMinute } },
      test: (c) => real.test(c),
      fetchPage: async (ctx) => {
        if (ctx.params.leak === true) throw new Error(`upstream client failed for key ${String(await ctx.connection.getSecret())} at ${String(ctx.connection.config.baseUrl)}`);
        if (typeof ctx.params.foreignUrl === 'string') {
          const res = await ctx.http.request(ctx.connection, { url: ctx.params.foreignUrl, method: 'GET', query: {}, ...(ctx.params.useAuth === true ? {} : { auth: 'none' as const }) });
          return { records: extractRecords(res.json, '$.data'), next: null };
        }
        return real.fetchPage({
          ...ctx,
          params: { recordPath: '$.data', pagination: PAGINATION, ...(ctx.mode === 'incremental' ? { query: { since: '{{cursor}}' } } : {}), ...ctx.params },
        });
      },
    };
    reg.get = (key: string) => (key === 'rest' ? wrapped : original(key));
  }

  const syncOver = (over: Partial<Parameters<typeof makeSync>[2]> = {}, params: Record<string, unknown> = {}): Promise<InflowSync> =>
    makeSync(
      table.id,
      conn.id,
      {
        name: `S ${uuidv7().slice(-6)}`,
        params: { path: '/items', pagination: PAGINATION, ...params },
        mapping: [
          { source: '$.id', columnId: col.ext_id! },
          { source: '$.name', columnId: col.name! },
          { source: '$.amount', columnId: col.amount! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  // RowWriter costs ~20 ms per row: everything but the plan's 250-row case runs on 45 rows in pages of 20
  const SMALL = { pageSize: 20 };
  const small = (path = '/items'): Record<string, unknown> => ({ ...SMALL, path: `${path}${path.includes('?') ? '&' : '?'}total=45` });
  const startRun = async (s: InflowSync): Promise<string> => ((await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201)).body as { id: string }).id;
  const runOnce = async (s: InflowSync): Promise<Awaited<ReturnType<typeof getRun>>> => runInflowToCompletion(await startRun(s), { ignoreDelay: true });
  const tableRows = async (): Promise<number> => Number((await adminSql(`select count(*) n from ${meta.schema}.${meta.physicalName}`))[0]!.n);
  const seenPaths = (path: string): Seen[] => seen.filter((x) => x.path === path);
  const eventsOf = async (kind: string): Promise<{ message: QueueMessage }[]> => adminSql(`select message from public.queue_outbox where queue = 'wb_events' and message->>'kind' = $1 order by created_at, id`, [kind]);
  const setQuota = (over: { rows_per_day?: number; runs_per_hour?: number }) =>
    adminSql(`update workspace_quotas set rows_per_day = coalesce($2, rows_per_day), runs_per_hour = coalesce($3, runs_per_hour) where workspace_id = $1`, [ws, over.rows_per_day ?? null, over.runs_per_hour ?? null]);
  const setIndexStatus = (status: string) => adminSql(`update public.data_columns set index_status = $2 where id = $1`, [col.ext_id, status]);
  const addSubscriber = async (): Promise<void> => {
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_created', $4, true)`, [ws, uuidv7(), wf, table.id]);
  };
  const removeSubscribers = () => adminSql(`delete from public.invokers where workspace_id = $1 and table_id = $2`, [ws, table.id]);

  // one delivery of a page message by hand, as N's runner does it: prepare and finish in their own transactions, perform between
  // `afterCommit` is N's own: registered on the test's DbService transaction, so it runs when that wrapper commits (and never on rollback)
  const jctx = (tx: Transaction<DB>): JobContext => ({
    tx,
    msgId: '0',
    attempt: 1,
    queue: 'inflow_jobs',
    requestId: 'test-deliver',
    keepMessage: () => undefined,
    afterCommit: (fn) => {
      if (!afterCommit(tx, fn)) throw new Error('afterCommit_unsupported');
    },
  });
  const prepare = (msg: QueueMessage) => db.withWorker(ws, 'test-prepare', (tx) => worker.prepare(tx, msg, jctx(tx)));
  const perform = (plan: NonNullable<Awaited<ReturnType<typeof prepare>>>, msg: QueueMessage) =>
    worker.perform(plan, { msgId: '0', attempt: 1, queue: 'inflow_jobs', requestId: 'test-perform', idempotencyKey: msg.idempotencyKey, signal: new AbortController().signal });
  const finish = (fetched: Awaited<ReturnType<typeof perform>>, msg: QueueMessage) => db.withWorker(ws, 'test-finish', (tx) => worker.finish(tx, fetched, msg, jctx(tx)));
  const deliver = async (msg: QueueMessage): Promise<'skipped' | 'committed'> => {
    const plan = await prepare(msg);
    if (!plan) return 'skipped';
    await finish(await perform(plan, msg), msg);
    return 'committed';
  };
  const pageMessages = async (runId: string): Promise<QueueMessage[]> =>
    (await readQueue('inflow_jobs')).filter((m) => m.kind === 'inflow.page' && (m.payload as { runId: string }).runId === runId);

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, maxPages: 3, timeoutMs: 1500 } }] });
    db = t.app.get(DbService);
    worker = t.app.get(InflowPageWorker);
    runs = t.app.get(InflowRunsService);
    maxAttempts = (t.app.get(JOBS_CONFIG) as JobsConfig).maxAttempts;
    shadowRestWithRateLimit(t.app.get(InflowRegistry), 600);

    upstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://x');
      seen.push({ path: u.pathname, query: Object.fromEntries(u.searchParams) });
      const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      switch (u.pathname) {
        case '/items':
          return json(200, page(u.searchParams, items(Number(u.searchParams.get('total') ?? 250))));
        case '/flaky': {
          const key = u.searchParams.get('key') ?? '';
          if (!flakySeen.has(key)) {
            flakySeen.add(key);
            return json(429, { error: 'slow down' }, { 'retry-after': '1' });
          }
          return json(200, page(u.searchParams, items(Number(u.searchParams.get('total') ?? 250))));
        }
        case '/gone':
        case '/inc': {
          const p = Number(u.searchParams.get('page') ?? 1);
          const size = Number(u.searchParams.get('size') ?? 100);
          if (failFromPage !== null && p >= failFromPage) return json(404, { error: 'gone away' });
          const since = u.searchParams.get('since');
          const all = items(u.pathname === '/inc' ? 45 + extraItems : 45)
            .map((r): Record<string, unknown> => ({ ...r, updated_at: `2026-09-01T00:${String(Number(r.id) - 1).padStart(2, '0')}:00Z` }))
            .filter((r) => !emptySource && !goneIds.includes(Number(r.id)) && (since === null || String(r.updated_at) > since))
            .map((r) => (badId !== null && Number(r.id) === badId ? { ...r, amount: 'oops' } : r));
          return json(200, { data: all.slice((p - 1) * size, p * size), total: all.length });
        }
        case '/always500':
          return json(500, { error: 'boom' });
        case '/auth-items':
        case '/auth-foreign': {
          // credentials by query parameter or bearer; the next link is relative and never echoes the key
          const ok = u.searchParams.get('api_key') === AUTH_KEY || req.headers.authorization === `Bearer ${AUTH_KEY}`;
          if (!ok) return json(401, { error: 'bad key' });
          // measured while this request is still unanswered: the worker is inside `perform`
          idleDuringFetch.push(Number((await adminSql(`select count(*)::int n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`))[0]!.n));
          const p = Number(u.searchParams.get('page') ?? 1);
          const size = Number(u.searchParams.get('size') ?? 20);
          const all = items(45);
          const link: Record<string, string> =
            u.pathname === '/auth-foreign'
              ? { link: `<http://localhost:${(upstream.address() as AddressInfo).port}/steal?page=2>; rel="next"` }
              : p * size < all.length
                ? { link: `</auth-items?page=${p + 1}&size=${size}>; rel="next"` }
                : {};
          return json(200, { data: all.slice((p - 1) * size, p * size), total: all.length }, link);
        }
        default:
          return json(404, { error: 'no such path' });
      }
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'runs_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await db.withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = await makeConnection(ws, { connectorKey: 'rest', name: 'Upstream', config: { baseUrl: base, auth: 'none' } }, { by: 'bob' });
  });
  afterAll(async () => {
    upstream?.closeAllConnections();
    upstream?.close();
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    seen = [];
    idleDuringFetch = [];
    flakySeen = new Set();
    goneIds = [];
    extraItems = 0;
    badId = null;
    failFromPage = null;
    emptySource = false;
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_maintenance'`);
    await adminSql(`delete from public.jobs where workspace_id = $1 and queue = 'wb_maintenance'`, [ws]); // the ledger rows of purge_rows
    await adminSql(`delete from public.notifications where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.inflow_syncs where workspace_id = $1`, [ws]); // the workspace allows 50 syncs; runs and pages go with them
    await adminSql(`delete from public.dead_letters where queue = 'inflow_dlq'`);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_events'`);
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    await adminSql(`delete from inflow_usage where workspace_id = $1`, [ws]);
    await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
    await removeSubscribers();
    await setIndexStatus('ready');
    await setQuota({ rows_per_day: 100_000, runs_per_hour: 120 });
  });

  describe('rate bucket', () => {
    test('a bucket of N/min: N concurrent takes succeed, the next waits at least 1 s (atomic)', async () => {
      const bucket = t.app.get(InflowRateBucket);
      const N = 6; // a slow refill (0.1 token/s) so a slow machine cannot refill a token between the first and the last take
      const res = await Promise.all(Array.from({ length: N + 1 }, () => db.withWorker(ws, 'r', (tx) => bucket.take(tx, ws, 'inflow:c1', N))));
      expect(res.filter((r) => r.ok)).toHaveLength(N);
      const denied = res.find((r) => !r.ok) as { ok: false; waitSeconds: number };
      expect(denied.waitSeconds).toBeGreaterThanOrEqual(1);
    });
    test('the bucket refills with time: after waiting, one more take succeeds', async () => {
      const bucket = t.app.get(InflowRateBucket);
      await adminSql(`insert into rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, 'inflow:c2', 0, now() - interval '3 seconds')`, [ws]);
      expect(await db.withWorker(ws, 'r', (tx) => bucket.take(tx, ws, 'inflow:c2', 60))).toEqual({ ok: true });
    });
  });

  describe('run now', () => {
    test('Run now pulls every page of the page-paginated upstream into the table', async () => {
      const s = await syncOver();
      const run = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201);
      expect(run.body).toMatchObject({ syncId: s.id, trigger: 'manual', status: 'queued', pages: 0 });
      const done = await runInflowToCompletion(run.body.id, { ignoreDelay: true });
      expect(done).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 250, rowsFailed: 0, error: null });
      expect(done.startedAt).not.toBeNull();
      expect(done.finishedAt).not.toBeNull();
      expect(done.lastProgressAt).not.toBeNull();
      expect((await adminSql('select count(*)::int n from inflow_run_pages where run_id=$1 and status=$2', [run.body.id, 'committed']))[0]!.n).toBe(3);
      expect(await tableRows()).toBe(250);
      expect(seenPaths('/items').map((x) => x.query.page)).toEqual(['1', '2', '3']);
      expect((await adminSql(`select _source_id, _last_seen_sync_run from ${meta.schema}.${meta.physicalName} limit 1`))[0]).toMatchObject({ _source_id: s.id, _last_seen_sync_run: run.body.id });
    });

    test('a second Run now while one is active → 409 sync_running', async () => {
      const s = await syncOver({}, small());
      const first = await startRun(s);
      const second = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`);
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'sync_running', details: { runId: first } });
      await runInflowToCompletion(first, { ignoreDelay: true });
      await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201); // over: a new run is fine
    });

    test('a member without manage_inflow cannot start a run; another workspace sees 404', async () => {
      const s = await syncOver();
      expect((await as('carol').post(`/v1/inflow/syncs/${s.id}/run`)).status).toBe(403);
      expect((await as('zed').post(`/v1/inflow/syncs/${s.id}/run`)).status).toBe(404);
      expect(await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id])).toHaveLength(0);
    });

    test('runs_per_hour quota → 429 quota_exceeded (page 0 does not count the run it is starting)', async () => {
      const s = await syncOver({}, small());
      const count = async (): Promise<number> => Number((await adminSql(`select count(*) n from inflow_runs where workspace_id = $1 and created_at >= now() - interval '1 hour'`, [ws]))[0]!.n);
      await setQuota({ runs_per_hour: (await count()) + 1 });
      const ok = await runOnce(s); // the last slot: startRun and page 0 both accept it
      expect(ok.status).toBe('succeeded');
      const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`);
      expect(r.status).toBe(429);
      expect(r.body).toMatchObject({ code: 'quota_exceeded', details: { quota: 'runs_per_hour' } });
    });

    test('Rev 7b F10: run start re-checks the upsert key: an index gone to failed after save → 409 upsert_key_not_ready, no run', async () => {
      const s = await syncOver();
      await setIndexStatus('failed');
      const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'upsert_key_not_ready', details: { columnKey: 'ext_id', indexStatus: 'failed' } });
      expect(await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id])).toHaveLength(0);
      expect(await pageMessagesOf(s.id)).toHaveLength(0);
    });

    test('Rev 7b F10: a scheduled run whose key is not ready fails at page 0 without fetching; next_run_at is recomputed', async () => {
      const s = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' });
      await setIndexStatus('pending');
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql('select private.enqueue_due_syncs()');
      const run = (await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0]!;
      const done = await runInflowToCompletion(run.id as string, { ignoreDelay: true });
      expect(done).toMatchObject({ status: 'failed', trigger: 'schedule', pages: 0 });
      expect(done.error).toMatch(/^upsert_key_not_ready/);
      expect(seen).toHaveLength(0);
      const next = (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at as Date;
      expect(next.getTime()).toBeGreaterThan(Date.now());
    });

    test('page 0 of a scheduled run recomputes next_run_at (the enqueue clears it)', async () => {
      const s = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, small());
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql('select private.enqueue_due_syncs()');
      expect((await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at).toBeNull();
      const run = (await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0]!;
      const done = await runInflowToCompletion(run.id as string, { ignoreDelay: true });
      expect(done).toMatchObject({ status: 'succeeded', trigger: 'schedule', pages: 3, rowsInserted: 45 });
      const next = (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at as Date;
      expect(next.getTime()).toBeGreaterThan(Date.now());
    });

    test('page 0 records inflow.run.started once on wb_events', async () => {
      const s = await syncOver({}, small());
      const run = await runOnce(s);
      const started = await eventsOf('inflow.run.started');
      expect(started).toHaveLength(1);
      expect(started[0]!.message.payload).toMatchObject({ syncId: s.id, runId: run.id, tableId: table.id });
    });

    test('rows with cell errors: the run is partial, the error is stored with its reason, the rest commit', async () => {
      const s = await syncOver({}, small('/items?bad=5'));
      const run = await runOnce(s);
      expect(run).toMatchObject({ status: 'partial', rowsInserted: 44, rowsFailed: 1 });
      const errs = await adminSql(`select reason, sample from inflow_run_errors where run_id = $1`, [run.id]);
      expect(errs).toHaveLength(1);
      expect(String(errs[0]!.reason)).toMatch(/amount/);
      expect(errs[0]!.sample).toMatchObject({ id: 5 });
    });
  });

  describe('idempotent pages', () => {
    const firstMessage = async (runId: string): Promise<QueueMessage> => {
      const msgs = await pageMessages(runId);
      expect(msgs).toHaveLength(1);
      return msgs[0]!;
    };

    test('a redelivered page message commits once', async () => {
      await addSubscriber();
      const s = await syncOver();
      const runId = await startRun(s);
      const msg = await firstMessage(runId);
      expect(await deliver(msg)).toBe('committed');
      expect(await deliver(msg)).toBe('skipped'); // the same message again
      const run = await getRun(runId);
      expect(run).toMatchObject({ status: 'running', pages: 1, rowsInserted: 100 });
      expect(await tableRows()).toBe(100);
      const ups = await eventsOf('rows.upserted');
      expect(ups).toHaveLength(1);
      expect((ups[0]!.message.payload as { rowIds: string[] }).rowIds).toHaveLength(100);
      expect(ups[0]!.message.payload).toMatchObject({ tableId: table.id, origin: 'inflow', syncRunId: runId });
      expect((await eventsOf('row.created')).length).toBe(0);
      // exactly one message for page 1 was enqueued
      expect((await pageMessages(runId)).filter((m) => (m.payload as { pageNo: number }).pageNo === 1)).toHaveLength(1);
    });

    test('a page prepared and fetched twice (a partition) still commits once: the second finish is dropped', async () => {
      await addSubscriber();
      const s = await syncOver();
      const runId = await startRun(s);
      const msg = await firstMessage(runId);
      const planA = (await prepare(msg))!;
      const planB = (await prepare(msg))!; // both deliveries saw the page pending
      const fetchedA = await perform(planA, msg);
      const fetchedB = await perform(planB, msg);
      await finish(fetchedA, msg);
      await finish(fetchedB, msg);
      expect(await getRun(runId)).toMatchObject({ pages: 1, rowsInserted: 100, rowsUnchanged: 0 });
      expect(await tableRows()).toBe(100);
      expect(await eventsOf('rows.upserted')).toHaveLength(1);
      expect(seenPaths('/items')).toHaveLength(2); // fetched twice, written once
    });

    test('one rows.upserted per page (no per-row events); a page of only unchanged rows publishes nothing', async () => {
      await addSubscriber();
      const s = await syncOver({}, small());
      const first = await runOnce(s);
      expect(first).toMatchObject({ status: 'succeeded', rowsInserted: 45 });
      let ups = await eventsOf('rows.upserted');
      expect(ups).toHaveLength(3);
      expect(ups.flatMap((m) => (m.message.payload as { rowIds: string[] }).rowIds)).toHaveLength(45);
      expect((await eventsOf('row.created')).length + (await eventsOf('row.updated')).length).toBe(0);
      const second = await runOnce(s); // the same data again
      expect(second).toMatchObject({ status: 'succeeded', rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 45 });
      ups = await eventsOf('rows.upserted');
      expect(ups).toHaveLength(3);
    });

    test('a cancelled run: remaining page messages are acked without fetching', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      const msg = await firstMessage(runId);
      expect(await deliver(msg)).toBe('committed');
      expect(seen).toHaveLength(1);
      const cancelled = await runs.cancel(ctxOf('bob'), runId);
      expect(cancelled).toMatchObject({ status: 'cancelled', pages: 1, rowsInserted: 20 });
      await drainQueue('inflow_jobs', { ignoreDelay: true });
      expect(seen).toHaveLength(1); // page 1 was acked, not fetched
      expect(await pageMessages(runId)).toHaveLength(0);
      expect(await tableRows()).toBe(20);
      expect(await getRun(runId)).toMatchObject({ status: 'cancelled' });
      await expect(runs.cancel(ctxOf('bob'), runId)).rejects.toMatchObject({ code: 'run_not_running' });
    });

    test('a fetch that finishes after the run was cancelled writes nothing', async () => {
      const s = await syncOver();
      const runId = await startRun(s);
      const msg = await firstMessage(runId);
      const fetched = await perform((await prepare(msg))!, msg);
      await runs.cancel(ctxOf('bob'), runId);
      await finish(fetched, msg);
      expect(await tableRows()).toBe(0);
      expect(await getRun(runId)).toMatchObject({ status: 'cancelled', pages: 0 });
    });
  });

  describe('three-phase page worker (Task 8b)', () => {
    const setDepth = async (depth: number): Promise<void> => {
      await pauseWorkspace(t.app, ws, depth > 0);
    };
    const runState = async (runId: string) => (await adminSql(`select status, last_progress_at from inflow_runs where id = $1`, [runId]))[0]!;
    let hooks: InflowJobHooks;
    beforeAll(() => {
      hooks = t.app.get(InflowJobHooks);
    });
    afterEach(async () => {
      hooks.afterPerform = undefined;
      await setDepth(0);
    });

    test('a partition after the fetch (worker dies between perform and finish) re-fetches the same page by cursor and commits it once', async () => {
      await addSubscriber();
      const runner = t.app.get(JobsRunner);
      let page1 = 0;
      runner.testHooks.beforeFinish = async (msg) => {
        const p = msg.payload as { pageNo?: number };
        if (msg.kind === 'inflow.page' && p.pageNo === 1 && page1++ === 0) throw new Error('worker died after perform');
      };
      try {
        const runId = await startRun(await syncOver({}, small()));
        await drainQueue('inflow_jobs', { ignoreDelay: true }); // page 1 is abandoned before finish: its outbox row stays `dispatched`
        // what the relay repair / a BullMQ redelivery does for a delivery that never reported back: pending again under a new generation
        await adminSql(
          `update public.queue_outbox set state = 'pending', generation = generation + 1, available_at = now()
            where queue = 'inflow_jobs' and state = 'dispatched' and message->'payload'->>'runId' = $1`,
          [runId],
        );
        const run = await runInflowToCompletion(runId, { ignoreDelay: true });
        expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 45, rowsUpdated: 0, rowsUnchanged: 0 });
      } finally {
        runner.testHooks.beforeFinish = undefined;
      }
      expect(page1).toBe(2); // finish was reached twice for page 1: abandoned once, committed once
      expect(seenPaths('/items').filter((x) => x.query.page === '2')).toHaveLength(2); // page 1 = ?page=2, fetched twice with the same cursor
      expect(seenPaths('/items').filter((x) => x.query.page === '1' || x.query.page === '3')).toHaveLength(2);
      const done = (await adminSql(`select r.id from inflow_runs r order by created_at desc limit 1`))[0]!.id as string;
      expect(Number((await adminSql(`select count(*) n from inflow_run_pages where run_id = $1 and page_no = 1 and status = 'committed'`, [done]))[0]!.n)).toBe(1);
      expect(await tableRows()).toBe(45);
      expect(await eventsOf('rows.upserted')).toHaveLength(3); // one per page, not four
    });

    test('a failed attempt after the fetch (afterPerform throws) is retried by cursor and commits once', async () => {
      await addSubscriber();
      const hk = t.app.get(InflowJobHooks);
      let page1 = 0;
      hk.afterPerform = async ({ pageNo }) => {
        if (pageNo === 1 && page1++ === 0) throw new Error('perform failed after the fetch');
      };
      const run = await runOnce(await syncOver({}, small()));
      expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 45 });
      expect(seenPaths('/items').filter((x) => x.query.page === '2')).toHaveLength(2);
      expect(await eventsOf('rows.upserted')).toHaveLength(3);
    });

    test('above QUEUE_DEPTH_PAUSE the page backs off before fetching: no attempt consumed, run paused with a progress stamp, then it completes', async () => {
      const pause = (t.app.get(JOBS_CONFIG) as JobsConfig).queueDepthPause;
      await setDepth(pause + 1); // Rev 7b F1: assertCapacity counts live outbox rows
      const runId = await startRun(await syncOver({}, small()));
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      expect(seen).toHaveLength(0); // nothing fetched
      expect((await adminSql(`select status from inflow_run_pages where run_id = $1 and page_no = 0`, [runId]))[0]).toMatchObject({ status: 'pending' });
      const r = await runState(runId);
      expect(r.status).toBe('paused');
      expect(Date.now() - (r.last_progress_at as Date).getTime()).toBeLessThan(5_000); // Rev 7b F6
      const [m] = await adminSql(`select available_at > now() + interval '20 seconds' as later from public.queue_outbox where queue = 'inflow_jobs' and state = 'pending' and message->>'kind' = 'inflow.page' and message->'payload'->>'runId' = $1`, [runId]);
      expect(m).toMatchObject({ later: true }); // a fresh copy 30 s out (no per-message read_ct on the outbox: attempts are not consumed, see the never-dead-letters check below)
      // more pauses than the retry budget never dead-letter the page
      for (let i = 0; i <= maxAttempts; i++) await drainQueue('inflow_jobs', { maxRounds: 1, ignoreDelay: true });
      expect(seen).toHaveLength(0);
      expect((await runState(runId)).status).toBe('paused');
      expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq'`)).toHaveLength(0);
      await setDepth(0);
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 45 });
    });

    test('a paused run is live: it can be cancelled, and a redelivered page of a cancelled paused run is acked', async () => {
      await setDepth((t.app.get(JOBS_CONFIG) as JobsConfig).queueDepthPause + 1);
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      expect((await runState(runId)).status).toBe('paused');
      await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(409); // paused counts as active: sync_running
      expect(await runs.cancel(ctxOf('bob'), runId)).toMatchObject({ status: 'cancelled' });
      await setDepth(0);
      await drainQueue('inflow_jobs', { ignoreDelay: true });
      expect(seen).toHaveLength(0);
      expect(await pageMessages(runId)).toHaveLength(0);
    });

    test('Rev 7b F6: every committed page advances last_progress_at and leaves the run running between pages', async () => {
      const stamps: { pageNo: number; status: string; at: number }[] = [];
      hooks.afterPerform = async ({ runId, pageNo }) => {
        const r = await runState(runId);
        stamps.push({ pageNo, status: r.status as string, at: (r.last_progress_at as Date).getTime() });
        await new Promise((res) => setTimeout(res, 15));
      };
      const run = await runOnce(await syncOver({}, small()));
      expect(run).toMatchObject({ status: 'succeeded', pages: 3 });
      expect(stamps.map((x) => x.pageNo)).toEqual([0, 1, 2]);
      expect(stamps.every((x) => x.status === 'running')).toBe(true);
      expect(stamps[1]!.at).toBeGreaterThan(stamps[0]!.at); // page 0's commit stamped it
      expect(stamps[2]!.at).toBeGreaterThan(stamps[1]!.at);
    });

    test('a paused run whose wait ends is set back to running when its page is prepared', async () => {
      const runId = await startRun(await syncOver({}, small()));
      await adminSql(`insert into rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, $2, -100, now())`, [ws, `inflow:${conn.id}`]);
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      expect((await runState(runId)).status).toBe('paused');
      await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
      const msg = (await pageMessages(runId))[0]!;
      expect(await prepare(msg)).not.toBeNull();
      expect((await runState(runId)).status).toBe('running');
    });
  });

  describe('backoff and failures', () => {
    test('429 once from /flaky then success: the run succeeds, the page message was delivered twice (one failure)', async () => {
      const s = await syncOver({}, small('/flaky?key=k1'));
      const run = await runOnce(s);
      expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 45 });
      expect(seenPaths('/flaky').map((x) => x.query.page)).toEqual(['1', '1', '2', '3']); // page 1 fetched twice
      expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq'`)).toHaveLength(0);
    });

    test('a retryable failure waits for Retry-After (max with the backoff) and is not fetched again before that', async () => {
      const s = await syncOver({}, small('/flaky?key=k2'));
      const runId = await startRun(s);
      await drainQueue('inflow_jobs', { maxRounds: 1 }); // the 429, now due at least 1 s later
      expect(seenPaths('/flaky')).toHaveLength(1);
      const [m] = await adminSql(`select available_at > now() + interval '500 milliseconds' as later from public.queue_outbox where queue = 'inflow_jobs' and state = 'pending' and message->'payload'->>'runId' = $1`, [runId]);
      expect(m).toMatchObject({ later: true });
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      expect(seenPaths('/flaky')).toHaveLength(1); // not due yet
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded' });
    });

    test('persistent 500 → JOBS_CONFIG.maxAttempts attempts, then inflow_dlq and the run failed', async () => {
      const s = await syncOver({}, { path: '/always500' });
      const run = await runOnce(s);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/dead_letter/);
      expect(run.error).toMatch(/HTTP 500/);
      expect(seenPaths('/always500')).toHaveLength(maxAttempts);
      const dead = await adminSql(`select message from public.dead_letters where queue = 'inflow_dlq' and message->'message'->'payload'->>'runId' = $1`, [run.id]);
      expect(dead).toHaveLength(1);
      expect((dead[0]!.message as { attempts: number }).attempts).toBe(maxAttempts);
      expect(run.finishedAt).not.toBeNull();
    });

    test('a non-retryable failure (404) fails the run at once, without retries; the error is the scrubbed status line', async () => {
      const s = await syncOver({}, { path: '/missing' });
      const run = await runOnce(s);
      expect(run).toMatchObject({ status: 'failed', pages: 0 });
      expect(run.error).toMatch(/HTTP 404/);
      expect(seenPaths('/missing')).toHaveLength(1);
      expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq'`)).toHaveLength(0);
    });

    test('empty bucket: the page is re-enqueued with a delay and is not counted as an attempt', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      // 600/min refills 10 tokens a second: a deficit of 100 keeps the bucket empty for ~10 s
      await adminSql(`insert into rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, $2, -100, now())`, [ws, `inflow:${conn.id}`]);
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      expect(seen).toHaveLength(0);
      const [m] = await adminSql(`select available_at > now() as later from public.queue_outbox where queue = 'inflow_jobs' and state = 'pending' and message->>'kind' = 'inflow.page' and message->'payload'->>'runId' = $1`, [runId]);
      expect(m).toMatchObject({ later: true }); // a fresh copy
      const waiting = (await adminSql(`select status, started_at, last_progress_at from inflow_runs where id = $1`, [runId]))[0]!;
      expect(waiting.status).toBe('paused'); // page 0 started the run, then the wait paused it (Rev 7b F6)
      expect(waiting.started_at).not.toBeNull();
      expect(Date.now() - (waiting.last_progress_at as Date).getTime()).toBeLessThan(5_000); // the re-send stamped progress
      expect((await adminSql(`select status from inflow_run_pages where run_id = $1 and page_no = 0`, [runId]))[0]).toMatchObject({ status: 'pending' });
      await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', rowsInserted: 45 });
    });

    test('a source that never ends is stopped at the page cap: too_many_pages, the pages so far stay', async () => {
      const s = await syncOver({}, { pageSize: 10 }); // 25 pages of 10; the test app caps runs at 3 pages
      const run = await runOnce(s);
      expect(run).toMatchObject({ status: 'failed', pages: 3, rowsInserted: 30 });
      expect(run.error).toMatch(/^too_many_pages/);
      expect(await tableRows()).toBe(30);
    });

    test('rows_per_day exceeded mid-run: the run fails with quota_exceeded, the page that broke it is not kept, usage is unchanged by it', async () => {
      await setQuota({ rows_per_day: 30 });
      const s = await syncOver({}, small());
      const run = await runOnce(s);
      expect(run).toMatchObject({ status: 'failed', pages: 1, rowsInserted: 20 });
      expect(run.error).toMatch(/^quota_exceeded/);
      expect(await tableRows()).toBe(20);
      expect((await adminSql(`select rows from inflow_usage where workspace_id = $1`, [ws]))[0]).toMatchObject({ rows: 20 });
      expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq'`)).toHaveLength(0); // failed, not retried to death
    });
  });

  test('no transaction is open while a page is fetched (the connection secret is read outside it too)', async () => {
    // a probe upstream that looks at pg_stat_activity while the request is in flight
    let idle = -1;
    const probe = createServer((_req, res) => {
      void adminSql(`select count(*)::int n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`).then((r) => {
        idle = Number(r[0]!.n);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [], total: 0 }));
      });
    });
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    try {
      const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Probe', config: { baseUrl: `http://127.0.0.1:${(probe.address() as AddressInfo).port}`, auth: 'bearer' } }, { by: 'bob', secret: 'probe-secret-1' });
      const s = await makeSync(table.id, c.id, { params: { path: '/x', pagination: PAGINATION }, mapping: [{ source: '$.id', columnId: col.ext_id! }], upsertKeyColumnId: col.ext_id! }, { by: 'bob' });
      const run = await runOnce(s);
      expect(run.status).toBe('succeeded');
      expect(idle).toBe(0);
    } finally {
      probe.close();
    }
  });

  describe('review fixes', () => {
    const startedCount = async (): Promise<number> =>
      Number((await adminSql(`select count(*) n from inflow_runs where workspace_id = $1 and created_at >= now() - interval '1 hour' and not (status = 'failed' and started_at is null)`, [ws]))[0]!.n);
    const dueScheduled = async (s: InflowSync): Promise<string> => {
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      return s.id;
    };
    const runIdsOf = async (ids: string[]): Promise<string[]> => (await adminSql(`select id from inflow_runs where sync_id = any($1::uuid[]) order by created_at, id`, [ids])).map((r) => r.id as string);

    test('two scheduled runs created together at a limit of 1: exactly one runs, the other is refused', async () => {
      const a = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, small());
      const b = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, small());
      await setQuota({ runs_per_hour: (await startedCount()) + 1 });
      await dueScheduled(a);
      await dueScheduled(b);
      await adminSql('select private.enqueue_due_syncs()');
      const ids = await runIdsOf([a.id, b.id]);
      expect(ids).toHaveLength(2);
      const done = await Promise.all(ids.map((id) => runInflowToCompletion(id, { ignoreDelay: true })));
      expect(done.map((r) => r.status).sort()).toEqual(['failed', 'succeeded']);
      expect(done.find((r) => r.status === 'failed')!.error).toMatch(/^quota_exceeded/);
      expect(await tableRows()).toBe(45);
    });

    test('a refused scheduled run does not consume quota: once a slot is free a manual run starts', async () => {
      const a = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, small());
      await setQuota({ runs_per_hour: await startedCount() }); // no slot left
      await dueScheduled(a);
      await adminSql('select private.enqueue_due_syncs()');
      const [refusedId] = await runIdsOf([a.id]);
      const refused = await runInflowToCompletion(refusedId!, { ignoreDelay: true });
      expect(refused).toMatchObject({ status: 'failed', startedAt: null });
      expect(refused.error).toMatch(/^quota_exceeded/);
      await setQuota({ runs_per_hour: (await startedCount()) + 1 }); // the refused run must not count against this
      const b = await syncOver({}, small());
      expect((await runOnce(b)).status).toBe('succeeded');
    });

    test('empty-bucket waits interleaved with 5xx do not reset the retry budget: the run still fails after maxAttempts fetches', async () => {
      const s = await syncOver({}, { path: '/always500' });
      const runId = await startRun(s);
      const key = `inflow:${conn.id}`;
      for (let i = 0; i < maxAttempts * 3; i++) {
        await drainQueue('inflow_jobs', { maxRounds: 1, ignoreDelay: true }); // a fetch (500) or, once spent, the refusal
        if (['failed', 'succeeded', 'partial', 'cancelled'].includes((await getRun(runId)).status)) break;
        await adminSql(`insert into rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, $2, -100, now())
                        on conflict (workspace_id, bucket_key) do update set tokens = -100, updated_at = now()`, [ws, key]);
        await drainQueue('inflow_jobs', { maxRounds: 1, ignoreDelay: true }); // the wait: re-sent, not fetched
        await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
      }
      const run = await getRun(runId);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/dead_letter/);
      expect(seenPaths('/always500')).toHaveLength(maxAttempts);
    });

    test('an error a connector throws is scrubbed of the secret before it reaches runs.error, the DLQ and the log', async () => {
      const SECRET = 'leaky-secret-4242';
      const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Leaky', config: { baseUrl: base, auth: 'bearer' } }, { by: 'bob', secret: SECRET });
      const logged: string[] = [];
      const spies = (['error', 'warn', 'log'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a))));
      try {
        const s = await makeSync(table.id, c.id, { params: { path: '/items', leak: true }, mapping: [{ source: '$.id', columnId: col.ext_id! }], upsertKeyColumnId: col.ext_id! }, { by: 'bob' });
        const run = await runOnce(s);
        expect(run.status).toBe('failed');
        expect(run.error).toContain('upstream client failed');
        const dlq = JSON.stringify(await adminSql(`select message from public.dead_letters where queue = 'inflow_dlq' and message->'message'->'payload'->>'runId' = $1`, [run.id]));
        expect(dlq).toContain('upstream client failed');
        for (const text of [run.error, dlq, ...logged]) expect(String(text)).not.toContain(SECRET);
      } finally {
        spies.forEach((sp) => sp.mockRestore());
      }
    });

    describe('connection credentials with auth "connection"', () => {
      const linkParams = { path: '/auth-items', useAuth: true, pageSize: 20, pagination: { kind: 'link_header', sizeParam: 'size' } };
      const linkSync = async (c: InflowConnection, path = '/auth-items'): Promise<InflowSync> =>
        makeSync(table.id, c.id, { params: { ...linkParams, path }, mapping: [{ source: '$.id', columnId: col.ext_id! }], upsertKeyColumnId: col.ext_id! }, { by: 'bob' });

      test.each([
        ['api_key in a query parameter', { baseUrl: '', auth: 'api_key', queryParam: 'api_key' }],
        ['bearer', { baseUrl: '', auth: 'bearer' }],
      ])('%s: sent to every request of the base URL origin, never stored in a cursor, read outside any transaction', async (_name, config) => {
        const c = await makeConnection(ws, { connectorKey: 'rest', name: `Auth ${uuidv7().slice(-5)}`, config: { ...config, baseUrl: base } }, { by: 'bob', secret: AUTH_KEY });
        const run = await runOnce(await linkSync(c));
        expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 45 });
        const cursors = JSON.stringify(await adminSql(`select cursor from inflow_run_pages where run_id = $1 order by page_no`, [run.id]));
        expect(cursors).toContain('/auth-items?page=2'); // the relative next link was stored, resolved against the returned URL
        expect(cursors).not.toContain(AUTH_KEY);
        expect(cursors).not.toContain('api_key');
        if (config.auth === 'api_key') expect(seenPaths('/auth-items').every((x) => x.query.api_key === AUTH_KEY)).toBe(true);
        expect(idleDuringFetch.length).toBe(3);
        expect(idleDuringFetch.every((n) => n === 0)).toBe(true);
      });

      test('a foreign Link is not followed, and a stored URL on another origin is refused with cross_origin: the key is never sent', async () => {
        const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Foreign', config: { baseUrl: base, auth: 'bearer' } }, { by: 'bob', secret: AUTH_KEY });
        const followed = await runOnce(await linkSync(c, '/auth-foreign')); // the Link points at localhost:<port>/steal
        expect(followed).toMatchObject({ status: 'succeeded', pages: 1, rowsInserted: 20 });
        expect(seen.some((x) => x.path === '/steal')).toBe(false);
        const stolen = await makeSync(table.id, c.id, { params: { ...linkParams, foreignUrl: `http://localhost:${new URL(base).port}/steal` }, mapping: [{ source: '$.id', columnId: col.ext_id! }], upsertKeyColumnId: col.ext_id! }, { by: 'bob' });
        const run = await runOnce(stolen);
        expect(run.status).toBe('failed');
        expect(run.error).toMatch(/another origin/);
        expect(run.error).not.toContain(AUTH_KEY);
        expect(seen.some((x) => x.path === '/steal')).toBe(false);
      });
    });
  });


  // Task 9: finish (cursor, delete policy, events), dead letters and alerts
  describe('finish', () => {
    const P = { pageSize: 20 };
    const keyCol = (): string => meta.columnsByKey.get('ext_id')!.physicalName;
    const archivedKeys = async (): Promise<string[]> =>
      (await adminSql(`select ${keyCol()} k from ${meta.schema}.${meta.physicalName} where archived_at is not null`)).map((r) => String(r.k)).sort((a, b) => Number(a) - Number(b));
    const liveKeys = async (): Promise<string[]> =>
      (await adminSql(`select ${keyCol()} k from ${meta.schema}.${meta.physicalName} where archived_at is null`)).map((r) => String(r.k)).sort((a, b) => Number(a) - Number(b));
    const cursorOf = async (s: InflowSync): Promise<string | null> => (await adminSql(`select cursor_value from inflow_syncs where id = $1`, [s.id]))[0]!.cursor_value as string | null;
    const fullSync = (onDelete: 'keep' | 'mark' | 'delete', path = '/gone'): Promise<InflowSync> => syncOver({ onDelete, mode: 'full' }, { ...P, path });
    const incSync = (): Promise<InflowSync> => syncOver({ mode: 'incremental', cursorField: 'updated_at' }, { ...P, path: '/inc' });
    const maintenanceMessages = async (): Promise<QueueMessage[]> => (await readQueue('wb_maintenance')).filter((m) => m.kind === 'purge_rows');
    const finishMessage = (s: InflowSync, runId: string): Promise<unknown> =>
      adminSql(`select private.queue_send('inflow_jobs', $1::jsonb)`, [JSON.stringify({ workspaceId: ws, kind: 'inflow.finish', jobId: '', idempotencyKey: `${runId}:finish:manual`, depth: 0, rootRunId: null, payload: { syncId: s.id, runId } })]);

    test('incremental: cursor_value becomes the max cursorField after a clean run; next run sends it', async () => {
      const s = await incSync();
      const r1 = await runOnce(s);
      expect(r1).toMatchObject({ status: 'succeeded', rowsInserted: 45, cursorBefore: null, cursorAfter: '2026-09-01T00:44:00Z' });
      expect(await cursorOf(s)).toBe('2026-09-01T00:44:00Z');
      extraItems = 2;
      seen = [];
      const r2 = await runOnce(s);
      expect(r2).toMatchObject({ status: 'succeeded', rowsInserted: 2, cursorBefore: '2026-09-01T00:44:00Z', cursorAfter: '2026-09-01T00:46:00Z' });
      expect(seenPaths('/inc')[0]!.query).toMatchObject({ since: '2026-09-01T00:44:00Z' });
      expect(await cursorOf(s)).toBe('2026-09-01T00:46:00Z');
    });

    test('cursor does not advance after a partial run', async () => {
      const s = await incSync();
      await runOnce(s);
      extraItems = 3; // ids 46..48
      badId = 47;
      const r2 = await runOnce(s);
      expect(r2).toMatchObject({ status: 'partial', rowsInserted: 2, rowsFailed: 1 });
      expect(await cursorOf(s)).toBe('2026-09-01T00:44:00Z'); // unchanged: the next run pulls 46..48 again
      badId = null;
      seen = [];
      const r3 = await runOnce(s);
      expect(seenPaths('/inc')[0]!.query).toMatchObject({ since: '2026-09-01T00:44:00Z' });
      expect(r3).toMatchObject({ status: 'succeeded', rowsInserted: 1, rowsUnchanged: 2, cursorAfter: '2026-09-01T00:47:00Z' });
    });

    test('PATCH of what a run depends on is refused while a run is active (409 sync_running); name edits are allowed; nothing is purged', async () => {
      const s = await fullSync('keep');
      await runOnce(s);
      goneIds = [3, 4];
      const runId = await startRun(s);
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      const patch = (body: Record<string, unknown>) => as('bob').patch(`/v1/inflow/syncs/${s.id}`).send(body);
      for (const body of [{ onDelete: 'delete' }, { mode: 'incremental', cursorField: 'updated_at' }, { params: { path: '/items' } }, { resetCursor: true }, { filters: { '==': [1, 1] } }]) {
        const r = await patch(body);
        expect([body, r.status, r.body.code]).toEqual([body, 409, 'sync_running']);
      }
      expect((await patch({ name: 'renamed while running' })).status).toBe(200);
      await runInflowToCompletion(runId, { ignoreDelay: true });
      expect(await maintenanceMessages()).toEqual([]);
      expect(await tableRows()).toBe(45);
      expect((await patch({ onDelete: 'delete' })).status).toBe(200); // over: allowed
    });

    test('a row a user archived stays put under full + delete (only live rows are candidates)', async () => {
      const s = await fullSync('delete');
      await runOnce(s);
      await adminSql(`update ${meta.schema}.${meta.physicalName} set archived_at = now() where ${keyCol()} = '3'`);
      goneIds = [3, 4];
      await runOnce(s);
      const msgs = await maintenanceMessages();
      expect(msgs).toHaveLength(1);
      expect((msgs[0]!.payload as { rowIds: string[] }).rowIds).toHaveLength(1); // row 4 only
      await drainQueue('wb_maintenance');
      expect(await archivedKeys()).toEqual(['3']);
      expect(await tableRows()).toBe(44);
    });

    test('an empty source under full + mark archives every owned row (the plan; whether an empty response should be a guard is an open product question)', async () => {
      const s = await fullSync('mark');
      await runOnce(s);
      emptySource = true;
      const r2 = await runOnce(s);
      expect(r2).toMatchObject({ status: 'succeeded', rowsInserted: 0, rowsUnchanged: 0 });
      expect(await archivedKeys()).toHaveLength(45);
    });

    test('the delete policy is skipped when the target table is archived', async () => {
      const s = await fullSync('mark');
      await runOnce(s);
      goneIds = [3];
      await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [table.id]);
      try {
        const r2 = await runOnce(s);
        expect(r2.status).toBe('succeeded');
        expect(await archivedKeys()).toEqual([]);
      } finally {
        await adminSql(`update public.data_tables set archived_at = null where id = $1`, [table.id]);
      }
    });

    test('a full sync leaves its cursor_value alone', async () => {
      const s = await fullSync('keep');
      await runOnce(s);
      expect(await cursorOf(s)).toBeNull();
    });

    test('full + keep: rows missing from the source stay untouched', async () => {
      const s = await fullSync('keep');
      await runOnce(s);
      goneIds = [3, 4];
      await runOnce(s);
      expect(await archivedKeys()).toEqual([]);
      expect(await tableRows()).toBe(45);
    });

    test('full + mark: rows missing from the source are archived after the final page; they return (as updated) when the source has them again', async () => {
      const s = await fullSync('mark');
      await runOnce(s);
      goneIds = [3, 4];
      const r2 = await runOnce(s);
      expect(r2).toMatchObject({ status: 'succeeded', rowsUnchanged: 43 });
      expect(await archivedKeys()).toEqual(['3', '4']);
      expect((await eventsOf('inflow.run.succeeded')).at(-1)!.message.payload).toMatchObject({ counts: { archived: 2, deleted: 0 } });
      goneIds = [];
      const r3 = await runOnce(s);
      expect(r3).toMatchObject({ status: 'succeeded', rowsUpdated: 2 }); // restored rows count as updated
      expect(await archivedKeys()).toEqual([]);
    });

    test('full + mark: archiving is written as origin inflow and raises row.archived for the run', async () => {
      await addSubscriber();
      const s = await fullSync('mark');
      await runOnce(s);
      goneIds = [3];
      const r2 = await runOnce(s);
      const archived = await eventsOf('row.archived');
      expect(archived).toHaveLength(1);
      expect(archived[0]!.message.payload).toMatchObject({ origin: 'inflow', syncRunId: r2.id });
      // nothing of Inflow's own writes is queued for Inflow again
      expect((await readQueue('inflow_jobs')).filter((m) => m.kind === 'inflow.page' && (m.payload as { runId: string }).runId === r2.id)).toEqual([]);
    });

    test('full + delete: missing rows are hard-deleted via purge_rows', async () => {
      const s = await fullSync('delete');
      await runOnce(s);
      goneIds = [3, 4];
      const r2 = await runOnce(s);
      expect(r2.status).toBe('succeeded');
      const msgs = await maintenanceMessages();
      expect(msgs).toHaveLength(1);
      expect((msgs[0]!.payload as { rowIds: string[] }).rowIds).toHaveLength(2);
      expect(await tableRows()).toBe(45); // purge_rows runs after the finish commit
      expect(await archivedKeys()).toEqual(['3', '4']); // but the rows are hidden at once
      expect((msgs[0]!.payload as { rowIds: string[] }).rowIds.sort()).toEqual((await adminSql(`select id from ${meta.schema}.${meta.physicalName} where archived_at is not null`)).map((r) => r.id as string).sort());
      await drainQueue('wb_maintenance');
      expect(await liveKeys()).toHaveLength(43);
      expect(await tableRows()).toBe(43);
      expect((await eventsOf('inflow.run.succeeded')).at(-1)!.message.payload).toMatchObject({ counts: { deleted: 2, archived: 0 } });
    });

    test('full mode deletes nothing when the run is partial, failed, cancelled or paused', async () => {
      for (const policy of ['mark', 'delete'] as const) {
        const s = await fullSync(policy);
        await runOnce(s);
        goneIds = [3, 4];
        const before = await tableRows();
        // partial: one bad row
        badId = 7;
        expect((await runOnce(s)).status).toBe('partial');
        badId = null;
        // failed: the source stops answering from page 2 on
        failFromPage = 2;
        expect((await runOnce(s)).status).toBe('failed');
        failFromPage = null;
        // cancelled after page 1, with a stray finish message afterwards
        const runId = await startRun(s);
        await drainQueue('inflow_jobs', { maxRounds: 1 });
        await runs.cancel(ctxOf('bob'), runId);
        await finishMessage(s, runId);
        expect((await runInflowToCompletion(runId, { ignoreDelay: true })).status).toBe('cancelled');
        await drainQueue('inflow_jobs', { ignoreDelay: true });
        // paused: a finish that reaches a run that is paused applies nothing
        const paused = await startRun(s);
        await drainQueue('inflow_jobs', { maxRounds: 1 });
        await adminSql(`update inflow_runs set status = 'paused' where id = $1`, [paused]);
        await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`); // no page may wake the run: only a finish reaches it
        await finishMessage(s, paused);
        await drainQueue('inflow_jobs', { ignoreDelay: true, maxRounds: 1 });
        expect(await archivedKeys()).toEqual([]);
        expect(await maintenanceMessages()).toEqual([]);
        expect(await tableRows()).toBe(before);
        await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
        await adminSql(`update inflow_runs set status = 'cancelled' where status in ('paused', 'running', 'queued') and sync_id = $1`, [s.id]);
        goneIds = [];
      }
    });

    test('full mode never touches rows it does not own (UI rows, other syncs)', async () => {
      const a = await fullSync('mark');
      const other = await fullSync('mark', '/items'); // another sync of the same table: it owns rows 5 and 6 below
      const ui = await as('bob').post(`/v1/tables/${table.id}/rows`).send({ values: { ext_id: 'ui-1', name: 'made in the UI', amount: 1 } });
      expect(ui.status).toBe(201);
      await runOnce(a);
      // rows another sync owns: take two of A's rows and hand them to the other sync
      await adminSql(`update ${meta.schema}.${meta.physicalName} set _source_id = $1 where ${keyCol()} in ('5', '6')`, [other.id]);
      goneIds = [3, 5, 6];
      await runOnce(a);
      expect(await archivedKeys()).toEqual(['3']); // not ui-1, not the other sync's 5 and 6
      expect(await liveKeys()).toEqual(expect.arrayContaining(['5', '6']));
      expect((await adminSql(`select 1 from ${meta.schema}.${meta.physicalName} where ${keyCol()} = 'ui-1' and archived_at is null`))).toHaveLength(1);
    });

    test('a second run over unchanged rows succeeds and archives nothing', async () => {
      const s = await fullSync('mark');
      await runOnce(s);
      expect(await runOnce(s)).toMatchObject({ status: 'succeeded', rowsUnchanged: 45, rowsInserted: 0 });
      expect(await archivedKeys()).toEqual([]);
    });

    test('run.succeeded is enqueued once with counts; realtime is told; a redelivered finish does nothing more', async () => {
      const emitted = captureRealtime(t.app);
      const s = await fullSync('keep');
      const run = await runOnce(s);
      const ev = await eventsOf('inflow.run.succeeded');
      expect(ev).toHaveLength(1);
      expect(ev[0]!.message).toMatchObject({ idempotencyKey: `inflow.run.succeeded:${run.id}`, payload: { syncId: s.id, runId: run.id, tableId: table.id, counts: { pages: 3, inserted: 45, updated: 0, unchanged: 0, failed: 0 } } });
      expect(emitted.filter((e) => e.event === 'inflow_run_changed' && e.payload.run_id === run.id).length).toBeGreaterThan(0);
      await finishMessage(s, run.id);
      await drainQueue('inflow_jobs', { ignoreDelay: true });
      expect(await eventsOf('inflow.run.succeeded')).toHaveLength(1);
      expect(await adminSql(`select 1 from public.notifications where kind = 'inflow' and workspace_id = $1`, [ws])).toHaveLength(0); // a clean run alerts nobody
    });

    test('a partial run: inflow.run.partial event, and manage_inflow holders are alerted with a link to the run', async () => {
      const s = await fullSync('keep');
      await runOnce(s);
      badId = 2;
      await adminSql(`update ${meta.schema}.${meta.physicalName} set ${meta.columnsByKey.get('name')!.physicalName} = 'changed' where ${keyCol()} = '2'`);
      const run = await runOnce(s);
      expect(run.status).toBe('partial');
      expect(await eventsOf('inflow.run.partial')).toHaveLength(1);
      const n = await adminSql(`select user_id, title, link, table_id, read_at from notifications where kind = 'inflow' and workspace_id = $1 order by user_id`, [ws]);
      expect(n.map((x) => x.user_id).sort()).toEqual([SEED.users.alice, SEED.users.bob].sort());
      expect(n[0]).toMatchObject({ link: `/w/${ws}/tables/${table.id}?tab=inflow&run=${run.id}`, table_id: table.id, read_at: null });
    });

    test('quota_exceeded fails the run: inflow.run.failed event and an alert', async () => {
      await setQuota({ rows_per_day: 30 });
      const s = await fullSync('mark');
      const run = await runOnce(s);
      expect(run.status).toBe('failed');
      expect(await eventsOf('inflow.run.failed')).toHaveLength(1);
      expect(await adminSql(`select 1 from notifications where kind = 'inflow' and workspace_id = $1`, [ws])).toHaveLength(2);
    });
  });

  describe('dead letters and alerts', () => {
    const dlqCount = async (runId: string): Promise<number> => (await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq' and message->'message'->'payload'->>'runId' = $1`, [runId])).length;
    const alertedUsers = async (): Promise<string[]> => (await adminSql(`select user_id from notifications where kind = 'inflow' and workspace_id = $1`, [ws])).map((x) => x.user_id as string).sort();

    test('a page dead after JOBS_CONFIG.maxAttempts attempts lands in inflow_dlq; run failed with the scrubbed error; manage_inflow holders notified', async () => {
      const s = await syncOver({}, { path: '/always500' });
      const run = await runOnce(s);
      const dead = await adminSql(`select (message->>'attempts')::int n from public.dead_letters where queue = 'inflow_dlq' and message->'message'->'payload'->>'runId' = $1`, [run.id]);
      expect(dead[0]!.n).toBe(maxAttempts);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/^dead_letter/);
      expect(await dlqCount(run.id)).toBe(1);
      expect(await alertedUsers()).toEqual([SEED.users.alice, SEED.users.bob].sort());
      const ev = await eventsOf('inflow.run.failed');
      expect(ev).toHaveLength(1);
      expect(ev[0]!.message.payload).toMatchObject({ syncId: s.id, runId: run.id, tableId: table.id, counts: { pages: 0 } });
      const link = (await adminSql(`select link, title, body from notifications where kind = 'inflow' and workspace_id = $1 limit 1`, [ws]))[0]!;
      expect(link.link).toBe(`/w/${ws}/tables/${table.id}?tab=inflow&run=${run.id}`);
      expect(link.body).toContain('(dead_letter)');
      expect(link.body).not.toContain('HTTP 500'); // the error code only, no upstream text
      expect((await adminSql(`select run_id from notifications where kind = 'inflow' and workspace_id = $1`, [ws])).every((r) => r.run_id === null)).toBe(true); // run_id is a FK to workflow_runs

    });

    test('a member without manage_inflow is not alerted; a suspended admin is not either', async () => {
      const runId = await startRun(await syncOver({}, { path: '/missing' }));
      await adminSql(`update workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob]);
      try {
        await runInflowToCompletion(runId, { ignoreDelay: true });
        expect(await alertedUsers()).toEqual([SEED.users.alice]); // carol is a plain member
      } finally {
        await adminSql(`update workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob]);
      }
    });

    test('a custom role holding manage_inflow (role_keys) is alerted', async () => {
      await adminSql(`insert into workspace_roles (workspace_id, key, name, permissions) values ($1, 'inflow_ops', 'Inflow ops', array['manage_inflow'])`, [ws]);
      await adminSql(`update workspace_members set role_keys = array['inflow_ops'] where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
      try {
        await runOnce(await syncOver({}, { path: '/missing' }));
        expect(await alertedUsers()).toEqual([SEED.users.alice, SEED.users.bob, SEED.users.carol].sort());
      } finally {
        await adminSql(`update workspace_members set role_keys = '{}' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
        await adminSql(`delete from workspace_roles where workspace_id = $1 and key = 'inflow_ops'`, [ws]);
      }
    });

    test('runEnded is idempotent: a second call alerts nobody again', async () => {
      const run = await runOnce(await syncOver({}, { path: '/missing' }));
      expect(await alertedUsers()).toHaveLength(2);
      const alerts = t.app.get(InflowAlerts);
      await db.withWorker(ws, 'test-again', (tx) => alerts.runEnded(tx, ws, run.id, 'failed', {}));
      expect(await alertedUsers()).toEqual([SEED.users.alice, SEED.users.bob].sort());
    });

    test('a dead scheduled run still leaves next_run_at set', async () => {
      const s = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, { path: '/always500' });
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql('select private.enqueue_due_syncs()');
      expect((await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at).toBeNull(); // cleared when the run was inserted
      const runId = (await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0]!.id as string;
      const run = await runInflowToCompletion(runId, { ignoreDelay: true });
      expect(run.status).toBe('failed');
      expect(await dlqCount(runId)).toBe(1);
      const next = (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at as Date;
      expect(next.getTime()).toBeGreaterThan(Date.now());
    });

    test('a dead inflow.finish fails its run once (onDead is idempotent): one event, one alert per holder', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      await drainQueue('inflow_jobs', { maxRounds: 1 }); // page 1: the run is running
      const finishWorker = t.app.get(InflowFinishWorker);
      const msg = { workspaceId: ws, payload: { syncId: s.id, runId } };
      for (let i = 0; i < 2; i++) await db.withWorker(ws, 'test-dead', (tx) => finishWorker.onDead(msg, 'boom: something broke', jctx(tx)));
      const run = await getRun(runId);
      expect(run).toMatchObject({ status: 'failed', error: 'dead_letter: boom: something broke' });
      expect(await eventsOf('inflow.run.failed')).toHaveLength(1);
      expect(await alertedUsers()).toEqual([SEED.users.alice, SEED.users.bob].sort());
      await runInflowToCompletion(runId, { ignoreDelay: true }); // the remaining page messages are acked without fetching
      expect(await getRun(runId)).toMatchObject({ status: 'failed' });
    });
  });

  // Task 11b (Rev 7 H9; Rev 7b F6): the reaper for stale runs. A run is reaped when it has shown no progress for 15 min
  // and no inflow_jobs message for it is left. Assertions are on the target run, never on reap()'s global result.
  describe('reaper', () => {
    const reap = (): Promise<unknown> => adminSql(`select private.reap_stale_inflow_runs() n`);
    const setDepth = async (depth: number): Promise<void> => {
      await pauseWorkspace(t.app, ws, depth > 0);
    };
    const dropMessages = (runId: string) => adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs' and message->'payload'->>'runId' = $1`, [runId]);
    /** Time passes for the run: nothing has happened for `minutesAgo` minutes (status is left as it is). */
    const age = (runId: string, minutesAgo: number) =>
      adminSql(
        `update inflow_runs set created_at = now() - make_interval(mins => $2), started_at = case when started_at is null then null else now() - make_interval(mins => $2) end,
                last_progress_at = case when last_progress_at is null then null else now() - make_interval(mins => $2) end where id = $1`,
        [runId, minutesAgo],
      );
    /** The worker died with the run running: its messages are gone and it has been silent for `minutesAgo` minutes. */
    const simulateCrash = async (runId: string, minutesAgo: number): Promise<void> => {
      await dropMessages(runId);
      await adminSql(`update inflow_runs set status = 'running', started_at = now(), last_progress_at = now() where id = $1`, [runId]);
      await age(runId, minutesAgo);
    };
    const alerted = async (): Promise<string[]> => (await adminSql(`select user_id from notifications where kind = 'inflow' and workspace_id = $1`, [ws])).map((x) => x.user_id as string).sort();
    const reapedMessages = async (runId: string): Promise<number> => (await adminSql(`select 1 from public.queue_outbox where queue = 'inflow_jobs' and state in ('pending', 'dispatched') and message->>'kind' = 'inflow.reaped' and message->'payload'->>'runId' = $1`, [runId])).length;
    const nextRun = async (syncId: string): Promise<Date | null> => (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [syncId]))[0]!.next_run_at as Date | null;

    beforeEach(async () => {
      await adminSql(`delete from notifications where kind = 'inflow' and workspace_id = $1`, [ws]);
      await adminSql(`delete from public.queue_outbox where queue = 'wb_events' and message->>'kind' like 'inflow.run.%'`);
    });
    afterEach(() => setDepth(0));

    test('a crashed run no longer blocks the schedule', async () => {
      const s = await syncOver({ trigger: 'schedule', scheduleCron: '0 * * * *' }, small());
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql(`select private.enqueue_due_syncs()`);
      const runId = (await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0]!.id as string;
      await simulateCrash(runId, 20);
      expect(await nextRun(s.id)).toBeNull();
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql(`select private.enqueue_due_syncs()`);
      expect((await adminSql(`select 1 from inflow_runs where sync_id = $1`, [s.id]))).toHaveLength(1); // blocked: an active run exists
      await adminSql(`update inflow_syncs set next_run_at = null where id = $1`, [s.id]); // as after the start
      await reap();
      expect(await reapedMessages(runId)).toBe(1);
      await drainQueue('inflow_jobs');
      expect((await nextRun(s.id))!.getTime()).toBeGreaterThan(Date.now());
      expect(await getRun(runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^stale_run/) });
      await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
      await adminSql(`select private.enqueue_due_syncs()`);
      const again = (await adminSql(`select id from inflow_runs where sync_id = $1 and status = 'queued'`, [s.id]))[0]!.id as string; // the schedule runs again
      expect(await runInflowToCompletion(again, { ignoreDelay: true })).toMatchObject({ status: 'succeeded' });
    });

    test('the reaped run notifies manage_inflow holders and emits inflow.run.failed (one idempotency key)', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      await simulateCrash(runId, 20);
      await reap();
      await drainQueue('inflow_jobs');
      expect(await alerted()).toEqual([SEED.users.alice, SEED.users.bob].sort());
      const ev = (await eventsOf('inflow.run.failed')).filter((e) => (e.message.payload as { runId: string }).runId === runId);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.message.payload).toMatchObject({ syncId: s.id, runId, tableId: table.id });
      // redelivery of inflow.reaped: one idempotency key (subscribers dedupe on it, event_deliveries H10), one notification per holder
      const w = t.app.get(InflowReapedWorker);
      for (let i = 0; i < 2; i++) await db.withWorker(ws, 'test-reaped-again', (tx) => w.handle({ workspaceId: ws, payload: { syncId: s.id, runId } }, jctx(tx)));
      const keys = (await eventsOf('inflow.run.failed')).filter((e) => (e.message.payload as { runId: string }).runId === runId).map((e) => e.message.idempotencyKey);
      expect(new Set(keys)).toEqual(new Set([`inflow.run.failed:${runId}`]));
      expect(await alerted()).toEqual([SEED.users.alice, SEED.users.bob].sort());
    });

    test('inflow.reaped for a run that is not stale-failed is acked and does nothing', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      const w = t.app.get(InflowReapedWorker);
      const out = await db.withWorker(ws, 'test-reaped-live', (tx) => w.handle({ workspaceId: ws, payload: { syncId: s.id, runId } }, jctx(tx)));
      expect(out).toEqual({ ignored: true });
      expect((await getRun(runId)).status).toBe('queued');
      expect((await eventsOf('inflow.run.failed')).filter((e) => (e.message.payload as { runId: string }).runId === runId)).toHaveLength(0);
      await runInflowToCompletion(runId, { ignoreDelay: true });
    });

    test('a late page message for a reaped run is acked without fetching', async () => {
      const s = await syncOver({}, small());
      const runId = await startRun(s);
      await simulateCrash(runId, 20); // messages gone: the run is reaped
      await reap();
      expect(await getRun(runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^stale_run/) });
      // a page message that was in flight on a dead worker turns up afterwards
      await adminSql(
        `select private.queue_send('inflow_jobs', jsonb_build_object('workspaceId', $1::text, 'kind', 'inflow.page', 'jobId', '', 'idempotencyKey', $2::text || ':page:1', 'depth', 0, 'rootRunId', null,
           'payload', jsonb_build_object('syncId', $3::text, 'runId', $2::text, 'pageNo', 1)))`,
        [ws, runId, s.id],
      );
      seen = [];
      await drainQueue('inflow_jobs', { ignoreDelay: true });
      expect(seen).toHaveLength(0);
      expect(await getRun(runId)).toMatchObject({ status: 'failed' });
      expect((await adminSql(`select 1 from public.queue_outbox where queue = 'inflow_jobs' and state in ('pending', 'dispatched') and message->'payload'->>'runId' = $1 and message->>'kind' = 'inflow.page'`, [runId]))).toHaveLength(0); // acked
    });

    test('wb_housekeeping() reaps through N', async () => {
      const runId = await startRun(await syncOver({}, small()));
      await simulateCrash(runId, 20);
      await adminSql(`select private.wb_housekeeping()`);
      expect(await getRun(runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^stale_run/) });
      await drainQueue('inflow_jobs');
    });

    test('a run whose next page message is delayed 1 h is not reaped even with last_progress_at 30 min old; it completes', async () => {
      const runId = await startRun(await syncOver({}, small()));
      await drainQueue('inflow_jobs', { maxRounds: 1 }); // page 0 committed: page 1 queued
      await adminSql(`update public.queue_outbox set available_at = now() + interval '1 hour' where queue = 'inflow_jobs' and state = 'pending' and message->'payload'->>'runId' = $1`, [runId]); // RetryLaterError: Retry-After 1 h
      await age(runId, 30);
      await reap();
      expect(await getRun(runId)).toMatchObject({ status: 'running' });
      expect(await reapedMessages(runId)).toBe(0);
      await adminSql(`update public.queue_outbox set available_at = now() where queue = 'inflow_jobs' and state = 'pending' and message->'payload'->>'runId' = $1`, [runId]);
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded' });
    });

    test('a running run and a queued run with no message left and no progress for 15 min are reaped (lost message)', async () => {
      const running = await startRun(await syncOver({}, small()));
      await simulateCrash(running, 20);
      const queued = await startRun(await syncOver({}, small()));
      await dropMessages(queued);
      await age(queued, 20); // queued, never started: clocked by created_at
      const fresh = await startRun(await syncOver({}, small()));
      await dropMessages(fresh); // message lost just now: too early to tell
      await reap();
      for (const id of [running, queued]) expect(await getRun(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^stale_run/) });
      expect((await getRun(fresh)).status).toBe('queued');
      expect(await adminSql(`select 1 from inflow_runs where id = any($1::uuid[]) and error like 'stale_run%'`, [[running, queued, fresh]])).toHaveLength(2);
      await drainQueue('inflow_jobs');
      await adminSql(`update inflow_runs set status = 'cancelled', finished_at = now() where id = $1`, [fresh]);
    });

    test('Rev 7b F6: a run paused by capacity for 20 min is not reaped, then completes', async () => {
      const pause = (t.app.get(JOBS_CONFIG) as JobsConfig).queueDepthPause;
      await setDepth(pause + 1);
      const runId = await startRun(await syncOver({}, small()));
      for (let i = 0; i < 40; i++) {
        await drainQueue('inflow_jobs', { maxRounds: 1, ignoreDelay: true });
        // 30 simulated seconds pass between pause re-sends
        await adminSql(`update inflow_runs set created_at = created_at - interval '30 seconds', started_at = started_at - interval '30 seconds', last_progress_at = last_progress_at - interval '30 seconds' where id = $1`, [runId]);
      }
      expect((await adminSql(`select started_at < now() - interval '19 minutes' old from inflow_runs where id = $1`, [runId]))[0]!.old).toBe(true);
      await reap();
      expect(await getRun(runId)).toMatchObject({ status: 'paused' });
      await setDepth(0);
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded' });
    });
  });

  // -- helpers used above that need the workspace
  function ctxOf(user: 'bob'): TenantContext {
    return { workspaceId: ws, actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} }, requestId: `req-${user}` };
  }
  async function pageMessagesOf(syncId: string): Promise<QueueMessage[]> {
    return (await readQueue('inflow_jobs')).filter((m) => m.kind === 'inflow.page' && (m.payload as { syncId: string }).syncId === syncId);
  }
});

// Track E Task 11: run history, detail, cancel and the scheduled trigger, on the real RestConnector against the mock.
describe('[inflow] run history', () => {
  jest.setTimeout(120_000);
  const SECRET = 'inflow-secret-1234';
  const PAGINATION = { kind: 'page', param: 'page', sizeParam: 'size' };
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let table: TableDTO;
  let conn: InflowConnection;
  let meta: TableMeta;
  const col: Record<string, string> = {};

  const mockSync = (over: Partial<Parameters<typeof makeSync>[2]> = {}, params: Record<string, unknown> = {}): Promise<InflowSync> =>
    makeSync(
      table.id,
      conn.id,
      {
        name: `H ${uuidv7().slice(-6)}`,
        params: { path: '/items', recordPath: '$.data', pagination: PAGINATION, pageSize: 20, ...params },
        mapping: [
          { source: '$.id', columnId: col.ext_id! },
          { source: '$.name', columnId: col.name! },
          { source: '$.amount', columnId: col.amount! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  const start = async (s: InflowSync): Promise<string> => ((await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201)).body as { id: string }).id;
  const runOnce = async (s: InflowSync) => runInflowToCompletion(await start(s), { ignoreDelay: true });

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'history_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = await makeConnection(ws, { connectorKey: 'rest', name: 'Mock', config: { baseUrl: `${mocks.url}/inflow`, auth: 'bearer' } }, { by: 'bob', secret: SECRET });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/inflow/_admin/reset?count=45`, { method: 'POST' });
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`);
    await adminSql(`delete from public.inflow_syncs where workspace_id = $1`, [ws]);
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 120 where workspace_id = $1`, [ws]);
  });

  test('[inflow] runs listed newest first with counts; paged by before', async () => {
    const s = await mockSync();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await runOnce(s)).id);
    const all = (await as('bob').get(`/v1/inflow/syncs/${s.id}/runs`).expect(200)).body as { items: { id: string; status: string; rowsInserted: number; rowsUnchanged: number }[]; nextCursor: string | null };
    expect(all.items.map((r) => r.id)).toEqual([...ids].reverse());
    expect(all.nextCursor).toBeNull();
    expect(all.items[2]).toMatchObject({ status: 'succeeded', rowsInserted: 45 });
    expect(all.items[0]).toMatchObject({ rowsInserted: 0, rowsUnchanged: 45 });
    const p1 = (await as('bob').get(`/v1/inflow/syncs/${s.id}/runs?limit=2`).expect(200)).body as typeof all;
    expect(p1.items.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = (await as('bob').get(`/v1/inflow/syncs/${s.id}/runs?limit=2&before=${encodeURIComponent(p1.nextCursor!)}`).expect(200)).body as typeof all;
    expect(p2.items.map((r) => r.id)).toEqual([ids[0]]);
    expect(p2.nextCursor).toBeNull();
    expect((await as('bob').get(`/v1/inflow/syncs/${s.id}/runs?before=garbage`)).status).toBe(400);
    expect((await as('bob').get(`/v1/inflow/syncs/${s.id}/runs?limit=201`)).status).toBe(422);
  });

  test('[inflow] detail includes errors with reason and sample', async () => {
    const s = await mockSync({}, { query: { bad: '3' } });
    const run = await runOnce(s);
    expect(run).toMatchObject({ status: 'partial', rowsFailed: 1 });
    const d = (await as('bob').get(`/v1/inflow/runs/${run.id}`).expect(200)).body as { run: { id: string; rowsFailed: number }; errors: { runId: string; rowRef: string | null; reason: string; sample: unknown }[] };
    expect(d.run).toMatchObject({ id: run.id, rowsFailed: 1 });
    expect(d.errors).toHaveLength(1);
    expect(d.errors[0]).toMatchObject({ runId: run.id, rowRef: '3' });
    expect(d.errors[0]!.reason).toEqual(expect.any(String));
    expect(d.errors[0]!.reason.length).toBeGreaterThan(0);
    expect(d.errors[0]!.sample).toMatchObject({ id: 3, amount: 'oops' });
    expect(JSON.stringify(d)).not.toContain(SECRET);
  });

  test('[inflow] detail hides error samples (and a hidden key) from a caller with hidden columns; the owner is unaffected', async () => {
    const tb = await makeTable(ws, 'alice', `hid_${uuidv7().slice(-6)}`, [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    const c = Object.fromEntries(tb.columns.map((x) => [x.key, x.id])) as Record<string, string>;
    const s = await makeSync(
      tb.id,
      conn.id,
      {
        name: `Hid ${uuidv7().slice(-6)}`,
        params: { path: '/items', recordPath: '$.data', pagination: PAGINATION, pageSize: 20, query: { bad: '3' } },
        mapping: [
          { source: '$.id', columnId: c.ext_id! },
          { source: '$.name', columnId: c.name! },
          { source: '$.amount', columnId: c.amount! },
        ],
        upsertKeyColumnId: c.ext_id!,
      },
      { by: 'bob' },
    );
    const run = await runOnce(s);
    expect(run).toMatchObject({ rowsFailed: 1 });
    type Detail = { errors: { rowRef: string | null; sample: unknown }[] };
    const get = async (u: 'alice' | 'bob'): Promise<Detail> => (await as(u).get(`/v1/inflow/runs/${run.id}`).expect(200)).body as Detail;
    // nothing hidden: both see the sample
    expect((await get('bob')).errors[0]!.sample).toMatchObject({ id: 3, amount: 'oops' });
    await setColumnLevel(ws, tb.id, 'name', 'admin', 'hidden');
    const hidden = await get('bob');
    expect(hidden.errors[0]).toMatchObject({ rowRef: '3', sample: null }); // a visible key stays, the sample goes
    expect(JSON.stringify(hidden)).not.toContain('oops');
    expect((await get('alice')).errors[0]!.sample).toMatchObject({ id: 3, amount: 'oops' });
    // the key column hidden too: the rowRef is a hidden value
    await setColumnLevel(ws, tb.id, 'ext_id', 'admin', 'hidden');
    expect((await get('bob')).errors[0]).toMatchObject({ rowRef: null, sample: null });
    expect((await get('alice')).errors[0]).toMatchObject({ rowRef: '3' });
  });

  test('[inflow] detail returns the oldest 1000 errors in id order and never a secret', async () => {
    const s = await mockSync();
    const run = await runOnce(s);
    await adminSql(
      `insert into public.inflow_run_errors (workspace_id, id, run_id, row_ref, reason, sample)
       select $1, ('00000000-0000-7000-8000-' || lpad(g::text, 12, '0'))::uuid, $2, to_jsonb(g::text), 'bad value', jsonb_build_object('n', g)
         from generate_series(1, 1005) g`,
      [ws, run.id],
    );
    const d = (await as('bob').get(`/v1/inflow/runs/${run.id}`).expect(200)).body as { errors: { rowRef: string }[] };
    expect(d.errors).toHaveLength(1000);
    expect(d.errors[0]!.rowRef).toBe('1');
    expect(d.errors[999]!.rowRef).toBe('1000');
    expect(JSON.stringify(d)).not.toMatch(/secret_id|vault|inflow-secret/i);
  });

  const fetchesOf = async (): Promise<number> => (await mocks.requests()).length;

  test('[inflow] cancel a running run → cancelled; cancelling again → 409 run_not_running', async () => {
    const s = await mockSync();
    const runId = await start(s);
    await drainQueue('inflow_jobs', { maxRounds: 1 }); // page 1 committed: the run is running
    expect((await getRun(runId)).status).toBe('running');
    const c = await as('bob').post(`/v1/inflow/runs/${runId}/cancel`).expect(201);
    expect(c.body).toMatchObject({ id: runId, status: 'cancelled' });
    expect(c.body.finishedAt).toEqual(expect.any(String));
    const again = await as('bob').post(`/v1/inflow/runs/${runId}/cancel`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'run_not_running' });
    const before = { pages: (await getRun(runId)).pages, fetches: await fetchesOf() };
    expect((await runInflowToCompletion(runId, { ignoreDelay: true })).status).toBe('cancelled'); // queued pages are acked without work
    expect({ pages: (await getRun(runId)).pages, fetches: await fetchesOf() }).toEqual(before);
  });

  test('[inflow] cancel a queued run and a paused run', async () => {
    const q = await start(await mockSync());
    const fetches = await fetchesOf();
    await as('bob').post(`/v1/inflow/runs/${q}/cancel`).expect(201);
    expect((await runInflowToCompletion(q, { ignoreDelay: true })).status).toBe('cancelled');
    expect(await getRun(q)).toMatchObject({ pages: 0 });
    expect(await fetchesOf()).toBe(fetches);

    const paused = await start(await mockSync());
    await adminSql(`update inflow_runs set status = 'paused' where id = $1`, [paused]);
    expect((await as('bob').post(`/v1/inflow/runs/${paused}/cancel`).expect(201)).body).toMatchObject({ status: 'cancelled' });
    expect((await runInflowToCompletion(paused, { ignoreDelay: true })).status).toBe('cancelled');
    expect(await fetchesOf()).toBe(fetches);
  });

  test('[inflow] cancelling a run of a schedule sync recomputes next_run_at', async () => {
    const s = await mockSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.hourly });
    await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [s.id]);
    await adminSql('select private.enqueue_due_syncs()');
    const runId = (await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0]!.id as string;
    expect((await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at).toBeNull();
    await as('bob').post(`/v1/inflow/runs/${runId}/cancel`).expect(201);
    const next = (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [s.id]))[0]!.next_run_at as Date;
    expect(next.getTime()).toBeGreaterThan(Date.now());
  });

  test('[inflow] view_inflow_runs can read, cannot cancel (403 missing_permission)', async () => {
    const s = await mockSync();
    const runId = await start(s);
    expect((await as('carol').get(`/v1/inflow/syncs/${s.id}/runs`)).status).toBe(403);
    expect((await as('carol').get(`/v1/inflow/runs/${runId}`)).status).toBe(403);
    await adminSql(`update workspace_roles set permissions = array['view_inflow_runs'] where workspace_id = $1 and key = 'member'`, [ws]);
    // an inflow permission alone is not enough (H-ACC-1): the table's own `view` is also needed, and without it the run is not found
    await setGrant(ws, table.id, 'member', []);
    expect((await as('carol').get(`/v1/inflow/syncs/${s.id}/runs`)).status).toBe(404);
    expect((await as('carol').get(`/v1/inflow/runs/${runId}`)).status).toBe(404);
    await setGrant(ws, table.id, 'member', ['view']);
    try {
      expect((await as('carol').get(`/v1/inflow/syncs/${s.id}/runs`)).status).toBe(200);
      expect((await as('carol').get(`/v1/inflow/runs/${runId}`)).status).toBe(200);
      const denied = await as('carol').post(`/v1/inflow/runs/${runId}/cancel`);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_inflow' } });
      expect((await getRun(runId)).status).not.toBe('cancelled');
      const audit = await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'denied.inflow_run.cancel'`, [ws]);
      expect(audit.length).toBeGreaterThan(0);
    } finally {
      await adminSql(`update workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'member'`, [ws]);
      await adminSql(`delete from table_access where table_id = $1 and role_key = 'member'`, [table.id]);
    }
    await runInflowToCompletion(runId, { ignoreDelay: true });
  });

  test('[inflow] scheduled trigger: next_run_at in the past + select private.enqueue_due_syncs() → run completes with trigger schedule', async () => {
    const schedSync = await mockSync({ trigger: 'schedule', scheduleCron: INFLOW_SCHEDULE_PRESETS.hourly });
    await adminSql(`update inflow_syncs set next_run_at = now() - interval '1 minute' where id = $1`, [schedSync.id]);
    await adminSql('select private.enqueue_due_syncs()');
    expect((await adminSql(`select next_run_at from inflow_syncs where id = $1`, [schedSync.id]))[0]!.next_run_at).toBeNull();
    expect(Number((await adminSql(`select count(*) n from inflow_runs where sync_id = $1`, [schedSync.id]))[0]!.n)).toBe(1);
    const latest = (await as('bob').get(`/v1/inflow/syncs/${schedSync.id}/runs?limit=1`).expect(200)).body as { items: { id: string; trigger: string }[] };
    expect(latest.items).toHaveLength(1);
    expect(latest.items[0]!.trigger).toBe('schedule');
    expect(await runInflowToCompletion(latest.items[0]!.id, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', trigger: 'schedule', pages: 3, rowsInserted: 45 });
    expect(Number((await adminSql(`select count(*) n from ${meta.schema}.${meta.physicalName}`))[0]!.n)).toBe(45);
    expect(Number((await adminSql(`select count(*) n from inflow_runs where sync_id = $1`, [schedSync.id]))[0]!.n)).toBe(1);
    const next = (await adminSql(`select next_run_at from inflow_syncs where id = $1`, [schedSync.id]))[0]!.next_run_at as Date;
    expect(next.getTime()).toBeGreaterThan(Date.now()); // the service recomputed the schedule when the run ended
  });
});
