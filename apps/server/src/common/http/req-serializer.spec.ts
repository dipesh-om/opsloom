import { wrapRequestSerializer } from 'pino-std-serializers';
import { redactWebhookQuery, reqSerializer } from './req-serializer';

describe('[inflow] req-serializer OAuth callback redaction', () => {
  test('the code and state of an OAuth callback never reach the log, also through pino-http wrapping and absolute-form targets', () => {
    const qs = 'code=4%2Fsecret-code&state=signed.state';
    const out = reqSerializer({ url: `/v1/inflow/oauth/google/callback?${qs}`, query: { code: 'secret-code', state: 'signed.state' } });
    expect(out.url).toBe('/v1/inflow/oauth/google/callback');
    expect(out.query).toEqual({});
    const ser = wrapRequestSerializer(reqSerializer as never);
    for (const url of [`/v1/inflow/oauth/google/callback?${qs}`, `https://api.example.com/V1/Inflow/OAuth/google/callback?${qs}#x`]) {
      const req = { id: 'r1', method: 'GET', url, originalUrl: url, query: { code: 'secret-code', state: 'signed.state' }, params: { provider: 'google' }, headers: { host: 'x' }, socket: { remoteAddress: '::1', remotePort: 1 } };
      const logged = ser(req as never) as { url: string };
      expect(JSON.stringify(logged)).not.toMatch(/secret-code|signed\.state/);
      expect(logged.url).not.toContain('?');
    }
  });

  test('the start route and other routes keep their query', () => {
    expect(reqSerializer({ url: '/v1/inflow/oauth/google/start?connectionId=c1' }).url).toBe('/v1/inflow/oauth/google/start?connectionId=c1');
    expect(reqSerializer({ url: '/v1/tables?limit=5' }).url).toBe('/v1/tables?limit=5');
  });
});

describe('[inflow] req-serializer OAuth launch redaction', () => {
  test('the launch token (it carries the browser-binding value) never reaches the log', () => {
    const out = reqSerializer({ url: '/v1/inflow/oauth/google/launch?t=abc.def', query: { t: 'abc.def' } });
    expect(out.url).toBe('/v1/inflow/oauth/google/launch');
    expect(out.query).toEqual({});
  });
});

describe('[inflow] req-serializer OAuth callback with a trailing path', () => {
  test('/callback/extra?code=... and /launch/x?t=... lose the query', () => {
    expect(redactWebhookQuery('/v1/inflow/oauth/google/callback/extra?code=c&state=s')).toBe('/v1/inflow/oauth/google/callback');
    expect(redactWebhookQuery('/v1/inflow/oauth/google/launch/x/y#t=abc')).toBe('/v1/inflow/oauth/google/launch');
  });
});

describe('[security] req-serializer storage download redaction', () => {
  test('the download token never reaches the log', () => {
    const out = reqSerializer({ url: '/v1/storage/local/download?t=v1.abc.def', query: { t: 'v1.abc.def' } });
    expect(out.url).toBe('/v1/storage/local/download');
    expect(out.query).toEqual({});
    expect(redactWebhookQuery('https://api.example.com/v1/storage/local/download?t=x#y')).toBe('https://api.example.com/v1/storage/local/download');
  });
});

describe('[security] req-serializer and log redaction of auth credentials', () => {
  const secretUrls = [
    '/v1/auth/magic-link/verify?token=SECRETTOKEN&callbackURL=%2F',
    '/v1/auth/verify-email?token=SECRETTOKEN&callbackURL=%2F',
    '/v1/auth/reset-password/SECRETTOKEN?callbackURL=http%3A%2F%2Fx',
    'https://api.example.com/V1/Auth/reset-password/SECRETTOKEN',
  ];
  test.each(secretUrls)('%s never reaches the log (url, query, params, through pino-http wrapping)', (url) => {
    const ser = wrapRequestSerializer(reqSerializer as never);
    const req = { id: 'r1', method: 'GET', url, originalUrl: url, query: { token: 'SECRETTOKEN' }, params: { path: ['reset-password', 'SECRETTOKEN'] }, headers: { host: 'x' }, socket: { remoteAddress: '::1', remotePort: 1 } };
    const logged = ser(req as never) as { url: string };
    expect(JSON.stringify(logged)).not.toContain('SECRETTOKEN');
    expect(logged.url).not.toContain('?');
    expect(logged.url).toMatch(/\/v1\/auth\/(magic-link\/verify|verify-email|reset-password)$/i);
  });

  test('other auth routes keep their url', () => {
    expect(reqSerializer({ url: '/v1/auth/get-session' }).url).toBe('/v1/auth/get-session');
  });

  test('pino redacts set-cookie, set-auth-jwt and location response headers and the cookie request header', async () => {
    const { REDACTED_RES_HEADERS, REDACTED_HEADERS } = await import('../../app.module');
    const lines: string[] = [];
    const pino = (await import('pino')).default;
    const log = pino(
      { redact: { paths: [...REDACTED_HEADERS.map((h) => `req.headers["${h}"]`), ...REDACTED_RES_HEADERS.map((h) => `res.headers["${h}"]`)], censor: '[redacted]' } },
      { write: (l: string) => void lines.push(l) },
    );
    log.info({ res: { headers: { 'set-cookie': ['wb.session_token=SESSIONSECRET'], 'set-auth-jwt': 'JWTSECRET', location: '/x?token=RESETSECRET', 'content-type': 'a' } }, req: { headers: { cookie: 'wb.session_token=SESSIONSECRET' } } });
    expect(lines[0]).not.toMatch(/SESSIONSECRET|JWTSECRET|RESETSECRET/);
    expect(lines[0]).toContain('content-type');
  });

  it('drops the wildcard `splat` param (nestjs-pino 5 / Express 5), which holds the raw path segments incl. an invitation token', () => {
    const out = reqSerializer({ url: '/v1/invitations/SECRETTOKEN', params: { splat: ['v1', 'invitations', 'SECRETTOKEN'] } });
    expect(JSON.stringify(out)).not.toContain('SECRETTOKEN');
    expect(out.params).toEqual({});
  });
});
