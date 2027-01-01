import { planActorOf } from './plan-actor';

const base = { kind: 'system' as const, userId: null, roles: [], attributes: { hub: 'north' } };

describe('[security] stored plan actor (SP-REQ-5)', () => {
  test('a key call keeps the key and the person it acts for; attributes are dropped', () => {
    expect(planActorOf({ ...base, apiKeyId: 'k1', onBehalfOf: 'asha@example.test' })).toEqual({ kind: 'system', userId: null, roles: [], attributes: {}, apiKeyId: 'k1', onBehalfOf: 'asha@example.test' });
  });
  test('a key call without a person stores none', () => {
    expect(planActorOf({ ...base, apiKeyId: 'k1' })).not.toHaveProperty('onBehalfOf');
  });
  test('a session actor never carries one', () => {
    expect(planActorOf({ kind: 'user', userId: 'u1', roles: [], attributes: {}, onBehalfOf: 'x' })).toEqual({ kind: 'user', userId: 'u1', roles: [], attributes: {} });
  });
});
