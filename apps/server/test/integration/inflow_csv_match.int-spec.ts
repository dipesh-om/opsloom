import { type InflowConnection, type InflowRun, type InflowSync, type SignedUploadDTO, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { uploadWithToken } from '../support/storage';

// A link column mapped with `matchBy`: the file carries the linked table's unique reference, the import stores the row id.
// Fixture: Drawdowns (`reference` unique, DD-0001..DD-0003 with DD-0003 archived) and Instalments (`ext_id` upsert key, `drawdown` link, `amount`).

const CHUNK = 4;

describe('[inflow] CSV import matching a link column by reference', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let drawdowns: TableDTO;
  let instalments: TableDTO;
  let dmeta: TableMeta;
  let imeta: TableMeta;
  let conn: InflowConnection;
  const dcol: Record<string, string> = {};
  const icol: Record<string, string> = {};
  const rowId: Record<string, string> = {};
  const S = (name: string): string => `$["${name}"]`;

  const sync = (over: Partial<Parameters<typeof makeSync>[2]> = {}): Promise<InflowSync> =>
    makeSync(
      instalments.id,
      conn.id,
      {
        stream: 'file',
        mapping: [
          { source: S('id'), columnId: icol.ext_id! },
          { source: S('drawdown'), columnId: icol.drawdown!, matchBy: { columnId: dcol.reference! } },
          { source: S('amount'), columnId: icol.amount! },
        ],
        upsertKeyColumnId: icol.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  const upload = async (syncId: string, content: string): Promise<string> => {
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'instalments.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  const start = async (s: InflowSync, content: string, body: Record<string, unknown> = {}) => as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: await upload(s.id, content), ...body });
  const importCsv = async (s: InflowSync, content: string, body: Record<string, unknown> = {}): Promise<InflowRun> => {
    const r = await start(s, content, body);
    expect(r.status).toBe(201);
    return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
  };
  const file = (rows: [string, string, number][]): string => ['id,drawdown,amount', ...rows.map((r) => r.join(','))].join('\n') + '\n';
  const pc = (m: TableMeta, key: string): string => `"${m.columnsByKey.get(key)!.physicalName}"`;
  const links = async (): Promise<Record<string, string | null>> => {
    const rows = await adminSql<{ ext_id: string; drawdown: string | null }>(`select ${pc(imeta, 'ext_id')} ext_id, ${pc(imeta, 'drawdown')}::text drawdown from ${imeta.schema}.${imeta.physicalName}`);
    return Object.fromEntries(rows.map((r) => [r.ext_id, r.drawdown]));
  };
  const reasons = async (runId: string): Promise<string[]> => (await adminSql<{ reason: string }>(`select reason from inflow_run_errors where run_id = $1 order by reason`, [runId])).map((r) => r.reason);
  const reset = async (): Promise<void> => {
    await adminSql(`delete from ${imeta.schema}.${imeta.physicalName}`);
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, csvChunkRows: CHUNK, timeoutMs: 1500 } }] });
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    drawdowns = await makeTable(ws, 'alice', 'drawdowns', [colReq('text', { key: 'reference', label: 'Reference', unique: true })]);
    for (const c of drawdowns.columns) dcol[c.key] = c.id;
    instalments = await makeTable(ws, 'alice', 'instalments', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('link', { key: 'drawdown', label: 'Drawdown', linkTableId: drawdowns.id }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of instalments.columns) icol[c.key] = c.id;
    const catalog = t.app.get(TableCatalog);
    dmeta = await db.withWorker(ws, 'meta', (tx) => catalog.load(tx, drawdowns.id, { workspaceId: ws }));
    imeta = await db.withWorker(ws, 'meta', (tx) => catalog.load(tx, instalments.id, { workspaceId: ws }));
    for (const ref of ['DD-0001', 'DD-0002', 'DD-0003']) {
      const [r] = await adminSql<{ id: string }>(`insert into ${dmeta.schema}.${dmeta.physicalName} (${pc(dmeta, 'reference')}) values ($1) returning id`, [ref]);
      rowId[ref] = r!.id;
    }
    await adminSql(`update ${dmeta.schema}.${dmeta.physicalName} set archived_at = now() where ${pc(dmeta, 'reference')} = 'DD-0003'`);
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(reset);

  test('references, also with stray spaces and other case, land as the right row ids', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10], ['i2', ' dd-0002 ', 20]]));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 2, rowsFailed: 0 });
    expect(await links()).toEqual({ i1: rowId['DD-0001'], i2: rowId['DD-0002'] });
  });

  test('a file longer than several chunks resolves every row, each chunk with its own lookup', async () => {
    const rows: [string, string, number][] = Array.from({ length: 3 * CHUNK + 2 }, (_, n) => [`m${n}`, n % 2 === 0 ? 'DD-0001' : 'dd-0002', n]);
    const run = await importCsv(await sync(), file(rows));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: rows.length, rowsFailed: 0 });
    const got = await links();
    for (const [id, ref] of rows) expect(got[id]).toBe(rowId[ref.toUpperCase()]);
  });

  test('the same reference twice in a file resolves both rows', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10], ['i2', 'DD-0001', 20]]));
    expect(run).toMatchObject({ rowsInserted: 2, rowsFailed: 0 });
    expect(await links()).toEqual({ i1: rowId['DD-0001'], i2: rowId['DD-0001'] });
  });

  test('a reference with no row fails that row only, with the reason; the run is partial', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10], ['i2', 'DD-0099', 20]]));
    expect(run).toMatchObject({ status: 'partial', rowsInserted: 1, rowsFailed: 1 });
    expect(await reasons(run.id)).toEqual(expect.arrayContaining([expect.stringContaining('No row in "drawdowns" has Reference "DD-0099"')]));
    expect(Object.keys(await links())).toEqual(['i1']);
  });

  test('an archived row is refused with its own reason', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0003', 10]]));
    expect(run).toMatchObject({ rowsInserted: 0, rowsFailed: 1 });
    expect(await reasons(run.id)).toEqual([expect.stringMatching(/^drawdown: The row in "drawdowns" with Reference "DD-0003" is archived$/)]);
  });

  test('a dry run reports the same row error and writes nothing', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10], ['i2', 'DD-0099', 20]]), { dryRun: true });
    expect(run).toMatchObject({ dryRun: true, rowsFailed: 1 });
    expect(await reasons(run.id)).toEqual([expect.stringContaining('No row in "drawdowns" has Reference "DD-0099"')]);
    expect(await links()).toEqual({});
  });

  test('re-importing the same file changes nothing: the rows count as unchanged', async () => {
    const s = await sync();
    const body = file([['i1', 'DD-0001', 10], ['i2', 'DD-0002', 20]]);
    await importCsv(s, body);
    expect(await importCsv(s, body)).toMatchObject({ rowsInserted: 0, rowsUpdated: 0, rowsUnchanged: 2, rowsFailed: 0 });
  });

  test('a reference that now points at another row updates the instalment to the new link', async () => {
    const s = await sync();
    const body = file([['i1', 'DD-0001', 10]]);
    await importCsv(s, body);
    const refCol = pc(dmeta, 'reference');
    const table = `${dmeta.schema}.${dmeta.physicalName}`;
    try {
      await adminSql(`update ${table} set ${refCol} = 'DD-0001-OLD' where id = $1`, [rowId['DD-0001']]);
      await adminSql(`update ${table} set ${refCol} = 'DD-0001' where id = $1`, [rowId['DD-0002']]);
      expect(await importCsv(s, body)).toMatchObject({ rowsUpdated: 1, rowsUnchanged: 0 });
      expect(await links()).toEqual({ i1: rowId['DD-0002'] });
    } finally {
      await adminSql(`update ${table} set ${refCol} = 'DD-0002' where id = $1`, [rowId['DD-0002']]);
      await adminSql(`update ${table} set ${refCol} = 'DD-0001' where id = $1`, [rowId['DD-0001']]);
    }
  });

  test('a match column that is no longer unique refuses the import with 409 match_column_not_ready', async () => {
    const s = await sync();
    await adminSql(`update data_columns set "unique" = false where id = $1`, [dcol.reference]);
    try {
      const r = await start(s, file([['i1', 'DD-0001', 10]]));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'match_column_not_ready', details: { columnKey: 'reference' } });
    } finally {
      await adminSql(`update data_columns set "unique" = true where id = $1`, [dcol.reference]);
    }
  });

  test('a preview shows what each reference found, and the reason for one that found nothing', async () => {
    const s = await sync();
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/preview`).send({ sample: [{ id: 'i1', drawdown: 'DD-0001', amount: 1 }, { id: 'i2', drawdown: 'DD-0099', amount: 2 }] }).expect(201);
    const rows = (r.body as { rows: { matches?: Record<string, { from: string; rowId: string | null; display: string | null }>; values: Record<string, unknown>; errors: Record<string, string> }[] }).rows;
    expect(rows[0]!.matches!.drawdown).toMatchObject({ from: 'DD-0001', rowId: rowId['DD-0001'] });
    expect(rows[0]!.matches!.drawdown!.display).toEqual(expect.any(String));
    expect(rows[0]!.values.drawdown).toBe(rowId['DD-0001']);
    expect(rows[1]!.matches!.drawdown).toEqual({ from: 'DD-0099', rowId: null, display: null });
    expect(rows[1]!.errors.drawdown).toBe('No row in "drawdowns" has Reference "DD-0099"');
  });

  test('a reader who sees every column gets the run detail reason with the looked-up value (the generic text for readers who cannot see the link, linked table or match column is unit tested in match-reasons.spec)', async () => {
    const run = await importCsv(await sync(), file([['i1', 'DD-0099', 10]]));
    const own = await as('bob').get(`/v1/inflow/runs/${run.id}`).expect(200);
    expect(JSON.stringify(own.body)).toContain('DD-0099');
  });
});
