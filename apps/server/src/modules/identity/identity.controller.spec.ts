import type { Request, Response } from 'express';
import { IdentityController } from './identity.controller';

/** `peer` is what Express resolved into `req.ip` (trust proxy is exercised in client-ip.spec.ts). */
function run(peer: string, xff: string | undefined, over: Partial<Request> = {}, invite?: { email: string; state: string } | 'missing') {
  const seen: { xff?: string | string[]; body?: unknown } = {};
  const identity = {
    config: {},
    handler: () => Promise.resolve((req: Request) => void Object.assign(seen, { xff: req.headers['x-forwarded-for'], body: req.body })),
  };
  const req = { method: 'POST', path: '/v1/auth/sign-in/email', headers: xff ? { 'x-forwarded-for': xff } : {}, ip: peer, socket: { remoteAddress: peer }, ...over } as unknown as Request;
  const res = { setHeader: jest.fn() } as unknown as Response;
  return new IdentityController(identity as never, {
    get: () => ({ preview: () => (invite && invite !== 'missing' ? Promise.resolve(invite) : Promise.reject(new Error('not_found'))) }),
  } as never).handle(req, res).then(() => seen);
}

describe('[security] IdentityController', () => {
  test('x-forwarded-for is replaced by req.ip (a client-supplied header cannot reach Better Auth)', async () => {
    expect((await run('198.51.100.7', '1.2.3.4')).xff).toBe('198.51.100.7');
    expect((await run('203.0.113.9', '1.2.3.4, 5.6.7.8')).xff).toBe('203.0.113.9');
  });
  test('an IPv4-mapped req.ip keeps the plain IPv4 rate-limit key', async () => {
    expect((await run('::ffff:198.51.100.7', '1.2.3.4')).xff).toBe('198.51.100.7');
    expect((await run('::FFFF:198.51.100.7', undefined)).xff).toBe('198.51.100.7');
    expect((await run('2001:db8::1', undefined)).xff).toBe('2001:db8::1');
  });
  test('a client-supplied name on a magic-link request is dropped, other bodies are untouched', async () => {
    expect((await run('10.1.1.1', undefined, { path: '/v1/auth/sign-in/magic-link', headers: { 'content-type': 'application/json' }, body: { email: 'a@b.c', name: 'X' } } as never)).body).toEqual({ email: 'a@b.c' });
    expect((await run('10.1.1.1', undefined, { path: '/v1/auth/sign-in/email', body: { email: 'a@b.c', name: 'X' } } as never)).body).toEqual({ email: 'a@b.c', name: 'X' });
  });
  test('sign-up is by invitation only: no token, an unknown token, a spent invite or another address is refused', async () => {
    const up = (headers: Record<string, string>, body: unknown, invite?: { email: string; state: string } | 'missing') =>
      run('10.1.1.1', undefined, { path: '/v1/auth/sign-up/email', headers: { 'content-type': 'application/json', ...headers }, body } as never, invite);
    const body = { email: 'New@Example.com', password: 'a-long-password-1', name: 'N' };
    const tok = { 'x-invite-token': 'a'.repeat(64) };
    await expect(up({}, body)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(up(tok, body, 'missing')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(up(tok, body, { email: 'new@example.com', state: 'accepted' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(up(tok, body, { email: 'other@example.com', state: 'pending' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(run('10.1.1.1', undefined, { path: '/v1/auth/sign-up/email', headers: tok, body } as never, { email: 'new@example.com', state: 'pending' })).rejects.toMatchObject({ code: 'forbidden' });
    expect((await up(tok, body, { email: 'new@example.com', state: 'pending' })).body).toEqual(body);
  });
  test('a non-JSON magic-link body is rejected (form bodies would bypass the name strip)', async () => {
    for (const ct of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', undefined]) {
      await expect(run('10.1.1.1', undefined, { path: '/v1/auth/sign-in/magic-link', headers: ct ? { 'content-type': ct } : {} } as never)).rejects.toMatchObject({ code: 'validation_failed' });
    }
  });
  test('disabled: 404 not_found', async () => {
    const c = new IdentityController({ config: null } as never, {} as never);
    await expect(c.handle({} as Request, {} as Response)).rejects.toMatchObject({ code: 'not_found' });
  });
});
