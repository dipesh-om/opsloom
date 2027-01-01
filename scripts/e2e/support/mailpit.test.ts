import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { firstLink, latestMessageTo } from './mailpit.ts';

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });

describe('[testing] mailpit helpers', () => {
  test('firstLink returns the first href on the origin with entities decoded', () => {
    const html = '<a href="https://other.test/x">no</a><a href="http://127.0.0.1:9/auth/v1/verify?token=a&amp;type=magiclink">yes</a><a href="http://127.0.0.1:9/b">later</a>';
    assert.equal(firstLink(html, 'http://127.0.0.1:9'), 'http://127.0.0.1:9/auth/v1/verify?token=a&type=magiclink');
  });
  test('firstLink does not match a longer host and throws when absent', () => {
    assert.throws(() => firstLink('<a href="http://127.0.0.1:99/x">x</a>', 'http://127.0.0.1:9'), /no link/);
  });
  test('latestMessageTo polls until the exact recipient has mail, then returns the newest', async () => {
    let calls = 0;
    const f = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes('/api/v1/search')) {
        calls++;
        if (calls < 2) return json({ messages: [] });
        return json({ messages: [
          { ID: 'other', To: [{ Address: 'xa@example.com' }], Created: '2026-01-03' },
          { ID: 'old', To: [{ Address: 'a@example.com' }], Created: '2026-01-01' },
          { ID: 'new', To: [{ Address: 'A@example.com' }], Created: '2026-01-02' },
        ] });
      }
      assert.ok(u.endsWith('/api/v1/message/new'), u);
      return json({ ID: 'new', HTML: '<p>h</p>', Text: 't' });
    }) as typeof fetch;
    const m = await latestMessageTo('a@example.com', { fetch: f, env: { MAILPIT_URL: 'http://m.test/' }, intervalMs: 1, timeoutMs: 120_000 });
    assert.deepEqual(m, { id: 'new', html: '<p>h</p>', text: 't' });
    assert.equal(calls, 2);
  });
  test('latestMessageTo times out with a clear message', async () => {
    const f = (async () => json({ messages: [] })) as typeof fetch;
    await assert.rejects(latestMessageTo('a@example.com', { fetch: f, env: {}, intervalMs: 1, timeoutMs: 20 }), /no mail to a@example.com/);
  });
});
