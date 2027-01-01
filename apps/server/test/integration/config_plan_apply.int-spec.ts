// Workspace configuration as code, task 18: plans, the plan and apply routes, push. Fictional data only.
// A plan is made by a worker in a read-only snapshot, reports codes, keys and counts, and is applied by id with a second person's recorded approval.
import { sql } from 'kysely';
import request from 'supertest';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigPlanService } from '../../src/modules/config/plan/config-plan.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable } from '../support/factories';
import { as } from '../support/http';
import { approve, call, deploy, filesOf, fixtureFiles, makePlan, mintKey, newPlanWs, planBody, planRow, url, type PlanWs } from '../support/config-plan';
import { SEED } from '../support/tokens';

jest.setTimeout(300_000);

let t: TestApp;
let plans: ConfigPlanService;
let apply: ConfigApplyService;
let exporter: ConfigExportService;

beforeAll(async () => {
  t = await createTestApp();
  plans = t.app.get(ConfigPlanService);
  apply = t.app.get(ConfigApplyService);
  exporter = t.app.get(ConfigExportService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

/** A small package built on what the workspace exports now: the timezone set. */
async function tz(w: PlanWs, zone: string): Promise<Record<string, string>> {
  const m = JSON.parse(JSON.stringify(await exporter.exportModel(w.ctx()))) as Awaited<ReturnType<ConfigExportService['exportModel']>>;
  m.settings.timezone = zone;
  return filesOf(m);
}
const setSecret = async (w: PlanWs): Promise<void> => void expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);

describe('[platform] config plans', () => {
  test('plan on the conformance fixture against an empty workspace lists adds only and is not blocked', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    const plan = await makePlan(t, w, planBody(fixtureFiles()));
    expect({ status: plan.status, blocked: plan.blocked, blockers: plan.findings.filter((f) => f.verdict === 'blocks') }).toEqual({ status: 'ready', blocked: false, blockers: [] });
    expect(plan.changes.length).toBeGreaterThan(10);
    // adds only, but for the workspace settings an empty workspace already holds
    expect(plan.changes.filter((c) => c.op !== 'add').map((c) => `${c.op} ${c.id}`)).toEqual(['change settings:settings']);
    expect(plan.targetHash).toMatch(/^[0-9a-f]{64}$/);
    // the schedules the environment does not list stay paused and the binding starts runs by itself: both are in the plan
    expect(plan.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'schedule_paused', verdict: 'warns' }),
      expect.objectContaining({ code: 'workflow_binding_autostart', verdict: 'warns', objectId: 'workflow:car_handover' }),
    ]));
    expect(plan.reportMarkdown).toContain('workflow_binding_autostart');
    // nothing was applied by planning
    expect((await adminSql(`select 1 from public.data_tables where workspace_id = $1 and key = 'car_handovers'`, [w.id])).length).toBe(0);
  });

  test('plan expires after 24h (clock injected)', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect(plan.status).toBe('ready');
    const real = Date.now();
    try {
      plans.setClock(() => new Date(real + 23 * 3600_000));
      expect((await call(t, 'alice', 'get', url(w, `plans/${plan.id}`))).body.status).toBe('ready');
      plans.setClock(() => new Date(real + 25 * 3600_000));
      expect((await call(t, 'alice', 'get', url(w, `plans/${plan.id}`))).body.status).toBe('expired');
      await approve(t, w, plan.id).then((r) => expect({ s: r.status, reason: r.body?.details?.reason }).toEqual({ s: 409, reason: 'plan_expired' }));
      plans.setClock(() => new Date(real + 1000));
      expect((await approve(t, w, plan.id)).status).toBe(200);
      plans.setClock(() => new Date(real + 25 * 3600_000));
      const r = await deploy(t, w, { planId: plan.id });
      expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_expired' });
    } finally {
      plans.setClock(null);
    }
  });

  test('apply: a second concurrent apply gets apply_in_progress', async () => {
    const w = await newPlanWs();
    const a = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    const b = await makePlan(t, w, planBody(await tz(w, 'Asia/Dubai')));
    expect((await approve(t, w, a.id)).status).toBe(200);
    expect((await approve(t, w, b.id)).status).toBe(200);
    let inner: unknown = 'not run';
    apply.setTestHook(async (e) => {
      if (e.point !== 'after_appliers') return;
      apply.setTestHook(null);
      inner = await plans.applyPlan(w.ctx('alice'), { planId: b.id }).then(() => null, (x: unknown) => x);
    });
    const r = await deploy(t, w, { planId: a.id });
    apply.setTestHook(null);
    expect({ status: r.status, result: r.body?.result }).toEqual({ status: 201, result: 'applied' });
    expect(inner).toMatchObject({ code: 'conflict', details: { reason: 'apply_in_progress' } });
    // the plan that lost was not marked applied
    expect((await planRow(b.id)).status).toBe('ready');
  });

  test('apply: a UI edit after plan makes apply refuse plan_stale', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    await makeTable(w.id, 'alice', 'late_arrivals', [colReq('text', { key: 'note' })]);
    const r = await deploy(t, w, { planId: plan.id });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_stale' });
    expect((await planRow(plan.id)).status).toBe('ready');
    expect((await adminSql(`select 1 from public.config_deployments where workspace_id = $1 and result = 'applied'`, [w.id])).length).toBe(0);
  });

  test('push is refused on a locked workspace', async () => {
    const w = await newPlanWs();
    const body = planBody(await tz(w, 'Asia/Kolkata'));
    // open mode: planned at once, never applied without a second person's approval
    const open = await call(t, 'alice', 'post', url(w, 'push')).send(body);
    expect({ status: open.status, needs: open.body?.needs, deployment: open.body?.deployment, planStatus: open.body?.plan?.status }).toEqual({ status: 200, needs: 'approval', deployment: null, planStatus: 'ready' });
    await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [w.id]);
    const r = await call(t, 'alice', 'post', url(w, 'push')).send(body);
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'config_locked' });
  });

  test('a package needing a newer platform is platform_too_old', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata'), { minPlatformVersion: '9.0.0' }));
    expect(plan.blocked).toBe(true);
    expect(plan.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'platform_too_old', verdict: 'blocks' })]));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    // no accept lifts it, in dev or anywhere
    const r = await deploy(t, w, { planId: plan.id, accept: ['platform_too_old'] });
    expect({ status: r.status, reason: r.body?.details?.reason, codes: r.body?.details?.codes }).toEqual({ status: 409, reason: 'plan_blocked', codes: ['platform_too_old'] });
    // the manifest of the package says it too
    const files = await tz(w, 'Asia/Kolkata');
    files['wb.yaml'] = files['wb.yaml']!.replace(/minPlatformVersion: .*/, 'minPlatformVersion: "9.1.0"');
    expect((await makePlan(t, w, planBody(files))).findings.map((f) => f.code)).toContain('platform_too_old');
  });
});

describe('[platform] [security] config plans: the environment, the approval and the plan body are the server\'s', () => {
  test('the environment is the workspace\'s own: unset or another name is refused', async () => {
    const unset = await newPlanWs('');
    let r = await call(t, 'alice', 'post', url(unset, 'plans')).send(planBody(await tz(unset, 'Asia/Kolkata')));
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 422, reason: 'environment_not_set' });
    const w = await newPlanWs();
    r = await call(t, 'alice', 'post', url(w, 'plans')).send(planBody(await tz(w, 'Asia/Kolkata'), { environment: { name: 'prod', values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } }));
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'environment_mismatch' });
  });

  test('an API key cannot approve or set the policy, and the apply names no approver of its own', async () => {
    const w = await newPlanWs();
    const k = await mintKey(w, ['config:plan', 'config:apply', 'config:read']);
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')), { key: k.key });
    expect((await approve(t, w, plan.id, { key: k.key })).status).toBe(403);
    expect((await call(t, { key: k.key }, 'put', url(w, 'policy')).send({ environment: 'prod' })).status).toBe(403);
    // `approvedBy` is not a field of the request
    expect((await deploy(t, w, { planId: plan.id, approvedBy: SEED.users.bob }, { key: k.key })).status).toBe(422);
    // no approval yet: the apply is refused by four eyes
    const r = await deploy(t, w, { planId: plan.id }, { key: k.key });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'approval_required' });
  });

  test('the applier\'s own approval does not count, and an approval of the same plan by someone else does', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect((await approve(t, w, plan.id, 'alice')).status).toBe(200);
    let r = await deploy(t, w, { planId: plan.id }, 'alice');
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'approval_required' });
    expect((await approve(t, w, plan.id, 'carol')).status).toBe(200);
    r = await deploy(t, w, { planId: plan.id }, 'alice');
    expect({ status: r.status, result: r.body?.result, planId: r.body?.planId }).toEqual({ status: 201, result: 'applied', planId: plan.id });
    // the audit names the approver the server recorded
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.apply'`, [w.id]);
    expect(audit[0]!.data).toMatchObject({ approvedBy: SEED.users.carol, planId: plan.id });
    // a plan is applied once
    r = await deploy(t, w, { planId: plan.id }, 'alice');
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_not_ready' });
  });

  test('plan hash binding: a changed plan body cannot be approved or applied', async () => {
    const w = await newPlanWs();
    const files = await tz(w, 'Asia/Kolkata');
    const plan = await makePlan(t, w, planBody(files));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    // somebody with database access swaps the planned files for another package
    const other = await tz(w, 'Asia/Dubai');
    await adminSql(`update public.config_plans set request = jsonb_set(request, '{files}', $2::jsonb) where id = $1`, [plan.id, JSON.stringify(other)]);
    const r = await deploy(t, w, { planId: plan.id });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_tampered' });
    expect((await approve(t, w, plan.id, 'carol')).body?.details?.reason).toBe('plan_tampered');
    // the planned changes are bound too: a changes hash that is not the one of the plan is refused under the apply's lock
    await adminSql(`update public.config_plans set request = jsonb_set(request, '{files}', $2::jsonb) where id = $1`, [plan.id, JSON.stringify(files)]);
    await adminSql(`update public.config_plans set result = jsonb_set(result, '{changesHash}', '"deadbeef"') where id = $1`, [plan.id]);
    const r2 = await deploy(t, w, { planId: plan.id });
    expect({ status: r2.status, reason: r2.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_changed' });
    expect((await adminSql(`select 1 from public.config_deployments where workspace_id = $1 and result = 'applied'`, [w.id])).length).toBe(0);
    expect((await exporter.exportModel(w.ctx())).settings.timezone).not.toBe('Asia/Dubai');
  });

  test('a plan runs read only: a check that writes fails the plan and writes nothing', async () => {
    const w = await newPlanWs();
    const off = plans.register({
      name: 'writer',
      run: async ({ tx, ctx }) => {
        await sql`update public.workspaces set name = 'WRITTEN BY A CHECK' where id = ${ctx.workspaceId}::uuid`.execute(tx);
        return [];
      },
    });
    try {
      const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
      expect({ status: plan.status, blocked: plan.blocked }).toEqual({ status: 'failed', blocked: true });
      expect(plan.findings).toEqual([expect.objectContaining({ check: 'plan', code: 'internal' })]);
    } finally {
      off();
    }
    expect((await adminSql<{ name: string }>(`select name from public.workspaces where id = $1`, [w.id]))[0]!.name).not.toBe('WRITTEN BY A CHECK');
    // without it the same package plans fine
    expect((await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')))).status).toBe('ready');
  });

  test('unmanaged: an object only the workspace holds is reported (warns when open, blocks when locked)', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'hand_made', [colReq('text', { key: 'note' })]);
    const m = await exporter.exportModel(w.ctx());
    delete m.tables.hand_made;
    const body = planBody(filesOf(m));
    const open = await makePlan(t, w, body);
    expect(open.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unmanaged', verdict: 'warns', objectId: 'table:hand_made' })]));
    await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [w.id]);
    const locked = await makePlan(t, w, body);
    expect(locked.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unmanaged', verdict: 'blocks' })]));
    expect(locked.blocked).toBe(true);
  });
});

describe('[platform] config plans: warnings reach the plan and the apply of a key', () => {
  test('key apply carries the warnings: schedule_paused and workflow_binding_autostart', async () => {
    const w = await newPlanWs();
    await setSecret(w);
    // the fixture goes in first, by people
    const first = await makePlan(t, w, planBody(fixtureFiles()));
    expect(first.blocked).toBe(false);
    expect((await approve(t, w, first.id)).status).toBe(200);
    const done = await deploy(t, w, { planId: first.id });
    if (done.status !== 201) throw new Error(`first apply ${done.status} ${JSON.stringify(done.body)}`);
    expect(done.body.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'workflow_binding_autostart', key: 'car_handover' }), expect.objectContaining({ code: 'schedule_paused' })]));

    // then a key changes when the binding starts runs
    const k = await mintKey(w, ['config:plan', 'config:apply', 'config:read']);
    const files = fixtureFiles({ 'workflows/car_handover/workflow.yaml': (x) => x.replace('startPolicy: on_create', 'startPolicy: manual') });
    const plan = await makePlan(t, w, planBody(files), { key: k.key });
    expect(plan.blocked).toBe(false);
    expect(plan.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'workflow_binding_autostart', objectId: 'workflow:car_handover', verdict: 'warns' }), expect.objectContaining({ code: 'schedule_paused' })]));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    const r = await deploy(t, w, { planId: plan.id }, { key: k.key });
    expect({ status: r.status, result: r.body?.result, actorKind: r.body?.actorKind }).toEqual({ status: 201, result: 'applied', actorKind: 'api_key' });
    expect(r.body.warnings).toEqual(expect.arrayContaining([{ code: 'workflow_binding_autostart', key: 'car_handover' }, expect.objectContaining({ code: 'schedule_paused' })]));
    // the deployment is read back by id: the word, no warning, no URL
    const dep = await call(t, { key: k.key }, 'get', url(w, `deployments/${r.body.id}`));
    expect(dep.status).toBe(200);
    expect(dep.body).toMatchObject({ id: r.body.id, planId: plan.id, result: 'applied', environment: 'dev' });
    expect(JSON.stringify(dep.body)).not.toContain('autostart');
    expect(await planRow(plan.id)).toMatchObject({ status: 'applied' });
    // the key's scope is its creator's: it is in the audit entry
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.apply' order by created_at`, [w.id]);
    expect(audit.at(-1)!.data).toMatchObject({ apiKeyId: k.id, planId: plan.id });
  });
});

// SP-REQ-5: the person a key says it acts for is kept with the plan for the worker; the apply uses its own call's header, never the stored one
describe('[platform] [security] config plans: on behalf of', () => {
// the fixture goes in first, by people; then a key plans and applies a change
async function seeded(): Promise<{ w: PlanWs; change: Record<string, string> }> {
  const w = await newPlanWs();
  await setSecret(w);
  const first = await makePlan(t, w, planBody(fixtureFiles()));
  expect((await approve(t, w, first.id)).status).toBe(200);
  expect((await deploy(t, w, { planId: first.id })).status).toBe(201);
  return { w, change: fixtureFiles({ 'workflows/car_handover/workflow.yaml': (x) => x.replace('startPolicy: on_create', 'startPolicy: manual') }) };
}
test('a key without actor:on_behalf_of that sends the header is refused (403) on the plan route; with it the plan keeps the person and the apply uses its own header', async () => {
  const { w, change } = await seeded();
  const plain = await mintKey(w, ['config:plan', 'config:apply', 'config:read']);
  const refused = await call(t, { key: plain.key }, 'post', url(w, 'plans')).set('x-on-behalf-of', 'asha@example.test').send(planBody(change));
  expect([refused.status, refused.body.code]).toEqual([403, 'forbidden']);
  expect(JSON.stringify(refused.body)).not.toContain('asha');

  const k = await mintKey(w, ['config:plan', 'config:apply', 'config:read', 'actor:on_behalf_of']);
  const plan = await makePlan(t, w, planBody(change), { key: k.key, onBehalfOf: 'asha@example.test' });
  // the worker runs under the stored actor, so it carries the person who asked
  expect(((await planRow(plan.id)).request as { actor?: { onBehalfOf?: string; apiKeyId?: string } }).actor).toMatchObject({ apiKeyId: k.id, onBehalfOf: 'asha@example.test' });
  expect(JSON.stringify(plan)).not.toContain('asha'); // the response never carries it
  expect((await approve(t, w, plan.id)).status).toBe(200);
  const done = await deploy(t, w, { planId: plan.id }, { key: k.key, onBehalfOf: 'ravi@example.test' });
  expect(done.status).toBe(201);
  const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.apply' order by created_at`, [w.id]);
  expect(audit.at(-1)!.data).toMatchObject({ apiKeyId: k.id, onBehalfOf: 'ravi@example.test' }); // not the one stored with the plan
});

test('an apply with no header carries no person, even when the plan stored one', async () => {
  const { w, change } = await seeded();
  const k = await mintKey(w, ['config:plan', 'config:apply', 'config:read', 'actor:on_behalf_of']);
  const plan = await makePlan(t, w, planBody(change), { key: k.key, onBehalfOf: 'asha@example.test' });
  expect((await approve(t, w, plan.id)).status).toBe(200);
  expect((await deploy(t, w, { planId: plan.id }, { key: k.key })).status).toBe(201);
  const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.apply' order by created_at`, [w.id]);
  expect(audit.at(-1)!.data).toMatchObject({ apiKeyId: k.id });
  expect(audit.at(-1)!.data).not.toHaveProperty('onBehalfOf');
});
});

// the apply of a plan is only reachable through the route a key can reach with the scope of the need
describe('[platform] [security] config plans: the routes', () => {
  test('the plan routes need the scope of the call', async () => {
    const w = await newPlanWs();
    const read = await mintKey(w, ['config:read']);
    const http = () => request(t.app.getHttpServer());
    const asKey = (m: 'get' | 'post', p: string, key: string) => http()[m](url(w, p)).set('authorization', `Bearer ${key}`);
    expect((await asKey('post', 'plans', read.key).send(planBody({}))).status).toBe(403);
    expect((await asKey('post', 'deployments', read.key).send({ planId: '0192f0a0-0000-7000-8000-000000000000' })).status).toBe(403);
    expect((await asKey('post', 'push', read.key).send(planBody({}))).status).toBe(403);
    expect((await asKey('get', 'deployments/0192f0a0-0000-7000-8000-000000000000', read.key)).status).toBe(404);
  });
});

// A locked workspace with a table nobody applied: a plan without it blocks with `unmanaged`, which a dev environment may accept and another may not.
async function unmanagedPlan(env: string): Promise<{ w: PlanWs; plan: Awaited<ReturnType<typeof makePlan>> }> {
  const w = await newPlanWs(env);
  await makeTable(w.id, 'alice', 'hand_made', [colReq('text', { key: 'note' })]);
  const m = await exporter.exportModel(w.ctx());
  delete m.tables.hand_made;
  await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [w.id]);
  const plan = await makePlan(t, w, planBody(filesOf(m), { environment: { name: env, values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } }));
  expect(plan.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unmanaged', verdict: 'blocks' })]));
  return { w, plan };
}
const approveWith = (w: PlanWs, planId: string, accept: string[], who: 'bob' | 'carol' = 'bob') => call(t, who, 'post', url(w, `plans/${planId}/approve`)).send({ accept });
const reasonOf = (r: request.Response) => ({ status: r.status, reason: r.body?.details?.reason, codes: r.body?.details?.codes });

describe('[platform] [security] config plans: what may be accepted, by environment and by approval', () => {
  test('dev accepts a non-hard blocker; qa and prod never accept unmanaged', async () => {
    const dev = await unmanagedPlan('dev');
    expect((await approveWith(dev.w, dev.plan.id, ['unmanaged'])).status).toBe(200);
    // not accepted: refused with the code
    expect(reasonOf(await deploy(t, dev.w, { planId: dev.plan.id }))).toEqual({ status: 409, reason: 'plan_blocked', codes: ['unmanaged'] });
    // accepted: past the blocker (the apply goes on to its own checks and applies)
    const ok = await deploy(t, dev.w, { planId: dev.plan.id, accept: ['unmanaged'] });
    expect(ok.body?.details?.reason).not.toBe('plan_blocked');

    for (const env of ['qa', 'prod']) {
      const { w, plan } = await unmanagedPlan(env);
      expect((await approveWith(w, plan.id, ['unmanaged'])).status).toBe(200);
      expect(reasonOf(await deploy(t, w, { planId: plan.id, accept: ['unmanaged'] }))).toEqual({ status: 409, reason: 'plan_blocked', codes: ['unmanaged'] });
      // nothing was applied and the plan is still usable
      expect((await planRow(plan.id)).status).toBe('ready');
    }
  });

  test('outside dev only drift may be accepted, in every environment; a hard code never', async () => {
    const off = plans.register({
      name: 'drift-probe',
      run: async () => [{ check: 'drift-probe', verdict: 'blocks', objectId: 'table:probe', code: 'drift', message: 'probe' }],
    });
    try {
      for (const env of ['qa', 'prod', 'dev']) {
        const w = await newPlanWs(env);
        const body = planBody(await tz(w, 'Asia/Kolkata'), { environment: { name: env, values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } });
        const plan = await makePlan(t, w, body);
        expect(plan.blocked).toBe(true);
        expect((await approveWith(w, plan.id, ['drift'])).status).toBe(200);
        expect(reasonOf(await deploy(t, w, { planId: plan.id }))).toMatchObject({ status: 409, reason: 'plan_blocked', codes: ['drift'] });
        const ok = await deploy(t, w, { planId: plan.id, accept: ['drift'] });
        expect({ env, status: ok.status, result: ok.body?.result }).toEqual({ env, status: 201, result: 'applied' });
      }
    } finally {
      off();
    }
  });

  test('the approval covers exactly the accepted codes: the applier cannot widen them', async () => {
    const { w, plan } = await unmanagedPlan('dev');
    // bob approves the plan and lets nothing be accepted: alice cannot accept unmanaged on top of it
    expect((await approveWith(w, plan.id, [])).status).toBe(200);
    expect(reasonOf(await deploy(t, w, { planId: plan.id, accept: ['unmanaged'] }))).toEqual({ status: 409, reason: 'accept_not_approved', codes: ['unmanaged'] });
    expect((await planRow(plan.id)).status).toBe('ready');
    // a second approver who did let it through is enough
    expect((await approveWith(w, plan.id, ['unmanaged'], 'carol')).status).toBe(200);
    expect((await deploy(t, w, { planId: plan.id, accept: ['unmanaged'] })).body?.details?.reason).not.toBe('accept_not_approved');
  });

  test('the environment of the workspace changing between plan and apply is environment_changed', async () => {
    const w = await newPlanWs('dev');
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    expect((await as('alice').put(url(w, 'policy')).send({ environment: 'qa' })).status).toBe(200);
    expect(reasonOf(await deploy(t, w, { planId: plan.id }))).toMatchObject({ status: 409, reason: 'environment_changed' });
    expect((await planRow(plan.id)).status).toBe('ready');
  });

  test('a plan applied is not approvable (409)', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    expect((await deploy(t, w, { planId: plan.id })).status).toBe(201);
    expect(reasonOf(await approve(t, w, plan.id, 'carol'))).toMatchObject({ status: 409, reason: 'plan_not_ready' });
  });
});

describe('[platform] config plans: unmanaged covers rows and says only what adopt can do', () => {
  test('rows only the workspace holds are unmanaged; a column is not adoptable and says so', async () => {
    const w = await newPlanWs();
    await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' });
    const first = await makePlan(t, w, planBody(fixtureFiles()));
    expect((await approve(t, w, first.id)).status).toBe(200);
    expect((await deploy(t, w, { planId: first.id })).status).toBe(201);
    // the rows were applied and recorded: a package without the rows file removes them and says nothing of unmanaged
    const without = fixtureFiles();
    delete without['tables/fee_schemes/rows.yaml'];
    const recorded = await makePlan(t, w, planBody(without));
    expect(recorded.changes).toEqual(expect.arrayContaining([expect.objectContaining({ op: 'remove', id: 'rows:fee_schemes' })]));
    expect(recorded.findings.filter((f) => f.code === 'unmanaged')).toEqual([]);
    // nobody under config as code recorded them (a baseline the workspace never had): now they are the workspace's own, and `--adopt` is the way in
    await adminSql(`delete from public.config_applied_objects where workspace_id = $1 and object_id = 'rows:fee_schemes'`, [w.id]);
    const unrecorded = await makePlan(t, w, planBody(without));
    expect(unrecorded.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unmanaged', objectId: 'rows:fee_schemes', verdict: 'warns', message: expect.stringContaining('--adopt') })]));

    // a column lives in its table's file: the message does not send anyone to --adopt for it
    await makeTable(w.id, 'alice', 'hand_made', [colReq('text', { key: 'note' }), colReq('text', { key: 'extra' })]);
    const m = await exporter.exportModel(w.ctx());
    m.tables.hand_made!.table.columns = m.tables.hand_made!.table.columns.filter((c) => c.key !== 'extra');
    const col = (await makePlan(t, w, planBody(filesOf(m)))).findings.find((f) => f.code === 'unmanaged' && f.objectId === 'column:hand_made.extra');
    expect(col?.message).toMatch(/by hand/);
    expect(col?.message).not.toMatch(/pull it with --adopt/);
  });
});

// what the CLI sends: the access tests stay local (the engine does not apply them)
const pkgFiles = (): Record<string, string> => Object.fromEntries(Object.entries(fixtureFiles()).filter(([p]) => !p.startsWith('tests/access/')));

describe('[platform] config diff: the plan\'s own computation, with no phantom changes', () => {
  test('files applied with values and gated schedules diff to nothing; a changed value diffs by key', async () => {
    const w = await newPlanWs();
    await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' });
    const first = await makePlan(t, w, planBody(pkgFiles()));
    expect((await approve(t, w, first.id)).status).toBe(200);
    expect((await deploy(t, w, { planId: first.id })).status).toBe(201);
    // the connector's baseUrl is the placeholder `${CRM_BASE_URL}` in the files and the dev value in the workspace; the schedules are paused for dev
    expect(fixtureFiles()['connectors/crm/connector.yaml']).toContain('${CRM_BASE_URL}');
    const same = await call(t, 'alice', 'post', url(w, 'diff')).send(planBody(pkgFiles()));
    expect({ status: same.status, changes: same.body?.changes }).toEqual({ status: 200, changes: [] });
    const other = planBody(pkgFiles());
    other.environment.values = { CRM_BASE_URL: 'https://crm.other.example.test' };
    const moved = await call(t, 'alice', 'post', url(w, 'diff')).send(other);
    expect(moved.body?.changes?.map((c: { op: string; id: string }) => `${c.op} ${c.id}`)).toEqual(['change connector:crm']);
    // read only: nothing stored, nothing leaked
    expect(JSON.stringify(moved.body)).not.toContain('other.example.test');
    expect(Number((await adminSql<{ n: string }>(`select count(*)::text n from public.config_plans where workspace_id = $1`, [w.id]))[0]!.n)).toBe(1);
    // a read key may not diff, the environment is the workspace's own
    const read = await mintKey(w, ['config:read']);
    expect((await call(t, { key: read.key }, 'post', url(w, 'diff')).send(planBody(pkgFiles()))).status).toBe(403);
    const named = planBody(pkgFiles(), { environment: { name: 'prod', values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } });
    expect((await call(t, 'alice', 'post', url(w, 'diff')).send(named)).body?.details?.reason).toBe('environment_mismatch');
  });
});

// a package of the workspace's own export with the mask of trips.phone set (undefined drops it)
async function withMask(w: PlanWs, mask: unknown): Promise<Record<string, string>> {
  const m = JSON.parse(JSON.stringify(await exporter.exportModel(w.ctx()))) as Awaited<ReturnType<ConfigExportService['exportModel']>>;
  const c = m.tables.trips!.table.columns.find((x) => x.key === 'phone')! as Record<string, unknown>;
  if (mask === undefined) delete c.mask;
  else c.mask = mask;
  return filesOf(m);
}
const maskOfPhone = async (w: PlanWs): Promise<unknown> =>
  (await adminSql<{ mask: unknown }>(`select c.mask from public.data_columns c join public.data_tables t on t.id = c.table_id where t.workspace_id = $1 and t.key = 'trips' and c.key = 'phone'`, [w.id]))[0]!.mask;

describe('[platform] [security] config plan apply: a widened column mask needs manage on the table, also under the lock', () => {
  /** carol manages workspace and access by her role, but is no manager of the table alice made. */
  async function setup(): Promise<PlanWs> {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'trips', [colReq('text', { key: 'phone' })]);
    const first = await makePlan(t, w, planBody(await withMask(w, { kind: 'last', n: 2 })));
    expect((await approve(t, w, first.id)).status).toBe(200);
    expect((await deploy(t, w, { planId: first.id })).status).toBe(201);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'accmgr', 'Access manager', array['manage_workspace', 'manage_access'])`, [w.id]);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array['accmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    return w;
  }

  test('an applier with manage_access but not manage on the table is refused table_manage_required, with nothing written', async () => {
    const w = await setup();
    const plan = await makePlan(t, w, planBody(await withMask(w, { kind: 'last', n: 4 })));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    const r = await deploy(t, w, { planId: plan.id }, 'carol');
    expect({ status: r.status, reason: r.body?.details?.reason, table: r.body?.details?.table }).toEqual({ status: 403, reason: 'table_manage_required', table: 'trips' });
    expect(await maskOfPhone(w)).toEqual({ kind: 'last', n: 2 });
    expect((await planRow(plan.id)).status).toBe('ready');
  });

  test('the same after a stale prepare: the state differs at prepare and is back before the lock', async () => {
    const w = await setup();
    const plan = await makePlan(t, w, planBody(await withMask(w, { kind: 'last', n: 4 })));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    const read = async (): Promise<string> => (await adminSql<{ s: string }>(`select settings::text s from public.workspaces where id = $1`, [w.id]))[0]!.s;
    const original = await read();
    const exportedTz = (await exporter.exportModel(w.ctx())).settings.timezone;
    await adminSql(`update public.workspaces set settings = coalesce(settings, '{}'::jsonb) || '{"timezone": "Pacific/Auckland"}'::jsonb where id = $1`, [w.id]);
    expect((await exporter.exportModel(w.ctx())).settings.timezone).not.toBe(exportedTz);
    let reverted = false;
    apply.setTestHook(async (e) => {
      if (e.point !== 'after_prepare') return;
      apply.setTestHook(null);
      await adminSql(`update public.workspaces set settings = $2::jsonb where id = $1`, [w.id, original]);
      reverted = true;
    });
    let r;
    try {
      r = await deploy(t, w, { planId: plan.id }, 'carol');
    } finally {
      apply.setTestHook(null);
    }
    expect(reverted).toBe(true);
    expect({ status: r.status, reason: r.body?.details?.reason, table: r.body?.details?.table }).toEqual({ status: 403, reason: 'table_manage_required', table: 'trips' });
    expect(await maskOfPhone(w)).toEqual({ kind: 'last', n: 2 });
    expect((await planRow(plan.id)).status).toBe('ready');
  });
});

describe('[platform] [security] config plans: workspace scoping and the rights of the session', () => {
  test('a plan of another workspace is a 404 to get, approve and apply', async () => {
    const a = await newPlanWs();
    const b = await newPlanWs();
    const plan = await makePlan(t, b, planBody(await tz(b, 'Asia/Kolkata')));
    expect((await call(t, 'alice', 'get', url(a, `plans/${plan.id}`))).status).toBe(404);
    expect((await approve(t, a, plan.id)).status).toBe(404);
    expect((await deploy(t, a, { planId: plan.id })).status).toBe(404);
    // nothing of it moved
    expect((await planRow(plan.id)).status).toBe('ready');
  });

  test('a member with only manage_tables cannot approve (403) or apply', async () => {
    const w = await newPlanWs();
    const plan = await makePlan(t, w, planBody(await tz(w, 'Asia/Kolkata')));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'designer', 'Designer', array['manage_tables'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['designer'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.dave]);
    await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.dave]);
    expect((await approve(t, w, plan.id, 'dave')).status).toBe(403);
    const r = await deploy(t, w, { planId: plan.id }, 'dave');
    expect(r.status).toBe(403);
    expect((await planRow(plan.id)).status).toBe('ready');
  });
});
