import { type InflowConnection, type InflowRun, type InflowSync, type SignedUploadDTO, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { uploadWithToken } from '../support/storage';

// A link column mapped with `matchBy`: the file carries the linked table's unique reference, the import stores the row id.
// A member who holds manage_inflow starts the runs, so the lookups use their reach, not the admin's.
// Fixture: Drawdowns (`reference` unique, DD-0001..DD-0003 with DD-0003 archived) and Instalments (`ext_id` upsert key, `drawdown` link, `amount`).

const CHUNK = 4;

describe('[inflow] CSV import matching a link column: what the person who starts the run may see', () => {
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
    const signed = (await as('carol').post('/v1/inflow/csv/upload-url').send({ syncId, name: 'instalments.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    return signed.path;
  };
  const start = async (s: InflowSync, content: string, body: Record<string, unknown> = {}) => as('carol').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: await upload(s.id, content), ...body });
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
    await grantPermissionRole(ws, 'carol', 'importer', ['manage_inflow', 'view_inflow_runs']);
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
    await setGrant(ws, instalments.id, 'member', ['view', 'create', 'edit']);
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(reset);

  const asCarol = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } finally {
      await adminSql(`delete from public.table_access where table_id = $1 and role_key = 'member'`, [drawdowns.id]);
      await adminSql(`delete from public.column_access where table_id = $1`, [drawdowns.id]);
    }
  };

  test('no view on the linked table: every row fails with "You can\'t see the table", nothing is linked', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', []);
      const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10]]));
      expect(run).toMatchObject({ rowsInserted: 0, rowsFailed: 1 });
      expect(await reasons(run.id)).toEqual([`drawdown: You can't see the "drawdowns" table`]);
    }));

  test('a view scope that hides the row: the reference reads as "no row", the visible one links', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', ['view'], { view: { '==': [{ var: 'row.reference' }, 'DD-0001'] } });
      const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10], ['i2', 'DD-0002', 20]]));
      expect(run).toMatchObject({ rowsInserted: 1, rowsFailed: 1 });
      expect(await links()).toEqual({ i1: rowId['DD-0001'] });
      expect(await reasons(run.id)).toEqual([expect.stringContaining('No row in "drawdowns" has Reference "DD-0002"')]);
    }));

  test('the match column hidden from the starter: "You can\'t see Reference", and run detail shows the generic text', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', ['view']);
      await setColumnLevel(ws, drawdowns.id, 'reference', 'member', 'hidden');
      const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10]]));
      expect(run).toMatchObject({ rowsInserted: 0, rowsFailed: 1 });
      expect(await reasons(run.id)).toEqual([expect.stringContaining(`You can't see Reference on "drawdowns"`)]);
      const detail = await as('carol').get(`/v1/inflow/runs/${run.id}`).expect(200);
      // Only the reasons are checked: an error's sample carries the importer's own source row (their file), which includes DD-0001.
      const shown = (detail.body.errors as Array<{ reason: string }>).map((e) => e.reason);
      expect(shown).toEqual([expect.stringContaining('The reference could not be matched')]);
      expect(shown.join(' ')).not.toContain('DD-0001');
    }));
  test('an archived row is refused with its own reason when the starter can see it', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', ['view']);
      await setColumnLevel(ws, drawdowns.id, 'reference', 'member', 'read');
      const run = await importCsv(await sync(), file([['i1', 'DD-0003', 10]]));
      expect(run).toMatchObject({ rowsInserted: 0, rowsFailed: 1 });
      expect(await reasons(run.id)).toEqual([expect.stringContaining('is archived')]);
    }));

  test('the reader of someone else\'s run: the starter without a view on the linked table sees the generic text, an admin sees the stored reason', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', []);
      const run = await importCsv(await sync(), file([['i1', 'DD-0001', 10]]));
      const reasonsFor = async (user: 'carol' | 'bob'): Promise<string[]> => ((await as(user).get(`/v1/inflow/runs/${run.id}`).expect(200)).body.errors as Array<{ reason: string }>).map((e) => e.reason);
      expect(await reasonsFor('carol')).toEqual([expect.stringContaining('The reference could not be matched')]);
      expect(await reasonsFor('bob')).toEqual([expect.stringContaining(`You can't see the "drawdowns" table`)]);
    }));

  test('a link column the reader cannot see: run detail shows the generic text for its reason', () =>
    asCarol(async () => {
      await setGrant(ws, drawdowns.id, 'member', ['view']);
      await setColumnLevel(ws, drawdowns.id, 'reference', 'member', 'read');
      const run = await importCsv(await sync(), file([['i1', 'DD-0099', 10]]));
      expect(await reasons(run.id)).toEqual([expect.stringContaining('No row in "drawdowns" has Reference "DD-0099"')]);
      try {
        await setColumnLevel(ws, instalments.id, 'drawdown', 'member', 'hidden');
        const shown = ((await as('carol').get(`/v1/inflow/runs/${run.id}`).expect(200)).body.errors as Array<{ reason: string }>).map((e) => e.reason);
        expect(shown).toEqual([expect.stringContaining('The reference could not be matched')]);
        expect(shown.join(' ')).not.toContain('DD-0099');
      } finally {
        await adminSql(`delete from public.column_access where table_id = $1`, [instalments.id]);
      }
    }));
});
