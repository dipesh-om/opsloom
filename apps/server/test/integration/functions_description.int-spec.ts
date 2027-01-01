// PQ-G25: PATCH /v1/functions/:id edits the description of a function (published or not); it is the only editable field.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[functions] edit the description of a function', () => {
  let t: TestApp;
  let ws: string;
  let seq = 0;
  beforeAll(async () => {
    t = await createTestApp();
    // carol is a plain member here: no role grants manage_functions
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const make = async (description?: string) => {
    const key = `desc_${++seq}`;
    const f = await as('alice')
      .post(`/v1/workspaces/${ws}/functions`)
      .send({ key, name: `Desc ${seq}`, ...(description === undefined ? {} : { description }) });
    expect(f.status).toBe(201);
    return { id: f.body.id as string, key };
  };
  const stored = async (id: string) => (await adminSql<{ description: string | null; name: string }>(`select description, name from public.functions where id = $1`, [id]))[0]!;
  const auditOf = (id: string) =>
    adminSql<{ action: string; data: Record<string, unknown> }>(`select action, data from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'function.update' order by id`, [ws, id]);

  test('sets, replaces and clears the description; the response and the detail show it; the name is unchanged', async () => {
    const f = await make('first words');
    const r = await as('alice').patch(`/v1/functions/${f.id}`).send({ description: 'Maps hub_code=BLR_NORTH_01 to a region' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: f.id, key: f.key, description: 'Maps hub_code=BLR_NORTH_01 to a region' });
    expect((await as('alice').get(`/v1/functions/${f.id}`)).body.function.description).toBe('Maps hub_code=BLR_NORTH_01 to a region');
    expect(await stored(f.id)).toEqual({ description: 'Maps hub_code=BLR_NORTH_01 to a region', name: `Desc ${seq}` });
    const cleared = await as('alice').patch(`/v1/functions/${f.id}`).send({ description: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.description).toBeNull();
    expect((await stored(f.id)).description).toBeNull();
  });

  test('writes one audit entry per change with the key and the changed field, never the text', async () => {
    const f = await make();
    expect((await as('alice').patch(`/v1/functions/${f.id}`).send({ description: 'private wording here' })).status).toBe(200);
    const audit = await auditOf(f.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'function.update', data: { key: f.key, fields: ['description'] } });
    expect(JSON.stringify(audit[0].data)).not.toContain('private wording');
  });

  test('a member without manage_functions gets 403 and nothing changes; an unknown function is 404; extra fields and a non-string are 422', async () => {
    const f = await make('keep me');
    const denied = await as('carol').patch(`/v1/functions/${f.id}`).send({ description: 'nope' });
    expect(denied.status).toBe(403);
    expect((await stored(f.id)).description).toBe('keep me');
    expect((await as('alice').patch(`/v1/functions/00000000-0000-4000-8000-000000000000`).send({ description: 'x' })).status).toBe(404);
    for (const body of [{ description: 'x', name: 'Renamed' }, { description: 5 }, {}]) {
      expect((await as('alice').patch(`/v1/functions/${f.id}`).send(body)).status).toBe(422);
    }
    expect(await stored(f.id)).toEqual({ description: 'keep me', name: `Desc ${seq}` });
  });
});
