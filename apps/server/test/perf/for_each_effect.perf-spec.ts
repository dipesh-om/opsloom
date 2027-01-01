// `for_each` commit effect timing gate: ONE for_each step at the cap commits within the pipeline deadline (20 s wall clock),
// for both shapes: (a) N creates into a table with an on_create workflow (two start effects), (b) N fired system-only
// transitions with one rule check each. Not part of the default integration run (it lives under test/perf, which only
// test/jest-perf.config.ts reaches); without WB_PERF=1 the suite is skipped.
//
//   WB_PERF=1 [WB_FE_N=500] npm -w @wb/server run test:perf -- for_each_effect
//
// N defaults to FOR_EACH_MAX. The measured durations are printed to stderr.
import { FOR_EACH_MAX } from '@wb/types';
import type { CommitEffect, RunDTO, TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;
const text: TypeSchema = { type: 'string', 'x-wb-type': 'text' };
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const planOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { lines: { type: 'array', 'x-wb-type': 'list', items: { type: 'object', 'x-wb-type': 'object', properties: { title: text, id: text, note: text } } } },
};

const ENABLED = process.env.WB_PERF === '1';
if (!ENABLED) process.stderr.write('for_each_effect.perf-spec: SKIPPED (set WB_PERF=1 to run; WB_FE_N overrides the item count)\n');
const suite = ENABLED ? describe : describe.skip;
const N = Number(process.env.WB_FE_N ?? FOR_EACH_MAX);
/** The platform's pipeline deadline (PIPELINE_DEADLINE_MS). */
const DEADLINE_MS = 20_000;

suite(`[engine] for_each timing at ${N} items`, () => {
  jest.setTimeout(1_800_000);
  let t: TestApp;
  let ws: string;
  let orders: string;
  let lines: string;
  let logs: string;
  let orderStatus: string;
  let n = 0;

  const physical = async (tableId: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const count = async (tableId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from ${await physical(tableId)}`))[0].n);
  const addRow = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const newOrder = async (): Promise<string> => {
    const row = await addRow(orders, { code: `O-${++n}` });
    const r = await as('alice').post(`/v1/tables/${orders}/rows/${row}/runs/${orderStatus}`).send({ input: {} });
    expect(r.status).toBe(201);
    return (r.body as RunDTO).id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    orders = (await makeTable(ws, 'alice', 'orders', [colReq('text', { key: 'code' })])).id;
    lines = (await makeTable(ws, 'alice', 'order_lines', [colReq('text', { key: 'title' }), colReq('link', { key: 'order_ref', linkTableId: orders }), colReq('text', { key: 'note' })])).id;
    logs = (await makeTable(ws, 'alice', 'line_logs', [colReq('link', { key: 'line', linkTableId: lines }), colReq('text', { key: 'kind' })])).id;
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'plan_lines', name: 'Plan lines' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const code = '(i) => (i.f && i.f.lines !== undefined ? { lines: i.f.lines } : {})';
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: planOut, code, tests: [{ name: 't', input: { f: { lines: [{ title: 'a' }] } }, expect: { lines: [{ title: 'a' }] } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    const plan = { key: 'plan', function: { functionId: f.id, versionId: null, bindings: [{ name: 'f', kind: 'form' as const }] }, map: {} };

    await makeWorkflow(ws, 'alice', {
      key: 'line_wf',
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [
        {
          key: 'close_system',
          name: 'Close (system)',
          fromStateKey: 'open',
          toStateKey: 'closed',
          systemOnly: true,
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { note: text }, required: ['note'] },
          checks: [{ key: 'not_refused', label: 'Not refused', rule: { '!=': [{ var: 'input.note' }, 'refuse'] } as never, message: 'This line refuses', severity: 'block' }],
        },
      ],
      binding: {
        tableId: lines,
        statusColumn: { key: 'stage', label: 'Stage' },
        startPolicy: 'on_create',
        startEffects: [
          eff({ key: 'log_a', kind: 'create_row', table: logs, values: { line: '{{row.id}}', kind: 'a' } }),
          eff({ key: 'log_b', kind: 'create_row', table: logs, values: { line: '{{row.id}}', kind: 'b' } }),
        ],
      },
    });
    const createLines = eff({ key: 'lines', kind: 'for_each', table: '', over: 'transforms.plan.lines', effect: { key: 'line', kind: 'create_row', table: lines, values: { title: '{{item.title}}', order_ref: '{{row.id}}' } } });
    const closeLines = eff({
      key: 'close',
      kind: 'for_each',
      table: '',
      over: 'transforms.plan.lines',
      effect: { key: 'shut', kind: 'fire_transition', table: lines, target: { id: '{{item.id}}' }, transitionKey: 'close_system', input: { note: '{{item.note}}' } },
    });
    const go = (key: string, commitEffects: CommitEffect[]) => ({ key, name: key, fromStateKey: 'start', toStateKey: 'done', transforms: [plan], commitEffects });
    await makeWorkflow(ws, 'alice', {
      key: 'order_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [go('add_lines', [createLines]), go('close_lines', [closeLines])],
      binding: { tableId: orders, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    orderStatus = ((await as('alice').get(`/v1/tables/${orders}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test(`(a) ${N} creates into a table with an on_create workflow commit within the deadline`, async () => {
    const run = await newOrder();
    const before = await count(lines);
    const at = Date.now();
    const r = await as('alice').post(`/v1/runs/${run}/transitions/add_lines`).send({ input: { lines: Array.from({ length: N }, (_, i) => ({ title: `p${i}` })) } });
    const ms = Date.now() - at;
    process.stderr.write(`for_each timing (a) create x${N}: ${ms} ms (status ${r.status}, ${Math.round(ms / N)} ms/item)\n`);
    expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
    expect(await count(lines)).toBe(before + N);
    expect(ms).toBeLessThan(DEADLINE_MS);
  });

  test(`(b) ${N} fired system-only transitions with one rule check each commit within the deadline`, async () => {
    const ids: string[] = [];
    for (let i = 0; i < N; i++) ids.push(await addRow(lines, { title: `q${i}` }));
    const run = await newOrder();
    const at = Date.now();
    const r = await as('alice').post(`/v1/runs/${run}/transitions/close_lines`).send({ input: { lines: ids.map((id) => ({ id, note: 'ok' })) } });
    const ms = Date.now() - at;
    process.stderr.write(`for_each timing (b) fire x${N}: ${ms} ms (status ${r.status}, ${Math.round(ms / N)} ms/item)\n`);
    expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
    expect(ms).toBeLessThan(DEADLINE_MS);
  });
});
