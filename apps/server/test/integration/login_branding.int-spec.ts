// CE-A2: workspace branding (settings.branding) and the public login lookup.
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace, trackWorkspace } from '../support/factories';
import { as, http } from '../support/http';

describe('[security] login branding', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const tag = randomUUID().replace(/-/g, '').slice(0, 8);
  const create = async (name: string) => {
    const r = await as('carol').post('/v1/workspaces').send({ name });
    expect(r.status).toBe(201);
    await trackWorkspace(r.body.id);
    return r.body as { id: string; slug: string };
  };
  const brand = (id: string, branding: unknown, user: 'carol' | 'bob' = 'carol') => as(user).patch(`/v1/workspaces/${id}`).send({ settings: { branding } });
  const lookup = (q: Record<string, string>) => http().get('/v1/branding/login').query(q);
  const verified = async (id: string) => (await adminSql(`select branding_host_verified as v from public.workspaces where id = $1`, [id]))[0].v as boolean;
  const verify = (id: string) => adminSql(`update public.workspaces set branding_host_verified = true where id = $1`, [id]);

  test('two workspaces show different branding on their login pages by slug; the reply carries nothing else', async () => {
    const a = await create(`brand a ${tag}`);
    const b = await create(`brand b ${tag}`);
    expect((await brand(a.id, { displayName: 'Acme Care', logoUrl: 'https://cdn.example.com/acme.png', primaryColor: '#1d4ed8' })).status).toBe(200);
    expect((await brand(b.id, { primaryColor: '#7c2d12' })).status).toBe(200);
    const ra = await lookup({ slug: a.slug });
    expect(ra.status).toBe(200);
    expect(ra.body).toEqual({ name: 'Acme Care', slug: a.slug, logoUrl: 'https://cdn.example.com/acme.png', primaryColor: '#1d4ed8' });
    expect((await lookup({ slug: b.slug })).body).toEqual({ name: `brand b ${tag}`, slug: b.slug, logoUrl: null, primaryColor: '#7c2d12' });
    expect(JSON.stringify(ra.body)).not.toMatch(/ownerId|allowedEmailDomains|portalTiles|"id"/);
  });

  test('a login host is inert until verified; verified it resolves (case, trailing dot); changing it clears the flag', async () => {
    const a = await create(`brand h ${tag}`);
    const host = `login-${tag}.acme.example`;
    const set = await brand(a.id, { host: `LOGIN-${tag}.Acme.Example.`, primaryColor: '#1d4ed8' });
    expect(set.status).toBe(200);
    expect(set.body.settings.branding.host).toBe(host); // lower-cased on write
    expect((await lookup({ host })).status).toBe(404); // unverified
    await verify(a.id);
    const ok = await lookup({ host: `${host.toUpperCase()}.` });
    expect(ok.status).toBe(200);
    expect(ok.body.slug).toBe(a.slug);
    expect((await lookup({ host, slug: a.slug })).status).toBe(422);
    // an unrelated edit keeps the proof; a new host drops it
    expect((await brand(a.id, { host, primaryColor: '#7c2d12' })).status).toBe(200);
    expect(await verified(a.id)).toBe(true);
    expect((await brand(a.id, { host: `other-${tag}.acme.example` })).status).toBe(200);
    expect(await verified(a.id)).toBe(false);
    expect((await lookup({ host: `other-${tag}.acme.example` })).status).toBe(404);
  });

  test('two workspaces may name the same unverified host (no squatting, no 409 oracle); only one can be verified', async () => {
    const a = await create(`brand p ${tag}`);
    const b = await create(`brand q ${tag}`);
    const host = `dup-${tag}.example.com`;
    expect((await brand(a.id, { host })).status).toBe(200);
    expect((await brand(b.id, { host: host.toUpperCase() })).status).toBe(200);
    await verify(a.id);
    await expect(verify(b.id)).rejects.toThrow(/workspaces_branding_host_key/);
    expect((await lookup({ host })).body.slug).toBe((await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [a.id]))[0]!.slug);
  });

  test('a rename or other PATCH without settings keeps the host proof', async () => {
    const a = await create(`brand r ${tag}`);
    expect((await brand(a.id, { host: `keep-${tag}.example.com` })).status).toBe(200);
    await verify(a.id);
    expect((await as('carol').patch(`/v1/workspaces/${a.id}`).send({ name: `renamed ${tag}` })).status).toBe(200);
    expect(await verified(a.id)).toBe(true);
  });

  test('only a success is cacheable: 404 and 422 carry no public Cache-Control', async () => {
    const a = await create(`brand k ${tag}`);
    expect((await lookup({ slug: a.slug })).headers['cache-control']).toBe('public, max-age=60');
    expect((await lookup({ slug: `nope-${tag}` })).headers['cache-control'] ?? '').not.toContain('public');
    expect((await http().get('/v1/branding/login')).headers['cache-control'] ?? '').not.toContain('public');
  });

  test('an unknown slug or host, and suspended and deleting workspaces, give the same not_found; both or neither parameter is refused', async () => {
    const w = await create(`brand c ${tag}`);
    const unknown = await lookup({ slug: `nope-${tag}` });
    expect(unknown.status).toBe(404);
    expect((await lookup({ host: `nope-${tag}.example` })).status).toBe(404);
    expect((await http().get('/v1/branding/login')).status).toBe(422);
    expect((await lookup({ slug: w.slug, host: 'a.example' })).status).toBe(422);
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'test', status_changed_at = now() where id = $1`, [w.id]);
    const suspended = await lookup({ slug: w.slug });
    expect(suspended.status).toBe(404);
    expect(suspended.body).toEqual(unknown.body);
    await adminSql(`update public.workspaces set status = 'deleting', purge_after = now() + interval '1 day' where id = $1`, [w.id]);
    const deleting = await lookup({ slug: w.slug });
    expect(deleting.status).toBe(404);
    expect(deleting.body).toEqual(unknown.body);
  });

  test('a low-contrast colour (boundary #777777), javascript:, data:, http: and credentialed logos or tile links are refused', async () => {
    const a = await create(`brand d ${tag}`);
    expect((await brand(a.id, { primaryColor: '#ffee00' })).status).toBe(422);
    expect((await brand(a.id, { primaryColor: '#777777' })).status).toBe(422);
    expect((await brand(a.id, { primaryColor: '#767676' })).status).toBe(200);
    for (const logoUrl of ['javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'http://cdn.example.com/l.png', 'https://u:p@cdn.example.com/l.png', '/local.png']) {
      expect((await brand(a.id, { logoUrl })).status).toBe(422);
    }
    expect((await brand(a.id, { portalTiles: [{ key: 'crm', label: 'CRM', url: 'javascript:alert(1)' }] })).status).toBe(422);
    expect((await brand(a.id, { displayName: 'Acme‮Care' })).status).toBe(422);
  });

  test('an owner can clear the branding with null: it is stored as {} (no theme), the same as an empty branding, and the login lookup falls back to the defaults', async () => {
    const a = await create(`brand clear ${tag}`);
    expect((await brand(a.id, { primaryColor: '#1d4ed8', textColor: '#111827' })).status).toBe(200);
    const cleared = await brand(a.id, null);
    expect(cleared.status).toBe(200);
    expect(cleared.body.settings.branding).toEqual({});
    const stored = await adminSql<{ b: unknown }>(`select settings -> 'branding' as b from public.workspaces where id = $1`, [a.id]);
    expect(stored[0]!.b).toEqual({}); // not JSON null: the config export and every reader take {} as "no theme"
    expect((await lookup({ slug: a.slug })).body.primaryColor).toBeNull();
    expect((await brand(a.id, {})).status).toBe(200); // an empty branding still works
    expect((await brand(a.id, 'x')).status).toBe(422); // anything else that is not a branding is still refused
  });

  test('tiles are configurable by the manager and readable by a member, who cannot write them; the audit keeps before and after', async () => {
    const w = await makeWorkspace('carol', { bob: 'member' });
    const tiles = [
      { key: 'portal', label: 'Portal', url: '/portal', enabled: true },
      { key: 'crm', label: 'CRM', url: 'https://crm.example.com', enabled: false },
    ];
    const set = await brand(w.id, { portalTiles: tiles, primaryColor: '#1d4ed8' });
    expect(set.status).toBe(200);
    expect(set.body.settings.branding.portalTiles).toEqual(tiles);
    expect((await as('bob').get(`/v1/workspaces/${w.id}`)).body.settings.branding.portalTiles).toEqual(tiles);
    expect((await brand(w.id, { primaryColor: '#000000' }, 'bob')).status).toBe(403);
    expect((await brand(w.id, { primaryColor: '#7c2d12', portalTiles: tiles })).status).toBe(200);
    const rows = await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'workspace.update' order by created_at desc, id desc limit 1`, [w.id]);
    const data = (rows[0] as { data: { branding: { before: { primaryColor: string }; after: { primaryColor: string } } } }).data;
    expect(data.branding.before.primaryColor).toBe('#1d4ed8');
    expect(data.branding.after.primaryColor).toBe('#7c2d12');
    expect((await brand(w.id, { primaryColor: '#000000' }, 'bob')).status).toBe(403);
    const slug = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [w.id]))[0]!.slug;
    expect(JSON.stringify((await lookup({ slug })).body)).not.toContain('crm');
  });

  test('the public lookup is rate limited per client before any query (runs last: it spends this process\'s bucket)', async () => {
    let limited = 0;
    for (let i = 0; i < 75; i++) {
      const r = await lookup({ slug: `enum-${i}` });
      if (r.status === 429) {
        limited++;
        expect(r.body.code).toBe('rate_limited');
      } else expect(r.status).toBe(404);
    }
    expect(limited).toBeGreaterThan(0);
  });
});
