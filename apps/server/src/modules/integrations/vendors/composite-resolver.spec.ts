import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { CompositeNativeResolver, NativeOperationBinding, type NativeOperation, type NativeOperationResolver, type NativePack } from '../native-operation.port';
import { vendorBaseUrl } from './vendor-native-resolver';

const tx = {} as Transaction<DB>;
const pay: NativePack = {
  provider: 'razorpay',
  environment: 'sandbox',
  baseUrl: 'https://pay.test',
};
const nest: NativePack = {
  provider: 'nest',
  environment: 'sandbox',
  baseUrl: 'https://nest.test',
};
const op = (provider: string, key: string) => ({ provider, key }) as NativeOperation;

/** A resolver that knows the given connector ids (id -> pack) and the given operations. */
const fake = (packs: Record<string, NativePack>, ops: NativeOperation[], bound = true, calls: string[] = [], name = 'r'): NativeOperationResolver => ({
  isBound: () => bound,
  packOf: async (_t, _w, id) => (calls.push(`${name}:packOf:${id}`), packs[id] ?? null),
  resolve: (p, key) => (calls.push(`${name}:resolve:${key}`), ops.find((o) => o.provider === p.provider && o.key === key) ?? null),
});

describe('[integrations] CompositeNativeResolver', () => {
  test('empty: not bound, no pack, no operation', async () => {
    const c = new CompositeNativeResolver();
    expect(c.isBound()).toBe(false);
    expect(await c.packOf(tx, 'w', 'x')).toBeNull();
    expect(c.resolve(pay, 'k')).toBeNull();
  });

  test('payments (priority 0) are asked before vendors (10), whatever the order of add', async () => {
    const calls: string[] = [];
    const c = new CompositeNativeResolver();
    c.add(fake({ both: nest }, [], true, calls, 'vendor'), 10);
    c.add(fake({ both: pay }, [], true, calls, 'pay'), 0);
    expect(await c.packOf(tx, 'w', 'both')).toBe(pay);
    expect(calls).toEqual(['pay:packOf:both']);
  });

  test('a connector only the later resolver knows is found there; an unknown one is null', async () => {
    const c = new CompositeNativeResolver();
    c.add(fake({ p1: pay }, []), 0);
    c.add(fake({ v1: nest }, []), 10);
    expect(await c.packOf(tx, 'w', 'v1')).toBe(nest);
    expect(await c.packOf(tx, 'w', 'nobody')).toBeNull();
  });

  test('resolve finds the operation in whichever resolver registered it', () => {
    const razor = op('razorpay', 'refund_payment');
    const sms = op('nest', 'send');
    const c = new CompositeNativeResolver();
    c.add(fake({}, [razor]), 0);
    c.add(fake({}, [sms]), 10);
    expect(c.resolve(pay, 'refund_payment')).toBe(razor);
    expect(c.resolve(nest, 'send')).toBe(sms);
    expect(c.resolve(nest, 'refund_payment')).toBeNull();
  });

  test('an unbound member is skipped; the composite is bound when any member is', async () => {
    const c = new CompositeNativeResolver();
    c.add(fake({ x: pay }, [], false), 0);
    expect(c.isBound()).toBe(false);
    expect(await c.packOf(tx, 'w', 'x')).toBeNull();
    c.add(fake({ y: nest }, []), 10);
    expect(c.isBound()).toBe(true);
    expect(await c.packOf(tx, 'w', 'y')).toBe(nest);
  });

  test('the same resolver cannot be added twice', () => {
    const c = new CompositeNativeResolver();
    const r = fake({}, []);
    c.add(r);
    expect(() => c.add(r)).toThrow(/already added/);
  });

  test('behind the binding it is bound once, and the binding serves what was added later', async () => {
    const c = new CompositeNativeResolver();
    const b = new NativeOperationBinding();
    b.bind(c);
    expect(b.isBound()).toBe(false);
    c.add(fake({ v: nest }, [op('nest', 'send')]), 10);
    expect(b.isBound()).toBe(true);
    expect(await b.packOf(tx, 'w', 'v')).toBe(nest);
    expect(b.resolve(nest, 'send')).toMatchObject({ key: 'send' });
    expect(() => b.bind(c)).toThrow(/already bound/);
  });
});

describe('[integrations] vendorBaseUrl', () => {
  test('nest is pinned from NEST_API_BASE; a vendor with no base configured has none (fails closed)', () => {
    expect(vendorBaseUrl({ NEST_API_BASE: 'https://nest.test' }, 'nest', 'sandbox')).toBe('https://nest.test');
    expect(vendorBaseUrl({}, 'nest', 'sandbox')).toBe('');
    expect(vendorBaseUrl({ OCR_API_BASE: 'https://ocr.test' }, 'ocr', 'live')).toBe('https://ocr.test');
    expect(vendorBaseUrl({ NEST_API_BASE: 'https://nest.test' }, 'ocr', 'live')).toBe('');
    expect(vendorBaseUrl({ NEST_API_BASE: 'https://nest.test' }, 'digio', 'sandbox')).toBe('');
  });
});
