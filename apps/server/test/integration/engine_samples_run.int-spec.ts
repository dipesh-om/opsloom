// SP2-02 slice 3: POST /v1/workflows/:id/samples/run: a suite run over saved samples, statuses and keys only.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, grantPermissionRole, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkflowFixture, makeWorkspace, setColumnLevel, setRoleKeys } from '../support/factories';
import { as } from '../support/http';

const SSN = '123-45-6789';

describe('[engine] sample suite run', () => {
  let t: TestApp;
  let ws: string;
  let seq = 0;

  const insert = async (wf: string, name: string, over: Record<string, unknown> = {}): Promise<string> => {
    const r = await adminSql<{ id: string }>(
      `insert into workflow_test_samples (workspace_id, workflow_id, name, transition_key, row_snapshot, input, actor, expected, from_run)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [ws, wf, name, (over.transitionKey as string) ?? 'approve', JSON.stringify(over.rowSnapshot ?? {}), JSON.stringify(over.input ?? {}), JSON.stringify(over.actor ?? { roles: [], attributes: {} }), JSON.stringify(over.expected ?? {}), over.fromRun ?? false],
    );
    return r[0].id;
  };
  const run = (who: Parameters<typeof as>[0], wf: string, body: Record<string, unknown> = {}) => as(who).post(`/v1/workflows/${wf}/samples/run`).send(body);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'ops', []);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('stage 1 follows the saved actor: roles and the transition condition; pass and fail against expected', async () => {
    const f = await makeWorkflowFixture(ws, {
      status: 'published',
      transitions: [{ key: 'approve', allowedRoles: ['ops'], condition: { '>=': [{ var: 'row.amount' }, 10] } }],
    });
    const good = await insert(f.id, 'a good', { rowSnapshot: { amount: 50 }, actor: { roles: ['ops'], attributes: {} }, expected: { committed: true, stages: { access: 'passed' } } });
    const wrongRole = await insert(f.id, 'b wrong role', { rowSnapshot: { amount: 50 }, actor: { roles: ['viewer'], attributes: {} }, expected: { stages: { access: 'passed' } } });
    const expectedFail = await insert(f.id, 'c expected fail', { rowSnapshot: { amount: 1 }, actor: { roles: ['ops'], attributes: {} }, expected: { committed: false, stages: { access: 'failed' } } });
    const r = await run('alice', f.id);
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.body as { sampleId: string; stages: { stage: string; keys: string[] }[] }[]).map((x) => [x.sampleId, x]));
    expect(by[good]).toMatchObject({ outcome: 'pass', committed: true });
    expect(by[wrongRole]).toMatchObject({ outcome: 'fail', committed: false });
    expect(by[wrongRole].stages[0]).toMatchObject({ stage: 'access', expected: 'passed', actual: 'failed', keys: ['transition_role'], ok: false });
    expect(by[expectedFail]).toMatchObject({ outcome: 'pass', committed: false });
    expect(by[expectedFail].stages[0].keys).toEqual(['transition_condition']);
    const only = await run('alice', f.id, { sampleIds: [good] });
    expect((only.body as unknown[]).length).toBe(1);
  });

  test('an input key never shadows a snapshot column: the rule reads row.salary, not input.salary', async () => {
    const f = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    await adminSql(`update public.transitions set checks = $2::jsonb where id = $1`, [f.transitions.approve, JSON.stringify([{ key: 'rich', label: 'Rich', rule: { '>': [{ var: 'row.salary' }, 50000] }, message: 'low', severity: 'block' }])]);
    const actor = { roles: ['ops'], attributes: {} };
    const high = await insert(f.id, 'high row, low input', { rowSnapshot: { salary: 60000 }, input: { salary: 1 }, actor, expected: { committed: true, stages: { checks: 'passed' } } });
    const low = await insert(f.id, 'low row, high input', { rowSnapshot: { salary: 10 }, input: { salary: 999999 }, actor, expected: { committed: false, stages: { checks: 'failed' } } });
    const r = await run('alice', f.id);
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.body as { sampleId: string; stages: { stage: string; keys: string[] }[] }[]).map((x) => [x.sampleId, x]));
    expect(by[high]).toMatchObject({ outcome: 'pass', committed: true });
    expect(by[low]).toMatchObject({ outcome: 'pass', committed: false });
    expect(by[low].stages.find((x) => x.stage === 'checks')?.keys).toEqual(['rich']);
  });

  test('the saved actor id is what actor.id reads in the transition condition', async () => {
    const f = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'], condition: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } }] });
    const base = { rowSnapshot: { created_by: 'u-1' } };
    const same = await insert(f.id, 'same', { ...base, actor: { id: 'u-1', roles: ['ops'], attributes: {} }, expected: { committed: true } });
    const diff = await insert(f.id, 'diff', { ...base, actor: { id: 'u-2', roles: ['ops'], attributes: {} }, expected: { committed: false } });
    const noid = await insert(f.id, 'noid', { ...base, actor: { roles: ['ops'], attributes: {} }, expected: { committed: false } });
    const r = await run('alice', f.id);
    expect(Object.fromEntries((r.body as { sampleId: string; outcome: string }[]).map((x) => [x.sampleId, x.outcome]))).toEqual({ [same]: 'pass', [diff]: 'pass', [noid]: 'pass' });
  });

  test('assignee and a derived-list condition are reported skipped, not passed or failed', async () => {
    const f = await makeWorkflowFixture(ws, {
      status: 'published',
      transitions: [
        { key: 'approve', allowedRoles: ['ops'], requireAssignee: true },
        { key: 'escalate', allowedRoles: ['ops'], condition: { in: [{ var: 'row.owner' }, { var: 'actor.reports.direct' }] } },
      ],
    });
    const actor = { roles: ['ops'], attributes: {} };
    await insert(f.id, 'assignee', { transitionKey: 'approve', actor });
    await insert(f.id, 'derived', { transitionKey: 'escalate', actor });
    const r = await run('alice', f.id);
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.body as { name: string; outcome: string; committed: boolean; stages: { stage: string; actual: string; keys: string[] }[] }[]).map((x) => [x.name, x]));
    expect(by.assignee.stages[0]).toMatchObject({ stage: 'access', actual: 'passed', keys: ['skipped:require_assignee'] });
    expect(by.derived.stages[0]).toMatchObject({ stage: 'access', actual: 'passed', keys: ['skipped:derived_list'] });
    expect(by.derived.committed).toBe(true);
  });

  test('a missing transition is stale, never an error; unknown ids are ignored', async () => {
    const f = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: [] }] });
    const gone = await insert(f.id, 'gone', { transitionKey: 'removed' });
    const r = await run('alice', f.id, { sampleIds: [gone, '00000000-0000-4000-8000-000000000000'] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([{ sampleId: gone, name: 'gone', transitionKey: 'removed', outcome: 'stale', committed: null, stages: [] }]);
  });

  test('only a designer runs a suite; another workspace cannot; the run is rate limited and audited without values', async () => {
    const f = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const sid = await insert(f.id, 'one', { rowSnapshot: { secret_note: 'ZZZ-VALUE' }, actor: { roles: ['ops'], attributes: {} }, expected: { committed: true } });
    expect((await run('bob', f.id)).status).toBe(403);
    const other = await makeWorkspace('carol');
    expect(other.id).not.toBe(ws);
    expect([403, 404]).toContain((await run('carol', f.id)).status);
    expect((await run('alice', f.id)).status).toBe(200);
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = 'workflow.sample.run' and target_id = $2`, [ws, f.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0].data).toMatchObject({ sampleIds: [sid], outcomes: { pass: 1, fail: 0, stale: 0, restricted: 0 } });
    expect(JSON.stringify(audit[0].data)).not.toContain('ZZZ-VALUE');
    let last = 0;
    for (let i = 0; i < 15 && last !== 429; i++) last = (await run('alice', f.id)).status;
    expect(last).toBe(429);
  });

  describe('from-run samples hold data the reader may not see', () => {
    let wf: string;
    let runId: string;
    beforeAll(async () => {
      await setRoleKeys(ws, 'bob', ['ops']);
      await addRole(ws, 'viewer', []);
      await setRoleKeys(ws, 'carol', ['viewer']);
      await grantPermissionRole(ws, 'dave', 'access_admin', ['manage_access', 'design_workflows']);
      const tbl = await makeTable(ws, 'alice', `samples_run_people_${++seq}`, [colReq('text', { key: 'name' }), colReq('number', { key: 'salary' }), colReq('text', { key: 'ssn' })]);
      await setColumnLevel(ws, tbl.id, 'salary', 'ops', 'hidden');
      const n = ++seq;
      const w = await makeWorkflow(ws, 'alice', {
        key: `samples_run_${n}`,
        states: [
          { key: 'start', name: 'Start', kind: 'initial' },
          { key: 'done', name: 'Done', kind: 'final' },
        ],
        transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: tbl.id, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
      });
      wf = w.workflowId;
      expect((await as('alice').put(`/v1/workflows/${wf}/access/ops`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
      const statusColumnId = ((await as('alice').get(`/v1/workflows/${wf}`)).body as { statusColumnId: string }).statusColumnId;
      const row = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'Acme', salary: 98765, ssn: SSN } });
      expect((await as('alice').put(`/v1/workflows/${wf}/access/viewer`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
      runId = (await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} })).body.id as string;
    });

    test('the creator runs it (statuses and keys only); another designer gets restricted with no stages', async () => {
      const saved = await as('alice').post(`/v1/workflows/${wf}/samples/from-dry-run`).send({ name: 'mine', runId, transitionKey: 'approve', input: { salary: 1 } });
      expect(saved.status).toBe(201);
      const mine = await run('alice', wf);
      expect(mine.status).toBe(200);
      expect(mine.body).toHaveLength(1);
      expect(mine.body[0]).toMatchObject({ sampleId: saved.body.id, outcome: 'pass', committed: true });
      const bobRun = await run('bob', wf);
      const carolRun = await run('carol', wf);
      const daveRun = await run('dave', wf);
      for (const body of [mine.body, bobRun.body, carolRun.body, daveRun.body]) {
        const json = JSON.stringify(body);
        expect(json).not.toContain('98765');
        expect(json).not.toContain(SSN);
        expect(json).not.toContain('Acme');
      }
      const restricted = [{ sampleId: saved.body.id, name: 'mine', transitionKey: 'approve', outcome: 'restricted', committed: null, stages: [] }];
      for (const r of [bobRun, carolRun]) {
        expect(r.status).toBe(200);
        expect(r.body).toEqual(restricted);
      }
      // a manage_access holder who did not save it gets the full run, statuses and keys only
      expect(daveRun.status).toBe(200);
      expect(daveRun.body[0]).toMatchObject({ sampleId: saved.body.id, outcome: 'pass', committed: true });
      expect(daveRun.body[0].stages.length).toBeGreaterThan(0);
    });

    test('the run rate limit is per user: one designer exhausting it does not block another', async () => {
      let last = 0;
      for (let i = 0; i < 15 && last !== 429; i++) last = (await run('alice', wf)).status;
      expect(last).toBe(429);
      expect((await run('bob', wf)).status).toBe(200);
    });
  });
});
