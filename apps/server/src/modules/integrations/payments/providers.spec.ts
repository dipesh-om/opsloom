import { PAYMENT_PROVIDERS } from '@wb/types';
import { PAYMENT_PROVIDER_REGISTRY, getPaymentProvider } from './providers';

describe('[integrations] payments provider registry', () => {
  test('[integrations] has one entry per provider, keyed by name', () => {
    expect(Object.keys(PAYMENT_PROVIDER_REGISTRY).sort()).toEqual([...PAYMENT_PROVIDERS].sort());
    for (const p of PAYMENT_PROVIDERS) expect(getPaymentProvider(p).key).toBe(p);
  });
});
