import type { AttributeDefinitionDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { defineAttr, dropCreatedWorkspaces, makeFormRaw, makeWorkflowFixture, makeWorkspace, setTableGrantRaw } from '../support/factories';
import { as } from '../support/http';

describe('[tenancy] attribute definitions', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('upsert and list, invalid key', async () => {
    const ws = await makeWorkspace('alice');
    const r = await as('alice')
      .put(`/v1/workspaces/${ws.id}/attributes/region`)
      .send({ label: 'Region', type: 'select', options: [{ value: 'south', label: 'South' }], position: 0 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ key: 'region', label: 'Region', type: 'select', options: [{ value: 'south', label: 'South' }], position: 0 });

    const list = await as('alice').get(`/v1/workspaces/${ws.id}/attributes`);
    expect(list.status).toBe(200);
    expect(list.body.map((a: AttributeDefinitionDTO) => a.key)).toEqual(['region']);

    expect((await as('alice').put(`/v1/workspaces/${ws.id}/attributes/Region`).send({ label: 'R', type: 'text', options: null, position: 0 })).body.code).toBe('invalid_key');
  });

  test('select/multi_select need well-formed options', async () => {
    const ws = await makeWorkspace('alice');
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/attributes/tier`).send({ label: 'Tier', type: 'select', options: [], position: 0 })).body.code).toBe(
      'invalid_options',
    );
    expect((await as('alice').put(`/v1/workspaces/${ws.id}/attributes/tier`).send({ label: 'Tier', type: 'select', options: null, position: 0 })).body.code).toBe(
      'invalid_options',
    );
    expect(
      (
        await as('alice')
          .put(`/v1/workspaces/${ws.id}/attributes/tier`)
          .send({
            label: 'Tier',
            type: 'select',
            options: [
              { value: 'a', label: 'A' },
              { value: 'a', label: 'B' },
            ],
            position: 0,
          })
      ).body.code,
    ).toBe('invalid_options');
  });

  test('attributes need manage_roles', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    expect(
      (await as('carol').put(`/v1/workspaces/${ws.id}/attributes/region`).send({ label: 'Region', type: 'text', options: null, position: 0 })).body.code,
    ).toBe('missing_permission');
  });

  test('delete refused while a scope, transition condition, workflow start condition or form references it', async () => {
    const ws = await makeWorkspace('alice');
    await defineAttr(ws.id, 'region', 'text');
    await setTableGrantRaw(ws.id, 'member', { view: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] } });
    const r = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/region`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('attribute_in_use');
    expect(r.body.details.references).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'table_access' })]));
  });

  test('delete refused while a transition condition references it', async () => {
    const ws = await makeWorkspace('alice');
    await defineAttr(ws.id, 'region', 'text');
    await makeWorkflowFixture(ws.id, {
      status: 'draft',
      transitions: [{ key: 'approve', allowedRoles: ['owner'], condition: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] } }],
    });
    const r = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/region`);
    expect(r.body.code).toBe('attribute_in_use');
    expect(r.body.details.references).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'transition' })]));
  });

  test('delete refused while a form definition references it, with no prefix collision (region vs region2)', async () => {
    const ws = await makeWorkspace('alice');
    await defineAttr(ws.id, 'region', 'text');
    await defineAttr(ws.id, 'region2', 'text');
    await makeFormRaw(ws.id, { schema_version: 3, fields: [{ key: 'note', visibleIf: 'actor.attributes.region2 == "south"' }] });

    // Only region2 is referenced; region (a textual prefix of region2) must delete cleanly.
    const okDelete = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/region`);
    expect(okDelete.status).toBe(204);

    const blocked = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/region2`);
    expect(blocked.body.code).toBe('attribute_in_use');
    expect(blocked.body.details.references).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'form' })]));
  });

  test('delete happy path: no references, definition removed, audited', async () => {
    const ws = await makeWorkspace('alice');
    await as('alice').put(`/v1/workspaces/${ws.id}/attributes/tier`).send({ label: 'Tier', type: 'text', options: null, position: 0 });
    const r = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/tier`);
    expect(r.status).toBe(204);
    expect(await adminSql(`select 1 from workspace_attributes where workspace_id=$1 and key='tier'`, [ws.id])).toHaveLength(0);
    expect(await adminSql(`select target_id, data from audit_log where workspace_id=$1 and action='attribute.delete'`, [ws.id])).toEqual([
      { target_id: 'tier', data: { label: 'Tier' } },
    ]);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/tier`)).body.code).toBe('not_found');
  });
});
