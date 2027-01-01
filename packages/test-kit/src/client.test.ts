import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFakePlatform, type FakePlatform } from './__test__/fake-platform.ts';
import { createKitClient, KitHttpError } from './client.ts';

let fake: FakePlatform;
before(async () => {
  fake = await startFakePlatform();
});
after(() => fake.close());

describe('[testing] test-kit client', () => {
  test('an error carries status and code but not the response body', async () => {
    fake.routes.set('POST /v1/x', () => ({ status: 422, body: { code: 'validation_failed', message: 'Asha Testcase is wrong' } }));
    const c = createKitClient({ baseUrl: fake.url, auth: { apiKey: 'wb_fake.key.value' } });
    await assert.rejects(c.post('/v1/x', {}), (e: unknown) => {
      assert.ok(e instanceof KitHttpError);
      assert.equal(e.code, 'http_error');
      assert.deepEqual(e.keys, { status: 422, code: 'validation_failed', path: '/v1/x' });
      assert.ok(!String(e).includes('Asha'));
      return true;
    });
  });

  test('an API key goes in the Authorization header and never in a URL', async () => {
    fake.requests.length = 0;
    fake.routes.set('GET /v1/y', () => ({ body: { ok: true } }));
    const c = createKitClient({ baseUrl: fake.url, auth: { apiKey: 'wb_fake.key.value' }, client: 'ops' });
    assert.deepEqual(await c.get('/v1/y'), { ok: true });
    const r = fake.requests[0]!;
    assert.equal(r.headers.authorization, 'Bearer wb_fake.key.value');
    assert.equal(r.headers['x-wb-client'], 'ops');
    assert.ok(!r.url.includes('wb_fake'));
  });

  test('a bearer function is called per request; 204 gives undefined; a host outside loopback is refused before any request', async () => {
    fake.routes.set('DELETE /v1/z', () => ({ status: 204 }));
    let n = 0;
    const c = createKitClient({ baseUrl: fake.url, auth: { bearer: async () => `tok${++n}` } });
    assert.equal(await c.del('/v1/z'), undefined);
    await c.del('/v1/z');
    assert.equal(fake.requests.at(-1)!.headers.authorization, 'Bearer tok2');
    let called = false;
    assert.throws(() => createKitClient({ baseUrl: 'https://qa.example.test', auth: { apiKey: 'k' }, fetch: (async () => { called = true; return new Response(); }) as typeof fetch }), (e: Error) => (e as { code?: string }).code === 'host_refused');
    assert.equal(called, false);
  });
});
