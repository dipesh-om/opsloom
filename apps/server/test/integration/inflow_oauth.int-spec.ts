import { Logger } from '@nestjs/common';
import { DEV_OAUTH_STATE_SECRET } from '../../src/config/env';
import { type InflowConnection, type InflowSync, type TableDTO } from '@wb/types';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { InflowOAuthService } from '../../src/modules/inflow/oauth/oauth.service';
import { bindingHash, signLaunch, signState } from '../../src/modules/inflow/oauth/state';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';
import { deleteSecrets, readSecret, rewriteSecret } from '../support/secrets';

// Track H Task 1: the Google OAuth authorization-code flow against scripts/mocks/routes/oauth.mjs, the locked refresh,
// and the revoked-grant path through a real sync run. Sync runs use the real `google_sheets` connector (Task 2) against
// scripts/mocks/routes/google-sheets.mjs, whose bearer is the access token the OAuth mock issued.
/** The env the app under test was built from: the explicit secret, else the test constant `parseEnv` falls back to; never undefined. */
function oauthStateSecretOrThrow(): string {
  const v = process.env.OAUTH_STATE_SECRET;
  if (v) return v;
  if (process.env.NODE_ENV === 'test') return DEV_OAUTH_STATE_SECRET;
  throw new Error('OAUTH_STATE_SECRET is not set (and NODE_ENV is not test, so there is no default)');
}

describe('[inflow] OAuth flow', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let mocks: Mocks;
  let svc: InflowOAuthService;
  let ws: string;
  let slug: string;
  let table: TableDTO;
  let gs: InflowConnection;
  const col: Record<string, string> = {};
  const secret = process.env.OAUTH_STATE_SECRET ?? oauthStateSecretOrThrow();
  const internalSecret = process.env.INTERNAL_TOKEN_SECRET as string;
  const oauthBase = (): string => `${mocks.url}/oauth/google`;
  const admin = (path: string, method = 'POST'): Promise<Response> => fetch(`${oauthBase()}/_admin/${path}`, { method });
  const stats = async (): Promise<{ refreshCalls: number; codeCalls: number }> => (await admin('stats', 'GET')).json() as Promise<{ refreshCalls: number; codeCalls: number }>;

  const newConnection = (name = 'Sheets'): Promise<InflowConnection> =>
    makeConnection(ws, { connectorKey: 'google_sheets', name, config: { spreadsheetId: 'oauth-sheet' } }, { by: 'bob' });
  const oauthMeta = async (id: string): Promise<Record<string, unknown> | null> =>
    (await adminSql<{ oauth: Record<string, unknown> | null }>(`select oauth from public.inflow_connections where id = $1`, [id]))[0]!.oauth;
  const vaultTokens = async (id: string): Promise<{ access_token: string; refresh_token: string; expires_at: string } | null> => {
    const s = await readSecret(`inflow:${ws}:oauth:${id}`);
    return s ? (JSON.parse(s) as { access_token: string; refresh_token: string; expires_at: string }) : null;
  };
  const expireToken = async (id: string, inSeconds = -10): Promise<void> => {
    const tok = await vaultTokens(id);
    await rewriteSecret(`inflow:${ws}:oauth:${id}`, JSON.stringify({ ...tok, expires_at: new Date(Date.now() + inSeconds * 1000).toISOString() }));
  };
  const COOKIE = 'wb_oauth_google';
  /** The browser-binding cookie `start` set, by authorize URL and by the state inside it (what a browser would send back). */
  const cookies = new Map<string, string>();
  const stateOf = (pathOrUrl: string): string => new URL(pathOrUrl, 'http://x').searchParams.get('state') as string;
  const pathOf = (u: string): string => `${new URL(u).pathname}${new URL(u).search}`;
  /** `start` answers the launch URL (no cookie); the browser's top-level hop to it sets the cookie and redirects to the provider. */
  const startRaw = async (id: string, as_: 'bob' | 'alice' | 'carol' = 'bob'): Promise<{ url: string; setCookie: string[]; launchUrl: string }> => {
    const res = await as(as_).get(`/v1/inflow/oauth/google/start?connectionId=${id}`).expect(200);
    expect(res.headers['set-cookie']).toBeUndefined(); // the builder's fetch is cross-origin: a cookie here would never be stored
    const launchUrl = (res.body as { url: string }).url;
    const hop = await t.http.get(pathOf(launchUrl));
    expect(hop.status).toBe(302);
    const setCookie = (hop.headers['set-cookie'] ?? []) as unknown as string[];
    const url = hop.headers.location as string;
    const mine = setCookie.find((c) => c.startsWith(`${COOKIE}=`));
    if (mine) cookies.set(stateOf(url), mine.split(';')[0]!);
    return { url, setCookie, launchUrl };
  };
  const start = async (id: string, as_: 'bob' | 'alice' | 'carol' = 'bob'): Promise<string> => (await startRaw(id, as_)).url;
  /** The callback as the browser would call it: with the cookie from `start` unless `cookie` says otherwise (null: none). */
  const callbackAt = (path: string, cookie?: string | null) => {
    const c = cookie === undefined ? cookies.get(stateOf(path)) : cookie;
    const req = t.http.get(path);
    return c ? req.set('Cookie', c) : req;
  };
  /** The mock's authorize answers 302 to our callback; follow that one hop into the in-process app. */
  const followToCallback = async (url: string, cookie?: string | null): Promise<{ status: number; location: string | undefined; setCookie: string[] }> => {
    const hop = await fetch(url, { redirect: 'manual' });
    expect(hop.status).toBe(302);
    const target = new URL(hop.headers.get('location') as string);
    const cb = await callbackAt(`${target.pathname}${target.search}`, cookie === undefined ? cookies.get(stateOf(url)) : cookie);
    return { status: cb.status, location: cb.headers.location as string | undefined, setCookie: (cb.headers['set-cookie'] ?? []) as unknown as string[] };
  };
  const toCallback = followToCallback;
  const connect = async (id: string): Promise<void> => {
    const cb = await toCallback(await start(id));
    expect(cb.location).toContain('oauth=connected');
  };
  // pinned into the app's env below: `process.env` is restored after the module compiles, so the stack file cannot be relied on
  const BUILDER_URL = 'http://127.0.0.1:59001';
  const builder = (): string => BUILDER_URL;

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: { BUILDER_URL, GOOGLE_OAUTH_BASE: `${mocks.url}/oauth/google`, GOOGLE_API_BASE: `${mocks.url}/google-sheets`, GOOGLE_CLIENT_ID: 'test-google-client', GOOGLE_CLIENT_SECRET: 'test-google-secret-abcdef' },
      providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, timeoutMs: 5_000 } }],
    });
    svc = t.app.get(InflowOAuthService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    slug = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws]))[0]!.slug;
    table = await makeTable(ws, 'alice', 'oauth_target', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }), colReq('text', { key: 'name', label: 'Name' })]);
    for (const c of table.columns) col[c.key] = c.id;
  });
  afterAll(async () => {
    await deleteSecrets(`inflow:${ws}:%`);
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await admin('reset');
    await mocks.reset();
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`);
    await adminSql(`delete from public.dead_letters where queue = 'inflow_dlq'`);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_events'`);
    gs = await newConnection(`Sheets ${Math.random().toString(36).slice(2, 8)}`);
  });

  test('start → mock authorize → callback stores tokens in the secret store and marks connected', async () => {
    const url = await start(gs.id);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`${oauthBase()}/o/oauth2/v2/auth`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      response_type: 'code', client_id: 'test-google-client', access_type: 'offline', prompt: 'consent',
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      redirect_uri: `${process.env.PLATFORM_PUBLIC_URL}/v1/inflow/oauth/google/callback`,
    });
    expect(url).not.toContain('test-google-secret');
    const cb = await toCallback(url);
    expect(cb.status).toBe(302);
    expect(cb.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=connected`);
    const conn = ((await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`)).body as InflowConnection[]).find((c) => c.id === gs.id)!;
    expect(conn.oauth).toEqual({ connected: true, expiresAt: expect.any(String) });
    expect(JSON.stringify(conn)).not.toMatch(/access_token|refresh_token|at-google|rt-google/);
    expect(await vaultTokens(gs.id)).toMatchObject({ access_token: expect.stringMatching(/^at-google/), refresh_token: expect.stringMatching(/^rt-google/), expires_at: expect.any(String) });
    // the connection row holds only metadata, never a token; the nonce is gone
    const meta = await oauthMeta(gs.id);
    expect(meta).toMatchObject({ provider: 'google', connected: true, scope: expect.any(String) });
    expect(JSON.stringify(meta)).not.toMatch(/at-google|rt-google/);
    expect(meta?.pendingNonce ?? null).toBeNull();
  });

  test.each([['deleting', "status = 'deleting', purge_after = 'infinity'"], ['suspended', "status = 'suspended', status_reason = 'x'"]])(
    '[security] a callback into a %s workspace is refused before the code exchange: no provider call, no tokens, the fallback redirect (SP-CB-07)',
    async (_name, set) => {
      const url = await start(gs.id);
      const before = await stats();
      const tokensBefore = await vaultTokens(gs.id);
      await adminSql(`update public.workspaces set ${set}, status_changed_at = now() where id = $1`, [ws]);
      try {
        const cb = await toCallback(url);
        expect(cb.status).toBe(302);
        expect(cb.location).toBe(`${builder()}/?oauth=error&reason=invalid_state`); // nothing about the workspace is revealed
        expect((await stats()).codeCalls).toBe(before.codeCalls);
        expect(await vaultTokens(gs.id)).toEqual(tokensBefore);
      } finally {
        await adminSql(`update public.workspaces set status = 'active', status_reason = null, purge_after = null where id = $1`, [ws]);
      }
    },
  );

  test('replayed state (nonce consumed) → redirect oauth=error&reason=invalid_state, tokens unchanged', async () => {
    const url = await start(gs.id);
    const hop = await fetch(url, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    const path = `${target.pathname}${target.search}`;
    expect((await callbackAt(path, cookies.get(stateOf(url)))).headers.location).toContain('oauth=connected');
    const before = await vaultTokens(gs.id);
    const again = await callbackAt(path, cookies.get(stateOf(url)));
    expect(again.status).toBe(302);
    expect(again.headers.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=error&reason=invalid_state`);
    expect(await vaultTokens(gs.id)).toEqual(before);
    expect((await stats()).codeCalls).toBe(1);
  });

  test('a newer start invalidates the older state (one pending nonce per connection)', async () => {
    const firstUrl = await start(gs.id);
    const first = await fetch(firstUrl, { redirect: 'manual' });
    await start(gs.id);
    const target = new URL(first.headers.get('location') as string);
    const cb = await callbackAt(`${target.pathname}${target.search}`, cookies.get(stateOf(firstUrl)));
    expect(cb.headers.location).toContain('reason=invalid_state');
    expect(await vaultTokens(gs.id)).toBeNull();
  });

  test('state for a connection in another workspace, for a connection of another connector, or by a user without manage_inflow → invalid_state', async () => {
    const nonce = 'n-forged';
    const b = bindingHash('forged-binding');
    const exp = Math.floor(Date.now() / 1000) + 300;
    const other = (await makeWorkspace('alice')).id;
    const otherConn = await makeConnection(other, { connectorKey: 'google_sheets', name: 'Other', config: { spreadsheetId: 'oauth-sheet' } });
    const restConn = await makeConnection(ws, { connectorKey: 'rest', name: 'Rest', config: { baseUrl: 'https://api.example.com', auth: 'none' } }, { by: 'bob' });
    for (const id of [gs.id, restConn.id]) await adminSql(`update public.inflow_connections set oauth = $2::jsonb where id = $1`, [id, JSON.stringify({ provider: 'google', connected: false, pendingNonce: nonce })]);
    await adminSql(`update public.inflow_connections set oauth = $2::jsonb where id = $1`, [otherConn.id, JSON.stringify({ provider: 'google', connected: false, pendingNonce: nonce })]);
    const cases: [string, Parameters<typeof signState>[0]][] = [
      ['connection of another workspace (w points at ws)', { c: otherConn.id, w: ws, u: SEED.users.bob, p: 'google', n: nonce, b, exp }],
      ['non-google_sheets connection', { c: restConn.id, w: ws, u: SEED.users.bob, p: 'google', n: nonce, b, exp }],
      ['a plain member (no manage_inflow)', { c: gs.id, w: ws, u: SEED.users.carol, p: 'google', n: nonce, b, exp }],
      ['a user outside the workspace', { c: gs.id, w: ws, u: SEED.users.zed, p: 'google', n: nonce, b, exp }],
    ];
    for (const [label, payload] of cases) {
      const cb = await callbackAt(`/v1/inflow/oauth/google/callback?code=x&state=${encodeURIComponent(signState(payload, secret))}`, `${COOKIE}=forged-binding`);
      expect([label, cb.status, cb.headers.location]).toEqual([label, 302, expect.stringContaining('oauth=error&reason=invalid_state')]);
    }
    expect(await vaultTokens(gs.id)).toBeNull();
    expect((await stats()).codeCalls).toBe(0); // refused before the provider was called
  });

  test('[FF4] a state or launch token signed with INTERNAL_TOKEN_SECRET is refused (separate OAuth-state key)', async () => {
    expect(internalSecret).toBeTruthy();
    expect(internalSecret).not.toBe(secret);
    const nonce = 'n-internal';
    const b = 'bind-internal';
    const exp = Math.floor(Date.now() / 1000) + 300;
    const state = signState({ c: gs.id, w: ws, u: SEED.users.bob, p: 'google', n: nonce, b: bindingHash(b), exp }, internalSecret);
    const cb = await callbackAt(`/v1/inflow/oauth/google/callback?code=x&state=${encodeURIComponent(state)}`, `${COOKIE}=${b}`);
    expect([cb.status, cb.headers.location]).toEqual([302, `${builder()}/?oauth=error&reason=invalid_state`]);
    expect((await stats()).codeCalls).toBe(0);
    const launch = signLaunch({ p: 'google', b, to: 'https://evil.example/', exp }, internalSecret);
    const l = await t.http.get(`/v1/inflow/oauth/google/launch?t=${encodeURIComponent(launch)}`);
    expect(l.headers.location ?? '').not.toContain('evil.example');
  });

  test('an undecodable or badly signed state redirects to the no-workspace fallback', async () => {
    const good = signState({ c: gs.id, w: ws, u: SEED.users.bob, p: 'google', n: 'x', b: bindingHash('x'), exp: Math.floor(Date.now() / 1000) + 300 }, secret);
    for (const state of ['garbage', good.slice(0, -2) + 'xx', '']) {
      const cb = await t.http.get(`/v1/inflow/oauth/google/callback?code=x&state=${encodeURIComponent(state)}`);
      expect([cb.status, cb.headers.location]).toEqual([302, `${builder()}/?oauth=error&reason=invalid_state`]);
    }
    const noState = await t.http.get('/v1/inflow/oauth/google/callback?code=x');
    expect(noState.headers.location).toBe(`${builder()}/?oauth=error&reason=invalid_state`);
  });

  test('the provider denying consent (no code) redirects with token_exchange_failed and burns the nonce', async () => {
    const denyUrl = await start(gs.id);
    const hop = await fetch(denyUrl, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    const state = target.searchParams.get('state') as string;
    const cb = await callbackAt(`/v1/inflow/oauth/google/callback?error=access_denied&state=${encodeURIComponent(state)}`, cookies.get(stateOf(denyUrl)));
    expect(cb.headers.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=error&reason=token_exchange_failed`);
    const replay = await callbackAt(`${target.pathname}${target.search}`, cookies.get(stateOf(denyUrl)));
    expect(replay.headers.location).toContain('reason=invalid_state');
  });

  test('a failing code exchange redirects with token_exchange_failed and leaks neither the code nor the client secret (response, logs, run error)', async () => {
    await admin('echo?on=1'); // the mock's 400 body echoes the received code and client_secret
    const logged: string[] = [];
    const spies = (['error', 'warn', 'log', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a))));
    try {
      const failUrl = await start(gs.id);
      const hop = await fetch(failUrl, { redirect: 'manual' });
      const target = new URL(hop.headers.get('location') as string);
      const state = target.searchParams.get('state') as string;
      const cb = await callbackAt(`/v1/inflow/oauth/google/callback?code=not-a-real-code&state=${encodeURIComponent(state)}`, cookies.get(stateOf(failUrl)));
      expect(cb.status).toBe(302);
      expect(cb.headers.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=error&reason=token_exchange_failed`);
      expect(await vaultTokens(gs.id)).toBeNull();
      expect((await stats()).codeCalls).toBe(1);
      expect(logged.length).toBeGreaterThan(0); // the failure was logged...
      expect(logged.join('\n') + cb.headers.location).not.toMatch(/not-a-real-code|test-google-secret/); // ...without either secret
      // the refresh path: a rejected refresh token echoed back must not reach the run error or the logs either
      await connect(gs.id);
      await expireToken(gs.id);
      await admin('revoke');
      const refreshToken = (await vaultTokens(gs.id))!.refresh_token;
      const run = await runOnce(await makeGsSync(gs));
      expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('oauth_revoked') });
      expect(`${run.error}${logged.join('\n')}`).not.toMatch(new RegExp(`${refreshToken}|test-google-secret`));
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
  });

  test('missing or wrong browser-binding cookie → invalid_state, nonce kept, nothing stored and the provider is not called; the right cookie then succeeds', async () => {
    const bindUrl = await start(gs.id);
    const good = cookies.get(stateOf(bindUrl)) as string;
    const hop = await fetch(bindUrl, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    const path = `${target.pathname}${target.search}`;
    for (const cookie of [null, `${COOKIE}=not-the-binding`, 'other=1']) {
      const cb = await callbackAt(path, cookie);
      expect([cookie, cb.status, cb.headers.location]).toEqual([cookie, 302, expect.stringContaining('oauth=error&reason=invalid_state')]);
    }
    expect(await vaultTokens(gs.id)).toBeNull();
    expect((await stats()).codeCalls).toBe(0);
    expect(((await oauthMeta(gs.id)) as { pendingNonce?: string }).pendingNonce).toEqual(expect.any(String)); // a hostile visit did not burn the victim's nonce
    const ok = await callbackAt(path, good);
    expect(ok.headers.location).toContain('oauth=connected');
  });

  test('launch sets an httpOnly SameSite=Lax cookie scoped to the callback route; the callback clears it', async () => {
    const { url, setCookie } = await startRaw(gs.id);
    const c = setCookie.find((x) => x.startsWith(`${COOKIE}=`)) as string;
    expect(c).toBeDefined();
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/SameSite=Lax/i);
    expect(c).toContain('Path=/v1/inflow/oauth/google/callback');
    if ((process.env.PLATFORM_PUBLIC_URL as string).startsWith('https:')) expect(c).toMatch(/Secure/i);
    else expect(c).not.toMatch(/Secure/i);
    expect(url).not.toContain(c.split(';')[0]!.split('=')[1]!); // the state carries only a hash of it
    const cb = await followToCallback(url);
    expect(cb.location).toContain('oauth=connected');
    const cleared = cb.setCookie.find((x) => x.startsWith(`${COOKIE}=`)) as string;
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/i);
    expect(cleared).toContain('Path=/v1/inflow/oauth/google/callback');
  });

  test('start → launch → mock authorize → callback with a cookie jar built only from the launch response connects (no cookie injected by hand)', async () => {
    const res = await as('bob').get(`/v1/inflow/oauth/google/start?connectionId=${gs.id}`).expect(200);
    const launchUrl = (res.body as { url: string }).url;
    expect(new URL(launchUrl).origin).toBe(new URL(process.env.PLATFORM_PUBLIC_URL as string).origin);
    expect(new URL(launchUrl).pathname).toBe('/v1/inflow/oauth/google/launch');
    expect(launchUrl).not.toContain('test-google-secret');
    // the browser's top-level navigation: no Authorization header, no cookies yet
    const launch = await t.http.get(pathOf(launchUrl));
    expect(launch.status).toBe(302);
    const jar = new Map<string, string>();
    for (const c of (launch.headers['set-cookie'] ?? []) as unknown as string[]) jar.set(c.split('=')[0]!, c.split(';')[0]!);
    expect([...jar.keys()]).toEqual([COOKIE]);
    const authorize = launch.headers.location as string;
    expect(authorize.startsWith(`${oauthBase()}/o/oauth2/v2/auth?`)).toBe(true);
    const hop = await fetch(authorize, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    const cb = await t.http.get(`${target.pathname}${target.search}`).set('Cookie', [...jar.values()].join('; '));
    expect(cb.headers.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=connected`);
    expect(await vaultTokens(gs.id)).not.toBeNull();
  });

  test('launch with a tampered, expired, foreign-provider or missing token redirects to the builder with invalid_state and sets no cookie', async () => {
    const good = new URL((await as('bob').get(`/v1/inflow/oauth/google/start?connectionId=${gs.id}`).expect(200)).body.url as string).searchParams.get('t') as string;
    const [body, sig] = good.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), to: 'https://evil.example/' })).toString('base64url');
    const expired = signLaunch({ p: 'google', b: 'x', to: 'https://evil.example/', exp: Math.floor(Date.now() / 1000) - 5 }, secret);
    const wrongProvider = signLaunch({ p: 'other', b: 'x', to: 'https://evil.example/', exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    for (const q of [`t=${forged}.${sig}`, `t=${body}.${sig.slice(0, -2)}xx`, `t=${expired}`, `t=${wrongProvider}`, 't=', '']) {
      const r = await t.http.get(`/v1/inflow/oauth/google/launch?${q}`);
      expect([q.slice(0, 12), r.status, r.headers.location, r.headers['set-cookie']]).toEqual([q.slice(0, 12), 302, `${builder()}/?oauth=error&reason=invalid_state`, undefined]);
    }
    expect(await vaultTokens(gs.id)).toBeNull();
  });

  test('start by a caller that is not a signed-in user is refused', async () => {
    const ctx = { workspaceId: ws, requestId: 'r-1', actor: { kind: 'system', userId: null, roles: [], attributes: {} } } as unknown as Parameters<InflowOAuthService['start']>[0];
    await expect(svc.start(ctx, 'google', gs.id)).rejects.toMatchObject({ code: 'forbidden' });
    expect(((await oauthMeta(gs.id)) as { pendingNonce?: string } | null)?.pendingNonce ?? null).toBeNull();
  });

  test('an absurd expires_in is clamped (no RangeError) and the connection still connects', async () => {
    await admin('expires?seconds=1e20');
    await connect(gs.id);
    expect(new Date((await vaultTokens(gs.id))!.expires_at).getTime()).toBeGreaterThan(Date.now() + 86_400_000);
  });

  test('a reconnect that lands during an in-flight refresh (even one the provider rejects) keeps the new tokens and clears the error', async () => {
    await connect(gs.id);
    const old = await vaultTokens(gs.id);
    await expireToken(gs.id);
    await admin('revoke'); // the old refresh token is dead: the in-flight refresh will end in invalid_grant
    await admin('delay?ms=700');
    const refreshing = svc.getAccessToken(ws, gs.id).then(() => 'ok', (e: unknown) => (e as { code?: string }).code);
    await new Promise((r) => setTimeout(r, 150));
    const cb = await toCallback(await start(gs.id)); // reconnect: its store step waits for the refresh to finish
    expect(cb.location).toContain('oauth=connected');
    expect(await refreshing).toBe('oauth_revoked');
    const now = await vaultTokens(gs.id);
    expect(now!.refresh_token).not.toBe(old!.refresh_token);
    expect(new Date(now!.expires_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(await oauthMeta(gs.id)).toMatchObject({ connected: true });
    const row = (await adminSql<{ status: string | null }>(`select status from public.inflow_connections where id = $1`, [gs.id]))[0]!;
    expect(row.status).toBeNull();
    await admin('delay?ms=0');
    expect(await svc.getAccessToken(ws, gs.id)).toBe(now!.access_token);
  });

  test('a start during an in-flight refresh keeps its pendingNonce (the refresh does not write a stale copy of the metadata)', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    await admin('delay?ms=700');
    const refreshing = svc.getAccessToken(ws, gs.id);
    await new Promise((r) => setTimeout(r, 150));
    await start(gs.id);
    await refreshing;
    const meta = (await oauthMeta(gs.id)) as { pendingNonce?: string | null; connected?: boolean };
    expect(meta.pendingNonce).toEqual(expect.any(String));
    expect(meta.connected).toBe(true);
    expect((await stats()).refreshCalls).toBe(1);
  });

  test('an expired state at the callback → fallback invalid_state, nothing stored', async () => {
    const b = 'expired-binding';
    const nonce = 'n-expired';
    await adminSql(`update public.inflow_connections set oauth = $2::jsonb where id = $1`, [gs.id, JSON.stringify({ provider: 'google', connected: false, pendingNonce: nonce })]);
    const state = signState({ c: gs.id, w: ws, u: SEED.users.bob, p: 'google', n: nonce, b: bindingHash(b), exp: Math.floor(Date.now() / 1000) - 5 }, secret);
    const cb = await callbackAt(`/v1/inflow/oauth/google/callback?code=x&state=${encodeURIComponent(state)}`, `${COOKIE}=${b}`);
    expect([cb.status, cb.headers.location]).toEqual([302, `${builder()}/?oauth=error&reason=invalid_state`]);
    expect(await vaultTokens(gs.id)).toBeNull();
    expect((await stats()).codeCalls).toBe(0);
  });

  test('a member who lost manage_inflow between start and callback (real role change) → invalid_state, nothing stored', async () => {
    const roleUrl = await start(gs.id, 'bob');
    await as('alice').patch(`/v1/workspaces/${ws}/members/${SEED.users.bob}`).send({ role: 'member' }).expect(200);
    try {
      const cb = await followToCallback(roleUrl);
      expect(cb.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=error&reason=invalid_state`);
      expect(await vaultTokens(gs.id)).toBeNull();
      expect((await stats()).codeCalls).toBe(0);
    } finally {
      await as('alice').patch(`/v1/workspaces/${ws}/members/${SEED.users.bob}`).send({ role: 'admin' }).expect(200);
    }
  });

  test('a grant without the spreadsheets.readonly scope → token_exchange_failed and nothing is stored', async () => {
    await admin('scope?value=openid%20email');
    const cb = await toCallback(await start(gs.id));
    expect(cb.location).toBe(`${builder()}/w/${slug}/connections?connection=${gs.id}&oauth=error&reason=token_exchange_failed`);
    expect(await vaultTokens(gs.id)).toBeNull();
    expect(((await oauthMeta(gs.id)) as { connected?: boolean }).connected).toBe(false);
  });

  test('a newer start between the code exchange and the store keeps its pendingNonce', async () => {
    const firstUrl = await start(gs.id);
    const hop = await fetch(firstUrl, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    await admin('delay?ms=600'); // the code exchange is slow: a second start lands meanwhile
    const cbP = callbackAt(`${target.pathname}${target.search}`, cookies.get(stateOf(firstUrl))).then((r) => r);
    await new Promise((r) => setTimeout(r, 200));
    await start(gs.id);
    const cb = await cbP;
    expect(cb.headers.location).toContain('oauth=connected');
    expect(((await oauthMeta(gs.id)) as { pendingNonce?: string | null }).pendingNonce).toEqual(expect.any(String));
  });

  test('start without manage_inflow → 403; for a non-OAuth connection → 422 invalid_config; unknown provider → 404', async () => {
    const denied = await as('carol').get(`/v1/inflow/oauth/google/start?connectionId=${gs.id}`);
    expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
    const rest = await makeConnection(ws, { connectorKey: 'rest', name: 'Rest2', config: { baseUrl: 'https://api.example.com', auth: 'none' } }, { by: 'bob' });
    const bad = await as('bob').get(`/v1/inflow/oauth/google/start?connectionId=${rest.id}`);
    expect([bad.status, bad.body.code]).toEqual([422, 'invalid_config']);
    const unknown = await as('bob').get(`/v1/inflow/oauth/nope/start?connectionId=${gs.id}`);
    expect([unknown.status, unknown.body.code]).toEqual([404, 'not_found']);
    const unknownNoPerm = await as('carol').get(`/v1/inflow/oauth/nope/start?connectionId=${gs.id}`);
    expect([unknownNoPerm.status, unknownNoPerm.body.code]).toEqual([404, 'not_found']);
    const missing = await as('bob').get('/v1/inflow/oauth/google/start');
    expect([missing.status, missing.body.code]).toEqual([404, 'not_found']);
  });

  test('getAccessToken returns the stored token while it has more than 60 s left and never calls the provider', async () => {
    await connect(gs.id);
    const tok = await vaultTokens(gs.id);
    expect(await svc.getAccessToken(ws, gs.id)).toBe(tok!.access_token);
    await expireToken(gs.id, 30); // inside the 60 s window: refreshed
    const next = await svc.getAccessToken(ws, gs.id);
    expect(next).not.toBe(tok!.access_token);
    expect((await stats()).refreshCalls).toBe(1);
    expect(new Date((await vaultTokens(gs.id))!.expires_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(((await oauthMeta(gs.id)) as { expiresAt: string }).expiresAt).toBe((await vaultTokens(gs.id))!.expires_at);
  });

  test('concurrent refreshes call the token endpoint once', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    await admin('delay?ms=300');
    const [a, b, c] = await Promise.all([svc.getAccessToken(ws, gs.id), svc.getAccessToken(ws, gs.id), svc.getAccessToken(ws, gs.id)]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect((await stats()).refreshCalls).toBe(1);
  });

  test('refresh response without refresh_token keeps the old one', async () => {
    await connect(gs.id);
    const before = await vaultTokens(gs.id);
    await expireToken(gs.id);
    await svc.getAccessToken(ws, gs.id);
    const after = await vaultTokens(gs.id);
    expect(after!.refresh_token).toBe(before!.refresh_token);
    expect(after!.access_token).not.toBe(before!.access_token);
  });

  test('an unconnected connection has no token: oauth_not_connected, nothing is fetched', async () => {
    await expect(svc.getAccessToken(ws, gs.id)).rejects.toMatchObject({ code: 'oauth_not_connected', retryable: false });
    expect((await stats()).refreshCalls).toBe(0);
  });

  test('a sync run authenticates with the connection access token and refreshes an expired one on the way', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    const sync = await makeGsSync(gs);
    const run = await runOnce(sync);
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    expect((await stats()).refreshCalls).toBe(1);
    const reqs = ((await mocks.requests()) as { path: string; headers: Record<string, string> }[]).filter((r) => r.path.startsWith('/google-sheets/v4/'));
    expect(reqs.length).toBeGreaterThan(0);
    for (const r of reqs) expect(r.headers.authorization).toBe(`Bearer ${(await vaultTokens(gs.id))!.access_token}`);
  });

  test('revoked refresh token: run fails once with oauth_revoked, connection status error + connected false, alert sent, no retries', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    await admin('revoke');
    const sync = await makeGsSync(gs);
    const run = await runOnce(sync);
    expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('oauth_revoked') });
    expect((await stats()).refreshCalls).toBe(1); // one refresh call: a non-retryable failure is not retried
    // the page message was delivered once and consumed (no live row left, none redelivered under a new generation), nothing dead-lettered
    expect(await adminSql(`select 1 from public.queue_outbox where queue = 'inflow_jobs' and message->'payload'->>'runId' = $1 and (generation > 0 or state in ('pending', 'dispatched'))`, [run.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq'`)).toHaveLength(0);
    const conn = ((await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`)).body as InflowConnection[]).find((c) => c.id === gs.id)!;
    expect(conn.status).toBe('error');
    expect(conn.oauth).toMatchObject({ connected: false });
    const alerts = await adminSql<{ n: string }>(`select count(*) n from public.notifications where workspace_id = $1 and kind = 'inflow' and body like '%oauth_revoked%'`, [ws]);
    expect(Number(alerts[0]!.n)).toBeGreaterThan(0);
    // once revoked, later calls fail fast without asking the provider again
    await expect(svc.getAccessToken(ws, gs.id)).rejects.toMatchObject({ code: 'oauth_revoked', retryable: false });
    expect((await stats()).refreshCalls).toBe(1);
    // and the error never carries a token
    expect(run.error).not.toMatch(/rt-google|at-google/);
  });

  test('a 5xx from the token endpoint during refresh is retryable and does not mark the connection errored', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    const before = await vaultTokens(gs.id);
    await admin('fail?status=503');
    await expect(svc.getAccessToken(ws, gs.id)).rejects.toMatchObject({ retryable: true, status: 503 });
    const conn = ((await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`)).body as InflowConnection[]).find((c) => c.id === gs.id)!;
    expect(conn.status).not.toBe('error');
    expect(conn.oauth).toMatchObject({ connected: true });
    expect(await vaultTokens(gs.id)).toEqual(before);
    await admin('fail?status=0'); // the provider recovers: the next call refreshes
    expect(await svc.getAccessToken(ws, gs.id)).toMatch(/^at-google/);
  });

  test('a refresh response without access_token fails non-retryably as oauth_refresh_failed, not revoked; without scope it keeps the stored one', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    const before = await vaultTokens(gs.id);
    await admin('omit?field=access_token');
    await expect(svc.getAccessToken(ws, gs.id)).rejects.toMatchObject({ code: 'oauth_refresh_failed', retryable: false });
    expect(await vaultTokens(gs.id)).toEqual(before);
    const conn = ((await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`)).body as InflowConnection[]).find((c) => c.id === gs.id)!;
    expect(conn.status).not.toBe('error');
    await admin('omit?field=scope');
    const scopeBefore = ((await oauthMeta(gs.id)) as { scope: string }).scope;
    expect(await svc.getAccessToken(ws, gs.id)).toMatch(/^at-google/);
    expect(((await oauthMeta(gs.id)) as { scope: string }).scope).toBe(scopeBefore);
  });

  test('peekAccessToken returns the stored token without refreshing or calling the provider', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    const stored = (await vaultTokens(gs.id))!.access_token;
    expect(await svc.peekAccessToken(ws, gs.id)).toBe(stored);
    expect((await stats()).refreshCalls).toBe(0);
    expect(await svc.peekAccessToken(ws, (await newConnection('none')).id)).toBeNull();
  });

  test('reconnecting after a revoke restores the connection', async () => {
    await connect(gs.id);
    await expireToken(gs.id);
    await admin('revoke');
    await expect(svc.getAccessToken(ws, gs.id)).rejects.toMatchObject({ code: 'oauth_revoked' });
    await admin('reset');
    await connect(gs.id);
    const conn = ((await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`)).body as InflowConnection[]).find((c) => c.id === gs.id)!;
    expect(conn.oauth).toMatchObject({ connected: true });
    expect(await svc.getAccessToken(ws, gs.id)).toMatch(/^at-google/);
  });

  test('deleting the connection removes the stored tokens', async () => {
    await connect(gs.id);
    await as('bob').delete(`/v1/inflow/connections/${gs.id}`).expect(204);
    expect(await vaultTokens(gs.id)).toBeNull();
  });

  // --- helpers that need the run plumbing -----------------------------------------------------------------------
  async function makeGsSync(c: InflowConnection): Promise<InflowSync> {
    await fetch(`${mocks.url}/google-sheets/_admin/sheet`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Vendors', values: [['id', 'name'], ['1', 'Alpha'], ['2', 'Beta']] }),
    });
    return makeSync(
      table.id, c.id,
      { stream: 'rows', params: { range: 'Vendors!A:B' }, mapping: [{ source: '$.id', columnId: col.ext_id! }, { source: '$.name', columnId: col.name! }], upsertKeyColumnId: col.ext_id! },
      { by: 'bob' },
    );
  }
  async function runOnce(s: InflowSync) {
    await adminSql(`delete from ${'public.inflow_runs'} where sync_id = $1 and status in ('queued','running','paused')`, [s.id]);
    const started = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201);
    return runInflowToCompletion((started.body as { id: string }).id, { ignoreDelay: true });
  }
});
