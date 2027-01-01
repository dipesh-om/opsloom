// Track A Task 4: `workspaces.key` is derived from the slug at creation, a clash takes a suffix (never an error, never
// visible to the caller), and no tenant response carries the key.
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, trackWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[tenancy] key', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const keyOf = async (id: string): Promise<string> => (await adminSql(`select key from public.workspaces where id = $1`, [id]))[0].key as string;
  const create = async (name: string) => {
    const r = await as('alice').post('/v1/workspaces').send({ name });
    expect(r.status).toBe(201);
    await trackWorkspace(r.body.id);
    return r.body as { id: string; slug: string };
  };

  test('the key follows the slug; a clashing key gets a suffix with a free slug, and no response carries it', async () => {
    const tag = randomUUID().replace(/-/g, '').slice(0, 8);
    const name = `kc ${tag}`;
    const first = await create(name);
    expect(first.slug).toBe(`kc-${tag}`);
    expect(first.hasOwnProperty('key')).toBe(false);
    expect(await keyOf(first.id)).toBe(`kc_${tag}`);

    // Free the slug, keep the key: the next creation has a free slug but a taken key.
    const moved = await as('alice').patch(`/v1/workspaces/${first.id}`).send({ slug: `moved-${tag}` });
    expect(moved.status).toBe(200);
    expect(JSON.stringify(moved.body)).not.toContain('"key"');

    const second = await create(name);
    expect(second.slug).toBe(`kc-${tag}`);
    expect(JSON.stringify(second)).not.toContain('"key"');
    expect(await keyOf(second.id)).toBe(`kc_${tag}_2`);

    const got = await as('alice').get(`/v1/workspaces/${second.id}`);
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.body)).not.toContain('"key"');
  });

  test('a pg base key still gets valid suffixed keys once the first one is taken', async () => {
    const first = await create('PG');
    // Another run may have left a `pg` workspace behind; only the shape of the keys matters here.
    const k1 = await keyOf(first.id);
    expect(k1).toMatch(/^w_pg(_\d+|_[0-9a-f]{8})?$/);
    const moved = await as('alice').patch(`/v1/workspaces/${first.id}`).send({ slug: `pgmoved-${randomUUID().slice(0, 8)}` });
    expect(moved.status).toBe(200);
    const second = await create('PG');
    const k2 = await keyOf(second.id);
    expect(k2).not.toBe(k1);
    expect(k2).toMatch(/^w_pg(_\d+|_[0-9a-f]{8})$/);
    expect(JSON.stringify(second)).not.toContain('"key"');
  });

  test('a slug clash is still resolved by the slug suffix, and the key follows the final slug', async () => {
    const tag = randomUUID().replace(/-/g, '').slice(0, 8);
    const a = await create(`sc ${tag}`);
    const b = await create(`sc ${tag}`);
    expect(b.slug).toBe(`sc-${tag}-2`);
    expect(await keyOf(a.id)).toBe(`sc_${tag}`);
    expect(await keyOf(b.id)).toBe(`sc_${tag}_2`);
  });

  test('the key is immutable even for an administrative update', async () => {
    const w = await create(`im ${randomUUID().slice(0, 6)}`);
    await expect(adminSql(`update public.workspaces set key = 'other_key' where id = $1`, [w.id])).rejects.toThrow(/immutable/);
  });
});
