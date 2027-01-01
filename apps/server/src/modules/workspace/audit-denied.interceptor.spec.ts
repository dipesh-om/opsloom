import { type CallHandler, type ExecutionContext, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { PlatformError } from '../../common/errors';
import { type RequestContext, runWithRequestContext, type TenantContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import { AuditDenied, AuditDeniedInterceptor, deniedTargetType } from './audit-denied.interceptor';
import type { AuditService } from './audit.service';

class Fixture {
  @AuditDenied('member.update')
  audited(): void {}

  plain(): void {}
}

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const actor = { kind: 'user' as const, userId: '33333333-3333-3333-3333-333333333333', roles: ['member'], attributes: {} };

function setup() {
  const writes: { ctx: TenantContext; entry: unknown; tx: unknown }[] = [];
  const txs: TenantContext[] = [];
  const db = {
    withTenant: jest.fn(async (ctx: TenantContext, fn: (tx: unknown) => Promise<unknown>) => {
      txs.push(ctx);
      return fn({ fresh: true });
    }),
  } as unknown as DbService;
  const audit = { write: jest.fn(async (tx: unknown, ctx: TenantContext, entry: unknown) => void writes.push({ tx, ctx, entry })) } as unknown as AuditService;
  const interceptor = new AuditDeniedInterceptor(new Reflector(), db, audit);
  return { interceptor, writes, txs, db };
}

const ctxFor = (method: keyof Fixture): ExecutionContext =>
  ({ getHandler: () => Fixture.prototype[method], getClass: () => Fixture }) as unknown as ExecutionContext;
const failing = (err: unknown): CallHandler => ({ handle: () => throwError(() => err) });

function run<T>(rc: RequestContext, fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext(rc, fn);
}

describe('[tenancy] @AuditDenied interceptor', () => {
  test('a PT403 from the handler writes denied.<action> {code} in a new tenant transaction and rethrows', async () => {
    const { interceptor, writes, txs } = setup();
    const err = new PlatformError('missing_permission', 'nope', { permission: 'manage_members' });
    const rc: RequestContext = { requestId: 'req-denied', actor, workspaceId: WS };
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), failing(err))))).rejects.toBe(err);
    expect(txs).toEqual([{ workspaceId: WS, actor, requestId: 'req-denied' }]);
    expect(writes).toEqual([
      {
        tx: { fresh: true },
        ctx: { workspaceId: WS, actor, requestId: 'req-denied' },
        entry: { action: 'denied.member.update', targetType: 'member', targetId: null, data: { code: 'missing_permission' } },
      },
    ]);
  });

  test('non-403 errors, successes, undecorated handlers and requests without a tenant write nothing', async () => {
    const { interceptor, writes } = setup();
    const rc: RequestContext = { requestId: 'r', actor, workspaceId: WS };
    const nf = new PlatformError('not_found');
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), failing(nf))))).rejects.toBe(nf);
    const boom = new Error('boom');
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), failing(boom))))).rejects.toBe(boom);
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), { handle: () => of(1) })))).resolves.toBe(1);
    const denied = new PlatformError('not_grantable');
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('plain'), failing(denied))))).rejects.toBe(denied);
    const noTenant: RequestContext = { requestId: 'r', actor };
    await expect(run(noTenant, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), failing(denied))))).rejects.toBe(denied);
    expect(writes).toEqual([]);
  });

  test('a failing denied write never masks the original error', async () => {
    const { interceptor, db } = setup();
    (db.withTenant as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const err = new PlatformError('not_grantable');
    const rc: RequestContext = { requestId: 'r', actor, workspaceId: WS };
    await expect(run(rc, () => lastValueFrom(interceptor.intercept(ctxFor('audited'), failing(err))))).rejects.toBe(err);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  test('the denied row target type is the action prefix', () => {
    expect(deniedTargetType('member.update')).toBe('member');
    expect(deniedTargetType('access.table')).toBe('access');
    expect(deniedTargetType('export')).toBe('export');
  });
});
