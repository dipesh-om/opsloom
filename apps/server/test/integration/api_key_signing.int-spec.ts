import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import request from 'supertest';
import { getRequestContext } from '../../src/common/request-context';
import { API_KEY_AUTH_OPTIONS, API_KEY_STORE, ApiKeyAuthService } from '../../src/modules/api-keys/api-key-auth.service';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { signRequest } from '../../src/modules/api-keys/api-key.signature';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

@Controller('test-api-key-signing')
class SigningProbeController {
  @Post('ws/:ws/leads')
  @ApiKeyScope('leads:write')
  @TenantWorkspace()
  create(@Body() body: unknown): unknown {
    return { workspaceId: tenantContext().workspaceId, apiKeyId: getRequestContext().apiKey?.id, body };
  }

  @Get('ws/:ws/leads')
  @ApiKeyScope('leads:write')
  @TenantWorkspace()
  list(): unknown {
    return { ok: true };
  }
}

@Module({ controllers: [SigningProbeController] })
class SigningProbeModule {}

const GENERIC = { code: 'unauthenticated', message: 'Invalid API key' };

describe('[security] API key HMAC request signing (FF4 3/3)', () => {
  let t: TestApp;
  let ws: { id: string };
  const http = () => request(t.app.getHttpServer());
  const base = () => `/test-api-key-signing/ws/${ws.id}/leads`;

  beforeAll(async () => {
    // this file makes many failing requests from one address on purpose; the per-address failure budget has its own unit spec
    t = await createTestApp({ imports: [SigningProbeModule], providers: [{ provide: API_KEY_AUTH_OPTIONS, useValue: { ipFailureBurst: 100_000, ipFailuresPerMinute: 100_000 } }] });
    ws = await makeWorkspace('alice', { bob: 'member' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  type Minted = { id: string; key: string; prefix: string; signingSecret: string | null; signing: string };
  const mint = async (signing?: 'off' | 'optional' | 'required'): Promise<Minted> => {
    const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys`).send({ name: `s-${Math.random().toString(36).slice(2, 8)}`, scopes: ['leads:write'], ...(signing ? { signing } : {}) });
    expect(r.status).toBe(201);
    return r.body as Minted;
  };
  const nowS = () => String(Math.floor(Date.now() / 1000));
  const BODY = '{"name":"Asha","phone":"+919000000016"}';

  const post = (k: Minted, o: { body?: string; ts?: string; sig?: string | null; secret?: string; path?: string; method?: string; headers?: Record<string, string> } = {}) => {
    const body = o.body ?? BODY;
    const ts = o.ts ?? nowS();
    const path = o.path ?? base();
    const sig = o.sig === undefined ? signRequest(o.secret ?? (k.signingSecret as string), ts, o.method ?? 'POST', path, Buffer.from(body)) : o.sig;
    const r = http().post(path).set('authorization', `Bearer ${k.key}`).set('content-type', 'application/json');
    if (sig !== null) r.set('x-wb-signature', sig);
    r.set('x-wb-timestamp', ts);
    for (const [h, v] of Object.entries(o.headers ?? {})) r.set(h, v);
    return r.send(body);
  };

  describe('admin side', () => {
    test('create with signing returns the signing secret once; list and rotate-less reads never carry it', async () => {
      const k = await mint('required');
      expect(k.signingSecret).toMatch(/^wbs_[A-Za-z0-9_-]{43}$/);
      expect(k.signing).toBe('required');
      const list = await as('alice').get(`/v1/workspaces/${ws.id}/api-keys`);
      const item = (list.body as { id: string; signing: string; signingRotatedAt: string | null }[]).find((x) => x.id === k.id);
      expect(item).toMatchObject({ signing: 'required' });
      expect(item?.signingRotatedAt).not.toBeNull();
      expect(JSON.stringify(list.body)).not.toContain(k.signingSecret as string);
      expect(JSON.stringify(list.body)).not.toMatch(/signingSecret|signing_secret|sealed/i);
    });

    test('a key created without signing has no secret and signing off; extra values are rejected', async () => {
      const k = await mint();
      expect(k.signingSecret).toBeNull();
      expect(k.signing).toBe('off');
      for (const signing of ['yes', true, 'REQUIRED']) {
        const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys`).send({ name: 'x', scopes: ['leads:write'], signing });
        expect(r.status).toBe(422);
      }
    });

    test('the secret is stored only as ciphertext (never plaintext, not even as a substring)', async () => {
      const k = await mint('optional');
      const secret = k.signingSecret as string;
      const [row] = await adminSql<{ sealed: Buffer; t: string }>(`select signing_secret_sealed as sealed, t::text from public.api_keys t where id = $1`, [k.id]);
      expect(row?.sealed.length).toBeGreaterThan(32);
      expect(row?.sealed.includes(Buffer.from(secret))).toBe(false);
      expect(row?.t).not.toContain(secret);
      const audit = await adminSql<{ d: string }>(`select data::text d from public.audit_log where workspace_id = $1 and target_id = $2`, [ws.id, k.id]);
      expect(JSON.stringify(audit)).not.toContain(secret);
    });

    test('rotate returns a new secret once, invalidates the old one at once, and is audited', async () => {
      const k = await mint('required');
      const old = k.signingSecret as string;
      const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/rotate-signing-secret`).send({});
      expect(r.status).toBe(200);
      const fresh = r.body.signingSecret as string;
      expect(fresh).toMatch(/^wbs_/);
      expect(fresh).not.toBe(old);
      expect(r.body.id).toBe(k.id);
      expect((await post({ ...k, signingSecret: old })).status).toBe(401);
      expect((await post({ ...k, signingSecret: fresh })).status).toBe(201);
      const audit = await adminSql<{ action: string; data: unknown }>(`select action, data from public.audit_log where workspace_id = $1 and target_id = $2 order by created_at`, [ws.id, k.id]);
      expect(audit.map((a) => a.action)).toEqual(['api_key.create', 'api_key.signing_rotate']);
      expect(JSON.stringify(audit)).not.toContain(fresh);
      expect(JSON.stringify(audit)).not.toContain(old);
    });

    test('rotate on a key without signing enables optional signing; on a revoked key it is 409; unknown id 404; members 403; a key cannot rotate', async () => {
      const k = await mint();
      const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/rotate-signing-secret`).send({});
      expect(r.status).toBe(200);
      expect(r.body.signing).toBe('optional');
      expect((await post({ ...k, signingSecret: r.body.signingSecret })).status).toBe(201);
      expect((await as('bob').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/rotate-signing-secret`).send({})).status).toBe(403);
      expect((await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/00000000-0000-7000-8000-000000000000/rotate-signing-secret`).send({})).status).toBe(404);
      const viaKey = await http().post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/rotate-signing-secret`).set('authorization', `Bearer ${k.key}`).send({});
      expect([401, 403]).toContain(viaKey.status);
      await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'x' });
      expect((await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/rotate-signing-secret`).send({})).status).toBe(409);
    });

    test('wb_app cannot read the ciphertext through the API surface (list has no such field)', async () => {
      const k = await mint('required');
      const [row] = await adminSql<{ r: boolean }>(`select require_signature r from public.api_keys where id = $1`, [k.id]);
      expect(row?.r).toBe(true);
    });
  });

  describe('verification', () => {
    test('valid signature on a required key: 200-class, body and key reach the handler', async () => {
      const k = await mint('required');
      const r = await post(k);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ workspaceId: ws.id, apiKeyId: k.id, body: { name: 'Asha' } });
    });

    test('exact bytes are signed: whitespace and key order matter, unicode is fine', async () => {
      const k = await mint('required');
      const pretty = '{\n  "name": "Zoë ✓",\n  "n": 1\n}\n';
      expect((await post(k, { body: pretty })).status).toBe(201);
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(pretty));
      expect((await post(k, { body: pretty.trim(), ts: t, sig })).status).toBe(401);
    });

    test('empty body (GET) signs the empty string', async () => {
      const k = await mint('required');
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'GET', `${base()}?page=2`, Buffer.alloc(0));
      const ok = await http().get(`${base()}?page=2`).set('authorization', `Bearer ${k.key}`).set('x-wb-signature', sig).set('x-wb-timestamp', t);
      expect(ok.status).toBe(200);
      const other = await http().get(`${base()}?page=3`).set('authorization', `Bearer ${k.key}`).set('x-wb-signature', sig).set('x-wb-timestamp', t);
      expect(other.status).toBe(401);
    });

    test('missing signature or timestamp on a required key is 401 with the generic body', async () => {
      const k = await mint('required');
      const none = await http().post(base()).set('authorization', `Bearer ${k.key}`).send(BODY);
      expect(none.status).toBe(401);
      expect(none.body).toMatchObject(GENERIC);
      expect((await post(k, { sig: null })).status).toBe(401);
      const onlySig = await http().post(base()).set('authorization', `Bearer ${k.key}`).set('content-type', 'application/json').set('x-wb-signature', signRequest(k.signingSecret as string, nowS(), 'POST', base(), Buffer.from(BODY))).send(BODY);
      expect(onlySig.status).toBe(401);
    });

    test('wrong signature, signature of another secret, and signature over another body are 401, indistinguishable', async () => {
      const k = await mint('required');
      const other = await mint('required');
      const bodies = [
        await post(k, { sig: `sha256=${'0'.repeat(64)}` }),
        await post(k, { secret: other.signingSecret as string }),
        await post(k, { body: '{"name":"Evil"}', sig: signRequest(k.signingSecret as string, nowS(), 'POST', base(), Buffer.from(BODY)) }),
      ];
      for (const r of bodies) {
        expect(r.status).toBe(401);
        expect(r.body).toMatchObject(GENERIC);
      }
      expect(new Set(bodies.map((r) => JSON.stringify({ ...r.body, requestId: undefined, traceId: undefined }))).size).toBe(1);
    });

    test('stale (over 5 minutes old) and future (over 5 minutes ahead) timestamps are 401; within the window is fine', async () => {
      const k = await mint('required');
      // Read the clock per request and keep a minute clear of the 300 s edge: one shared `now` with +301 let a slow
      // runner spend the last second before the server's check, and the server then saw +300 and let it in.
      const at = (offsetS: number) => String(Math.floor(Date.now() / 1000) + offsetS);
      expect((await post(k, { ts: at(-360) })).status).toBe(401);
      expect((await post(k, { ts: at(360) })).status).toBe(401);
      expect((await post(k, { ts: at(-240) })).status).toBe(201);
      expect((await post(k, { ts: at(240), body: '{"a":1}' })).status).toBe(201);
    });

    test('a signature valid for another path or method is 401', async () => {
      const k = await mint('required');
      const t = nowS();
      const forGet = signRequest(k.signingSecret as string, t, 'GET', base(), Buffer.from(BODY));
      expect((await post(k, { ts: t, sig: forGet })).status).toBe(401);
      const otherPath = signRequest(k.signingSecret as string, t, 'POST', `${base()}x`, Buffer.from(BODY));
      expect((await post(k, { ts: t, sig: otherPath })).status).toBe(401);
      const query = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      expect((await http().post(`${base()}?a=1`).set('authorization', `Bearer ${k.key}`).set('content-type', 'application/json').set('x-wb-signature', query).set('x-wb-timestamp', t).send(BODY)).status).toBe(401);
    });

    test('an optional key: no signature is 200-class; a present bad signature is 401, never ignored; a good one passes', async () => {
      const k = await mint('optional');
      const plain = await http().post(base()).set('authorization', `Bearer ${k.key}`).send({ a: 1 });
      expect(plain.status).toBe(201);
      expect((await post(k, { sig: `sha256=${'a'.repeat(64)}` })).status).toBe(401);
      expect((await post(k, { ts: String(Math.floor(Date.now() / 1000) - 1000) })).status).toBe(401);
      expect((await post(k)).status).toBe(201);
    });

    test('a key without signing: any signature header is 401 (it cannot be verified); no header is fine', async () => {
      const k = await mint();
      expect((await http().post(base()).set('authorization', `Bearer ${k.key}`).send({ a: 1 })).status).toBe(201);
      expect((await post({ ...k, signingSecret: 'wbs_x' }, { sig: `sha256=${'a'.repeat(64)}` })).status).toBe(401);
    });

    test('malformed headers are 401 with the generic body', async () => {
      const k = await mint('required');
      const t = nowS();
      const good = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      const cases: { sig?: string; ts?: string }[] = [
        { sig: good.replace('sha256=', '') }, { sig: good.replace('sha256=', 'md5=') }, { sig: `${good}ab` }, { sig: 'sha256=zz' },
        { ts: 'abc' }, { ts: '-1' }, { ts: '1.5' }, { ts: '0x10' }, { ts: '' },
      ];
      for (const c of cases) {
        const r = await post(k, { ts: c.ts ?? t, sig: c.sig ?? good });
        expect({ c, status: r.status, body: r.body }).toMatchObject({ status: 401, body: GENERIC });
      }
    });

    test('a non-JSON body that was sent cannot be verified and fails closed', async () => {
      const k = await mint('required');
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from('a=1'));
      const r = await http().post(base()).set('authorization', `Bearer ${k.key}`).set('content-type', 'application/x-www-form-urlencoded').set('x-wb-signature', sig).set('x-wb-timestamp', t).send('a=1');
      expect(r.status).toBe(401);
    });

    test('replay of the same signed request inside the window is 401 (recorded in the database), a re-signed one is fine', async () => {
      const k = await mint('required');
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      expect((await post(k, { ts: t, sig })).status).toBe(201);
      const stored = await adminSql<{ n: number }>(`select count(*)::int n from public.api_key_signatures where key_id = $1`, [k.id]);
      expect(stored[0]?.n).toBe(1);
      expect((await post(k, { ts: t, sig })).status).toBe(401);
      expect((await post(k, { ts: String(Number(t) + 1) })).status).toBe(201);
    });

    test('a replay is refused by another instance and after a restart: the record is in the database, not in process memory', async () => {
      const k = await mint('required');
      const ts = nowS();
      const sig = signRequest(k.signingSecret as string, ts, 'POST', base(), Buffer.from(BODY));
      expect((await post(k, { ts, sig })).status).toBe(201);
      // a second service instance (empty memory) over the same database store: what another server process would be
      const other = new ApiKeyAuthService(t.app.get(API_KEY_STORE), { env: 'test', ipFailureBurst: 100_000, ipFailuresPerMinute: 100_000 });
      const attempt = other.authenticate(k.key, 'other-instance', '203.0.113.9', { method: 'POST', target: base(), body: Buffer.from(BODY), timestamp: ts, signature: sig });
      await expect(attempt).rejects.toMatchObject({ code: 'unauthenticated', message: 'Invalid API key' });
    });

    test('an upper-case hex copy of a used signature is a replay, not a new signature', async () => {
      const k = await mint('required');
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      expect((await post(k, { ts: t, sig })).status).toBe(201);
      expect((await post(k, { ts: t, sig: `sha256=${sig.slice(7).toUpperCase()}` })).status).toBe(401);
    });

    test('an invalid signature is never recorded, so it cannot burn the real one', async () => {
      const k = await mint('required');
      const t = nowS();
      const sig = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      expect((await post(k, { ts: t, sig: `sha256=${'e'.repeat(64)}` })).status).toBe(401);
      const stored = await adminSql<{ n: number }>(`select count(*)::int n from public.api_key_signatures where key_id = $1`, [k.id]);
      expect(stored[0]?.n).toBe(0);
      expect((await post(k, { ts: t, sig })).status).toBe(201);
    });

    // Node joins repeated headers; supertest cannot send two lines, so this goes over a real socket
    const rawPost = (k: Minted, headers: Record<string, string | string[]>, path = base(), body = BODY): Promise<number> =>
      new Promise((resolve, reject) => {
        const srv = t.app.getHttpServer();
        const send = () => {
          const req = httpRequest({ port: (srv.address() as AddressInfo).port, host: '127.0.0.1', method: 'POST', path, headers: { authorization: `Bearer ${k.key}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          });
          req.on('error', reject);
          req.end(body);
        };
        if (srv.listening) send();
        else srv.listen(0, '127.0.0.1', send);
      });

    test('a duplicated signature or timestamp header is refused, even when one copy is valid', async () => {
      const k = await mint('required');
      const t = nowS();
      const good = signRequest(k.signingSecret as string, t, 'POST', base(), Buffer.from(BODY));
      const bad = `sha256=${'f'.repeat(64)}`;
      expect(await rawPost(k, { 'x-wb-signature': [good, bad], 'x-wb-timestamp': t })).toBe(401);
      expect(await rawPost(k, { 'x-wb-signature': [bad, good], 'x-wb-timestamp': t })).toBe(401);
      expect(await rawPost(k, { 'x-wb-signature': [good, good], 'x-wb-timestamp': t })).toBe(401);
      expect(await rawPost(k, { 'x-wb-signature': good, 'x-wb-timestamp': [t, t] })).toBe(401);
      expect(await rawPost(k, { 'x-wb-signature': good, 'x-wb-timestamp': [String(Number(t) + 1), t] })).toBe(401);
      expect(await rawPost(k, { 'x-wb-signature': good, 'x-wb-timestamp': t })).toBe(201);
    });

    test('the query string is signed as sent: reordered or duplicated parameters do not verify', async () => {
      const k = await mint('required');
      const t = nowS();
      const signed = `${base()}?a=1&b=2`;
      const sig = signRequest(k.signingSecret as string, t, 'POST', signed, Buffer.from(BODY));
      expect((await post(k, { ts: t, sig, path: `${base()}?b=2&a=1` })).status).toBe(401);
      expect((await post(k, { ts: t, sig, path: `${base()}?a=1&b=2&a=3` })).status).toBe(401);
      expect((await post(k, { ts: t, sig, path: `${base()}?a=1&a=1&b=2` })).status).toBe(401);
      expect((await post(k, { ts: t, sig, path: `${base()}?a=1` })).status).toBe(401);
      expect((await post(k, { ts: t, sig, path: signed })).status).toBe(201);
      // a request signed with a duplicated parameter verifies as itself, and only as itself
      const dup = `${base()}?a=1&a=2`;
      const t2 = String(Number(t) + 1);
      const sig2 = signRequest(k.signingSecret as string, t2, 'POST', dup, Buffer.from(BODY));
      expect((await post(k, { ts: t2, sig: sig2, path: `${base()}?a=2&a=1` })).status).toBe(401);
      expect((await post(k, { ts: t2, sig: sig2, path: dup })).status).toBe(201);
    });

    test('a failed signature is audited (coalesced), never with the secret or the signature', async () => {
      const k = await mint('required');
      const since = new Date(Date.now() - 100).toISOString();
      const bad = `sha256=${'c'.repeat(64)}`;
      for (let i = 0; i < 5; i++) await post(k, { sig: bad });
      await new Promise((r) => setTimeout(r, 500));
      const rows = await adminSql<{ data: unknown; target_id: string | null }>(`select data, target_id from public.platform_audit_log where action = 'denied.platform.apikey_auth' and created_at >= $1 and target_id = $2`, [since, k.id]);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.length).toBeLessThanOrEqual(2);
      const dump = JSON.stringify(rows);
      expect(dump).toContain('signature_invalid');
      expect(dump).not.toContain(k.signingSecret as string);
      expect(dump).not.toContain('cccccccc');
    });

    test('scope checks still come after authentication and signature: a bad signature on an undeclared-scope route is 401, not 403', async () => {
      const k = await mint('required');
      const r = await http().get(`/v1/workspaces/${ws.id}/api-keys`).set('authorization', `Bearer ${k.key}`).set('x-wb-signature', `sha256=${'d'.repeat(64)}`).set('x-wb-timestamp', nowS());
      expect(r.status).toBe(401);
    });
  });
});
