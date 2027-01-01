// Config as code, task 23: the shadow replay of a plan. The last runs of a workflow that a plan changes (or whose function, rule or form it changes) are replayed on
// the graph the package would publish and compared with what happened: same, changed (a warning), could not run (a block), or skipped (a write call).
// Fictional data only. Every canary below ("canary-...") is a record value that must appear nowhere in a finding, the report or a log of the plan.
import { hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import type { CheckFinding, PlanDTO } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { functionsRerunCheck } from '../../src/modules/config/shadow/functions-rerun.check';
import { replayCheck } from '../../src/modules/config/shadow/replay.check';
import { REPLAY_DEFAULT, REPLAY_MAX } from '../../src/modules/config/shadow/replay-source';
import { setShadowBudget } from '../../src/modules/config/shadow/shadow-budget';
import { functionHost, setFunctionHost } from '../../src/modules/config/shadow/shadow-runtime';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeCall } from '../support/factories';
import { primeWorkspaceKey, relOf } from '../support/physical';
import { as } from '../support/http';
import { call, deploy, filesOf, makePlan, newPlanWs, planBody, planRow, url, type PlanWs } from '../support/config-plan';
import { SEED } from '../support/tokens';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

jest.setTimeout(300_000);

let t: TestApp;
let exporter: ConfigExportService;
let applier: ConfigApplyService;
const CANARY = 'canary-replay-7731';

beforeAll(async () => {
  t = await createTestApp();
  exporter = t.app.get(ConfigExportService);
  applier = t.app.get(ConfigApplyService);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const today = new Date().toISOString().slice(0, 10);

const FUNCTION = {
  meta: {
    key: 'quote_check',
    name: 'Quote check',
    description: 'Accepts a quote',
    inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { flag: { type: 'boolean', 'x-wb-type': 'boolean' } } },
    outputSchema: { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] },
  },
  code: '(input) => ({ ok: true })',
  tests: { tests: [{ name: 'accepts', input: {}, expect: { ok: true } }] },
};
const RULE = {
  rule: {
    key: 'slab_ok',
    name: 'Slab ok',
    description: 'The amount is inside the slab',
    kind: 'expression',
    effectiveFrom: today,
    inputs: { amount: { required: true, type: 'number' } },
    params: {},
    output: { type: 'boolean' },
    body: { '<=': [{ var: 'amount' }, 1000] },
  },
  tests: { tests: [{ name: 'inside', input: { amount: 500 }, expect: true }] },
};
const FEE_RULE = {
  rule: {
    key: 'fee_rule',
    name: 'Fee rule',
    description: 'A tenth of the amount',
    kind: 'expression',
    effectiveFrom: today,
    inputs: { amount: { required: true, type: 'number' } },
    params: {},
    output: { type: 'number' },
    body: { '*': [{ var: 'amount' }, 0.1] },
  },
  tests: { tests: [{ name: 'a tenth', input: { amount: 100 }, expect: 10 }] },
};
const CONNECTOR = {
  connector: { key: 'crm', name: 'CRM', description: null, baseUrl: 'https://crm.example.test/v1', authType: 'bearer', authConfig: {}, defaultHeaders: { Accept: 'application/json' }, timeoutMs: 5000 },
  operations: {
    search_lead: {
      key: 'search_lead', name: 'Search lead', description: null, method: 'GET', path: '/leads', query: { q: '{{inputs.term}}' }, headers: {}, body: null,
      inputs: [{ key: 'term', label: 'Term', type: 'string', required: true }], outputMapping: { id: '$.leads[0].id' }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: true,
    },
    create_lead: {
      key: 'create_lead', name: 'Create lead', description: null, method: 'POST', path: '/leads', query: {}, headers: {}, body: { name: '{{inputs.name}}' },
      inputs: [{ key: 'name', label: 'Name', type: 'string', required: true }], outputMapping: { id: '$.id' }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: true,
    },
  },
};

type Transition = Record<string, unknown>;
const workflow = (key: string, from: string, to: string, transition: string, extra: Transition): unknown => ({
  workflow: {
    format: 'wb.workflow',
    formatVersion: 2,
    workflow: { key, name: `Workflow ${key}`, description: null, correlationPath: null },
    version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
    states: [
      { key: from, name: from, kind: 'initial', position: { x: 0, y: 0 }, waitsForSignal: false, color: null },
      { key: to, name: to, kind: 'final', position: { x: 240, y: 0 }, waitsForSignal: false, color: null },
    ],
    emitters: [],
    timers: [],
    bindings: [],
    invokers: [],
    access: { grants: [] },
    stateLocks: [],
  },
  transitions: {
    [transition]: {
      key: transition, name: transition, fromStateKey: from, toStateKey: to, formKey: null, isAutomatic: false, systemOnly: false, priority: 0, condition: null, allowedRoles: [],
      checks: [], preCalls: [], transforms: [], mappings: {}, commitEffects: [], escalateAfterHours: null, escalationRoles: [], fourEyes: null, inputSchema: null, onPrecheckFailure: null, readAs: 'actor', requireAssignee: false,
      ...extra,
    },
  },
  samples: {},
});
const fnCheck = { key: 'qc', label: 'Quote check', message: 'Quote refused', severity: 'block', function: { functionId: 'quote_check', versionId: null, bindings: [] } };

/** The package every test replays: one table, a function and a rule, a connector with a read and a write operation, and four workflows. */
function seeded(m: PackageModel): PackageModel {
  const d = clone(m);
  d.settings.modules = [{ key: 'sales', name: 'Sales', position: 0 }];
  d.tables.quotes = {
    table: { key: 'quotes', module: 'sales', name: 'Quotes', singularName: 'Quote', position: 0, recordPrefix: 'QTE', titleColumn: 'code', data: 'operational', columns: [
      { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
      { key: 'amount', label: 'Amount', type: 'number', position: 6 },
    ] },
    access: { grants: [], columns: [] },
    views: {},
  } as never;
  d.functions.quote_check = clone(FUNCTION) as never;
  d.rules.slab_ok = clone(RULE) as never;
  d.rules.fee_rule = clone(FEE_RULE) as never;
  d.connectors.crm = clone(CONNECTOR) as never;
  // reviewed quotes: the slab rule judges the row the run is bound to, and the function check is skipped by a replay
  d.workflows.quote_review = workflow('quote_review', 'new', 'approved', 'approve', {
    checks: [{ key: 'slab', label: 'Inside the slab', message: 'Over the slab', severity: 'block', rule: { rule: ['slab_ok', { amount: { var: 'row.amount' } }] } }, fnCheck],
  }) as never;
  // dispatched quotes: a read pre-call whose recorded answer a check reads, and the same function as quote_review
  d.workflows.quote_dispatch = workflow('quote_dispatch', 'pending', 'dispatched', 'dispatch', {
    checks: [fnCheck, { key: 'found', label: 'Lead found', message: 'No lead', severity: 'block', rule: { var: 'calls.lookup.id' } }],
    preCalls: [{ key: 'lookup', operation: 'crm.search_lead', inputs: { term: 'any' }, map: { id: '$.body.id' }, pass: true, message: 'lookup failed', timeoutMs: 3000, maxAgeMinutes: 10 }],
  }) as never;
  // notified quotes: a pre-call that writes
  d.workflows.quote_notify = workflow('quote_notify', 'open', 'notified', 'notify', {
    preCalls: [{ key: 'create', operation: 'crm.create_lead', inputs: { name: 'any' }, map: { id: '$.id' }, pass: true, message: 'create failed', timeoutMs: 3000, maxAgeMinutes: 10 }],
  }) as never;
  // a long history with nothing to judge
  d.workflows.quote_bulk = workflow('quote_bulk', 'queued', 'done', 'finish', {}) as never;
  return d;
}

interface Seed {
  w: PlanWs;
  /** record numbers by quote code */
  rowNo: Map<string, number>;
  rowId: Map<string, string>;
  callsBefore: number;
}

const stateIds = async (ws: string, wf: string): Promise<Map<string, string>> =>
  new Map((await adminSql<{ key: string; id: string }>(`select s.key, s.id from public.states s join public.workflows w on w.published_version_id = s.version_id where w.workspace_id = $1 and w.key = $2`, [ws, wf])).map((r) => [r.key, r.id]));

/** `n` finished runs of a workflow, each with one `transition` history entry (rows `rows[i % rows.length]` when given); returns the run ids in order. */
async function seedRuns(ws: string, wf: string, transition: string, n: number, opts: { rows?: string[]; tableId?: string; steps?: (i: number) => unknown } = {}): Promise<string[]> {
  const w = (await adminSql<{ id: string; v: string }>(`select id, published_version_id v from public.workflows where workspace_id = $1 and key = $2`, [ws, wf]))[0]!;
  const tr = (await adminSql<{ f: string; t: string }>(`select fs.id f, ts.id t from public.transitions tr join public.states fs on fs.id = tr.from_state_id join public.states ts on ts.id = tr.to_state_id where tr.workspace_id = $1 and tr.version_id = $2 and tr.key = $3`, [ws, w.v, transition]))[0]!;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const row = opts.rows?.[i % opts.rows.length] ?? null;
    const run = (await adminSql<{ id: string }>(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, current_state_id, completed_at)
       values ($1, (select coalesce(max(run_no), 0) + 1 from public.workflow_runs where workspace_id = $1 and workflow_id = $2), $2, $3, 'completed', $4, $5, $6, now()) returning id`,
      [ws, w.id, w.v, row ? opts.tableId : null, row, tr.t],
    ))[0]!;
    await adminSql(
      `insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, input, changes, steps, created_at)
       values ($1, $2, 'transition', $3, $4, $5, 'user', $6, '{}'::jsonb, '{}'::jsonb, $7::jsonb, clock_timestamp())`,
      [ws, run.id, tr.f, tr.t, transition, SEED.users.alice, JSON.stringify(opts.steps ? opts.steps(i) : [])],
    );
    ids.push(run.id);
  }
  return ids;
}

const AMOUNTS = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
let seed: Seed;

/** The workspace, its package applied, the quotes (through the API, so the history of every change is real) and the runs of the four workflows. */
async function seedWorkspace(env = 'dev'): Promise<Seed> {
  const w = await newPlanWs(env);
  const desired = seeded(await exporter.exportModel(w.ctx()));
  const dep = await applier.applyModel(w.ctx(), desired, { planHash: hashModel(renderPackage(await exporter.exportModel(w.ctx()))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee9' } });
  expect(dep.result).toBe('applied');
  // the calculated column needs the rule published: a second apply
  const withFee = clone(await exporter.exportModel(w.ctx()));
  withFee.tables.quotes!.table.columns.push({ key: 'fee', label: 'Fee', type: 'number', position: 7, calc: { rule: 'fee_rule', pin: null, inputs: { amount: { column: 'amount' } }, asOf: null } } as never);
  const dep2 = await applier.applyModel(w.ctx(), withFee, { planHash: hashModel(renderPackage(await exporter.exportModel(w.ctx()))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffeea' } });
  expect(dep2.result).toBe('applied');
  const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'quotes'`, [w.id]))[0]!.id;
  const rowId = new Map<string, string>();
  const rowNo = new Map<string, number>();
  const version = new Map<string, number>();
  for (const [i, amount] of AMOUNTS.entries()) {
    const code = `Q-${i + 1}`;
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { code, amount } });
    expect(r.status).toBe(201);
    rowId.set(code, (r.body as { id: string }).id);
    version.set(code, (r.body as { version: number }).version);
  }
  await primeWorkspaceKey(adminSql, w.id);
  for (const r of await adminSql<{ id: string; row_no: string }>(`select id, row_no from ${await relOf(adminSql, tableId)}`)) {
    const code = [...rowId.entries()].find(([, id]) => id === r.id)![0];
    rowNo.set(code, Number(r.row_no));
  }
  // the runs of the review: one per quote, as the history of the day (every one of them was approved)
  await seedRuns(w.id, 'quote_review', 'approve', AMOUNTS.length, { rows: AMOUNTS.map((_, i) => rowId.get(`Q-${i + 1}`)!), tableId });
  // Q-9 (amount 900) is edited afterwards: a replay must judge the row as it was, not as it is
  const q9 = await as('alice').patch(`/v1/tables/${tableId}/rows/${rowId.get('Q-9')!}`).send({ values: { amount: 100 }, expectedVersion: version.get('Q-9') });
  expect(q9.status).toBe(200);
  // the dispatches: five runs, each with a recorded answer of the read pre-call; the last one found no lead (the ledger holds the answer as the operation's output mapping made it)
  const dispatch = await seedRuns(w.id, 'quote_dispatch', 'dispatch', 5, {});
  const ops = (await adminSql<{ id: string }>(`select o.id from public.connector_operations o join public.connectors c on c.id = o.connector_id where c.workspace_id = $1 and c.key = 'crm' and o.key = 'search_lead'`, [w.id]))[0]!.id;
  for (const [i, runId] of dispatch.entries()) {
    const call = await makeCall(w.id, { operation_id: ops, connector_key: 'crm', operation_key: 'search_lead', run_id: runId, output: i === 4 ? { id: null, note: CANARY } : { id: `L-${i}`, note: CANARY }, status_code: 200 });
    await adminSql(`update public.run_history set steps = $2::jsonb where run_id = $1`, [runId, JSON.stringify([{ stage: 'pre_calls', key: 'lookup', status: 'passed', callId: call }])]);
  }
  // the notifications: three runs whose recorded pre-call wrote
  const notify = await seedRuns(w.id, 'quote_notify', 'notify', 3, {});
  const wops = (await adminSql<{ id: string }>(`select o.id from public.connector_operations o join public.connectors c on c.id = o.connector_id where c.workspace_id = $1 and c.key = 'crm' and o.key = 'create_lead'`, [w.id]))[0]!.id;
  for (const runId of notify) {
    const call = await makeCall(w.id, { operation_id: wops, connector_key: 'crm', operation_key: 'create_lead', run_id: runId, output: { id: 'N-1', note: CANARY }, status_code: 201 });
    await adminSql(`update public.run_history set steps = $2::jsonb where run_id = $1`, [runId, JSON.stringify([{ stage: 'pre_calls', key: 'create', status: 'passed', callId: call }])]);
  }
  // a long history (more than the default) of a transition with nothing to judge
  await seedRuns(w.id, 'quote_bulk', 'finish', REPLAY_DEFAULT + 10, {});
  const callsBefore = Number((await adminSql<{ n: string }>(`select count(*)::text n from public.integration_calls where workspace_id = $1`, [w.id]))[0]!.n);
  return { w, rowNo, rowId, callsBefore };
}

let turn = 0;
/** A plan of the workspace's own export with `edit` applied (the dev environment the workspace is set to). */
async function planOf(w: PlanWs, edit: (m: PackageModel) => void, replay?: number, env = 'dev'): Promise<PlanDTO> {
  const m = clone(await exporter.exportModel(w.ctx()));
  edit(m);
  const body = planBody(filesOf(m), { environment: { name: env, values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null }, ...(replay !== undefined ? { replay } : {}) });
  // the plan routes are rate limited per person (30 calls, 30 a minute): the people of the workspace take turns, and a refusal waits the second it names
  const who = (['alice', 'bob', 'carol'] as const)[turn++ % 3]!;
  for (let tries = 0; ; tries++) {
    try {
      return await makePlan(t, w, body, who);
    } catch (e) {
      if (tries >= 5 || !/rate_limited|Received: 429/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 1100));
    }
  }
}
const renamed = (key: string) => (m: PackageModel): void => {
  m.workflows[key]!.workflow.workflow.name = `${m.workflows[key]!.workflow.workflow.name} (renamed)`;
};
const replayOf = (p: PlanDTO, objectId: string): CheckFinding[] => p.findings.filter((f) => f.check === 'replay' && f.objectId === objectId);
const byCode = (fs: CheckFinding[], code: string): CheckFinding | undefined => fs.find((f) => f.code === code);
function expectNoValues(p: PlanDTO): void {
  const text = JSON.stringify(p.findings) + p.reportMarkdown;
  expect(text).not.toContain(CANARY);
  for (const f of p.findings) expect((f.recordKeys ?? []).length).toBeLessThanOrEqual(20);
}

describe('[platform] config plan replay', () => {
  beforeAll(async () => {
    seed = await seedWorkspace();
  });

  test('replay of an unchanged workflow is 200 same', async () => {
    const p = await planOf(seed.w, renamed('quote_bulk'));
    const fs = replayOf(p, 'workflow:quote_bulk');
    expect(fs.map((f) => ({ code: f.code, verdict: f.verdict, count: f.count }))).toEqual([{ code: 'replay_same', verdict: 'safe', count: REPLAY_DEFAULT }]);
    expect(REPLAY_DEFAULT).toBe(200);
    expect(p.blocked).toBe(false);
    expectNoValues(p);
  });

  test('--replay 50 caps cases', async () => {
    const p = await planOf(seed.w, renamed('quote_bulk'), 50);
    expect(byCode(replayOf(p, 'workflow:quote_bulk'), 'replay_same')?.count).toBe(50);
    // a request above the documented maximum is bounded to it, never run in full
    expect(REPLAY_MAX).toBeLessThanOrEqual(5000);
    expect(REPLAY_MAX).toBeGreaterThanOrEqual(REPLAY_DEFAULT);
  });

  test('a slab rule change shows N changed with keys', async () => {
    const p = await planOf(seed.w, (m) => void (m.rules.slab_ok!.rule.body = { '<=': [{ var: 'amount' }, 500] }));
    const fs = replayOf(p, 'workflow:quote_review');
    const changed = byCode(fs, 'replay_changed')!;
    // 600..1000 are over the new slab; Q-9 was 900 when it was approved (it is 100 now): the row is judged as it was
    expect({ verdict: changed.verdict, count: changed.count }).toEqual({ verdict: 'warns', count: 5 });
    const want = ['Q-6', 'Q-7', 'Q-8', 'Q-9', 'Q-10'].map((c) => `quotes #${seed.rowNo.get(c)}`).sort();
    expect([...(changed.recordKeys ?? [])].sort()).toEqual(want);
    expect(changed.message).toContain('checks');
    // the function check of the workflow does not run in a replay: the five moves that still pass were judged in part, never `same`
    expect(byCode(fs, 'replay_same')).toBeUndefined();
    expect({ verdict: byCode(fs, 'replay_partial')?.verdict, count: byCode(fs, 'replay_partial')?.count }).toEqual({ verdict: 'warns', count: 5 });
    // a warning does not block a plan
    expect(p.blocked).toBe(false);
    expectNoValues(p);
  });

  test('a function used by two workflows triggers replay for both', async () => {
    const p = await planOf(seed.w, (m) => void (m.functions.quote_check!.code = '(input) => ({ ok: input !== null })'));
    const review = replayOf(p, 'workflow:quote_review');
    const dispatch = replayOf(p, 'workflow:quote_dispatch');
    // the changed function is a check of the transition and does not run in a replay: no move of the workflow may read as one that ends as it did
    expect(byCode(review, 'replay_same')).toBeUndefined();
    expect({ verdict: byCode(review, 'replay_partial')?.verdict, count: byCode(review, 'replay_partial')?.count }).toEqual({ verdict: 'warns', count: 10 });
    expect(review.some((f) => f.message.includes('end as they did'))).toBe(false);
    expect(review.some((f) => f.verdict === 'safe')).toBe(false);
    // the recorded answer of the pre-call is replayed: the check that reads it fails for the run that found no lead
    expect(byCode(dispatch, 'replay_same')).toBeUndefined();
    expect(byCode(dispatch, 'replay_partial')?.count).toBe(4);
    expect(byCode(dispatch, 'replay_changed')?.count).toBe(1);
    expect(replayOf(p, 'workflow:quote_bulk')).toEqual([]);
    expectNoValues(p);
  });

  test('a write pre-call is skipped_write_call, never executed', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    // the platform refuses to publish a write before the commit, so the package that holds one is only ever a plan: the operation is declared a write in the plan
    const p = await planOf(seed.w, (m) => {
      renamed('quote_notify')(m);
      m.connectors.crm!.operations.create_lead!.readOnly = false;
    });
    const fs = replayOf(p, 'workflow:quote_notify');
    expect(fs.map((f) => ({ code: f.code, verdict: f.verdict, count: f.count }))).toEqual([{ code: 'replay_skipped_write_call', verdict: 'warns', count: 3 }]);
    // every move of the workflow was skipped: nothing was judged, so the workflow is not safe
    expect(fs.every((f) => f.verdict === 'safe')).toBe(false);
    // no call left the process and no call was recorded
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('crm.example.test'))).toEqual([]);
    const after = Number((await adminSql<{ n: string }>(`select count(*)::text n from public.integration_calls where workspace_id = $1`, [seed.w.id]))[0]!.n);
    expect(after).toBe(seed.callsBefore);
    expectNoValues(p);
  });

  test('[security] no record value, connector answer or key of the data is in a finding, the report or the plan', async () => {
    const p = await planOf(seed.w, (m) => {
      m.rules.slab_ok!.rule.body = { '<=': [{ var: 'amount' }, 500] };
      m.functions.quote_check!.code = '(input) => ({ ok: input !== null })';
      renamed('quote_notify')(m);
    });
    expect(p.findings.some((f) => f.check === 'replay')).toBe(true);
    expectNoValues(p);
    expect(JSON.stringify(p)).not.toContain('L-0');
    expect(JSON.stringify(p)).not.toContain('N-1');
    for (const f of p.findings.filter((x) => x.check === 'replay')) expect(Object.keys(f).sort()).toEqual(['check', 'code', 'count', 'message', 'objectId', 'verdict', ...(f.recordKeys ? ['recordKeys'] : [])].sort());
  });

  test('[security] the replay check cannot write: a read-only transaction runs it and no table of the run or the data changes', async () => {
    const ctx = seed.w.ctx();
    const db = t.app.get(DbService);
    const current = clone(await exporter.exportModel(ctx));
    const desired = clone(current);
    desired.rules.slab_ok!.rule.body = { '<=': [{ var: 'amount' }, 500] };
    const snap = async () =>
      (await adminSql<{ n: string }>(
        `select (select count(*) from public.run_history where workspace_id = $1)::text || '/' || (select count(*) from public.row_history where workspace_id = $1)::text || '/' || (select count(*) from public.integration_calls where workspace_id = $1)::text || '/' || (select count(*) from public.workflow_runs where workspace_id = $1)::text || '/' || (select count(*) from public.function_results where workspace_id = $1)::text n`,
        [seed.w.id],
      ))[0]!.n;
    const before = await snap();
    const found = await db.withTenantRead(
      ctx,
      (tx) =>
        replayCheck.run({
          tx, ctx, reader: (fn) => db.withTenantRead(ctx, fn, { primary: true }), now: new Date(), resolved: clone(current), current, desired,
          changes: [{ op: 'change', id: 'rule:slab_ok', kind: 'rule', key: 'slab_ok' } as never], env: planBody({}).environment, replay: 0, paused: [], minPlatformVersion: '1.0.0', platformVersion: '1.0.0', configMode: 'open',
        }),
      { primary: true },
    );
    expect(found.map((f) => f.code)).toContain('replay_changed');
    expect(await snap()).toBe(before);
  });

  test('[security] the replay code holds no statement that writes', () => {
    const dir = join(__dirname, '..', '..', 'src', 'modules', 'config', 'shadow');
    for (const f of readdirSync(dir).filter((x) => /(replay|rules-impact|functions-rerun).*\.ts$/.test(x) && !x.endsWith('.spec.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect({ f, writes: /\b(insertInto|updateTable|deleteFrom|insert\s+into|update\s+public|delete\s+from)\b/i.test(text) }).toEqual({ f, writes: false });
    }
  });
});

describe('[platform] config plan rules impact and function re-run', () => {
  test('a changed rule that computes a column reports how many rows would compute differently (a count, never a value)', async () => {
    const p = await planOf(seed.w, (m) => void (m.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 0.2] }));
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.objectId === 'rule:fee_rule');
    expect(f.map((x) => ({ code: x.code, verdict: x.verdict, count: x.count }))).toEqual([{ code: 'rule_impact_changed', verdict: 'warns', count: AMOUNTS.length }]);
    expect(f[0]!.message).toContain('quotes.fee');
    expect(p.blocked).toBe(false);
    expectNoValues(p);
  });

  test('a rule change that does not move a value is safe, and a rule no column computes has no impact finding', async () => {
    const same = await planOf(seed.w, (m) => void (m.rules.fee_rule!.rule.body = { '*': [0.1, { var: 'amount' }] }));
    expect(same.findings.filter((x) => x.check === 'rules_impact').map((x) => ({ code: x.code, verdict: x.verdict, count: x.count }))).toEqual([{ code: 'rule_impact_same', verdict: 'safe', count: AMOUNTS.length }]);
    const none = await planOf(seed.w, (m) => void (m.rules.slab_ok!.rule.body = { '<=': [{ var: 'amount' }, 500] }));
    expect(none.findings.filter((x) => x.check === 'rules_impact')).toEqual([]);
  });

  test('a rule that fails on the rows blocks, with the number of rows', async () => {
    const p = await planOf(seed.w, (m) => void (m.rules.fee_rule!.rule.body = { '/': [{ var: 'amount' }, 0] }));
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.code === 'rule_impact_errors');
    expect(f.map((x) => ({ verdict: x.verdict, count: x.count }))).toEqual([{ verdict: 'blocks', count: AMOUNTS.length }]);
    expect(p.blocked).toBe(true);
    expectNoValues(p);
  });

  test('a changed function is run again on the inputs of its tests: same, changed and errors are counted', async () => {
    const p = await planOf(seed.w, (m) => {
      const f = m.functions.quote_check!;
      f.code = '(input) => ({ ok: input.flag !== true })';
      f.tests.tests.push({ name: 'a flagged quote is refused', input: { flag: true }, expect: { ok: false } } as never);
    });
    const f = p.findings.filter((x) => x.check === 'functions_rerun' && x.objectId === 'function:quote_check');
    expect(f.map((x) => ({ code: x.code, verdict: x.verdict, count: x.count })).sort((a, b) => a.code.localeCompare(b.code))).toEqual([
      { code: 'function_rerun_changed', verdict: 'warns', count: 1 },
      { code: 'function_rerun_same', verdict: 'safe', count: 1 },
    ]);
    expectNoValues(p);
  });

  test('a function whose new code throws on an input of its tests is an error that blocks', async () => {
    const p = await planOf(seed.w, (m) => {
      const f = m.functions.quote_check!;
      f.code = '(input) => { if (input.flag === true) throw new Error("boom"); return { ok: true }; }';
      f.tests.tests.push({ name: 'a flagged quote throws', input: { flag: true }, expect: { $error: 'function_error' } } as never);
    });
    const f = p.findings.filter((x) => x.check === 'functions_rerun' && x.code === 'function_rerun_errors');
    expect(f.map((x) => ({ verdict: x.verdict, count: x.count }))).toEqual([{ verdict: 'blocks', count: 1 }]);
    expect(JSON.stringify(p.findings)).not.toContain('boom');
  });
});

// Review of task 23: what the checks must not leave silent. A second workspace (environment qa) holds the same keys and runs: it must contribute nothing to the first.
describe('[platform] config plan shadow checks: errors, budgets and what could not be judged', () => {
  let qa: Seed;
  beforeAll(async () => {
    qa = await seedWorkspace('qa');
  });
  afterEach(() => setShadowBudget(null));

  const divideByZero = (m: PackageModel): void => void (m.rules.slab_ok!.rule.body = { '/': [{ var: 'amount' }, 0] });

  test('T1 a rule of a check that errors on the replayed rows is replay_errors: blocks, with the count and the keys', async () => {
    const p = await planOf(seed.w, divideByZero);
    const fs = replayOf(p, 'workflow:quote_review');
    const e = byCode(fs, 'replay_errors');
    expect({ verdict: e?.verdict, count: e?.count }).toEqual({ verdict: 'blocks', count: AMOUNTS.length });
    expect([...(e?.recordKeys ?? [])].sort()).toEqual([...seed.rowNo.values()].map((n) => `quotes #${n}`).sort());
    expect(byCode(fs, 'replay_changed')).toBeUndefined();
    expect(p.blocked).toBe(true);
    expectNoValues(p);
  });

  test('T1b a check that answers false stays a warning (changed), not an error', async () => {
    const p = await planOf(seed.w, (m) => void (m.rules.slab_ok!.rule.body = { '<=': [{ var: 'amount' }, 500] }));
    expect(byCode(replayOf(p, 'workflow:quote_review'), 'replay_errors')).toBeUndefined();
    expect(byCode(replayOf(p, 'workflow:quote_review'), 'replay_changed')?.verdict).toBe('warns');
  });

  test('T2 replay_errors is not a hard check: a dev environment may accept it, qa may not', async () => {
    const codesOf = (p: PlanDTO): string[] => [...new Set(p.findings.filter((f) => f.verdict === 'blocks').map((f) => f.code))].sort();
    const dev = await planOf(seed.w, divideByZero);
    expect(codesOf(dev)).toContain('replay_errors');
    expect((await call(t, 'bob', 'post', url(seed.w, `plans/${dev.id}/approve`)).send({ accept: codesOf(dev) })).status).toBe(200);
    expect(await deploy(t, seed.w, { planId: dev.id }).then((r) => r.body?.details?.reason)).toBe('plan_blocked');
    const ok = await deploy(t, seed.w, { planId: dev.id, accept: codesOf(dev) });
    expect(ok.body?.details?.reason).not.toBe('plan_blocked');

    const q = await planOf(qa.w, divideByZero, undefined, 'qa');
    expect(codesOf(q)).toContain('replay_errors');
    expect((await call(t, 'bob', 'post', url(qa.w, `plans/${q.id}/approve`)).send({ accept: codesOf(q) })).status).toBe(200);
    const refused = await deploy(t, qa.w, { planId: q.id, accept: codesOf(q) });
    expect({ status: refused.status, reason: refused.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_blocked' });
    expect(refused.body?.details?.codes).toContain('replay_errors');
    expect((await planRow(q.id)).status).toBe('ready');
  });

  test('T3 no function sandbox: a changed function is could_not_check, blocks (fail closed)', async () => {
    const host = functionHost();
    setFunctionHost(null);
    try {
      const p = await planOf(seed.w, (m) => void (m.functions.quote_check!.code = '(input) => ({ ok: input !== null })'));
      const f = p.findings.filter((x) => x.check === 'functions_rerun' && x.objectId === 'function:quote_check');
      expect(f.map((x) => ({ code: x.code, verdict: x.verdict }))).toEqual([{ code: 'could_not_check', verdict: 'blocks' }]);
      expect(p.blocked).toBe(true);
    } finally {
      setFunctionHost(host);
    }
    expect(functionHost()).toBe(host);
  });

  test('T4 a spent time budget: every workflow not judged has its own non-safe finding, and none claims a full count', async () => {
    setShadowBudget({ replayMs: -1 });
    const p = await planOf(seed.w, (m) => {
      renamed('quote_review')(m);
      renamed('quote_bulk')(m);
    });
    for (const wf of ['quote_review', 'quote_bulk']) {
      const fs = replayOf(p, `workflow:${wf}`);
      expect(fs.map((f) => f.code)).toEqual(['replay_not_judged']);
      expect(fs[0]!.verdict).not.toBe('safe');
    }
    expect(p.findings.some((f) => f.code === 'replay_same')).toBe(false);
    expectNoValues(p);
  });

  test('T4b a budget that ends inside the evaluation judges what it reached and reports the rest', async () => {
    // a dry run counts the clock reads of a replay; the second run's clock jumps an hour at half of them (the budget is then spent inside the loop)
    const real = Date.now.bind(Date);
    let reads = 0;
    const counting = jest.spyOn(Date, 'now').mockImplementation(() => (reads++, real()));
    await planOf(seed.w, renamed('quote_bulk'));
    const total = reads;
    counting.mockRestore();
    let n = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + (n++ > total / 2 ? 3_600_000 : 0));
    const p = await planOf(seed.w, renamed('quote_bulk'));
    jest.restoreAllMocks();
    const fs = replayOf(p, 'workflow:quote_bulk');
    const left = byCode(fs, 'replay_not_judged');
    expect(left?.verdict).toBe('warns');
    expect(left?.count).toBeGreaterThan(0);
    const judged = fs.filter((f) => f.code !== 'replay_not_judged').reduce((a, f) => a + (f.count ?? 0), 0);
    expect(judged).toBeGreaterThan(0);
    expect(judged + left!.count!).toBe(REPLAY_DEFAULT);
  });

  test('T5 a changed rule that adds a required input the calc does not map is a finding with the row count, never silence', async () => {
    const p = await planOf(seed.w, (m) => void (m.rules.fee_rule!.rule.inputs = { amount: { required: true, type: 'number' }, surcharge: { required: true, type: 'number' } } as never));
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.objectId === 'rule:fee_rule');
    const e = f.find((x) => x.code === 'rule_impact_unmapped');
    expect({ verdict: e?.verdict, count: e?.count }).toEqual({ verdict: 'blocks', count: AMOUNTS.length });
    expectNoValues(p);
  });

  test('T6 a row with more changes after the move than the replay reads is skipped and counted, not judged on a half-restored row', async () => {
    const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'quotes'`, [qa.w.id]))[0]!.id;
    const made = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { code: 'Q-HIST', amount: 5 } });
    expect(made.status).toBe(201);
    const rowId = (made.body as { id: string }).id;
    await seedRuns(qa.w.id, 'quote_bulk', 'finish', 1, { rows: [rowId], tableId });
    await adminSql(
      `insert into public.row_history (workspace_id, table_id, row_id, changes, origin, created_at)
       select $1, $2, $3, '[{"column":"amount","old":1,"new":2}]'::jsonb, 'api', now() + (g || ' milliseconds')::interval from generate_series(1, 205) g`,
      [qa.w.id, tableId, rowId],
    );
    const p = await planOf(qa.w, renamed('quote_bulk'), undefined, 'qa');
    const fs = replayOf(p, 'workflow:quote_bulk');
    expect({ verdict: byCode(fs, 'replay_skipped_row_history')?.verdict, count: byCode(fs, 'replay_skipped_row_history')?.count }).toEqual({ verdict: 'warns', count: 1 });
    expect(byCode(fs, 'replay_same')?.count).toBe(REPLAY_DEFAULT - 1);
    expect(byCode(fs, 'replay_changed')).toBeUndefined();
  });

  test('a workspace never replays the runs of another workspace that holds the same keys', async () => {
    const p = await planOf(seed.w, renamed('quote_review'));
    expect(byCode(replayOf(p, 'workflow:quote_review'), 'replay_partial')?.count).toBe(AMOUNTS.length);
  });

  test('--replay above the maximum is capped, and the plan says so', async () => {
    const p = await planOf(seed.w, renamed('quote_review'), REPLAY_MAX + 500);
    const f = p.findings.find((x) => x.code === 'replay_capped');
    expect({ verdict: f?.verdict, check: f?.check }).toEqual({ verdict: 'safe', check: 'replay' });
  });

  test('a changed rule not measured in time is a finding, not silence; a code rule is a warning', async () => {
    setShadowBudget({ impactMs: -1 });
    const p = await planOf(seed.w, (m) => void (m.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 0.3] }));
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.objectId === 'rule:fee_rule');
    expect(f.map((x) => x.code)).toEqual(['rule_impact_not_measured']);
    expect(f[0]!.verdict).not.toBe('safe');
  });

  test('a spent function re-run budget reports what was not run (could_not_check when nothing ran)', async () => {
    setShadowBudget({ rerunMs: -1 });
    const p = await planOf(seed.w, (m) => void (m.functions.quote_check!.code = '(input) => ({ ok: input !== null })'));
    const f = p.findings.filter((x) => x.check === 'functions_rerun' && x.objectId === 'function:quote_check');
    expect(f.map((x) => ({ code: x.code, verdict: x.verdict }))).toEqual([{ code: 'could_not_check', verdict: 'blocks' }]);
  });

  test('item 4: a row added after the plan that the new rule cannot compute refuses the apply (plan_blocked, rule_impact_errors)', async () => {
    const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'quotes'`, [qa.w.id]))[0]!.id;
    const p = await planOf(qa.w, (m) => void (m.rules.fee_rule!.rule.body = { '/': [1000, { var: 'amount' }] }), undefined, 'qa');
    // the plan is clean when it is made: every row of the table has an amount the new rule divides by
    expect(p.blocked).toBe(false);
    expect(p.findings.filter((f) => f.verdict === 'blocks')).toEqual([]);
    expect((await call(t, 'bob', 'post', url(qa.w, `plans/${p.id}/approve`)).send({ accept: [] })).status).toBe(200);
    // a day later (here: a moment later) a row exists that the new rule errors on
    const made = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { code: 'Q-ZERO', amount: 0 } });
    expect(made.status).toBe(201);
    const refused = await deploy(t, qa.w, { planId: p.id });
    expect({ status: refused.status, reason: refused.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_blocked' });
    expect(refused.body?.details?.codes).toContain('rule_impact_errors');
    expect((await planRow(p.id)).status).toBe('ready');
  });
});

// Review of task 23, round 2 (findings 1, 7 and 8 of the rules impact check). The workspace `r2` is changed by the tests below; the others are not.
describe('[platform] config plan rules impact: rows are counted, new columns and pins are named', () => {
  let r2: Seed;
  const impactOf = (p: PlanDTO, id: string): CheckFinding[] => p.findings.filter((f) => f.check === 'rules_impact' && f.objectId === id);
  const physical = async (ws: string, key: string): Promise<string> => {
    await primeWorkspaceKey(adminSql, ws);
    const id = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = $2`, [ws, key]))[0]!.id;
    return relOf(adminSql, id);
  };
  beforeAll(async () => {
    r2 = await seedWorkspace();
  });
  afterEach(() => setShadowBudget(null));

  test('T3b rows the current version cannot compute are counted, and the counts across findings add up to the rows evaluated', async () => {
    const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'quotes'`, [r2.w.id]))[0]!.id;
    // two rows with an amount of zero (the version published below divides by it), written while the rule still multiplies
    for (const code of ['Q-9', 'Q-10']) {
      const id = r2.rowId.get(code)!;
      const got = await as('alice').get(`/v1/tables/${tableId}/rows/${id}`);
      expect(got.status).toBe(200);
      const done = await as('alice').patch(`/v1/tables/${tableId}/rows/${id}`).send({ values: { amount: 0 }, expectedVersion: (got.body as { row: { version: number } }).row.version });
      if (done.status !== 200) throw new Error(JSON.stringify(done.body));
    }
    // three rows dated before the first version of the rule: the version in force on their date is none
    await adminSql(`update ${await physical(r2.w.id, 'quotes')} set created_at = now() - interval '400 days' where row_no in (${['Q-1', 'Q-2', 'Q-3'].map((c) => r2.rowNo.get(c)!).join(', ')})`);
    const cur = clone(await exporter.exportModel(r2.w.ctx()));
    cur.rules.fee_rule!.rule.body = { '/': [100, { var: 'amount' }] };
    cur.rules.fee_rule!.tests.tests = [{ name: 'a ratio', input: { amount: 50 }, expect: 2 }] as never;
    const dep = await applier.applyModel(r2.w.ctx(), cur, { planHash: hashModel(renderPackage(await exporter.exportModel(r2.w.ctx()))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffeeb' } });
    expect(dep.result).toBe('applied');

    const p = await planOf(r2.w, (m) => void (m.rules.fee_rule!.rule.body = { '/': [200, { var: 'amount' }] }));
    const f = impactOf(p, 'rule:fee_rule');
    const total = f.filter((x) => x.code !== 'rule_impact_partial' && x.code !== 'rule_impact_not_measured').reduce((a, x) => a + (x.count ?? 0), 0);
    expect(total).toBe(AMOUNTS.length);
    expect(Object.fromEntries(f.map((x) => [x.code, x.count]))).toEqual({ rule_impact_changed: 5, rule_impact_new_value: 3, rule_impact_failing_before: 2 });
    // rows the old version could not compute and the new one can are a change, not a pass
    expect(f.find((x) => x.code === 'rule_impact_new_value')?.verdict).toBe('warns');
    expect(f.some((x) => x.verdict === 'blocks')).toBe(false);
    expectNoValues(p);
  });

  test('item 7: a new calculated column on a table that holds rows is a finding naming the column, with the number of rows', async () => {
    const p = await planOf(seed.w, (m) => void m.tables.quotes!.table.columns.push({ key: 'fee2', label: 'Fee 2', type: 'number', position: 8, calc: { rule: 'fee_rule', pin: null, inputs: { amount: { column: 'amount' } }, asOf: null } } as never));
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.code === 'rule_impact_new_column');
    expect(f.map((x) => ({ verdict: x.verdict, count: x.count }))).toEqual([{ verdict: 'warns', count: AMOUNTS.length }]);
    expect(f[0]!.message).toContain('quotes.fee2');
    expectNoValues(p);
  });

  test('item 8: a pin the plan adds is not safe: the column is named, with the count, as a warning', async () => {
    const p = await planOf(seed.w, (m) => {
      m.rules.fee_rule!.rule.body = { '/': [{ var: 'amount' }, 0] };
      const fee = m.tables.quotes!.table.columns.find((c) => c.key === 'fee') as { calc: { pin: number | null } };
      fee.calc.pin = 1;
    });
    const f = impactOf(p, 'rule:fee_rule');
    expect(f.some((x) => x.verdict === 'blocks' || x.code === 'rule_impact_pinned')).toBe(false);
    expect(f.map((x) => ({ code: x.code, verdict: x.verdict, count: x.count }))).toEqual([{ code: 'rule_impact_pin_unverified', verdict: 'warns', count: 1 }]);
    expect(f[0]!.message).toContain('quotes.fee');
    expectNoValues(p);
  });
});

// Backlog 16: a column counts as pinned (safe) only when the pin is the one the workspace runs and names a version it holds.
describe('[platform] config plan rules impact: a pin is safe only when unchanged and held', () => {
  let r3: Seed;
  const impactOf = (p: PlanDTO): CheckFinding[] => p.findings.filter((f) => f.check === 'rules_impact' && f.objectId === 'rule:fee_rule');
  const shape = (fs: CheckFinding[]) => fs.map((x) => ({ code: x.code, verdict: x.verdict, count: x.count }));
  const pinTo = (m: PackageModel, pin: number | null): void => void ((m.tables.quotes!.table.columns.find((c) => c.key === 'fee') as { calc: { pin: number | null } }).calc.pin = pin);
  beforeAll(async () => {
    r3 = await seedWorkspace();
    // the workspace holds versions 1 and 2 of the rule, and the column is pinned to 1
    const cur = clone(await exporter.exportModel(r3.w.ctx()));
    cur.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 3] };
    cur.rules.fee_rule!.tests.tests = [{ name: 'triple', input: { amount: 2 }, expect: 6 }] as never;
    pinTo(cur, 1);
    const dep = await applier.applyModel(r3.w.ctx(), cur, { planHash: hashModel(renderPackage(await exporter.exportModel(r3.w.ctx()))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffeeb' } });
    expect(dep.result).toBe('applied');
  });

  test('an unchanged pin to a held version stays safe when the rule changes', async () => {
    const p = await planOf(r3.w, (m) => void (m.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 5] }));
    expect(shape(impactOf(p))).toEqual([{ code: 'rule_impact_pinned', verdict: 'safe', count: 1 }]);
  });

  test('a pin changed to another held version is a warning', async () => {
    const p = await planOf(r3.w, (m) => pinTo(m, 2));
    expect(p.findings.some((x) => x.check === 'rules_impact' && x.code === 'rule_impact_pinned')).toBe(false);
    const f = p.findings.filter((x) => x.check === 'rules_impact' && x.code === 'rule_impact_pin_unverified');
    expect(f.map((x) => ({ verdict: x.verdict, count: x.count }))).toEqual([{ verdict: 'warns', count: 1 }]);
    expect(f[0]!.message).toContain('quotes.fee');
    expectNoValues(p);
  });

  test('a pin removed is not pinned, and a pin to a version the workspace does not hold is a warning', async () => {
    const p = await planOf(r3.w, (m) => {
      m.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 5] };
      pinTo(m, 9);
    });
    expect(shape(impactOf(p))).toEqual([{ code: 'rule_impact_pin_unverified', verdict: 'warns', count: 1 }]);
  });

  test('a pin to the version the same plan publishes is a warning, not safe', async () => {
    const p = await planOf(r3.w, (m) => {
      m.rules.fee_rule!.rule.body = { '*': [{ var: 'amount' }, 5] };
      pinTo(m, 3);
    });
    expect(shape(impactOf(p))).toEqual([{ code: 'rule_impact_pin_unverified', verdict: 'warns', count: 1 }]);
    expectNoValues(p);
  });
});

// Review of task 23, round 2 (finding 5): the function re-run check, called on its own (the plan around it adds nothing to these cases).
describe('[platform] functions re-run: no input, a missing side, the input cap and a budget spent inside a function', () => {
  afterEach(() => {
    setShadowBudget(null);
    jest.restoreAllMocks();
  });
  const meta = { ...clone(FUNCTION).meta, inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { n: { type: 'number', 'x-wb-type': 'number' } } } };
  const bundle = (code: string, n: number) => ({ meta, code, tests: { tests: Array.from({ length: n }, (_x, k) => ({ name: `case ${k}`, input: { n: k }, expect: { ok: true } })) } });
  const run = (current: Record<string, unknown>, desired: Record<string, unknown>): Promise<CheckFinding[]> =>
    functionsRerunCheck.run({ changes: [{ op: 'change', id: 'function:quote_check', kind: 'function', key: 'quote_check' }], current: { functions: current }, desired: { functions: desired } } as never);
  const shape = (fs: CheckFinding[]) => fs.map((f) => ({ code: f.code, verdict: f.verdict, count: f.count }));

  test('a changed function with no test input to run is function_rerun_no_inputs and warns: it never ran', async () => {
    expect(shape(await run({ quote_check: bundle('(input) => ({ ok: true })', 0) }, { quote_check: bundle('(input) => ({ ok: false })', 0) }))).toEqual([{ code: 'function_rerun_no_inputs', verdict: 'warns', count: undefined }]);
  });

  test('a changed function that one side holds no code for is could_not_check and blocks', async () => {
    const one = { quote_check: bundle('(input) => ({ ok: true })', 1) };
    expect(shape(await run({}, one))).toEqual([{ code: 'could_not_check', verdict: 'blocks', count: undefined }]);
    expect(shape(await run(one, {}))).toEqual([{ code: 'could_not_check', verdict: 'blocks', count: undefined }]);
  });

  test('60 distinct inputs run at most 50 times', async () => {
    const fs = await run({ quote_check: bundle('(input) => ({ ok: input.n >= 0 })', 60) }, { quote_check: bundle('(input) => ({ ok: input.n > -1 })', 60) });
    expect(shape(fs)).toEqual([{ code: 'function_rerun_same', verdict: 'safe', count: 50 }]);
    expect(fs[0]!.message).toContain('of 50 inputs');
  });

  test('a budget spent inside a function is function_rerun_partial (warns) with the counts of what ran and what did not', async () => {
    const was = { quote_check: bundle('(input) => ({ ok: true })', 10) };
    const will = { quote_check: bundle('(input) => ({ ok: true })', 10) };
    // a dry run counts the clock reads; the second run's clock jumps an hour at half of them
    const real = Date.now.bind(Date);
    let reads = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => (reads++, real()));
    expect(shape(await run(was, will))).toEqual([{ code: 'function_rerun_same', verdict: 'safe', count: 10 }]);
    const total = reads;
    jest.restoreAllMocks();
    let n = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + (n++ > total / 2 ? 3_600_000 : 0));
    const fs = await run(was, will);
    jest.restoreAllMocks();
    const partial = fs.find((f) => f.code === 'function_rerun_partial');
    const same = fs.find((f) => f.code === 'function_rerun_same');
    expect(partial?.verdict).toBe('warns');
    expect(partial!.count).toBeGreaterThan(0);
    expect(same!.count).toBeGreaterThan(0);
    expect(same!.count! + partial!.count!).toBe(10);
    expect(fs.some((f) => f.verdict === 'blocks')).toBe(false);
  });
});
