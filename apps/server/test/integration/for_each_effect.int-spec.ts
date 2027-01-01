// A `for_each` commit effect: one transition writes many rows in its own transaction, from a list its function transform returned.
// Generic fixture: `orders` (the workflow that runs the for_each), `order_lines` (on_create workflow with two start effects and a
// system-only `close_system` step that takes input and has a check), `line_logs` (what the start effects write), and `order_tags`
// (a plain table with a row-event subscriber, for the history and event counts). A poisoning error under `skip` (a statement
// timeout, deadlock, ...) is proven by the unit test of `evaluateEffects` (ruling R7: no test hook in production code).
import { FOR_EACH_MAX, type CommitEffect, type PipelineStepResult, type RunDTO, type TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { readQueue } from '../support/jobs';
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

describe('[engine] for_each commit effect', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: string;
  let lines: string;
  let logs: string;
  let tags: string;
  let orderStatus: string;
  let n = 0;

  const physical = async (tableId: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const pcol = async (tableId: string, key: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]);
    return `"${x.physical_name}"`;
  };
  /** The rows of a table with the given columns (as text), oldest first. */
  const rowsOf = async (tableId: string, keys: string[]): Promise<Record<string, string | null>[]> => {
    const cols = await Promise.all(keys.map(async (k) => `${await pcol(tableId, k)}::text as "${k}"`));
    return adminSql(`select id::text as id, ${cols.join(', ')} from ${await physical(tableId)} order by created_at, id`);
  };
  const count = async (tableId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from ${await physical(tableId)}`))[0].n);
  const addRow = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  /** A fresh order with a running run (start state); returns the run id. */
  const newOrder = async (): Promise<{ row: string; run: string }> => {
    const row = await addRow(orders, { code: `O-${++n}` });
    const r = await as('alice').post(`/v1/tables/${orders}/rows/${row}/runs/${orderStatus}`).send({ input: {} });
    expect(r.status).toBe(201);
    return { row, run: (r.body as RunDTO).id };
  };
  const fire = (runId: string, key: string, input: Record<string, unknown>) => as('alice').post(`/v1/runs/${runId}/transitions/${key}`).send({ input });
  const ok = (r: { status: number; body: unknown }) => expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
  /** The state key of the running/finished run on a row of `order_lines`. */
  const lineState = async (rowId: string): Promise<string | null> =>
    (await adminSql<{ key: string }>(`select s.key from public.workflow_runs r join public.states s on s.id = r.current_state_id where r.table_id = $1 and r.row_id = $2`, [lines, rowId]))[0]?.key ?? null;
  const stateOf = async (runId: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from public.workflow_runs r join public.states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const stepOf = async (runId: string, transitionKey: string, effectKey: string): Promise<PipelineStepResult | undefined> => {
    const [h] = await adminSql<{ steps: PipelineStepResult[] }>(`select steps from public.run_history where run_id = $1 and transition_key = $2 order by id desc limit 1`, [runId, transitionKey]);
    return h?.steps.find((s) => s.key === `effect:${effectKey}`);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    orders = (await makeTable(ws, 'alice', 'orders', [colReq('text', { key: 'code' })])).id;
    lines = (await makeTable(ws, 'alice', 'order_lines', [colReq('text', { key: 'title' }), colReq('link', { key: 'order_ref', linkTableId: orders }), colReq('text', { key: 'note' })])).id;
    logs = (await makeTable(ws, 'alice', 'line_logs', [colReq('link', { key: 'line', linkTableId: lines }), colReq('text', { key: 'kind' })])).id;
    tags = (await makeTable(ws, 'alice', 'order_tags', [colReq('text', { key: 'label' })])).id;

    // the function transform: returns the `lines` the caller put in the input (a list of objects)
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'plan_lines', name: 'Plan lines' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const code = '(i) => (i.f && i.f.lines !== undefined ? { lines: i.f.lines } : {})';
    const saved = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: planOut, code, tests: [{ name: 't', input: { f: { lines: [{ title: 'a' }] } }, expect: { lines: [{ title: 'a' }] } }] });
    expect(saved.status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    const plan = { key: 'plan', function: { functionId: f.id, versionId: null, bindings: [{ name: 'f', kind: 'form' as const }] }, map: {} };

    // order_lines: every new row starts `line_wf` (two start effects), and a system-only step takes a note and refuses 'refuse'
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
    // order_tags: a row_created invoker makes the table a row-event subscriber (never drained here)
    const sink = await makeWorkflow(ws, 'alice', { key: 'tag_sink', states: [st('s', 'initial'), st('e', 'final')], transitions: [{ key: 'end', name: 'End', fromStateKey: 's', toStateKey: 'e' }] });
    expect((await as('alice').post(`/v1/workflows/${sink.workflowId}/invokers`).send({ kind: 'row_created', mode: 'start', config: {}, tableId: tags })).status).toBe(201);

    const createLines = eff({
      key: 'lines',
      kind: 'for_each',
      table: '',
      over: 'transforms.plan.lines',
      effect: { key: 'line', kind: 'create_row', table: lines, values: { title: '{{item.title}}', order_ref: '{{row.id}}' } },
    });
    const closeLines = (onItemFailure: 'abort' | 'skip'): CommitEffect =>
      eff({
        key: 'close',
        kind: 'for_each',
        table: '',
        over: 'transforms.plan.lines',
        onItemFailure,
        effect: { key: 'shut', kind: 'fire_transition', table: lines, target: { id: '{{item.id}}' }, transitionKey: 'close_system', input: { note: '{{item.note}}' } },
      });
    const go = (key: string, commitEffects: CommitEffect[]) => ({ key, name: key, fromStateKey: 'start', toStateKey: 'done', transforms: [plan], commitEffects });
    await makeWorkflow(ws, 'alice', {
      key: 'order_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [
        go('add_lines', [createLines, eff({ key: 'summary', kind: 'create_row', table: logs, values: { kind: 'count={{effects.lines.count}}' } })]),
        go('close_lines', [closeLines('abort')]),
        go('close_lines_skip', [closeLines('skip')]),
        go('add_tags', [eff({ key: 'tags', kind: 'for_each', table: '', over: 'transforms.plan.lines', effect: { key: 'tag', kind: 'create_row', table: tags, values: { label: '{{item.title}}' } } })]),
      ],
      binding: { tableId: orders, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    orderStatus = ((await as('alice').get(`/v1/tables/${orders}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** Three lines (each with its running line_wf run), created by hand. */
  const threeLines = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await addRow(lines, { title: `L-${++n}` }));
    for (const id of ids) expect(await lineState(id)).toBe('open');
    return ids;
  };

  test('1. three items create three order_lines, each with a started run (and its start effects)', async () => {
    const o = await newOrder();
    ok(await fire(o.run, 'add_lines', { lines: [{ title: 'x1' }, { title: 'x2' }, { title: 'x3' }] }));
    const made = (await rowsOf(lines, ['title', 'order_ref'])).filter((r) => r.order_ref === o.row);
    expect(made.map((r) => r.title)).toEqual(['x1', 'x2', 'x3']);
    for (const r of made) expect(await lineState(r.id!)).toBe('open');
    const logRows = await rowsOf(logs, ['line', 'kind']);
    for (const r of made) expect(logRows.filter((l) => l.line === r.id).map((l) => l.kind).sort()).toEqual(['a', 'b']);
    expect(await stepOf(o.run, 'add_lines', 'lines')).toMatchObject({ status: 'passed', detail: { count: 3, skipped: [] } });
  });

  test('2. three items fire close_system with input on three rows', async () => {
    const ids = await threeLines();
    const o = await newOrder();
    ok(await fire(o.run, 'close_lines', { lines: ids.map((id, i) => ({ id, note: `n${i}` })) }));
    for (const id of ids) expect(await lineState(id)).toBe('closed');
    const after = (await rowsOf(lines, ['note'])).filter((r) => ids.includes(r.id!));
    expect(after.map((r) => r.note)).toEqual(['n0', 'n1', 'n2']);
    for (const [i, id] of ids.entries()) {
      const [h] = await adminSql<{ input: { note?: string } }>(
        `select h.input from public.run_history h join public.workflow_runs r on r.id = h.run_id where r.row_id = $1 and h.transition_key = 'close_system'`,
        [id],
      );
      expect(h.input.note).toBe(`n${i}`);
    }
    expect(await stepOf(o.run, 'close_lines', 'close')).toMatchObject({ detail: { count: 3, skipped: [] } });
  });

  test('3. abort: item 2 refused by its fired check writes nothing, the error names the for_each and the item', async () => {
    const ids = await threeLines();
    const o = await newOrder();
    const r = await fire(o.run, 'close_lines', { lines: [{ id: ids[0], note: 'ok' }, { id: ids[1], note: 'refuse' }, { id: ids[2], note: 'ok' }] });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('checks_failed');
    expect(r.body.details).toMatchObject({ effect: 'close', item: { index: 1, id: ids[1] } });
    for (const id of ids) expect(await lineState(id)).toBe('open');
    expect((await rowsOf(lines, ['note'])).filter((x) => ids.includes(x.id!)).map((x) => x.note)).toEqual([null, null, null]);
    expect(await stateOf(o.run)).toBe('start');
  });

  test('4. skip: item 2 refused is rolled back alone and listed; items 1 and 3 are written; the history step shows count 2', async () => {
    const ids = await threeLines();
    const o = await newOrder();
    ok(await fire(o.run, 'close_lines_skip', { lines: [{ id: ids[0], note: 'ok1' }, { id: ids[1], note: 'refuse' }, { id: ids[2], note: 'ok3' }] }));
    expect([await lineState(ids[0]), await lineState(ids[1]), await lineState(ids[2])]).toEqual(['closed', 'open', 'closed']);
    expect((await rowsOf(lines, ['note'])).filter((x) => ids.includes(x.id!)).map((x) => x.note)).toEqual(['ok1', null, 'ok3']);
    const step = await stepOf(o.run, 'close_lines_skip', 'close');
    expect(step).toMatchObject({ status: 'passed', detail: { count: 2, skipped: [{ index: 1, id: ids[1], code: 'checks_failed' }] } });
    expect(typeof (step!.detail as { skipped: { message: string }[] }).skipped[0].message).toBe('string');
    // the refused item left no run_history row on its line
    expect(await adminSql(`select 1 from public.run_history h join public.workflow_runs r on r.id = h.run_id where r.row_id = $1 and h.transition_key = 'close_system'`, [ids[1]])).toHaveLength(0);
  });

  test('6. FOR_EACH_MAX + 1 items is for_each_too_many and writes nothing', async () => {
    const before = await count(lines);
    const o = await newOrder();
    const r = await fire(o.run, 'add_lines', { lines: Array.from({ length: FOR_EACH_MAX + 1 }, (_, i) => ({ title: `big${i}` })) });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('for_each_too_many');
    expect(await count(lines)).toBe(before);
    expect(await stateOf(o.run)).toBe('start');
  });

  // (a null list cannot get here through the function: its output type refuses null first, type_mismatch; the unit test covers null)
  test('7. an empty or missing list succeeds with count 0', async () => {
    for (const input of [{ lines: [] }, {}]) {
      const before = await count(lines);
      const o = await newOrder();
      ok(await fire(o.run, 'add_lines', input));
      expect(await count(lines)).toBe(before);
      expect(await stepOf(o.run, 'add_lines', 'lines')).toMatchObject({ status: 'passed', detail: { count: 0, skipped: [] } });
    }
  });

  test('8. a later effect reads {{effects.<key>.count}} into a column', async () => {
    const o = await newOrder();
    ok(await fire(o.run, 'add_lines', { lines: [{ title: 'c1' }, { title: 'c2' }] }));
    const summaries = (await rowsOf(logs, ['kind'])).filter((l) => l.kind!.startsWith('count='));
    expect(summaries.at(-1)!.kind).toBe('count=2');
  });

  test('9. 50 items, each row starting a workflow with two start effects, fit the per-item budget', async () => {
    const o = await newOrder();
    ok(await fire(o.run, 'add_lines', { lines: Array.from({ length: 50 }, (_, i) => ({ title: `m${i}` })) }));
    const made = (await rowsOf(lines, ['order_ref'])).filter((r) => r.order_ref === o.row);
    expect(made).toHaveLength(50);
    const logRows = (await rowsOf(logs, ['line'])).filter((l) => made.some((m) => m.id === l.line));
    expect(logRows).toHaveLength(100);
    expect(await stepOf(o.run, 'add_lines', 'lines')).toMatchObject({ detail: { count: 50 } });
  });

  test('10. one row event and one row_history entry per written row', async () => {
    const o = await newOrder();
    ok(await fire(o.run, 'add_tags', { lines: [{ title: 'g1' }, { title: 'g2' }, { title: 'g3' }] }));
    const made = (await rowsOf(tags, ['label'])).filter((r) => ['g1', 'g2', 'g3'].includes(r.label!));
    expect(made).toHaveLength(3);
    for (const r of made) {
      const hist = await adminSql<{ origin: string }>(`select origin from public.row_history where workspace_id = $1 and table_id = $2 and row_id = $3`, [ws, tags, r.id]);
      expect(hist).toHaveLength(1);
      const events = (await readQueue('wb_events', r.id!)).filter((m) => m.kind.startsWith('row.'));
      expect(events.map((m) => m.kind)).toEqual(['row.created']);
    }
  });
});
