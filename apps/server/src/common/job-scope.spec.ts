import { AccessService } from '../modules/access/access.service';
import { runInJobScope, runWithRequestContext, tryGetRequestContext } from './request-context';

// runInJobScope: a background phase gets its own request scope, so the per-request access cache works across the phase.

const actor = { kind: 'inflow' as const, userId: null, roles: [], attributes: {} };
const ctx = { workspaceId: 'w1', actor, requestId: 'r' };

function service() {
  const svc = new AccessService({ withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) } as never, {} as never);
  const compute = jest.fn().mockResolvedValue({ table: 'ok' });
  (svc as unknown as { computeAccess: jest.Mock }).computeAccess = compute;
  return { svc, compute };
}

describe('[engine] runInJobScope', () => {
  test('two effectiveAccess calls in one scope compute once', async () => {
    const { svc, compute } = service();
    await runInJobScope('w1', async () => {
      await svc.effectiveAccess(ctx, 't1');
      await svc.effectiveAccess(ctx, 't1');
    });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  test('outside any scope there is no cache (every call computes)', async () => {
    const { svc, compute } = service();
    await svc.effectiveAccess(ctx, 't1');
    await svc.effectiveAccess(ctx, 't1');
    expect(compute).toHaveBeenCalledTimes(2);
  });

  test('two phases get different request ids and their own caches', async () => {
    const { svc, compute } = service();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      await runInJobScope('w1', async () => {
        ids.push(tryGetRequestContext()!.requestId);
        await svc.effectiveAccess(ctx, 't1');
      });
    }
    expect(ids[0]).not.toBe(ids[1]);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  test('an outer scope of the same workspace is reused, not replaced', async () => {
    const { svc, compute } = service();
    const outer = { requestId: 'outer', actor: null, workspaceId: 'w1' };
    await runWithRequestContext(outer, () =>
      runInJobScope('w1', async () => {
        expect(tryGetRequestContext()).toBe(outer);
        await svc.effectiveAccess(ctx, 't1');
      }),
    );
    await runWithRequestContext(outer, () => svc.effectiveAccess(ctx, 't1'));
    expect(compute).toHaveBeenCalledTimes(1); // the outer scope's cache served the second call
  });

  test("another workspace's outer scope is not shared", async () => {
    const outer = { requestId: 'outer', actor: null, workspaceId: 'w2' };
    await runWithRequestContext(outer, () =>
      runInJobScope('w1', async () => {
        expect(tryGetRequestContext()).not.toBe(outer);
        expect(tryGetRequestContext()!.workspaceId).toBe('w1');
      }),
    );
  });
});
