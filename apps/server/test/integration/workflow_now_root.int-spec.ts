// The read-only `now` root: the transaction's instant, usable by templates of effects, fired children (which have no
// input and no calls) and automatic transitions; one value throughout one transaction.
import type { CommitEffect, NamedCheck, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const seesNow: NamedCheck = { key: 'sees_now', label: 'sees now', rule: { in: ['T', { var: 'now' }] } as NamedCheck['rule'], message: 'now missing', severity: 'block' };
const eff = (e: CommitEffect): CommitEffect => e;

describe('[engine] now root in templates', () => {
  let t: TestApp;
  let ws: string;
  let logs: string;
  let tasks: string;
  let pads: string;
  let taskStatusCol: string;
  let padStatusCol: string;
  let starts: string;

  const logRows = async (): Promise<{ src: string; at: string }[]> => {
    const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [logs]);
    const cols = await adminSql<{ key: string; physical_name: string }>(`select key, physical_name from public.data_columns where table_id = $1`, [logs]);
    const c = (k: string): string => `"${cols.find((x) => x.key === k)!.physical_name}"`;
    return adminSql<{ src: string; at: string }>(`select ${c('src')} as src, ${c('at')}::text as at from ${dataSchemaOf(ws)}."${meta.physical_name}"`);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    logs = (await makeTable(ws, 'alice', 'logs', [colReq('text', { key: 'src' }), colReq('datetime', { key: 'at' })])).id;
    pads = (await makeTable(ws, 'alice', 'pads', [colReq('text', { key: 'code', unique: true })])).id;
    tasks = (await makeTable(ws, 'alice', 'tasks', [colReq('text', { key: 'code', unique: true }), colReq('text', { key: 'pad' })])).id;

    starts = (await makeTable(ws, 'alice', 'starts', [colReq('text', { key: 'code' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'start_wf',
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed' }],
      binding: {
        tableId: starts,
        statusColumn: { key: 'stage', label: 'Stage' },
        startPolicy: 'on_create',
        startChecks: [seesNow],
        startEffects: [eff({ key: 's', kind: 'create_row', table: logs, values: { src: 'start', at: '{{now}}' } })],
      },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'pad_wf',
      states: [st('free', 'initial'), st('taken', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'touch', name: 'Touch', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true, checks: [seesNow], commitEffects: [eff({ key: 'c', kind: 'create_row', table: logs, values: { src: 'child', at: '{{now}}' } })] },
        { key: 'settle', name: 'Settle', fromStateKey: 'taken', toStateKey: 'done', isAutomatic: true, commitEffects: [eff({ key: 'a', kind: 'create_row', table: logs, values: { src: 'auto', at: '{{now}}' } })] },
      ],
      binding: { tableId: pads, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'task_wf',
      states: [st('start', 'initial'), st('ready', 'final')],
      transitions: [
        {
          key: 'go',
          name: 'Go',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [
            eff({ key: 'p', kind: 'create_row', table: logs, values: { src: 'parent', at: '{{now}}' } }),
            eff({ key: 'f', kind: 'fire_transition', table: pads, target: { lookup: { column: 'code', value: '{{row.pad}}' } }, transitionKey: 'touch' }),
          ],
        },
      ],
      binding: { tableId: tasks, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    padStatusCol = ((await as('alice').get(`/v1/tables/${pads}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    taskStatusCol = ((await as('alice').get(`/v1/tables/${tasks}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('a transition, the child it fires and an automatic transition all stamp the transaction instant', async () => {
    const pad = (await as('alice').post(`/v1/tables/${pads}/rows`).send({ values: { code: 'p1' } })).body as { id: string };
    expect((await as('alice').post(`/v1/tables/${pads}/rows/${pad.id}/runs/${padStatusCol}`).send({ input: {} })).status).toBe(201);
    const task = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code: 't1', pad: 'p1' } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${tasks}/rows/${task.id}/runs/${taskStatusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    const go = await as('alice').post(`/v1/runs/${(run.body as RunDTO).id}/transitions/go`).send({ input: {} });
    expect({ status: go.status, body: go.status < 300 ? null : go.body }).toMatchObject({ status: 200 });

    const rows = await logRows();
    const at = (s: string): number => Date.parse(rows.find((r) => r.src === s)?.at ?? '');
    expect(rows.map((r) => r.src).sort()).toEqual(['auto', 'child', 'parent']);
    expect(Number.isNaN(at('parent'))).toBe(false);
    expect(at('child')).toBe(at('parent')); // one transaction, one instant
    expect(Math.abs(Date.now() - at('parent'))).toBeLessThan(60_000);
    expect(Number.isNaN(at('auto'))).toBe(false);
  });

  test('a start effect stamps now (its start check reads it), and a forged input.now never leaks into it', async () => {
    const made = await as('alice').post(`/v1/tables/${starts}/rows`).send({ values: { code: 's1' } });
    expect(made.status).toBe(201);
    const start = (await logRows()).find((r) => r.src === 'start');
    expect(Math.abs(Date.now() - Date.parse(start?.at ?? ''))).toBeLessThan(60_000);

    const pad = (await as('alice').post(`/v1/tables/${pads}/rows`).send({ values: { code: 'p2' } })).body as { id: string };
    expect((await as('alice').post(`/v1/tables/${pads}/rows/${pad.id}/runs/${padStatusCol}`).send({ input: {} })).status).toBe(201);
    const task = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code: 't2', pad: 'p2' } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${tasks}/rows/${task.id}/runs/${taskStatusCol}`).send({ input: { now: 'forged' } });
    expect(run.status).toBe(201);
    const go = await as('alice').post(`/v1/runs/${(run.body as RunDTO).id}/transitions/go`).send({ input: { now: 'forged' } });
    expect({ status: go.status, body: go.status < 300 ? null : go.body }).toMatchObject({ status: 200 });
    const rows = await logRows();
    expect(rows.some((r) => /forged/.test(r.at))).toBe(false);
    expect(rows.filter((r) => r.src === 'parent')).toHaveLength(2);
  });
});
