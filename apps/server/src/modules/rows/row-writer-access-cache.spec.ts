import type { TenantContext } from '../../common/request-context';
import { RowWriter } from './row-writer';

const mk = (workspaceId: string, roles: string[], attributes: Record<string, unknown> = {}): TenantContext => ({
  workspaceId,
  requestId: 'r',
  actor: { kind: 'user', userId: 'u1', roles, attributes },
});

describe('[rows] RowWriter per-transaction access cache', () => {
  const setup = () => {
    const effectiveAccess = jest.fn(async () => ({ tableId: 't', actions: [] }));
    const writer = new RowWriter(null as never, { effectiveAccess } as never, null as never, null as never, null as never, null as never);
    const resolve = (tx: object, ctx: TenantContext) =>
      (writer as unknown as { resolveAccessFor: (tx: object, t: string, a: unknown, c: TenantContext) => Promise<unknown> }).resolveAccessFor(tx, 'T1', ctx.actor, ctx);
    return { effectiveAccess, resolve };
  };

  test('same tx and same ctx reuses the decision', async () => {
    const { effectiveAccess, resolve } = setup();
    const tx = {};
    await resolve(tx, mk('w1', ['member']));
    await resolve(tx, mk('w1', ['member']));
    expect(effectiveAccess).toHaveBeenCalledTimes(1);
  });

  test('switching roles within one tx does not reuse a cached decision', async () => {
    const { effectiveAccess, resolve } = setup();
    const tx = {};
    await resolve(tx, mk('w1', ['member']));
    await resolve(tx, mk('w1', ['admin']));
    expect(effectiveAccess).toHaveBeenCalledTimes(2);
  });

  test('switching workspace within one tx does not reuse a cached decision', async () => {
    const { effectiveAccess, resolve } = setup();
    const tx = {};
    await resolve(tx, mk('w1', ['member']));
    await resolve(tx, mk('w2', ['member']));
    expect(effectiveAccess).toHaveBeenCalledTimes(2);
  });

  test('switching attributes within one tx does not reuse a cached decision', async () => {
    const { effectiveAccess, resolve } = setup();
    const tx = {};
    await resolve(tx, mk('w1', ['member'], { r: 1 }));
    await resolve(tx, mk('w1', ['member'], { r: 2 }));
    expect(effectiveAccess).toHaveBeenCalledTimes(2);
  });
});
