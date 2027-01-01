// Tracing write side: one trace per user action, kept across retry, and the two 409s through the API.
import type { InvokerDTO, TypeSchema } from '@wb/types';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeModule, makeWorkflow, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { drainQueue } from '../support/jobs';

const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });
const obj = (properties: Record<string, TypeSchema>, required: string[]): TypeSchema => ({ type: 'object', 'x-wb-type': 'object', properties, required });

describe('[engine] tracing write side', () => {
  let t: TestApp;
  let ws: string;
  let po: string;
  let hook: string;
  let secret: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    ({ workflowId: po } = await makeWorkflow(ws, 'alice', {
      key: 'po',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    }));
    await adminSql(`update public.workflow_versions set input_schema = $2::jsonb where workflow_id = $1 and status = 'published'`, [po, JSON.stringify(obj({ order_id: text() }, ['order_id']))]);
    const created = await as('alice').post(`/v1/workflows/${po}/invokers`).send({ kind: 'webhook', mode: 'start', config: { inputSchema: obj({ order_id: text() }, ['order_id']) } });
    expect(created.status).toBe(201);
    hook = (created.body as InvokerDTO).id;
    secret = (await as('alice').post(`/v1/invokers/${hook}/secret`)).body.secret;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a webhook call is one trace: event, run and every job carry the same trace_id', async () => {
    const r = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({ order_id: 'T-1' });
    expect(r.status).toBe(202);
    await drainQueue('wb_jobs');
    const [ev] = await adminSql<{ trace_id: string | null }>(`select trace_id from public.events where id = $1`, [r.body.eventId]);
    expect(ev.trace_id).toEqual(expect.any(String));
    const runs = await adminSql<{ id: string; trace_id: string | null }>(`select id, trace_id from public.workflow_runs where workflow_id = $1 and context ->> 'order_id' = 'T-1'`, [po]);
    expect(runs).toHaveLength(1);
    expect(runs[0].trace_id).toBe(ev.trace_id);
    const jobs = await adminSql<{ trace_id: string | null }>(`select trace_id from public.jobs where workspace_id = $1 and (event_id = $2 or run_id = $3)`, [ws, r.body.eventId, runs[0].id]);
    expect(jobs.length).toBeGreaterThan(0);
    for (const j of jobs) expect(j.trace_id).toBe(ev.trace_id);
    const links = await adminSql<{ from_kind: string; to_kind: string }>(`select from_kind, to_kind from public.trace_links where workspace_id = $1 and trace_id = $2`, [ws, ev.trace_id]);
    expect(links.length).toBeGreaterThan(0);
    // no orphan job edges: every link that names a job names a ledger row (a job that has no row is not a parent)
    const orphans = await adminSql(
      `select l.from_id, l.to_id from public.trace_links l where l.workspace_id = $1 and l.trace_id = $2
         and ((l.from_kind = 'job' and not exists (select 1 from public.jobs j where j.workspace_id = l.workspace_id and j.id = l.from_id))
           or (l.to_kind = 'job' and not exists (select 1 from public.jobs j where j.workspace_id = l.workspace_id and j.id = l.to_id)))`,
      [ws, ev.trace_id],
    );
    expect(orphans).toEqual([]);
  });

  test('retry keeps the job trace; an expired payload is a 409 payload_expired', async () => {
    const [job] = await adminSql<{ id: string; trace_id: string }>(`select id, trace_id from public.jobs where workspace_id = $1 and trace_id is not null limit 1`, [ws]);
    await adminSql(`update public.jobs set status = 'dead', phase = 'pending' where id = $1`, [job.id]);
    const ok = await as('alice').post(`/v1/jobs/${job.id}/retry`);
    expect(ok.status).toBe(200);
    const [after] = await adminSql<{ trace_id: string }>(`select trace_id from public.jobs where id = $1`, [job.id]);
    expect(after.trace_id).toBe(job.trace_id);
    await adminSql(`update public.jobs set status = 'dead', payload_expired_at = now() where id = $1`, [job.id]);
    const gone = await as('alice').post(`/v1/jobs/${job.id}/retry`);
    expect(gone.status).toBe(409);
    expect(gone.body.code).toBe('payload_expired');
  });

  test('a record prefix already used in the workspace is a 409 record_prefix_taken', async () => {
    const m = await makeModule(ws, 'alice', 'prefixes');
    const a = await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'vendors', name: 'Vendors', recordPrefix: 'VND' });
    expect(a.status).toBe(201);
    const b = await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'vendors2', name: 'Vendors 2', recordPrefix: 'VND' });
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('record_prefix_taken');
  });
});
