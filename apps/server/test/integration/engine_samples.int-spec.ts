// SP2-02 slice 1: saved test samples of a workflow (CRUD under /v1/workflows/:id/samples), design rights only, audited, capped.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const body = (name: string, over: Record<string, unknown> = {}) => ({ name, transitionKey: 'approve', input: {}, actor: { roles: [], attributes: {} }, expected: {}, ...over });

describe('[engine] saved test samples', () => {
  let t: TestApp;
  let ws: string;
  let seq = 0;

  const workflow = async (): Promise<string> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `samples_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
    });
    return w.workflowId;
  };
  const audits = (action: string, wf: string) =>
    adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at, id`, [ws, action, wf]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('a designer saves, lists, renames and deletes a sample; the write is audited without values', async () => {
    const wf = await workflow();
    const made = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('big order', { input: { amount: 5, note: 'x' }, expected: { committed: true } }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ workflowId: wf, name: 'big order', transitionKey: 'approve', rowSnapshot: null, hiddenColumns: [], recordedCalls: {}, input: { amount: 5, note: 'x' }, expected: { committed: true } });
    const sid = made.body.id as string;
    expect((await as('alice').get(`/v1/workflows/${wf}/samples`)).body.map((s: { id: string }) => s.id)).toEqual([sid]);
    const upd = await as('alice').put(`/v1/workflows/${wf}/samples/${sid}`).send({ name: 'bigger order', input: { amount: 9 } });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: 'bigger order', input: { amount: 9 }, expected: { committed: true } });
    expect((await as('alice').delete(`/v1/workflows/${wf}/samples/${sid}`)).status).toBe(204);
    expect((await as('alice').get(`/v1/workflows/${wf}/samples`)).body).toEqual([]);
    expect((await as('alice').delete(`/v1/workflows/${wf}/samples/${sid}`)).status).toBe(404);
    expect((await audits('workflow.sample.saved', wf)).map((a) => a.data)).toEqual([{ sampleId: sid, name: 'big order', transitionKey: 'approve' }]);
    expect((await audits('workflow.sample.updated', wf)).length).toBe(1);
    expect((await audits('workflow.sample.deleted', wf)).length).toBe(1);
  });

  test('only a designer may read or write samples', async () => {
    const wf = await workflow();
    const made = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('mine'));
    expect(made.status).toBe(201);
    expect((await as('bob').get(`/v1/workflows/${wf}/samples`)).status).toBe(403);
    expect((await as('bob').post(`/v1/workflows/${wf}/samples`).send(body('theirs'))).status).toBe(403);
    expect((await as('bob').put(`/v1/workflows/${wf}/samples/${made.body.id}`).send({ name: 'x' })).status).toBe(403);
    expect((await as('bob').delete(`/v1/workflows/${wf}/samples/${made.body.id}`)).status).toBe(403);
    expect((await as('alice').get(`/v1/workflows/${wf}/samples`)).body).toHaveLength(1);
  });

  test('an unknown transition and a duplicate name are refused', async () => {
    const wf = await workflow();
    const bad = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('s', { transitionKey: 'nope' }));
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('validation_failed');
    expect((await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('same'))).status).toBe(201);
    const dup = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('same'));
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicate_key');
  });

  test('a client cannot plant a row snapshot or recorded calls', async () => {
    const wf = await workflow();
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('plant', { rowSnapshot: { salary: 1 }, recordedCalls: { a: 1 } }));
    expect(r.status).toBe(422);
  });

  test('secret-looking input keys are stored masked and reported', async () => {
    const wf = await workflow();
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('masked', { input: { amount: 1, api_key: 'sk_live_ABC', nested: { password: 'hunter2', ok: 1 } } }));
    expect(r.status).toBe(201);
    expect(r.body.input).toEqual({ amount: 1, api_key: '•••', nested: { password: '•••', ok: 1 } });
    expect([...r.body.maskedInputKeys].sort()).toEqual(['api_key', 'nested.password']);
    const stored = await adminSql<{ input: unknown }>(`select input from workflow_test_samples where id = $1`, [r.body.id]);
    expect(JSON.stringify(stored[0].input)).not.toMatch(/sk_live_ABC|hunter2/);
  });

  test('secret-looking actor attributes are stored masked too', async () => {
    const wf = await workflow();
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('actor', { actor: { roles: ['ops'], attributes: { region: 'eu', api_token: 'tok_live_ZZZ' } } }));
    expect(r.status).toBe(201);
    expect(r.body.actor).toEqual({ roles: ['ops'], attributes: { region: 'eu', api_token: '•••' } });
    expect(r.body.maskedInputKeys).toEqual(['actor.attributes.api_token']);
    const upd = await as('alice').put(`/v1/workflows/${wf}/samples/${r.body.id}`).send({ actor: { roles: [], attributes: { password: 'pw_ZZZ' } } });
    expect(upd.status).toBe(200);
    const stored = await adminSql<{ actor: unknown }>(`select actor from workflow_test_samples where id = $1`, [r.body.id]);
    expect(JSON.stringify(stored[0].actor)).not.toMatch(/tok_live_ZZZ|pw_ZZZ/);
  });

  test('a saved actor may carry an id label (data only); it round-trips, must be a short string, and a restricted reader still gets it only with the snapshot', async () => {
    const wf = await workflow();
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('with id', { actor: { id: 'user-42', roles: ['ops'], attributes: {} } }));
    expect(r.status).toBe(201);
    expect(r.body.actor).toEqual({ id: 'user-42', roles: ['ops'], attributes: {} });
    expect((await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('bad id', { actor: { id: '', roles: [], attributes: {} } }))).status).toBe(422);
    expect((await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('long id', { actor: { id: 'x'.repeat(101), roles: [], attributes: {} } }))).status).toBe(422);
    const upd = await as('alice').put(`/v1/workflows/${wf}/samples/${r.body.id}`).send({ actor: { roles: ['ops'], attributes: {} } });
    expect(upd.body.actor).toEqual({ roles: ['ops'], attributes: {} });
  });

  test('an oversized sample is a 422, not a 500', async () => {
    const wf = await workflow();
    const big = { blob: 'x'.repeat(300_000) };
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('big', { input: big }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
    const ok = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('small'));
    expect((await as('alice').put(`/v1/workflows/${wf}/samples/${ok.body.id}`).send({ input: big })).status).toBe(422);
  });

  test('a malformed sample id is not_found', async () => {
    const wf = await workflow();
    const put = await as('alice').put(`/v1/workflows/${wf}/samples/not-a-uuid`).send({ name: 'x' });
    expect(put.status).toBe(404);
    expect(put.body.code).toBe('not_found');
    expect((await as('alice').delete(`/v1/workflows/${wf}/samples/not-a-uuid`)).status).toBe(404);
  });

  test('a workflow keeps at most 50 samples', async () => {
    const wf = await workflow();
    await adminSql(
      `insert into workflow_test_samples (workspace_id, workflow_id, name, transition_key) select $1, $2, 's' || g, 'approve' from generate_series(1, 50) g`,
      [ws, wf],
    );
    const r = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('one too many'));
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('quota_exceeded');
  });

  test('concurrent saves cannot push a workflow past 50 samples', async () => {
    const wf = await workflow();
    await adminSql(`insert into workflow_test_samples (workspace_id, workflow_id, name, transition_key) select $1, $2, 's' || g, 'approve' from generate_series(1, 47) g`, [ws, wf]);
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => as('alice').post(`/v1/workflows/${wf}/samples`).send(body(`race ${i}`))));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(3);
    expect(rs.filter((r) => r.status === 429).every((r) => r.body.code === 'quota_exceeded')).toBe(true);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from workflow_test_samples where workflow_id = $1`, [wf]))[0].n)).toBe(50);
  });

  test('a PUT that changes nothing writes no audit entry', async () => {
    const wf = await workflow();
    const made = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('same'));
    const upd = await as('alice').put(`/v1/workflows/${wf}/samples/${made.body.id}`).send({});
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe('same');
    expect(await audits('workflow.sample.updated', wf)).toHaveLength(0);
    await as('alice').put(`/v1/workflows/${wf}/samples/${made.body.id}`).send({ name: 'renamed' }).expect(200);
    expect(await audits('workflow.sample.updated', wf)).toHaveLength(1);
  });

  test('invalid bodies are throttled too: the limit is taken before validation, per caller', async () => {
    const wf = await workflow();
    const codes: number[] = [];
    for (let i = 0; i < 260 && !codes.includes(429); i++) codes.push((await as('dave').post(`/v1/workflows/${wf}/samples`).send({})).status);
    expect(codes[0]).toBe(422);
    expect(codes.at(-1)).toBe(429);
  });

  test('writes are rate limited per workflow', async () => {
    const wf = await workflow();
    const first = await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('rl'));
    expect(first.status).toBe(201);
    let last = 0;
    for (let i = 0; i < 70 && last !== 429; i++) last = (await as('alice').put(`/v1/workflows/${wf}/samples/${first.body.id}`).send({ name: `rl ${i}` })).status;
    expect(last).toBe(429);
  });

  test('another workspace cannot see a workflow\'s samples', async () => {
    const wf = await workflow();
    await as('alice').post(`/v1/workflows/${wf}/samples`).send(body('private'));
    const other = await makeWorkspace('carol');
    expect(other.id).not.toBe(ws);
    expect([403, 404]).toContain((await as('carol').get(`/v1/workflows/${wf}/samples`)).status);
  });

  describe('save from a dry run (slice 2)', () => {
    const SALARY = 'SALARY-98765';
    const SSN = '123-45-6789';
    let wf: string;
    let runId: string;
    let tableId: string;
    const fromRun = (who: Parameters<typeof as>[0], over: Record<string, unknown> = {}, id = wf) =>
      as(who).post(`/v1/workflows/${id}/samples/from-dry-run`).send({ name: `fr ${++seq}`, runId, transitionKey: 'approve', input: { note: 'n' }, ...over });

    beforeAll(async () => {
      await addRole(ws, 'viewer', []);
      await setRoleKeys(ws, 'carol', ['viewer']);
      const tbl = await makeTable(ws, 'alice', 'samples_people', [colReq('text', { key: 'name' }), colReq('number', { key: 'salary' }), colReq('text', { key: 'ssn' }), colReq('text', { key: 'api_token' })]);
      tableId = tbl.id;
      const col = (k: string) => tbl.columns.find((c) => c.key === k)!.id;
      expect((await as('alice').patch(`/v1/columns/${col('ssn')}`).send({ mask: { kind: 'last', n: 4 } })).status).toBe(200);
      for (const role of ['member', 'ops']) {
        await setColumnLevel(ws, tableId, 'salary', role, 'hidden');
        await setColumnLevel(ws, tableId, 'ssn', role, 'masked');
      }
      const n = ++seq;
      const w = await makeWorkflow(ws, 'alice', {
        key: `samples_bound_${n}`,
        states: [
          { key: 'start', name: 'Start', kind: 'initial' },
          { key: 'done', name: 'Done', kind: 'final' },
        ],
        transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
      });
      wf = w.workflowId;
      expect((await as('alice').put(`/v1/workflows/${wf}/access/ops`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
      const statusColumnId = ((await as('alice').get(`/v1/workflows/${wf}`)).body as { statusColumnId: string }).statusColumnId;
      const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme', salary: 98765, ssn: SSN, api_token: 'tok_live_QQQ' } });
      expect(row.status).toBe(201);
      const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
      expect(started.status).toBe(201);
      runId = started.body.id as string;
    });

    test('the snapshot holds only what the saver may see: hidden columns by key, masked columns masked', async () => {
      const r = await fromRun('bob');
      expect(r.status).toBe(201);
      expect(r.body.hiddenColumns).toEqual(['salary']);
      expect(r.body.maskedColumns).toEqual(expect.arrayContaining(['ssn', 'api_token']));
      expect(r.body.rowSnapshot).toMatchObject({ name: 'Acme', api_token: '•••' });
      expect(r.body.rowSnapshot).not.toHaveProperty('salary');
      expect(r.body.actor.roles).toContain('ops');
      expect(r.body.input).toEqual({ note: 'n' });
      const raw = JSON.stringify((await adminSql<unknown>(`select row_snapshot, hidden_columns, actor from workflow_test_samples where id = $1`, [r.body.id]))[0]);
      expect(raw).not.toContain(SALARY.slice(7));
      expect(raw).not.toContain('98765');
      expect(raw).not.toContain(SSN);
      expect(raw).not.toContain('tok_live_QQQ');
    });

    test('a saver who sees every column keeps them all (no hidden keys)', async () => {
      const r = await fromRun('alice');
      expect(r.status).toBe(201);
      expect(r.body.hiddenColumns).toEqual([]);
      expect(r.body.rowSnapshot).toMatchObject({ name: 'Acme', salary: 98765, ssn: SSN, api_token: '•••' });
      expect(r.body.createdBy).not.toBeNull();
    });

    test('the client cannot send a row, an actor or recorded calls; only a designer may save; the run must be this workflow\'s', async () => {
      expect((await fromRun('alice', { rowSnapshot: { salary: 1 } })).status).toBe(422);
      expect((await fromRun('alice', { actor: { roles: ['owner'], attributes: {} } })).status).toBe(422);
      expect([403, 404]).toContain((await fromRun('carol')).status); // carol holds no access to the table or the workflow
      const other = await workflow();
      expect((await fromRun('alice', {}, other)).status).toBe(404);
      expect((await fromRun('alice', { runId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
      expect((await fromRun('alice', { transitionKey: 'nope' })).status).toBe(422);
    });

    test('recorded pre-call answers follow the snapshot rule: only the creator and manage_access read them', async () => {
      await as('alice').put(`/v1/workflows/${wf}/access/viewer`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false }).expect(200);
      const made = await fromRun('alice', { name: 'with calls' });
      expect(made.status).toBe(201);
      await adminSql(`update workflow_test_samples set recorded_calls = $2::jsonb where id = $1`, [made.body.id, JSON.stringify({ lookup: { credit: 'SECRET-ANSWER-91' } })]);
      const read = async (who: 'alice' | 'bob' | 'carol') => (await as(who).get(`/v1/workflows/${wf}/samples`)).body as { name: string; recordedCalls: unknown }[];
      expect((await read('alice')).find((x) => x.name === 'with calls')?.recordedCalls).toEqual({ lookup: { credit: 'SECRET-ANSWER-91' } });
      for (const who of ['bob', 'carol'] as const) {
        const listed = await read(who);
        expect(listed.find((x) => x.name === 'with calls')?.recordedCalls).toEqual({});
        expect(JSON.stringify(listed)).not.toContain('SECRET-ANSWER-91');
        const upd = await as(who).put(`/v1/workflows/${wf}/samples/${made.body.id}`).send({ expected: { committed: true } });
        expect(JSON.stringify(upd.body)).not.toContain('SECRET-ANSWER-91');
      }
    });

    test('a saver who cannot read the run learns nothing', async () => {
      await as('alice').put(`/v1/workflows/${wf}/access/viewer`).send({ canStart: false, startCondition: null, canViewRuns: false, canDesign: true, canPublish: false }).expect(200);
      await setGrant(ws, tableId, 'member', [], {});
      await setGrant(ws, tableId, 'viewer', [], {});
      const before = Number((await adminSql<{ n: string }>(`select count(*) n from workflow_test_samples where workflow_id = $1`, [wf]))[0].n);
      expect((await fromRun('carol')).status).toBe(404); // design on the workflow, but no read on the table or its run
      expect(Number((await adminSql<{ n: string }>(`select count(*) n from workflow_test_samples where workflow_id = $1`, [wf]))[0].n)).toBe(before);
    });

    test('another designer gets no snapshot, no saver attributes and no hidden-column detail; the creator and a manage_access holder do', async () => {
      await grantPermissionRole(ws, 'dave', 'access_admin', ['manage_access', 'design_workflows']);
      await as('alice').put(`/v1/workflows/${wf}/access/viewer`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false }).expect(200);
      await adminSql(`update public.workspace_members set attributes = '{"clearance":"TOPSECRET-77"}'::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
      const made = await fromRun('alice', { name: 'shared' });
      expect(made.status).toBe(201);
      expect(made.body.snapshotRestricted).toBe(false);
      expect(made.body.rowSnapshot).toMatchObject({ salary: 98765, ssn: SSN });
      for (const who of ['bob', 'carol'] as const) {
        const listed = await as(who).get(`/v1/workflows/${wf}/samples`);
        expect(listed.status).toBe(200);
        const mine = (listed.body as { name: string; snapshotRestricted: boolean; rowSnapshot: unknown; hiddenColumns: string[]; maskedColumns: string[]; actor: { attributes: object } }[]).find((x) => x.name === 'shared')!;
        expect(mine).toMatchObject({ snapshotRestricted: true, rowSnapshot: null, hiddenColumns: [], maskedColumns: [], actor: { attributes: {} } });
        expect(JSON.stringify(listed.body)).not.toMatch(/98765|123-45-6789|TOPSECRET/);
        const upd = await as(who).put(`/v1/workflows/${wf}/samples/${made.body.id}`).send({ expected: { committed: true } });
        expect(upd.status).toBe(200);
        expect(upd.body).toMatchObject({ snapshotRestricted: true, rowSnapshot: null });
        expect(JSON.stringify(upd.body)).not.toMatch(/98765|123-45-6789/);
      }
      const own = (await as('alice').get(`/v1/workflows/${wf}/samples`)).body as { name: string; rowSnapshot: unknown; snapshotRestricted: boolean }[];
      expect(own.find((x) => x.name === 'shared')).toMatchObject({ snapshotRestricted: false, rowSnapshot: expect.objectContaining({ salary: 98765 }) });
      const admin = (await as('dave').get(`/v1/workflows/${wf}/samples`)).body as { name: string; rowSnapshot: unknown; snapshotRestricted: boolean }[];
      expect(admin.find((x) => x.name === 'shared')).toMatchObject({ snapshotRestricted: false, rowSnapshot: expect.objectContaining({ salary: 98765 }) });
    });

    test('a row outside the saver\'s view predicate, and a monitor_runs holder without table view, are a 404 and store nothing', async () => {
      const mk = async (key: string) => {
        const tbl = await makeTable(ws, 'alice', key, [colReq('text', { key: 'name' })]);
        const n = ++seq;
        const w = await makeWorkflow(ws, 'alice', {
          key: `samples_pred_${n}`,
          states: [
            { key: 'start', name: 'Start', kind: 'initial' },
            { key: 'done', name: 'Done', kind: 'final' },
          ],
          transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
          binding: { tableId: tbl.id, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
        });
        await as('alice').put(`/v1/workflows/${w.workflowId}/access/ops`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false }).expect(200);
        const sc = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
        const row = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'Hidden Co' } });
        const run = await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.body.id}/runs/${sc}`).send({ input: {} });
        expect(run.status).toBe(201);
        return { tableId: tbl.id, wf: w.workflowId, runId: run.body.id as string };
      };
      const count = async (w: string) => Number((await adminSql<{ n: string }>(`select count(*) n from workflow_test_samples where workflow_id = $1`, [w]))[0].n);
      // (a) bob holds the view action, but only on rows whose name is "Other"
      const a = await mk('samples_pred_a');
      await setGrant(ws, a.tableId, 'ops', ['view'], { view: { '==': [{ var: 'row.name' }, 'Other'] } });
      await setGrant(ws, a.tableId, 'member', ['view'], { view: { '==': [{ var: 'row.name' }, 'Other'] } });
      const ra = await fromRun('bob', { runId: a.runId }, a.wf);
      expect([ra.status, ra.body.code]).toEqual([404, 'not_found']);
      expect(await count(a.wf)).toBe(0);
      // (b) a monitor_runs holder can read the run, but has no view on the table
      const b = await mk('samples_pred_b');
      await grantPermissionRole(ws, 'carol', 'monitor', ['monitor_runs']);
      await as('alice').put(`/v1/workflows/${b.wf}/access/monitor`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false }).expect(200);
      await setGrant(ws, b.tableId, 'member', [], {});
      await setGrant(ws, b.tableId, 'viewer', [], {});
      await setGrant(ws, b.tableId, 'monitor', [], {});
      expect((await fromRun('carol', { runId: b.runId }, b.wf)).status).toBe(404);
      expect(await count(b.wf)).toBe(0);
    });

    test('a masked column with no value saves as null', async () => {
      const tbl = await makeTable(ws, 'alice', 'samples_nullmask', [colReq('text', { key: 'name' }), colReq('text', { key: 'ssn' })]);
      await as('alice').patch(`/v1/columns/${tbl.columns.find((c) => c.key === 'ssn')!.id}`).send({ mask: { kind: 'full' } }).expect(200);
      for (const role of ['member', 'ops']) await setColumnLevel(ws, tbl.id, 'ssn', role, 'masked');
      const n = ++seq;
      const w = await makeWorkflow(ws, 'alice', {
        key: `samples_null_${n}`,
        states: [
          { key: 'start', name: 'Start', kind: 'initial' },
          { key: 'done', name: 'Done', kind: 'final' },
        ],
        transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: tbl.id, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
      });
      await as('alice').put(`/v1/workflows/${w.workflowId}/access/ops`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false }).expect(200);
      const sc = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
      const row = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'NoSsn' } });
      const run = await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.body.id}/runs/${sc}`).send({ input: {} });
      const r = await fromRun('bob', { runId: run.body.id }, w.workflowId);
      expect(r.status).toBe(201);
      expect(r.body.rowSnapshot).toMatchObject({ name: 'NoSsn', ssn: null });
      expect(r.body.hiddenColumns).toEqual([]);
    });

    test('the save is audited without values', async () => {
      const r = await fromRun('alice');
      const a = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = 'workflow.sample.saved' and data->>'sampleId' = $2`, [ws, r.body.id]);
      expect(a).toHaveLength(1);
      expect(JSON.stringify(a[0].data)).not.toMatch(/Acme|98765/);
    });
  });
});
