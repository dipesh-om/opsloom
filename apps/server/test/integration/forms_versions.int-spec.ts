import { type FormDefinition, FormDTOSchema, FormVersionDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { FormsService } from '../../src/modules/forms/forms.service';
import { runWithRequestContext, type TenantContext } from '../../src/common/request-context';
import { SEED } from '../support/tokens';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, EMPTY_FORM_DEFINITION, makeForm, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const D: FormDefinition = {
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Send', layout: 'single' },
  sections: [{ id: 's1', title: 'Vendor', description: null, columns: 1, visible_if: null, fields: [{ key: 'name', type: 'text', label: 'Name', required: true }] }],
  actions: [],
} as FormDefinition;

const inCtx = <T,>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> =>
  runWithRequestContext({ requestId: ctx.requestId, actor: ctx.actor, workspaceId: ctx.workspaceId }, fn);

describe('[forms] versions', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  beforeAll(async () => {
    t = await createTestApp();
    // bob is a plain member here: no role grants manage_forms
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('create returns the form with an empty draft v1', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'vendor_form', name: 'Vendor', tableId }).expect(201);
    const form = FormDTOSchema.parse(r.body);
    expect(form).toMatchObject({ key: 'vendor_form', name: 'Vendor', description: null, tableId, publishedVersionId: null, archivedAt: null });
    expect(form.draftVersionId).not.toBeNull();
    const v = await as('alice').get(`/v1/form-versions/${form.draftVersionId}`).expect(200);
    expect(FormVersionDTOSchema.parse(v.body)).toMatchObject({ formId: form.id, version: 1, status: 'draft', publishedAt: null });
    expect(v.body.definition).toEqual(EMPTY_FORM_DEFINITION);
  });

  test('a table of another workspace is refused', async () => {
    const other = await makeWorkspace('zed');
    const foreign = (await makeTable(other.id, 'zed', 'foreign_tbl', [colReq('text', { key: 'name' })])).id;
    const r = await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'foreign_form', name: 'x', tableId: foreign });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('a malformed key → 422 validation_failed', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'Bad Key', name: 'x' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
  });

  test('draft returns the existing draft, else clones the latest version', async () => {
    const { formId, versionId } = await makeForm(ws, { definition: D, publish: true });
    const first = await as('alice').post(`/v1/forms/${formId}/draft`).expect(200);
    expect(first.body).toMatchObject({ formId, version: 2, status: 'draft' });
    expect(first.body.id).not.toBe(versionId);
    expect(first.body.definition).toEqual(D);
    const second = await as('alice').post(`/v1/forms/${formId}/draft`).expect(200);
    expect(second.body.id).toBe(first.body.id);
    const form = await as('bob').get(`/v1/forms/${formId}`).expect(200);
    expect(form.body).toMatchObject({ publishedVersionId: versionId, draftVersionId: first.body.id });
  });

  test('concurrent draft requests create one draft', async () => {
    const { formId } = await makeForm(ws, { definition: D, publish: true });
    const rs = await Promise.all([1, 2, 3].map(() => as('alice').post(`/v1/forms/${formId}/draft`)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
  });

  test('save stores the parsed definition (defaults filled) on a draft', async () => {
    const { versionId } = await makeForm(ws);
    const r = await as('alice').put(`/v1/form-versions/${versionId}`).send({ definition: D }).expect(200);
    expect(r.body.definition).toEqual(D);
    const back = await as('bob').get(`/v1/form-versions/${versionId}`).expect(200);
    expect(back.body.definition).toEqual(D);
    // builder shorthand: settings and actions may be omitted
    const min = await as('alice').put(`/v1/form-versions/${versionId}`).send({ definition: { schema_version: 3, sections: [] } }).expect(200);
    expect(min.body.definition).toEqual(EMPTY_FORM_DEFINITION);
  });

  test('a definition of the wrong shape → 422 validation_failed', async () => {
    const { versionId } = await makeForm(ws);
    for (const definition of [{ schema_version: 2, sections: [] }, { schema_version: 3 }, { schema_version: 3, sections: [], extra: 1 }]) {
      const r = await as('alice').put(`/v1/form-versions/${versionId}`).send({ definition });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
    }
  });

  test('saving a published version → 409 not_draft', async () => {
    const { versionId } = await makeForm(ws, { publish: true });
    const r = await as('alice').put(`/v1/form-versions/${versionId}`).send({ definition: D });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('not_draft');
    const [row] = await adminSql<{ definition: unknown }>(`select definition from public.form_versions where id = $1`, [versionId]);
    expect(row.definition).toEqual(EMPTY_FORM_DEFINITION);
  });

  test('member reads; writes need manage_forms', async () => {
    const { formId, versionId } = await makeForm(ws);
    await as('bob').get(`/v1/forms/${formId}`).expect(200);
    await as('bob').get(`/v1/form-versions/${versionId}`).expect(200);
    const list = await as('bob').get(`/v1/workspaces/${ws}/forms`).expect(200);
    expect(list.body.map((f: { id: string }) => f.id)).toContain(formId);

    const denied = [
      await as('bob').post(`/v1/workspaces/${ws}/forms`).send({ key: 'bobs_form', name: 'x' }),
      await as('bob').post(`/v1/forms/${formId}/draft`),
      await as('bob').post(`/v1/forms/${formId}/archive`),
      await as('bob').put(`/v1/form-versions/${versionId}`).send({ definition: D }),
    ];
    for (const r of denied) {
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_forms' } });
    }
  });

  test('duplicate key → 409 duplicate_key', async () => {
    await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'dup_form', name: 'a' }).expect(201);
    const r = await as('alice').post(`/v1/workspaces/${ws}/forms`).send({ key: 'dup_form', name: 'x' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('duplicate_key');
  });

  test('archive stamps archived_at and keeps the form listed', async () => {
    const { formId } = await makeForm(ws, { publish: true });
    const r = await as('alice').post(`/v1/forms/${formId}/archive`).expect(200);
    expect(FormDTOSchema.parse(r.body).archivedAt).not.toBeNull();
    const again = await as('alice').post(`/v1/forms/${formId}/archive`).expect(200);
    expect(again.body.archivedAt).toBe(r.body.archivedAt);
    const list = await as('alice').get(`/v1/workspaces/${ws}/forms`).expect(200);
    expect(list.body.find((f: { id: string }) => f.id === formId).archivedAt).toBe(r.body.archivedAt);
  });

  describe('[forms] publish', () => {
    const GHOST = {
      ...D,
      sections: [{ ...D.sections[0], fields: [{ key: 'name', label: 'Name', column: 'ghost' }] }],
    } as unknown as FormDefinition;
    const withAction = (operation: string) => ({ ...D, actions: [{ id: 'a1', operation, trigger: { button: true } }] }) as unknown as FormDefinition;

    test('check lists problems without changing the version', async () => {
      const tid = (await makeTable(ws, 'alice', 'chk_vendors', [colReq('text', { key: 'name' })])).id;
      const { versionId } = await makeForm(ws, { tableId: tid, definition: GHOST });
      const r = await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200);
      expect(r.body.ok).toBe(false);
      expect(r.body.problems[0].path).toBe('sections.0.fields.0.column');
      const [row] = await adminSql<{ status: string }>(`select status from public.form_versions where id = $1`, [versionId]);
      expect(row.status).toBe('draft');
      const good = await makeForm(ws, { tableId: tid, definition: D });
      expect((await as('bob').post(`/v1/form-versions/${good.versionId}/check`)).status).toBe(403);
      expect((await as('alice').post(`/v1/form-versions/${good.versionId}/check`).expect(200)).body).toEqual({ ok: true, problems: [], warnings: [] });
    });

    test('publish refuses with 422 invalid_definition and the same problems', async () => {
      const tid = (await makeTable(ws, 'alice', 'pub_vendors', [colReq('text', { key: 'name' })])).id;
      const { versionId } = await makeForm(ws, { tableId: tid, definition: GHOST });
      const check = await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200);
      const r = await as('alice').post(`/v1/form-versions/${versionId}/publish`).expect(422);
      expect(r.body.code).toBe('invalid_definition');
      expect(r.body.details.problems[0].path).toBe('sections.0.fields.0.column');
      expect(r.body.details.problems).toEqual(check.body.problems);
    });

    test('publish archives the previous version and sets published_version_id', async () => {
      const { formId, versionId: v1 } = await makeForm(ws, { definition: D, publish: true });
      const v2 = (await as('alice').post(`/v1/forms/${formId}/draft`).expect(200)).body.id as string;
      expect((await as('bob').post(`/v1/form-versions/${v2}/publish`)).status).toBe(403);
      const r = await as('alice').post(`/v1/form-versions/${v2}/publish`).expect(200);
      expect(FormVersionDTOSchema.parse(r.body)).toMatchObject({ id: v2, status: 'published' });
      expect(r.body.publishedAt).not.toBeNull();
      expect((await as('alice').get(`/v1/forms/${formId}`)).body.publishedVersionId).toBe(v2);
      expect((await as('alice').get(`/v1/form-versions/${v1}`)).body.status).toBe('archived');
      const [row] = await adminSql<{ published_by: string | null }>(`select published_by from public.form_versions where id = $1`, [v2]);
      expect(row.published_by).not.toBeNull();
    });

    test('publishing twice → 409 not_draft', async () => {
      const { versionId } = await makeForm(ws, { definition: D });
      await as('alice').post(`/v1/form-versions/${versionId}/publish`).expect(200);
      const r = await as('alice').post(`/v1/form-versions/${versionId}/publish`);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('not_draft');
    });

    test('currentPublishedVersionId follows publish', async () => {
      const forms = t.app.get(FormsService);
      const { formId, versionId } = await makeForm(ws, { definition: D });
      const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'test' };
      expect(await inCtx(ctx, () => forms.currentPublishedVersionId(ctx, formId))).toBeNull();
      await as('alice').post(`/v1/form-versions/${versionId}/publish`).expect(200);
      expect(await inCtx(ctx, () => forms.currentPublishedVersionId(ctx, formId))).toBe(versionId);
    });

    test('the pointer cannot reference another form\'s version (3-column FK)', async () => {
      const a = await makeForm(ws, { definition: D, publish: true });
      const b = await makeForm(ws, { definition: D });
      await expect(adminSql(`update public.forms set published_version_id = $2 where id = $1`, [b.formId, a.versionId])).rejects.toThrow(/forms_published_version_fkey/);
    });

    test('a form bound to an archived table cannot be published', async () => {
      const tid = (await makeTable(ws, 'alice', 'arch_vendors', [colReq('text', { key: 'name' })])).id;
      const { versionId } = await makeForm(ws, { tableId: tid, definition: D });
      await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [tid]);
      const r = await as('alice').post(`/v1/form-versions/${versionId}/publish`).expect(422);
      expect(r.body.details.problems).toEqual([{ path: 'table', message: 'The form\'s table is archived' }]);
    });

    test('concurrent double publish: one wins, the other gets 409 not_draft', async () => {
      const { versionId } = await makeForm(ws, { definition: D });
      const rs = await Promise.all([1, 2].map(() => as('alice').post(`/v1/form-versions/${versionId}/publish`)));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(rs.find((r) => r.status === 409)?.body.code).toBe('not_draft');
      const [row] = await adminSql<{ n: string }>(`select count(*)::text as n from public.form_versions where id = $1 and status = 'published'`, [versionId]);
      expect(row.n).toBe('1');
    });

    test('functions: unknown and unpublished functions are problems, a published one passes', async () => {
      const withFn = (id: string) =>
        ({ ...D, sections: [{ ...D.sections[0], fields: [{ key: 'name', label: 'Name', type: 'text', rules: { function: { functionId: id, versionId: null, bindings: [] } } }] }] }) as unknown as FormDefinition;
      const [fn] = await adminSql<{ id: string }>(`insert into public.functions (workspace_id, key, name) values ($1, 'fchk', 'Fchk') returning id`, [ws]);
      const problem = async (id: string) => (await as('alice').post(`/v1/form-versions/${(await makeForm(ws, { definition: withFn(id) })).versionId}/check`).expect(200)).body.problems;
      expect((await problem('00000000-0000-4000-8000-000000000000'))[0].path).toBe('sections.0.fields.0.rules.function');
      expect((await problem(fn.id))[0].message).toMatch(/isn't published/);
      const [v] = await adminSql<{ id: string }>(`insert into public.function_versions (workspace_id, function_id, version, status, code) values ($1, $2, 1, 'published', 'return 1') returning id`, [ws, fn.id]);
      await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [fn.id, v.id]);
      expect(await problem(fn.id)).toEqual([]);
    });

    test('functions: an archived function is not usable', async () => {
      const [fn] = await adminSql<{ id: string }>(`insert into public.functions (workspace_id, key, name) values ($1, 'farch', 'Farch') returning id`, [ws]);
      const [v] = await adminSql<{ id: string }>(`insert into public.function_versions (workspace_id, function_id, version, status, code) values ($1, $2, 1, 'published', 'return 1') returning id`, [ws, fn.id]);
      await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [fn.id, v.id]);
      const def = { ...D, sections: [{ ...D.sections[0], fields: [{ key: 'name', label: 'Name', type: 'text', rules: { function: { functionId: fn.id, versionId: null, bindings: [] } } }] }] } as unknown as FormDefinition;
      const { versionId } = await makeForm(ws, { definition: def });
      expect((await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200)).body.ok).toBe(true);
      await adminSql(`update public.functions set archived_at = now() where id = $1`, [fn.id]);
      const r = await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200);
      expect(r.body.problems.map((p: { path: string }) => p.path)).toEqual(['sections.0.fields.0.rules.function']);
    });

    test('functions: a pinned version must exist and belong to that function', async () => {
      const mk = async (key: string) => {
        const [fn] = await adminSql<{ id: string }>(`insert into public.functions (workspace_id, key, name) values ($1, $2, $2) returning id`, [ws, key]);
        const [v] = await adminSql<{ id: string }>(`insert into public.function_versions (workspace_id, function_id, version, status, code) values ($1, $2, 1, 'published', 'return 1') returning id`, [ws, fn.id]);
        await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [fn.id, v.id]);
        return { fn: fn.id, v: v.id };
      };
      const a = await mk('pin_a');
      const b = await mk('pin_b');
      const pinned = async (versionId: string) => {
        const def = { ...D, sections: [{ ...D.sections[0], fields: [{ key: 'name', label: 'Name', type: 'text', rules: { function: { functionId: a.fn, versionId, bindings: [] } } }] }] } as unknown as FormDefinition;
        const { versionId: id } = await makeForm(ws, { definition: def });
        return (await as('alice').post(`/v1/form-versions/${id}/check`).expect(200)).body;
      };
      expect(await pinned(a.v)).toEqual({ ok: true, problems: [], warnings: [] });
      expect((await pinned('00000000-0000-4000-8000-000000000000')).problems[0].path).toBe('sections.0.fields.0.rules.function');
      expect((await pinned(b.v)).problems[0].path).toBe('sections.0.fields.0.rules.function');
    });

    test('an archived table is not a link target', async () => {
      const tid = (await makeTable(ws, 'alice', 'lnk_target', [colReq('text', { key: 'name' })])).id;
      const def = { ...D, sections: [{ ...D.sections[0], fields: [{ key: 'ref', label: 'Ref', type: 'link', rules: { table: 'lnk_target' } }] }] } as unknown as FormDefinition;
      const { versionId } = await makeForm(ws, { definition: def });
      expect((await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200)).body).toEqual({ ok: true, problems: [], warnings: [] });
      await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [tid]);
      const r = await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200);
      expect(r.body.problems.map((p: { path: string }) => p.path)).toEqual(['sections.0.fields.0.rules.table']);
    });

    test('an archived form: no current published version, and it cannot be published', async () => {
      const forms = t.app.get(FormsService);
      const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'test' };
      const { formId, versionId: v1 } = await makeForm(ws, { definition: D, publish: true });
      expect(await inCtx(ctx, () => forms.currentPublishedVersionId(ctx, formId))).toBe(v1);
      const v2 = (await as('alice').post(`/v1/forms/${formId}/draft`).expect(200)).body.id as string;
      await as('alice').post(`/v1/forms/${formId}/archive`).expect(200);
      expect(await inCtx(ctx, () => forms.currentPublishedVersionId(ctx, formId))).toBeNull();
      const r = await as('alice').post(`/v1/form-versions/${v2}/publish`);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('conflict');
      expect((await as('alice').get(`/v1/forms/${formId}`)).body.publishedVersionId).toBe(v1);
    });

    test('operations come from connector_operations, functions from functions', async () => {
      const r1 = await as('alice').post(`/v1/form-versions/${(await makeForm(ws, { definition: withAction('acme.ping') })).versionId}/check`).expect(200);
      expect(r1.body.problems).toEqual([{ path: 'actions.0.operation', message: 'Operation "acme.ping" doesn\'t exist' }]);
      const [c] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'acme', 'Acme', 'http://x.test') returning id`, [ws]);
      await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, read_only) values ($1, $2, 'ping', 'Ping', true)`, [ws, c.id]);
      const r2 = await as('alice').post(`/v1/form-versions/${(await makeForm(ws, { definition: withAction('acme.ping') })).versionId}/check`).expect(200);
      expect(r2.body).toEqual({ ok: true, problems: [], warnings: [] });
    });
  });
});
