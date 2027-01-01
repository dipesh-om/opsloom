import { createHash } from 'node:crypto';
import { WorkspaceQuotasDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropAccessGrants, dropCreatedWorkspaces, makePlatformMember, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';
import { SEED } from '../support/tokens';

const CASES = PLATFORM_GATE_CASES.filter((c) => /^\/v1\/platform\/workspaces\/:id\/(suspend|resume|quotas)$/.test(c.template));
const suspendPath = (ws: string): string => `/v1/platform/workspaces/${ws}/suspend`;
const resumePath = (ws: string): string => `/v1/platform/workspaces/${ws}/resume`;
const quotasPath = (ws: string): string => `/v1/platform/workspaces/${ws}/quotas`;
const setStatus = (ws: string, status: 'active' | 'suspended' | 'deleting'): Promise<unknown[]> =>
  adminSql(`update public.workspaces set status = $2, status_reason = null, purge_after = case when $2 = 'deleting' then now() + interval '30 days' end where id = $1`, [ws, status]);
const n = async (q: string, p: unknown[]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0].n;
const notices = (ws: string, user: keyof typeof SEED.users): Promise<number> =>
  n(`select count(*)::int as n from public.notifications where workspace_id = $1 and user_id = $2 and kind = 'platform_access'`, [ws, SEED.users[user]]);

/** A digest of everything of workspace `ws` that a suspend or a quota change of another workspace must not touch. */
async function digest(ws: string): Promise<string> {
  const parts = await Promise.all([
    adminSql(`select to_jsonb(w) as r from public.workspaces w where id = $1`, [ws]),
    adminSql(`select to_jsonb(m) as r from public.workspace_members m where workspace_id = $1 order by user_id`, [ws]),
    adminSql(`select to_jsonb(j) as r from public.jobs j where workspace_id = $1 order by id`, [ws]),
    adminSql(`select to_jsonb(q) as r from public.workspace_quotas q where workspace_id = $1`, [ws]),
  ]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

describe('[platform-admin] suspend, resume and quotas', () => {
  let t: TestApp;
  let a: string;
  let b: string;
  beforeAll(async () => {
    t = await createTestApp();
    a = (await makeWorkspace('alice', { carol: 'member', bob: 'admin' })).id;
    b = (await makeWorkspace('zed', { dave: 'member' })).id;
  });
  afterEach(async () => {
    await dropAccessGrants();
    await makePlatformMember('quinn', 'platform_admin');
    await setStatus(a, 'active');
    await setStatus(b, 'active');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('gate', () => {
    test('the gate matrix has a row for each of the three routes', () => expect(CASES.map((c) => c.action).sort()).toEqual(['workspaces.quotas', 'workspaces.resume', 'workspaces.suspend']));
    test.each(CASES)('$method $template: no token 401; a viewer is missing_permission; a workspace owner is not a platform member', async (c) => {
      expect((await http()[c.method](c.path()).send(c.body ?? {})).status).toBe(401);
      expect((await as('vera')[c.method](c.path()).send(c.body ?? {})).body.code).toBe('missing_permission');
      expect((await as('alice')[c.method](`/v1/platform/workspaces/${a}/${c.template.split('/').pop()}`).send(c.body ?? {})).body.code).toBe('not_platform_member');
    });
  });

  describe('suspend and resume', () => {
    test('suspend: status and reason change; both logs, the owner and admins (not members) are told', async () => {
      const [alice0, bob0, carol0] = [await notices(a, 'alice'), await notices(a, 'bob'), await notices(a, 'carol')];
      const r = await as('quinn').post(suspendPath(a)).send({ reason: 'payment overdue 60 days' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: a, status: 'suspended', statusReason: 'payment overdue 60 days' });
      expect(r.body.details).toBeUndefined();
      expect(await adminSql(`select status, status_reason, status_changed_by from public.workspaces where id = $1`, [a])).toEqual([
        { status: 'suspended', status_reason: 'payment overdue 60 days', status_changed_by: SEED.users.quinn },
      ]);
      expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.suspended' and reason = 'payment overdue 60 days'`, [a])).toBe(1);
      expect(await n(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.workspace.suspended'`, [a])).toBe(1);
      expect(await notices(a, 'alice')).toBe(alice0 + 1);
      expect(await notices(a, 'bob')).toBe(bob0 + 1);
      expect(await notices(a, 'carol')).toBe(carol0);
    });

    test('resume: active again, with details.heldJobsOverMaxAge counting held jobs older than MAX_JOB_AGE', async () => {
      await as('quinn').post(suspendPath(a)).send({ reason: 'abuse investigation' }).expect(200);
      const ids: string[] = [];
      for (const age of ['2 days', '1 minute']) {
        const [row] = await adminSql<{ id: string }>(
          `insert into public.jobs (workspace_id, kind, queue, idempotency_key, status, phase, created_at) values ($1, 'invoke', 'wb_jobs', gen_random_uuid()::text, 'pending', 'pending', now() - $2::interval) returning id`,
          [a, age],
        );
        ids.push(row.id);
      }
      try {
        const r = await as('quinn').post(resumePath(a)).send({ reason: 'investigation closed' });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ id: a, status: 'active', statusReason: null, details: { heldJobsOverMaxAge: 1 } });
        expect(await n(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.workspace.resumed'`, [a])).toBe(1);
      } finally {
        await adminSql(`delete from public.jobs where id = any($1::uuid[])`, [ids]);
      }
    });

    test('invalid transitions are 409 invalid_workspace_transition and write nothing', async () => {
      const before = await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1`, [b]);
      expect((await as('quinn').post(resumePath(b)).send({ reason: 'already active here' })).body.code).toBe('invalid_workspace_transition');
      await as('quinn').post(suspendPath(b)).send({ reason: 'first suspension' }).expect(200);
      const twice = await as('quinn').post(suspendPath(b)).send({ reason: 'second suspension' });
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe('invalid_workspace_transition');
      await setStatus(b, 'deleting');
      // deleting -> active is not a transition (restore goes to suspended, and is the platform owner's)
      expect((await as('pat').post(resumePath(b)).send({ reason: 'while deleting' })).body.code).toBe('invalid_workspace_transition');
      // an admin gets the transition error (no false 'denied' audit row); restoring (deleting -> suspended) is the owner's
      expect((await as('quinn').post(resumePath(b)).send({ reason: 'while deleting' })).body.code).toBe('invalid_workspace_transition');
      expect((await as('quinn').post(suspendPath(b)).send({ reason: 'while deleting' })).body.code).toBe('missing_permission');
      expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.resumed'`, [b])).toBe(0);
    });

    test('a reason is required (422), an unknown workspace is 404, a malformed id is 422', async () => {
      expect((await as('quinn').post(suspendPath(a)).send({})).status).toBe(422);
      expect((await as('quinn').post(suspendPath(a)).send({ reason: 'x' })).status).toBe(422);
      expect((await as('quinn').post(suspendPath('aaaaaaaa-0000-4000-8000-00000000dead')).send({ reason: 'no such workspace' })).status).toBe(404);
      expect((await as('quinn').post(suspendPath('not-a-uuid')).send({ reason: 'bad id here' })).status).toBe(422);
    });

    test('contract: the result matches its schema', async () => {
      const r = await as('quinn').post(suspendPath(a)).send({ reason: 'contract check' });
      expect(Object.keys(r.body).sort()).toEqual(['id', 'status', 'statusReason']);
      const s = await as('quinn').post(resumePath(a)).send({ reason: 'contract check' });
      expect(Object.keys(s.body).sort()).toEqual(['details', 'id', 'status', 'statusReason']);
    });

    test('suspending A leaves B’s status, members, jobs and quotas unchanged (and resuming A too)', async () => {
      const before = await digest(b);
      await as('quinn').post(suspendPath(a)).send({ reason: 'isolation check' }).expect(200);
      expect(await digest(b)).toBe(before);
      await as('quinn').post(resumePath(a)).send({ reason: 'isolation check' }).expect(200);
      expect(await digest(b)).toBe(before);
      expect((await as('zed').get(`/v1/workspaces/${b}/quotas`)).status).toBe(200);
    });
  });

  describe('quotas', () => {
    test('admin sets quotas; the workspace GET reflects them; only the given fields change; audit holds before and after', async () => {
      const before = (await as('alice').get(`/v1/workspaces/${a}/quotas`)).body;
      const r = await as('quinn').put(quotasPath(a)).send({ maxSyncs: 5, reason: 'plan downgrade' });
      expect(r.status).toBe(200);
      expect(WorkspaceQuotasDTOSchema.parse(r.body)).toEqual({ ...before, maxSyncs: 5 });
      expect((await as('alice').get(`/v1/workspaces/${a}/quotas`)).body.maxSyncs).toBe(5);
      const [row] = await adminSql<{ data: { before: unknown; after: unknown } }>(
        `select data from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.quotas' order by created_at desc limit 1`, [a]);
      expect(row.data).toEqual({ before, after: { ...before, maxSyncs: 5 } });
      expect(await n(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.workspace.quotas'`, [a])).toBeGreaterThanOrEqual(1);
      await as('quinn').put(quotasPath(a)).send({ rowsPerDay: 1000, runsPerHour: 10, reason: 'plan change' }).expect(200);
      expect((await as('alice').get(`/v1/workspaces/${a}/quotas`)).body).toEqual({ rowsPerDay: 1000, maxSyncs: 5, runsPerHour: 10 });
    });

    test('bounds and shape are enforced (422), and an empty change is refused', async () => {
      const reason = 'plan downgrade';
      const bodies = [
        { maxSyncs: -1, reason },
        { maxSyncs: 10_001, reason },
        { rowsPerDay: 1.5, reason },
        { runsPerHour: 1_000_001, reason },
        { maxSyncs: 5, extra: 1, reason },
        { maxSyncs: 5 },
        { reason },
      ];
      for (const body of bodies) expect((await as('quinn').put(quotasPath(a)).send(body)).status).toBe(422);
      expect((await as('quinn').put(quotasPath('aaaaaaaa-0000-4000-8000-00000000dead')).send({ maxSyncs: 1, reason: 'no such workspace' })).status).toBe(404);
    });

    test('quotas on A leave B’s quotas unchanged; a suspended workspace can have its quotas changed', async () => {
      const before = await digest(b);
      await setStatus(a, 'suspended');
      await as('quinn').put(quotasPath(a)).send({ maxSyncs: 7, reason: 'isolation check' }).expect(200);
      expect(await digest(b)).toBe(before);
    });
  });
});
