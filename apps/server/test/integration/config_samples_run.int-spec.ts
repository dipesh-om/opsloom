// Workspace configuration as code, task 10: `POST /v1/workspaces/:ws/config/samples/run` (the plan gate, then the existing sample run).
// Fictional data only. The masked canary: a sample taken from a real run holds a row snapshot; a key (no access of its own) never has it run.
import request from 'supertest';
import { type ApiKeyScope as Scope } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, grantPermissionRole, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { configSamplesLimits } from '../../src/modules/config/config-samples.service';

jest.setTimeout(120_000);

let t: TestApp;
let ws: string;
let other: string;
let wf: { id: string; key: string };
let foreign: { id: string; key: string };
const http = () => request(t.app.getHttpServer());
const url = (w = ws) => `/v1/workspaces/${w}/config/samples/run`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const mint = async (scopes: Scope[], inWs = ws): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${inWs}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
  expect(r.status).toBe(201);
  return r.body as { id: string; key: string };
};
const keyOf = async (id: string): Promise<string> => (await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [id]))[0]!.key;
const sample = async (w: string, workflowId: string, name: string, over: { fromRun?: boolean; snapshot?: unknown; createdBy?: string } = {}): Promise<string> =>
  (
    await adminSql<{ id: string }>(
      `insert into workflow_test_samples (workspace_id, workflow_id, name, transition_key, row_snapshot, input, actor, expected, from_run, created_by)
       values ($1, $2, $3, 'approve', $4, '{}', $5, $6, $7, $8) returning id`,
      [w, workflowId, name, JSON.stringify(over.snapshot ?? { amount: 50 }), JSON.stringify({ roles: ['ops'], attributes: {} }), JSON.stringify({ committed: true, stages: { access: 'passed' } }), over.fromRun ?? false, over.createdBy ?? null],
    )
  )[0]!.id;

beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
  other = (await makeWorkspace('alice')).id;
  await addRole(ws, 'ops', []);
  await addRole(other, 'ops', []);
  await grantPermissionRole(ws, 'carol', 'tabler', ['manage_tables']);
  await grantPermissionRole(ws, 'erin', 'designer', ['manage_tables', 'design_workflows']);
  await grantPermissionRole(ws, 'dave', 'reader', ['manage_integrations']);
  const f = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
  wf = { id: f.id, key: await keyOf(f.id) };
  const g = await makeWorkflowFixture(other, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
  foreign = { id: g.id, key: await keyOf(g.id) };
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] [security] config samples run', () => {
  test('a config:plan key runs the samples of the named workflows, or all; an unknown key is reported, not run', async () => {
    const id = await sample(ws, wf.id, 'receives a car');
    const k = await mint(['config:plan']);
    const named = await http().post(url()).set(bearer(k.key)).send({ workflows: [wf.key, 'no_such_workflow'] });
    expect(named.status).toBe(200);
    expect(named.body).toEqual({
      workflows: [
        { key: wf.key, found: true, results: [expect.objectContaining({ sampleId: id, name: 'receives a car', outcome: 'pass', committed: true })] },
        { key: 'no_such_workflow', found: false, results: [] },
      ],
    });
    const all = await http().post(url()).set(bearer(k.key)).send({});
    expect(all.status).toBe(200);
    expect((all.body as { workflows: { key: string }[] }).workflows.map((w) => w.key)).toContain(wf.key);
    expect((await http().post(url()).set(bearer(k.key)).send({ workflows: 'x' })).status).toBe(422);
  });

  test('a config:read key, a config:apply key and a rows:read key get 403', async () => {
    for (const scopes of [['config:read'], ['config:apply'], ['rows:read']] as Scope[][]) {
      const k = await mint(scopes);
      expect((await http().post(url()).set(bearer(k.key)).send({})).status).toBe(403);
    }
    expect((await http().post(url()).send({})).status).toBe(401);
  });

  test('sessions: manage_workspace may run it; a member without manage_workspace or manage_tables gets 403', async () => {
    expect((await as('alice').post(url()).send({ workflows: [wf.key] })).status).toBe(200);
    for (const who of ['bob', 'dave'] as const) expect((await as(who).post(url()).send({ workflows: [wf.key] })).status).toBe(403);
  });

  test('a session needs design rights to run samples: manage_tables alone is refused, design_workflows is let through', async () => {
    const tablesOnly = await as('carol').post(url()).send({ workflows: [wf.key] });
    expect(tablesOnly.status).toBe(403);
    expect((tablesOnly.body as { error?: { code?: string } }).error?.code ?? (tablesOnly.body as { code?: string }).code).toMatch(/forbidden|missing_permission/);
    const designer = await as('erin').post(url()).send({ workflows: [wf.key] });
    expect(designer.status).toBe(200);
    expect((designer.body as { workflows: { results: unknown[] }[] }).workflows[0]!.results.length).toBeGreaterThan(0);
  });

  test('any other error of one workflow becomes an error entry with a code only; the finished workflows are kept', async () => {
    const g = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const second = await keyOf(g.id);
    await sample(ws, g.id, 'second one');
    await sample(ws, wf.id, 'first one');
    const k = await mint(['config:plan']);
    const keep = configSamplesLimits.beforeRun;
    configSamplesLimits.beforeRun = (key) => {
      if (key === wf.key) throw new Error('boom secret-value-9931');
    };
    try {
      const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [second, wf.key] });
      expect(r.status).toBe(200);
      const w = (r.body as { workflows: { key: string; results: unknown[]; skipped?: string; error?: { code: string } }[] }).workflows;
      expect(w.map((x) => [x.key, x.results.length > 0, x.skipped, x.error])).toEqual([[second, true, undefined, undefined], [wf.key, false, 'error', { code: 'internal' }]]);
      expect(JSON.stringify(r.body)).not.toContain('secret-value-9931');
    } finally {
      configSamplesLimits.beforeRun = keep;
    }
  });

  test('a workflow of another workspace is not run: by its key it is not found, and a key of that workspace is refused here', async () => {
    const mine = await sample(ws, wf.id, 'mine');
    const theirs = await sample(other, foreign.id, 'theirs');
    const k = await mint(['config:plan']);
    const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [foreign.key] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ workflows: [{ key: foreign.key, found: false, results: [] }] });
    const all = JSON.stringify((await http().post(url()).set(bearer(k.key)).send({})).body);
    expect(all).toContain(mine);
    expect(all).not.toContain(theirs);
    const otherKey = await mint(['config:plan'], other);
    expect((await http().post(url(ws)).set(bearer(otherKey.key)).send({})).status).toBe(403);
  });

  test('[access] a masked row snapshot is never run for a key: a sample taken from a real run is restricted', async () => {
    const snap = await sample(ws, wf.id, 'from a run', { fromRun: true, snapshot: { amount: 50, note: 'masked-sample-4417' } });
    const k = await mint(['config:plan']);
    const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [wf.key] });
    expect(r.status).toBe(200);
    const results = (r.body as { workflows: { results: { sampleId: string; outcome: string; stages: unknown[] }[] }[] }).workflows[0]!.results;
    expect(results.find((x) => x.sampleId === snap)).toMatchObject({ outcome: 'restricted', stages: [] });
    expect(JSON.stringify(r.body)).not.toContain('masked-sample-4417');
  });

  test('[access] a key runs its creator\'s own from-run sample in full; another user\'s snapshot stays restricted', async () => {
    const own = await sample(ws, wf.id, 'mine from a run', { fromRun: true, snapshot: { amount: 50 }, createdBy: SEED.users.alice });
    const theirs = await sample(ws, wf.id, 'bobs from a run', { fromRun: true, snapshot: { amount: 60, note: 'masked-sample-5520' }, createdBy: SEED.users.bob });
    const k = await mint(['config:plan']);
    const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [wf.key] });
    expect(r.status).toBe(200);
    const results = (r.body as { workflows: { results: { sampleId: string; outcome: string }[] }[] }).workflows[0]!.results;
    expect(results.find((x) => x.sampleId === own)!.outcome).not.toBe('restricted');
    expect(results.find((x) => x.sampleId === theirs)).toMatchObject({ outcome: 'restricted' });
    expect(JSON.stringify(r.body)).not.toContain('masked-sample-5520');
  });

  test('the run audit entry names the key and is attributed to its creator', async () => {
    await sample(ws, wf.id, 'audited');
    const k = await mint(['config:plan']);
    expect((await http().post(url()).set(bearer(k.key)).send({ workflows: [wf.key] })).status).toBe(200);
    const rows = await adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = 'workflow.sample.run' and data->>'apiKeyId' = $2`, [ws, k.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: SEED.users.alice, data: { apiKeyId: k.id } });
  });

  test('a request runs at most maxWorkflows workflows: the rest are reported skipped (cap), found, with no results', async () => {
    const g = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const second = await keyOf(g.id);
    await sample(ws, g.id, 'second one');
    const k = await mint(['config:plan']);
    const keep = configSamplesLimits.maxWorkflows;
    configSamplesLimits.maxWorkflows = 1;
    try {
      const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [second, wf.key] });
      expect(r.status).toBe(200);
      const w = (r.body as { workflows: { key: string; found: boolean; results: unknown[]; skipped?: string }[] }).workflows;
      expect(w.map((x) => [x.key, x.found, x.results.length > 0, x.skipped])).toEqual([[second, true, true, undefined], [wf.key, true, false, 'cap']]);
    } finally {
      configSamplesLimits.maxWorkflows = keep;
    }
  });

  test('one request-wide deadline: a workflow not started by then is skipped (deadline); no real sleeping, the clock is injected', async () => {
    const g = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const second = await keyOf(g.id);
    await sample(ws, g.id, 'second one');
    const k = await mint(['config:plan']);
    const keep = configSamplesLimits.now;
    let calls = 0;
    configSamplesLimits.now = () => (++calls <= 2 ? 0 : 1e12); // the start and the first workflow are in time, the second is not
    try {
      const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [second, wf.key] });
      expect(r.status).toBe(200);
      const w = (r.body as { workflows: { key: string; results: unknown[]; skipped?: string }[] }).workflows;
      expect(w.map((x) => [x.key, x.results.length > 0, x.skipped])).toEqual([[second, true, undefined], [wf.key, false, 'deadline']]);
    } finally {
      configSamplesLimits.now = keep;
    }
  });

  test('a 429 partway reports the workflow as rate_limited and the others still ran', async () => {
    const a = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const b = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['ops'] }] });
    const [ka, kb] = [await keyOf(a.id), await keyOf(b.id)];
    await sample(ws, a.id, 'a1');
    await sample(ws, b.id, 'b1');
    const k = await mint(['config:plan']);
    for (let i = 0; i < 10; i++) expect((await http().post(url()).set(bearer(k.key)).send({ workflows: [ka] })).status).toBe(200);
    const r = await http().post(url()).set(bearer(k.key)).send({ workflows: [ka, kb] });
    expect(r.status).toBe(200);
    const w = (r.body as { workflows: { key: string; found: boolean; results: unknown[]; skipped?: string }[] }).workflows;
    expect(w.map((x) => [x.key, x.found, x.results.length > 0, x.skipped])).toEqual([[ka, true, false, 'rate_limited'], [kb, true, true, undefined]]);
  });

  test('[security] a key runs samples only while its creator still holds design rights: manage_tables alone is refused as key_creator_unavailable, like a session', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const f = await makeWorkflowFixture(w, { status: 'published', transitions: [{ key: 'approve', allowedRoles: [] }] });
    const key = await keyOf(f.id);
    await sample(w, f.id, 'one');
    const made = await as('bob').post(`/v1/workspaces/${w}/api-keys`).send({ name: 'k-design', scopes: ['config:plan'] });
    expect(made.status).toBe(201);
    const k = made.body as { key: string };
    const run = () => http().post(url(w)).set(bearer(k.key)).send({ workflows: [key] });
    expect((await run()).status).toBe(200); // an admin holds design_workflows
    // bob is demoted to a member whose only right is manage_tables: the plan gate still passes, design rights are gone
    await grantPermissionRole(w, 'bob', 'tabler', ['manage_tables']);
    await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [w, SEED.users.bob]);
    const r = await run();
    expect({ status: r.status, reason: r.body.details?.reason }).toEqual({ status: 403, reason: 'key_creator_unavailable' });
    // with design_workflows added the key runs again
    await grantPermissionRole(w, 'bob', 'designer', ['design_workflows']);
    expect((await run()).status).toBe(200);
  });
});
