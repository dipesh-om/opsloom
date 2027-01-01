import { type InflowConnection, type InflowRun, type InflowSync, type QueueMessage, type TableDTO, type SignedUploadDTO, type TableMeta, uuidv7 } from '@wb/types';
import type { Transaction } from 'kysely';
import { afterCommit } from '../../src/db/after-commit';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { StorageService } from '../../src/common/storage/storage.service';
import { InflowCsvWorker } from '../../src/modules/inflow/csv/csv.worker';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import type { JobContext } from '../../src/modules/jobs/consumer.decorator';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { getRun, makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { drainQueue } from '../support/jobs';
import { pauseWorkspace } from '../support/outbox';
import { uploadWithToken } from '../support/storage';

// Track E Task 12: CSV import. RowWriter costs ~20-75 ms per row, so the default suite imports a few dozen rows with a
// 4-row chunk (an InflowLimits override, `csvChunkRows`); the real 5,000-row chunking is pinned by the reader's unit
// test (12,345 rows) and by the gated tier test below. NOTE: the self-hosted storage-api caps a single upload at
// 50 MiB (FILE_SIZE_LIMIT), below the 512 MiB `inflow-imports` bucket limit and the service's own 512 MiB check; the
// tier test keeps its generated file well under that and does not work around the cap.

const CHUNK = 4;
const MIB = 1024 * 1024;

const slowTest = process.env.RUN_SLOW ? test : test.skip;

describe('[inflow] CSV import', () => {
  let t: TestApp;
  let db: DbService;
  let worker: InflowCsvWorker;
  let storage: StorageService;
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let conn: InflowConnection;
  const col: Record<string, string> = {};
  const S = (name: string): string => `$["${name}"]`;

  const sync = (over: Partial<Parameters<typeof makeSync>[2]> = {}): Promise<InflowSync> =>
    makeSync(
      table.id,
      conn.id,
      {
        stream: 'file',
        mapping: [
          { source: S('id'), columnId: col.ext_id! },
          { source: S('name'), columnId: col.name! },
          { source: S('amount'), columnId: col.amount! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  const signedFor = async (syncId: string, name: string, size = 10): Promise<SignedUploadDTO> =>
    (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId, name, size }).expect(201)).body as SignedUploadDTO;
  const upload = async (syncId: string, content: string, name = 'people.csv'): Promise<string> => {
    const signed = await signedFor(syncId, name, Buffer.byteLength(content));
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  const importPath = (syncId: string, path: string, body: Record<string, unknown> = {}) => as('bob').post(`/v1/inflow/syncs/${syncId}/csv`).send({ path, ...body });
  const importCsv = async (s: InflowSync, content: string, body: Record<string, unknown> = {}): Promise<InflowRun> => {
    const path = await upload(s.id, content);
    const r = await importPath(s.id, path, body).expect(201);
    return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
  };
  const csv = (rows: [string, string, string | number][], header = 'id,name,amount'): string => [header, ...rows.map((r) => r.join(','))].join('\n') + '\n';
  const pc = (key: string): string => `"${meta.columnsByKey.get(key)!.physicalName}"`;
  const tableRows = async (): Promise<{ ext_id: string; name: string; amount: string; archived: boolean }[]> =>
    adminSql(`select ${pc('ext_id')} ext_id, ${pc('name')} name, ${pc('amount')}::text amount, (archived_at is not null) as archived from ${meta.schema}.${meta.physicalName} order by 1`);
  const reset = async (): Promise<void> => {
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
  };
  const eventsOf = (kind: string): Promise<{ message: QueueMessage }[]> => adminSql(`select message from public.queue_outbox where queue = 'wb_events' and message->>'kind' = $1 order by id`, [kind]);
  const chunkMessages = (runId: string): Promise<{ message: QueueMessage }[]> =>
    adminSql(`select message from public.queue_outbox where queue = 'inflow_jobs' and message->>'kind' = 'inflow.csv_chunk' and message->'payload'->>'runId' = $1 order by id`, [runId]);
  const setDepth = async (depth: number): Promise<void> => {
    await pauseWorkspace(t.app, ws, depth > 0);
  };

  // one delivery by hand, as N's runner does it (prepare and finish in their own transactions, perform between)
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
  const finish = (read: Awaited<ReturnType<typeof perform>>, msg: QueueMessage) => db.withWorker(ws, 'test-finish', (tx) => worker.finish(tx, read, msg, jctx(tx)));

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, csvChunkRows: CHUNK, timeoutMs: 1500 } }] });
    db = t.app.get(DbService);
    worker = t.app.get(InflowCsvWorker);
    storage = t.app.get(StorageService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'csv_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
      colReq('text', { key: 'note', label: 'Note' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await db.withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(reset);

  test('the default chunk is 5,000 rows (the suite overrides it for speed)', () => {
    expect(DEFAULT_INFLOW_LIMITS.csvChunkRows).toBe(5000);
  });

  test('upload → import upserts by key; re-import with changes updates and counts unchanged', async () => {
    const s = await sync();
    const first = await importCsv(s, csv([['a1', 'Ann', 1], ['a2', 'Bob', 2], ['a3', 'Cy', 3], ['a4', 'Di', 4], ['a5', 'Ed', 5], ['a6', 'Flo', 6]]));
    expect(first).toMatchObject({ status: 'succeeded', trigger: 'csv', pages: 2, rowsInserted: 6, rowsUpdated: 0, rowsUnchanged: 0, rowsFailed: 0 });
    expect((await tableRows()).map((r) => r.name)).toEqual(['Ann', 'Bob', 'Cy', 'Di', 'Ed', 'Flo']);

    const second = await importCsv(s, csv([['a1', 'Ann', 1], ['a2', 'Bobby', 2], ['a3', 'Cy', 30], ['a4', 'Di', 4], ['a5', 'Ed', 5], ['a6', 'Flo', 6], ['a7', 'Gus', 7]]));
    expect(second).toMatchObject({ status: 'succeeded', pages: 2, rowsInserted: 1, rowsUpdated: 2, rowsUnchanged: 4, rowsFailed: 0 });
    const rows = await tableRows();
    expect(rows).toHaveLength(7);
    expect(rows.find((r) => r.ext_id === 'a2')!.name).toBe('Bobby');
    expect(rows.find((r) => r.ext_id === 'a3')!.amount).toBe('30');
  });

  test('a photo checklist column cannot be filled from a CSV cell (CE-O3): the row fails, nothing is written', async () => {
    const photoTable = await makeTable(ws, 'alice', 'csv_photos', [
      colReq('text', { key: 'ext_id', label: 'Ext id' }),
      colReq('photo_checklist', { key: 'photos', label: 'Photos' }),
    ]);
    const pcol = Object.fromEntries(photoTable.columns.map((c) => [c.key, c.id]));
    const s = await makeSync(photoTable.id, conn.id, { stream: 'file', mapping: [{ source: S('id'), columnId: pcol.ext_id! }, { source: S('name'), columnId: pcol.photos! }], upsertKeyColumnId: null }, { by: 'bob' });
    const run = await importCsv(s, csv([['p1', '{"shots":{}}', 1]]));
    expect(run).toMatchObject({ rowsInserted: 0, rowsFailed: 1 });
  });

  test('append mode (no upsert key) inserts every row', async () => {
    const s = await sync({ upsertKeyColumnId: null });
    // the key column is unique, so a second import must bring new ids; without an upsert key nothing is matched or updated
    expect(await importCsv(s, csv([['x1', 'Ann', 1], ['x2', 'Bob', 2], ['x3', 'Cy', 3]]))).toMatchObject({ status: 'succeeded', rowsInserted: 3, rowsUpdated: 0, rowsUnchanged: 0 });
    expect(await importCsv(s, csv([['y1', 'Ann', 1], ['y2', 'Bob', 2], ['y3', 'Cy', 3]]))).toMatchObject({ status: 'succeeded', rowsInserted: 3 });
    expect(await tableRows()).toHaveLength(6);
  });

  test('real-world quirks end to end: BOM, ; delimiter, CRLF, quoted newline, blank and duplicate headers, trailing blank lines', async () => {
    const s = await sync({
      mapping: [
        { source: S('id'), columnId: col.ext_id! },
        { source: S('name'), columnId: col.name! },
        { source: S('amount'), columnId: col.amount! },
        { source: S('column_4'), columnId: col.note! },
      ],
    });
    const file = '﻿id;name;amount;;name\r\nA1;"Acme\r\nLtd";12.5;x;dup\r\nB2;Beta;3;;b\r\n\r\n\r\n';
    const run = await importCsv(s, file);
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 2, rowsFailed: 0 });
    const rows = await adminSql<{ ext_id: string; name: string; amount: string; note: string | null }>(
      `select ${pc('ext_id')} ext_id, ${pc('name')} name, ${pc('amount')}::text amount, ${pc('note')} note from ${meta.schema}.${meta.physicalName} order by 1`,
    );
    expect(rows.map((r) => [r.ext_id, r.name, r.amount])).toEqual([['A1', 'Acme\r\nLtd', '12.5'], ['B2', 'Beta', '3']]);
    expect(rows.map((r) => r.note || null)).toEqual(['x', null]); // the blank header is column_4; B2's cell is empty
  });

  test('a headerless file maps column_1..n; an explicit delimiter overrides detection', async () => {
    const s = await sync({ mapping: [{ source: S('column_1'), columnId: col.ext_id! }, { source: S('column_2'), columnId: col.name! }] });
    const path = await upload(s.id, 'h1|Ann, Jr\nh2|Bob\n');
    const r = await importPath(s.id, path, { hasHeader: false, delimiter: '|' }).expect(201);
    expect(await runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    expect((await tableRows()).map((x) => [x.ext_id, x.name])).toEqual([['h1', 'Ann, Jr'], ['h2', 'Bob']]);
  });

  test('a bad cell and a wrong field count are per-row failures; neighbours import; the run is partial and errors carry the line, not the cells', async () => {
    const s = await sync();
    const file = 'id,name,amount\nr1,Ann,1\nr2,Bob,not-a-number\nr3,Cy\nr4,Di,4\n';
    const run = await importCsv(s, file);
    expect(run).toMatchObject({ status: 'partial', rowsInserted: 2, rowsFailed: 2 });
    expect((await tableRows()).map((r) => r.ext_id)).toEqual(['r1', 'r4']);
    const errs = await adminSql<{ row_ref: unknown; reason: string; sample: unknown }>(`select row_ref, reason, sample from inflow_run_errors where run_id = $1 order by reason`, [run.id]);
    const shape = errs.find((e) => e.reason === 'Expected 3 fields, found 2.')!;
    expect(shape.row_ref).toEqual({ line: 4 });
    expect(shape.sample).toBeNull(); // no cell content for a record that never parsed
    expect(errs).toHaveLength(2);
  });

  test('a keyless bad cell in append mode carries its true file line across chunks (4-row chunks)', async () => {
    const s = await sync({ upsertKeyColumnId: null });
    const rows = Array.from({ length: 10 }, (_, i) => `k${i},N${i},${i === 6 ? 'bad' : i}`);
    const run = await importCsv(s, ['id,name,amount', ...rows].join('\n') + '\n');
    expect(run).toMatchObject({ status: 'partial', rowsInserted: 9, rowsFailed: 1 });
    const errs = await adminSql<{ row_ref: unknown }>(`select row_ref from inflow_run_errors where run_id = $1`, [run.id]);
    expect(errs.map((e) => e.row_ref)).toEqual([{ line: 8 }]);
  });

  test('a chunk whose failures travelled in the payload is dead-lettered once the budget is spent', async () => {
    const maxAttempts = (t.app.get(JOBS_CONFIG) as JobsConfig).maxAttempts;
    const s = await sync();
    const path = await upload(s.id, csv([['q1', 'Ann', 1]]));
    const runId = ((await importPath(s.id, path).expect(201)).body as InflowRun).id;
    const msg = (await chunkMessages(runId))[0]!.message;
    const spent = { ...msg, payload: { ...(msg.payload as object), priorFailures: maxAttempts } } as QueueMessage;
    expect(await prepare(spent)).toBeNull();
    const run = await getRun(runId);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/^dead_letter/);
    expect(await tableRows()).toHaveLength(0);
  });

  test('an upper-case sync id in the route still runs the import and the sync run', async () => {
    const s = await sync();
    const path = await upload(s.id, csv([['u1', 'Ann', 1]]));
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id.toUpperCase()}/csv`).send({ path }).expect(201);
    expect(await runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', rowsInserted: 1 });
    // "Run now" has nothing to fetch for a CSV sync: refused (422), through an upper-case id as well
    const again = await as('bob').post(`/v1/inflow/syncs/${s.id.toUpperCase()}/run`);
    expect([again.status, again.body.code]).toEqual([422, 'invalid_config']);
  });

  test('a header row after more blank lines than one chunk scans is still the header (the cursor keeps headers null)', async () => {
    const s = await sync();
    const run = await importCsv(s, '\r\n'.repeat(100_001) + 'id,name,amount\r\nb1,Ann,1\r\nb2,Bob,2\r\n');
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 2, pages: 2 });
    expect((await tableRows()).map((r) => r.ext_id)).toEqual(['b1', 'b2']);
  });

  test('a quote that never closes fails the run after keeping the rows before it', async () => {
    const s = await sync();
    const run = await importCsv(s, 'id,name,amount\nq1,Ann,1\nq2,"Bob,2\nq3,Cy,3\n');
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/^malformed_csv: .*never closed/);
    expect(run.error).not.toContain('Bob');
    expect((await tableRows()).map((r) => r.ext_id)).toEqual(['q1']);
  });

  test('one rows.upserted per chunk, published in the chunk transaction', async () => {
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_created', $4, true)`, [ws, uuidv7(), wf, table.id]);
    try {
      const before = (await eventsOf('rows.upserted')).length;
      const s = await sync();
      const run = await importCsv(s, csv(Array.from({ length: 9 }, (_, i) => [`e${i}`, `N${i}`, i] as [string, string, number])));
      expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 9 });
      const ups = (await eventsOf('rows.upserted')).slice(before).filter((e) => (e.message.payload as { syncRunId: string }).syncRunId === run.id);
      expect(ups.map((e) => (e.message.payload as { rowIds: string[] }).rowIds.length)).toEqual([4, 4, 1]);
      expect(ups[0]!.message.payload).toMatchObject({ tableId: table.id, origin: 'inflow', syncRunId: run.id });
    } finally {
      await adminSql(`delete from public.invokers where workspace_id = $1 and table_id = $2`, [ws, table.id]);
    }
  });

  test('a redelivered chunk message commits once; a partition after perform re-reads the same offset and commits once', async () => {
    const s = await sync();
    const path = await upload(s.id, csv(Array.from({ length: 6 }, (_, i) => [`d${i}`, `N${i}`, i] as [string, string, number])));
    const runId = ((await importPath(s.id, path).expect(201)).body as InflowRun).id;
    const msg = (await chunkMessages(runId))[0]!.message;
    const plan = (await prepare(msg))!;
    await finish(await perform(plan, msg), msg);
    expect(await prepare(msg)).toBeNull(); // the same message again: the ledger says committed
    expect(await getRun(runId)).toMatchObject({ pages: 1, rowsInserted: 4 });
    expect(await tableRows()).toHaveLength(4);
    expect((await chunkMessages(runId)).filter((m) => (m.message.payload as { pageNo: number }).pageNo === 1)).toHaveLength(1);

    // worker dies between perform and finish on chunk 1: N redelivers, the chunk is read again and commits once
    const runner = t.app.get(JobsRunner);
    let died = 0;
    runner.testHooks.beforeFinish = async (m) => {
      if (m.kind === 'inflow.csv_chunk' && (m.payload as { pageNo?: number }).pageNo === 1 && died++ === 0) throw new Error('worker died after perform');
    };
    try {
      await drainQueue('inflow_jobs', { ignoreDelay: true }); // chunk 1 is abandoned before finish: its outbox row stays `dispatched`
      expect(died).toBe(1);
      // what the relay repair / a BullMQ redelivery does for a delivery that never reported back: pending again under a new generation
      await adminSql(
        `update public.queue_outbox set state = 'pending', generation = generation + 1, available_at = now()
          where queue = 'inflow_jobs' and state = 'dispatched' and message->'payload'->>'runId' = $1`,
        [runId],
      );
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', pages: 2, rowsInserted: 6 });
    } finally {
      runner.testHooks.beforeFinish = undefined;
    }
    expect(await tableRows()).toHaveLength(6);
  });

  test('above QUEUE_DEPTH_PAUSE a chunk backs off before reading: no attempt consumed, run paused, then it completes', async () => {
    const maxAttempts = (t.app.get(JOBS_CONFIG) as JobsConfig).maxAttempts;
    await setDepth((t.app.get(JOBS_CONFIG) as JobsConfig).queueDepthPause + 1);
    try {
      const s = await sync();
      const path = await upload(s.id, csv([['p1', 'Ann', 1], ['p2', 'Bob', 2]]));
      const runId = ((await importPath(s.id, path).expect(201)).body as InflowRun).id;
      await drainQueue('inflow_jobs', { maxRounds: 1 });
      const r = (await adminSql(`select status, last_progress_at from inflow_runs where id = $1`, [runId]))[0]!;
      expect(r.status).toBe('paused');
      expect(Date.now() - (r.last_progress_at as Date).getTime()).toBeLessThan(5_000);
      for (let i = 0; i <= maxAttempts; i++) await drainQueue('inflow_jobs', { maxRounds: 1, ignoreDelay: true });
      expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq' and message::text like $1`, [`%${runId}%`])).toHaveLength(0);
      expect(await tableRows()).toHaveLength(0);
      await setDepth(0);
      expect(await runInflowToCompletion(runId, { ignoreDelay: true })).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    } finally {
      await setDepth(0);
    }
  });

  test('a file deleted after the import request fails the run with not_uploaded', async () => {
    const s = await sync();
    const path = await upload(s.id, csv([['g1', 'Ann', 1]]));
    const runId = ((await importPath(s.id, path).expect(201)).body as InflowRun).id;
    await storage.remove('inflow-imports', [path]);
    const run = await runInflowToCompletion(runId, { ignoreDelay: true });
    expect(run).toMatchObject({ status: 'failed' });
    expect(run.error).toMatch(/^not_uploaded/);
  });

  test('path outside <ws>/<syncId>/ → 422 bad_path; missing object → 422 not_uploaded', async () => {
    const s = await sync();
    const other = await sync({ name: 'Other' });
    const otherWs = (await makeWorkspace('zed')).id;
    const foreign = await upload(other.id, 'id,name,amount\n');
    const bad = [
      `${otherWs}/${s.id}/f.csv`, // another workspace
      foreign, // another sync of the same workspace
      `${ws}/${s.id}/../${other.id}/f.csv`, // traversal
      `${ws}/${s.id}/nested/f.csv`,
      `${ws}/${s.id}/`,
      `${ws}/${s.id}/f\u0000.csv`,
      `${ws}/${s.id}/f\\g.csv`,
      'f.csv',
      `/${ws}/${s.id}/f.csv`,
    ];
    for (const path of bad) {
      const r = await importPath(s.id, path);
      expect([path, r.status, r.body.code]).toEqual([path, 422, 'bad_path']);
    }
    const missing = await importPath(s.id, `${ws}/${s.id}/${uuidv7()}-nope.csv`);
    expect(missing.status).toBe(422);
    expect(missing.body).toMatchObject({ code: 'not_uploaded' });
    expect(await adminSql(`select 1 from inflow_runs where sync_id = $1`, [s.id])).toHaveLength(0);
  });

  test('upload-url: path is <ws>/<syncId>/<uuid>-<safe name>; names cannot traverse or carry control characters', async () => {
    const s = await sync();
    for (const name of ['../../etc/passwd', 'a/b\\c.csv', 'ta\u0000b\u001f.csv', '..', '   ', 'ünï cödé.csv', '.hidden.csv', 'x'.repeat(200) + '.csv']) {
      const signed = await signedFor(s.id, name);
      expect(signed.path).toMatch(new RegExp(`^${ws}/${s.id}/[0-9a-f-]{36}-[^/\\\\]+$`));
      expect(signed.path).not.toContain('..');
      // eslint-disable-next-line no-control-regex
      expect(signed.path).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(new Date(signed.expiresAt).getTime()).toBeGreaterThan(Date.now());
    }
    const long = await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'x'.repeat(300), size: 1 });
    expect([long.status, long.body.code]).toEqual([422, 'validation_failed']);
  });

  test('size over 512 MB → 413 file_too_large (at the limit is allowed)', async () => {
    const s = await sync();
    const r = await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'big.csv', size: 512 * MIB + 1 });
    expect(r.status).toBe(413);
    expect(r.body).toMatchObject({ code: 'file_too_large' });
    await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'ok.csv', size: 512 * MIB }).expect(201);
  });

  test('permissions and targets: a member cannot upload or import; a non-CSV sync is refused; another workspace sees 404', async () => {
    const s = await sync();
    const path = await upload(s.id, csv([['z1', 'Ann', 1]]));
    const denied = await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'a.csv', size: 1 });
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
    expect((await as('carol').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path })).status).toBe(403);
    // zed is not a member of ws: 404, whatever the body says
    expect((await as('zed').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'a.csv', size: 1 })).status).toBe(404);
    expect((await as('zed').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path })).status).toBe(404);
    expect((await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: 'not-a-uuid', name: 'a.csv', size: 1 })).status).toBe(404);
    expect((await as('bob').post('/v1/inflow/csv/upload-url').send({ name: 'a.csv', size: 1 })).status).toBe(404);
    // a REST sync has no file
    const rest = await makeConnection(ws, { connectorKey: 'rest', name: 'R', config: { baseUrl: 'http://127.0.0.1:9', auth: 'none' } }, { by: 'bob' });
    const restSync = await makeSync(table.id, rest.id, { stream: 'endpoint', params: { path: '/x' } }, { by: 'bob' });
    const r = await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: restSync.id, name: 'a.csv', size: 1 });
    expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
  });

  test('a run in progress refuses a second import (409 sync_running)', async () => {
    const s = await sync();
    const path = await upload(s.id, csv([['k1', 'Ann', 1]]));
    await importPath(s.id, path).expect(201);
    const again = await importPath(s.id, path);
    expect([again.status, again.body.code]).toEqual([409, 'sync_running']);
    await runInflowToCompletion(((await adminSql(`select id from inflow_runs where sync_id = $1`, [s.id]))[0] as { id: string }).id, { ignoreDelay: true });
  });

  test('full mode CSV with on_delete mark archives rows missing from the new file', async () => {
    const s = await sync({ mode: 'full', onDelete: 'mark' });
    await importCsv(s, csv([['m1', 'Ann', 1], ['m2', 'Bob', 2], ['m3', 'Cy', 3], ['m4', 'Di', 4], ['m5', 'Ed', 5], ['m6', 'Flo', 6]]));
    const run = await importCsv(s, csv([['m1', 'Ann', 1], ['m2', 'Bob', 2], ['m3', 'Cy', 3], ['m4', 'Di', 4]]));
    expect(run).toMatchObject({ status: 'succeeded', rowsUnchanged: 4 });
    const rows = await tableRows();
    expect(rows.filter((r) => r.archived).map((r) => r.ext_id)).toEqual(['m5', 'm6']);
    expect(rows.filter((r) => !r.archived)).toHaveLength(4);
  });

  test('an unclean run keeps everything: a partial CSV run marks nothing', async () => {
    const s = await sync({ mode: 'full', onDelete: 'mark' });
    await importCsv(s, csv([['n1', 'Ann', 1], ['n2', 'Bob', 2]]));
    const run = await importCsv(s, csv([['n1', 'Ann', 1], ['n3', 'Cy', 'oops']]));
    expect(run.status).toBe('partial');
    expect((await tableRows()).filter((r) => r.archived)).toEqual([]);
  });
});

// The 100k / 200k / 500k tiers are gated (RUN_SLOW=1); 1M is a manual run (CSV_ROWS=1000000). The generated rows are
// narrow so that even 1M rows stay under the self-hosted storage-api's 50 MiB upload cap (FILE_SIZE_LIMIT), which is
// lower than the 512 MiB bucket limit; a file over that cap fails at the upload, and this test does not work around it.
describe('[inflow] CSV import tiers', () => {
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let conn: InflowConnection;
  const col: Record<string, string> = {};

  beforeAll(async () => {
    if (!process.env.RUN_SLOW) return;
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'csv_tier', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('number', { key: 'amount', label: 'Amount' })]);
    for (const c of table.columns) col[c.key] = c.id;
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
  });
  afterAll(async () => {
    if (!process.env.RUN_SLOW) return;
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function importGenerated(rows: number, opts: { quotaRows: number }): Promise<InflowRun> {
    await adminSql(`update workspace_quotas set rows_per_day = $2, runs_per_hour = 1000 where workspace_id = $1`, [ws, opts.quotaRows]);
    const s = await makeSync(
      table.id,
      conn.id,
      { stream: 'file', mapping: [{ source: '$["id"]', columnId: col.ext_id! }, { source: '$["amount"]', columnId: col.amount! }], upsertKeyColumnId: col.ext_id! },
      { by: 'bob' },
    );
    const lines = ['id,amount'];
    for (let i = 0; i < rows; i++) lines.push(`r${i},${i % 1000}`);
    const content = lines.join('\n') + '\n';
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'tier.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return (await as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: signed.path }).expect(201)).body as InflowRun;
  }
  slowTest('imports the 500k tier in 100 chunks within the rows_per_day override', async () => {
    const rows = Number(process.env.CSV_ROWS ?? 500_000);
    const started = Date.now();
    const run = await importGenerated(rows, { quotaRows: rows * 2 });
    const done = await runInflowToCompletion(run.id, { timeoutMs: 1_800_000, ignoreDelay: true });
    const seconds = (Date.now() - started) / 1000;
    // eslint-disable-next-line no-console
    console.log(`CSV tier: ${rows} rows in ${seconds.toFixed(1)} s (${Math.round(rows / seconds)} rows/s)`);
    expect(done).toMatchObject({ status: 'succeeded', pages: Math.ceil(rows / 5000), rowsInserted: rows });
  }, 1_900_000);
});
