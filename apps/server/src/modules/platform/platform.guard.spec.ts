import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Pool } from 'pg';
import { runWithRequestContext, type Actor, type RequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { DdlPool, type PoolClientLike, type PoolLike } from '../../db/ddl-pool';
import { PlatformGuard } from './platform.guard';
import { PLATFORM_ROUTE_KEY, type PlatformRouteMeta } from './platform-route.decorator';

const G = '0190a000-0000-7000-8000-000000000001';
const USER = '17171717-1717-1717-1717-171717171717';
const user: Actor = { kind: 'user', userId: USER, roles: [], attributes: {} };
const systemActor: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

interface Opts {
  route?: PlatformRouteMeta['permission'] | null;
  action?: string;
  role?: string | null;
  actor?: Actor | null;
  internal?: RequestContext['internal'];
  aal?: 'aal1' | 'aal2';
  requireAal2?: boolean;
  headers?: Record<string, string>;
  failAudit?: boolean;
}

/** A real DbService over a fake pool: the guard's SQL is recorded, and `private.platform_role()` answers `role`. */
function build(o: Opts) {
  const log: { sql: string; params: readonly unknown[] }[] = [];
  const client: PoolClientLike = {
    async query(text: string, params: unknown[] = []) {
      const s = text.trim();
      log.push({ sql: s, params });
      if (o.failAudit && /platform_audit\(/.test(s)) throw new Error('audit down');
      const rows = /platform_role\(\)/.test(s) ? [{ role: o.role ?? null }] : [];
      return { rows, rowCount: rows.length, command: 'SELECT' };
    },
    release() {},
  };
  const pool: PoolLike = { connect: async () => client, end: async () => undefined };
  const ddl = new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool });
  const db = new DbService(pool as unknown as Pool, ddl);
  const reflector = new Reflector();
  const route = o.route === undefined ? 'view_platform' : o.route;
  jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key) =>
    key === PLATFORM_ROUTE_KEY && route !== null ? ({ permission: route, action: o.action ?? 'workspaces.list' } satisfies PlatformRouteMeta) : undefined,
  );
  const guard = new PlatformGuard(reflector, db, { PLATFORM_REQUIRE_AAL2: o.requireAal2 ?? false } as never);
  const ctx = { getHandler: () => () => undefined, getClass: () => class X {}, getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ headers: o.headers ?? {}, method: 'GET', route: { path: '/v1/platform/workspaces' } }) }) } as unknown as ExecutionContext;
  const rc: RequestContext = { requestId: 'req-1', actor: o.actor === undefined ? user : o.actor, internal: o.internal, jwt: { aal: o.aal ?? 'aal1' } };
  return { guard, ctx, rc, log };
}

const runGuard = async (o: Opts) => {
  const b = build(o);
  await runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx));
  return b.rc;
};
const guardWith = (o: Opts) => {
  const b = build(o);
  return runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx));
};

describe('[platform-admin] PlatformGuard (unit)', () => {
  test('a route without @PlatformRoute is not touched', async () => {
    const b = build({ route: null });
    await expect(runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx))).resolves.toBe(true);
    expect(b.log).toHaveLength(0);
  });
  test('non-user actors are refused', async () => {
    await expect(guardWith({ actor: systemActor, internal: { sub: 's', scope: 'x' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(guardWith({ actor: null })).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(guardWith({ internal: { sub: 's', scope: 'x' }, role: 'platform_owner' })).rejects.toMatchObject({ code: 'forbidden' });
  });
  test('no platform row → not_platform_member; signed_in routes pass with role null', async () => {
    await expect(guardWith({ route: 'view_platform', role: null })).rejects.toMatchObject({ code: 'not_platform_member' });
    await expect(guardWith({ route: 'signed_in', role: null })).resolves.toBe(true);
  });
  test('viewer on a manage route → missing_permission {permission}', async () =>
    expect(guardWith({ route: 'manage_platform_jobs', role: 'platform_viewer' })).rejects.toMatchObject({ code: 'missing_permission', details: { permission: 'manage_platform_jobs' } }));
  test('aal2 required when configured, except /me', async () => {
    await expect(guardWith({ route: 'view_platform', role: 'platform_owner', aal: 'aal1', requireAal2: true })).rejects.toMatchObject({ code: 'mfa_required' });
    await expect(guardWith({ route: 'signed_in', role: 'platform_owner', aal: 'aal1', requireAal2: true })).resolves.toBe(true);
    await expect(guardWith({ route: 'view_platform', role: 'platform_owner', aal: 'aal2', requireAal2: true })).resolves.toBe(true);
    await expect(guardWith({ route: 'view_platform', role: 'platform_owner', aal: 'aal1', requireAal2: false })).resolves.toBe(true);
  });
  test('x-wb-break-glass on a platform route → bad_request, before any database access', async () => {
    const b = build({ route: 'view_platform', role: 'platform_owner', headers: { 'x-wb-break-glass': G } });
    await expect(runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx))).rejects.toMatchObject({ code: 'bad_request' });
    expect(b.log).toHaveLength(0);
    await expect(guardWith({ route: 'signed_in', role: null, headers: { 'x-wb-break-glass': '' } })).rejects.toMatchObject({ code: 'bad_request' });
  });
  test('never sets workspaceId; records the role and permissions on the request context', async () => {
    const rc = await runGuard({ route: 'view_platform', role: 'platform_admin' });
    expect(rc.workspaceId).toBeUndefined();
    expect(rc.platform).toMatchObject({ role: 'platform_admin', aal: 'aal1' });
    expect(rc.platform?.permissions).toContain('request_break_glass');
    expect(rc.platform?.permissions).not.toContain('delete_workspaces');
  });
  test('the role is read from the database on every request (no cache)', async () => {
    const b = build({ route: 'view_platform', role: 'platform_viewer' });
    await runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx));
    await runWithRequestContext({ ...b.rc }, () => b.guard.canActivate(b.ctx));
    expect(b.log.filter((l) => /platform_role\(\)/.test(l.sql))).toHaveLength(2);
  });
  test('refusals write the denied audit row themselves, coalesced per minute, with the route action', async () => {
    const b = build({ route: 'manage_platform_jobs', role: 'platform_viewer', action: 'jobs.retry' });
    await expect(runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx))).rejects.toMatchObject({ code: 'missing_permission' });
    const audit = b.log.find((l) => /private\.platform_audit\(/.test(l.sql));
    expect(audit).toBeDefined();
    expect(audit!.params).toContain('denied.platform.jobs.retry');
    expect(audit!.params).toContain(new Date().toISOString().slice(0, 16));
  });
  test('a non-member denial is coalesced per hour, every other denial per minute', async () => {
    const hour = build({ route: 'view_platform', role: null });
    await expect(runWithRequestContext(hour.rc, () => hour.guard.canActivate(hour.ctx))).rejects.toMatchObject({ code: 'not_platform_member' });
    const a = hour.log.find((l) => /private\.platform_audit\(/.test(l.sql))!;
    expect(a.params).toContain(new Date().toISOString().slice(0, 13));
    expect(a.params).not.toContain(new Date().toISOString().slice(0, 16));
    const mfa = build({ route: 'view_platform', role: 'platform_viewer', requireAal2: true });
    await expect(runWithRequestContext(mfa.rc, () => mfa.guard.canActivate(mfa.ctx))).rejects.toMatchObject({ code: 'mfa_required' });
    expect(mfa.log.find((l) => /private\.platform_audit\(/.test(l.sql))!.params).toContain(new Date().toISOString().slice(0, 16));
  });
  test('a failing audit write never turns a refusal into a pass or a 500', async () => {
    await expect(guardWith({ route: 'view_platform', role: null, failAudit: true })).rejects.toMatchObject({ code: 'not_platform_member' });
  });
  test('allowed requests write no denied row', async () => {
    const b = build({ route: 'view_platform', role: 'platform_viewer' });
    await runWithRequestContext(b.rc, () => b.guard.canActivate(b.ctx));
    expect(b.log.some((l) => /platform_audit\(/.test(l.sql))).toBe(false);
  });
});
