import express, { type Express, type Request } from 'express';
import request from 'supertest';
import { applyTrustProxy } from '../../setup';
import { IdentityController } from './identity.controller';

/** An Express app configured the way `configureApp` does it (`applyTrustProxy`), echoing `req.ip` and the x-forwarded-for Better Auth would key on. */
function app(list: string | undefined): Express {
  const a = express();
  applyTrustProxy(a, list);
  a.get('/ip', (req: Request, res) => void res.json({ ip: req.ip }));
  const identity = {
    config: {},
    handler: () => Promise.resolve((req: Request) => void req.res?.json({ xff: req.headers['x-forwarded-for'] })),
  };
  const controller = new IdentityController(identity as never, {} as never);
  a.get('/v1/auth/key', (req, res) => controller.handle(req, res));
  return a;
}
const ipOf = async (a: Express, xff?: string): Promise<string> => {
  const r = request(a).get('/ip');
  return ((await (xff ? r.set('x-forwarded-for', xff) : r)).body as { ip: string }).ip;
};
const keyOf = async (a: Express, xff?: string): Promise<string> => {
  const r = request(a).get('/v1/auth/key');
  return ((await (xff ? r.set('x-forwarded-for', xff) : r)).body as { xff: string }).xff;
};
const LOOP = /^(::ffff:)?127\.0\.0\.1$|^::1$/;

describe('[security] client ip via Express trust proxy', () => {
  test('(a) a spoofed x-forwarded-for from an untrusted peer does not change the client ip', async () => {
    const a = app('10.0.0.0/8'); // the test peer is loopback, so it is not trusted here
    expect(await ipOf(a, '1.2.3.4')).toMatch(LOOP);
    expect(await ipOf(a, '6.6.6.6, 1.2.3.4')).toMatch(LOOP);
    expect(await keyOf(a, '1.2.3.4')).toBe('127.0.0.1');
  });
  test('(b) from a trusted peer the right-most untrusted hop is the client; spoofed left entries are ignored', async () => {
    const a = app('127.0.0.1, ::1, 10.0.0.0/8');
    expect(await ipOf(a, '203.0.113.9')).toBe('203.0.113.9');
    expect(await ipOf(a, '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
    expect(await ipOf(a, '6.6.6.6, 203.0.113.9, 10.1.1.1, 10.2.2.2')).toBe('203.0.113.9');
    expect(await keyOf(a, '6.6.6.6, 203.0.113.9, 10.1.1.1')).toBe('203.0.113.9');
  });
  test('(b) a trusted peer without the header is the peer itself', async () => {
    expect(await ipOf(app('127.0.0.1, ::1'))).toMatch(LOOP);
  });
  test('(c) the rate-limit key has no ::ffff: prefix, as before', async () => {
    expect(await keyOf(app('10.0.0.0/8'))).toBe('127.0.0.1');
    expect(await keyOf(app('127.0.0.1, ::1'), '::ffff:203.0.113.9')).toBe('203.0.113.9');
  });
  test('(d) default config (no env): loopback is trusted, anything else is not', async () => {
    const a = app(undefined);
    expect(await ipOf(a, '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
    expect(await ipOf(a, '203.0.113.9, 127.0.0.1')).toBe('203.0.113.9');
    expect(await ipOf(app('  '), '203.0.113.9')).toBe('203.0.113.9');
  });
  test('(b) a CIDR range is matched, and a hop outside it is the client', async () => {
    const a = app('10.0.0.0/8');
    expect(await ipOf(a, '203.0.113.9')).toMatch(LOOP); // loopback peer is not in 10/8
  });
  test('(d) a configured list replaces the default (loopback no longer trusted)', async () => {
    expect(await ipOf(app('10.0.0.5, 10.0.0.6'), '203.0.113.9')).toMatch(LOOP);
  });
});
