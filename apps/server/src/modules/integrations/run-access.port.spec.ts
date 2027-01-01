import type { TenantContext } from '../../common/request-context';
import { RunReadAccessBinding, type RunReadAccess } from './run-access.port';

const ctx = { workspaceId: 'w' } as TenantContext;
const fake = (answer: boolean): RunReadAccess & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, canRead: async (_c, id) => (calls.push(id), answer) };
};

describe('[integrations] RunReadAccessBinding', () => {
  test('fails closed ("not bound") before bind and delegates to the implementation after', async () => {
    const impl = fake(true);
    const b = new RunReadAccessBinding();
    expect(b.isBound()).toBe(false);
    await expect(b.canRead(ctx, 'r1')).rejects.toThrow(/not bound/);
    b.bind(impl);
    expect(b.isBound()).toBe(true);
    expect(await b.canRead(ctx, 'r2')).toBe(true);
    expect(impl.calls).toEqual(['r2']);
  });

  test('a second bind throws "already bound" and keeps the first implementation', async () => {
    const first = fake(true);
    const b = new RunReadAccessBinding();
    b.bind(first);
    expect(() => b.bind(fake(false))).toThrow(/already bound/);
    expect(await b.canRead(ctx, 'r')).toBe(true);
    expect(first.calls).toEqual(['r']);
  });
});
