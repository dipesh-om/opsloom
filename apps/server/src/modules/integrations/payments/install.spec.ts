import { InstallPaymentConnectorBodySchema } from '@wb/types';
import { assertKeyMatchesEnvironment, maskKeyId } from './install.service';
import { NativeOperationRegistry, packBaseUrl } from './native-operations';
import { NativeOperationBinding, type NativeOperation, type NativeOperationResolver } from '../native-operation.port';

const op = (provider: string, key: string, readOnly = false): NativeOperation => ({ provider, key, readOnly, prepare: async () => ({ state: null }), perform: async () => ({ kind: 'error', error: 'x' }), finish: async () => ({ call_id: '', ok: true, status: 200, output: null, error: null }) });

describe('[integrations] payment install helpers', () => {
  test('key ids are masked to a prefix and the last four characters', () => {
    expect(maskKeyId('razorpay', 'rzp_test_AbCdEf123456')).toBe('rzp_test_…3456');
    expect(maskKeyId('razorpay', 'rzp_live_AbCdEf123456')).toBe('rzp_live_…3456');
    expect(maskKeyId('cashfree', 'TEST10abcdef123456')).toBe('TEST…3456');
  });

  test('a Razorpay key id must carry the environment prefix and more', () => {
    expect(() => assertKeyMatchesEnvironment('razorpay', 'sandbox', 'rzp_test_abc')).not.toThrow();
    expect(() => assertKeyMatchesEnvironment('razorpay', 'live', 'rzp_live_abc')).not.toThrow();
    for (const [env, key] of [['sandbox', 'rzp_live_abc'], ['live', 'rzp_test_abc'], ['sandbox', 'rzp_test_'], ['sandbox', 'abc']] as const) {
      expect(() => assertKeyMatchesEnvironment('razorpay', env, key)).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    }
    expect(() => assertKeyMatchesEnvironment('cashfree', 'live', 'anything')).not.toThrow();
  });

  test('the pinned base URL follows the provider and environment', () => {
    const env = { RAZORPAY_API_BASE: 'https://r', CASHFREE_API_BASE: 'https://c', CASHFREE_SANDBOX_API_BASE: 'https://cs' };
    expect(packBaseUrl(env, 'razorpay', 'sandbox')).toBe('https://r');
    expect(packBaseUrl(env, 'razorpay', 'live')).toBe('https://r');
    expect(packBaseUrl(env, 'cashfree', 'live')).toBe('https://c');
    expect(packBaseUrl(env, 'cashfree', 'sandbox')).toBe('https://cs');
  });

  test('the registry refuses a duplicate registration and can unregister', () => {
    const r = new NativeOperationRegistry();
    r.register(op('razorpay', 'a'));
    expect(() => r.register(op('razorpay', 'a'))).toThrow(/already registered/);
    r.register(op('cashfree', 'a'));
    expect(r.get('razorpay', 'a')?.key).toBe('a');
    r.unregister('razorpay', 'a');
    expect(r.get('razorpay', 'a')).toBeNull();
    expect(r.get('cashfree', 'a')).not.toBeNull();
  });

  test('the binding serves no packs until bound, and binds exactly once', async () => {
    const b = new NativeOperationBinding();
    expect(await b.packOf(null as never, 'w', 'c')).toBeNull();
    expect(b.isBound()).toBe(false);
    const impl: NativeOperationResolver = { isBound: () => true, packOf: async () => null, resolve: () => null };
    b.bind(impl);
    expect(b.isBound()).toBe(true);
    expect(() => b.bind(impl)).toThrow(/already bound/);
  });

  test('the registry refuses an operation whose readOnly disagrees with its seeded row', () => {
    const r = new NativeOperationRegistry();
    expect(() => r.register(op('razorpay', 'fetch_payment_link', false))).toThrow(/readOnly/);
    expect(() => r.register(op('razorpay', 'create_payment_link', true))).toThrow(/readOnly/);
    expect(() => r.register(op('cashfree', 'terminate_order', true))).toThrow(/readOnly/);
    r.register(op('razorpay', 'fetch_payment_link', true));
    r.register(op('razorpay', 'create_payment_link', false));
    r.register(op('cashfree', 'fetch_order', true));
  });

  test('the unbound binding reports it, and a bound one too', () => {
    const b = new NativeOperationBinding();
    expect(b.isBound()).toBe(false);
    b.bind({ isBound: () => true, packOf: async () => null, resolve: () => null });
    expect(b.isBound()).toBe(true);
  });

  test('the key id is trimmed and limited to a sane charset and length', () => {
    const body = (keyId: string) => InstallPaymentConnectorBodySchema.safeParse({ provider: 'cashfree', environment: 'sandbox', name: 'n', keyId, secret: 's' });
    const ok = body('  TEST10abc_-9 ');
    expect(ok.success && ok.data.keyId).toBe('TEST10abc_-9');
    for (const bad of ['', '   ', 'a b', 'a\u00a0b', 'a/b', 'a\nb', 'é', 'a'.repeat(129)]) expect([bad, body(bad).success]).toEqual([bad, false]);
    expect(body('a'.repeat(128)).success).toBe(true);
  });
});
