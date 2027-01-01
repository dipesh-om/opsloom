import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { MigrationService } from '../../src/modules/migration/migration.service';
import { DbService } from '../../src/db/db.service';
import { adminSql, adminTx, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';

// The migration key's run counts (`POST migration/run-counts`): the runs of one workflow of its own workspace by current state key, of every
// status, with the window open, closed or never opened; counts and the workflow's own state keys only, never a run id, an actor, run data or a
// time, no state or workflow string in an error, and no workflow of another workspace. Tags `[security]`, `[access]`.

jest.setTimeout(120_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const base = (ws: string) => `/v1/workspaces/${ws}/migration`;
const mint = async (ws: string, scopes: string[]): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'k', scopes });
  if (r.status !== 201) throw new Error(`mint failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; key: string };
};
const codeOf = (b: { code?: string; error?: { code?: string } }) => b.code ?? b.error?.code;
const UNKNOWN_STATE = { code: 'unknown_state', message: 'This workflow has no such state' };
const NOT_FOUND = { code: 'not_found', message: 'Not found' };
const INJECTIONS = ['x"; DROP TABLE workflow_runs; --', "a' OR '1'='1", "') or true --"];

/** One run of `version` in `stateId` (null: no current state), with `status`; raw rows, as the run fixtures elsewhere. */
async function addRun(ws: string, wf: { id: string }, versionId: string, stateId: string | null, status: string): Promise<string> {
  const [r] = await adminSql<{ id: string }>(
    `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, current_state_id, context, completed_at)
     values ($1, (select coalesce(max(run_no), 0) + 1 from public.workflow_runs where workspace_id = $1 and workflow_id = $2), $2, $3, $4, $5, '{"note":"run-data-7f3a"}'::jsonb, case when $4 = 'running' then null else now() end)
     returning id`,
    [ws, wf.id, versionId, status, stateId],
  );
  return r!.id;
}

interface Fixture {
  ws: string;
  key: { id: string; key: string };
  wf: WorkflowFixture & { key: string };
  draftStateId: string;
  runIds: string[];
}

/**
 * A workspace with one workflow: published version 1 (`open` initial, `review`, `done` final, `broken` error, `idle` with no run) and a draft
 * version 2 with a state `next` only it has. Runs: open running x2, review completed (moved there and ended), done completed x2, broken failed,
 * open cancelled, next running (version 2), and one run with no current state. The window was opened and closed again.
 */
async function fixture(): Promise<Fixture> {
  const ws = (await makeWorkspace('alice')).id;
  const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [], states: ['open', 'review', 'done', 'broken', 'idle'] });
  await adminSql(`update public.states set kind = 'final' where id = $1`, [wf.states.done]);
  await adminSql(`update public.states set kind = 'error' where id = $1`, [wf.states.broken]);
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where id = $1`, [wf.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
  const key = (await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [wf.id]))[0]!.key;
  const [v2] = await adminSql<{ id: string }>(`insert into public.workflow_versions (workspace_id, workflow_id, version, status) values ($1, $2, 2, 'draft') returning id`, [ws, wf.id]);
  const [next] = await adminSql<{ id: string }>(`insert into public.states (workspace_id, version_id, key, name, kind) values ($1, $2, 'next', 'next', 'initial') returning id`, [ws, v2!.id]);
  const runIds: string[] = [];
  for (const [state, status] of [['open', 'running'], ['open', 'running'], ['review', 'completed'], ['done', 'completed'], ['done', 'completed'], ['broken', 'failed'], ['open', 'cancelled']] as const) {
    runIds.push(await addRun(ws, wf, wf.versionId, wf.states[state]!, status));
  }
  runIds.push(await addRun(ws, wf, v2!.id, next!.id, 'running'));
  runIds.push(await addRun(ws, wf, wf.versionId, null, 'running'));
  const k = await mint(ws, ['migration:write']);
  await as('alice').post(`${base(ws)}/window`).send({ hours: 1 }).expect(201);
  await as('alice').delete(`${base(ws)}/window`).expect(200);
  return { ws, key: k, wf: { ...wf, key }, draftStateId: next!.id, runIds };
}

const post = (f: { ws: string; key: { key: string } }, body: unknown, key = f.key.key) => http().post(`${base(f.ws)}/run-counts`).set(bearer(key)).send(body as object);
const auditOf = async (ws: string) => adminSql<{ action: string; target_type: string; target_id: string; data: Record<string, unknown> }>(
  `select action, target_type, target_id, data from public.audit_log where workspace_id = $1 and action = 'migration.read.run_counts' order by created_at`, [ws]);
const BY_STATE = { broken: 1, done: 2, idle: 0, next: 1, open: 3, review: 1 };

describe('[security] [access] migration run counts', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  test('by id and by key: every run of every status by state, the definition\'s zero-run states included, summing to count, with the window closed', async () => {
    for (const workflow of [f.wf.id, f.wf.key]) {
      const r = await post(f, { workflow });
      expect([r.status, r.body]).toEqual([200, { workspaceId: f.ws, workflowId: f.wf.id, count: 8, byState: BY_STATE }]);
      const b = r.body as { count: number; byState: Record<string, number> };
      expect(Object.values(b.byState).reduce((a, n) => a + n, 0)).toBe(b.count);
    }
    // the run with no current state is not in any state, so it is not counted: 9 runs in the table
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.workflow_runs where workflow_id = $1`, [f.wf.id]))[0]!.n).toBe(9);
  });

  test('with state: the runs in that state only, final and error states and ended runs too; a definition state with no run is 0', async () => {
    for (const [state, count] of Object.entries(BY_STATE)) {
      const r = await post(f, { workflow: f.wf.key, state });
      expect([state, r.status, r.body]).toEqual([state, 200, { workspaceId: f.ws, workflowId: f.wf.id, count }]);
    }
  });

  test('a workflow with no published version: the states of its latest version, each 0 without runs', async () => {
    const draft = await makeWorkflowFixture(f.ws, { status: 'draft', transitions: [], states: ['start', 'end'] });
    expect((await post(f, { workflow: draft.id })).body).toEqual({ workspaceId: f.ws, workflowId: draft.id, count: 0, byState: { end: 0, start: 0 } });
    expect((await post(f, { workflow: draft.id, state: 'end' })).body).toEqual({ workspaceId: f.ws, workflowId: draft.id, count: 0 });
    // a state of another workflow is not a state of this one
    const r = await post(f, { workflow: draft.id, state: 'open' });
    expect([r.status, r.body]).toEqual([422, UNKNOWN_STATE]);
  });

  test('an unknown state is 422 unknown_state without repeating it; injection strings name nothing and change nothing', async () => {
    const before = (await adminSql<{ n: number }>(`select count(*)::int n from public.workflow_runs where workspace_id = $1`, [f.ws]))[0]!.n;
    for (const state of ['no_such_state', 'Open', 'open ', 'secret-state-7f3a', ...INJECTIONS]) {
      const r = await post(f, { workflow: f.wf.id, state });
      expect([state, r.status, r.body]).toEqual([state, 422, UNKNOWN_STATE]);
      expect(JSON.stringify(r.body)).not.toContain(state);
    }
    for (const workflow of ['no_such_workflow', uuidv7(), ...INJECTIONS]) {
      const r = await post(f, { workflow });
      expect([workflow, r.status, r.body]).toEqual([workflow, 404, NOT_FOUND]);
      expect((await post(f, { workflow, state: 'open' })).body).toEqual(NOT_FOUND);
    }
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.workflow_runs where workspace_id = $1`, [f.ws]))[0]!.n).toBe(before);
  });

  test('shape errors are 422 validation_failed without repeating the input', async () => {
    for (const body of [{}, { workflow: '' }, { workflow: f.wf.id, state: '' }, { workflow: 'x'.repeat(201) }, { workflow: f.wf.id, extra: 'secret-7f3a' }, { workflow: f.wf.id, state: 'a\u0000secret-7f3a' }, { workflow: 1 }]) {
      const r = await post(f, body);
      expect([JSON.stringify(body).slice(0, 60), r.status, codeOf(r.body)]).toEqual([JSON.stringify(body).slice(0, 60), 422, 'validation_failed']);
      expect(JSON.stringify(r.body)).not.toContain('secret-7f3a');
    }
  });

  test('a workflow of another workspace is 404 by id and by key, though a workflow of the same key here has runs', async () => {
    const other = await fixture();
    for (const workflow of [other.wf.id, other.wf.key]) {
      const r = await post(f, { workflow });
      expect([workflow, r.status, r.body]).toEqual([workflow, 404, NOT_FOUND]);
      expect((await post(f, { workflow, state: 'open' })).body).toEqual(NOT_FOUND);
    }
    // the same workflow key in both workspaces: each key answers its own workspace's runs only
    await adminSql(`update public.workflows set key = $2 where id = $1`, [other.wf.id, f.wf.key]);
    await addRun(other.ws, other.wf, other.wf.versionId, other.wf.states.open!, 'running');
    expect((await post(other, { workflow: f.wf.key })).body).toEqual({ workspaceId: other.ws, workflowId: other.wf.id, count: 9, byState: { ...BY_STATE, open: 4 } });
    expect((await post(f, { workflow: f.wf.key })).body).toEqual({ workspaceId: f.ws, workflowId: f.wf.id, count: 8, byState: BY_STATE });
    expect((await post(f, { workflow: f.wf.key, state: 'open' })).body).toEqual({ workspaceId: f.ws, workflowId: f.wf.id, count: 3 });
    // the key of the other workspace cannot read this one
    const crossed = await http().post(`${base(f.ws)}/run-counts`).set(bearer(other.key.key)).send({ workflow: f.wf.id });
    expect([crossed.status, crossed.body]).toEqual([403, { code: 'forbidden', message: 'This API key cannot act in that workspace' }]);
  });

  test('the lookup keeps to the workspace on its own: under a database session that admits both workspaces, the other one\'s workflow is still 404', async () => {
    // the transaction of a migration key only sees its own workspace (row security); here it runs as the owner of both workspaces, so only the
    // query's own workspace filter keeps the other workspace's workflow (of the same key, with runs) out
    const other = await fixture();
    await adminSql(`update public.workflows set key = $2 where id = $1`, [other.wf.id, `${f.wf.key}_x`]);
    const db = t.app.get(DbService);
    const real = db.withTenant.bind(db);
    const spy = jest.spyOn(db, 'withTenant').mockImplementation((ctx, fn, opts) => real({ ...ctx, actor: { ...ctx.actor, kind: 'user', userId: SEED.users.alice } }, fn, opts));
    try {
      // the session does see the other workspace's workflow
      expect((await db.withTenant({ workspaceId: f.ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'x' } as never, async (tx) =>
        (await tx.selectFrom('workflows').select('id').where('id', '=', other.wf.id).execute()).length))).toBe(1);
      for (const workflow of [other.wf.id, `${f.wf.key}_x`]) {
        const r = await post(f, { workflow });
        expect([workflow, r.status, r.body]).toEqual([workflow, 404, NOT_FOUND]);
      }
      expect((await post(f, { workflow: f.wf.key })).body).toEqual({ workspaceId: f.ws, workflowId: f.wf.id, count: 8, byState: BY_STATE });
    } finally {
      spy.mockRestore();
    }
  });

  test('no response carries an id beyond the workspace and workflow, a run, an actor or a time; the audit records the workflow and counts only', async () => {
    const answers = [await post(f, { workflow: f.wf.key }), await post(f, { workflow: f.wf.id, state: 'done' })];
    for (const r of answers) {
      expect(r.status).toBe(200);
      const s = JSON.stringify(r.body);
      for (const id of [...f.runIds, f.wf.versionId, ...Object.values(f.wf.states), f.draftStateId, SEED.users.alice, f.key.id, 'run-data-7f3a']) expect(s).not.toContain(id);
      expect(s).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      const uuids = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
      expect(new Set(uuids)).toEqual(new Set([f.ws, f.wf.id]));
    }
    const audit = await auditOf(f.ws);
    const last = audit.slice(-2);
    expect(last.map((a) => [a.target_type, a.target_id])).toEqual([['workflow', f.wf.id], ['workflow', f.wf.id]]);
    expect(last[0]!.data).toEqual({ route: 'run_counts', apiKeyId: f.key.id, systemUserId: expect.any(String), workflowId: f.wf.id, stateGiven: false, count: 8, states: 6 });
    expect(last[1]!.data).toEqual({ route: 'run_counts', apiKeyId: f.key.id, systemUserId: expect.any(String), workflowId: f.wf.id, stateGiven: true, count: 2 });
    const text = JSON.stringify(audit);
    for (const v of [...Object.keys(BY_STATE).map((k) => `"${k}"`), 'secret-state-7f3a', ...f.runIds, 'run-data-7f3a']) expect(text).not.toContain(v);
  });

  test('the read runs under the statement timeout: a read blocked past it is refused with 422 statement_timeout', async () => {
    const svc = t.app.get(MigrationService);
    expect(svc.readStatementTimeout).toBe('15000ms');
    svc.readStatementTimeout = '300ms';
    try {
      let blocked: { status: number; body: unknown } | undefined;
      await adminTx(async (q) => {
        await q(`lock table public.workflow_runs in access exclusive mode`);
        const r = await post(f, { workflow: f.wf.id, state: 'secret-state-7f3a' });
        blocked = { status: r.status, body: r.body };
      });
      expect([blocked!.status, blocked!.body]).toEqual([422, { code: 'statement_timeout', message: 'The query took too long' }]);
    } finally {
      svc.readStatementTimeout = '15000ms';
    }
    expect((await post(f, { workflow: f.wf.id })).status).toBe(200);
  });

  test('another scope, a session, no credential, a revoked or expired key are refused', async () => {
    const reader = await mint(f.ws, ['config:read']);
    expect((await post(f, { workflow: f.wf.id }, reader.key)).status).toBe(403);
    expect((await as('alice').post(`${base(f.ws)}/run-counts`).send({ workflow: f.wf.id })).status).toBe(403);
    expect((await http().post(`${base(f.ws)}/run-counts`).send({ workflow: f.wf.id })).status).toBe(401);
    const g = await fixture();
    expect((await post(g, { workflow: g.wf.id })).status).toBe(200);
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`);
      await q(`update public.api_keys set created_at = now() - interval '10 days', expires_at = now() - interval '1 day' where id = $1`, [g.key.id]);
    });
    const expired = await post(g, { workflow: g.wf.id });
    expect([expired.status, expired.body]).toEqual([403, { code: 'forbidden', message: 'The migration key is no longer valid' }]);
    const k2 = await mint(g.ws, ['migration:write']);
    expect((await post(g, { workflow: g.wf.id }, k2.key)).status).toBe(200);
    await as('alice').post(`/v1/workspaces/${g.ws}/api-keys/${k2.id}/revoke`).send({ reason: 'test' }).expect(200);
    expect((await post(g, { workflow: g.wf.id }, k2.key)).status).toBe(401);
  });

  test('when the key\'s minter is no longer an active owner the read is refused; reinstated, it answers again', async () => {
    const ws = (await makeWorkspace('alice', { dave: 'admin' })).id;
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [] });
    const key = await mint(ws, ['migration:write']);
    const g = { ws, key };
    const member = (user: 'alice' | 'dave', role: string, status = 'active') =>
      adminSql(`update public.workspace_members set role = $3, status = $4 where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], role, status]);
    const NO_KEY = { code: 'forbidden', message: 'The migration key is no longer valid' };
    expect((await post(g, { workflow: wf.id })).status).toBe(200);
    await member('alice', 'admin');
    await member('dave', 'owner');
    expect((await post(g, { workflow: wf.id })).body).toEqual(NO_KEY);
    await member('dave', 'admin');
    await member('alice', 'owner');
    expect((await post(g, { workflow: wf.id })).status).toBe(200);
    await member('alice', 'owner', 'suspended');
    const r = await post(g, { workflow: wf.id });
    expect([r.status, r.body]).toEqual([403, NO_KEY]);
    await member('alice', 'owner');
    expect((await post(g, { workflow: wf.id })).body).toEqual({ workspaceId: ws, workflowId: wf.id, count: 0, byState: { done: 0, draft: 0 } });
  });

  test('a workspace whose window was never opened answers too, and an open window changes nothing', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [], states: ['a', 'b'] });
    await addRun(ws, wf, wf.versionId, wf.states.b!, 'completed');
    const key = await mint(ws, ['migration:write']);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.migration_windows where workspace_id = $1`, [ws]))[0]!.n).toBe(0);
    const want = { workspaceId: ws, workflowId: wf.id, count: 1, byState: { a: 0, b: 1 } };
    expect((await post({ ws, key }, { workflow: wf.id })).body).toEqual(want);
    await as('alice').post(`${base(ws)}/window`).send({ hours: 1 }).expect(201);
    expect((await post({ ws, key }, { workflow: wf.id })).body).toEqual(want);
    await as('alice').delete(`${base(ws)}/window`).expect(200);
  });
});
