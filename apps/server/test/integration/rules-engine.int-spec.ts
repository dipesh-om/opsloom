import { RuleDetailDTOSchema, type NamedCheck, type RunDTO } from '@wb/types';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { daysFromToday } from '../support/dates';

// Track R Task 55: rule calls in the engine's evaluation sites (checks, automatic transitions) and the dry-run traces.
// (Written for the DB-backed suite; it needs the integration environment.)

const PAST = '2020-01-01';
const PLAN_MATCHES = {
  inputs: { year: { type: 'number', required: true }, plan: { type: 'text', required: true } },
  params: {},
  body: { and: [{ '==': [{ var: 'plan' }, 'PLAN-21'] }, { '<=': [{ var: 'year' }, 2021] }] },
  output: { type: 'boolean' },
  tests: [{ name: 'old asset', input: { year: 2020, plan: 'PLAN-21' }, expect: true }],
};
const AUTO_APPROVE = {
  inputs: { amount: { type: 'number', required: true } },
  params: {},
  body: { '<=': [{ var: 'amount' }, 500] },
  output: { type: 'boolean' },
  tests: [{ name: 'small', input: { amount: 450 }, expect: true }],
};
const ruleCheck = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });

describe('[rules] the engine calls rules', () => {
  let t: TestApp;
  let ws: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    await publishRule('plan_matches_asset', PLAN_MATCHES);
    await publishRule('expense_auto_approve', AUTO_APPROVE);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function publishRule(key: string, body: object, kind = 'expression'): Promise<string> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind });
    expect(c.status).toBe(201);
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
    return id;
  }
  const start = async (workflowId: string, input: Record<string, unknown> = {}): Promise<RunDTO> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input });
    expect(r.status).toBe(201);
    return r.body as RunDTO;
  };
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;

  test('[rules] a plan_matches_asset check blocks a 2023 asset against PLAN-21 in a dry run, naming the check, with a trace', async () => {
    const w = await makeWorkflow(ws, 'alice', {
      key: 'scheme_gate',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [
        {
          key: 'enrol',
          name: 'Enrol',
          fromStateKey: 'start',
          toStateKey: 'done',
          checks: [ruleCheck('scheme_ok', { rule: ['plan_matches_asset', { year: { var: 'input.year' }, plan: { var: 'input.plan' } }] })],
        },
      ],
    });
    const run = await start(w.workflowId);
    const blocked = await as('alice').post(`/v1/runs/${run.id}/transitions/enrol`).send({ input: { year: 2023, plan: 'PLAN-21' }, dryRun: true });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toMatchObject({
      committed: false,
      steps: expect.arrayContaining([expect.objectContaining({ stage: 'checks', status: 'failed', message: expect.stringContaining('scheme_ok') })]),
      traces: [expect.objectContaining({ rule: expect.objectContaining({ key: 'plan_matches_asset' }), value: false })],
    });
    const ok = await as('alice').post(`/v1/runs/${run.id}/transitions/enrol`).send({ input: { year: 2020, plan: 'PLAN-21' }, dryRun: true });
    expect(ok.body).toMatchObject({ committed: false, traces: [expect.objectContaining({ value: true })] });
    // a real fire of the 2023 asset is refused with the check named
    const real = await as('alice').post(`/v1/runs/${run.id}/transitions/enrol`).send({ input: { year: 2023, plan: 'PLAN-21' } });
    expect(real.status).toBe(422);
    expect(real.body).toMatchObject({ code: 'checks_failed', details: { failures: [expect.objectContaining({ key: 'scheme_ok' })] } });
  });

  test('[rules] a check that calls a rule that does not exist is refused at publish (invalid_definition), so it can never run', async () => {
    const flow = {
      key: 'missing_rule_gate',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', checks: [ruleCheck('ghost', { rule: ['no_such_rule', {}] })] }],
    };
    await expect(makeWorkflow(ws, 'alice', flow as never)).rejects.toThrow(/no_such_rule.*is unknown/);
  });

  test('[rules] an automatic transition with expense_auto_approve fires at 450 and waits at 600', async () => {
    const w = await makeWorkflow(ws, 'alice', {
      key: 'expense_auto',
      states: [{ key: 'submitted', name: 'Submitted', kind: 'initial' }, { key: 'approved', name: 'Approved', kind: 'final' }],
      transitions: [
        {
          key: 'auto_approve',
          name: 'Auto approve',
          fromStateKey: 'submitted',
          toStateKey: 'approved',
          isAutomatic: true,
          checks: [ruleCheck('small_enough', { rule: ['expense_auto_approve', { amount: { var: 'run.context.amount' } }] })],
        },
      ],
    });
    expect(await stateOf((await start(w.workflowId, { amount: 450 })).id)).toBe('approved');
    expect(await stateOf((await start(w.workflowId, { amount: 600 })).id)).toBe('submitted');
  });

  // Track R Task 56 (written for the DB-backed suite; not run where there is no integration environment)
  const REFUND_TABLE = {
    inputs: { days: { type: 'number', required: true } },
    params: {},
    body: { hitPolicy: 'first', inputs: [{ name: 'days', expr: { var: 'days' } }], outputs: [{ name: 'allowed', type: 'boolean' }, { name: 'amount', type: 'number' }], rows: [{ tests: [{ '<=': [30] }], outputs: [true, 100] }], default: [false, 0] },
    output: { type: { record: { allowed: 'boolean', amount: 'number' } } },
    tests: [{ name: 'within 30 days', input: { days: 10 }, expect: { allowed: true, amount: 100 } }],
  };
  const transformFlow = (key: string, rule: string, inputs: object) => ({
    key,
    states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
    transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', transforms: [{ key: 'refund', rule, inputs, map: { allowed: { run: 'refund.allowed' } } }] }],
  });

  test('[rules] a rule transform over a rule that does not give a record is refused at publish (transform_output)', async () => {
    await expect(makeWorkflow(ws, 'alice', transformFlow('transform_bad', 'expense_auto_approve', { amount: { input: 'amount' } }) as never)).rejects.toThrow(/transform_output/);
  });

  test('[rules] publishing a rule with a new required input the workflow does not map gives rule_callers_break listing the workflow version', async () => {
    const ruleId = await publishRule('refund_table', REFUND_TABLE, 'decision_table');
    const w = await makeWorkflow(ws, 'alice', transformFlow('transform_callers', 'refund_table', { days: { input: 'days' } }) as never);
    const draft = {
      ...REFUND_TABLE,
      inputs: { ...REFUND_TABLE.inputs, tier: { type: 'text', required: true } },
      body: { ...REFUND_TABLE.body, inputs: [...REFUND_TABLE.body.inputs, { name: 'tier', expr: { var: 'tier' } }], rows: [{ tests: [{ '<=': [30] }, { '==': ['gold'] }], outputs: [true, 100] }] },
      tests: [{ name: 'gold within 30 days', input: { days: 10, tier: 'gold' }, expect: { allowed: true, amount: 100 } }],
    };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(draft).expect(200);
    const r = await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: daysFromToday(1130) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'rule_callers_break', details: { callers: [expect.objectContaining({ kind: 'workflow_version', id: w.versionId })] } });
  });
});
