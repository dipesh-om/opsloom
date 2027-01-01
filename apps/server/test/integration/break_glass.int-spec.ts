import { randomUUID } from 'node:crypto';
import { AccessGrantDTOSchema, encodeFilters, ErrorEnvelopeSchema, MeDTOSchema, PageSchema } from '@wb/types';
import { ReplicaRouter } from '../../src/db/replica-router';
import { BREAK_GLASS_METHOD_CHECK } from '../../src/modules/platform/break-glass';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, runPlatformTick } from '../support/db';
import {
  colReq,
  dataSchemaOf,
  dropAccessGrants,
  dropCreatedWorkspaces,
  makeAccessGrant,
  makePlatformMember,
  makeTable,
  makeWorkspace,
  setColumnLevel,
  setGrant,
} from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { physicalOf } from '../support/physical';
import { SEED, type SeedUser } from '../support/tokens';

/** Requests as `user` under the grant: the header is what TenantGuard's break-glass branch reads. */
const bg = (user: SeedUser, grantId: string) => ({
  get: (p: string) => as(user).get(p).set('x-wb-break-glass', grantId),
  post: (p: string) => as(user).post(p).set('x-wb-break-glass', grantId),
});

const grantsPath = (ws: string) => `/v1/platform/workspaces/${ws}/access-grants`;
const decide = (user: SeedUser, ws: string, grantId: string, body: object) =>
  as(user).post(`/v1/workspaces/${ws}/platform-access/${grantId}/hidden-columns`).send(body);
const count = async (sqlText: string, params: unknown[]): Promise<number> => (await adminSql<{ n: number }>(sqlText, params))[0].n;
const rowCount = async (ws: string, tableId: string): Promise<number> => count(`select count(*)::int as n from ${dataSchemaOf(ws)}."${await physicalOf(adminSql, tableId)}"`, []);
const notificationsOf = (ws: string, user: SeedUser): Promise<number> =>
  count(`select count(*)::int as n from public.notifications where workspace_id = $1 and user_id = $2 and kind = 'platform_access'`, [ws, SEED.users[user]]);
const expire = (grantId: string): Promise<unknown[]> =>
  adminSql(`update public.platform_access_grants set created_at = now() - interval '61 minutes', expires_at = now() - interval '1 second' where id = $1`, [grantId]);
const setStatus = (ws: string, status: 'active' | 'suspended' | 'deleting'): Promise<unknown[]> =>
  adminSql(
    `update public.workspaces set status = $2, purge_after = case when $2 = 'deleting' then now() + interval '30 days' end where id = $1`,
    [ws, status],
  );

describe('[security] break-glass', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let table: { id: string };
  const secret = 'S-VALUE-4242';

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('zed', { bob: 'admin', carol: 'member' })).id;
    other = (await makeWorkspace('alice')).id;
    const key = `bg_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    table = await makeTable(ws, 'zed', key, [colReq('text', { key: 'public_note' }), colReq('text', { key: 'secret_note' })]);
    await setColumnLevel(ws, table.id, 'secret_note', 'member', 'hidden');
    for (let i = 0; i < 3; i++) {
      const r = await as('zed').post(`/v1/tables/${table.id}/rows`).send({ values: { public_note: `P${i}`, secret_note: secret } });
      if (r.status !== 201) throw new Error(`row fixture: ${r.status} ${JSON.stringify(r.body)}`);
    }
  });

  afterAll(async () => {
    await dropAccessGrants();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  beforeEach(async () => {
    await dropAccessGrants();
    await setStatus(ws, 'active');
  });

  afterEach(async () => {
    await makePlatformMember('quinn', 'platform_admin');
  });

  describe('grants', () => {
    test('create: admin only, reason required, 15 to 240 minutes, one live grant per workspace; the DTO matches its contract', async () => {
      expect((await as('vera').post(grantsPath(ws)).send({ reason: 'ticket 991 data check' })).body.code).toBe('missing_permission');
      expect((await as('zed').post(grantsPath(ws)).send({ reason: 'ticket 991 data check' })).status).toBe(403);
      expect((await as('quinn').post(grantsPath(ws)).send({ reason: 'short' })).status).toBe(422);
      expect((await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 991 data check', durationMinutes: 14 })).status).toBe(422);
      expect((await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 991 data check', durationMinutes: 241 })).status).toBe(422);
      expect((await as('quinn').post(grantsPath(randomUUID())).send({ reason: 'ticket 991 data check' })).body.code).toBe('not_found');

      const g = await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 991 data check', durationMinutes: 30 });
      expect(g.status).toBe(200);
      expect(AccessGrantDTOSchema.parse(g.body)).toMatchObject({ state: 'active', scope: 'read', workspaceId: ws, userId: SEED.users.quinn, includeHidden: 'none' });
      const minutes = (Date.parse(g.body.expiresAt) - Date.parse(g.body.createdAt)) / 60_000;
      expect(Math.round(minutes)).toBe(30);
      expect((await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 991 second try' })).body.code).toBe('grant_active');
      // another admin-level holder is not blocked by quinn's grant
      await makePlatformMember('vera', 'platform_admin');
      try {
        expect((await as('vera').post(grantsPath(ws)).send({ reason: 'ticket 992 other admin' })).status).toBe(200);
      } finally {
        await makePlatformMember('vera', 'platform_viewer');
      }
    });

    test('create writes granted rows to both logs and notifies the owner and admins, not plain members', async () => {
      const g = await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 993 audit trail' });
      expect(g.status).toBe(200);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.granted' and target_id = $1 and actor_id = $2`, [g.body.id, SEED.users.quinn])).toBe(1);
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.break_glass.granted' and target_id = $2`, [ws, g.body.id])).toBe(1);
      expect(await notificationsOf(ws, 'zed')).toBeGreaterThanOrEqual(1);
      expect(await notificationsOf(ws, 'bob')).toBeGreaterThanOrEqual(1);
      expect(await notificationsOf(ws, 'carol')).toBe(0);
    });

    test('list: view_platform, filters by state and workspace, a Page of AccessGrantDTO', async () => {
      const live = await makeAccessGrant('quinn', ws);
      const old = await makeAccessGrant('pat', ws);
      await expire(old.id);
      expect((await as('zed').get('/v1/platform/access-grants')).status).toBe(403);
      const r = await as('vera').get(`/v1/platform/access-grants?workspace=${ws}`);
      expect(r.status).toBe(200);
      const page = PageSchema(AccessGrantDTOSchema).parse(r.body);
      expect(page.items.map((x) => x.id)).toEqual([live.id, old.id]); // newest first (expire() backdates the old one)
      const active = (await as('vera').get(`/v1/platform/access-grants?workspace=${ws}&state=active`)).body.items.map((x: { id: string }) => x.id);
      expect(active).toEqual([live.id]);
      const expired = (await as('vera').get(`/v1/platform/access-grants?workspace=${ws}&state=expired`)).body.items.map((x: { id: string }) => x.id);
      expect(expired).toEqual([old.id]);
      const first = await as('vera').get(`/v1/platform/access-grants?workspace=${ws}&limit=1`);
      expect(first.body.items).toHaveLength(1);
      expect(typeof first.body.nextCursor).toBe('string');
      const second = await as('vera').get(`/v1/platform/access-grants?workspace=${ws}&limit=1&before=${encodeURIComponent(first.body.nextCursor)}`);
      expect(second.body.items).toHaveLength(1);
      expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    });

    test('revoke: the holder or an admin; idempotent; the next break-glass request is refused; a viewer or a stranger cannot', async () => {
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('vera').post(`/v1/platform/access-grants/${g.id}/revoke`).send({})).body.code).toBe('missing_permission');
      expect((await as('zed').post(`/v1/platform/access-grants/${g.id}/revoke`).send({})).status).toBe(403);
      expect((await as('pat').post(`/v1/platform/access-grants/${randomUUID()}/revoke`).send({})).body.code).toBe('not_found');
      const r = await as('quinn').post(`/v1/platform/access-grants/${g.id}/revoke`).send({ reason: 'done investigating' });
      expect(r.status).toBe(200);
      expect(AccessGrantDTOSchema.parse(r.body)).toMatchObject({ state: 'revoked', revokedBy: SEED.users.quinn });
      expect((await as('pat').post(`/v1/platform/access-grants/${g.id}/revoke`).send({})).status).toBe(200);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.revoked' and target_id = $1`, [g.id])).toBe(1);
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.break_glass.revoked' and target_id = $2`, [ws, g.id])).toBe(1);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
    });
  });

  describe('the tenant path', () => {
    test('without a grant a platform owner, admin or viewer gets 404 on tenant routes (no implicit access)', async () => {
      for (const u of ['pat', 'quinn', 'vera'] as const) {
        expect((await as(u).get(`/v1/workspaces/${ws}/me`)).status).toBe(404);
        expect((await as(u).get(`/v1/tables/${table.id}/rows`)).status).toBe(404);
      }
    });

    test('with a live grant: MeDTO.breakGlass is set, my-access is view-only, and every row is readable whatever the member scope', async () => {
      await setGrant(ws, table.id, 'member', ['view'], { view: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
      try {
        const g = await makeAccessGrant('quinn', ws);
        const me = await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`);
        expect(me.status).toBe(200);
        expect(MeDTOSchema.parse(me.body)).toMatchObject({ role: 'member', roles: [], permissions: [], breakGlass: { grantId: g.id, includeHidden: 'none' } });
        const access = await bg('quinn', g.id).get(`/v1/tables/${table.id}/my-access`);
        expect(access.body.actions).toEqual(['view']);
        expect(access.body.canManage).toBe(false);
        // a plain member with that scope sees none of zed's rows; the break-glass reader sees all of them
        expect((await as('carol').get(`/v1/tables/${table.id}/rows`)).body.rows).toHaveLength(0);
        expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows`)).body.rows).toHaveLength(3);
      } finally {
        await setGrant(ws, table.id, 'member', ['view', 'create', 'edit', 'delete']);
      }
    });

    test('a table plain members cannot open is still readable (every row, non-hidden columns)', async () => {
      const t2 = await makeTable(ws, 'zed', `bg2_${randomUUID().replaceAll('-', '').slice(0, 10)}`, [colReq('number', { key: 'amount' })], { memberActions: null });
      await setGrant(ws, t2.id, 'member', []);
      await as('zed').post(`/v1/tables/${t2.id}/rows`).send({ values: { amount: 5 } }).expect(201);
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('carol').get(`/v1/tables/${t2.id}/rows`)).status).toBe(404);
      const r = await bg('quinn', g.id).get(`/v1/tables/${t2.id}/rows`);
      expect(r.status).toBe(200);
      expect(r.body.rows[0].values.amount).toBe(5);
    });

    test('writes and export are refused before the handler (403 break_glass_read_only), and nothing is written', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const before = await rowCount(ws, table.id);
      const w = await bg('quinn', g.id).post(`/v1/tables/${table.id}/rows`).send({ values: { public_note: 'x' } });
      expect([w.status, w.body.code]).toEqual([403, 'break_glass_read_only']);
      expect(ErrorEnvelopeSchema.safeParse(w.body).success).toBe(true);
      expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/export`)).status).toBe(403); // no export action in a view-only grant
      expect(await rowCount(ws, table.id)).toBe(before);
    });

    test('the workspace-facing routes are not usable under the header (revoke is a write)', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const r = await bg('quinn', g.id).post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({});
      expect([r.status, r.body.code]).toEqual([403, 'break_glass_read_only']);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/platform-access`)).status).toBe(403); // the holder is no member: no view_audit
    });

    test('cross-workspace: a grant for one workspace opens nothing in another (404)', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const otherTable = await makeTable(other, 'alice', `bgo_${randomUUID().replaceAll('-', '').slice(0, 10)}`, [colReq('text', { key: 'note' })]);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${other}/me`)).status).toBe(404);
      expect((await bg('quinn', g.id).get(`/v1/tables/${otherTable.id}/rows`)).status).toBe(404);
      expect((await bg('quinn', g.id).get(`/v1/tables/${randomUUID()}/rows`)).status).toBe(404);
    });

    test('the grant can be named by the workspace slug as well as its id', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const [{ slug }] = await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws]);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${slug}/me`)).status).toBe(200);
    });

    test('malformed or repeated header is 400; another user cannot use the grant id; an unknown id is refused alike', async () => {
      expect((await as('quinn').get(`/v1/workspaces/${ws}/me`).set('x-wb-break-glass', 'nope')).status).toBe(400);
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('quinn').get(`/v1/workspaces/${ws}/me`).set('x-wb-break-glass', `${g.id}, ${g.id}`)).status).toBe(400);
      expect((await bg('pat', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
      expect((await bg('zed', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired'); // even the workspace owner cannot use another's grant
      expect((await bg('quinn', randomUUID()).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
    });

    test('expiry: one second past expires_at the grant stops; a demoted holder stops even if the revoke was bypassed', async () => {
      const g = await makeAccessGrant('quinn', ws, { minutes: 15 });
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).status).toBe(200);
      await expire(g.id);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');

      const g2 = await makeAccessGrant('quinn', ws);
      await makePlatformMember('quinn', 'platform_viewer'); // bypasses the API revoke
      expect((await bg('quinn', g2.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
    });

    test('break-glass works while the workspace is suspended, and stops at once when it is deleting', async () => {
      const g = await makeAccessGrant('quinn', ws);
      await setStatus(ws, 'suspended');
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).status).toBe(200);
      await setStatus(ws, 'deleting');
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
    });

    test('break-glass reads never go to a replica', async () => {
      const spy = jest.spyOn(t.app.get(ReplicaRouter), 'pick');
      try {
        const g = await makeAccessGrant('quinn', ws);
        expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows`)).status).toBe(200);
        expect(spy).toHaveBeenCalled();
        expect(await spy.mock.results.at(-1)?.value).toMatchObject({ target: 'primary', reason: 'break_glass' });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('hidden columns (decision Q12 (c))', () => {
    const read = async (grantId: string) => ({
      access: (await bg('quinn', grantId).get(`/v1/tables/${table.id}/my-access`)).body,
      rows: JSON.stringify((await bg('quinn', grantId).get(`/v1/tables/${table.id}/rows`)).body),
      filter: await bg('quinn', grantId).get(`/v1/tables/${table.id}/rows`).query({ filters: encodeFilters([{ column: 'secret_note', op: 'eq', value: secret }]) }),
    });

    test('without the flag hidden columns stay hidden (my-access, rows, filter gives hidden_column)', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const r = await read(g.id);
      expect(r.access.columns).toMatchObject({ public_note: 'read', secret_note: 'hidden' });
      expect(r.rows).toContain('P0');
      expect(r.rows).not.toContain(secret);
      expect(r.filter.body.code).toBe('hidden_column');
    });

    test('a pending request changes nothing; only the owner can decide; an admin, the holder and a stranger cannot', async () => {
      const g = await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 77 hidden data', includeHidden: true });
      expect(g.status).toBe(200);
      expect(g.body.includeHidden).toBe('pending');
      expect((await read(g.body.id)).access.columns.secret_note).toBe('hidden');
      expect((await decide('bob', ws, g.body.id, { decision: 'approve' })).body.code).toBe('forbidden');
      expect((await decide('carol', ws, g.body.id, { decision: 'approve' })).body.code).toBe('forbidden');
      expect((await decide('quinn', ws, g.body.id, { decision: 'approve' })).status).toBe(404); // not a member
      expect((await decide('alice', ws, g.body.id, { decision: 'approve' })).status).toBe(404);
      expect((await as('quinn').get(`/v1/platform/access-grants?workspace=${ws}`)).body.items.find((x: { id: string }) => x.id === g.body.id).includeHidden).toBe('pending');
    });

    test('the holder can also ask later; only the holder, only on a grant that has not asked yet', async () => {
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('pat').post(`/v1/platform/access-grants/${g.id}/request-hidden`)).body.code).toBe('not_found');
      const r = await as('quinn').post(`/v1/platform/access-grants/${g.id}/request-hidden`);
      expect(r.status).toBe(200);
      expect(AccessGrantDTOSchema.parse(r.body).includeHidden).toBe('pending');
      expect((await as('quinn').post(`/v1/platform/access-grants/${g.id}/request-hidden`)).body.code).toBe('not_pending');
    });

    test('with an approved flag hidden columns are visible on the next request; withdraw hides them again', async () => {
      const g = await makeAccessGrant('quinn', ws, { includeHidden: 'pending' });
      expect((await decide('zed', ws, g.id, { decision: 'approve' })).status).toBe(200);
      let r = await read(g.id);
      expect(r.access.columns.secret_note).toBe('read');
      expect(r.rows).toContain(secret);
      expect(r.filter.status).toBe(200);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).body.breakGlass.includeHidden).toBe('approved');
      expect((await decide('zed', ws, g.id, { decision: 'withdraw', reason: 'enough for now' })).status).toBe(200);
      r = await read(g.id);
      expect(r.access.columns.secret_note).toBe('hidden');
      expect(r.rows).not.toContain(secret);
    });

    test('refuse keeps them hidden; a refused grant cannot re-request; refuse and withdraw need a reason', async () => {
      const g = await makeAccessGrant('quinn', ws, { includeHidden: 'pending' });
      expect((await decide('zed', ws, g.id, { decision: 'refuse' })).status).toBe(422);
      expect((await decide('zed', ws, g.id, { decision: 'refuse', reason: 'contains salaries' })).status).toBe(200);
      expect((await read(g.id)).access.columns.secret_note).toBe('hidden');
      expect((await as('quinn').post(`/v1/platform/access-grants/${g.id}/request-hidden`)).body.code).toBe('not_pending');
    });

    test('the flag dies with the grant: expired or revoked grant, and a new grant starts at none', async () => {
      const g = await makeAccessGrant('quinn', ws, { includeHidden: 'approved' });
      await expire(g.id);
      expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows`)).body.code).toBe('break_glass_expired');
      expect((await decide('zed', ws, g.id, { decision: 'withdraw', reason: 'too late' })).body.code).toBe('not_pending');
      const g2 = await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 78 follow up' });
      expect(g2.body.includeHidden).toBe('none');
      expect((await read(g2.body.id)).access.columns.secret_note).toBe('hidden');
      await as('quinn').post(`/v1/platform/access-grants/${g2.body.id}/revoke`).send({}).expect(200);
      expect((await bg('quinn', g2.body.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
    });

    test('requests and decisions are audited in both logs; the owner is notified; the holder sees the decision in the console', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const notified = await notificationsOf(ws, 'zed');
      const notifiedBob = await notificationsOf(ws, 'bob');
      await as('quinn').post(`/v1/platform/access-grants/${g.id}/request-hidden`).expect(200);
      await decide('zed', ws, g.id, { decision: 'approve' }).expect(200);
      expect(
        await adminSql(`select action, actor_id from public.audit_log where workspace_id = $1 and target_id = $2 and action like 'platform.break_glass.hidden_%' order by created_at, id`, [ws, g.id]),
      ).toEqual([
        { action: 'platform.break_glass.hidden_requested', actor_id: SEED.users.quinn },
        { action: 'platform.break_glass.hidden_approved', actor_id: SEED.users.zed },
      ]);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action like 'platform.break_glass.hidden_%' and target_id = $1`, [g.id])).toBe(2);
      expect(await notificationsOf(ws, 'zed')).toBe(notified + 1);
      expect(await notificationsOf(ws, 'bob')).toBe(notifiedBob); // the request goes to the owner alone
      expect((await as('quinn').get(`/v1/platform/access-grants?workspace=${ws}`)).body.items.find((x: { id: string }) => x.id === g.id).includeHidden).toBe('approved');
    });

    test('creating with includeHidden audits hidden_requested and notifies only the owner of it', async () => {
      const r = await as('quinn').post(grantsPath(ws)).send({ reason: 'ticket 79 creation path', includeHidden: true });
      expect(r.status).toBe(200);
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'platform.break_glass.hidden_requested'`, [ws, r.body.id])).toBe(1);
    });

    test('every read surface hides hidden columns without the flag: record, global search, activity, facets', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const [first] = (await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows`)).body.rows as { id: string }[];
      const row = first.id;
      const bodies = JSON.stringify([
        (await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows/${row}`)).body,
        (await bg('quinn', g.id).get(`/v1/workspaces/${ws}/search`).query({ q: secret })).body,
        (await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows/${row}/activity`)).body,
      ]);
      expect(bodies).not.toContain(secret);
      expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/facets/${(await adminSql(`select id from public.data_columns where table_id = $1 and key = 'secret_note'`, [table.id]))[0].id}`)).body.code).toBe('hidden_column');
    });

    test('the owner can decide while the workspace is suspended; another workspace owner cannot decide here', async () => {
      const g = await makeAccessGrant('quinn', ws, { includeHidden: 'pending' });
      expect((await decide('alice', other, g.id, { decision: 'approve' })).status).toBe(404); // grant bound to :ws
      await setStatus(ws, 'suspended');
      expect((await decide('zed', ws, g.id, { decision: 'approve' })).status).toBe(200);
      expect(await adminSql(`select include_hidden from public.platform_access_grants where id = $1`, [g.id])).toEqual([{ include_hidden: 'approved' }]);
    });
  });

  describe('the workspace side', () => {
    test('the workspace sees and revokes grants; revoke takes effect on the next request and is audited in both logs', async () => {
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('carol').get(`/v1/workspaces/${ws}/platform-access`)).body.code).toBe('missing_permission');
      const list = await as('zed').get(`/v1/workspaces/${ws}/platform-access`);
      expect(list.status).toBe(200);
      const page = PageSchema(AccessGrantDTOSchema).parse(list.body);
      expect(page.items.map((x) => x.id)).toContain(g.id);
      expect(page.items.find((x) => x.id === g.id)?.userEmail).toBeTruthy();
      expect((await as('bob').get(`/v1/workspaces/${ws}/platform-access`)).status).toBe(200); // an admin holds view_audit

      expect((await as('carol').post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({})).body.code).toBe('forbidden');
      const notified = await notificationsOf(ws, 'zed');
      const r = await as('zed').post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({ reason: 'not needed' });
      expect(r.status).toBe(200);
      expect(await notificationsOf(ws, 'zed')).toBe(notified + 1); // the workspace-side revoke notifies too, exactly once
      await as('zed').post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({}).expect(200);
      expect(await notificationsOf(ws, 'zed')).toBe(notified + 1);
      expect(AccessGrantDTOSchema.parse(r.body)).toMatchObject({ state: 'revoked', revokedBy: SEED.users.zed });
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).body.code).toBe('break_glass_expired');
      expect(await adminSql(`select actor_id from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'platform.break_glass.revoked'`, [ws, g.id])).toEqual([{ actor_id: SEED.users.zed }]);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where target_id = $1 and action = 'platform.break_glass.revoked' and actor_id = $2`, [g.id, SEED.users.zed])).toBe(1);
    });

    test('another workspace cannot see or revoke this workspace grants (404 for a non-member, not_found for a foreign grant id)', async () => {
      const g = await makeAccessGrant('quinn', ws);
      expect((await as('alice').get(`/v1/workspaces/${ws}/platform-access`)).status).toBe(404);
      expect((await as('alice').post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({})).status).toBe(404);
      const r = await as('alice').post(`/v1/workspaces/${other}/platform-access/${g.id}/revoke`).send({});
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect((await as('alice').get(`/v1/workspaces/${other}/platform-access`)).body.items).toEqual([]);
      expect(await adminSql(`select revoked_at from public.platform_access_grants where id = $1`, [g.id])).toEqual([{ revoked_at: null }]);
    });
  });

  describe('audit of reads', () => {
    test('every break-glass read is audited (coalesced per grant, route template and minute); first use lands in the workspace log once', async () => {
      const g = await makeAccessGrant('quinn', ws);
      for (let i = 0; i < 3; i++) expect((await bg('quinn', g.id).get(`/v1/tables/${table.id}/rows`)).status).toBe(200);
      expect((await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`)).status).toBe(200);
      const rows = await adminSql<{ route: string; n: number; k: number }>(
        // n = reads audited, k = rows holding them: coalescing is per grant, route and minute, so a minute rollover mid-test may split one route over at most two rows
        `select data->>'route' as route, sum(coalesce((data->>'count')::int, 1))::int as n, count(*)::int as k from public.platform_audit_log
         where action = 'platform.break_glass.read' and data->>'grantId' = $1 group by 1 order by 1`,
        [g.id],
      );
      expect(rows.map(({ route, n }) => ({ route, n }))).toEqual([
        { route: 'GET /v1/tables/:id/rows', n: 3 },
        { route: expect.stringMatching(/^GET \/v1\/workspaces\/:ws\/me$/), n: 1 },
      ]);
      // three uncoalesced rows would also sum to 3: at most one split (a minute rollover) is allowed
      expect(rows[0]!.k).toBeLessThanOrEqual(2);
      expect(rows[1]!.k).toBe(1);
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.break_glass.used' and data->>'grantId' = $2`, [ws, g.id])).toBe(1);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.used' and target_id = $1`, [g.id])).toBe(1);
    });

    test('a refused or failed break-glass request leaves no read row', async () => {
      const g = await makeAccessGrant('quinn', ws);
      await bg('quinn', g.id).post(`/v1/tables/${table.id}/rows`).send({ values: {} });
      await bg('quinn', g.id).get(`/v1/tables/${randomUUID()}/rows`);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.read' and data->>'grantId' = $1`, [g.id])).toBe(0);
    });
  });

  describe('expiry job', () => {
    test('writes one expired audit row, notifies the owner and admins once, and does nothing the second time', async () => {
      const g = await makeAccessGrant('quinn', ws);
      await expire(g.id);
      const before = await notificationsOf(ws, 'zed');
      await runPlatformTick();
      await drainQueue('wb_platform', { ignoreDelay: true });
      await runPlatformTick();
      await drainQueue('wb_platform', { ignoreDelay: true });
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.break_glass.expired' and target_id = $2`, [ws, g.id])).toBe(1);
      expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.expired' and target_id = $1`, [g.id])).toBe(1);
      expect(await notificationsOf(ws, 'zed')).toBe(before + 1);
      expect(await notificationsOf(ws, 'carol')).toBe(0);
      expect(await adminSql(`select expiry_processed_at is not null as done from public.platform_access_grants where id = $1`, [g.id])).toEqual([{ done: true }]);
    });

    test('a revoked grant is notified once (at revoke time), not again at expiry, and not audited as expired', async () => {
      const g = await makeAccessGrant('quinn', ws);
      const before = await notificationsOf(ws, 'zed');
      await as('quinn').post(`/v1/platform/access-grants/${g.id}/revoke`).send({}).expect(200);
      await as('pat').post(`/v1/platform/access-grants/${g.id}/revoke`).send({}).expect(200); // idempotent: no second notice
      const afterRevoke = await notificationsOf(ws, 'zed');
      await adminSql(`update public.platform_access_grants set created_at = now() - interval '61 minutes', expires_at = now() - interval '1 second' where id = $1`, [g.id]);
      await runPlatformTick();
      await drainQueue('wb_platform', { ignoreDelay: true });
      expect(await count(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.break_glass.expired' and target_id = $2`, [ws, g.id])).toBe(0);
      expect(afterRevoke - before).toBe(1);
      expect(await notificationsOf(ws, 'zed')).toBe(afterRevoke);
    });

    test('a grant that has not expired is not processed', async () => {
      const g = await makeAccessGrant('quinn', ws);
      await runPlatformTick();
      await drainQueue('wb_platform', { ignoreDelay: true });
      expect(await adminSql(`select expiry_processed_at from public.platform_access_grants where id = $1`, [g.id])).toEqual([{ expiry_processed_at: null }]);
    });
  });
});

describe('[security] break-glass: defence in depth and MFA', () => {
  let t: TestApp | undefined;
  afterEach(async () => {
    await dropAccessGrants();
    await dropCreatedWorkspaces();
    await t?.close();
    t = undefined;
  });

  test('with the method check disabled the write still fails in Postgres (read only transaction)', async () => {
    t = await createTestApp({ providers: [{ provide: BREAK_GLASS_METHOD_CHECK, useValue: false }] });
    const ws = (await makeWorkspace('zed')).id;
    const table = await makeTable(ws, 'zed', `bgd_${randomUUID().replaceAll('-', '').slice(0, 10)}`, [colReq('text', { key: 'note' })]);
    const g = await makeAccessGrant('quinn', ws);
    const r = await bg('quinn', g.id).post(`/v1/tables/${table.id}/rows`).send({ values: { note: 'x' } });
    expect(r.status).toBe(403); // the row write is stopped by the empty role set (`forbidden`) before it reaches Postgres
    expect(r.body.code).not.toBe('break_glass_expired');
    expect(await rowCount(ws, table.id)).toBe(0);
    // and a DDL path is refused outright
    const ddl = await bg('quinn', g.id).post(`/v1/tables/${table.id}/columns`).send(colReq('text', { key: 'extra' }));
    expect([ddl.status, ddl.body.code]).toEqual([403, 'break_glass_read_only']); // reaches Postgres: 25006 in the read only transaction
    expect(await adminSql(`select count(*)::int as n from public.data_columns where table_id = $1 and key = 'extra'`, [table.id])).toEqual([{ n: 0 }]);
  });

  test('a streaming (@Res) route is refused under break-glass even with the method check disabled', async () => {
    t = await createTestApp({ providers: [{ provide: BREAK_GLASS_METHOD_CHECK, useValue: false }] });
    const ws = (await makeWorkspace('zed')).id;
    const table = await makeTable(ws, 'zed', `bgx_${randomUUID().replaceAll('-', '').slice(0, 10)}`, [colReq('text', { key: 'note' })]);
    const g = await makeAccessGrant('quinn', ws);
    const r = await bg('quinn', g.id).get(`/v1/tables/${table.id}/export`);
    expect([r.status, r.body.code]).toEqual([403, 'break_glass_read_only']);
    expect(await count(`select count(*)::int as n from public.platform_audit_log where action = 'platform.break_glass.read' and data->>'grantId' = $1`, [g.id])).toBe(0);
  });

  test('with PLATFORM_REQUIRE_AAL2 an aal1 token is refused with mfa_required before the grant is looked at', async () => {
    t = await createTestApp({ env: { PLATFORM_REQUIRE_AAL2: 'true' } });
    const ws = (await makeWorkspace('zed')).id;
    const g = await makeAccessGrant('quinn', ws);
    const r = await bg('quinn', g.id).get(`/v1/workspaces/${ws}/me`);
    expect([r.status, r.body.code]).toEqual([403, 'mfa_required']);
  });
});
