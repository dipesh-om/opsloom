import {
  EmitterDTOSchema,
  EventTypeDTOSchema,
  InvokerDTOSchema,
  PageSchema,
  RunDetailDTOSchema,
  RunDTOSchema,
  RunSummaryDTOSchema,
  StateDTOSchema,
  StateTimerSchema,
  TableWorkflowDTOSchema,
  TransitionDTOSchema,
  ValidationReportSchema,
  WorkflowDTOSchema,
  WorkflowGraphDTOSchema,
  WorkflowSummaryDTOSchema,
  WorkflowVersionDTOSchema,
} from '@wb/types';
import { AvailableTransitionDTOSchema, EventDTOSchema, JobDTOSchema, RecentRunDTOSchema, TaskDTOSchema, TransitionResultSchema } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { adminSql } from '../support/db';
import { as, http } from '../support/http';

describe('[engine] definition contracts', () => {
  let t: TestApp;
  let ws: string;
  let wf: z.infer<typeof WorkflowDTOSchema>;
  let versionId: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/workflows matches WorkflowDTO', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'contract', name: 'Contract', description: 'd' });
    expect(r.status).toBe(201);
    wf = WorkflowDTOSchema.parse(r.body);
    versionId = wf.versions[0].id;
  });

  test('GET /v1/workspaces/:ws/workflows matches WorkflowSummaryDTO[]', async () => {
    const r = await as('alice').get(`/v1/workspaces/${ws}/workflows`);
    expect(r.status).toBe(200);
    expect(z.array(WorkflowSummaryDTOSchema).parse(r.body)).toHaveLength(1);
  });

  test('GET and PATCH /v1/workflows/:id match WorkflowDTO', async () => {
    expect(WorkflowDTOSchema.parse((await as('alice').get(`/v1/workflows/${wf.id}`)).body).id).toBe(wf.id);
    const p = await as('alice').patch(`/v1/workflows/${wf.id}`).send({ correlationPath: 'order_id' });
    expect(p.status).toBe(200);
    expect(WorkflowDTOSchema.parse(p.body).correlationPath).toBe('order_id');
  });

  test('POST /v1/workflows/:id/draft matches WorkflowVersionDTO', async () => {
    const r = await as('alice').post(`/v1/workflows/${wf.id}/draft`);
    expect(r.status).toBe(200);
    expect(WorkflowVersionDTOSchema.parse(r.body).id).toBe(versionId);
  });

  test('GET /v1/workflow-versions/:id matches WorkflowGraphDTO', async () => {
    const r = await as('alice').get(`/v1/workflow-versions/${versionId}`);
    expect(r.status).toBe(200);
    const g = WorkflowGraphDTOSchema.parse(r.body);
    expect(g.states).toHaveLength(2);
  });

  test('POST /v1/workflow-versions/:id/validate matches ValidationReport', async () => {
    const r = await as('alice').post(`/v1/workflow-versions/${versionId}/validate`);
    expect(r.status).toBe(200);
    expect(ValidationReportSchema.parse(r.body)).toEqual({ ok: true, problems: [] });
  });

  test('states, transitions, emitters and timers match their DTOs', async () => {
    const st = await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send({ key: 'mid', name: 'Mid', kind: 'normal' });
    expect(st.status).toBe(201);
    const state = StateDTOSchema.parse(st.body);
    expect(StateDTOSchema.parse((await as('alice').patch(`/v1/states/${state.id}`).send({ color: '#000' })).body).color).toBe('#000');

    const tr = await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'mid' });
    expect(tr.status).toBe(201);
    const transition = TransitionDTOSchema.parse(tr.body);
    expect(TransitionDTOSchema.parse((await as('alice').patch(`/v1/transitions/${transition.id}`).send({ name: 'Go on' })).body).name).toBe('Go on');

    const em = await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send({
      emitOn: 'transition', target: 'notify', config: {}, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, transitionKey: 'go',
    });
    expect(em.status).toBe(201);
    const emitter = EmitterDTOSchema.parse(em.body);
    expect(EmitterDTOSchema.parse((await as('alice').patch(`/v1/emitters/${emitter.id}`).send({ enabled: false })).body).enabled).toBe(false);

    const tm = await as('alice').post(`/v1/workflow-versions/${versionId}/timers`).send({ key: 't', stateKey: 'mid', afterMinutes: 5, businessHours: false, action: 'notify', transitionKey: null, roles: [] });
    expect(tm.status).toBe(201);
    const timer = StateTimerSchema.parse(tm.body);
    expect(StateTimerSchema.parse((await as('alice').patch(`/v1/timers/${timer.id}`).send({ afterMinutes: 6 })).body).afterMinutes).toBe(6);

    for (const path of [`/v1/timers/${timer.id}`, `/v1/emitters/${emitter.id}`, `/v1/transitions/${transition.id}`, `/v1/states/${state.id}`]) {
      expect((await as('alice').delete(path)).status).toBe(204);
    }
  });

  test('bindings and publish match TableWorkflowDTO and WorkflowVersionDTO', async () => {
    const table = await makeTable(ws, 'alice', 'contract_orders', [colReq('text', { key: 'name' })]);
    const b = await as('alice')
      .post(`/v1/tables/${table.id}/workflows`)
      .send({ workflowKey: 'contract_bound', workflowName: 'Bound', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(b.status).toBe(201);
    const binding = TableWorkflowDTOSchema.parse(b.body);
    const patched = await as('alice').patch(`/v1/table-workflows/${binding.id}`).send({ restartPolicy: 'when_final' });
    expect(patched.status).toBe(200);
    expect(TableWorkflowDTOSchema.parse(patched.body).restartPolicy).toBe('when_final');
    const draft = (await as('alice').get(`/v1/workflows/${binding.workflowId}`)).body.draftVersionId as string;
    const pub = await as('alice').post(`/v1/workflow-versions/${draft}/publish`);
    expect(pub.status).toBe(200);
    expect(WorkflowVersionDTOSchema.parse(pub.body)).toMatchObject({ id: draft, status: 'published' });
  });

  test('PATCH /v1/workflow-versions/:id matches WorkflowVersionDTO (200 draft), 409 published, 403 without design rights, 404 unknown', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'contract_version_patch', name: 'VP' });
    const draft = (created.body as { versions: { id: string }[] }).versions[0].id;
    const startChecks = [{ key: 'c', label: 'C', rule: { '>': [{ var: 'input.n' }, 0] }, message: 'n must be positive', severity: 'block' }];
    const ok = await as('alice').patch(`/v1/workflow-versions/${draft}`).send({ startChecks });
    expect(ok.status).toBe(200);
    const dto = WorkflowVersionDTOSchema.parse(ok.body);
    expect(dto).toMatchObject({ id: draft, status: 'draft' });
    expect(dto.startChecks).toHaveLength(1);
    expect((await as('carol').patch(`/v1/workflow-versions/${draft}`).send({ startChecks: [] })).status).toBe(403);
    expect((await as('alice').patch(`/v1/workflow-versions/00000000-0000-4000-8000-000000000000`).send({ startChecks: [] })).status).toBe(404);
    expect((await as('alice').post(`/v1/workflow-versions/${draft}/publish`)).status).toBe(200);
    const locked = await as('alice').patch(`/v1/workflow-versions/${draft}`).send({ startChecks: [] });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('workflow_locked');
  });

  test('runs: start, list, detail and cancel match RunDTO, Page<RunSummaryDTO> and RunDetailDTO', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'contract_runs', name: 'Runs' });
    const draft = (created.body as { versions: { id: string }[] }).versions[0].id;
    expect((await as('alice').post(`/v1/workflow-versions/${draft}/publish`)).status).toBe(200);
    const started = await as('alice').post(`/v1/workflows/${created.body.id}/runs`).send({ input: { a: 1 } });
    expect(started.status).toBe(201);
    const run = RunDTOSchema.parse(started.body);
    const page = PageSchema(RunSummaryDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ workflow: created.body.id })).body);
    expect(page.items.map((r) => r.id)).toEqual([run.id]);
    const detail = RunDetailDTOSchema.parse((await as('alice').get(`/v1/runs/${run.id}`)).body);
    expect(detail.history).toHaveLength(1);
    const cancelled = await as('alice').post(`/v1/runs/${run.id}/cancel`).send({});
    expect(cancelled.status).toBe(200);
    expect(RunDTOSchema.parse(cancelled.body).status).toBe('cancelled');
  });
  test('invokers, secret, webhook and event types match InvokerDTO, EventTypeDTO and the 202 body', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'contract_invokers', name: 'Invokers' });
    const wfId = (created.body as { id: string }).id;
    const draft = (created.body as { versions: { id: string }[] }).versions[0].id;
    expect((await as('alice').post(`/v1/workflow-versions/${draft}/publish`)).status).toBe(200);
    const inv = await as('alice').post(`/v1/workflows/${wfId}/invokers`).send({ kind: 'webhook', mode: 'start', config: {} });
    expect(inv.status).toBe(201);
    const dto = InvokerDTOSchema.parse(inv.body);
    expect(dto).toMatchObject({ kind: 'webhook', hasSecret: false });
    expect(z.array(InvokerDTOSchema).parse((await as('alice').get(`/v1/workflows/${wfId}/invokers`)).body)).toHaveLength(1);
    const patched = await as('alice').patch(`/v1/invokers/${dto.id}`).send({ enabled: false });
    expect(patched.status).toBe(200);
    expect(InvokerDTOSchema.parse(patched.body).enabled).toBe(false);
    await as('alice').patch(`/v1/invokers/${dto.id}`).send({ enabled: true });
    const secret = await as('alice').post(`/v1/invokers/${dto.id}/secret`);
    expect(secret.status).toBe(200);
    expect(z.object({ secret: z.string() }).parse(secret.body).secret).toHaveLength(48);
    const hook = await http().post(`/v1/invokers/${dto.id}/webhook`).set('x-invoker-secret', secret.body.secret).send({ a: 1 });
    expect(hook.status).toBe(202);
    expect(z.object({ eventId: z.string() }).parse(hook.body).eventId).toEqual(expect.any(String));
    expect((await as('alice').delete(`/v1/invokers/${dto.id}`)).status).toBe(204);

    const et = await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'contract_evt', name: 'Evt', payloadSchema: null });
    expect(et.status).toBe(201);
    expect(EventTypeDTOSchema.parse(et.body)).toMatchObject({ key: 'contract_evt', payloadSchema: null });
    expect(z.array(EventTypeDTOSchema).parse((await as('carol').get(`/v1/workspaces/${ws}/event-types`)).body).map((e) => e.key)).toContain('contract_evt');
  });
});

// Track D Task 18: the run-side endpoints (tasks, transitions, ledgers) against their schemas.
describe('[engine] run contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('my-tasks, recent-runs, available-transitions and fire match TaskDTO, RecentRunDTO, AvailableTransitionDTO and TransitionResult', async () => {
    const { workflowId } = await makeWorkflow(ws, 'alice', {
      key: 'contract_tasks',
      states: [
        { key: 'open', name: 'Open', kind: 'initial' },
        { key: 'closed', name: 'Closed', kind: 'final' },
      ],
      transitions: [{ key: 'close', name: 'Close', fromStateKey: 'open', toStateKey: 'closed' }],
    });
    const started = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {} });
    expect(started.status).toBe(201);
    const run = RunDTOSchema.parse(started.body);

    const tasks = PageSchema(TaskDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/my-tasks`).query({ workflow: workflowId })).body);
    expect(tasks.items.map((i) => i.run.id)).toEqual([run.id]);
    expect(tasks.items[0].row).toBeNull();
    expect(tasks.items[0].transitions.map((x) => x.key)).toEqual(['close']);
    expect(tasks.nextCursor).toBeNull();

    const recent = PageSchema(RecentRunDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/recent-runs`).query({ status: 'running' })).body);
    expect(recent.items.map((r) => r.id)).toEqual([run.id]);
    expect(recent.items[0].recordTitle).toBeNull(); // standalone run: no record

    const avail = z.array(AvailableTransitionDTOSchema).parse((await as('alice').get(`/v1/runs/${run.id}/available-transitions`)).body);
    expect(avail.map((x) => x.key)).toEqual(['close']);

    const fired = await as('alice').post(`/v1/runs/${run.id}/transitions/close`).send({ input: {} });
    expect(fired.status).toBe(200);
    expect(TransitionResultSchema.parse(fired.body).committed).toBe(true);
    expect(PageSchema(TaskDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/my-tasks`)).body).items).toEqual([]);
  });

  test('events and jobs ledgers and job retry match Page<EventDTO>, Page<JobDTO> and JobDTO', async () => {
    expect(PageSchema(EventDTOSchema).safeParse((await as('alice').get(`/v1/workspaces/${ws}/events`)).body).success).toBe(true);
    const [job] = await adminSql<{ id: string }>(
      `insert into public.jobs (workspace_id, kind, queue, status, idempotency_key) values ($1, 'notify', 'wb_jobs', 'dead', 'contract-retry') returning id`,
      [ws],
    );
    const page = PageSchema(JobDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/jobs`).query({ status: 'dead' })).body);
    expect(page.items.map((j) => j.id)).toContain(job.id);
    const retried = await as('alice').post(`/v1/jobs/${job.id}/retry`);
    expect(retried.status).toBe(200);
    expect(JobDTOSchema.parse(retried.body).status).toBe('pending');
    // a member without monitor_runs is refused
    expect((await as('carol').get(`/v1/workspaces/${ws}/jobs`)).status).toBe(403);
  });

  test('my-tasks and recent-runs reject a malformed query or cursor with the error envelope', async () => {
    for (const path of ['my-tasks', 'recent-runs']) {
      const bad = await as('alice').get(`/v1/workspaces/${ws}/${path}`).query({ before: 'garbage' });
      expect([bad.status, bad.body.code]).toEqual([400, 'invalid_cursor']);
      expect((await as('alice').get(`/v1/workspaces/${ws}/${path}`).query({ limit: 0 })).status).toBe(422);
      expect((await as('alice').get(`/v1/workspaces/${ws}/${path}`).query({ nope: 1 })).status).toBe(422);
    }
  });
});
