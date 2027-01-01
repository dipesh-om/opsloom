import { cashfreeIdempotencyKey, newProviderReference } from './reference';

// Track H Task 3: provider reference and the deterministic Cashfree idempotency key.
describe('[integrations] payments references', () => {
  test('[integrations] provider reference shape', () => {
    const a = newProviderReference();
    expect(a).toMatch(/^wb_[0-9a-f]{32}$/);
    expect(a.length).toBeLessThanOrEqual(40);
    expect(newProviderReference()).not.toBe(a);
  });

  test('[integrations] cashfree idempotency key is a deterministic UUID', () => {
    const re = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const id = '01900000-0000-7000-8000-0000000c0001';
    const k = cashfreeIdempotencyKey(id, 'create');
    expect(k).toMatch(re);
    expect(cashfreeIdempotencyKey(id, 'create')).toBe(k);
    expect(cashfreeIdempotencyKey(id, 'terminate')).not.toBe(k);
    expect(cashfreeIdempotencyKey('01900000-0000-7000-8000-0000000c0002', 'create')).not.toBe(k);
  });
});
