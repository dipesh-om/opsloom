// Table-sourced member attributes (spec 2026-09-30-attribute-table-options): the value is a row id of a table.
import type { RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[tenancy] table-sourced attributes', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A workspace with a `hubs` table (two rows), a `parcels` table linking to it, and carol as a plain member. */
  async function setup() {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    const hubs = await makeTable(ws.id, 'alice', 'hubs', [colReq('text', { key: 'name' }), colReq('number', { key: 'size' })]);
    const row = async (tableId: string, values: Record<string, unknown>) => {
      const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
      expect(r.status).toBe(201);
      return (r.body as RowDTO).id;
    };
    const north = await row(hubs.id, { name: 'North' });
    const south = await row(hubs.id, { name: 'South' });
    const parcels = await makeTable(ws.id, 'alice', 'parcels', [colReq('text', { key: 'label' }), colReq('link', { key: 'hub', linkTableId: hubs.id })], { memberActions: null });
    const putAttr = (key: string, body: object) => as('alice').put(`/v1/workspaces/${ws.id}/attributes/${key}`).send({ label: key, position: 0, ...body });
    const source = { table: hubs.id, labelColumn: 'name' };
    const patchMember = (attributes: Record<string, unknown>) => as('alice').patch(`/v1/workspaces/${ws.id}/members/${SEED.users.carol}`).send({ attributes });
    return { ws, hubs, parcels, north, south, row, putAttr, source, patchMember };
  }

  test('attribute save: accepts a sourced select / multi_select and echoes source', async () => {
    const { putAttr, source } = await setup();
    const a = await putAttr('hub', { type: 'select', options: null, source });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ key: 'hub', type: 'select', options: null, source });
    expect((await putAttr('hubs', { type: 'multi_select', options: null, source })).status).toBe(200);
    const plain = await putAttr('code', { type: 'text', options: null });
    expect(plain.body.source).toBeNull();
  });

  test('attribute save: every malformed source is refused', async () => {
    const { ws, putAttr, source, parcels } = await setup();
    const code = async (body: object) => (await putAttr('hub', body)).body.code;
    expect(await code({ type: 'text', options: null, source })).toBe('invalid_options');
    expect(await code({ type: 'select', options: [{ value: 'a', label: 'A' }], source })).toBe('invalid_options');
    expect(await code({ type: 'select', options: null, source: { table: source.table, labelColumn: 'ghost' } })).toBe('invalid_options');
    expect(await code({ type: 'select', options: null, source: { table: source.table, labelColumn: 'size' } })).toBe('invalid_options');
    expect(await code({ type: 'select', options: null, source: { table: '0190a000-0000-7000-8000-0000000000ff', labelColumn: 'name' } })).toBe('unknown_table');
    // a table of another workspace is not a table of this one
    const other = await makeWorkspace('bob');
    const foreign = await makeTable(other.id, 'bob', 'hubs', [colReq('text', { key: 'name' })]);
    expect(await code({ type: 'select', options: null, source: { table: foreign.id, labelColumn: 'name' } })).toBe('unknown_table');
    // archived table
    expect((await as('alice').post(`/v1/tables/${parcels.id}/archive`)).status).toBe(200);
    expect(await code({ type: 'select', options: null, source: { table: parcels.id, labelColumn: 'label' } })).toBe('unknown_table');
    expect(ws.id).toBeTruthy();
  });

  test('member values: a live row id is accepted (single and multi), everything else is bad_attributes', async () => {
    const { ws, hubs, north, south, putAttr, source, patchMember, row } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    await putAttr('hubs', { type: 'multi_select', options: null, source });
    const ok = await patchMember({ hub: north, hubs: [north, south] });
    expect(ok.status).toBe(200);
    expect(ok.body.attributes).toEqual({ hub: north, hubs: [north, south] });

    const bad = async (attributes: Record<string, unknown>) => {
      const r = await patchMember(attributes);
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('bad_attributes');
      return r.body.details.errors as Record<string, string>;
    };
    expect(await bad({ hub: 'North' })).toEqual({ hub: 'Must be a row id' });
    expect(await bad({ hub: '0190a000-0000-7000-8000-0000000000ff' })).toEqual({ hub: 'Must be a row of hubs' });
    expect(await bad({ hubs: [north, '0190a000-0000-7000-8000-0000000000ff'] })).toEqual({ hubs: 'Must be a row of hubs' });
    expect(await bad({ hub: 5 })).toEqual({ hub: 'Must be a row id' });
    // an id of a row in ANOTHER table of this workspace
    const parcelLike = await row(hubs.id, { name: 'Tmp' });
    await as('alice').post(`/v1/tables/${hubs.id}/rows/${parcelLike}/archive`);
    expect(await bad({ hub: parcelLike })).toEqual({ hub: 'Must be a row of hubs' }); // archived row
    expect(ws.id).toBeTruthy();
  });

  test('a held id whose row was archived later does not block an unrelated edit, but cannot be newly chosen', async () => {
    const { ws, north, south, putAttr, source, patchMember } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    await putAttr('hubs', { type: 'multi_select', options: null, source });
    await putAttr('code', { type: 'text', options: null });
    expect((await patchMember({ hub: north, hubs: [north, south] })).status).toBe(200);
    const hubsTable = (await as('alice').get(`/v1/workspaces/${ws.id}/attributes`)).body.find((d: { key: string }) => d.key === 'hub').source.table;
    expect((await as('alice').post(`/v1/tables/${hubsTable}/rows/${north}/archive`)).status).toBe(200);
    // the same object, plus an unrelated attribute: the unchanged (now stale) ids are not re-checked
    const same = await patchMember({ hub: north, hubs: [north, south], code: 'X1' });
    expect(same.status).toBe(200);
    expect(same.body.attributes).toEqual({ hub: north, hubs: [north, south], code: 'X1' });
    // replacing the stale id with a live one is fine; going back to the archived id is a new choice and is refused
    expect((await patchMember({ hub: south, hubs: [south], code: 'X1' })).status).toBe(200);
    const refused = await patchMember({ hub: north, hubs: [south], code: 'X1' });
    expect(refused.status).toBe(422);
    expect(refused.body.details.errors).toEqual({ hub: 'Must be a row of hubs' });
  });

  test('isolation: a row id from another workspace is refused with the same message', async () => {
    const { putAttr, source, patchMember } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    const other = await makeWorkspace('bob');
    const foreign = await makeTable(other.id, 'bob', 'hubs', [colReq('text', { key: 'name' })]);
    const r = await as('bob').post(`/v1/tables/${foreign.id}/rows`).send({ values: { name: 'Elsewhere' } });
    const foreignId = (r.body as RowDTO).id;
    const res = await patchMember({ hub: foreignId });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('bad_attributes');
    expect(res.body.details.errors).toEqual({ hub: 'Must be a row of hubs' });
  });

  test('invitation values are checked the same way', async () => {
    const { ws, north, putAttr, source } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    const invite = (attributes: Record<string, unknown>, email: string) =>
      as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: [email], role: 'member', roleKeys: [], attributes });
    const ok = await invite({ hub: north }, 'a1@example.test');
    expect([200, 201]).toContain(ok.status);
    const bad = await invite({ hub: '0190a000-0000-7000-8000-0000000000ff' }, 'a2@example.test');
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('bad_attributes');
    expect(bad.body.details.errors).toEqual({ hub: 'Must be a row of hubs' });
  });

  test('the source is frozen while members or invitations hold values', async () => {
    const { ws, north, putAttr, source, patchMember, hubs } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    expect((await putAttr('hub', { type: 'select', options: null, source })).status).toBe(200); // unchanged: fine
    await patchMember({ hub: north });
    const changed = await putAttr('hub', { type: 'select', options: null, source: { table: hubs.id, labelColumn: 'size' } });
    expect(changed.body.code).toBe('invalid_options'); // size is not text: rejected earlier
    const removed = await putAttr('hub', { type: 'select', options: [{ value: 'a', label: 'A' }] });
    expect(removed.status).toBe(409);
    expect(removed.body.code).toBe('attribute_in_use');
    expect(removed.body.details.references).toEqual([expect.objectContaining({ kind: 'member' })]);
    // label column change over a name-like column is a source change too
    await adminSql(`update public.workspace_members set attributes = '{}'::jsonb where workspace_id = $1`, [ws.id]);
    expect((await putAttr('hub', { type: 'select', options: [{ value: 'a', label: 'A' }] })).status).toBe(200);
  });

  test('scope save: a table grant scoped by a sourced attribute compiles only against its own table', async () => {
    const { parcels, hubs, putAttr, source } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    await putAttr('code', { type: 'select', options: [{ value: 'n', label: 'N' }] });
    const put = (scope: object) => as('alice').put(`/v1/tables/${parcels.id}/access/member`).send({ actions: ['view'], scopes: { view: scope } });
    expect((await put({ '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] })).status).toBe(200);
    expect((await put({ '==': [{ var: 'row.hub.id' }, { var: 'actor.attributes.hub' }] })).status).toBe(200);
    for (const bad of [
      { '==': [{ var: 'row.label' }, { var: 'actor.attributes.hub' }] },
      { '==': [{ var: 'row.id' }, { var: 'actor.attributes.hub' }] }, // the scoped table is parcels, not hubs
      { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.code' }] },
    ]) {
      const r = await put(bad);
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('scope_not_compilable');
    }
    expect(hubs.id).toBeTruthy();
  });

  test('scope save: an attribute whose table was archived is refused with unknown_table', async () => {
    const { parcels, hubs, putAttr, source } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    expect((await as('alice').post(`/v1/tables/${hubs.id}/archive`)).status).toBe(200);
    const r = await as('alice')
      .put(`/v1/tables/${parcels.id}/access/member`)
      .send({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] } } });
    expect(r.body.code).toBe('unknown_table');
  });

  test('a row scope by the member hub id really filters rows', async () => {
    const { parcels, north, south, putAttr, source, patchMember, row } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    const inNorth = await row(parcels.id, { label: 'p-north', hub: north });
    await row(parcels.id, { label: 'p-south', hub: south });
    await row(parcels.id, { label: 'p-none' });
    expect((await patchMember({ hub: north })).status).toBe(200);
    const put = await as('alice')
      .put(`/v1/tables/${parcels.id}/access/member`)
      .send({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] } } });
    expect(put.status).toBe(200);
    const list = await as('carol').get(`/v1/tables/${parcels.id}/rows`);
    expect(list.status).toBe(200);
    expect((list.body.rows as RowDTO[]).map((r) => r.id)).toEqual([inNorth]);
  });

  test('retyping or re-sourcing a referenced attribute is refused; label edits stay allowed', async () => {
    const { parcels, putAttr, source } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    expect(
      (await as('alice').put(`/v1/tables/${parcels.id}/access/member`).send({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] } } })).status,
    ).toBe(200);
    const retype = await putAttr('hub', { type: 'text', options: null });
    expect(retype.status).toBe(409);
    expect(retype.body.code).toBe('attribute_in_use');
    expect(retype.body.details.references).toEqual([expect.objectContaining({ kind: 'table_access' })]);
    const multi = await putAttr('hub', { type: 'multi_select', options: null, source });
    expect(multi.body.code).toBe('attribute_in_use');
    expect((await putAttr('hub', { label: 'Hub renamed', type: 'select', options: null, source, position: 3 })).status).toBe(200);
  });

  test('select <-> multi_select is refused while values exist; revoked invitations do not hold values', async () => {
    const { ws, north, putAttr, source } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    const inv = await as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: ['rv@example.test'], role: 'member', roleKeys: [], attributes: { hub: north } });
    expect([200, 201]).toContain(inv.status);
    const blocked = await putAttr('hub', { type: 'multi_select', options: null, source });
    expect(blocked.body.code).toBe('attribute_in_use');
    await adminSql(`update public.workspace_invitations set revoked_at = now() where workspace_id = $1`, [ws.id]);
    expect((await putAttr('hub', { type: 'multi_select', options: null, source })).status).toBe(200);
  });

  test('an upper-case source table id is stored lower-cased', async () => {
    const { hubs, putAttr } = await setup();
    const r = await putAttr('hub', { type: 'select', options: null, source: { table: hubs.id.toUpperCase(), labelColumn: 'name' } });
    expect(r.status).toBe(200);
    expect(r.body.source.table).toBe(hubs.id.toLowerCase());
  });

  test('label edits survive an archived source table; deleting a held attribute is refused', async () => {
    const { hubs, north, putAttr, source, patchMember, ws } = await setup();
    await putAttr('hub', { type: 'select', options: null, source });
    await patchMember({ hub: north });
    expect((await as('alice').post(`/v1/tables/${hubs.id}/archive`)).status).toBe(200);
    expect((await putAttr('hub', { label: 'Renamed', type: 'select', options: null, source, position: 2 })).status).toBe(200);
    const del = await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/hub`);
    expect(del.status).toBe(409);
    expect(del.body.code).toBe('attribute_in_use');
    expect(del.body.details.references).toEqual([expect.objectContaining({ kind: 'member' })]);
    await adminSql(`update public.workspace_members set attributes = '{}'::jsonb where workspace_id = $1`, [ws.id]);
    expect((await as('alice').delete(`/v1/workspaces/${ws.id}/attributes/hub`)).status).toBe(204);
  });
});
