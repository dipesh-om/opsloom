import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { NativeOperationBinding, type NativeOperation, type NativeOperationResolver, type NativePack } from './native-operation.port';

const tx = {} as Transaction<DB>;
const pack: NativePack = { provider: 'razorpay', environment: 'test', baseUrl: 'https://api.razorpay.test/v1' };
const op = { provider: 'razorpay', key: 'create_link' } as NativeOperation;

const fake = (bound: boolean): NativeOperationResolver & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    isBound: () => bound,
    packOf: async (_tx, _ws, id) => (calls.push(`packOf:${id}`), pack),
    resolve: (_p, key) => (calls.push(`resolve:${key}`), op),
  };
};

describe('[integrations] NativeOperationBinding', () => {
  test('before bind: not bound, packOf and resolve are null', async () => {
    const b = new NativeOperationBinding();
    expect(b.isBound()).toBe(false);
    expect(await b.packOf(tx, 'w', 'c')).toBeNull();
    expect(b.resolve(pack, 'create_link')).toBeNull();
  });

  test('after bind: every call delegates to the implementation', async () => {
    const impl = fake(true);
    const b = new NativeOperationBinding();
    b.bind(impl);
    expect(b.isBound()).toBe(true);
    expect(await b.packOf(tx, 'w', 'c1')).toBe(pack);
    expect(b.resolve(pack, 'create_link')).toBe(op);
    expect(impl.calls).toEqual(['packOf:c1', 'resolve:create_link']);
  });

  test('isBound is false when the bound implementation itself reports false', () => {
    const b = new NativeOperationBinding();
    b.bind(fake(false));
    expect(b.isBound()).toBe(false);
  });

  test('a second bind throws "already bound" and keeps the first implementation', async () => {
    const first = fake(true);
    const b = new NativeOperationBinding();
    b.bind(first);
    expect(() => b.bind(fake(true))).toThrow(/already bound/);
    await b.packOf(tx, 'w', 'c9');
    expect(first.calls).toEqual(['packOf:c9']);
  });
});
