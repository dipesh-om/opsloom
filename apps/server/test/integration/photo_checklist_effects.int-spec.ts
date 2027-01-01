import type { CommitEffect, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

// CE-O3: a create_row commit effect into a table with a photo_checklist column. The engine goes through the same row
// writer as the API, so a verdict-only value is written and a value that carries a photo (whose file cannot belong
// to a row that does not exist yet) is refused with the whole transition rolled back.

jest.setTimeout(60_000);

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const CHECKLIST = { groups: [{ id: 'front', title: 'Front', verdict: true, shots: [{ id: 'bumper', label: 'Bumper' }] }] };

describe('[engine] create_row effect into a photo checklist column', () => {
  let t: TestApp;
  let ws: string;
  let inspections: string;
  let orders: string;
  let statusCol: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    inspections = (await makeTable(ws, 'alice', 'inspections', [colReq('text', { key: 'code' }), colReq('photo_checklist', { key: 'photos', options: { checklist: CHECKLIST } })])).id;
    orders = (await makeTable(ws, 'alice', 'orders', [colReq('text', { key: 'code', unique: true })])).id;
    const eff = (key: string, photos: unknown): CommitEffect => ({ key, kind: 'create_row', table: inspections, values: { code: '{{row.code}}', photos } }) as CommitEffect;
    await makeWorkflow(ws, 'alice', {
      key: 'ord_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [
        { key: 'verdict_only', name: 'Verdict only', fromStateKey: 'start', toStateKey: 'done', commitEffects: [eff('mk', { shots: {}, groups: { front: { verdict: 'ok' } } })] },
        { key: 'with_photo', name: 'With photo', fromStateKey: 'start', toStateKey: 'done', commitEffects: [eff('mk', { shots: { bumper: { photos: [{ path: 'x/y/z.jpg', name: 'z.jpg', size: 1, mime: 'image/jpeg' }] } } })] },
      ],
      binding: { tableId: orders, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusCol = ((await as('alice').get(`/v1/tables/${orders}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const startRun = async (code: string): Promise<string> => {
    const row = await as('alice').post(`/v1/tables/${orders}/rows`).send({ values: { code } }).expect(201);
    const run = await as('alice').post(`/v1/tables/${orders}/rows/${(row.body as { id: string }).id}/runs/${statusCol}`).send({ input: {} }).expect(201);
    return (run.body as RunDTO).id;
  };
  const inspectionCount = async (code: string): Promise<number> => {
    const rows = (await as('alice').get(`/v1/tables/${inspections}/rows`)).body as { rows: { values: Record<string, unknown> }[] };
    return rows.rows.filter((r) => r.values.code === code).length;
  };

  test('a verdict-only checklist value is written by the effect', async () => {
    const run = await startRun('ORD-A');
    const r = await as('alice').post(`/v1/runs/${run}/transitions/verdict_only`).send({ input: {} });
    expect(r.status).toBeLessThan(300);
    const rows = (await as('alice').get(`/v1/tables/${inspections}/rows`)).body as { rows: { values: Record<string, unknown> }[] };
    const made = rows.rows.find((x) => x.values.code === 'ORD-A');
    expect(made?.values.photos).toEqual({ shots: {}, groups: { front: { verdict: 'ok' } } });
  });

  test('a value with a photo is refused and the whole transition rolls back (no row, run still at start)', async () => {
    const run = await startRun('ORD-B');
    const r = await as('alice').post(`/v1/runs/${run}/transitions/with_photo`).send({ input: {} });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(await inspectionCount('ORD-B')).toBe(0);
    const [s] = await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]);
    expect(s!.key).toBe('start');
  });
});
