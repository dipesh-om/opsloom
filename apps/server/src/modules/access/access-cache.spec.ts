import { runWithRequestContext, type RequestContext, type TenantContext } from '../../common/request-context';
import { AccessService } from './access.service';

const WS = '00000000-0000-0000-0000-0000000000aa';
const ctxOf = (attributes: Record<string, unknown>): TenantContext => ({
  workspaceId: WS,
  requestId: 'r',
  actor: { kind: 'user', userId: 'u1', roles: ['member'], attributes },
});

function make(): { svc: AccessService; compute: jest.Mock } {
  const svc = new AccessService({ withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({}) } as never, {} as never);
  const compute = jest.fn();
  (svc as unknown as { computeAccess: jest.Mock }).computeAccess = compute;
  return { svc, compute };
}
const inRequest = <T>(fn: () => Promise<T>): Promise<T> => runWithRequestContext({ requestId: 'r', actor: null } as RequestContext, fn);

describe('[access] per-request access cache key', () => {
  test('different actor attributes do not share a cache entry', async () => {
    const { svc, compute } = make();
    compute.mockImplementation(async (_tx, actor) => ({ tableId: 't', marker: actor.attributes.region }));
    await inRequest(async () => {
      const a = await svc.effectiveAccess(ctxOf({ region: 'eu' }), 't1');
      const b = await svc.effectiveAccess(ctxOf({ region: 'us' }), 't1');
      expect([a, b]).toEqual([expect.objectContaining({ marker: 'eu' }), expect.objectContaining({ marker: 'us' })]);
    });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  test('attribute key order does not matter (nested too)', async () => {
    const { svc, compute } = make();
    compute.mockResolvedValue({ tableId: 't' });
    await inRequest(async () => {
      await svc.effectiveAccess(ctxOf({ a: 1, b: { x: 1, y: 2 } }), 't1');
      await svc.effectiveAccess(ctxOf({ b: { y: 2, x: 1 }, a: 1 }), 't1');
    });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  test('a rejection is evicted, but never a newer entry that replaced it', async () => {
    const { svc, compute } = make();
    let rejectFirst!: (e: Error) => void;
    compute.mockImplementationOnce(() => new Promise((_, rej) => (rejectFirst = rej)));
    compute.mockResolvedValue({ tableId: 'newer' });
    await inRequest(async () => {
      const rc = (await import('../../common/request-context')).getRequestContext();
      const first = svc.effectiveAccess(ctxOf({}), 't1');
      const key = [...rc.accessCache!.keys()][0];
      const newer = Promise.resolve({ tableId: 'newer' } as never);
      rc.accessCache!.set(key, newer); // replaces the pending (rejecting) promise
      rejectFirst(new Error('boom'));
      await expect(first).rejects.toThrow('boom');
      await Promise.resolve();
      expect(rc.accessCache!.get(key)).toBe(newer);
    });
  });

  test('a plain rejection is still evicted so the next call recomputes', async () => {
    const { svc, compute } = make();
    compute.mockRejectedValueOnce(new Error('nf')).mockResolvedValue({ tableId: 't' });
    await inRequest(async () => {
      await expect(svc.effectiveAccess(ctxOf({}), 't1')).rejects.toThrow('nf');
      await expect(svc.effectiveAccess(ctxOf({}), 't1')).resolves.toEqual({ tableId: 't' });
    });
    expect(compute).toHaveBeenCalledTimes(2);
  });
});
