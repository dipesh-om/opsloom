import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { runWithRequestContext, type RequestContext } from '../../../common/request-context';
import { ConfigLockInterceptor } from './config-lock.interceptor';

// The lock fails closed: a tagged route that cannot tell whether its workspace is locked is refused.
const tagged = { getHandler: () => 'h', getClass: () => 'c', getType: () => 'http' } as unknown as ExecutionContext;
const next: CallHandler = { handle: () => of('done') };
const reflector = { getAllAndOverride: () => true } as unknown as Reflector;
const actor = { kind: 'user' as const, userId: 'u', roles: [], attributes: {} };
const rc = (over: Partial<RequestContext>): RequestContext => ({ requestId: 'r', actor, workspaceId: 'w', ...over });
const dbWith = (row: { locked: boolean } | undefined) => ({ withTenantRead: async () => row }) as never;

describe('[security] config lock fails closed', () => {
  test('a tagged route with no workspace in the request is refused', async () => {
    const i = new ConfigLockInterceptor(reflector, dbWith({ locked: false }));
    await expect(runWithRequestContext(rc({ workspaceId: undefined }), () => lastValueFrom(i.intercept(tagged, next)))).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'config_locked' } });
  });

  test('a tagged route with no actor is refused', async () => {
    const i = new ConfigLockInterceptor(reflector, dbWith({ locked: false }));
    await expect(runWithRequestContext(rc({ actor: null }), () => lastValueFrom(i.intercept(tagged, next)))).rejects.toMatchObject({ details: { reason: 'config_locked' } });
  });

  test('a workspace with no row is refused', async () => {
    const i = new ConfigLockInterceptor(reflector, dbWith(undefined));
    await expect(runWithRequestContext(rc({}), () => lastValueFrom(i.intercept(tagged, next)))).rejects.toMatchObject({ details: { reason: 'config_locked' } });
  });

  test('an open workspace passes and marks the request so its write transactions re-check', async () => {
    const i = new ConfigLockInterceptor(reflector, dbWith({ locked: false }));
    const ctx = rc({});
    await expect(runWithRequestContext(ctx, () => lastValueFrom(i.intercept(tagged, next)))).resolves.toBe('done');
    expect(ctx.configWrite).toBe(true);
  });
});
