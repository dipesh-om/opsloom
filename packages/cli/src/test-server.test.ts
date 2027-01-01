import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startTestServer, type TestServer } from './test-server.ts';

const KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;

describe('[platform] test server', () => {
  let srv: TestServer;
  before(async () => {
    srv = await startTestServer(KEY);
  });
  after(async () => {
    await srv.close();
  });

  it('closes the connection after every answer, so a client never reuses a socket the server is about to close (ECONNRESET on a slow runner)', async () => {
    const auth = { authorization: `Bearer ${KEY}` };
    for (const [path, headers] of [['/nope', auth], ['/nope', {}]] as const) {
      const res = await fetch(`${srv.url}${path}`, { headers });
      await res.text();
      assert.equal(res.headers.get('connection'), 'close', `${path} ${res.status}`);
    }
    srv.redirect = `${srv.url}/elsewhere`;
    const red = await fetch(`${srv.url}/x`, { headers: auth, redirect: 'manual' });
    assert.equal(red.status, 302);
    assert.equal(red.headers.get('connection'), 'close');
    srv.redirect = null;
  });
});
