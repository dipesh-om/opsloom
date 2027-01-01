import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFakePlatform, type FakePlatform } from './__test__/fake-platform.ts';
import { signInApi } from './session.ts';

let fake: FakePlatform;
before(async () => {
  fake = await startFakePlatform();
});
after(() => fake.close());

const jwt = (exp: number): string => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const o = () => ({ baseUrl: fake.url, origin: 'http://127.0.0.1:1', email: 'runner@example.test', password: 'not-a-real-password-1' });

describe('[testing] test-kit session', () => {
  test('sign-in waits once on 429 and then succeeds', async () => {
    fake.requests.length = 0;
    let n = 0;
    fake.routes.set('POST /v1/auth/sign-in/email', () => {
      const headers: Record<string, string> = ++n === 1 ? { 'x-retry-after': '3' } : { 'set-cookie': 'session=abc; Path=/' };
      return n === 1 ? { status: 429, body: {}, headers } : { body: {}, headers };
    });
    fake.routes.set('GET /v1/auth/token', (r) => (r.headers.cookie === 'session=abc' ? { body: { token: jwt(Math.floor(Date.now() / 1000) + 900) } } : { status: 401 }));
    const waits: number[] = [];
    const s = await signInApi({ ...o(), sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(waits, [3000]);
    assert.equal(s.cookie, 'session=abc');
    assert.match(await s.token(), /^h\./);
    assert.equal(fake.requests.filter((r) => r.url.endsWith('/token')).length, 1); // cached
  });

  test('a refused sign-in names the email, never the password', async () => {
    fake.routes.set('POST /v1/auth/sign-in/email', () => ({ status: 401, body: { message: 'bad password not-a-real-password-1' } }));
    await assert.rejects(signInApi(o()), (e: Error) => {
      assert.ok(e.message.includes('runner@example.test'));
      assert.ok(!e.message.includes('not-a-real-password-1'));
      assert.equal((e as { code?: string }).code, 'http_error');
      return true;
    });
  });
});
