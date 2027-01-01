// CE-A2 follow-up: custom login host verification by a DNS TXT record (docs/architecture/design/ce-a2-host-verification.md).
import { randomUUID } from 'node:crypto';
import { BrandingHostService, equal, HOST_TXT_RESOLVER, systemTxtResolver, type HostTxtResolver } from '../../src/modules/workspace/branding-host.service';
import { ENV, type Env } from '../../src/config/env';
import { MemBuckets } from '../../src/common/http/mem-buckets';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';

describe('[security] branding host verification', () => {
  let t: TestApp;
  const dns = new Map<string, string[]>();
  let queries: string[] = [];
  let onQuery: (() => Promise<void>) | null = null; // runs while a DNS answer is pending
  let failWith: Error | null = null;
  beforeAll(async () => {
    const fake: HostTxtResolver = {
      txt: async (n) => {
        queries.push(n);
        await onQuery?.();
        if (failWith) throw failWith;
        return dns.get(n) ?? [];
      },
    };
    t = await createTestApp({ providers: [{ provide: HOST_TXT_RESOLVER, useValue: fake }] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(() => {
    dns.clear();
    queries = [];
    onQuery = null;
    failWith = null;
  });

  const tag = randomUUID().replace(/-/g, '').slice(0, 8);
  const setHost = (id: string, host: string, user: 'carol' | 'bob' = 'carol') => as(user).patch(`/v1/workspaces/${id}`).send({ settings: { branding: { host } } });
  const challenge = (id: string, user: 'carol' | 'bob' | 'alice' = 'carol') => as(user).get(`/v1/workspaces/${id}/branding/host`);
  const verify = (id: string, user: 'carol' | 'bob' | 'alice' = 'carol') => as(user).post(`/v1/workspaces/${id}/branding/host/verify`);
  const flag = async (id: string) => (await adminSql(`select branding_host_verified as v from public.workspaces where id = $1`, [id]))[0]!.v as boolean;

  test('the challenge is the TXT record to publish; it is stable, replaced when the host changes, and 404 without a host', async () => {
    const w = await makeWorkspace('carol', { bob: 'member' });
    expect((await challenge(w.id)).status).toBe(404);
    const host = `login-${tag}.acme.example`;
    expect((await setHost(w.id, host)).status).toBe(200);
    const c1 = await challenge(w.id);
    expect(c1.status).toBe(200);
    expect(c1.body).toMatchObject({ host, verified: false, recordName: `_wb-verify.${host}` });
    expect(c1.body.recordValue).toMatch(/^wb-verify=[A-Za-z0-9_-]{43}$/);
    expect((await challenge(w.id)).body.recordValue).toBe(c1.body.recordValue);
    expect((await setHost(w.id, `other-${tag}.acme.example`)).status).toBe(200);
    const c2 = await challenge(w.id);
    expect(c2.body.recordValue).not.toBe(c1.body.recordValue);
    expect(c2.body.host).toBe(`other-${tag}.acme.example`);
    expect((await challenge(w.id, 'bob')).status).toBe(403);
    expect((await challenge(w.id, 'alice')).status).toBe(404);
  });

  test('the record verifies the host and flips the lookup; a miss, a wrong token and another workspace\'s token do not, and echo nothing', async () => {
    const a = await makeWorkspace('carol');
    const b = await makeWorkspace('carol');
    const host = `v-${tag}.acme.example`;
    await setHost(a.id, host);
    await setHost(b.id, `w-${tag}.acme.example`);
    const ca = (await challenge(a.id)).body;
    const cb = (await challenge(b.id)).body;

    const miss = await verify(a.id);
    expect(miss.status).toBe(422);
    expect(miss.body.code).toBe('host_unverified');
    expect(JSON.stringify(miss.body)).not.toContain(ca.recordValue);
    expect(queries).toEqual([`_wb-verify.${host}`]);

    dns.set(ca.recordName, ['v=spf1 -all', cb.recordValue, 'wb-verify=nope']);
    expect((await verify(a.id)).status).toBe(422);
    expect(await flag(a.id)).toBe(false);
    expect((await http().get('/v1/branding/login').query({ host })).status).toBe(404);

    dns.set(ca.recordName, ['v=spf1 -all', ca.recordValue]);
    const ok = await verify(a.id);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ host, verified: true });
    expect(await flag(a.id)).toBe(true);
    expect((await http().get('/v1/branding/login').query({ host })).status).toBe(200);
    const audit = await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'workspace.branding_host_verified'`, [a.id]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(ca.recordValue);
    // verifying again is a no-op that does not query DNS
    queries = [];
    expect((await verify(a.id)).body.verified).toBe(true);
    expect(queries).toEqual([]);
  });

  test('two workspaces verifying one host at once: exactly one wins, the other is host_taken and stays unverified', async () => {
    const a = await makeWorkspace('carol');
    const b = await makeWorkspace('carol');
    const host = `race-${tag}.acme.example`;
    await setHost(a.id, host);
    await setHost(b.id, host);
    for (const w of [a, b]) dns.set(`_wb-verify.${host}`, [...(dns.get(`_wb-verify.${host}`) ?? []), (await challenge(w.id)).body.recordValue]);
    const [ra, rb] = await Promise.all([verify(a.id), verify(b.id)]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    const lost = ra.status === 409 ? ra : rb;
    expect(lost.body.code).toBe('host_taken');
    expect(await flag(ra.status === 409 ? a.id : b.id)).toBe(false);
  });

  test('a host change clears the proof and the old record no longer verifies; a non-manager cannot verify', async () => {
    const w = await makeWorkspace('carol', { bob: 'member' });
    const host = `c-${tag}.acme.example`;
    await setHost(w.id, host);
    const c = (await challenge(w.id)).body;
    dns.set(c.recordName, [c.recordValue]);
    expect((await verify(w.id, 'bob')).status).toBe(403);
    expect((await verify(w.id)).status).toBe(200);
    await setHost(w.id, `d-${tag}.acme.example`);
    expect(await flag(w.id)).toBe(false);
    dns.set(`_wb-verify.d-${tag}.acme.example`, [c.recordValue]); // the old token on the new name
    expect((await verify(w.id)).status).toBe(422);
  });

  test('verification is rate limited per workspace (the sixth call in a minute)', async () => {
    const w = await makeWorkspace('carol');
    await setHost(w.id, `rl-${tag}.acme.example`);
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await verify(w.id)).status);
    expect(codes.slice(0, 5)).toEqual([422, 422, 422, 422, 422]);
    expect(codes.slice(5)).toEqual([429, 429]);
  });

  test('[security] a non-ASCII record of the same character length is a miss, not a 500 (byte lengths differ)', async () => {
    const w = await makeWorkspace('carol');
    await setHost(w.id, `u-${tag}.acme.example`);
    const c = (await challenge(w.id)).body;
    dns.set(c.recordName, ['€'.repeat(c.recordValue.length), 'é'.repeat(c.recordValue.length)]);
    const r = await verify(w.id);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('host_unverified');
    expect(equal('€', 'e')).toBe(false);
    expect(equal('aé', 'aé')).toBe(true);
  });

  test('the host changing between the challenge and the proof is a conflict, and nothing is verified', async () => {
    const w = await makeWorkspace('carol');
    await setHost(w.id, `m-${tag}.acme.example`);
    const c = (await challenge(w.id)).body;
    dns.set(c.recordName, [c.recordValue]);
    onQuery = async () => void (await setHost(w.id, `n-${tag}.acme.example`));
    const r = await verify(w.id);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await flag(w.id)).toBe(false);
  });

  test('[security] the platform-host denylist is applied again at verify time, before any DNS query', async () => {
    const w = await makeWorkspace('carol');
    const platform = new URL(t.app.get<Env>(ENV).BUILDER_URL).hostname;
    await adminSql(`update public.workspaces set settings = jsonb_set(settings, '{branding}', jsonb_build_object('host', $2::text)) where id = $1`, [w.id, platform]);
    const r = await verify(w.id);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
    expect(queries).toEqual([]);
    expect(await flag(w.id)).toBe(false);
  });

  test('a resolver that times out or fails is host_unverified, never a 500; the real resolver treats NXDOMAIN the same', async () => {
    const w = await makeWorkspace('carol');
    await setHost(w.id, `t-${tag}.acme.example`);
    failWith = Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' });
    const r = await verify(w.id);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('host_unverified');
    const real = (systemTxtResolver as { useFactory: () => HostTxtResolver }).useFactory();
    await expect(real.txt('_wb-verify.nope.invalid')).resolves.toEqual([]);
  });

  test('case and trailing-dot variants of the host are one host', async () => {
    const w = await makeWorkspace('carol');
    expect((await setHost(w.id, `LOGIN-${tag}.Acme.Example.`)).status).toBe(200);
    const c = (await challenge(w.id)).body;
    expect(c).toMatchObject({ host: `login-${tag}.acme.example`, recordName: `_wb-verify.login-${tag}.acme.example` });
    dns.set(c.recordName, [`  ${c.recordValue} `]);
    expect((await verify(w.id)).status).toBe(200);
  });

  test('a non-member cannot verify (404); a member cannot (403)', async () => {
    const w = await makeWorkspace('carol', { bob: 'member' });
    await setHost(w.id, `nm-${tag}.acme.example`);
    expect((await verify(w.id, 'alice')).status).toBe(404);
    expect((await verify(w.id, 'bob')).status).toBe(403);
    expect(queries).toEqual([]);
  });

  test('concurrent first reads share one challenge token', async () => {
    const w = await makeWorkspace('carol');
    await setHost(w.id, `cc-${tag}.acme.example`);
    const reads = await Promise.all(Array.from({ length: 6 }, () => challenge(w.id)));
    expect(reads.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(new Set(reads.map((r) => r.body.recordValue)).size).toBe(1);
    expect((await challenge(w.id)).body.recordValue).toBe(reads[0].body.recordValue);
  });

  test('the process-wide DNS bucket limits verification across workspaces (429, no query)', async () => {
    const svc = t.app.get(BrandingHostService);
    const original = svc.globalDns;
    svc.globalDns = new MemBuckets(1, () => Date.now(), 1);
    try {
      const a = await makeWorkspace('carol');
      const b = await makeWorkspace('carol');
      await setHost(a.id, `ga-${tag}.acme.example`);
      await setHost(b.id, `gb-${tag}.acme.example`);
      expect((await verify(a.id)).status).toBe(422);
      queries = [];
      const limited = await verify(b.id);
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe('rate_limited');
      expect(queries).toEqual([]);
    } finally {
      svc.globalDns = original;
    }
  });
});
