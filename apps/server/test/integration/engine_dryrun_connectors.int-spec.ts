// SP2-01 (integrations side): a dry run lists the connector post-actions it would queue (designers only) and calls none of them.
import { RuleDetailDTOSchema } from '@wb/types';
import type { EmitterInput, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeConnector, makeOperation, makeTable, makeWorkflow, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

const SECRET = 'sk_live_EngineReal+7/q!';
const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
const strIn = (key: string, required = false) => ({ key, label: key, type: 'string' as const, required });
const NEEDS_X = { inputs: { amount: { type: 'number', required: true } }, params: {}, body: { '>': [{ var: 'amount' }, 0] }, output: { type: 'boolean' }, tests: [{ name: 'pos', input: { amount: 1 }, expect: true }] };
const ALWAYS = { inputs: {}, params: {}, body: { '==': [1, 1] }, output: { type: 'boolean' }, tests: [{ name: 'always', input: {}, expect: true }] };

describe('[integrations] dry run plans connector post-actions without calling them', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let tableId: string;
  let seq = 0;
  let vendorRef = '';

  const jobsOf = async (runId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) n from public.jobs where run_id = $1`, [runId]))[0].n);
  const callsOf = async (runId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) n from public.integration_calls where run_id = $1`, [runId]))[0].n);
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const erpCalls = async (): Promise<number> => ((await (await fetch(`${mocks.url}/erp/notes/stats`)).json()) as { calls: number }).calls;

  const workflowWith = async (inputs: Record<string, unknown>, over: Partial<EmitterInput> = {}): Promise<string> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `dry_erp_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'awaiting', name: 'Awaiting', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'awaiting' },
        { key: 'finish', name: 'Finish', fromStateKey: 'awaiting', toStateKey: 'done' },
      ],
      emitters: [
        { emitOn: 'transition', transitionKey: 'approve', target: 'connector', config: { operation: vendorRef, inputs: { name: '$.row.name', ...inputs } }, ...NO_HOOKS, ...over },
      ],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
    });
    // `ops` may fire `approve` (bob holds it, and holds no design right)
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{ops}' where version_id = $1 and key = 'approve'`, [w.versionId]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    expect((await as('alice').put(`/v1/workflows/${w.workflowId}/access/ops`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme' } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    if (started.status !== 201) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.body)}`);
    return (started.body as RunDTO).id;
  };
  const fire = (runId: string, dryRun: boolean, who: Parameters<typeof as>[0] = 'alice') => as(who).post(`/v1/runs/${runId}/transitions/approve`).send({ input: {}, confirmWarnings: true, ...(dryRun ? { dryRun: true } : {}) });
  const planned = (body: { steps: { stage: string; key?: string; status: string; planned?: Record<string, unknown> }[] }) => body.steps.filter((s) => s.stage === 'post_actions' && s.planned);

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
    tableId = (await makeTable(ws, 'alice', 'dry_erp_vendors', [colReq('text', { key: 'name' })])).id;
    const c = await makeConnector(ws, { key: 'erp', baseUrl: mocks.url, authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const vendor = await makeOperation(c.id, { key: 'create_vendor', method: 'POST', path: '/erp/notes', body: { name: '{{inputs.name}}' }, inputs: [strIn('name', true)], idempotent: false });
    vendorRef = `erp.${vendor.key}`;
    const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'always_true', name: 'always_true', kind: 'expression' });
    expect(rule.status).toBe(201);
    const ruleId = RuleDetailDTOSchema.parse(rule.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(ALWAYS).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);
    const needs = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'needs_x', name: 'needs_x', kind: 'expression' });
    const needsId = RuleDetailDTOSchema.parse(needs.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${needsId}/draft`).send(NEEDS_X).expect(200);
    const np = await as('alice').post(`/v1/workspaces/${ws}/rules/${needsId}/publish`).send({ effectiveFrom: '2020-01-01' });
    expect({ s: np.status, b: np.status === 201 ? null : np.body }).toEqual({ s: 201, b: null });
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/erp/notes`, { method: 'DELETE' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await mocks?.close();
    await t?.close();
  });

  test('lists the planned connector call with its rendered inputs; no job, no ledger row, no upstream call, run not moved', async () => {
    const run = await workflowWith({});
    const r = await fire(run, true);
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(false);
    const steps = planned(r.body);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ status: 'skipped', message: 'dry run', planned: { emitOn: 'transition', target: 'connector', operation: vendorRef, inputs: { name: 'Acme' } } });
    expect(await jobsOf(run)).toBe(0);
    expect(await callsOf(run)).toBe(0);
    expect(await erpCalls()).toBe(0);
    expect(await stateOf(run)).toBe('start');
  });

  test('the real move after the dry run still queues exactly one job (the dry run left nothing behind)', async () => {
    const run = await workflowWith({});
    await fire(run, true);
    expect((await fire(run, false)).status).toBe(200);
    expect(await jobsOf(run)).toBe(1);
  });

  test('secret-looking input keys are masked in the plan, other keys are shown', async () => {
    const run = await workflowWith({ api_token: SECRET, Authorization: `Bearer ${SECRET}`, nested: { client_secret: 'x', ok: 'y' } });
    const r = await fire(run, true);
    expect(r.status).toBe(200);
    expect(planned(r.body)[0].planned?.inputs).toEqual({ name: 'Acme', api_token: '•••', Authorization: '•••', nested: { client_secret: '•••', ok: 'y' } });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('a post-action whose condition is false is not planned; a disabled one is not planned', async () => {
    const off = await workflowWith({}, { condition: { '==': [1, 2] } });
    expect(planned((await fire(off, true)).body)).toHaveLength(0);
    const disabled = await workflowWith({}, { enabled: false });
    expect(planned((await fire(disabled, true)).body)).toHaveLength(0);
  });

  test('renders like the commit: the row after the move, calls and transforms empty, the run status as the move leaves it', async () => {
    const run = await workflowWith({ stage: `$.row.stage_${seq + 1}`, viaCalls: '$.calls.check.limit', viaTransforms: '$.transforms.t.v', status: '$.run.status', state: '$.to.key' });
    const r = await fire(run, true);
    expect(r.status).toBe(200);
    expect(planned(r.body)[0].planned?.inputs).toEqual({ name: 'Acme', stage: 'awaiting', viaCalls: null, viaTransforms: null, status: 'running', state: 'awaiting' });
  });

  test('a condition that calls a rule is evaluated with its rule: it fires when true', async () => {
    const run = await workflowWith({}, { condition: { rule: ['always_true', {}] } });
    expect(planned((await fire(run, true)).body)).toHaveLength(1);
  });

  test('a condition whose rule cannot run (a required input is missing) is a warned step, not a silent omission', async () => {
    const run = await workflowWith({}, { condition: { rule: ['needs_x', {}] } });
    const r = await fire(run, true);
    expect(r.status).toBe(200);
    expect(planned(r.body)).toEqual([expect.objectContaining({ status: 'warned', message: expect.stringContaining('condition could not be evaluated') })]);
  });

  test('a caller without design rights gets no plan: no emitter id, target, operation or inputs, only the bare summary steps', async () => {
    const run = await workflowWith({ literal: 'ops-only-literal' });
    const r = await fire(run, true, 'bob');
    expect(r.status).toBe(200);
    expect(planned(r.body)).toHaveLength(0);
    expect(JSON.stringify(r.body)).not.toContain('ops-only-literal');
    expect(JSON.stringify(r.body)).not.toContain(vendorRef);
    expect(r.body.steps.filter((x: { stage: string }) => x.stage === 'post_actions')).toEqual([expect.objectContaining({ status: 'skipped', message: 'dry run' })]);
  });
});
