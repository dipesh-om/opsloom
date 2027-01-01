// Track O Task 11: where submitted values go (`store_at`) and the rows form path (`formVersionId` on POST/PATCH rows).
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { uuidv7 } from '@wb/types';
import type { FormDefinition } from '@wb/types';
import { formDefinitionSchema, planFormWrites } from '@wb/forms/logic';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(60_000);

const CREATED_BY_ME = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
const def = (fields: unknown[], settings: Record<string, unknown> = {}): FormDefinition =>
  ({ schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single', ...settings }, sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields }], actions: [] }) as unknown as FormDefinition;

describe('[forms] store', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  let tableId: string;
  let otherTableId: string;
  let viewOnlyTableId: string;
  let createForm: string;
  let editForm: string;

  const bind = (fields: unknown[], settings: Record<string, unknown> = {}) => def(fields, settings);
  const CREATE_FIELDS = [
    { key: 'name', type: 'text', column: 'name', required: true },
    { key: 'code', type: 'text', column: 'code' },
    { key: 'secret', type: 'text', column: 'secret' },
    { key: 'plan', type: 'text', column: 'plan', read_only: true },
    { key: 'note', type: 'text' },
  ];

  async function newRow(values: Record<string, unknown>, user: 'alice' | 'bob' = 'alice', table = tableId): Promise<{ id: string; version: number }> {
    return (await as(user).post(`/v1/tables/${table}/rows`).send({ values }).expect(201)).body;
  }

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const cols = [colReq('text', { key: 'name' }), colReq('text', { key: 'code', unique: true }), colReq('text', { key: 'secret' }), colReq('text', { key: 'plan' }), colReq('text', { key: 'nick' }), colReq('number', { key: 'age_n' }), colReq('text', { key: 'tier' }), colReq('text', { key: 'country' }), colReq('text', { key: 'state' }), colReq('number', { key: 'amount' }), colReq('date', { key: 'due' }), colReq('datetime', { key: 'seen_at' })];
    tableId = (await makeTable(ws, 'alice', 'store_main', cols)).id;
    otherTableId = (await makeTable(ws, 'alice', 'store_other', [colReq('text', { key: 'name' })])).id;
    viewOnlyTableId = (await makeTable(ws, 'alice', 'store_view', [colReq('text', { key: 'name' })], { memberActions: ['view'] })).id;
    await setColumnLevel(ws, tableId, 'secret', 'member', 'hidden');
    await setColumnLevel(ws, tableId, 'plan', 'member', 'read');
    createForm = (await makeForm(ws, { tableId, definition: bind(CREATE_FIELDS), publish: true })).versionId;
    editForm = (
      await makeForm(ws, {
        tableId,
        publish: true,
        definition: bind([
          { key: 'name', type: 'text', column: 'name' },
          { key: 'plan', type: 'text', column: 'plan', read_only: true },
          { key: 'nick', type: 'text', column: 'nick' },
        ]),
      })
    ).versionId;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('create form writes bound values through RowWriter with the caller\'s origin (ui for the builder/ops client, api otherwise)', async () => {
    const viaApi = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme API' }, formVersionId: createForm }).expect(201);
    expect((await adminSql<{ origin: string }>(`select origin from row_history where row_id = $1`, [viaApi.body.id]))[0]!.origin).toBe('api');
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).set('x-wb-client', 'builder').send({ values: { name: 'Acme', note: 'local' }, formVersionId: createForm }).expect(201);
    expect(r.body.values.name).toBe('Acme');
    expect('note' in r.body.values).toBe(false);
    expect((await adminSql<{ origin: string }>(`select origin from row_history where row_id = $1`, [r.body.id]))[0]!.origin).toBe('ui');
  });

  test('invalid submit gives 422 invalid_form with the per-field map', async () => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: {}, formVersionId: createForm }).expect(422);
    expect(r.body.code).toBe('invalid_form');
    expect(r.body.details.errors).toEqual({ name: 'Required' });
  });

  test('edit form: emptied bound field writes null, read-only bound field untouched', async () => {
    const row = await newRow({ name: 'Old', plan: 'gold', nick: 'nn' });
    const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'New', plan: 'platinum' }, expectedVersion: row.version, formVersionId: editForm }).expect(200);
    expect(r.body.values.name).toBe('New');
    expect(r.body.values.nick).toBeNull();
    expect(r.body.values.plan).toBe('gold');
    expect(r.body.version).toBe(row.version + 1);
  });

  test('a stale expectedVersion gives the same 409 as a normal PATCH', async () => {
    const row = await newRow({ name: 'V1' });
    await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'V2' }, expectedVersion: row.version }).expect(200);
    const viaForm = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'V3' }, expectedVersion: row.version, formVersionId: editForm }).expect(409);
    const plain = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'V3' }, expectedVersion: row.version }).expect(409);
    expect(viaForm.body.code).toBe('version_conflict');
    expect(viaForm.body.code).toBe(plain.body.code);
    expect((await as('alice').get(`/v1/tables/${tableId}/rows/${row.id}`)).body.row.values.name).toBe('V2');
  });

  test('a write that fails leaves no row behind (one transaction)', async () => {
    const before = (await adminSql<{ n: string }>(`select count(*)::text n from public.row_history where table_id = $1`, [tableId]))[0]!.n;
    await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'ok', code: 'dup-tx', nope: 1 }, formVersionId: createForm }).expect(201);
    await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'again', code: 'DUP-TX ' }, formVersionId: createForm }).expect(422);
    const after = (await adminSql<{ n: string }>(`select count(*)::text n from public.row_history where table_id = $1`, [tableId]))[0]!.n;
    expect(Number(after) - Number(before)).toBe(1);
  });

  test('a unique column conflict at write time is invalid_form on the field', async () => {
    await newRow({ name: 'first', code: 'taken-1' });
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'second', code: 'Taken-1' }, formVersionId: createForm }).expect(422);
    expect(r.body.code).toBe('invalid_form');
    expect(Object.keys(r.body.details.errors)).toEqual(['code']);
  });

  test('hidden and read-only columns are never written even when the client sends them', async () => {
    const r = await as('bob').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Bob', secret: 'leak', plan: 'hacked' }, formVersionId: createForm }).expect(201);
    expect('secret' in r.body.values).toBe(false);
    const stored = (await as('alice').get(`/v1/tables/${tableId}/rows/${r.body.id}`)).body.row.values;
    expect(stored.secret ?? null).toBeNull();
    expect(stored.plan ?? null).toBeNull();
  });

  test('run-local verification still gates a table create form', async () => {
    const v = (
      await makeForm(ws, {
        tableId,
        publish: true,
        definition: def([{ key: 'name', type: 'text', column: 'name' }, { key: 'dl_ok', type: 'verification', required: true, rules: { operation: 'mock.dl_verify', inputs: {} } }]),
      })
    ).versionId;
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, formVersionId: v }).expect(422);
    expect(r.body.code).toBe('invalid_form');
    expect(Object.keys(r.body.details.errors)).toEqual(['dl_ok']);
  });

  test('a draft or other-table form version gives 400 bad_request', async () => {
    const draft = (await makeForm(ws, { tableId, definition: bind(CREATE_FIELDS) })).versionId;
    const other = (await makeForm(ws, { tableId: otherTableId, definition: bind([{ key: 'name', type: 'text', column: 'name' }]), publish: true })).versionId;
    const noTable = (await makeForm(ws, { definition: bind([{ key: 'name', type: 'text' }]), publish: true })).versionId;
    for (const v of [draft, other, noTable, randomUUID(), 'nope']) {
      const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, formVersionId: v }).expect(400);
      expect(r.body.code).toBe('bad_request');
    }
  });

  test('a superseded (archived) version and an archived form are refused', async () => {
    const f = await makeForm(ws, { tableId, definition: bind(CREATE_FIELDS), publish: true });
    await adminSql(`update public.form_versions set status = 'archived' where id = $1`, [f.versionId]);
    const [v2] = await adminSql<{ id: string }>(
      `insert into public.form_versions (workspace_id, form_id, version, status, definition, published_at) select workspace_id, form_id, 2, 'published', definition, now() from public.form_versions where id = $1 returning id`,
      [f.versionId],
    );
    await adminSql(`update public.forms set published_version_id = $2 where id = $1`, [f.formId, v2!.id]);
    expect((await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, formVersionId: f.versionId }).expect(400)).body.code).toBe('bad_request');
    await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, formVersionId: v2!.id }).expect(201);
    await adminSql(`update public.forms set archived_at = now() where id = $1`, [f.formId]);
    expect((await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, formVersionId: v2!.id }).expect(400)).body.code).toBe('bad_request');
  });

  test('a create form is refused when the actor lacks the create action', async () => {
    const v = (await makeForm(ws, { tableId: viewOnlyTableId, definition: bind([{ key: 'name', type: 'text', column: 'name' }]), publish: true })).versionId;
    const r = await as('bob').post(`/v1/tables/${viewOnlyTableId}/rows`).send({ values: { name: 'x' }, formVersionId: v }).expect(403);
    expect(r.body.code).toBe('forbidden');
  });

  describe('editing outside the actor scope', () => {
    let hidden: { id: string; version: number };
    let visibleNotEditable: { id: string; version: number };
    beforeAll(async () => {
      hidden = await newRow({ name: 'Hidden', code: 'secret-code' });
      visibleNotEditable = await newRow({ name: 'Visible' });
    });
    afterAll(async () => {
      await setGrant(ws, tableId, 'member', ['view', 'create', 'edit', 'delete']);
    });
    const patch = (user: 'bob', row: { id: string }, values: Record<string, unknown>, form?: string) =>
      as(user).patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values, expectedVersion: 1, ...(form ? { formVersionId: form } : {}) });

    test('a row outside the edit scope is refused like a normal PATCH', async () => {
      await setGrant(ws, tableId, 'member', ['view', 'edit'], { edit: CREATED_BY_ME });
      const viaForm = await patch('bob', visibleNotEditable, { name: 'Mine' }, editForm);
      const plain = await patch('bob', visibleNotEditable, { name: 'Mine' });
      expect(viaForm.status).toBe(plain.status);
      expect(viaForm.body.code).toBe(plain.body.code);
      expect(viaForm.status).toBeGreaterThanOrEqual(400);
      expect((await as('alice').get(`/v1/tables/${tableId}/rows/${visibleNotEditable.id}`)).body.row.values.name).toBe('Visible');
    });

    test('a row outside the view scope, a missing row and an unknown id look the same (no unique-value leak)', async () => {
      await setGrant(ws, tableId, 'member', ['view', 'edit'], { view: CREATED_BY_ME, edit: CREATED_BY_ME });
      const codeForm = (await makeForm(ws, { tableId, publish: true, definition: bind([{ key: 'code', type: 'text', column: 'code', unique: true }]) })).versionId;
      const a = await patch('bob', hidden, { code: 'secret-code' }, codeForm);
      const b = await patch('bob', { id: randomUUID() }, { code: 'secret-code' }, codeForm);
      const c = await patch('bob', hidden, { code: 'secret-code' });
      expect(a.status).toBe(404);
      expect(a.body.code).toBe('not_found');
      expect(a.body).toEqual(expect.objectContaining({ code: b.body.code, message: b.body.message }));
      expect(a.body.code).toBe(c.body.code);
      expect(a.body.details).toBeUndefined();
    });

    test('an archived stored row is not editable through a form', async () => {
      await setGrant(ws, tableId, 'member', ['view', 'create', 'edit', 'delete']);
      const row = await newRow({ name: 'Arch' });
      await as('alice').post(`/v1/tables/${tableId}/rows/archive`).send({ rowIds: [row.id] });
      const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'Z' }, expectedVersion: row.version, formVersionId: editForm });
      expect(r.status).toBe(404);
    });
  });

  const ctxAlice = (): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} } as Actor, requestId: 'req-store2' });
  const tableMeta = () => t.app.get(DbService).withTenant(ctxAlice(), (tx) => tableCatalog().load(tx, tableId, { workspaceId: ws }));
  const tableCatalog = () => t.app.get(TableCatalog);
  const countRows = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(distinct row_id)::text n from public.row_history where table_id = $1`, [tableId]))[0]!.n);

  describe('row.* conditions see the stored row on an edit form', () => {
    test('a required field with visible_if row.country == "IN" is enforced on the server', async () => {
      const v = (
        await makeForm(ws, {
          tableId, publish: true,
          definition: def([{ key: 'name', type: 'text', column: 'name' }, { key: 'nick', type: 'text', column: 'nick', required: true, visible_if: { '==': [{ var: 'row.country' }, 'IN'] } }]),
        })
      ).versionId;
      const inRow = await newRow({ name: 'A', country: 'IN' });
      const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${inRow.id}`).send({ values: { name: 'A2' }, expectedVersion: inRow.version, formVersionId: v }).expect(422);
      expect(r.body.details.errors).toEqual({ nick: 'Required' });
      const usRow = await newRow({ name: 'B', country: 'US' });
      await as('alice').patch(`/v1/tables/${tableId}/rows/${usRow.id}`).send({ values: { name: 'B2' }, expectedVersion: usRow.version, formVersionId: v }).expect(200);
    });

    test('read_only_if row.state == "approved" locks the field on the server', async () => {
      const v = (
        await makeForm(ws, {
          tableId, publish: true,
          definition: def([{ key: 'name', type: 'text', column: 'name', read_only_if: { '==': [{ var: 'row.state' }, 'approved'] } }, { key: 'nick', type: 'text', column: 'nick' }]),
        })
      ).versionId;
      const row = await newRow({ name: 'Keep', state: 'approved', nick: 'n' });
      const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'Changed', nick: 'n2' }, expectedVersion: row.version, formVersionId: v }).expect(200);
      expect(r.body.values.name).toBe('Keep');
      expect(r.body.values.nick).toBe('n2');
    });
  });

  test('a read_only_if field never overwrites the stored value with its default on edit; create writes the default', async () => {
    const v = (
      await makeForm(ws, {
        tableId, publish: true,
        definition: def([
          { key: 'name', type: 'text', column: 'name' },
          { key: 'locked', type: 'checkbox' },
          { key: 'tier', type: 'text', column: 'tier', default: 'basic', read_only_if: { '==': [{ var: 'form.locked' }, true] } },
        ]),
      })
    ).versionId;
    const row = await newRow({ name: 'T', tier: 'gold' });
    const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values: { name: 'T2', locked: true }, expectedVersion: row.version, formVersionId: v }).expect(200);
    expect(r.body.values.tier).toBe('gold');
    const c = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'T3', locked: true }, formVersionId: v }).expect(201);
    expect(c.body.values.tier).toBe('basic');
  });

  test('the form check is repeated in the write transaction: a publish or archive in between refuses the write', async () => {
    const f = await makeForm(ws, { tableId, definition: def([{ key: 'name', type: 'text', column: 'name' }]), publish: true });
    const before = await countRows();
    const archiveBetween = async () => {
      await adminSql(`update public.forms set archived_at = now() where id = $1`, [f.formId]);
    };
    await expect(forms.submitRowForm(ctxAlice(), await tableMeta(), null, f.versionId, { name: 'race' }, { bind: archiveBetween })).rejects.toMatchObject({ code: 'bad_request' });
    const g = await makeForm(ws, { tableId, definition: def([{ key: 'name', type: 'text', column: 'name' }]), publish: true });
    const supersede = async () => {
      await adminSql(`update public.form_versions set status = 'archived' where id = $1`, [g.versionId]);
      const [v2] = await adminSql<{ id: string }>(
        `insert into public.form_versions (workspace_id, form_id, version, status, definition, published_at) select workspace_id, form_id, 2, 'published', definition, now() from public.form_versions where id = $1 returning id`,
        [g.versionId],
      );
      await adminSql(`update public.forms set published_version_id = $2 where id = $1`, [g.formId, v2!.id]);
    };
    await expect(forms.submitRowForm(ctxAlice(), await tableMeta(), null, g.versionId, { name: 'race' }, { bind: supersede })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await countRows()).toBe(before);
  });

  describe('RowWriter errors reach the form as invalid_form', () => {
    const ageForm = () => makeForm(ws, { tableId, publish: true, definition: def([{ key: 'name', type: 'text', column: 'name' }, { key: 'age', type: 'text', column: 'age_n' }]) });

    test('a value the column refuses but the form accepts is invalid_form on the field, and the row is not written', async () => {
      const { versionId } = await ageForm();
      const before = await countRows();
      const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Bad age', age: 'abc' }, formVersionId: versionId }).expect(422);
      expect(r.body.code).toBe('invalid_form');
      expect(Object.keys(r.body.details.errors)).toEqual(['age']);
      expect(await countRows()).toBe(before);
    });

    test('a write that succeeded inside the transaction is rolled back when it ends in an error (one transaction)', async () => {
      const { versionId } = await ageForm();
      const before = await countRows();
      const real = RowWriter.prototype.write;
      const spy = jest.spyOn(RowWriter.prototype, 'write').mockImplementationOnce(async function (this: RowWriter, ...args: Parameters<RowWriter['write']>) {
        await real.apply(this, args);
        throw new PlatformError('invalid_values', 'x', { errors: { name: 'late failure' } });
      });
      try {
        const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Rolled back' }, formVersionId: versionId }).expect(422);
        expect(r.body.details.errors).toEqual({ name: 'late failure' });
      } finally {
        spy.mockRestore();
      }
      expect(await countRows()).toBe(before);
    });

    test('errors keyed by a column that is not bound in the form go under _form, never under a colliding field key', async () => {
      const { versionId } = await makeForm(ws, { tableId, publish: true, definition: def([{ key: 'name', type: 'text', column: 'name' }, { key: 'country', type: 'text' }]) });
      const spy = jest.spyOn(RowWriter.prototype, 'write').mockRejectedValueOnce(new PlatformError('invalid_values', 'x', { errors: { country: 'column says no' } }));
      try {
        const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'N', country: 'IN' }, formVersionId: versionId }).expect(422);
        expect(r.body.details.errors).toEqual({ _form: 'column says no' });
      } finally {
        spy.mockRestore();
      }
    });
  });

  test('realtime is notified after commit on the form path', async () => {
    const rt = t.app.get(RealtimeService);
    const spy = jest.spyOn(rt, 'notifyRowChanged');
    try {
      const c = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'RT' }, formVersionId: createForm }).expect(201);
      expect(spy).toHaveBeenCalledWith(ws, tableId, c.body.id, 'created', expect.anything());
      await as('alice').patch(`/v1/tables/${tableId}/rows/${c.body.id}`).send({ values: { name: 'RT2' }, expectedVersion: c.body.version, formVersionId: editForm }).expect(200);
      expect(spy).toHaveBeenCalledWith(ws, tableId, c.body.id, 'updated', expect.anything());
    } finally {
      spy.mockRestore();
    }
  });

  test('an idempotent replay of a form create returns the first response and writes one row', async () => {
    const k = `key-${randomUUID()}`;
    const before = await countRows();
    const a = await as('alice').post(`/v1/tables/${tableId}/rows`).set('Idempotency-Key', k).send({ values: { name: 'Idem' }, formVersionId: createForm }).expect(201);
    const b = await as('alice').post(`/v1/tables/${tableId}/rows`).set('Idempotency-Key', k).send({ values: { name: 'Idem' }, formVersionId: createForm }).expect(201);
    expect(b.body.id).toBe(a.body.id);
    expect(await countRows()).toBe(before + 1);
  });

  test('expectedVersion is required to edit; a create with an existing client id is duplicate_key, not an edit', async () => {
    const row = await newRow({ name: 'Exists' });
    await expect(forms.submitRowForm(ctxAlice(), await tableMeta(), row.id, editForm, { name: 'x' }, {})).rejects.toMatchObject({ code: 'bad_request' });
    const dup = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ id: row.id, values: { name: 'Overwrite' }, formVersionId: createForm }).expect(409);
    expect(dup.body.code).toBe('duplicate_key');
    expect((await as('alice').get(`/v1/tables/${tableId}/rows/${row.id}`)).body.row.values.name).toBe('Exists');
  });

  test('two concurrent form creates of one client id: one 201, one 409, the row holds the winner\'s values', async () => {
    const id = uuidv7();
    const post = (name: string) => as('alice').post(`/v1/tables/${tableId}/rows`).send({ id, values: { name }, formVersionId: createForm });
    const [a, b] = await Promise.all([post('first'), post('second')]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const winner = a.status === 201 ? 'first' : 'second';
    expect((await as('alice').get(`/v1/tables/${tableId}/rows/${id}`)).body.row.values.name).toBe(winner);
    expect((a.status === 409 ? a : b).body.code).toBe('duplicate_key');
  });

  test('stored values win over a caller-supplied root.row (a forged status cannot lift a read_only_if lock)', async () => {
    const { versionId } = await makeForm(ws, {
      tableId, publish: true,
      definition: def([{ key: 'name', type: 'text', column: 'name', read_only_if: { '==': [{ var: 'row.state' }, 'approved'] } }, { key: 'nick', type: 'text', column: 'nick' }]),
    });
    const row = await newRow({ name: 'Locked', state: 'approved' });
    const r = await forms.validateSubmission(ctxAlice(), versionId, { name: 'Forged', nick: 'n' }, { row: { id: row.id, state: 'draft' } });
    expect(r.errors).toEqual({});
    expect(r.values).toEqual({ nick: 'n' });
  });

  test('stored values reach conditions as cells: number, date and datetime columns', async () => {
    const row = await newRow({ name: 'Cells', amount: 100, due: '2026-01-02', seen_at: '2026-01-02T03:04:05.000Z' });
    const iso = (await as('alice').get(`/v1/tables/${tableId}/rows/${row.id}`)).body.row.values.seen_at as string;
    for (const cond of [{ '===': [{ var: 'row.amount' }, 100] }, { '==': [{ var: 'row.due' }, '2026-01-02'] }, { '==': [{ var: 'row.seen_at' }, iso] }]) {
      const { versionId } = await makeForm(ws, {
        tableId, publish: true,
        definition: def([{ key: 'name', type: 'text', column: 'name' }, { key: 'nick', type: 'text', column: 'nick', required: true, visible_if: cond }]),
      });
      const r = await forms.validateSubmission(ctxAlice(), versionId, { name: 'x' }, { row: { id: row.id } });
      expect(r.errors).toEqual({ nick: 'Required' });
    }
  });

  test('the submit waits for a lock held on the form row by another connection (share lock in the write transaction)', async () => {
    const f = await makeForm(ws, { tableId, definition: def([{ key: 'name', type: 'text', column: 'name' }]), publish: true });
    const other = new Client({ connectionString: process.env.DATABASE_URL_DIRECT });
    await other.connect();
    try {
      await other.query('begin');
      await other.query('select id from public.forms where id = $1 for update', [f.formId]);
      let settled = false;
      const p = forms.submitRowForm(ctxAlice(), await tableMeta(), null, f.versionId, { name: 'waits' }, {}).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 1500));
      expect(settled).toBe(false);
      await other.query('commit');
      await expect(p).resolves.toMatchObject({ values: { name: 'waits' } });
    } finally {
      await other.end();
    }
  });

  test('store_at nests run-local values for workflow forms (planFormWrites)', async () => {
    const d = def(
      [
        { key: 'reason', type: 'text', required: true },
        { key: 'amount', type: 'number' },
        { key: 'name', type: 'text', column: 'name' },
      ],
      { store_at: 'approval' },
    );
    const { versionId } = await makeForm(ws, { tableId, definition: d, publish: true });
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} } as Actor, requestId: 'req-store' };
    const r = await forms.validateSubmission(ctx, versionId, { reason: 'ok', amount: 3, name: 'N' }, {});
    expect(r.errors).toEqual({});
    const plan = planFormWrites(formDefinitionSchema.parse(d) as never, r.values, { mode: 'create' });
    expect(plan.run).toEqual({ approval: { reason: 'ok', amount: 3 } });
    expect(plan.row).toEqual({ name: 'N' });
  });
});
