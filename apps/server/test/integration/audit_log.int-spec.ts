import { randomUUID } from 'node:crypto';
import { Controller, type ExecutionContext, Module, Post } from '@nestjs/common';
import type { AuditEntryDTO } from '@wb/types';
import { defer, lastValueFrom } from 'rxjs';
import { PlatformError } from '../../src/common/errors';
import { type Actor, runWithRequestContext, type TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { AuditDenied, AuditDeniedInterceptor } from '../../src/modules/workspace/audit-denied.interceptor';
import { AuditService } from '../../src/modules/workspace/audit.service';
import { RequirePermission } from '../../src/modules/workspace/require-permission';
import { WorkspaceModule } from '../../src/modules/workspace/workspace.module';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const WS_A = SEED.ws.acme;
const RID = `audit-int-${randomUUID()}`; // request-id prefix of every acme row this file writes (cleaned up in afterAll)
const actorOf = (user: keyof typeof SEED.users, roles: string[]): Actor => ({ kind: 'user', userId: SEED.users[user], roles, attributes: {} });

class DeniedFixture {
  @AuditDenied('member.update')
  update(): void {}
}

/** End-to-end probe: the global AuditDeniedInterceptor must wrap the route-level @RequirePermission interceptor. */
@Controller('v1/test-audit-denied')
class DeniedProbeController {
  @Post(':ws/probe')
  @TenantWorkspace()
  @AuditDenied('member.update')
  @RequirePermission('manage_members')
  probe(): { ok: true } {
    return { ok: true };
  }
}

@Module({ imports: [WorkspaceModule], controllers: [DeniedProbeController] })
class DeniedProbeModule {}

describe('[tenancy] audit log', () => {
  let t: TestApp;
  let db: DbService;
  let audit: AuditService;
  const ctxAlice: TenantContext = { workspaceId: WS_A, actor: actorOf('alice', ['owner']), requestId: `${RID}-alice` };

  beforeAll(async () => {
    t = await createTestApp({ imports: [DeniedProbeModule] });
    db = t.app.get(DbService);
    audit = t.app.get(AuditService);
  });
  afterAll(async () => {
    await adminSql(`delete from public.audit_log where request_id like $1`, [`${RID}%`]);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('write happens in the caller transaction: a rollback leaves no entry', async () => {
    await expect(
      db.withTenant(ctxAlice, async (tx) => {
        await audit.write(tx, ctxAlice, { action: 'test.x', targetType: 't', targetId: '1' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await adminSql(`select 1 from audit_log where action='test.x'`)).toHaveLength(0);
  });

  test('write stores actor, request id, target and scrubbed data', async () => {
    await db.withTenant(ctxAlice, (tx) =>
      audit.write(tx, ctxAlice, { action: 'test.write', targetType: 'thing', targetId: 'abc', data: { name: 'n', token: 't', inner: [{ secret_id: 's', k: 1 }] } }),
    );
    expect(
      await adminSql(`select workspace_id, actor_id, target_type, target_id, data, request_id from audit_log where action='test.write' and request_id=$1`, [ctxAlice.requestId]),
    ).toEqual([{ workspace_id: WS_A, actor_id: SEED.users.alice, target_type: 'thing', target_id: 'abc', data: { name: 'n', inner: [{ k: 1 }] }, request_id: ctxAlice.requestId }]);
  });

  test('GET audit needs view_audit', async () => {
    const denied = await as('carol').get('/v1/workspaces/acme/audit');
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'view_audit' } });
    expect((await as('bob').get('/v1/workspaces/acme/audit')).status).toBe(200);
  });

  test('a custom role holding view_audit grants it; cross-tenant is not_found', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/audit`)).body.code).toBe('missing_permission');
    await adminSql(`insert into workspace_roles (workspace_id, key, name, permissions) values ($1, 'auditor', 'Auditor', '{view_audit}')`, [ws.id]);
    await adminSql(`update workspace_members set role_keys = '{auditor}' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.carol]);
    expect((await as('carol').get(`/v1/workspaces/${ws.id}/audit`)).status).toBe(200);
    const foreign = await as('zed').get(`/v1/workspaces/${ws.id}/audit`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('not_found');
  });

  describe('listing', () => {
    let ws: string;
    // t0 < t1 < … ; e3 and e4 share a timestamp (the id breaks the tie)
    const rows = [
      { id: '01900000-0000-7000-8000-000000000001', at: '2026-09-01T10:00:00.000001Z', action: 'member.join', actor: 'alice', target: 'u1' },
      { id: '01900000-0000-7000-8000-000000000002', at: '2026-09-01T10:00:01Z', action: 'role.upsert', actor: 'bob', target: 'clerk' },
      { id: '01900000-0000-7000-8000-000000000003', at: '2026-09-01T10:00:02Z', action: 'member.update', actor: 'bob', target: 'u1' },
      { id: '01900000-0000-7000-8000-000000000004', at: '2026-09-01T10:00:02Z', action: 'member.remove', actor: 'alice', target: 'u2' },
      { id: '01900000-0000-7000-8000-000000000005', at: '2026-09-01T10:00:03.5Z', action: 'member', actor: 'alice', target: 'u3' },
      { id: '01900000-0000-7000-8000-000000000006', at: '2026-09-01T10:00:04Z', action: 'membership.x', actor: 'bob', target: 'u1' },
    ] as const;
    const idsNewestFirst = ['6', '5', '4', '3', '2', '1'].map((n) => `01900000-0000-7000-8000-00000000000${n}`);
    const get = (q: string) => as('alice').get(`/v1/workspaces/${ws}/audit${q}`);

    beforeAll(async () => {
      ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
      for (const r of rows) {
        await adminSql(
          `insert into audit_log (workspace_id, id, actor_id, action, target_type, target_id, data, request_id, created_at)
           values ($1, $2, $3, $4, 'member', $5, '{"n":1}', 'seeded', $6)`,
          [ws, r.id, SEED.users[r.actor], r.action, r.target, r.at],
        );
      }
    });

    test('newest first on (created_at, id), default limit, DTO shape', async () => {
      const r = await get('');
      expect(r.status).toBe(200);
      expect(r.body.items.map((e: AuditEntryDTO) => e.id)).toEqual(idsNewestFirst);
      expect(r.body.nextCursor).toBeNull();
      expect(r.body.items[5]).toEqual({
        id: rows[0].id,
        actorId: SEED.users.alice,
        action: 'member.join',
        targetType: 'member',
        targetId: 'u1',
        data: { n: 1 },
        requestId: 'seeded',
        createdAt: '2026-09-01T10:00:00.000001Z',
      });
    });

    test('newest first, filters by action prefix, actor and target, pages by cursor', async () => {
      const r = await get('?action=member.&limit=2');
      expect(r.body.items.every((e: AuditEntryDTO) => e.action.startsWith('member.'))).toBe(true);
      expect(r.body.items[0].createdAt >= r.body.items[1].createdAt).toBe(true);
      const next = await get(`?action=member.&limit=2&before=${r.body.nextCursor}`);
      expect(next.body.items.map((e: AuditEntryDTO) => e.id)).not.toContain(r.body.items[0].id);
      // prefix "member." excludes "member" and "membership.x"; the two pages walk it exactly once
      expect([...r.body.items, ...next.body.items].map((e: AuditEntryDTO) => e.id)).toEqual([idsNewestFirst[2], idsNewestFirst[3], idsNewestFirst[5]]);
      expect(next.body.nextCursor).toBeNull();
    });

    test('a cursor between rows with the same created_at splits them by id', async () => {
      const first = await get('?limit=3');
      expect(first.body.items.map((e: AuditEntryDTO) => e.id)).toEqual(idsNewestFirst.slice(0, 3));
      const second = await get(`?limit=3&before=${first.body.nextCursor}`);
      expect(second.body.items.map((e: AuditEntryDTO) => e.id)).toEqual(idsNewestFirst.slice(3));
      expect(second.body.nextCursor).toBeNull();
    });

    test('action without a trailing dot is exact; actor and target filters', async () => {
      expect((await get('?action=member')).body.items.map((e: AuditEntryDTO) => e.id)).toEqual([rows[4].id]);
      expect((await get('?action=%25.')).body.items).toEqual([]); // LIKE wildcards are literal
      expect((await get(`?actor=${SEED.users.bob}`)).body.items.map((e: AuditEntryDTO) => e.id)).toEqual([rows[5].id, rows[2].id, rows[1].id]);
      expect((await get('?target=u1')).body.items.map((e: AuditEntryDTO) => e.id)).toEqual([rows[5].id, rows[2].id, rows[0].id]);
      expect((await get(`?target=u1&actor=${SEED.users.bob}&action=member.`)).body.items.map((e: AuditEntryDTO) => e.id)).toEqual([rows[2].id]);
      expect((await get('?actor=not-a-uuid')).body.items).toEqual([]);
    });

    test('bad cursor → invalid_cursor; limit over 200 or unknown params → validation_failed', async () => {
      const bad = await get('?before=garbage');
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('invalid_cursor');
      expect((await get('?limit=201')).body.code).toBe('validation_failed');
      expect((await get('?limit=0')).body.code).toBe('validation_failed');
      expect((await get('?foo=1')).body.code).toBe('validation_failed');
      expect((await get('?limit=200')).status).toBe(200);
    });
  });

  describe('denied operations', () => {
    test('@AuditDenied writes denied.<action> {code} in a fresh transaction after the handler transaction rolled back', async () => {
      const interceptor = t.app.get(AuditDeniedInterceptor);
      const requestId = `${RID}-denied`;
      const carol = actorOf('carol', ['member']);
      const ctx: TenantContext = { workspaceId: WS_A, actor: carol, requestId };
      const exec = { getHandler: () => DeniedFixture.prototype.update, getClass: () => DeniedFixture } as unknown as ExecutionContext;
      const handler = {
        handle: () =>
          defer(() =>
            db.withTenant(ctx, async (tx) => {
              await audit.write(tx, ctx, { action: 'member.update', targetType: 'member', targetId: SEED.users.dave });
              throw new PlatformError('missing_permission', 'nope', { permission: 'manage_members' });
            }),
          ),
      };
      await expect(
        runWithRequestContext({ requestId, actor: carol, workspaceId: WS_A }, () => lastValueFrom(interceptor.intercept(exec, handler))),
      ).rejects.toMatchObject({ code: 'missing_permission' });
      expect(
        await adminSql(`select action, actor_id, target_type, target_id, data from audit_log where request_id = $1`, [requestId]),
      ).toEqual([{ action: 'denied.member.update', actor_id: SEED.users.carol, target_type: 'member', target_id: null, data: { code: 'missing_permission' } }]);
    });

    test('over HTTP, a @RequirePermission refusal on an @AuditDenied route is audited (interceptor order)', async () => {
      const deniedRid = `${RID}-probe-carol`;
      const r = await as('carol').post(`/v1/test-audit-denied/${WS_A}/probe`).set('x-request-id', deniedRid);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_members' } });
      expect(await adminSql(`select action, actor_id, data from audit_log where request_id = $1`, [deniedRid])).toEqual([
        { action: 'denied.member.update', actor_id: SEED.users.carol, data: { code: 'missing_permission' } },
      ]);
      const okRid = `${RID}-probe-bob`;
      expect((await as('bob').post(`/v1/test-audit-denied/${WS_A}/probe`).set('x-request-id', okRid)).status).toBe(201);
      expect(await adminSql(`select 1 from audit_log where request_id = $1`, [okRid])).toHaveLength(0);
    });

    test('a refused privileged operation writes denied.<action> after the rollback', async () => {
      const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
      await as('carol').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.dave}`).send({ roleKeys: [] });
      expect(await adminSql(`select action, data->>'code' as code from audit_log where workspace_id=$1 and action like 'denied.%'`, [ws.id])).toEqual([
        { action: 'denied.member.update', code: 'missing_permission' },
      ]);
    });
  });
});
