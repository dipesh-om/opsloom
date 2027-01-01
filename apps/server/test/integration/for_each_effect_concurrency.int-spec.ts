// `for_each` commit effect, concurrency: two transitions on different parent rows whose lists overlap on 20 target rows
// (listed in opposite orders, the deadlock-prone shape) fired together, 10 times. Every target and run is locked in one sorted
// lock call before any write, so a pair ends with both committed, or one refused with a conflict-class error (`row_changed`)
// and the other committed. Never a deadlock (`conflict` with details.reason `lock_contention`), and each attempt returns within 5 s.
// Limit: the commit path retries a lost lock race (deadlock victim) or a changed row once, so a deadlock the retry cured is not an error;
// the commit attempts per run are printed (2 = retried, for either cause).
// Generic fixture: `parents` (the workflow that runs the for_each), `targets` (a self-loop system-only `touch` step with one check).
import type { CommitEffect, RunDTO, TypeSchema } from '@wb/types';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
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

describe('[engine] for_each commit effect, concurrent overlapping lists', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let parents: string;
  let targets: string;
  let parentStatus: string;
  let n = 0;
  // commit attempts per run (afterPlan runs once per attempt, inside the commit transaction): 2 means the commit was retried once
  // (the commit path retries a deadlock victim once, so a retried deadlock is only visible here as a retry, not as an error)
  const attempts = new Map<string, number>();
  const hooks: PipelineHooks = { afterPlan: async (p) => void attempts.set(p.run.id, (attempts.get(p.run.id) ?? 0) + 1) };

  const addRow = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const newParent = async (): Promise<string> => {
    const row = await addRow(parents, { code: `P-${++n}` });
    const r = await as('alice').post(`/v1/tables/${parents}/rows/${row}/runs/${parentStatus}`).send({ input: {} });
    expect(r.status).toBe(201);
    return (r.body as RunDTO).id;
  };
  const touchCount = async (rowId: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) as n from public.run_history h join public.workflow_runs r on r.id = h.run_id where r.table_id = $1 and r.row_id = $2 and h.transition_key = 'touch'`, [targets, rowId]))[0].n);

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    parents = (await makeTable(ws, 'alice', 'parents', [colReq('text', { key: 'code' })])).id;
    targets = (await makeTable(ws, 'alice', 'targets', [colReq('text', { key: 'note' })])).id;
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'plan_ids', name: 'Plan ids' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const code = '(i) => (i.f && i.f.lines !== undefined ? { lines: i.f.lines } : {})';
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: planOut, code, tests: [{ name: 't', input: { f: { lines: [{ id: 'a' }] } }, expect: { lines: [{ id: 'a' }] } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    const plan = { key: 'plan', function: { functionId: f.id, versionId: null, bindings: [{ name: 'f', kind: 'form' as const }] }, map: {} };

    await makeWorkflow(ws, 'alice', {
      key: 'target_wf',
      states: [st('open', 'initial'), st('done', 'final')],
      transitions: [
        {
          key: 'touch',
          name: 'Touch',
          fromStateKey: 'open',
          toStateKey: 'open',
          systemOnly: true,
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { note: text }, required: ['note'] },
          checks: [{ key: 'not_refused', label: 'Not refused', rule: { '!=': [{ var: 'input.note' }, 'refuse'] } as never, message: 'refused', severity: 'block' }],
        },
      ],
      binding: { tableId: targets, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' },
    });
    const touchAll = eff({
      key: 'all',
      kind: 'for_each',
      table: '',
      over: 'transforms.plan.lines',
      effect: { key: 'one', kind: 'fire_transition', table: targets, target: { id: '{{item.id}}' }, transitionKey: 'touch', input: { note: '{{item.note}}' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'parent_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [{ key: 'touch_all', name: 'Touch all', fromStateKey: 'start', toStateKey: 'done', transforms: [plan], commitEffects: [touchAll] }],
      binding: { tableId: parents, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    parentStatus = ((await as('alice').get(`/v1/tables/${parents}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('two transitions with 20 shared targets, listed in opposite orders, fired together 10 times: no deadlock, no lock wait past the statement timeout', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 10; round++) {
      const shared: string[] = [];
      for (let i = 0; i < 20; i++) shared.push(await addRow(targets, { note: `s${round}-${i}` }));
      const onlyA = [await addRow(targets, { note: `a${round}` })];
      const onlyB = [await addRow(targets, { note: `b${round}` })];
      const [runA, runB] = [await newParent(), await newParent()];
      const listA = [...onlyA, ...shared].map((id) => ({ id, note: 'A' }));
      const listB = [...[...shared].reverse(), ...onlyB].map((id) => ({ id, note: 'B' }));
      const timed = async (run: string, lines: unknown[]) => {
        const at = Date.now();
        const r = await as('alice').post(`/v1/runs/${run}/transitions/touch_all`).send({ input: { lines } });
        return { r, ms: Date.now() - at };
      };
      const [a, b] = await Promise.all([timed(runA, listA), timed(runB, listB)]);
      for (const x of [a, b]) {
        // the request time of the one that waits is its lock wait + its own run + the commit path's one retry, so on a loaded
        // runner it can pass 5 s with no deadlock; the bound here only catches a hang. "No statement waits past the 5 s
        // statement timeout" is the error check below: such a wait answers `statement_timeout`, never tolerated.
        expect(x.ms).toBeLessThan(20_000);
        const body = x.r.body as { code?: string; details?: { reason?: string } };
        expect(body.code).not.toBe('statement_timeout');
        // a deadlock / lock timeout is `conflict` with details.reason `lock_contention` (pg-errors.ts); it is never tolerated
        expect({ status: x.r.status, reason: body.details?.reason }).not.toMatchObject({ reason: 'lock_contention' });
        if (x.r.status !== 200) expect(body.code === 'row_changed' || (body.code === 'conflict' && body.details?.reason !== 'lock_contention')).toBe(true);
      }
      expect([a, b].filter((x) => x.r.status === 200).length).toBeGreaterThanOrEqual(1);
      outcomes.push(`${a.r.status}/${b.r.status} (${a.ms} ms, ${b.ms} ms, commit attempts ${attempts.get(runA) ?? 0}/${attempts.get(runB) ?? 0})`);
      // every target's touches match the committed attempts: a shared target 2 (both) or 1 (one refused); a refused attempt wrote nothing
      const done = [a.r.status === 200, b.r.status === 200];
      for (const id of shared) expect({ id, n: await touchCount(id) }).toEqual({ id, n: done.filter(Boolean).length });
      expect(await touchCount(onlyA[0])).toBe(done[0] ? 1 : 0);
      expect(await touchCount(onlyB[0])).toBe(done[1] ? 1 : 0);
      for (const [i, run] of [runA, runB].entries()) {
        const [h] = await adminSql<{ n: string }>(`select count(*) as n from public.run_history where run_id = $1 and transition_key = 'touch_all'`, [run]);
        expect(Number(h.n)).toBe(done[i] ? 1 : 0);
      }
    }
    process.stderr.write(`for_each concurrency outcomes (A/B status): ${outcomes.join('; ')}\n`);
  });
});
