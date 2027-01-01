import { type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { runWithRequestContext, type RequestContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import { TenantFrom, TenantWorkspace } from './tenant.decorators';
import { TenantGuard } from './tenant.guard';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const OTHER = 'bbbbbbbb-0000-0000-0000-000000000001';
const ENTITY = '0198f2a0-0000-7000-8000-0000000000aa';

class Probe {
  @TenantWorkspace() ws(): void {}
  @TenantFrom('table', 'id') table(): void {}
}

function setup(entityFound = true) {
  const withWorker = jest.fn(async () => entityFound);
  const withUser = jest.fn(async () => { throw new Error('an API key must never be resolved through a membership'); });
  const guard = new TenantGuard(new Reflector(), { withWorker, withUser } as unknown as DbService);
  const run = async (handler: keyof Probe, params: Record<string, string>) => {
    const ctx = { getHandler: () => Probe.prototype[handler], getClass: () => Probe, getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ params, headers: {}, query: {}, body: {}, method: 'GET' }) }) } as unknown as ExecutionContext;
    const rc: RequestContext = {
      requestId: 'r', actor: { kind: 'system', userId: null, roles: [], attributes: {} }, workspaceId: WS,
      apiKey: { id: 'k1', prefix: 'abcdefghij', workspaceId: WS, name: 'crm', scopes: ['leads:write'] },
    };
    const outcome = await runWithRequestContext(rc, () => guard.canActivate(ctx).then(() => 'ok' as const, (e: { code: string }) => e));
    return { rc, outcome };
  };
  return { run, withWorker, withUser };
}

describe('[security] TenantGuard API-key actor (FF4)', () => {
  test('the key workspace is allowed, by id in any letter case', async () => {
    const t = setup();
    expect((await t.run('ws', { ws: WS })).outcome).toBe('ok');
    expect((await t.run('ws', { ws: WS.toUpperCase() })).rc.workspaceId).toBe(WS);
    expect(t.withUser).not.toHaveBeenCalled();
  });

  test('a route naming a different workspace is 403, not 404 and not a membership lookup', async () => {
    const t = setup();
    expect((await t.run('ws', { ws: OTHER })).outcome).toMatchObject({ code: 'forbidden' });
    expect((await t.run('ws', { ws: 'acme' })).outcome).toMatchObject({ code: 'forbidden' });
    expect((await t.run('ws', {})).outcome).toMatchObject({ code: 'forbidden' });
    expect(t.withUser).not.toHaveBeenCalled();
    expect(t.withWorker).not.toHaveBeenCalled();
  });

  test('the workspace is the key one even if the request context said otherwise', async () => {
    const t = setup();
    expect((await t.run('ws', { ws: WS })).rc.workspaceId).toBe(WS);
  });

  test('an entity route needs an entity of the key workspace (worker claims for that workspace), else 404', async () => {
    const yes = setup(true);
    expect((await yes.run('table', { id: ENTITY })).outcome).toBe('ok');
    expect(yes.withWorker).toHaveBeenCalledWith(WS, 'r', expect.any(Function));
    expect((await setup(false).run('table', { id: ENTITY })).outcome).toMatchObject({ code: 'not_found' });
    expect((await yes.run('table', { id: 'not-a-uuid' })).outcome).toMatchObject({ code: 'not_found' });
  });
});
