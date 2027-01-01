// `{{row.id}}` in effects: a transition's commit effects, the effects of a systemOnly transition it fires on another row, and an
// on_create binding's start effects see their own row's id, so a create_row effect can link the new row back to the row that made it.
import type { CommitEffect, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;
const chk = (key: string, rule: object) => ({ key, label: key, rule: rule as never, message: `${key} failed`, severity: 'block' as const });

describe('[engine] row id in commit effects', () => {
  let t: TestApp;
  let ws: string;
  let notes: string;
  let tasks: string;
  let pads: string;
  let starts: string;
  let taskStatusCol: string;
  let padStatusCol: string;

  const noteRows = async (): Promise<{ src: string; task: string | null; pad: string | null; start: string | null }[]> => {
    const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [notes]);
    const cols = await adminSql<{ key: string; physical_name: string }>(`select key, physical_name from public.data_columns where table_id = $1`, [notes]);
    const c = (k: string): string => `"${cols.find((x) => x.key === k)!.physical_name}"`;
    return adminSql(`select ${c('src')} as src, ${c('task')}::text as task, ${c('pad')}::text as pad, ${c('start')}::text as start from ${dataSchemaOf(ws)}."${meta.physical_name}"`);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    pads = (await makeTable(ws, 'alice', 'pads', [colReq('text', { key: 'code', unique: true })])).id;
    tasks = (await makeTable(ws, 'alice', 'tasks', [colReq('text', { key: 'code', unique: true }), colReq('text', { key: 'pad' })])).id;
    starts = (await makeTable(ws, 'alice', 'starts', [colReq('text', { key: 'code' })])).id;
    notes = (await makeTable(ws, 'alice', 'notes', [colReq('text', { key: 'src' }), colReq('link', { key: 'task', linkTableId: tasks }), colReq('link', { key: 'pad', linkTableId: pads }), colReq('link', { key: 'start', linkTableId: starts })])).id;

    await makeWorkflow(ws, 'alice', {
      key: 'start_wf',
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed' }],
      binding: {
        tableId: starts,
        statusColumn: { key: 'stage', label: 'Stage' },
        startPolicy: 'on_create',
        startEffects: [eff({ key: 's', kind: 'create_row', table: notes, values: { src: 'start', start: '{{row.id}}' } })],
      },
    });

    await makeWorkflow(ws, 'alice', {
      key: 'pad_wf',
      states: [st('free', 'initial'), st('taken', 'final')],
      transitions: [{ key: 'touch', name: 'Touch', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true, commitEffects: [eff({ key: 'c', kind: 'create_row', table: notes, values: { src: 'child', pad: '{{row.id}}' } })] }],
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
            eff({ key: 'p', kind: 'create_row', table: notes, values: { src: 'parent', task: '{{row.id}}' } }),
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

  test('the transition links its note to its own row, and the fired child links its note to the other row', async () => {
    // two pads and two tasks, so a wrong id (another row's) cannot pass by chance
    const pad = async (code: string): Promise<string> => {
      const made = (await as('alice').post(`/v1/tables/${pads}/rows`).send({ values: { code } })).body as { id: string };
      expect((await as('alice').post(`/v1/tables/${pads}/rows/${made.id}/runs/${padStatusCol}`).send({ input: {} })).status).toBe(201);
      return made.id;
    };
    const p1 = await pad('p1');
    const p2 = await pad('p2');
    const task = async (code: string, padCode: string): Promise<string> => {
      const made = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code, pad: padCode } })).body as { id: string };
      const run = await as('alice').post(`/v1/tables/${tasks}/rows/${made.id}/runs/${taskStatusCol}`).send({ input: {} });
      expect(run.status).toBe(201);
      const go = await as('alice').post(`/v1/runs/${(run.body as RunDTO).id}/transitions/go`).send({ input: {} });
      expect({ status: go.status, body: go.status < 300 ? null : go.body }).toMatchObject({ status: 200 });
      return made.id;
    };
    const t1 = await task('t1', 'p2');
    const t2 = await task('t2', 'p1');

    const rows = await noteRows();
    expect(rows.filter((r) => r.src === 'parent').map((r) => r.task).sort()).toEqual([t1, t2].sort());
    expect(rows.filter((r) => r.src === 'child').map((r) => r.pad).sort()).toEqual([p1, p2].sort());
    expect(rows.filter((r) => r.src !== 'start')).toHaveLength(4);
    expect(rows.filter((r) => r.src !== 'start').every((r) => (r.src === 'parent' ? r.pad === null : r.task === null))).toBe(true);
  });

  test('an on_create start effect links its note to the row whose creation started the run', async () => {
    const made = async (code: string): Promise<string> => {
      const res = await as('alice').post(`/v1/tables/${starts}/rows`).send({ values: { code } });
      expect(res.status).toBe(201);
      return (res.body as { id: string }).id;
    };
    const s1 = await made('s1');
    const s2 = await made('s2');
    const rows = (await noteRows()).filter((r) => r.src === 'start');
    expect(rows.map((r) => r.start).sort()).toEqual([s1, s2].sort());
  });
});

describe('[engine] { id } row target and fired-transition input', () => {
  let t: TestApp;
  let ws: string;
  let things: string;
  let gadgets: string;
  let other: string;
  let thingStatus: string;
  let gadgetStatus: string;

  const colOf = async (table: string, key: string): Promise<{ phys: string; schema: string; name: string }> => {
    const [m] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [table]);
    const [c] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [table, key]);
    return { phys: c.physical_name, schema: dataSchemaOf(ws), name: m.physical_name };
  };
  const cell = async (table: string, id: string, key: string): Promise<string | null> => {
    const c = await colOf(table, key);
    const [r] = await adminSql<{ v: string | null }>(`select "${c.phys}"::text as v from ${c.schema}."${c.name}" where id = $1`, [id]);
    return r.v;
  };
  const mk = async (table: string, values: Record<string, unknown>): Promise<string> => {
    const res = await as('alice').post(`/v1/tables/${table}/rows`).send({ values });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  };
  const startRun = async (table: string, row: string, col: string): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${table}/rows/${row}/runs/${col}`).send({ input: {} });
    expect(r.status).toBe(201);
    return (r.body as RunDTO).id;
  };
  const fire = (run: string, key: string) => as('alice').post(`/v1/runs/${run}/transitions/${key}`).send({ input: {} });
  const statusCol = async (table: string): Promise<string> => ((await as('alice').get(`/v1/tables/${table}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    things = (await makeTable(ws, 'alice', 'things', [colReq('text', { key: 'code' }), colReq('text', { key: 'ref' }), colReq('text', { key: 'note' })])).id;
    gadgets = (await makeTable(ws, 'alice', 'gadgets', [colReq('text', { key: 'code' })])).id;
    other = (await makeTable(ws, 'alice', 'others', [colReq('text', { key: 'code' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'gadget_wf',
      states: [st('a', 'initial'), st('b', 'final')],
      transitions: [
        {
          key: 'tag',
          name: 'Tag',
          fromStateKey: 'a',
          toStateKey: 'b',
          systemOnly: true,
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { note: { type: 'string', 'x-wb-type': 'text' } }, required: ['note'] },
          checks: [chk('note_is_x', { '==': [{ var: 'input.note' }, 'x'] })],
        },
      ],
      binding: { tableId: gadgets, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'thing_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [
        { key: 'upd', name: 'Upd', fromStateKey: 'start', toStateKey: 'done', commitEffects: [eff({ key: 'u', kind: 'update_row', table: things, target: { id: '{{row.ref}}' }, values: { note: 'hit' } })] },
        { key: 'tagit', name: 'Tag it', fromStateKey: 'start', toStateKey: 'done', commitEffects: [eff({ key: 'f', kind: 'fire_transition', table: gadgets, target: { id: '{{row.ref}}' }, transitionKey: 'tag', input: { note: '{{row.code}}' } })] },
        { key: 'tagbad', name: 'Tag bad', fromStateKey: 'start', toStateKey: 'done', commitEffects: [eff({ key: 'f', kind: 'fire_transition', table: gadgets, target: { id: '{{row.ref}}' }, transitionKey: 'tag', input: { note: { expr: { '+': [1, 1] } } } })] },
      ],
      binding: { tableId: things, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    thingStatus = await statusCol(things);
    gadgetStatus = await statusCol(gadgets);
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('update_row with { id } on the same table updates that row only', async () => {
    const target = await mk(things, { code: 'target', ref: '' });
    const bystander = await mk(things, { code: 'by', ref: '' });
    const src = await mk(things, { code: 'src', ref: target });
    const r = await fire(await startRun(things, src, thingStatus), 'upd');
    expect(r.status).toBe(200);
    expect(await cell(things, target, 'note')).toBe('hit');
    expect(await cell(things, bystander, 'note')).toBeNull();
    expect(await cell(things, src, 'note')).toBeNull();
  });

  test("an { id } naming another table's row is 409 conflict and writes nothing", async () => {
    const foreign = await mk(other, { code: 'o' });
    const src = await mk(things, { code: 'src2', ref: foreign });
    const r = await fire(await startRun(things, src, thingStatus), 'upd');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
  });

  test.each(['not-a-uuid', ''])('an { id } that is %j is 409 conflict, never a 500', async (bad) => {
    const src = await mk(things, { code: `bad-${bad}`, ref: bad });
    const r = await fire(await startRun(things, src, thingStatus), 'upd');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
  });

  test('a fire_transition input reaches the fired transition (a check reads input.note)', async () => {
    const g = await mk(gadgets, { code: 'g1' });
    const gRun = await startRun(gadgets, g, gadgetStatus);
    const src = await mk(things, { code: 'x', ref: g });
    const r = await fire(await startRun(things, src, thingStatus), 'tagit');
    expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
    const [run] = await adminSql<{ s: string }>(`select s.key as s from public.workflow_runs r join public.states s on s.id = r.current_state_id where r.id = $1`, [gRun]);
    expect(run.s).toBe('b');
    const [h] = await adminSql<{ input: { note?: string } }>(`select input from public.run_history where run_id = $1 and transition_key = 'tag' order by id desc limit 1`, [gRun]);
    expect(h.input.note).toBe('x');
  });

  test('a failing check on the rendered input refuses the fired step, and an input violating inputSchema is the usual input error', async () => {
    const g = await mk(gadgets, { code: 'g2' });
    await startRun(gadgets, g, gadgetStatus);
    const wrong = await mk(things, { code: 'not-x', ref: g });
    const r1 = await fire(await startRun(things, wrong, thingStatus), 'tagit');
    expect(r1.status).toBe(422);
    expect(r1.body.code).toBe('checks_failed');
    const bad = await mk(things, { code: 'y', ref: g });
    const r2 = await fire(await startRun(things, bad, thingStatus), 'tagbad');
    expect(r2.status).toBe(422);
    expect(r2.body.code).toBe('type_mismatch');
  });
});
