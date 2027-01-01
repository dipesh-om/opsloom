import { NativeOperationRegistry } from '../../payments/native-operations';
import type { NativeRequest } from '../../native-operation.port';
import { SEEDED } from '../vendor-install.service';
import { vendorBaseUrl } from '../vendor-native-resolver';
import { UberOperations } from './uber.operations';

const reg = new NativeOperationRegistry();
new UberOperations(reg).onModuleInit();
const get = (k: string) => reg.get('uber', k)!;
const res = (status: number, body: unknown) => ({ kind: 'response' as const, result: { status, headers: {}, text: typeof body === 'string' ? body : JSON.stringify(body), url: '' } });
const ctx = { context: 'form_action', idempotencyKey: 'k-1' } as never;
const tx = {} as never;
const prep = async (key: string, input: Record<string, unknown>) => get(key).prepare(tx, ctx, input);
const sent = async (key: string, input: Record<string, unknown>): Promise<NativeRequest> => {
  const { state } = await prep(key, input);
  let seen: NativeRequest | undefined;
  await get(key).perform(state, { send: async (r: NativeRequest) => ((seen = r), { status: 200, headers: {}, text: '{}', url: '' }) } as never);
  return seen!;
};

describe('[integrations] uber pack', () => {
  test('the base URL is pinned from UBER_API_BASE only', () => {
    expect(vendorBaseUrl({ UBER_API_BASE: 'http://127.0.0.1:1/uber' } as never, 'uber', 'sandbox')).toBe('http://127.0.0.1:1/uber');
    expect(vendorBaseUrl({} as never, 'uber', 'live')).toBe('');
  });

  test.each([['search_fleet', true], ['assign_vehicle', false], ['unassign_vehicle', false]])('%s is registered and agrees with its seeded row', (key, readOnly) => {
    const seeded = SEEDED.uber.find((o) => o.key === key)!;
    expect(get(key).readOnly).toBe(readOnly);
    expect(seeded.readOnly).toBe(readOnly);
  });

  test('the seeded paths are the ones perform sends to', async () => {
    expect(await sent('search_fleet', { q: 'ab' })).toMatchObject({ method: 'GET', path: SEEDED.uber.find((o) => o.key === 'search_fleet')!.path, query: { q: 'ab' } });
    for (const key of ['assign_vehicle', 'unassign_vehicle']) {
      expect(await sent(key, { vehicle_id: 'UV-1', driver_id: 'D-1' })).toMatchObject({ method: 'POST', path: SEEDED.uber.find((o) => o.key === key)!.path, body: { vehicle_id: 'UV-1', driver_id: 'D-1' }, headers: { 'Idempotency-Key': 'k-1' } });
    }
  });

  test('search paging inputs are bounded and optional', async () => {
    expect((await sent('search_fleet', {})).query ?? {}).toEqual({});
    expect((await sent('search_fleet', { city: 'Pune', page: 2, size: 50 })).query).toEqual({ city: 'Pune', page: '2', size: '50' });
    for (const bad of [{ page: 0 }, { size: 501 }, { size: 1.5 }, { q: 'x'.repeat(65) }, { url: 'x' }]) await expect(prep('search_fleet', bad)).rejects.toMatchObject({ code: 'type_mismatch' });
  });

  test('assign/unassign need a vehicle and a driver id and nothing else', async () => {
    for (const bad of [{}, { vehicle_id: 'a' }, { vehicle_id: 'a', driver_id: '' }, { vehicle_id: 'a', driver_id: 'b', extra: 1 }, { vehicle_id: 5, driver_id: 'b' }]) await expect(prep('assign_vehicle', bad)).rejects.toMatchObject({ code: 'type_mismatch' });
  });

  test('a search answer is passed on in a fixed shape; junk is refused without echo', async () => {
    const good = { items: [{ vehicle_id: 'UV-1', registration: 'MH12AB1234', city: 'Pune', assigned_driver_id: null, extra: 'x' }], page: 1, size: 20, total: 1 };
    const out = await get('search_fleet').finish({} as never, ctx, {}, res(200, good));
    expect(out).toMatchObject({ ok: true, output: { items: [{ vehicle_id: 'UV-1', registration: 'MH12AB1234', city: 'Pune', assigned_driver_id: null }], page: 1, size: 20, total: 1 } });
    expect(JSON.stringify(out)).not.toContain('extra');
    const bad = await get('search_fleet').finish({} as never, ctx, {}, res(200, 'oops-secret'));
    expect(bad).toMatchObject({ ok: false, responseClass: 'permanent' });
    expect(JSON.stringify(bad)).not.toContain('oops-secret');
  });

  test('assign answers {ok, ref}; a refusal never echoes the vendor text; 401 is permanent, 5xx retryable', async () => {
    expect(await get('assign_vehicle').finish({} as never, ctx, {}, res(200, { ok: true, ref: 'UF-ASSIGN-00001' }))).toMatchObject({ ok: true, output: { ref: 'UF-ASSIGN-00001' } });
    expect(await get('assign_vehicle').finish({} as never, ctx, {}, res(200, { ok: false }))).toMatchObject({ ok: false, responseClass: 'permanent' });
    const e401 = await get('assign_vehicle').finish({} as never, ctx, {}, res(401, 'secret detail'));
    expect(e401).toMatchObject({ ok: false, responseClass: 'permanent' });
    expect(JSON.stringify(e401)).not.toContain('secret detail');
    expect(await get('assign_vehicle').finish({} as never, ctx, {}, res(503, {}))).toMatchObject({ responseClass: 'retryable' });
  });
});
