// SP-CB-07: the owner deletes a workspace (soft delete: status 'deleting', the purge is a separate, off-by-default job). Design: docs/architecture/design/sp-cb-07-workspace-delete.md.
import { createHash, randomBytes } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql, runPlatformTick } from '../support/db';
import { RealtimeAccess } from '../../src/modules/realtime/realtime.access';
import { dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflow, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { WorkspacesService } from '../../src/modules/workspace/workspaces.service';
import { as, http } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

describe('[tenancy] owner delete', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  /** A workspace owned by alice with an admin (bob), a plain member (carol) and a custom manage_workspace holder (dave). */
  const fresh = async () => {
    const ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member' })).id;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'wsman', 'wsman', array['manage_workspace'], 9)`, [ws]);
    await adminSql(`update public.workspace_members set role_keys = array['wsman'] where workspace_id = $1 and user_id = $2`, [ws, SEED.users.dave]);
    const [{ key }] = await adminSql<{ key: string }>(`select key from public.workspaces where id = $1`, [ws]);
    return { ws, key };
  };
  /** One query as `wb_app` with the given user's claims; rolled back unless `commit`. */
  const asApp = async <T>(user: string, fn: (q: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>, commit = false): Promise<T> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local role wb_app');
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated' })]);
      const out = await fn((text, params) => c.query(text, params));
      await c.query(commit ? 'commit' : 'rollback');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };
  const del = (user: SeedUser, ws: string, body: Record<string, unknown>) => as(user).post(`/v1/workspaces/${ws}/delete`).send(body);
  const statusOf = async (ws: string) =>
    (await adminSql<{ status: string; purge_after: string; reason: string | null }>(`select status, purge_after::text, status_reason as reason from public.workspaces where id = $1`, [ws]))[0];
  const auditRows = (ws: string, action: string) =>
    adminSql<{ data: Record<string, unknown>; actor_id: string }>(`select data, actor_id from public.audit_log where workspace_id = $1 and action = $2`, [ws, action]);
  const mintKey = async (ws: string) => {
    const r = await as('alice')
      .post(`/v1/workspaces/${ws}/api-keys`)
      .send({ name: 'k1', scopes: ['rows:read'] });
    expect(r.status).toBe(201);
    return r.body as { id: string; key: string };
  };

  test('the owner deletes with the workspace key: 200 deleting; the workspace is gone for everyone, the data is kept, one audit row', async () => {
    const { ws, key } = await fresh();
    const r = await del('alice', ws, { confirmKey: key, reason: 'closing the pilot' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: ws, status: 'deleting' });
    const s = await statusOf(ws);
    expect(s.status).toBe('deleting');
    expect(s.purge_after).toBe('infinity'); // the purge job is off by default
    expect(s.reason).toBe('closing the pilot');
    for (const user of ['alice', 'bob', 'carol'] as const) {
      expect((await as(user).get(`/v1/workspaces/${ws}`)).status).toBe(404);
      expect((await as(user).get(`/v1/workspaces/${ws}/members`)).status).toBe(404);
    }
    expect((await as('alice').get('/v1/workspaces')).body.map((w: { id: string }) => w.id)).not.toContain(ws);
    // soft: nothing is removed
    expect(await adminSql(`select count(*)::int as n from public.workspace_members where workspace_id = $1`, [ws])).toEqual([{ n: 4 }]);
    expect(await adminSql(`select count(*)::int as n from public.workspace_roles where workspace_id = $1`, [ws])).not.toEqual([{ n: 0 }]);
    const audit = await auditRows(ws, 'workspace.owner_delete');
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(SEED.users.alice);
    expect(JSON.stringify(audit[0].data)).not.toMatch(/@/); // no emails
    // the platform-side trail has no foreign key to the workspace, so it outlives the purge
    const platform = await adminSql<{ action: string }>(`select action from public.platform_audit_log where workspace_id = $1 and action = 'workspace.owner_delete'`, [ws]);
    expect(platform).toHaveLength(1);
  });

  test('another workspace is untouched', async () => {
    const a = await fresh();
    const b = await fresh();
    const k = await mintKey(b.ws);
    expect((await del('alice', a.ws, { confirmKey: a.key })).status).toBe(200);
    expect((await statusOf(b.ws)).status).toBe('active');
    expect((await as('alice').get(`/v1/workspaces/${b.ws}`)).status).toBe(200);
    expect((await as('carol').get(`/v1/workspaces/${b.ws}/members`)).status).toBe(200);
    expect((await adminSql<{ revoked_at: string | null }>(`select revoked_at::text from public.api_keys where id = $1`, [k.id]))[0].revoked_at).toBeNull();
    expect(await auditRows(b.ws, 'workspace.owner_delete')).toHaveLength(0);
  });

  test('[security] an admin, a plain member and a manage_workspace holder are refused 403, nothing changes, the denial is audited', async () => {
    const { ws, key } = await fresh();
    for (const user of ['bob', 'carol', 'dave'] as const) {
      const r = await del(user, ws, { confirmKey: key });
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'forbidden' });
    }
    expect((await statusOf(ws)).status).toBe('active');
    expect(await auditRows(ws, 'workspace.owner_delete')).toHaveLength(0);
    expect((await auditRows(ws, 'denied.workspace.owner_delete')).length).toBeGreaterThan(0);
  });

  test('[security] a non-member learns nothing: 404; no token: 401', async () => {
    const { ws, key } = await fresh();
    expect((await del('erin', ws, { confirmKey: key })).status).toBe(404);
    expect((await http().post(`/v1/workspaces/${ws}/delete`).send({ confirmKey: key })).status).toBe(401);
    expect((await statusOf(ws)).status).toBe('active');
  });

  test('[security] an API key cannot delete the workspace, whatever scopes it holds', async () => {
    const { ws, key } = await fresh();
    const k = await mintKey(ws);
    const r = await http().post(`/v1/workspaces/${ws}/delete`).set('authorization', `Bearer ${k.key}`).send({ confirmKey: key });
    expect([401, 403]).toContain(r.status);
    expect((await statusOf(ws)).status).toBe('active');
  });

  test('the confirmation must be the workspace key: wrong, empty, missing, the slug or the name are 422 and nothing changes', async () => {
    const { ws, key } = await fresh();
    const [{ slug, name }] = await adminSql<{ slug: string; name: string }>(`select slug, name from public.workspaces where id = $1`, [ws]);
    for (const body of [{ confirmKey: 'nope' }, { confirmKey: '' }, {}, { confirmKey: key.toUpperCase() }, { confirmKey: ` ${key}` }, { confirmKey: slug }, { confirmKey: name }]) {
      const r = await del('alice', ws, body);
      expect(r.status).toBe(422);
    }
    expect((await statusOf(ws)).status).toBe('active');
    expect(await auditRows(ws, 'workspace.owner_delete')).toHaveLength(0);
  });

  test('all active API keys are revoked at delete and refused afterwards', async () => {
    const { ws, key } = await fresh();
    const k1 = await mintKey(ws);
    const k2 = await mintKey(ws);
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    const rows = await adminSql<{ id: string; revoked_at: string | null; revoked_reason: string | null; revoked_by: string | null }>(
      `select id, revoked_at::text, revoked_reason, revoked_by from public.api_keys where workspace_id = $1`,
      [ws],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.revoked_at).not.toBeNull();
      expect(r.revoked_reason).toBe('workspace_deleted');
      expect(r.revoked_by).toBe(SEED.users.alice);
    }
    for (const k of [k1, k2]) expect([401, 403, 404]).toContain((await http().get(`/v1/workspaces/${ws}`).set('authorization', `Bearer ${k.key}`)).status);
    expect((await auditRows(ws, 'workspace.owner_delete'))[0].data).toMatchObject({ revokedKeys: 2 });
  });

  test('a workspace with a running run is refused 409 runs_active; once the run is cancelled the delete goes through', async () => {
    const { ws, key } = await fresh();
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: [] }] });
    const run = await makeRunningRunRaw(ws, wf);
    const r = await del('alice', ws, { confirmKey: key });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('runs_active');
    expect((await statusOf(ws)).status).toBe('active');
    await adminSql(`update public.workflow_runs set status = 'cancelled' where id = $1`, [run.id]);
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
  });

  test('a platform-suspended workspace is locked for the owner too: the tenant gate refuses 403 before any delete check, nothing changes (refusal order pinned)', async () => {
    const { ws, key } = await fresh();
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'x', status_changed_at = now() where id = $1`, [ws]);
    const r = await del('alice', ws, { confirmKey: key });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toContain('workspace_suspended');
    // even a wrong confirmation gets the gate's answer, not the 422: the gate runs first
    expect((await del('alice', ws, { confirmKey: 'wrong' })).status).toBe(403);
    expect((await statusOf(ws)).status).toBe('suspended');
    // the helper itself still refuses a non-active workspace (409 workspace_not_active) when called directly
    await expect(asApp(SEED.users.alice, (q) => q(`select private.owner_delete_workspace($1::uuid, $2, null, null, 'r')`, [ws, key]))).rejects.toThrow(/workspace_not_active/);
  });

  test('a second delete is 404 and writes no second audit row', async () => {
    const { ws, key } = await fresh();
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(404);
    expect(await auditRows(ws, 'workspace.owner_delete')).toHaveLength(1);
  });

  test('a pending invitation cannot be accepted once the workspace is being deleted', async () => {
    const { ws, key } = await fresh();
    const [{ email }] = await adminSql<{ email: string }>(`select email from public.profiles where id = $1`, [SEED.users.erin]);
    const token = randomBytes(32).toString('hex');
    await adminSql(
      `insert into public.workspace_invitations (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
       values ($1, $2, 'member', '{}', '{}', $3, $4, now() + interval '7 days')`,
      [ws, email, createHash('sha256').update(token).digest('hex'), SEED.users.alice],
    );
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    const r = await as('erin').post(`/v1/invitations/${token}/accept`);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin])).toHaveLength(0);
  });

  test('[security] an invitation that lands after the delete (raced in, not revoked) cannot be accepted either (can_join needs an active workspace)', async () => {
    const { ws, key } = await fresh();
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    const [{ email }] = await adminSql<{ email: string }>(`select email from public.profiles where id = $1`, [SEED.users.erin]);
    const token = randomBytes(32).toString('hex');
    await adminSql(
      `insert into public.workspace_invitations (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
       values ($1, $2, 'member', '{}', '{}', $3, $4, now() + interval '7 days')`,
      [ws, email, createHash('sha256').update(token).digest('hex'), SEED.users.alice],
    );
    const r = await as('erin').post(`/v1/invitations/${token}/accept`);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin])).toHaveLength(0);
    expect(await adminSql(`select 1 from public.workspace_invitations where workspace_id = $1 and accepted_at is not null`, [ws])).toHaveLength(0);
  });

  test('after the delete the owner cannot act on the workspace again (404), it stays deleting', async () => {
    const { ws, key } = await fresh();
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/delete`).send({ confirmKey: key })).status).toBe(404);
    expect((await statusOf(ws)).status).toBe('deleting');
  });

  test('the purge job never starts by itself for an owner delete (purge_after is infinity); a platform owner can restore it to suspended', async () => {
    const { ws, key } = await fresh();
    expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
    await runPlatformTick();
    expect(await adminSql(`select 1 from public.platform_ticks where key = 'platform.purge_workspace:' || $1 || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD')`, [ws])).toHaveLength(0);
    const r = await as('pat').post(`/v1/platform/workspaces/${ws}/restore`).send({ reason: 'owner deleted by mistake' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'suspended' });
    // the revoked keys stay revoked: a restore never brings them back
    expect(await adminSql(`select 1 from public.api_keys where workspace_id = $1 and revoked_at is null`, [ws])).toHaveLength(0);
  });

  describe('review findings (REV366X)', () => {

    test('the public automation webhook refuses deliveries into a deleting workspace (404), writes no event, and works again after a restore', async () => {
      const { ws, key } = await fresh();
      const wf = await makeWorkflow(ws, 'alice', {
        key: 'hook_wf',
        states: [
          { key: 'start', name: 'Start', kind: 'initial' },
          { key: 'done', name: 'Done', kind: 'final' },
        ],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      });
      const hook = (await as('alice').post(`/v1/workflows/${wf.workflowId}/invokers`).send({ kind: 'webhook', mode: 'start', config: {} })).body.id as string;
      const secret = (await as('alice').post(`/v1/invokers/${hook}/secret`)).body.secret as string;
      const events = async () => (await adminSql<{ n: number }>(`select count(*)::int as n from public.events where workspace_id = $1 and source = 'webhook'`, [ws]))[0].n;
      expect((await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({})).status).toBe(202);
      const before = await events();
      expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
      const r = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({});
      expect(r.status).toBe(404);
      expect(await events()).toBe(before);
    });

    test('domain auto-join: a deleting workspace is not listed as joinable and cannot be joined', async () => {
      const ws = (await makeWorkspace('alice')).id;
      const [{ key }] = await adminSql<{ key: string }>(`select key from public.workspaces where id = $1`, [ws]);
      await adminSql(`update public.workspaces set allowed_email_domains = '{example.com}' where id = $1`, [ws]);
      expect((await as('carol').get('/v1/workspaces/joinable')).body.map((w: { id: string }) => w.id)).toContain(ws);
      expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
      expect((await as('carol').get('/v1/workspaces/joinable')).body.map((w: { id: string }) => w.id)).not.toContain(ws);
      const j = await as('carol').post(`/v1/workspaces/${ws}/join`);
      expect(j.status).toBe(403);
      expect(j.body.code).toBe('domain_not_allowed');
      expect(await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol])).toHaveLength(0);
      expect(await auditRows(ws, 'member.join')).toHaveLength(0);
    });

    test('open realtime rooms are re-checked at once: RealtimeAccess.recheck(ws) runs after the commit, and the members no longer pass the room check', async () => {
      const { ws, key } = await fresh();
      const access = t.app.get(RealtimeAccess);
      const spy = jest.spyOn(access, 'recheck');
      try {
        expect(await access.isActiveMember(ws, SEED.users.carol)).toBe(true);
        expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
        expect(spy).toHaveBeenCalledWith(ws);
        expect(await access.isActiveMember(ws, SEED.users.carol)).toBe(false);
        expect(await access.isActiveMember(ws, SEED.users.alice)).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    test('if the realtime recheck rejects after the commit, the delete still returns 200 (the sweep removes the sockets later)', async () => {
      const { ws, key } = await fresh();
      const spy = jest.spyOn(t.app.get(RealtimeAccess), 'recheck').mockRejectedValue(new Error('redis down'));
      try {
        const r = await del('alice', ws, { confirmKey: key });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ id: ws, status: 'deleting' });
        expect(spy).toHaveBeenCalledWith(ws);
        expect((await statusOf(ws)).status).toBe('deleting');
      } finally {
        spy.mockRestore();
      }
    });

    test('a wrong confirmation is audited on the platform side too (it outlives the purge); a refused delete leaves the data alone', async () => {
      const { ws } = await fresh();
      expect((await del('alice', ws, { confirmKey: 'wrong' })).status).toBe(422);
      const rows = await adminSql<{ action: string; actor_id: string; data: Record<string, unknown> }>(
        `select action, actor_id, data from public.platform_audit_log where workspace_id = $1 and action = 'denied.workspace.owner_delete'`,
        [ws],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].actor_id).toBe(SEED.users.alice);
      expect(rows[0].data).toMatchObject({ reason: 'confirmation_mismatch' });
      expect(JSON.stringify(rows[0].data)).not.toContain('wrong'); // what was typed is never stored
    });

    test("[security] the SQL helper checks the owner itself: called directly as an admin, a member or another workspace's owner it refuses and changes nothing", async () => {
      const { ws, key } = await fresh();
      const other = await fresh();
      for (const user of [SEED.users.bob, SEED.users.carol, SEED.users.erin]) {
        await expect(asApp(user, (q) => q(`select private.owner_delete_workspace($1::uuid, $2, null, null, 'r')`, [ws, key]))).rejects.toThrow(/forbidden/);
      }
      await expect(asApp(SEED.users.alice, (q) => q(`select private.owner_delete_workspace($1::uuid, $2, null, null, 'r')`, [other.ws, key]))).rejects.toThrow(/forbidden|confirmation_mismatch/);
      expect((await statusOf(ws)).status).toBe('active');
      expect((await statusOf(other.ws)).status).toBe('active');
    });

    test('[security] the helper never lets a caller schedule an immediate purge: a short retention is raised to the one-day floor', async () => {
      const { ws, key } = await fresh();
      await asApp(SEED.users.alice, (q) => q(`select private.owner_delete_workspace($1::uuid, $2, interval '1 second', null, 'r')`, [ws, key]), true);
      const [row] = await adminSql<{ days: number }>(`select extract(epoch from (purge_after - now())) / 86400 as days from public.workspaces where id = $1`, [ws]);
      expect(Number(row.days)).toBeGreaterThan(0.99);
    });

    test('a retention set in the environment becomes purge_after = now + retention', async () => {
      const { ws, key } = await fresh();
      const svc = t.app.get(WorkspacesService) as unknown as { env: { WORKSPACE_OWNER_DELETE_RETENTION?: number } };
      const prev = svc.env.WORKSPACE_OWNER_DELETE_RETENTION;
      svc.env.WORKSPACE_OWNER_DELETE_RETENTION = 30 * 86_400;
      try {
        expect((await del('alice', ws, { confirmKey: key })).status).toBe(200);
      } finally {
        svc.env.WORKSPACE_OWNER_DELETE_RETENTION = prev;
      }
      const [row] = await adminSql<{ days: number }>(`select extract(epoch from (purge_after - now())) / 86400 as days from public.workspaces where id = $1`, [ws]);
      expect(Number(row.days)).toBeGreaterThan(29.9);
      expect(Number(row.days)).toBeLessThan(30.1);
    });

    test('after a transfer of ownership the old owner is refused (403) and the new owner may delete', async () => {
      const { ws, key } = await fresh();
      expect((await as('alice').post(`/v1/workspaces/${ws}/transfer-ownership`).send({ userId: SEED.users.bob })).status).toBe(200);
      expect((await del('alice', ws, { confirmKey: key })).status).toBe(403);
      expect((await del('bob', ws, { confirmKey: key })).status).toBe(200);
      expect((await statusOf(ws)).status).toBe('deleting');
    });

    test('two simultaneous deletes: one wins (200), the other is 404 or 409, one audit row', async () => {
      const { ws, key } = await fresh();
      const [a, b] = await Promise.all([del('alice', ws, { confirmKey: key }), del('alice', ws, { confirmKey: key })]);
      expect([a.status, b.status].filter((x) => x === 200)).toHaveLength(1);
      expect([404, 409]).toContain([a.status, b.status].find((x) => x !== 200));
      expect(await auditRows(ws, 'workspace.owner_delete')).toHaveLength(1);
    });

    test('a platform member who is not in the workspace cannot delete it (404)', async () => {
      const { ws, key } = await fresh();
      expect((await del('pat', ws, { confirmKey: key })).status).toBe(404);
      expect((await statusOf(ws)).status).toBe('active');
    });
  });
});
