// SP-CB-12: DELETE /v1/functions/:id removes a function that was never published (an orphan draft); a published one is archived, not deleted.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[functions] delete a function that was never published', () => {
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

  /** A function with its first draft, in `workspace`. */
  const orphan = async () => {
    const key = `orphan_${++seq}`;
    const f = await as('alice')
      .post(`/v1/workspaces/${ws}/functions`)
      .send({ key, name: `Orphan ${seq}` });
    expect(f.status).toBe(201);
    const d = await as('alice').post(`/v1/functions/${f.body.id}/draft`).send();
    expect(d.status).toBe(200);
    return { id: f.body.id as string, key, versionId: d.body.id as string };
  };
  const exists = async (id: string) => Number((await adminSql<{ n: string }>(`select count(*) n from public.functions where id = $1`, [id]))[0].n) === 1;
  const versionsOf = async (id: string) => Number((await adminSql<{ n: string }>(`select count(*) n from public.function_versions where function_id = $1`, [id]))[0].n);
  const auditOf = (id: string) =>
    adminSql<{ action: string; target_type: string; data: Record<string, unknown>; actor_id: string }>(
      `select action, target_type, data, actor_id from public.audit_log where workspace_id = $1 and target_id = $2 order by id`,
      [ws, id],
    );

  test('deletes the function and its draft, and writes one audit entry with the key and name but no code', async () => {
    const f = await orphan();
    const r = await as('alice').delete(`/v1/functions/${f.id}`);
    expect(r.status).toBe(204);
    expect(await exists(f.id)).toBe(false);
    expect(await versionsOf(f.id)).toBe(0);
    expect((await as('alice').get(`/v1/functions/${f.id}`)).status).toBe(404);
    const audit = await auditOf(f.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'function.delete', target_type: 'function', data: { key: f.key, versions: 1 } });
    expect(JSON.stringify(audit[0].data)).not.toContain('(input, h)');
    expect((await as('alice').get(`/v1/workspaces/${ws}/functions`)).body.map((x: { id: string }) => x.id)).not.toContain(f.id);
  });

  test('a second delete is not found and writes no second audit entry', async () => {
    const f = await orphan();
    expect((await as('alice').delete(`/v1/functions/${f.id}`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/functions/${f.id}`)).status).toBe(404);
    expect(await auditOf(f.id)).toHaveLength(1);
  });

  test('needs manage_functions: a plain member is refused and nothing changes or is audited', async () => {
    const f = await orphan();
    const r = await as('carol').delete(`/v1/functions/${f.id}`);
    expect(r.status).toBe(403);
    expect(r.body.error?.code ?? r.body.code).toBe('missing_permission');
    expect(await exists(f.id)).toBe(true);
    expect(await auditOf(f.id)).toHaveLength(0);
  });

  test('someone outside the workspace learns nothing: 404, and the function stays', async () => {
    const f = await orphan();
    expect((await as('erin').delete(`/v1/functions/${f.id}`)).status).toBe(404);
    expect(await exists(f.id)).toBe(true);
  });

  test('an unknown or malformed id is 404', async () => {
    expect((await as('alice').delete('/v1/functions/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await as('alice').delete('/v1/functions/not-a-uuid')).status).toBe(404);
  });

  test('a function with a published version is refused (archive it instead); it and its versions stay', async () => {
    const f = await orphan();
    await adminSql(`update public.function_versions set status = 'published', published_at = now() where id = $1`, [f.versionId]);
    await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [f.id, f.versionId]);
    const r = await as('alice').delete(`/v1/functions/${f.id}`);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('published');
    expect(await exists(f.id)).toBe(true);
    expect(await versionsOf(f.id)).toBe(1);
    expect(await auditOf(f.id)).toHaveLength(0);
  });

  test('a function an older published version of which exists (a new draft on top) is refused too', async () => {
    const f = await orphan();
    await adminSql(`update public.function_versions set status = 'published', published_at = now() where id = $1`, [f.versionId]);
    await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [f.id, f.versionId]);
    expect((await as('alice').post(`/v1/functions/${f.id}/draft`).send()).status).toBe(200); // draft v2 on top of the published v1
    expect((await as('alice').delete(`/v1/functions/${f.id}`)).status).toBe(409);
    expect(await versionsOf(f.id)).toBe(2);
  });

  test('a function still referenced by a workflow is refused with in_use; removing the reference lets it go', async () => {
    const f = await orphan();
    const w = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'finish', allowedRoles: [] }] });
    await adminSql(`update public.transitions set checks = $2::jsonb where version_id = $1 and key = 'finish'`, [
      w.versionId,
      JSON.stringify([{ key: 'c', label: 'C', function: { functionId: f.id } }]),
    ]);
    const r = await as('alice').delete(`/v1/functions/${f.id}`);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('in_use');
    expect(await exists(f.id)).toBe(true);
    await adminSql(`update public.transitions set checks = '[]'::jsonb where version_id = $1 and key = 'finish'`, [w.versionId]);
    expect((await as('alice').delete(`/v1/functions/${f.id}`)).status).toBe(204);
  });

  test('a draft that was run (it has audit results) is refused with has_results, never a 500; the append-only results stay', async () => {
    const f = await orphan();
    await adminSql(`insert into public.function_results (workspace_id, function_version_id, inputs_hash, context) values ($1, $2, 'h', 'check')`, [ws, f.versionId]);
    const r = await as('alice').delete(`/v1/functions/${f.id}`);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('has_results');
    expect(await exists(f.id)).toBe(true);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.function_results where function_version_id = $1`, [f.versionId]))[0].n)).toBe(1);
  });

  test('the same key can be created again after a delete', async () => {
    const f = await orphan();
    expect((await as('alice').delete(`/v1/functions/${f.id}`)).status).toBe(204);
    expect((await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: f.key, name: 'Again' })).status).toBe(201);
  });
});
