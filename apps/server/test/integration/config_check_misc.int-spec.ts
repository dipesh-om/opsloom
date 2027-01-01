// Config as code, task 20: the reference, secret, drift, schedule, inflow-mapping and webhook checks of a plan. One test per code, each through a real plan
// (the route, the worker, the stored result), never a hand-built check input. Fictional data only. Every canary below must appear nowhere in a finding or the report.
import { objectHash, parsePackage, renderPackage, type PackageModel } from '@wb/config-format';
import type { PlanDTO } from '@wb/types';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { ConfigPlanService } from '../../src/modules/config/plan/config-plan.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow } from '../support/factories';
import { as } from '../support/http';
import { approve, call, deploy, filesOf, fixtureFiles, makePlan, newPlanWs, planBody, planRow, url, type PlanWs } from '../support/config-plan';
import { columnPhysicalOf, relOf } from '../support/physical';

jest.setTimeout(300_000);

let t: TestApp;
let exporter: ConfigExportService;
const SECRET_CANARY = 'canary-secret-7731';
const ROW_CANARY = 'canary-row-5521';
const URL_CANARY = 'crm.dev.example.test';
const VALUES = { CRM_BASE_URL: `https://${URL_CANARY}` };

beforeAll(async () => {
  t = await createTestApp();
  exporter = t.app.get(ConfigExportService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const envOf = (name: string, values: Record<string, string> = VALUES) => ({ name, values, schedules: { run: [] }, allowedHosts: null, mocks: null });
const setSecret = async (w: PlanWs, name = 'CRM_KEY', value = SECRET_CANARY): Promise<void> => void expect((await as('alice').put(url(w, `secrets/${name}`)).send({ value })).status).toBe(200);

/** The conformance fixture package (a connector with a secret, a webhook and a schedule invoker, an inflow with a mapping, a table with a status column), edited. */
function fixture(edit: (m: PackageModel) => void = () => undefined): PackageModel {
  const m = clone(parsePackage(new Map(Object.entries(fixtureFiles()))).model);
  edit(m);
  return m;
}
/** A plan of the fixture over a workspace. */
const planFixture = (w: PlanWs, edit: (m: PackageModel) => void = () => undefined, env = envOf('dev')): Promise<PlanDTO> => makePlan(t, w, planBody(filesOf(fixture(edit)), { environment: env }));
/** A plan of the workspace's own export with `edit` applied. */
async function planOf(w: PlanWs, edit: (m: PackageModel) => void, env = envOf('dev', {})): Promise<PlanDTO> {
  const m = clone(await exporter.exportModel(w.ctx()));
  m.environments = clone(fixture().environments);
  for (const e of Object.values(m.environments)) e.mocks = [];
  edit(m);
  return makePlan(t, w, planBody(filesOf(m), { environment: env }));
}
const codes = (p: PlanDTO): string[] => p.findings.map((f) => f.code).sort();
const all = (p: PlanDTO, code: string) => p.findings.filter((f) => f.code === code);
const one = (p: PlanDTO, code: string) => {
  const f = all(p, code);
  expect({ code, found: f.length }).toEqual({ code, found: 1 });
  return f[0]!;
};
/** No secret value, URL or record value is in a finding or the report; at most 20 record keys. */
function expectNoValues(p: PlanDTO): void {
  for (const f of p.findings) expect((f.recordKeys ?? []).length).toBeLessThanOrEqual(20);
  const text = JSON.stringify(p.findings) + p.reportMarkdown;
  for (const canary of [SECRET_CANARY, ROW_CANARY, URL_CANARY, '/v1/invokers/', 'https://']) expect(text).not.toContain(canary);
}
/** The fixture, applied to a workspace set to `env` (plan, approval by a second person, deployment). */
async function applyFixture(env = 'dev'): Promise<PlanWs> {
  const w = await newPlanWs(env);
  await setSecret(w);
  const plan = await makePlan(t, w, planBody(fixtureFiles(), { environment: envOf(env) }));
  expect({ blocked: plan.blocked, blockers: plan.findings.filter((f) => f.verdict === 'blocks') }).toEqual({ blocked: false, blockers: [] });
  expect((await approve(t, w, plan.id)).status).toBe(200);
  const r = await deploy(t, w, { planId: plan.id });
  expect({ status: r.status, body: r.status === 201 ? null : r.body }).toEqual({ status: 201, body: null });
  return w;
}

/** The IST wall clock of an instant, as the plan prints it. */
const ist = (d: Date): string => `${new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ')} IST`;
/** A cron that fires `min` minutes from now (IST, daily). */
const cronIn = (min: number): string => {
  const d = new Date(Date.now() + 330 * 60_000 + min * 60_000);
  return `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`;
};
const chase = (m: PackageModel) => m.workflows.car_handover!.workflow.invokers.find((i) => i.key === 'daily_chase')!;
const runDaily = (m: PackageModel): void => {
  m.environments.dev!.schedules = ['workflow: car_handover.daily_chase'];
  chase(m).enabled = true;
};

describe('[platform] config plan checks: references and secrets', () => {
  test('unresolved_ref: a reference to an object the package does not hold blocks, and cannot be accepted', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const p = await planFixture(w, (m) => {
      m.inflows.crm_leads!.sync.table = 'no_such_table';
    });
    const refs = all(p, 'unresolved_ref');
    expect(refs.length).toBeGreaterThan(0);
    expect({ verdicts: [...new Set(refs.map((f) => f.verdict))], checks: [...new Set(refs.map((f) => f.check))], blocked: p.blocked }).toEqual({ verdicts: ['blocks'], checks: ['package'], blocked: true });
    expectNoValues(p);
  });

  test('removed_but_referenced: removing a workflow that a status column of the workspace is still bound to blocks, with the count', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    await makeWorkflow(w.id, 'alice', {
      key: 'service_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const p = await planOf(w, (m) => {
      delete m.workflows.service_flow;
      delete m.tables.vehicles!.table.columns.find((c) => c.key === 'stage')!.statusWorkflow;
    });
    const f = one(p, 'removed_but_referenced');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', count: 1, objectId: 'workflow:service_flow', keys: ['vehicles.stage'], blocked: true });
    // keeping the workflow clears it
    expect(codes(await planOf(w, () => undefined))).not.toContain('removed_but_referenced');
  });

  test('removed_but_referenced: the same plan dropping the status column itself still reports the binding of the workspace', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    await makeWorkflow(w.id, 'alice', {
      key: 'service_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const p = await planOf(w, (m) => {
      delete m.workflows.service_flow;
      m.tables.vehicles!.table.columns = m.tables.vehicles!.table.columns.filter((c) => c.key !== 'stage');
    });
    const f = one(p, 'removed_but_referenced');
    expect({ verdict: f.verdict, objectId: f.objectId, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', objectId: 'workflow:service_flow', keys: ['vehicles.stage'], blocked: true });
    expectNoValues(p);
  });

  test('removed_but_referenced: the conformance case, a status column only the target holds (its table is not in the package) is reported', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'bays', [colReq('text', { key: 'bay_no' })]);
    await makeWorkflow(w.id, 'alice', {
      key: 'service_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const p = await planOf(w, (m) => {
      delete m.workflows.service_flow;
      delete m.tables.bays;
    });
    expect(p.changes.some((c) => c.kind === 'table' && c.op === 'remove' && c.key === 'bays')).toBe(true);
    const f = one(p, 'removed_but_referenced');
    expect({ verdict: f.verdict, check: f.check, objectId: f.objectId, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', check: 'live_references', objectId: 'workflow:service_flow', keys: ['bays.stage'], blocked: true });
    expectNoValues(p);
  });

  test('secret_unset: a secret the package links or its environment lists that the workspace lacks blocks; setting it clears it; no value is shown', async () => {
    const w = await newPlanWs();
    const p = await planFixture(w);
    const f = one(p, 'secret_unset');
    expect({ verdict: f.verdict, objectId: f.objectId, count: f.count, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', objectId: 'secret:CRM_KEY', count: 2, keys: ['connector:crm', 'environment:dev'], blocked: true });
    // the apply's own refusal of the same link is not reported twice
    expect(codes(p)).not.toContain('secret_missing');
    await setSecret(w);
    const after = await planFixture(w);
    expect(codes(after)).not.toContain('secret_unset');
    expect(after.blocked).toBe(false);
    expectNoValues(after);
    expectNoValues(p);
  });

  test('secret_unset for an oauth2 clientId link: the name the clientId links to blocks until it is set, and is reported against the connector', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const linked = (m: PackageModel): void => {
      const c = m.connectors.crm!.connector;
      c.authType = 'oauth2_client_credentials';
      c.authConfig = { tokenUrl: 'https://auth.example.test/token', clientId: { secret: 'CRM_CLIENT_ID' } };
    };
    const p = await planFixture(w, linked);
    const f = one(p, 'secret_unset');
    expect({ verdict: f.verdict, objectId: f.objectId, count: f.count, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', objectId: 'secret:CRM_CLIENT_ID', count: 1, keys: ['connector:crm'], blocked: true });
    expect(codes(p)).not.toContain('secret_missing');
    await setSecret(w, 'CRM_CLIENT_ID', 'canary-client-id-9912');
    const after = await planFixture(w, linked);
    expect(codes(after)).not.toContain('secret_unset');
    expect(after.blocked).toBe(false);
    expect(JSON.stringify(after)).not.toContain('canary-client-id-9912');
  });

  test('secret_unset at apply: a secret the environment lists that is deleted after the plan refuses the apply (plan_blocked, a hard check), and the apply rolls back', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    await setSecret(w, 'EXTRA_TOKEN', SECRET_CANARY);
    const plan = await planFixture(w, (m) => void m.environments.dev!.secrets!.push('EXTRA_TOKEN'));
    expect({ blocked: plan.blocked, blockers: plan.findings.filter((f) => f.verdict === 'blocks') }).toEqual({ blocked: false, blockers: [] });
    expect((await approve(t, w, plan.id)).status).toBe(200);
    // plans live a day: the name is gone by the time the plan is applied
    await adminSql(`delete from public.config_secret_names where workspace_id = $1 and name = 'EXTRA_TOKEN'`, [w.id]);
    for (const accept of [undefined, ['secret_unset']]) {
      const r = await deploy(t, w, { planId: plan.id, ...(accept ? { accept } : {}) });
      expect({ status: r.status, code: r.body?.details?.reason ?? r.body?.code, codes: r.body?.details?.codes }).toEqual({ status: 409, code: expect.any(String), codes: ['secret_unset'] });
      expect(JSON.stringify(r.body)).not.toContain(SECRET_CANARY);
    }
    // rolled back: nothing applied, the plan can still be applied once the secret is set again
    expect((await planRow(plan.id)).status).toBe('ready');
    expect(await adminSql(`select 1 from public.config_applied_objects where workspace_id = $1`, [w.id])).toEqual([]);
    expect(await adminSql(`select 1 from public.data_tables where workspace_id = $1 and key = 'car_handovers'`, [w.id])).toEqual([]);
    await setSecret(w, 'EXTRA_TOKEN', SECRET_CANARY);
    expect((await deploy(t, w, { planId: plan.id })).status).toBe(201);
  });

  test('a check that throws fails the plan with a code; it is never a ready plan', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const off = t.app.get(ConfigPlanService).register({ name: 'boom', run: () => Promise.reject(new Error(`boom ${SECRET_CANARY}`)) });
    try {
      const p = await planFixture(w);
      expect({ status: p.status, blocked: p.blocked }).toEqual({ status: 'failed', blocked: true });
      expect(JSON.stringify(p)).not.toContain(SECRET_CANARY);
    } finally {
      off();
    }
    expect((await planFixture(w)).status).toBe('ready');
  });

  test('secret_unset: an own secret (exported under a fallback name) never blocks an unrelated edit; a link to a name nobody set still does', async () => {
    const w = await applyFixture();
    const id = (await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1 and key = 'crm'`, [w.id]))[0]!.id;
    await as('alice').put(`/v1/connectors/${id}/secret`).send({ secret: SECRET_CANARY }).expect(204);
    const exported = await exporter.exportModel(w.ctx());
    const fallback = exported.connectors.crm!.connector.secret!.secret;
    // the fallback name is not a workspace secret name (the apply's own rule never asks for it)
    expect(await adminSql(`select 1 from public.config_secret_names where workspace_id = $1 and name = $2`, [w.id, fallback])).toEqual([]);
    const edit = await planOf(w, (m) => void (m.connectors.crm!.connector.name = 'CRM (renamed for the test)'), envOf('dev', VALUES));
    expect({ codes: codes(edit).filter((c) => c === 'secret_unset' || c === 'secret_missing'), blockers: edit.findings.filter((f) => f.verdict === 'blocks' && f.code !== 'drift').map((f) => `${f.check}:${f.code}`) }).toEqual({ codes: [], blockers: [] });
    expect(edit.changes.some((c) => c.kind === 'connector')).toBe(true);
    // (the own secret changed the connector since the apply, so the plan may report drift on it: that is the drift check's, not a secret's)
    // pointing the connector at a name the workspace lacks is a new link: it blocks
    const link = await planOf(w, (m) => void (m.connectors.crm!.connector.secret = { secret: 'NOT_SET_ANYWHERE' }), envOf('dev', VALUES));
    expect(one(link, 'secret_unset').objectId).toBe('secret:NOT_SET_ANYWHERE');
    expect(link.blocked).toBe(true);
    expectNoValues(edit);
  });

  test('placeholder_unresolved: a ${NAME} the environment has no value for blocks, naming the placeholder only', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const p = await planFixture(w, () => undefined, envOf('dev', {}));
    const f = one(p, 'placeholder_unresolved');
    expect({ verdict: f.verdict, check: f.check, count: f.count, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', check: 'placeholder', count: 1, keys: ['CRM_BASE_URL'], blocked: true });
    expect(codes(p)).not.toContain('unresolved_placeholder');
    expectNoValues(p);
    expect(codes(await planFixture(w))).not.toContain('placeholder_unresolved');
  });
});

describe('[platform] config plan checks: drift', () => {
  test('a clean apply records what the export gives: every recorded hash equals the export, including a table bound to a workflow, so the next plan has no drift', async () => {
    const w = await applyFixture();
    const files = renderPackage(await exporter.exportModel(w.ctx()));
    const rows = await adminSql<{ object_id: string; hash: string }>(`select object_id, hash from public.config_applied_objects where workspace_id = $1 order by object_id`, [w.id]);
    expect(rows.map((r) => r.object_id)).toEqual(expect.arrayContaining(['table:car_handovers', 'column:car_handovers.status', 'workflow:car_handover']));
    expect(rows.filter((r) => objectHash(files, r.object_id) !== r.hash).map((r) => r.object_id)).toEqual([]);
    // so a plan that touches the bound table (its column label) finds nothing changed by hand
    const p = await planOf(w, (m) => void (m.tables.car_handovers!.table.columns.find((c) => c.key === 'reg_no')!.label = 'Registration (INR)'), envOf('dev', VALUES));
    expect(all(p, 'drift').map((f) => f.objectId)).toEqual([]);
  });

  test('drift: an object changed by hand after the last apply blocks a plan that changes it; untouched objects and a clean target do not', async () => {
    const w = await applyFixture();
    const label = (m: PackageModel): void => void (m.tables.fee_schemes!.table.columns.find((c) => c.key === 'daily_fee')!.label = 'Daily fee (INR)');
    // nothing edited by hand since the apply: no drift
    const control = await planOf(w, label, envOf('dev', VALUES));
    expect(control.findings.filter((f) => f.code === 'drift').map((f) => f.objectId)).toEqual([]);
    await adminSql(`update public.data_tables set name = 'Edited by break glass' where workspace_id = $1 and key = 'fee_schemes'`, [w.id]);
    const p = await planOf(w, label, envOf('dev', VALUES));
    const drifted = all(p, 'drift');
    expect(drifted.length).toBeGreaterThan(0);
    expect(drifted.every((f) => f.verdict === 'blocks' && f.check === 'drift' && /^(table|column):fee_schemes/.test(f.objectId))).toBe(true);
    expect(drifted[0]!.message).toContain('--accept drift');
    expect(p.blocked).toBe(true);
    expectNoValues(p);
  });

  test('drift: outside dev it is the one blocker an approved plan may accept (and a hard blocker still stands)', async () => {
    const w = await applyFixture('prod');
    await adminSql(`update public.data_tables set name = 'Edited by break glass' where workspace_id = $1 and key = 'fee_schemes'`, [w.id]);
    const edit = (m: PackageModel): void => void (m.tables.fee_schemes!.table.columns.find((c) => c.key === 'daily_fee')!.label = 'Daily fee (INR)');
    const plan = await planOf(w, edit, envOf('prod', VALUES));
    expect(codes(plan)).toContain('drift');
    expect((await call(t, 'bob', 'post', url(w, `plans/${plan.id}/approve`)).send({ accept: ['drift'] })).status).toBe(200);
    expect((await deploy(t, w, { planId: plan.id })).status).toBe(409);
    const ok = await deploy(t, w, { planId: plan.id, accept: ['drift'] });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 201, result: 'applied' });

    // a missing secret is a fact, not a risk: not even dev may accept it
    const dev = await newPlanWs('dev');
    const blocked = await planFixture(dev);
    expect(codes(blocked)).toContain('secret_unset');
    expect((await call(t, 'bob', 'post', url(dev, `plans/${blocked.id}/approve`)).send({ accept: ['secret_unset'] })).status).toBe(200);
    const refused = await deploy(t, dev, { planId: blocked.id, accept: ['secret_unset'] });
    expect({ status: refused.status, codes: refused.body?.details?.codes }).toEqual({ status: 409, codes: ['secret_unset'] });
  });
});

describe('[platform] config plan checks: schedules', () => {
  test('cron_invalid: a schedule that is not a five-field cron blocks, for a workflow, an inflow and a report; it cannot be accepted', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    for (const bad of ['61 9 * * *', '0 9 * *', '@daily', '0 0 9 * * *']) {
      const p = await planFixture(w, (m) => void (chase(m).config.cron = bad));
      const f = one(p, 'cron_invalid');
      expect({ bad, verdict: f.verdict, check: f.check, objectId: f.objectId, blocked: p.blocked }).toEqual({ bad, verdict: 'blocks', check: 'schedules', objectId: 'workflow:car_handover.daily_chase', blocked: true });
    }
    const inflow = await planFixture(w, (m) => {
      m.inflows.crm_leads!.sync.trigger = 'schedule';
      m.inflows.crm_leads!.sync.scheduleCron = 'every day';
    });
    expect(inflow.findings.filter((f) => f.code === 'cron_invalid').map((f) => f.objectId)).toEqual(['inflow:crm_leads']);
    const report = await planFixture(w, (m) => {
      m.environments.dev!.schedules = ['report: handovers_by_hub'];
      m.reports.handovers_by_hub!.schedule = '99 99 * * *';
    });
    expect(report.findings.filter((f) => f.code === 'cron_invalid').map((f) => f.objectId)).toEqual(['report:handovers_by_hub']);
    expect(codes(await planFixture(w))).not.toContain('cron_invalid');
  });

  test('a report schedule is validated where the environment pauses it, and one that refreshes too often is cron_invalid', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    // dev does not list the report, so the plan pauses it: a bad cron is still found, and a good one still lists its next runs
    const bad = await planFixture(w, (m) => void (m.reports.handovers_by_hub!.schedule = '99 99 * * *'));
    expect(bad.findings.filter((f) => f.code === 'cron_invalid').map((f) => f.objectId)).toEqual(['report:handovers_by_hub']);
    expect(bad.blocked).toBe(true);
    const good = await planFixture(w);
    expect(good.findings.find((f) => f.code === 'next_runs' && f.objectId === 'report:handovers_by_hub')!.message).toContain('Not running in this environment');
    // every 5 minutes is valid cron but under the report minimum: a finding in the plan, run or paused, not an apply-only refusal
    for (const listed of [false, true]) {
      const often = await planFixture(w, (m) => {
        if (listed) m.environments.dev!.schedules = ['report: handovers_by_hub'];
        m.reports.handovers_by_hub!.schedule = '*/5 * * * *';
      });
      const f = one(often, 'cron_invalid');
      expect({ listed, objectId: f.objectId, check: f.check, blocked: often.blocked }).toEqual({ listed, objectId: 'report:handovers_by_hub', check: 'schedules', blocked: true });
      expect(f.message).not.toContain('*/5');
    }
  });

  test('next 3 run times are listed in IST', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const before = Date.now();
    const p = await planFixture(w, (m) => {
      runDaily(m);
      chase(m).config.cron = '30 9 * * *';
    });
    const f = p.findings.find((x) => x.code === 'next_runs' && x.objectId === 'workflow:car_handover.daily_chase')!;
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'safe', count: 3 });
    // 09:30 IST, three days running, the first after the plan was asked for
    const day = (n: number): string => {
      const first = new Date(before + 330 * 60_000);
      first.setUTCHours(9, 30, 0, 0);
      if (first.getTime() <= before + 330 * 60_000) first.setUTCDate(first.getUTCDate() + 1);
      first.setUTCDate(first.getUTCDate() + n);
      return `${first.toISOString().slice(0, 10)} 09:30 IST`;
    };
    expect(f.message).toContain([day(0), day(1), day(2)].join(', '));
    // a schedule the environment does not run says so (it still lists the times)
    const paused = await planFixture(w);
    expect(paused.findings.find((x) => x.code === 'next_runs' && x.objectId === 'workflow:car_handover.daily_chase')!.message).toContain('Not running in this environment');
    // every changed schedule has one: the workflow's, and the report's when it has one
    expect(p.findings.filter((x) => x.code === 'next_runs').map((x) => x.objectId)).toEqual(expect.arrayContaining(['workflow:car_handover.daily_chase']));
    expectNoValues(p);
  });

  test('fires_soon: a changed schedule that fires within 10 minutes of the plan warns; one that does not, or a paused one, does not', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const soon = await planFixture(w, (m) => {
      runDaily(m);
      chase(m).config.cron = cronIn(5);
    });
    const f = one(soon, 'fires_soon');
    expect({ verdict: f.verdict, objectId: f.objectId, blocked: soon.blocked }).toEqual({ verdict: 'warns', objectId: 'workflow:car_handover.daily_chase', blocked: false });
    expect(f.message).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} IST/);
    const later = await planFixture(w, (m) => {
      runDaily(m);
      chase(m).config.cron = cronIn(180);
    });
    expect(codes(later)).not.toContain('fires_soon');
    const paused = await planFixture(w, (m) => void (chase(m).config.cron = cronIn(5)));
    expect(codes(paused)).not.toContain('fires_soon');
  });

  test('fan_out_large: a fan-out over more than 500 rows warns with the count; a filter that narrows it does not', async () => {
    const w = await applyFixture();
    const tbl = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'car_handovers'`, [w.id]))[0]!;
    const reg = await columnPhysicalOf(adminSql, (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'reg_no'`, [tbl.id]))[0]!.id);
    await adminSql(`insert into ${await relOf(adminSql, tbl.id)} (id, "${reg}") select gen_random_uuid(), '${ROW_CANARY}-' || i from generate_series(1, 501) i`);
    const fan = (filters?: unknown[]) => (m: PackageModel): void => {
      runDaily(m);
      chase(m).config.fanOut = { table: 'car_handovers', keyTemplate: '{{rowId}}', ...(filters ? { filters } : {}) };
    };
    const p = await planOf(w, fan(), envOf('dev', VALUES));
    const f = one(p, 'fan_out_large');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId, blocked: p.blocked }).toEqual({ verdict: 'warns', count: 501, objectId: 'workflow:car_handover.daily_chase', blocked: false });
    // a filter that still matches more than 500 rows warns with the count it matched (so a working filter is told from one that throws)
    const wide = await planOf(w, fan([{ column: 'reg_no', op: 'contains', value: 'canary-row' }]), envOf('dev', VALUES));
    expect(one(wide, 'fan_out_large').count).toBe(501);
    const narrow = await planOf(w, fan([{ column: 'reg_no', op: 'eq', value: 'no-such-plate' }]), envOf('dev', VALUES));
    expect(codes(narrow)).not.toContain('fan_out_large');
    expect(narrow.findings.find((x) => x.code === 'next_runs')).toBeDefined();
    // a filter the count cannot run is an error of the plan with its code, never a silent "nothing to count"
    const bad = await planOf(w, fan([{ column: 'reg_no', op: 'gt', value: 1 }]), envOf('dev', VALUES));
    expect({ blocked: bad.blocked, plan: bad.findings.filter((x) => x.check === 'plan').map((x) => x.code) }).toEqual({ blocked: true, plan: [expect.any(String)] });
    expect(codes(bad)).not.toContain('fan_out_large');
    expectNoValues(p);
  });
});

describe('[platform] config plan checks: inflow mapping and webhooks', () => {
  const flow = (m: PackageModel) => m.inflows.crm_leads!;

  test('mapping_column_missing: a mapping that writes to a column the table does not have blocks', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const p = await planFixture(w, (m) => void (flow(m).mapping.mapping[1]!.column = 'reg_number'));
    const f = one(p, 'mapping_column_missing');
    expect({ verdict: f.verdict, check: f.check, blocked: p.blocked }).toEqual({ verdict: 'blocks', check: 'package', blocked: true });
    expect(codes(p)).not.toContain('unresolved_ref');
    expect(codes(await planFixture(w))).not.toContain('mapping_column_missing');
  });

  test('mapping_type_mismatch: an expression the sync certainly refuses blocks (text for a number column, a number for a phone column); one that works, or may, does not', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const p = await planFixture(w, (m) => void (flow(m).mapping.mapping[0]!.transform = { expression: { cat: [{ var: 'value' }, ' km'] } } as never));
    const f = one(p, 'mapping_type_mismatch');
    expect({ verdict: f.verdict, check: f.check, objectId: f.objectId, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', check: 'inflow_mapping', objectId: 'inflow:crm_leads', keys: ['mapping[0]'], blocked: true });
    const ok = await planFixture(w, (m) => void (flow(m).mapping.mapping[1]!.transform = { expression: { '+': [{ var: 'value' }, 0] } } as never));
    expect(codes(ok)).not.toContain('mapping_type_mismatch');
    // what the sync takes is not blocked: a numeric text literal into a number column; text that may be digits is a warning at most
    const works = await planFixture(w, (m) => void (flow(m).mapping.mapping[0]!.transform = { expression: '5' } as never));
    expect(codes(works)).not.toContain('mapping_type_mismatch');
    const maybe = await planFixture(w, (m) => void (flow(m).mapping.mapping[0]!.transform = { expression: { substr: [{ var: 'value' }, 0, 3] } } as never));
    expect({ verdict: one(maybe, 'mapping_type_mismatch').verdict, blocked: maybe.blocked }).toEqual({ verdict: 'warns', blocked: false });
    // a number into a phone column is refused by the sync for every record: it blocks
    const phone = await planFixture(w, (m) => void flow(m).mapping.mapping.push({ column: 'driver_phone', source: '$.phone', transform: { expression: { '+': [{ var: 'value' }, 0] } } } as never));
    const pf = one(phone, 'mapping_type_mismatch');
    expect({ verdict: pf.verdict, keys: pf.recordKeys, blocked: phone.blocked }).toEqual({ verdict: 'blocks', keys: [expect.stringMatching(/^mapping\[\d\]$/)], blocked: true });
    expect(codes(await planFixture(w))).not.toContain('mapping_type_mismatch');
    expectNoValues(p);
  });

  test('webhook_new_url: an inflow whose trigger becomes webhook warns once, by key; one that already takes a webhook does not', async () => {
    const w = await applyFixture();
    const p = await planOf(w, (m) => void (flow(m).sync.trigger = 'webhook'), envOf('dev', VALUES));
    const f = one(p, 'webhook_new_url');
    expect({ verdict: f.verdict, check: f.check, objectId: f.objectId, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'warns', check: 'webhooks', objectId: 'inflow:crm_leads', keys: ['crm_leads'], blocked: false });
    expectNoValues(p);
  });

  test('webhook_new_url: a new webhook invoker warns, listing its key, never the URL or a secret; an unchanged one does not', async () => {
    const w = await applyFixture();
    await setSecret(w, 'WEBHOOK_SIGNING', SECRET_CANARY);
    // the fixture's webhook exists now: nothing new
    expect(codes(await planOf(w, () => undefined, envOf('dev', VALUES)))).not.toContain('webhook_new_url');
    const p = await planOf(
      w,
      (m) => {
        const wf = m.workflows.car_handover!.workflow;
        wf.invokers.push({ key: 'partner_hook', kind: 'webhook', mode: 'signal', config: { correlationPath: 'payload.vehicle' }, signalTransition: 'receive', enabled: true } as never);
      },
      envOf('dev', VALUES),
    );
    const f = one(p, 'webhook_new_url');
    expect({ verdict: f.verdict, check: f.check, objectId: f.objectId, count: f.count, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'warns', check: 'webhooks', objectId: 'workflow:car_handover', count: 1, keys: ['car_handover.partner_hook'], blocked: false });
    expectNoValues(p);
    // on an empty workspace the fixture's own webhook is new
    const fresh = await newPlanWs();
    await setSecret(fresh);
    const first = await planFixture(fresh);
    expect(one(first, 'webhook_new_url').recordKeys).toEqual(['car_handover.crm_webhook']);
    expectNoValues(first);
  });
});

describe('[platform] [security] config plan checks: no value leaves the plan', () => {
  test('a secret value, a webhook URL, an environment value and a record value appear in no finding and no report', async () => {
    const w = await applyFixture();
    const tbl = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'car_handovers'`, [w.id]))[0]!;
    const reg = await columnPhysicalOf(adminSql, (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'reg_no'`, [tbl.id]))[0]!.id);
    await adminSql(`insert into ${await relOf(adminSql, tbl.id)} (id, "${reg}") select gen_random_uuid(), '${ROW_CANARY}-' || i from generate_series(1, 3) i`);
    await adminSql(`update public.data_tables set name = '${ROW_CANARY}' where workspace_id = $1 and key = 'fee_schemes'`, [w.id]);
    const p = await planOf(
      w,
      (m) => {
        runDaily(m);
        chase(m).config.cron = cronIn(4);
        chase(m).config.fanOut = { table: 'car_handovers', keyTemplate: '{{rowId}}' };
        m.workflows.car_handover!.workflow.invokers.push({ key: 'partner_hook', kind: 'webhook', mode: 'signal', config: { correlationPath: 'payload.vehicle' }, signalTransition: 'receive', enabled: true } as never);
        m.tables.fee_schemes!.table.columns.find((c) => c.key === 'daily_fee')!.label = 'Daily fee (INR)';
        m.connectors.crm!.connector.secret = { secret: 'NOT_SET_ANYWHERE' };
      },
      envOf('dev', VALUES),
    );
    expect(codes(p)).toEqual(expect.arrayContaining(['drift', 'fires_soon', 'next_runs', 'secret_unset', 'webhook_new_url']));
    expectNoValues(p);
    expect(p.reportMarkdown).not.toContain(ROW_CANARY);
  });
});
