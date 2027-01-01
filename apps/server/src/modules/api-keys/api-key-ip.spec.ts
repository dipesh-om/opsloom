import express from 'express';
import request from 'supertest';
import { applyTrustProxy } from '../../setup';
import { PlatformErrorFilter } from '../../common/error.filter';
import { ApiKeyAuthService, type ApiKeyStore } from './api-key-auth.service';
import { generateApiKey } from './api-key.format';

const BURST = 3;

/** The per-IP failure limiter behind a real Express app that went through `applyTrustProxy`, keyed on `req.ip` as the guard does. */
function build(trusted: string | undefined, ipOf: (req: express.Request) => string | undefined = (req) => req.ip) {
  const lookups: string[] = [];
  const store: ApiKeyStore = {
    lookup: async (prefix) => (lookups.push(prefix), []),
    touch: async () => undefined,
    recordFailure: async () => undefined,
    verifyAndRecord: async () => 'invalid',
  };
  const svc = new ApiKeyAuthService(store, { ipFailureBurst: BURST, ipFailuresPerMinute: BURST, lookupBurst: 10_000 });
  const app = express();
  applyTrustProxy(app, trusted);
  app.get('/k', (req, res) => {
    svc.authenticate(generateApiKey('test').key, 'r', ipOf(req)).then(
      () => void res.json({ ok: true }),
      (e: unknown) => new PlatformErrorFilter().catch(e, { switchToHttp: () => ({ getResponse: () => res }) } as never),
    );
  });
  return { app, lookups };
}

const hit = async (app: express.Express, xff?: string) => {
  const r = request(app).get('/k');
  return (xff ? r.set('x-forwarded-for', xff) : r).then((x) => x.status);
};

describe('[security] API key per-IP failure limit behind a proxy (FF4 N1)', () => {
  test('through a trusted proxy each client has its own budget: A exhausting its failures does not starve B', async () => {
    const { app, lookups } = build('127.0.0.1, ::1');
    for (let i = 0; i < BURST; i++) expect(await hit(app, '203.0.113.1')).toBe(401);
    expect(await hit(app, '203.0.113.1')).toBe(429);
    const before = lookups.length;
    expect(await hit(app, '203.0.113.2')).toBe(401); // B's lookup still goes through
    expect(lookups.length).toBe(before + 1);
    expect(await hit(app, '203.0.113.2')).toBe(401);
  });

  test('a peer outside the trusted proxies cannot pick a fresh bucket per request with X-Forwarded-For', async () => {
    const { app } = build('10.0.0.0/8'); // the test peer is loopback: untrusted
    for (let i = 0; i < BURST; i++) expect(await hit(app, `198.51.100.${i + 1}`)).toBe(401);
    expect(await hit(app, '198.51.100.99')).toBe(429); // keyed on the peer, not the spoofed header
  });

  test('the 429 carries Retry-After', async () => {
    const { app } = build('127.0.0.1');
    for (let i = 0; i < BURST; i++) await hit(app, '203.0.113.5');
    const r = await request(app).get('/k').set('x-forwarded-for', '203.0.113.5');
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('1');
    expect((r.body as { code: string }).code).toBe('rate_limited');
  });

  test.each([undefined, '', '   ', 'not-an-ip', 'unknown', '999.1.1.1'])('no usable client address (%j): the per-IP check is skipped, never a shared bucket', async (addr) => {
    const { app, lookups } = build('127.0.0.1', () => addr);
    for (let i = 0; i < BURST * 4; i++) expect(await hit(app)).toBe(401);
    expect(lookups).toHaveLength(BURST * 4);
  });
});
