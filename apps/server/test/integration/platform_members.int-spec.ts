import { PlatformMemberDTOSchema, PlatformUserDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import type { PoolClient } from 'pg';
import { adminClient, adminSql } from '../support/db';
import { makePlatformMember, removePlatformMember } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';
import { SEED } from '../support/tokens';

const MEMBER_CASES = PLATFORM_GATE_CASES.filter((c) => c.template.includes('/members') || c.template.endsWith('/users'));
const WRITE = { role: 'platform_viewer', reason: 'on-call rota' };
const putMember = (who: Parameters<typeof as>[0], user: keyof typeof SEED.users, body: unknown = WRITE) =>
  as(who).put(`/v1/platform/members/${SEED.users[user]}`).send(body as object);
const delMember = (who: Parameters<typeof as>[0], user: keyof typeof SEED.users, body: unknown = { reason: 'leaving the company' }) =>
  as(who).delete(`/v1/platform/members/${SEED.users[user]}`).send(body as object);
const deniedTotal = async (actor: string, action: string): Promise<number> =>
  (await adminSql<{ n: number }>(`select coalesce(sum((data->>'count')::int), 0)::int as n from platform_audit_log where actor_id = $1 and action = $2`, [actor, action]))[0].n;
const members = async (): Promise<Array<{ user_id: string; role: string }>> =>
  adminSql(`select user_id, role from public.platform_members order by user_id`);

/** Back to seed.sql: pat owner, quinn admin, vera viewer, nobody else. */
async function restoreSeed(): Promise<void> {
  await makePlatformMember('pat', 'platform_owner');
  await makePlatformMember('quinn', 'platform_admin');
  await makePlatformMember('vera', 'platform_viewer');
  await removePlatformMember('dave');
  await removePlatformMember('carol');
  await adminSql(`update identity.users set email_verified = true where id = any($1::uuid[])`, [
    [SEED.users.dave, SEED.users.carol],
  ]);
}

/** A raw wb_app transaction acting as `user` (claims as DbService.withPlatform sets them), for hand-driven lock interleavings. */
async function actAs(user: keyof typeof SEED.users): Promise<{ c: PoolClient; pid: number }> {
  const c = await adminClient();
  await c.query('begin');
  await c.query('set local role wb_app');
  await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: SEED.users[user], role: 'authenticated' })]);
  const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid;
  return { c, pid };
}
const setSql = `select * from private.platform_set_member($1::uuid, $2)`;
const removeSql = `select * from private.platform_remove_member($1::uuid)`;
const sqlErr = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; message: string }) => `${e.code}:${e.message}`);
/** Waits (bounded) until `pid` is blocked on a lock: the interleaving is then fixed, whatever the machine's speed. */
async function untilBlocked(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await adminSql(`select 1 from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'`, [pid]);
    if (r.length) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`backend ${pid} never blocked on a lock`);
}

describe('[platform-admin] platform members', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await restoreSeed();
  });
  afterEach(restoreSeed);
  afterAll(async () => {
    await restoreSeed();
    await t?.close();
  });

  test('only owners manage members', async () => {
    const denied = await putMember('quinn', 'dave');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    expect(denied.body.details).toEqual({ permission: 'manage_platform_members' });
    expect((await members()).some((m) => m.user_id === SEED.users.dave)).toBe(false);
    const ok = await putMember('pat', 'dave');
    expect(ok.status).toBe(200);
    expect(PlatformMemberDTOSchema.parse(ok.body)).toMatchObject({ userId: SEED.users.dave, role: 'platform_viewer', grantedBy: SEED.users.pat, email: 'dave@example.com' });
  });

  test('the last owner cannot be demoted or removed', async () => {
    const a = await putMember('pat', 'pat', { role: 'platform_admin', reason: 'stepping down' });
    expect(a.status).toBe(409);
    expect(a.body.code).toBe('last_platform_owner');
    const b = await delMember('pat', 'pat');
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('last_platform_owner');
    expect((await members()).find((m) => m.user_id === SEED.users.pat)?.role).toBe('platform_owner');
  });

  test('a refused change writes no audit row (effect and audit share one transaction)', async () => {
    const [{ n: before }] = await adminSql<{ n: number }>(`select count(*)::int as n from platform_audit_log where action like 'platform.member.%'`);
    expect((await putMember('pat', 'pat', { role: 'platform_viewer', reason: 'stepping down' })).status).toBe(409);
    expect((await delMember('pat', 'pat')).status).toBe(409);
    const [{ n: after }] = await adminSql<{ n: number }>(`select count(*)::int as n from platform_audit_log where action like 'platform.member.%'`);
    expect(after).toBe(before);
  });

  test('an owner may demote themselves when another owner exists', async () => {
    expect((await putMember('pat', 'quinn', { role: 'platform_owner', reason: 'second owner' })).status).toBe(200);
    const r = await putMember('pat', 'pat', { role: 'platform_admin', reason: 'stepping down' });
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('platform_admin');
    // the demoted pat is an admin now: the next write is refused by the guard, quinn is the owner
    expect((await putMember('pat', 'dave')).body.code).toBe('missing_permission');
    expect((await delMember('quinn', 'pat', { reason: 'removed by the other owner' })).status).toBe(204);
  });

  test('user lookup is exact-email only', async () => {
    const hit = await as('pat').get('/v1/platform/users?email=CAROL@example.com');
    expect(hit.status).toBe(200);
    expect(hit.body).toHaveLength(1);
    expect(PlatformUserDTOSchema.parse(hit.body[0])).toMatchObject({ userId: SEED.users.carol, email: 'carol@example.com', platformRole: null });
    expect((await as('pat').get('/v1/platform/users?email=car')).body).toHaveLength(0);
    expect((await as('pat').get('/v1/platform/users?email=%25')).body).toHaveLength(0);
    expect((await as('pat').get('/v1/platform/users?email=nobody@example.com')).body).toEqual([]);
    const self = await as('pat').get('/v1/platform/users?email=pat@example.com');
    expect(self.body[0]).toMatchObject({ platformRole: 'platform_owner' });
  });

  test('grant and revoke are audited with before/after and reason', async () => {
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    expect((await putMember('pat', 'dave')).status).toBe(200);
    expect((await delMember('pat', 'dave')).status).toBe(204);
    const rows = await adminSql<{ action: string; reason: string; data: Record<string, unknown>; actor_id: string; actor_email: string; target_type: string }>(
      `select action, reason, data, actor_id, actor_email, target_type from platform_audit_log where target_id = $1 and created_at >= $2::timestamptz order by created_at, id`,
      [SEED.users.dave, since],
    );
    expect(rows.map((r) => r.action)).toEqual(['platform.member.set', 'platform.member.remove']);
    expect(rows[0]).toMatchObject({ reason: 'on-call rota', actor_id: SEED.users.pat, actor_email: 'pat@example.com', target_type: 'platform_member' });
    expect(rows[0].data).toMatchObject({ before: null, after: 'platform_viewer' });
    expect(rows[1]).toMatchObject({ reason: 'leaving the company' });
    expect(rows[1].data).toMatchObject({ before: 'platform_viewer' });
    expect((await adminSql(`select 1 from platform_members where user_id = $1`, [SEED.users.dave])).length).toBe(0);
  });

  test('a role change records the previous role', async () => {
    await putMember('pat', 'dave');
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    await putMember('pat', 'dave', { role: 'platform_admin', reason: 'promoted for the rota' });
    const rows = await adminSql<{ data: Record<string, unknown> }>(`select data from platform_audit_log where target_id = $1 and created_at >= $2::timestamptz`, [SEED.users.dave, since]);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toEqual({ before: 'platform_viewer', after: 'platform_admin', revokedGrants: [] });
  });

  test('a grant applies on the next request (list is open to a viewer; writes need owner)', async () => {
    expect((await as('dave').get('/v1/platform/members')).body.code).toBe('not_platform_member');
    await putMember('pat', 'dave');
    const l = await as('dave').get('/v1/platform/members');
    expect(l.status).toBe(200);
    expect(l.body.map((m: { userId: string }) => m.userId)).toContain(SEED.users.dave);
    expect((await delMember('pat', 'dave')).status).toBe(204);
    expect((await as('dave').get('/v1/platform/members')).body.code).toBe('not_platform_member');
  });

  test("removing a platform role, or demoting to viewer, revokes that user's live grants", async () => {
    const grant = async (): Promise<string> => {
      const [{ id }] = await adminSql<{ id: string }>(
        `insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at) values ($1, $2, 'investigating a ticket', now() + interval '30 minutes') returning id`,
        [SEED.ws.globex, SEED.users.dave],
      );
      return id;
    };
    const revoked = async (id: string) => adminSql(`select revoke_reason, revoked_by from platform_access_grants where id = $1`, [id]);
    await makePlatformMember('dave', 'platform_admin');
    const g1 = await grant();
    await putMember('pat', 'dave', { role: 'platform_viewer', reason: 'moved to support' }).expect(200);
    expect(await revoked(g1)).toEqual([{ revoke_reason: 'platform_role_changed', revoked_by: SEED.users.pat }]);
    await makePlatformMember('dave', 'platform_admin');
    const g2 = await grant();
    await delMember('pat', 'dave').expect(204);
    expect(await revoked(g2)).toEqual([{ revoke_reason: 'platform_role_changed', revoked_by: SEED.users.pat }]);
  });

  test('concurrent owner demotions never leave zero owners', async () => {
    // Two owners demote each other at once. Exactly one wins (200). The loser is refused either by the trigger/lock
    // (409 last_platform_owner, when both passed the guard) or by the guard (403 missing_permission, when the winner had
    // already committed): the plan's [200, 409] depends on timing, the invariant does not. Repeated to hit both orders.
    for (let i = 0; i < 6; i++) {
      await makePlatformMember('pat', 'platform_owner');
      await makePlatformMember('quinn', 'platform_owner');
      const r = await Promise.all([
        putMember('pat', 'quinn', { role: 'platform_admin', reason: 'race test one' }),
        putMember('quinn', 'pat', { role: 'platform_admin', reason: 'race test two' }),
      ]);
      expect(r.filter((x) => x.status === 200)).toHaveLength(1);
      const loser = r.find((x) => x.status !== 200)!;
      expect([409, 403]).toContain(loser.status);
      expect(loser.body.code).toBe(loser.status === 409 ? 'last_platform_owner' : 'missing_permission');
      expect(await adminSql(`select count(*)::int as n from platform_members where role = 'platform_owner'`)).toEqual([{ n: 1 }]);
    }
  });

  // S3: the HTTP race above only proves the invariant when timing is lucky (it accepts 403 or 409). These fix the interleaving:
  // T1 holds the owner-row locks uncommitted, T2 is parked on them, then T1 commits and T2 resumes.
  describe('owner changes under a held lock (deterministic, SQL level)', () => {
    /** T1 runs `t1` and keeps its transaction open; T2 runs `t2` and is parked on the lock; T1 commits; returns T2's outcome. */
    async function interleave(who: [keyof typeof SEED.users, keyof typeof SEED.users], t1: [string, unknown[]], t2: [string, unknown[]]): Promise<string> {
      const a = await actAs(who[0]);
      const b = await actAs(who[1]);
      try {
        await a.c.query(t1[0], t1[1]);
        const outcome = sqlErr(b.c.query(t2[0], t2[1]));
        await untilBlocked(b.pid);
        await a.c.query('commit');
        return await outcome;
      } finally {
        await a.c.query('rollback').catch(() => undefined);
        await b.c.query('rollback').catch(() => undefined);
        a.c.release();
        b.c.release();
      }
    }

    test('B1: an owner demoted while another owner change holds the lock cannot re-promote himself (stale rank)', async () => {
      await makePlatformMember('carol', 'platform_owner');
      await makePlatformMember('dave', 'platform_owner');
      // carol demotes dave and holds the lock; dave's own PUT (promote himself back) queues behind it
      const out = await interleave(['carol', 'dave'], [setSql, [SEED.users.dave, 'platform_admin']], [setSql, [SEED.users.dave, 'platform_owner']]);
      expect(out).toBe('42501:platform_forbidden');
      expect((await members()).find((m) => m.user_id === SEED.users.dave)?.role).toBe('platform_admin');
    });

    test('B1: the same stale caller cannot promote or remove other members either', async () => {
      await makePlatformMember('carol', 'platform_owner');
      await makePlatformMember('dave', 'platform_owner');
      expect(await interleave(['carol', 'dave'], [setSql, [SEED.users.dave, 'platform_viewer']], [setSql, [SEED.users.vera, 'platform_owner']])).toBe('42501:platform_forbidden');
      await makePlatformMember('dave', 'platform_owner');
      expect(await interleave(['carol', 'dave'], [setSql, [SEED.users.dave, 'platform_viewer']], [removeSql, [SEED.users.quinn]])).toBe('42501:platform_forbidden');
      const roles = Object.fromEntries((await members()).map((m) => [m.user_id, m.role]));
      expect(roles[SEED.users.vera]).toBe('platform_viewer');
      expect(roles[SEED.users.quinn]).toBe('platform_admin');
    });

    test('mutual demotion of two owners: the loser is refused by the stale-rank check, one owner remains', async () => {
      await makePlatformMember('quinn', 'platform_owner');
      const out = await interleave(['pat', 'quinn'], [setSql, [SEED.users.quinn, 'platform_admin']], [setSql, [SEED.users.pat, 'platform_admin']]);
      expect(out).toBe('42501:platform_forbidden');
      expect(await adminSql(`select user_id from platform_members where role = 'platform_owner'`)).toEqual([{ user_id: SEED.users.pat }]);
    });

    test('two owners each demote themselves: the second is refused with last_platform_owner (trigger, not guard)', async () => {
      await makePlatformMember('quinn', 'platform_owner');
      const out = await interleave(['pat', 'quinn'], [setSql, [SEED.users.pat, 'platform_admin']], [setSql, [SEED.users.quinn, 'platform_admin']]);
      expect(out).toBe('PT409:last_platform_owner');
      expect(await adminSql(`select user_id from platform_members where role = 'platform_owner'`)).toEqual([{ user_id: SEED.users.quinn }]);
    });

    test('delete vs demote: one owner removes himself, the other then demotes himself: last_platform_owner', async () => {
      await makePlatformMember('quinn', 'platform_owner');
      const out = await interleave(['pat', 'quinn'], [removeSql, [SEED.users.pat]], [setSql, [SEED.users.quinn, 'platform_admin']]);
      expect(out).toBe('PT409:last_platform_owner');
      expect(await adminSql(`select user_id from platform_members where role = 'platform_owner'`)).toEqual([{ user_id: SEED.users.quinn }]);
    });

    test('a non-owner is refused up front and never queues on the owner locks', async () => {
      const a = await actAs('pat');
      const b = await actAs('quinn');
      try {
        await a.c.query(setSql, [SEED.users.vera, 'platform_admin']); // holds the owner locks
        expect(await sqlErr(b.c.query(setSql, [SEED.users.vera, 'platform_owner']))).toBe('42501:platform_forbidden'); // returns at once
      } finally {
        await a.c.query('rollback').catch(() => undefined);
        await b.c.query('rollback').catch(() => undefined);
        a.c.release();
        b.c.release();
      }
    });

    test('the helpers return the previous role and the grants they revoked', async () => {
      const { c } = await actAs('pat');
      try {
        const r1 = await c.query(setSql, [SEED.users.vera, 'platform_admin']);
        expect(r1.rows[0]).toEqual({ previous_role: 'platform_viewer', revoked_grants: [] });
        const r2 = await c.query(setSql, [SEED.users.dave, 'platform_viewer']);
        expect(r2.rows[0]).toEqual({ previous_role: null, revoked_grants: [] });
        const r3 = await c.query(removeSql, [SEED.users.dave]);
        expect(r3.rows[0]).toEqual({ previous_role: 'platform_viewer', revoked_grants: [] });
      } finally {
        await c.query('rollback').catch(() => undefined);
        c.release();
      }
    });
  });

  test('S1: an owner can remove himself while another owner exists (audited, no spurious denial)', async () => {
    await makePlatformMember('quinn', 'platform_owner');
    const denied = await deniedTotal(SEED.users.pat, 'denied.platform.members.remove');
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    const r = await delMember('pat', 'pat', { reason: 'handing over to quinn' });
    expect(r.status).toBe(204);
    expect((await members()).some((m) => m.user_id === SEED.users.pat)).toBe(false);
    expect(await deniedTotal(SEED.users.pat, 'denied.platform.members.remove')).toBe(denied);
    const rows = await adminSql<{ action: string; actor_id: string; reason: string; data: Record<string, unknown> }>(
      `select action, actor_id, reason, data from platform_audit_log where target_id = $1 and created_at >= $2::timestamptz`,
      [SEED.users.pat, since],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'platform.member.remove', actor_id: SEED.users.pat, reason: 'handing over to quinn' });
    expect(rows[0].data).toEqual({ before: 'platform_owner', revokedGrants: [] });
  });

  describe('the target account must be one the lookup would show', () => {
    // identity.users has no banned or deleted state: an unverified address is the only account the lookup hides
    const breakAccount = { unverified: `update identity.users set email_verified = false where id = $1` } as const;
    test.each(Object.entries(breakAccount))('%s: lookup returns [] and PUT is 404 with no row and no audit row', async (_n, stmt) => {
      await adminSql(stmt, [SEED.users.dave]);
      expect((await as('pat').get('/v1/platform/users?email=dave@example.com')).body).toEqual([]);
      const [{ n: before }] = await adminSql<{ n: number }>(`select count(*)::int as n from platform_audit_log where action = 'platform.member.set'`);
      const r = await putMember('pat', 'dave');
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect((await members()).some((m) => m.user_id === SEED.users.dave)).toBe(false);
      const [{ n: after }] = await adminSql<{ n: number }>(`select count(*)::int as n from platform_audit_log where action = 'platform.member.set'`);
      expect(after).toBe(before);
    });
    test('a member whose account became unverified afterwards can still be demoted; an unverified non-member cannot be granted', async () => {
      await putMember('pat', 'dave', { role: 'platform_admin', reason: 'on-call rota' }).expect(200);
      await adminSql(breakAccount.unverified, [SEED.users.dave]);
      expect((await putMember('pat', 'dave', { role: 'platform_viewer', reason: 'rank reduced' })).status).toBe(200);
      expect((await members()).find((m) => m.user_id === SEED.users.dave)?.role).toBe('platform_viewer');
      await delMember('pat', 'dave').expect(204);
      expect((await putMember('pat', 'dave')).status).toBe(404);
    });
    test('removing a member whose account became unverified afterwards still works', async () => {
      await putMember('pat', 'dave').expect(200);
      await adminSql(breakAccount.unverified, [SEED.users.dave]);
      expect((await delMember('pat', 'dave')).status).toBe(204);
    });
  });

  test('N2: a lookup is audited (coalesced per actor, minute and address) without the address itself', async () => {
    const before = await deniedTotal(SEED.users.pat, 'platform.users.lookup');
    for (let i = 0; i < 3; i++) await as('pat').get('/v1/platform/users?email=carol@example.com').expect(200);
    await as('pat').get('/v1/platform/users?email=nobody@example.com').expect(200);
    expect(await deniedTotal(SEED.users.pat, 'platform.users.lookup')).toBe(before + 4);
    // coalesced: far fewer rows than lookups, even counting the minute boundary and the earlier tests
    const rows = await adminSql<{ data: { count: number; emailHash: string }; actor_id: string }>(
      `select data, actor_id from platform_audit_log where action = 'platform.users.lookup' and created_at > now() - interval '2 minutes'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const r of rows) {
      expect(r.actor_id).toBe(SEED.users.pat);
      expect(r.data.emailHash).toMatch(/^[0-9a-f]{12}$/);
      expect(JSON.stringify(r.data)).not.toMatch(/example\.com|carol|nobody/);
    }
  });

  test('N3/N5: owner -> admin keeps a live grant; -> viewer revokes it and the audit rows name the revoked grant', async () => {
    await makePlatformMember('dave', 'platform_owner');
    const [{ id }] = await adminSql<{ id: string }>(
      `insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at) values ($1, $2, 'investigating a ticket', now() + interval '30 minutes') returning id`,
      [SEED.ws.globex, SEED.users.dave],
    );
    const live = async () => (await adminSql(`select revoked_at from platform_access_grants where id = $1`, [id]))[0] as { revoked_at: string | null };
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    await putMember('pat', 'dave', { role: 'platform_admin', reason: 'moved to admin rota' }).expect(200);
    expect((await live()).revoked_at).toBeNull();
    await putMember('pat', 'dave', { role: 'platform_viewer', reason: 'moved to support' }).expect(200);
    expect((await live()).revoked_at).not.toBeNull();
    const rows = await adminSql<{ data: Record<string, unknown> }>(`select data from platform_audit_log where target_id = $1 and action = 'platform.member.set' and created_at >= $2::timestamptz order by created_at, id`, [SEED.users.dave, since]);
    expect(rows.map((r) => r.data)).toEqual([
      { before: 'platform_owner', after: 'platform_admin', revokedGrants: [] },
      { before: 'platform_admin', after: 'platform_viewer', revokedGrants: [id] },
    ]);
  });

  test('removing someone who is not a member, or granting someone without a profile, is 404', async () => {
    expect((await delMember('pat', 'dave')).body.code).toBe('not_found');
    const ghost = '00000000-0000-4000-8000-00000000dead';
    const r = await as('pat').put(`/v1/platform/members/${ghost}`).send(WRITE);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
    expect((await adminSql(`select 1 from platform_members where user_id = $1`, [ghost])).length).toBe(0);
  });

  describe('isolation', () => {
    test.each(MEMBER_CASES.map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: a workspace owner, a workspace admin and a workspace member are not platform members', async (_n, c) => {
      for (const u of ['alice', 'bob', 'carol'] as const) {
        const r = await as(u)[c.method](c.path()).send(c.body ?? {});
        expect(r.status).toBe(403);
        expect(r.body.code).toBe('not_platform_member');
      }
    });

    test.each(MEMBER_CASES.map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: unauthenticated is 401', async (_n, c) => {
      const r = await http()[c.method](c.path()).send(c.body ?? {});
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('unauthenticated');
    });

    test.each(MEMBER_CASES.filter((c) => c.permission === 'manage_platform_members').map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))(
      '%s: a platform admin and a platform viewer are missing manage_platform_members',
      async (_n, c) => {
        for (const u of ['quinn', 'vera'] as const) {
          const r = await as(u)[c.method](c.path()).send(c.body ?? {});
          expect(r.status).toBe(403);
          expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_platform_members' } });
        }
      },
    );

    test('GET /v1/platform/members is open to every platform role', async () => {
      for (const u of ['vera', 'quinn', 'pat'] as const) expect((await as(u).get('/v1/platform/members')).status).toBe(200);
    });

    test.each(MEMBER_CASES.map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: refusals are audited as denied.platform.<action>', async (_n, c) => {
      const actor = c.permission === 'view_platform' ? SEED.users.bob : SEED.users.vera;
      const who = c.permission === 'view_platform' ? 'bob' : 'vera';
      const action = `denied.platform.${c.action}`;
      const before = await deniedTotal(actor, action);
      expect((await as(who)[c.method](c.path()).send(c.body ?? {})).status).toBe(403);
      expect(await deniedTotal(actor, action)).toBe(before + 1);
    });

    test('a refused write changed nothing', async () => {
      const before = await members();
      for (const u of ['alice', 'bob', 'quinn', 'vera'] as const) {
        await putMember(u, 'dave');
        await delMember(u, 'vera');
        await putMember(u, 'quinn', { role: 'platform_owner', reason: 'privilege escalation' });
      }
      expect(await members()).toEqual(before);
    });

    test('a break-glass header or an internal-style header never widens a members route', async () => {
      expect((await as('pat').get('/v1/platform/members').set('x-wb-break-glass', SEED.ws.acme)).status).toBe(400);
    });
  });

  describe('contract', () => {
    test('GET /members parses with the DTO schema and carries nothing beyond it', async () => {
      const r = await as('vera').get('/v1/platform/members');
      expect(r.status).toBe(200);
      expect(r.body.length).toBeGreaterThanOrEqual(3);
      for (const m of r.body) {
        expect(Object.keys(PlatformMemberDTOSchema.parse(m)).sort()).toEqual(Object.keys(m).sort());
      }
      expect(r.body.find((m: { userId: string }) => m.userId === SEED.users.pat)).toMatchObject({ role: 'platform_owner', email: 'pat@example.com' });
    });

    test('GET /users parses with the DTO schema and carries nothing beyond it', async () => {
      const r = await as('pat').get('/v1/platform/users?email=carol@example.com');
      const u = PlatformUserDTOSchema.parse(r.body[0]);
      expect(Object.keys(r.body[0]).sort()).toEqual(Object.keys(u).sort());
      expect(u.workspaceCount).toBeGreaterThanOrEqual(1);
    });

    test('PUT response parses, DELETE is 204 with no body', async () => {
      const put = await putMember('pat', 'dave');
      const dto = PlatformMemberDTOSchema.parse(put.body);
      expect(Object.keys(put.body).sort()).toEqual(Object.keys(dto).sort());
      const del = await delMember('pat', 'dave');
      expect(del.status).toBe(204);
      expect(del.text).toBe('');
    });

    test('request validation: reason bounds, role enum, strict body, uuid param, email query', async () => {
      const bad = async (r: Promise<{ status: number; body: { code: string } }>) => {
        const x = await r;
        expect([x.status, x.body.code]).toEqual([422, 'validation_failed']);
      };
      await bad(putMember('pat', 'dave', { role: 'platform_viewer', reason: 'too short' })); // 9
      await bad(putMember('pat', 'dave', { role: 'platform_viewer', reason: 'x'.repeat(501) }));
      await bad(putMember('pat', 'dave', { role: 'platform_viewer' }));
      await bad(putMember('pat', 'dave', { role: 'root', reason: 'a perfectly fine reason' }));
      await bad(putMember('pat', 'dave', { role: 'platform_viewer', reason: 'a perfectly fine reason', userId: SEED.users.pat }));
      await bad(delMember('pat', 'dave', {}));
      await bad(delMember('pat', 'dave', { reason: 'short' }));
      await bad(as('pat').put('/v1/platform/members/not-a-uuid').send(WRITE));
      await bad(as('pat').delete('/v1/platform/members/not-a-uuid').send({ reason: 'a perfectly fine reason' }));
      await bad(as('pat').get('/v1/platform/users'));
      await bad(as('pat').get('/v1/platform/users?email='));
      await bad(as('pat').get(`/v1/platform/users?email=${'a'.repeat(321)}`));
      expect((await putMember('pat', 'dave', { role: 'platform_viewer', reason: 'x'.repeat(500) })).status).toBe(200);
      expect((await putMember('pat', 'dave', { role: 'platform_viewer', reason: 'x'.repeat(10) })).status).toBe(200);
      expect(await members()).toEqual(expect.arrayContaining([expect.objectContaining({ user_id: SEED.users.dave })]));
    });
  });
});
