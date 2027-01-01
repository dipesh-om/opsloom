import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// the fake sign-in below answers by the local part of the email: alice signs in as owner@core.example.com
import { assertLocalAuthUrl, createApi, uniqueKey } from './api.ts';

const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

type Call = { url: string; method: string; headers: Headers; body: string | null };

/** A fetch stand-in: Better Auth sign-ins answer with a cookie, `/v1/auth/token` with a token per user, everything else `{ ok: true }`. */
function fakeFetch(calls: Call[], opts: { signInStatus?: number; expiresIn?: number } = {}): typeof fetch {
  let n = 0;
  let last = '';
  return async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'GET' ? null : await req.text();
    calls.push({ url: req.url, method: req.method, headers: req.headers, body });
    if (req.url.endsWith('/v1/auth/sign-in/email')) {
      const status = opts.signInStatus ?? 200;
      if (status !== 200) return new Response(JSON.stringify({ message: 'Invalid email or password' }), { status });
      last = (JSON.parse(body ?? '{}') as { email: string }).email.split('@')[0];
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'wb.session_token=s1; Path=/; HttpOnly' } });
    }
    if (req.url.endsWith('/v1/auth/token')) {
      const exp = Math.floor(Date.now() / 1000) + (opts.expiresIn ?? 900);
      const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
      return new Response(JSON.stringify({ token: `h.${payload}.tok-${last}-${++n}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const ENV = { PLATFORM_URL: 'http://127.0.0.1:59998', BUILDER_URL: 'http://127.0.0.1:56301' };

describe('[builder-ui] e2e api helpers: uniqueKey', () => {
  test('always matches the column key pattern, whatever the prefix', () => {
    for (const prefix of ['', '!!!', '9lives', 'A'.repeat(90), 'Vendor Name', 'café-ü', '_x_', 'ok']) {
      const k = uniqueKey(prefix);
      assert.match(k, KEY_RE, `${JSON.stringify(prefix)} → ${k}`);
    }
  });

  test('keeps a readable prefix', () => {
    assert.ok(uniqueKey('vendors').startsWith('vendors_'));
    assert.ok(uniqueKey('Vendor Name').startsWith('vendor_name_'));
    assert.ok(uniqueKey('9lives').startsWith('k_9lives_'));
  });

  test('is unique across 1000 calls, including long prefixes cut to fit', () => {
    for (const prefix of ['t', 'A'.repeat(90)]) {
      const keys = new Set(Array.from({ length: 1000 }, () => uniqueKey(prefix)));
      assert.equal(keys.size, 1000);
    }
  });

  test('honours a shorter maximum length (role and attribute keys)', () => {
    const k = uniqueKey('A'.repeat(90), 41);
    assert.ok(k.length <= 41, k);
    assert.match(k, /^[a-z][a-z0-9_]{1,40}$/);
  });
});

describe('[builder-ui] e2e api helpers: platformAs', () => {
  test('signs in through Better Auth with the seed password and sends the bearer token to the platform', async () => {
    const calls: Call[] = [];
    const api = createApi({ fetch: fakeFetch(calls), env: ENV });
    const c = await api.platformAs('alice');
    const signIn = calls[0];
    assert.equal(signIn.url, 'http://127.0.0.1:59998/v1/auth/sign-in/email');
    assert.equal(signIn.method, 'POST');
    assert.equal(signIn.headers.get('origin'), ENV.BUILDER_URL);
    assert.equal(signIn.headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(signIn.body ?? ''), { email: 'owner@core.example.com', password: 'password123' });
    assert.equal(calls[1].url, 'http://127.0.0.1:59998/v1/auth/token');
    assert.equal(calls[1].headers.get('cookie'), 'wb.session_token=s1');

    assert.deepEqual(await c.get('/v1/workspaces'), { ok: true });
    const call = calls.at(-1)!;
    assert.equal(call.url, 'http://127.0.0.1:59998/v1/workspaces');
    assert.match(call.headers.get('authorization') ?? '', /^Bearer h\..+\.tok-owner-1$/);
    assert.equal(call.headers.get('x-wb-client'), 'builder');
  });

  test('caches the token per user until a minute before it expires', async () => {
    const calls: Call[] = [];
    let now = 1_000_000;
    const api = createApi({ fetch: fakeFetch(calls, { expiresIn: 3600 }), env: ENV, now: () => now });
    const signIns = () => calls.filter((c) => c.url.endsWith('/v1/auth/sign-in/email')).length;
    const a = await api.platformAs('alice');
    await a.get('/v1/x');
    await (await api.platformAs('alice')).get('/v1/x');
    assert.equal(signIns(), 1);
    await (await api.platformAs('bob')).get('/v1/x');
    assert.equal(signIns(), 2, 'one sign-in per user');
    // the fake token's exp is whole seconds on the real clock (up to 1s early), so stay clear of the 60s margin
    now += 3600_000 - 62_000;
    await a.get('/v1/x');
    assert.equal(signIns(), 2, 'still fresh');
    now += 2_000;
    await a.get('/v1/x');
    assert.equal(signIns(), 3, 're-signs within the last minute');
    assert.match(calls.at(-1)!.headers.get('authorization') ?? '', /\.tok-owner-3$/);
  });

  test('falls back to NEXT_PUBLIC_PLATFORM_URL and the local default', async () => {
    const calls: Call[] = [];
    const api = createApi({ fetch: fakeFetch(calls), env: { NEXT_PUBLIC_PLATFORM_URL: 'http://localhost:59998', BUILDER_URL: 'http://127.0.0.1:56301' } });
    await (await api.platformAs('carol')).get('/v1/x');
    assert.equal(calls[0].url, 'http://localhost:59998/v1/auth/sign-in/email');
    assert.equal(calls[2].url, 'http://localhost:59998/v1/x');
    const calls2: Call[] = [];
    await assert.rejects(createApi({ fetch: fakeFetch(calls2), env: { BUILDER_URL: 'http://127.0.0.1:56301' } }).platformAs('carol'), /PLATFORM_URL or NEXT_PUBLIC_PLATFORM_URL is not set/);
    await assert.rejects(createApi({ fetch: fakeFetch(calls2), env: { PLATFORM_URL: 'http://127.0.0.1:56302' } }).platformAs('carol'), /BUILDER_URL is not set/);
    assert.equal(calls2.length, 0, 'no default server: nothing is sent');
  });

  test('BUILDER_URL is the Origin Better Auth checks', async () => {
    const calls: Call[] = [];
    await createApi({ fetch: fakeFetch(calls), env: { ...ENV, BUILDER_URL: 'http://127.0.0.1:56301' } }).platformAs('alice');
    assert.equal(calls[0].headers.get('origin'), 'http://127.0.0.1:56301');
  });

  test('a non-local platform URL is refused before any request, unless SEED_ALLOW_REMOTE=1', async () => {
    const calls: Call[] = [];
    const remote = { PLATFORM_URL: 'https://api.example.com' };
    await assert.rejects(createApi({ fetch: fakeFetch(calls), env: remote }).platformAs('alice'), /not local/);
    assert.equal(calls.length, 0);
    await createApi({ fetch: fakeFetch(calls), env: { ...remote, BUILDER_URL: 'http://127.0.0.1:56301', SEED_ALLOW_REMOTE: '1' } }).platformAs('alice');
    assert.equal(calls[0].url, 'https://api.example.com/v1/auth/sign-in/email');
    for (const url of ['http://127.0.0.1:1', 'http://localhost:1', 'http://[::1]:1']) {
      await createApi({ fetch: fakeFetch([]), env: { PLATFORM_URL: url, BUILDER_URL: 'http://127.0.0.1:56301' } }).platformAs('alice');
    }
  });

  test('look-alike and invalid platform URLs are refused with no request', async () => {
    for (const bad of ['http://127.0.0.1.evil.com', 'http://127.0.0.1@evil.com', 'http://localhost.evil', 'not a url']) {
      const calls: Call[] = [];
      await assert.rejects(createApi({ fetch: fakeFetch(calls), env: { PLATFORM_URL: bad } }).platformAs('alice'), (e: Error) => !e.message.includes('password123') && /not local|not a valid/.test(e.message), bad);
      assert.equal(calls.length, 0, bad);
    }
    assert.throws(() => assertLocalAuthUrl('https://platform.example.com', {}, 'Platform URL'), /Platform URL host/);
    assert.doesNotThrow(() => assertLocalAuthUrl('https://platform.example.com', { SEED_ALLOW_REMOTE: '1' }));
  });

  test('the client kind defaults to builder and can be ops; both share one sign-in per user', async () => {
    const calls: Call[] = [];
    const api = createApi({ fetch: fakeFetch(calls), env: ENV });
    const [b, o] = await Promise.all([api.platformAs('alice'), api.platformAs('alice', { client: 'ops' })]);
    await b.get('/v1/x');
    await o.get('/v1/x');
    assert.equal(calls.filter((c) => c.url.endsWith('/v1/auth/sign-in/email')).length, 1);
    const kinds = calls.filter((c) => c.url.endsWith('/v1/x')).map((c) => c.headers.get('x-wb-client'));
    assert.deepEqual(kinds, ['builder', 'ops']);
  });

  test('a failed sign-in names the user and status but never the password', async () => {
    const api = createApi({ fetch: fakeFetch([], { signInStatus: 400 }), env: ENV });
    await assert.rejects(api.platformAs('dave'), (e: Error) => /dave/.test(e.message) && /400/.test(e.message) && !e.message.includes('password123'));
  });

  test('a 401 (session ended under a cached token) signs in once more and repeats the request; a second 401 is the answer', async () => {
    const calls: Call[] = [];
    const base = fakeFetch(calls, { expiresIn: 3600 });
    let refuse = 0; // how many more /v1/x calls answer 401
    const f: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/v1/x') && refuse > 0) {
        refuse--;
        await base(input, init);
        return new Response(JSON.stringify({ code: 'unauthenticated', message: 'Session ended' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return base(input, init);
    };
    const api = createApi({ fetch: f, env: ENV });
    const signIns = () => calls.filter((c) => c.url.endsWith('/v1/auth/sign-in/email')).length;
    const a = await api.platformAs('alice');
    refuse = 1;
    assert.deepEqual(await a.get('/v1/x'), { ok: true });
    assert.equal(signIns(), 2, 'one fresh sign-in');
    const xs = calls.filter((c) => c.url.endsWith('/v1/x'));
    assert.match(xs[0]!.headers.get('authorization') ?? '', /\.tok-owner-1$/);
    assert.match(xs[1]!.headers.get('authorization') ?? '', /\.tok-owner-2$/);
    // the new token is cached: the next call needs no sign-in
    await a.get('/v1/x');
    assert.equal(signIns(), 2);
    refuse = 2;
    await assert.rejects(a.get('/v1/x'), (e: { status?: number }) => e.status === 401);
    assert.equal(signIns(), 3, 'one retry, not a loop');
  });

  test('retryLimited waits out a 429 by Retry-After, then gives up after six tries; the default client does not retry', async () => {
    const mk = (statuses: number[]) => {
      const waits: number[] = [];
      let n = 0;
      const base = fakeFetch([]);
      const f: typeof fetch = async (input, init) => {
        if (!String(input instanceof Request ? input.url : input).endsWith('/v1/x')) return base(input, init);
        n++;
        const status = statuses[Math.min(n - 1, statuses.length - 1)];
        return new Response(JSON.stringify({ code: 'rate_limited', message: 'Too many requests' }), { status, headers: { 'content-type': 'application/json', 'retry-after': '7' } });
      };
      return { api: createApi({ fetch: f, env: ENV, sleep: async (ms) => void waits.push(ms) }), waits, count: () => n };
    };
    const a = mk([429, 429, 200]);
    await (await a.api.platformAs('alice', { retryLimited: true })).get('/v1/x');
    assert.deepEqual(a.waits, [7000, 7000]);
    assert.equal(a.count(), 3);

    const b = mk([429]);
    await assert.rejects((await b.api.platformAs('alice', { retryLimited: true })).get('/v1/x'), (e: { status?: number }) => e.status === 429);
    assert.equal(b.count(), 6);

    const c = mk([429]);
    await assert.rejects((await c.api.platformAs('alice')).get('/v1/x'), (e: { status?: number }) => e.status === 429);
    assert.equal(c.count(), 1);
    assert.deepEqual(c.waits, []);
  });
});
