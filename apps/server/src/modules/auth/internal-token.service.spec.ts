import { createHmac } from 'node:crypto';
import { SignJWT } from 'jose';
import { PlatformError } from '../../common/errors';
import type { Env } from '../../config/env';
import { InternalTokenService } from './internal-token.service';

const SECRET = 'internal-token-secret-for-unit-tests-0123456789';
const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const key = (s: string) => new TextEncoder().encode(s);
const now = () => Math.floor(Date.now() / 1000);
const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** A token with arbitrary header and claims, HMAC-signed with `secret` (or unsigned for alg none). */
function raw(header: Record<string, unknown>, payload: Record<string, unknown>, secret = SECRET): string {
  const input = `${b64url(header)}.${b64url(payload)}`;
  if (header.alg === 'none') return `${input}.`;
  const hash = header.alg === 'HS512' ? 'sha512' : 'sha256';
  return `${input}.${createHmac(hash, secret).update(input).digest('base64url')}`;
}

const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'wb-internal',
  aud: 'wb-server',
  sub: 'worker',
  scope: 'jobs',
  iat: now(),
  exp: now() + 60,
  ...over,
});

async function expectRejected(its: InternalTokenService, token: string): Promise<void> {
  const err = await its.verify(token).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PlatformError);
  expect((err as PlatformError).code).toBe('unauthenticated');
}

describe('[security] internal service token', () => {
  const its = new InternalTokenService({ INTERNAL_TOKEN_SECRET: SECRET } as Env);

  test('round-trips sub, scope and workspaceId', async () => {
    expect(await its.verify(await its.sign({ sub: 'worker', scope: 'jobs', workspaceId: WS }))).toEqual({
      sub: 'worker',
      scope: 'jobs',
      workspaceId: WS,
    });
    expect(await its.verify(await its.sign({ sub: 'cron', scope: 'maintenance' }))).toEqual({ sub: 'cron', scope: 'maintenance' });
  });

  test('signs HS256 with iss wb-internal, aud wb-server and a 60 s default ttl', async () => {
    const [h, p] = (await its.sign({ sub: 'worker', scope: 'jobs' })).split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ alg: 'HS256' });
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(payload).toMatchObject({ iss: 'wb-internal', aud: 'wb-server', sub: 'worker', scope: 'jobs' });
    expect(payload.exp - payload.iat).toBe(60);
  });

  test('rejects alg none, a wrong secret, an expired token and a ttl above 300 s', async () => {
    await expectRejected(its, raw({ alg: 'none', typ: 'JWT' }, claims()));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims(), 'another-secret-of-at-least-32-characters!!'));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ iat: now() - 120, exp: now() - 60 })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ exp: now() + 301 })));
  });

  test('rejects a future-dated iat (a 300 s window starting later would outlive the cap)', async () => {
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ iat: now() + 3600, exp: now() + 3900 })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ iat: now() + 60, exp: now() + 120 })));
  });


  test('rejects another HMAC algorithm, a wrong issuer or audience, a missing iat and malformed claims', async () => {
    await expectRejected(its, raw({ alg: 'HS512', typ: 'JWT' }, claims()));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ iss: 'someone-else' })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ aud: 'authenticated' })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ iat: undefined })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ exp: undefined })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ sub: '' })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ scope: 42 })));
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ workspaceId: 'not-a-uuid' })));
    await expectRejected(its, 'not-a-jwt');
  });

  test('a user access token signed with the same secret by jose but another issuer is refused', async () => {
    const token = await new SignJWT({ scope: 'jobs' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://auth.example/auth/v1')
      .setAudience('authenticated')
      .setSubject('worker')
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(key(SECRET));
    await expectRejected(its, token);
  });

  test('sign refuses a ttl outside 1..300 s', async () => {
    await expect(its.sign({ sub: 'worker', scope: 'jobs' }, 301)).rejects.toThrow();
    await expect(its.sign({ sub: 'worker', scope: 'jobs' }, 0)).rejects.toThrow();
  });
});

describe('[security] internal token scopes (FF4)', () => {
  const its = new InternalTokenService({ INTERNAL_TOKEN_SECRET: SECRET } as Env);

  test('sign refuses a malformed scope: empty, blank, uppercase, bad characters, duplicate separators', async () => {
    for (const scope of ['', ' ', 'Jobs', 'a  b', 'jobs,write', 'jobs/..', '*', ' jobs', 'jobs ']) {
      const err = await its.sign({ sub: 'worker', scope }).then(() => null, (e: unknown) => e);
      expect({ scope, code: (err as PlatformError | null)?.code }).toEqual({ scope, code: 'internal' });
    }
    expect(await its.verify(await its.sign({ sub: 'worker', scope: 'jobs:run rows.read' }))).toMatchObject({ scope: 'jobs:run rows.read' });
  });

  test('verify refuses a validly signed token whose scope is malformed', async () => {
    await expectRejected(its, raw({ alg: 'HS256', typ: 'JWT' }, claims({ scope: 'Jobs *' })));
  });

  test('hasScopes: every required scope must be present in the space-separated claim; none required means nobody qualifies', () => {
    expect(InternalTokenService.hasScopes('jobs rows.read', ['jobs'])).toBe(true);
    expect(InternalTokenService.hasScopes('jobs rows.read', ['jobs', 'rows.read'])).toBe(true);
    expect(InternalTokenService.hasScopes('jobs', ['jobs', 'rows.read'])).toBe(false);
    expect(InternalTokenService.hasScopes('jobs', ['job'])).toBe(false);
    expect(InternalTokenService.hasScopes('jobs', [])).toBe(false);
  });
});
