import express from 'express';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { ENV } from './config/env';
import { AccessTokenVerifier } from './modules/auth/access-token.verifier';
import { ApiKeyAuthService } from './modules/api-keys/api-key-auth.service';
import { PlatformError } from './common/errors';
import { configureApp } from './setup';

/** The minimum of a Nest app that `configureApp` touches, backed by a real Express instance. */
function fakeApp(trusted: string | undefined, extra: Record<string, string> = {}): { app: INestApplication; http: express.Express } {
  const http = express();
  const env = { IDENTITY_TRUSTED_PROXIES: trusted, BUILDER_URL: 'http://b', OPS_URL: 'http://o', ADMIN_URL: 'http://a', ...extra };
  const app = {
    get: (token: unknown) => (token === ENV ? env : token === Logger ? {} : undefined),
    useLogger: jest.fn(),
    getHttpAdapter: () => ({ getInstance: () => http }),
    enableCors: jest.fn(),
    useWebSocketAdapter: jest.fn(),
    use: (...args: Parameters<express.Express['use']>) => http.use(...args),
    enableShutdownHooks: jest.fn(),
  };
  return { app: app as unknown as INestApplication, http };
}

describe('[security] configureApp applies Express trust proxy (IDENTITY_TRUSTED_PROXIES)', () => {
  test('the bootstrap sets `trust proxy` from IDENTITY_TRUSTED_PROXIES and req.ip follows it', async () => {
    const { app, http } = fakeApp('127.0.0.1, ::1');
    configureApp(app);
    expect(typeof http.get('trust proxy fn')).toBe('function');
    expect(http.get('trust proxy')).toEqual(['127.0.0.1', '::1']);
    http.get('/ip', (req, res) => void res.json({ ip: req.ip }));
    const r = await request(http).get('/ip').set('x-forwarded-for', '6.6.6.6, 203.0.113.9');
    expect((r.body as { ip: string }).ip).toBe('203.0.113.9');
  });
  test('a peer outside IDENTITY_TRUSTED_PROXIES cannot spoof req.ip through the bootstrap', async () => {
    const { app, http } = fakeApp('10.0.0.0/8'); // the test peer is loopback, so it is not trusted
    configureApp(app);
    http.get('/ip', (req, res) => void res.json({ ip: req.ip }));
    const r = await request(http).get('/ip').set('x-forwarded-for', '203.0.113.9');
    expect((r.body as { ip: string }).ip).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
  });
  test('unset IDENTITY_TRUSTED_PROXIES defaults to loopback', () => {
    const { app, http } = fakeApp(undefined);
    configureApp(app);
    expect(http.get('trust proxy')).toEqual(['127.0.0.1', '::1']);
  });
});

describe('[security] configureApp sends security headers on every API response', () => {
  async function get(extra: Record<string, string> = {}, path = '/json') {
    const { app, http } = fakeApp(undefined, extra);
    configureApp(app);
    http.get('/json', (_req, res) => void res.json({ ok: true }));
    return request(http).get(path);
  }
  test('JSON answers keep their body and content type and carry the framing, sniffing, referrer and permissions headers', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(r.headers['permissions-policy']).toMatch(/camera=\(\), geolocation=\(\), microphone=\(\)/);
    expect(r.headers['content-security-policy']).toBe("frame-ancestors 'none'");
  });
  test('the full policy is Report-Only by default and enforced with CSP_ENFORCE=true', async () => {
    const ro = await get();
    expect(ro.headers['content-security-policy-report-only']).toBe("default-src 'none'; frame-ancestors 'none'");
    const on = await get({ CSP_ENFORCE: 'true' });
    expect(on.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(on.headers['content-security-policy-report-only']).toBeUndefined();
  });
  test('unknown routes carry them too, and the app adds no HSTS itself', async () => {
    const r = await get({}, '/nope');
    expect(r.status).toBe(404);
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['strict-transport-security']).toBeUndefined();
  });
});

describe('[security] configureApp reads a config plan at the larger limit for a signed-in caller only', () => {
  const GOOD = 'a.b.c';
  const LIVE_KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
  const DOWN = 'down.tok.en'; // the verifier cannot reach its key set
  const verifier = {
    verifyAccessToken: (t: string) =>
      t === GOOD ? Promise.resolve({ sub: 'u' }) : t === DOWN ? Promise.reject(new PlatformError('not_ready', 'Authentication is temporarily unavailable')) : Promise.reject(new PlatformError('unauthenticated', 'Session expired')),
  };
  const asked: Array<readonly string[] | undefined> = [];
  const keys = { isLiveKey: (k: string, _ip?: string, scopes?: readonly string[]) => (asked.push(scopes), Promise.resolve(k === LIVE_KEY)) };
  function build() {
    const { app, http } = fakeApp(undefined);
    (app as unknown as { get: (t: unknown) => unknown }).get = (token: unknown) => (token === ENV ? { BUILDER_URL: 'http://b', OPS_URL: 'http://o', ADMIN_URL: 'http://a' } : token === Logger ? {} : token === AccessTokenVerifier ? verifier : token === ApiKeyAuthService ? keys : undefined);
    configureApp(app);
    const size = (req: express.Request, res: express.Response): void => void res.json({ bytes: JSON.stringify(req.body).length });
    http.post('/v1/workspaces/:ws/config/plans', size);
    http.post('/v1/workspaces/:ws/config/diff', size);
    http.post('/v1/workspaces/:ws/config/push', size);
    http.post('/v1/workspaces/:ws/config/deployments', size);
    http.post('/v1/workspaces/:ws/config/secrets', size);
    return http;
  }
  const plan = { files: { 'a.yaml': 'x'.repeat(4 * 1024 * 1024) } }; // about 4 MB, over the ordinary 1 MB limit
  const PLAN = '/v1/workspaces/w1/config/plans';

  // each test sends 4 to 17 MB bodies through a real express stack: on a loaded CI host that outruns jest's 5 s default
  const SLOW = 30_000;

  test.each(['plans', 'diff', 'push', 'deployments'])('a 4 MB plan is accepted for a signed-in user on the %s route', async (path) => {
    const http = build();
    expect((await request(http).post(`/v1/workspaces/w1/config/${path}`).set('authorization', `Bearer ${GOOD}`).send(plan)).status).toBe(200);
  }, SLOW);
  test('a 4 MB plan is accepted for a live key, judged by the config scopes', async () => {
    const http = build();
    expect((await request(http).post(PLAN).set('authorization', `Bearer ${LIVE_KEY}`).send(plan)).status).toBe(200);
    expect(asked.at(-1)).toEqual(['config:plan', 'config:apply']); // the key is judged by the config scopes, not the migration one
  }, SLOW);
  test('a raw token without the Bearer prefix, and a non-POST, get the ordinary limit', async () => {
    const http = build();
    expect((await request(http).post(PLAN).set('authorization', GOOD).send(plan)).status).toBe(413);
    expect((await request(http).put(PLAN).set('authorization', `Bearer ${GOOD}`).send(plan)).status).toBe(413);
  }, SLOW);
  // #964: an expired or bad access token on a config route is a 401 before the body is read, not the 413 the ordinary limit would give a large plan
  test.each(['plans', 'diff', 'push', 'deployments'])('a large plan with a bad or expired access token is answered 401 unauthenticated, not 413, on the %s route', async (path) => {
    const http = build();
    const r = await request(http).post(`/v1/workspaces/w1/config/${path}`).set('authorization', 'Bearer bad.tok.en').send(plan);
    expect(r.status).toBe(401);
    expect((r.body as { error?: { code?: string } }).error?.code ?? (r.body as { code?: string }).code).toBe('unauthenticated');
    expect(JSON.stringify(r.body)).toContain('Session expired'); // the verifier's own message, not a generic one
  }, SLOW);
  test('an outage of the token check stays a 503 not_ready, never a 401 that would sign the user out', async () => {
    const http = build();
    for (const body of [plan, { files: {} }]) {
      const r = await request(http).post(PLAN).set('authorization', `Bearer ${DOWN}`).send(body);
      expect(r.status).toBe(503);
      expect((r.body as { error?: { code?: string } }).error?.code ?? (r.body as { code?: string }).code).toBe('not_ready');
    }
  }, SLOW);
  test('a small body with a bad access token on a config route is a 401 too, and a good token still reads the body', async () => {
    const http = build();
    expect((await request(http).post(PLAN).set('authorization', 'Bearer bad.tok.en').send({ files: {} })).status).toBe(401);
    expect((await request(http).post(PLAN).set('authorization', `Bearer ${GOOD}`).send({ files: {} })).status).toBe(200);
  });
  test('the same plan is refused as too large without a credential and with an unknown key (only a bad access token is a 401)', async () => {
    const http = build();
    for (const auth of [undefined, 'Bearer wb_', `Bearer wb_test_${'c'.repeat(10)}_${'d'.repeat(52)}`]) {
      const r = await (auth ? request(http).post(PLAN).set('authorization', auth) : request(http).post(PLAN)).send(plan);
      expect(r.status).toBe(413);
      expect((r.body as { error?: { code?: string } }).error?.code ?? (r.body as { code?: string }).code).toBe('payload_too_large');
    }
  }, SLOW);
  test('the larger limit is bounded and covers only those routes', async () => {
    const http = build();
    const huge = { files: { 'a.yaml': 'x'.repeat(17 * 1024 * 1024) } };
    expect((await request(http).post(PLAN).set('authorization', `Bearer ${GOOD}`).send(huge)).status).toBe(413);
    expect((await request(http).post('/v1/workspaces/w1/config/secrets').set('authorization', `Bearer ${GOOD}`).send(plan)).status).toBe(413);
    expect((await request(http).post('/v1/workspaces/w1/config/plans/extra').set('authorization', `Bearer ${GOOD}`).send(plan)).status).toBe(413);
  }, SLOW);
});
