// SP2-02 slice 4: a sample saved from a dry run records the answers of the transition's pre-calls (the suite replays them).
import type { NamedCheck, TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

const check = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });
const SALARY = '98765';
const CODE = 'ZZ9HID';

describe('[engine] sample recorded pre-call answers', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let wf: string;
  let runId: string;
  let seq = 0;
  const save = (who: Parameters<typeof as>[0], over: Record<string, unknown> = {}) =>
    as(who).post(`/v1/workflows/${wf}/samples/from-dry-run`).send({ name: `rec ${++seq}`, runId, transitionKey: 'approve', input: { tag: 'A' }, ...over });
  const run = (who: Parameters<typeof as>[0]) => as(who).post(`/v1/workflows/${wf}/samples/run`).send({});

  beforeAll(async () => {
    t = await createTestApp();
    mocks = await startMocks();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
    await grantPermissionRole(ws, 'dave', 'access_admin', ['manage_access', 'design_workflows']);
    await addRole(ws, 'viewer', []);
    await setRoleKeys(ws, 'carol', ['viewer']);
    const [c] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'erp', 'ERP', $2) returning id`, [ws, mocks.url]);
    const text: TypeSchema = { type: 'string', 'x-wb-type': 'text' };
    const num = { type: 'number', 'x-wb-type': 'number' };
    const obj = { type: 'object', 'x-wb-type': 'object', properties: { vendor: text, limit: num, ok: { type: 'boolean', 'x-wb-type': 'boolean' } } };
    for (const [key, vendorType] of [['credit', text], ['credit_sal', num]] as const) {
      const inSchema = { type: 'object', 'x-wb-type': 'object', properties: { vendor: vendorType }, required: ['vendor'] };
      await adminSql(
        `insert into public.connector_operations (workspace_id, connector_id, key, name, path, input_schema, output_schema, read_only, query) values ($1, $2, $3, $3, '/erp/credit', $4::jsonb, $5::jsonb, true, $6::jsonb)`,
        [ws, c.id, key, JSON.stringify(inSchema), JSON.stringify(obj), JSON.stringify({ vendor: '{{inputs.vendor}}' })],
      );
    }
    const tbl = await makeTable(ws, 'alice', 'rec_people', [colReq('text', { key: 'vendor' }), colReq('number', { key: 'salary' }), colReq('text', { key: 'code' })]);
    await setColumnLevel(ws, tbl.id, 'code', 'ops', 'hidden');
    await setColumnLevel(ws, tbl.id, 'code', 'member', 'hidden');
    await setColumnLevel(ws, tbl.id, 'salary', 'ops', 'hidden');
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'hidden');
    const pre = (key: string, operation: string, vendor: string, map: Record<string, string>) => ({
      key, operation, inputs: { vendor }, map, pass: { '==': [{ var: 'body.ok' }, true] }, message: `${key} failed`, timeoutMs: 2000, maxAgeMinutes: 10,
    });
    const w = await makeWorkflow(ws, 'alice', {
      key: 'rec_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        {
          key: 'approve',
          name: 'Approve',
          fromStateKey: 'start',
          toStateKey: 'done',
          preCalls: [pre('credit', 'erp.credit', '{{row.vendor}}', { limit: '$.body.limit', api_token: '$.body.vendor', who: '$.body.vendor' }), pre('sal', 'erp.credit_sal', '{{row.salary}}', { v: '$.body.vendor' }), pre('tagged', 'erp.credit', '{{input.tag}}', { t: '$.body.vendor' }), pre('hid', 'erp.credit', '{{row.code}}', { h: '$.body.vendor' })],
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { tag: text } },
          checks: [check('within_limit', { '>=': [{ var: 'calls.credit.limit' }, 1] })],
        },
      ],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage_rec', label: 'Stage' } },
    });
    wf = w.workflowId;
    // a published version is locked against edits: setup bypasses the lock trigger for this one column
    await adminSql(`set session_replication_role = replica; update public.transitions set allowed_roles = '{ops}' where version_id = '${w.versionId}' and key = 'approve'; set session_replication_role = origin`);
    for (const role of ['ops', 'viewer']) {
      expect((await as('alice').put(`/v1/workflows/${wf}/access/${role}`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
    }
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${wf}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { vendor: 'ACME', salary: Number(SALARY), code: CODE } });
    runId = (await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} })).body.id as string;
    // the dry run makes the read-only pre-calls for real: the ledger now holds their answers
    const dry = await as('alice').post(`/v1/runs/${runId}/transitions/approve`).send({ input: { tag: 'A' }, dryRun: true, confirmWarnings: true });
    expect(dry.status).toBe(200);
  });
  afterAll(async () => {
    await mocks?.close();
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('the saver who sees every column records every answer; secret-looking keys are masked', async () => {
    const r = await save('alice');
    expect(r.status).toBe(201);
    expect(r.body.recordedCalls).toEqual({ credit: { limit: 50000, api_token: '•••', who: 'ACME' }, sal: { v: SALARY }, tagged: { t: 'A' }, hid: { h: CODE } });
    expect(r.body.maskedInputKeys).toContain('recordedCalls.credit.api_token');
  });

  test('a pre-call that read a column the saver cannot see is not recorded (no salary-derived answer)', async () => {
    const r = await save('bob');
    expect(r.status).toBe(201);
    expect(r.body.recordedCalls).toEqual({ credit: { limit: 50000, api_token: '•••', who: 'ACME' }, tagged: { t: 'A' } });
    // `credit`, `tagged` and `hid` all call erp.credit and the dry run logged all three: the visible ones are recorded, the one over the hidden `code` is not
    expect(r.body.unrecordedCalls).toEqual(['hid', 'sal']);
    expect(JSON.stringify((await adminSql<unknown>(`select recorded_calls from workflow_test_samples where id = $1`, [r.body.id]))[0])).not.toContain(CODE);
    expect(JSON.stringify((await adminSql<unknown>(`select recorded_calls from workflow_test_samples where id = $1`, [r.body.id]))[0])).not.toContain(SALARY);
  });

  test('two pre-calls on one operation: an answer is matched on the exact inputs the saver renders, never the newest call of the operation', async () => {
    // `credit` and `tagged` both call erp.credit; the dry run was made with tag A, so a save that sends tag B renders other inputs
    const r = await save('alice', { input: { tag: 'B' } });
    expect(r.status).toBe(201);
    expect(r.body.recordedCalls).toEqual({ credit: { limit: 50000, api_token: '•••', who: 'ACME' }, sal: { v: SALARY }, hid: { h: CODE } });
    expect(r.body.unrecordedCalls).toEqual(['tagged']);
  });

  test('recordCalls false records nothing', async () => {
    const r = await save('alice', { recordCalls: false });
    expect(r.status).toBe(201);
    expect(r.body.recordedCalls).toEqual({});
    expect(r.body.unrecordedCalls).toEqual([]);
  });

  test('another designer never reads a recorded answer, and a restricted run replays nothing', async () => {
    const mine = await save('alice', { name: 'alice rec' });
    for (const who of ['bob', 'carol'] as const) {
      const listed = await as(who).get(`/v1/workflows/${wf}/samples`);
      const s = (listed.body as { name: string; recordedCalls: unknown }[]).find((x) => x.name === 'alice rec')!;
      expect(s.recordedCalls).toEqual({});
      expect(JSON.stringify(listed.body.filter((x: { name: string }) => x.name === 'alice rec'))).not.toContain(SALARY);
      const res = await run(who);
      const hers = (res.body as { name: string; outcome: string; stages: unknown[] }[]).find((x) => x.name === 'alice rec')!;
      expect(hers).toMatchObject({ outcome: 'restricted', stages: [] });
      expect(JSON.stringify(res.body)).not.toContain(SALARY);
    }
    expect(mine.status).toBe(201);
    // a manage_access holder who did not create it reads the recording
    const dave = await as('dave').get(`/v1/workflows/${wf}/samples`);
    expect((dave.body as { name: string; recordedCalls: unknown }[]).find((x) => x.name === 'alice rec')!.recordedCalls).toMatchObject({ credit: { limit: 50000 } });
  });

  test('a recording drives the verdict: a recorded limit of 0 makes the check on calls.* fail', async () => {
    const mine = await save('alice', { name: 'flip rec', expected: { committed: false, stages: { checks: 'failed' } } });
    expect(mine.status).toBe(201);
    await adminSql(`update workflow_test_samples set recorded_calls = jsonb_set(recorded_calls, '{credit,limit}', '0') where id = $1`, [mine.body.id]);
    const flipped = ((await run('alice')).body as { name: string; outcome: string; committed: boolean; stages: { stage: string; actual: string; keys: string[] }[] }[]).find((x) => x.name === 'flip rec')!;
    expect(flipped).toMatchObject({ outcome: 'pass', committed: false });
    expect(flipped.stages.find((x) => x.stage === 'checks')).toMatchObject({ actual: 'failed', keys: ['within_limit'] });
  });

  test('the creator\'s run replays the recording and calls nobody; an unrecorded pre-call is skipped and the checks that read it with it', async () => {
    const before = await adminSql<{ n: string }>(`select count(*) n from integration_calls where run_id = $1`, [runId]);
    expect((await save('alice', { name: 'full rec' })).status).toBe(201);
    expect((await save('bob', { name: 'partial rec' })).status).toBe(201);
    const stagesOf = (body: unknown, name: string) => (body as { name: string; outcome: string; committed: boolean; stages: { stage: string; actual: string; keys: string[] }[] }[]).find((x) => x.name === name)!;
    const full = stagesOf((await run('alice')).body, 'full rec');
    expect(full).toMatchObject({ outcome: 'pass', committed: true });
    expect(full.stages.find((x) => x.stage === 'pre_calls')).toMatchObject({ actual: 'passed', keys: ['credit', 'hid', 'sal', 'tagged'] });
    expect(full.stages.find((x) => x.stage === 'checks')?.actual).toBe('passed');
    const resB = await run('bob');
    const partial = stagesOf(resB.body, 'partial rec');
    expect(partial).toMatchObject({ outcome: 'pass', committed: true });
    expect(partial.stages.find((x) => x.stage === 'pre_calls')).toMatchObject({ keys: ['credit', 'skipped:hid', 'skipped:sal', 'tagged'] });
    expect(partial.stages.find((x) => x.stage === 'checks')).toMatchObject({ actual: 'skipped', keys: ['skipped:within_limit'] });
    expect(JSON.stringify(resB.body)).not.toContain(SALARY);
    // the suite made no call out
    const after = await adminSql<{ n: string }>(`select count(*) n from integration_calls where run_id = $1`, [runId]);
    expect(after[0].n).toBe(before[0].n);
  });
});
