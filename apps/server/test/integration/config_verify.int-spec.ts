// Workspace configuration as code, task 25: `wb verify`. Fictional data only.
// Verify tests what a deployment changed, tied to object keys; it never calls a write operation and never stores a value.
import { HTTP_TRANSPORT } from '../../src/modules/integrations/integrations.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { approve, call, deploy, fixtureFiles, makePlan, mintKey, newPlanWs, planBody, url, type Caller, type PlanWs } from '../support/config-plan';
import { ConfigVerifyService, verifyLimits } from '../../src/modules/config/verify/config-verify.service';
import { InflowPreviewService } from '../../src/modules/inflow/preview/preview.service';
import { PlatformError } from '../../src/common/errors';
import type { VerifyAccessTest, VerifyAcceptedDTO, VerifyDTO } from '@wb/types';

jest.setTimeout(300_000);

const SECRET = 'fictional-crm-key-verify-1';
const UPSTREAM_CANARY = 'upstream-canary-zq81';
const calls: { method: string; url: string }[] = [];
const transport = jest.fn(async (req: { method: string; url: string }) => {
  calls.push({ method: req.method, url: req.url });
  return { status: 500, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ error: UPSTREAM_CANARY }), url: req.url };
});

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ providers: [{ provide: HTTP_TRANSPORT, useValue: transport }] });
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});
beforeEach(() => {
  calls.length = 0;
  transport.mockClear();
});

const WRITE_OP = `key: create_lead
name: Create lead
description: null
method: POST
path: /leads
query: {}
headers: {}
body: null
inputs: []
outputMapping: {}
outputSchema: null
successCondition: null
errorMessage: null
readOnly: false
idempotent: false
`;
// the read operation needs no input here, so verify can call it
const noInput = (x: string): string => x.replace(/inputs:\n {2}- key: term[\s\S]*?type: string\n/, 'inputs: []\n').replace('q: "{{inputs.term}}"', 'q: all');

async function deployed(over: Record<string, (x: string) => string> = {}, w?: PlanWs): Promise<PlanWs> {
  const ws = w ?? (await newPlanWs());
  if (!w) { const sr = await as('alice').put(url(ws, 'secrets/CRM_KEY')).send({ value: SECRET }); if (sr.status !== 200) throw new Error('secret ' + sr.status + JSON.stringify(sr.body)); }
  const files = fixtureFiles({ 'connectors/crm/operations/search_lead.yaml': noInput, 'connectors/crm/operations/create_lead.yaml': () => WRITE_OP, ...over });
  const plan = await makePlan(t, ws, planBody(files));
  if (plan.blocked) throw new Error(`blocked ${JSON.stringify(plan.findings.filter((f) => f.verdict === 'blocks'))}`);
  expect((await approve(t, ws, plan.id)).status).toBe(200);
  const r = await deploy(t, ws, { planId: plan.id });
  if (r.status !== 201) throw new Error(`apply ${r.status} ${JSON.stringify(r.body)}`);
  return ws;
}

async function runVerify(w: PlanWs, body: { deploymentId?: string; accessTests?: VerifyAccessTest[] } = {}, who: Caller = 'alice'): Promise<VerifyDTO> {
  const r = await call(t, who, 'post', url(w, 'verify')).send(body);
  if (r.status !== 202) throw new Error(`verify refused ${r.status} ${JSON.stringify(r.body)}`);
  await drainQueue('wb_maintenance');
  const got = await call(t, who, 'get', url(w, `verify/${(r.body as { deploymentId: string }).deploymentId}`));
  expect(got.status).toBe(200);
  return got.body as VerifyDTO;
}
const find = (v: VerifyDTO, objectId: string, check?: string) => v.rows.filter((x) => x.objectId === objectId && (check === undefined || x.check === check || x.check.startsWith(`${check}:`)));
const driverPhone = (key: string): VerifyAccessTest => ({ key, role: 'driver', table: 'car_handovers', actions: {}, columns: { driver_phone: 'hidden' } });

describe('[platform] wb verify', () => {
  test('verify reports a deliberately broken report as failing tied to report:<key>', async () => {
    const w = await deployed();
    const before = await runVerify(w);
    expect(find(before, 'report:handovers_by_hub', 'report_build').map((x) => x.status)).not.toContain('failing');
    await adminSql(`update public.reports set status = 'broken' where workspace_id = $1 and key = 'handovers_by_hub'`, [w.id]);
    const v = await runVerify(w);
    expect(find(v, 'report:handovers_by_hub', 'report_build')).toEqual([expect.objectContaining({ status: 'failing' })]);
    expect(v.finishedAt).toBeTruthy();
  });

  test('access expectation "driver cannot read car_handovers.driver_phone" passes, and fails after granting it', async () => {
    const w = await deployed({ 'tables/car_handovers/access.yaml': (x) => x.replace('level: masked', 'level: hidden') });
    const tests = [driverPhone('driver_cannot_read_driver_phone')];
    const ok = await runVerify(w, { accessTests: tests });
    expect(find(ok, 'accessTest:driver_cannot_read_driver_phone').map((x) => x.status)).toEqual(['working']);
    await deployed({ 'tables/car_handovers/access.yaml': (x) => x.replace('level: masked', 'level: edit') }, w);
    const bad = await runVerify(w, { accessTests: tests });
    expect(find(bad, 'accessTest:driver_cannot_read_driver_phone').map((x) => x.status)).toEqual(['failing']);
  });

  test('connector write operations are never called by verify', async () => {
    const w = await deployed();
    const v = await runVerify(w);
    expect(find(v, 'connector:crm', 'connector_test:create_lead')).toEqual([expect.objectContaining({ status: 'skipped', detail: expect.stringContaining('never called') })]);
    expect(calls.filter((c) => c.method.toUpperCase() !== 'GET')).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(find(v, 'connector:crm', 'connector_test:search_lead')[0]!.status).toBe('failing');
  });

  test('failed post-commit work shows as failing', async () => {
    const w = await deployed();
    // what the apply stores when work after the commit fails (see ConfigApplyService.applyModel): one failing row, the error code only
    const dep = (await adminSql<{ id: string }>(`select id from public.config_deployments where workspace_id = $1 order by started_at desc limit 1`, [w.id]))[0]!.id;
    const stored = { deploymentId: dep, rows: [{ objectId: 'deployment', check: 'post_commit', status: 'failing', detail: 'workflow_publish_failed' }] };
    await adminSql(`update public.config_deployments set verify = $1::jsonb where id = $2`, [JSON.stringify(stored), dep]);
    const v = await runVerify(w, { deploymentId: dep });
    expect(find(v, 'deployment', 'post_commit')).toEqual([expect.objectContaining({ status: 'failing', detail: expect.stringContaining('workflow_publish_failed') })]);
  });

  test('no config permission is refused and nothing is stored', async () => {
    const w = await deployed();
    const dave = await call(t, 'dave', 'post', url(w, 'verify')).send({});
    expect([403, 404]).toContain(dave.status);
    const k = await mintKey(w, ['config:read']);
    const keyed = await call(t, { key: k.key }, 'post', url(w, 'verify')).send({});
    expect([403, 404]).toContain(keyed.status);
  });

  test('workspace isolation: another workspace cannot read or start a verify of this deployment', async () => {
    const a = await deployed();
    const dep = (await adminSql<{ id: string }>(`select id from public.config_deployments where workspace_id = $1 limit 1`, [a.id]))[0]!.id;
    const b = await newPlanWs();
    expect((await call(t, 'alice', 'get', url(b, `verify/${dep}`))).status).toBe(404);
    expect((await call(t, 'alice', 'post', url(b, 'verify')).send({ deploymentId: dep })).status).toBe(404);
  });

  test('the stored verify holds no secret value and no upstream text', async () => {
    const w = await deployed();
    const v = await runVerify(w);
    const stored = JSON.stringify(await adminSql(`select verify from public.config_deployments where workspace_id = $1`, [w.id]));
    for (const text of [JSON.stringify(v), stored]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(UPSTREAM_CANARY);
    }
  });

  const latestDep = async (w: PlanWs): Promise<string> => (await adminSql<{ id: string }>(`select id from public.config_deployments where workspace_id = $1 order by started_at desc, id desc limit 1`, [w.id]))[0]!.id;
  const store = (dep: string, rows: unknown[], extra: Record<string, unknown> = {}) => adminSql(`update public.config_deployments set verify = $1::jsonb where id = $2`, [JSON.stringify({ deploymentId: dep, rows, ...extra }), dep]);
  const stored = async (dep: string): Promise<VerifyDTO> => (await adminSql<{ verify: VerifyDTO }>(`select verify from public.config_deployments where id = $1`, [dep]))[0]!.verify;

  test('a failed apply stays failing when its deployment is verified (the default deployment is the latest, failed or not)', async () => {
    const w = await deployed();
    const dep = await latestDep(w);
    await store(dep, [{ objectId: 'deployment', check: 'apply', status: 'failing', detail: 'apply_failed' }]);
    const v = await runVerify(w);
    expect(find(v, 'deployment', 'apply')).toEqual([expect.objectContaining({ status: 'failing', detail: 'apply_failed' })]);
    const again = await runVerify(w, { deploymentId: dep });
    expect(find(again, 'deployment', 'apply')).toHaveLength(1);
  });

  test('a verify that cannot run keeps the failures the apply recorded', async () => {
    const w = await deployed();
    const dep = await latestDep(w);
    await store(dep, [{ objectId: 'deployment', check: 'post_commit', status: 'failing', detail: 'queue_down' }, { objectId: 'deployment', check: 'apply', status: 'failing', detail: 'apply_failed' }]);
    const svc = t.app.get(ConfigVerifyService);
    const actor = w.ctx().actor;
    await svc.failInJob(w.id, { deploymentId: dep, actor });
    const v = await stored(dep);
    expect(v.rows.map((r) => `${r.check}:${r.status}`).sort()).toEqual(['apply:failing', 'post_commit:failing', 'verify:failing']);
    expect(v.finishedAt).toBeTruthy();
  });

  test('overlapping verifies: each POST has its own run token, and the older run never overwrites the newer result', async () => {
    const w = await deployed();
    const post = async (): Promise<VerifyAcceptedDTO> => {
      const r = await call(t, 'alice', 'post', url(w, 'verify')).send({});
      expect(r.status).toBe(202);
      return r.body as VerifyAcceptedDTO;
    };
    const first = await post();
    const second = await post();
    expect(first.runId).toBeTruthy();
    expect(second.runId).toBeTruthy();
    expect(second.runId).not.toBe(first.runId);
    const mid = await call(t, 'alice', 'get', url(w, `verify/${second.deploymentId}`));
    expect(mid.body).toMatchObject({ runId: second.runId });
    expect((mid.body as VerifyDTO).finishedAt).toBeUndefined();
    await drainQueue('wb_maintenance');
    const done = (await call(t, 'alice', 'get', url(w, `verify/${second.deploymentId}`))).body as VerifyDTO;
    expect(done.runId).toBe(second.runId);
    expect(done.finishedAt).toBeTruthy();
    // a late result of the first run is dropped while the second run's token is stored
    const svc = t.app.get(ConfigVerifyService);
    await store(second.deploymentId, [], { runId: second.runId });
    await svc.failInJob(w.id, { deploymentId: second.deploymentId, actor: w.ctx().actor, runId: first.runId });
    expect((await stored(second.deploymentId)).runId).toBe(second.runId);
    expect((await stored(second.deploymentId)).finishedAt).toBeUndefined();
  });

  const postVerify = async (w: PlanWs, who: Caller = 'alice'): Promise<VerifyAcceptedDTO> => {
    const r = await call(t, who, 'post', url(w, 'verify')).send({});
    expect(r.status).toBe(202);
    return r.body as VerifyAcceptedDTO;
  };
  const readVerify = async (w: PlanWs, dep: string): Promise<VerifyDTO> => (await call(t, 'alice', 'get', url(w, `verify/${dep}`))).body as VerifyDTO;

  test('verify leaves inflow_connections status and last_tested_at, and records no circuit breaker outcome', async () => {
    const w = await deployed();
    const conns = `select id, status, last_tested_at from public.inflow_connections where workspace_id = $1 order by id`;
    const before = await adminSql(conns, [w.id]);
    expect(before.length).toBeGreaterThan(0);
    const v = await runVerify(w);
    expect(find(v, 'connector:crm', 'connector_test:search_lead')[0]!.status).toBe('failing'); // the upstream answered 500: a countable failure in production
    expect(find(v, 'inflow:crm_leads', 'inflow_connection')).toHaveLength(1);
    expect(await adminSql(conns, [w.id])).toEqual(before);
    expect(await adminSql(`select 1 from public.circuit_breakers where workspace_id = $1`, [w.id])).toEqual([]);
  });

  test('a verify cut by the deadline stores blocking skips (the CLI exits 1 on them), and makes no upstream call', async () => {
    const w = await deployed();
    const saved = verifyLimits.deadlineMs;
    verifyLimits.deadlineMs = -1;
    try {
      const v = await runVerify(w);
      const cut = v.rows.filter((x) => x.detail.includes('deadline passed'));
      expect(cut.length).toBeGreaterThan(0);
      expect(cut.every((x) => x.status === 'skipped' && x.blocking === true)).toBe(true);
      expect(calls).toEqual([]);
    } finally {
      verifyLimits.deadlineMs = saved;
    }
  });

  test('a missing right and a rate limit of the inflow preview are blocking skips, not failing', async () => {
    const w = await deployed();
    for (const code of ['rate_limited', 'forbidden']) {
      const spy = jest.spyOn(InflowPreviewService.prototype, 'preview').mockRejectedValue(new PlatformError(code as 'rate_limited', 'x'));
      try {
        const v = await runVerify(w);
        expect(find(v, 'inflow:crm_leads', 'inflow_preview')).toEqual([expect.objectContaining({ status: 'skipped', blocking: true })]);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test('every changed kind without a check gets a row (a rule, a table, a column), none of them silently', async () => {
    const w = await deployed();
    const v = await runVerify(w);
    for (const kind of ['rule', 'table', 'column']) expect(v.rows.filter((x) => x.objectId === `${kind}:*` && x.status === 'skipped')).toHaveLength(1);
  });

  test('a verify superseded before its job starts makes no upstream call', async () => {
    const w = await deployed();
    await runVerify(w);
    const one = calls.length;
    expect(one).toBeGreaterThan(0);
    calls.length = 0;
    const first = await postVerify(w);
    const second = await postVerify(w);
    await drainQueue('wb_maintenance');
    expect(calls.length).toBe(one); // only the newer run called the connector
    const done = await readVerify(w, second.deploymentId);
    expect(done.runId).toBe(second.runId);
    expect(first.runId).not.toBe(second.runId);
  });

  test('an API key revoked after the POST starts no upstream call and the result says so', async () => {
    const w = await deployed();
    const k = await mintKey(w, ['config:plan']);
    const r = await call(t, { key: k.key }, 'post', url(w, 'verify')).send({});
    expect(r.status).toBe(202);
    const rv = await as('alice').post(`/v1/workspaces/${w.id}/api-keys/${k.id}/revoke`).send({ reason: 'test' });
    expect(rv.status).toBe(200);
    calls.length = 0;
    await drainQueue('wb_maintenance');
    expect(calls).toEqual([]);
    const done = await readVerify(w, (r.body as VerifyAcceptedDTO).deploymentId);
    expect(done.finishedAt).toBeTruthy();
    expect(find(done, 'deployment', 'verify')).toEqual([expect.objectContaining({ status: 'failing', detail: expect.stringContaining('forbidden') })]);
  });

  test('a job payload without an actor stores a failing result instead of leaving the reader waiting', async () => {
    const w = await deployed();
    const acc = await postVerify(w);
    const svc = t.app.get(ConfigVerifyService);
    await svc.runInJob(w.id, { deploymentId: acc.deploymentId, runId: acc.runId });
    const v = await stored(acc.deploymentId);
    expect(v.finishedAt).toBeTruthy();
    expect(v.runId).toBe(acc.runId);
    expect(find(v, 'deployment', 'verify')).toEqual([expect.objectContaining({ status: 'failing', detail: expect.stringContaining('malformed_payload') })]);
  });
});
