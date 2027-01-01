import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { applyExtras, PAYMENT_CONNECTOR_NAME } from './extras.mjs';

function fakeApi() {
  const connectors = [];
  const calls = [];
  return {
    calls,
    get: async (p) => (calls.push(['GET', p]), connectors),
    post: async (p, b) => (calls.push(['POST', p, b]), connectors.push({ id: `c${connectors.length}`, name: b.name }), { id: 'c0' }),
  };
}

describe('[platform] Sample Ops extras', () => {
  test('installs one sandbox payment connector with fictional keys, and a second run sends no write', async () => {
    const api = fakeApi();
    await applyExtras(api, { ws: 'ws-1' });
    const posts = api.calls.filter((c) => c[0] === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0][1], '/v1/workspaces/ws-1/payments/connectors');
    assert.equal(posts[0][2].environment, 'sandbox');
    assert.equal(posts[0][2].name, PAYMENT_CONNECTOR_NAME);
    assert.match(posts[0][2].keyId, /^rzp_test_/);
    await applyExtras(api, { ws: 'ws-1' });
    assert.equal(api.calls.filter((c) => c[0] === 'POST').length, 1);
  });
});
