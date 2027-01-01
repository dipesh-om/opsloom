import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtGuard } from './auth/jwt.guard';
import { PlatformGuard } from './platform/platform.guard';
import { RateLimitGuard } from './ratelimit/ratelimit.guard';
import { TenantGuard } from './tenant/tenant.guard';

// Nest 12 runs the app-wide guards on gateway handlers: `ws` skips them (the gateway authenticates in its handshake), any other
// non-http context type (a future microservice transport) is refused rather than silently let through.

const ctx = (type: string): ExecutionContext =>
  ({ getType: () => type, getHandler: () => () => undefined, getClass: () => class X {}, switchToHttp: () => { throw new Error('http context used'); } }) as unknown as ExecutionContext;

const guards: [string, { canActivate(c: ExecutionContext): Promise<boolean> }][] = [
  ['JwtGuard', new JwtGuard(new Reflector(), {} as never, {} as never, {} as never)],
  ['TenantGuard', new TenantGuard(new Reflector(), {} as never)],
  ['PlatformGuard', new PlatformGuard(new Reflector(), {} as never, {} as never)],
  ['RateLimitGuard', new RateLimitGuard(new Reflector(), {} as never, { capacity: 1, refillPerMinute: 1 })],
];

describe.each(guards)('[platform] %s context types', (_name, guard) => {
  it('lets a ws context through without touching the http request', async () => {
    await expect(guard.canActivate(ctx('ws'))).resolves.toBe(true);
  });
  it('refuses any other non-http context type', async () => {
    await expect(guard.canActivate(ctx('rpc'))).resolves.toBe(false);
  });
});
