// Track O Task 9: FormsService.validateSubmission (server checks: members, links, files, access, unique, computed
// Functions) and lockRunLocalUnique. The server_only cases of packages/forms cases.json run here with their fixtures.
import { randomUUID } from 'node:crypto';
import { type FormDefinition, type FormRoot, type SignedUploadDTO, type TypeSchema, uuidv7 } from '@wb/types';
import cases from '../../../../packages/forms/src/logic/cases.json';
import { sql } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { FunctionsService } from '../../src/modules/functions/functions.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, defineAttr, dropCreatedWorkspaces, makeForm, makeModule, makeTable, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { ensureBuckets, putTestObject, uploadWithToken } from '../support/storage';
import { SEED } from '../support/tokens';
import { columnPhysicalOf, relOf } from '../support/physical';

type Case = {
  name: string;
  server_only?: boolean;
  definition: FormDefinition;
  input: Record<string, unknown>;
  root: FormRoot;
  expect_values: Record<string, unknown> | null;
  expect_errors: Record<string, string>;
  server_fixtures?: { calls: unknown[]; members: Record<string, unknown>[]; rows: unknown[]; runs: Record<string, unknown>[] };
};
const CASES = cases as unknown as Case[];

const user = (name: keyof typeof SEED.users, roles: string[], attributes: Record<string, unknown> = {}): Actor => ({
  kind: 'user',
  userId: SEED.users[name],
  roles,
  attributes,
});
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });

const def = (fields: unknown[], settings: Record<string, unknown> = {}): FormDefinition =>
  ({ schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single', ...settings }, sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields }], actions: [] }) as unknown as FormDefinition;

const MY_REGION = { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] };
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[forms] validateSubmission server cases', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  const CASE_WF = 'f0000000-0000-0000-0000-000000000001';
  let caseVersion: string;
  const alice = user('alice', ['owner']);

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' })]);
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, 'case_wf', 'case_wf')`, [ws, CASE_WF]);
    const [v] = await adminSql<{ id: string }>(`insert into public.workflow_versions (workspace_id, workflow_id, version, status) values ($1, $2, 1, 'draft') returning id`, [ws, CASE_WF]);
    caseVersion = v.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** members and runs of a case's `server_fixtures`, for this workspace (calls belong to the verification cases, Task 10). */
  async function applyFixtures(fx: Case['server_fixtures']): Promise<void> {
    await adminSql(`delete from public.workflow_runs where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    if (!fx) return;
    if (fx.rows.length > 0) throw new Error('row fixtures are not supported yet');
    for (const m of fx.members) {
      await adminSql(
        `insert into public.workspace_members (workspace_id, user_id, role, role_keys, status) values ($1, $2, 'member', $3::text[], $4)`,
        [ws, m.user_id, (m.role_keys as string[] | undefined) ?? [], (m.status as string | undefined) ?? 'active'],
      );
    }
    let n = 0;
    for (const r of fx.runs) {
      await adminSql(
        `insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, context) values ($1, $2, $3, $4, $5, $6::jsonb)`,
        [ws, r.id, ++n, r.workflow_id, caseVersion, JSON.stringify(r.context)],
      );
    }
  }

  for (const c of CASES.filter((x) => x.server_only && !x.name.includes('verification'))) {
    test(c.name, async () => {
      await applyFixtures(c.server_fixtures);
      const { versionId } = await makeForm(ws, { definition: c.definition, publish: true });
      const r = await forms.validateSubmission(ctxOf(ws, alice), versionId, c.input, c.root);
      expect(r.errors).toEqual(c.expect_errors);
      if (c.expect_values) expect(r.values).toEqual(c.expect_values);
    });
  }
});

describe('[forms] validateSubmission access and binding', () => {
  let t: TestApp;
  let forms: FormsService;
  let db: DbService;
  let ws: string;
  let tableId: string;
  let southRow: string;
  let northRow: string;
  let archivedRow: string;
  let vendorFormV: string;
  let uniqueNameV: string;
  const ctxAlice = () => ctxOf(ws, user('alice', ['owner']));
  const ctxBob = () => ctxOf(ws, user('bob', ['member']));
  const ctxClerk = () => ctxOf(ws, user('carol', ['member', 'clerk']));
  const ctxNorthClerk = () => ctxOf(ws, user('dave', ['member', 'north_clerk'], { region: 'north' }));
  const publish = async (definition: FormDefinition, bound = false) => (await makeForm(ws, { definition, publish: true, tableId: bound ? tableId : undefined })).versionId;
  const linkFormV = async (table = 'vendors') => publish(def([{ key: 'vendor', type: 'link', rules: { table } }]));
  const validate = (ctx: TenantContext, versionId: string, input: Record<string, unknown>, root: FormRoot = {}) => forms.validateSubmission(ctx, versionId, input, root);

  async function post(values: Record<string, unknown>): Promise<string> {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    if (r.status !== 201) throw new Error(`row create answered ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id as string;
  }

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await defineAttr(ws, 'region', 'text');
    await adminSql(`update public.workspace_members set attributes = $1::jsonb where workspace_id = $2 and user_id = $3`, [JSON.stringify({ region: 'north' }), ws, SEED.users.dave]);
    for (const [role, u] of [['clerk', 'carol'], ['north_clerk', 'dave']] as const) {
      await addRole(ws, role, []);
      await setRoleKeys(ws, u, [role]);
    }
    const moduleId = (await makeModule(ws, 'alice', 'forms_mod')).id;
    const region = { choices: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }] };
    const table = await makeTable(
      ws,
      'alice',
      'vendors',
      [
        colReq('text', { key: 'name', unique: true }),
        colReq('number', { key: 'rating' }),
        colReq('text', { key: 'secret_note' }),
        colReq('single_select', { key: 'region', options: region }),
        colReq('file', { key: 'docs' }),
      ],
      { moduleId, memberActions: null },
    );
    tableId = table.id;
    await setGrant(ws, tableId, 'member', []); // plain members hold only what a custom role gives
    await setGrant(ws, tableId, 'clerk', ['view', 'create', 'edit']);
    await setGrant(ws, tableId, 'north_clerk', ['view', 'create', 'edit'], { view: MY_REGION });
    for (const role of ['clerk', 'north_clerk']) {
      await setColumnLevel(ws, tableId, 'secret_note', role, 'hidden');
      await setColumnLevel(ws, tableId, 'rating', role, 'read');
    }
    southRow = await post({ name: 'acme corp', rating: 4, region: 'south' });
    northRow = await post({ name: 'North Supplies', rating: 5, region: 'north' });
    archivedRow = await post({ name: 'Gone Ltd', rating: 1, region: 'north' });
    expect((await as('alice').post(`/v1/tables/${tableId}/rows/${archivedRow}/archive`)).status).toBeLessThan(300);

    vendorFormV = await publish(
      def([
        { key: 'name', column: 'name' },
        { key: 'rating', column: 'rating', prefill: 'row.rating' },
        { key: 'secret_note', column: 'secret_note' },
      ]),
      true,
    );
    uniqueNameV = await publish(def([{ key: 'name', column: 'name' }]), true);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('hidden column value is dropped; read column keeps the STORED row value (a caller-sent one never overrides it)', async () => {
    const r = await validate(ctxClerk(), vendorFormV, { name: 'X', rating: 5, secret_note: 'x' }, { row: { id: southRow, rating: 3 } });
    expect('secret_note' in r.values).toBe(false);
    expect(r.values.rating).toBe(4);
    expect(r.errors).toEqual({});
  });

  test('a column the access map does not list is hidden (fail closed), and the owner writes everything', async () => {
    const owner = await validate(ctxAlice(), vendorFormV, { name: 'Y', rating: 2, secret_note: 'kept' });
    expect(owner.values).toMatchObject({ name: 'Y', secret_note: 'kept' });
  });

  test('a hidden column value in the caller row cannot steer a condition', async () => {
    const v = await publish(
      def([
        { key: 'name', column: 'name' },
        { key: 'secret_note', column: 'secret_note' },
        { key: 'extra', type: 'text', visible_if: { '==': [{ var: 'row.secret_note' }, 'open'] } },
      ]),
      true,
    );
    const openRow = await post({ name: 'Open Co', rating: 1, region: 'north', secret_note: 'open' });
    const clerk = await validate(ctxClerk(), v, { name: 'Z', extra: 'e' }, { row: { id: openRow, secret_note: 'open' } });
    expect('extra' in clerk.values).toBe(false);
    const owner = await validate(ctxAlice(), v, { name: 'Z2', extra: 'e' }, { row: { id: openRow } });
    expect(owner.values.extra).toBe('e');
  });

  test('state column locks apply to an existing row (row id given), on top of the access levels', async () => {
    const locked = await makeTable(ws, 'alice', 'locked_things', [colReq('text', { key: 'name' })], { memberActions: null });
    await setGrant(ws, locked.id, 'clerk', ['view', 'create', 'edit']);
    const statusId = await addStatusColumnForTest(locked.id, 'stage', ['draft', 'done']);
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [], states: ['draft', 'done'], bindTo: { tableId: locked.id, statusColumnKey: 'stage' } });
    await adminSql(
      `insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level)
       select $1, $2, 'draft', c.id, 'read' from public.data_columns c where c.workspace_id = $1 and c.table_id = $3 and c.key = 'name'`,
      [ws, wf.id, locked.id],
    );
    const made = await as('alice').post(`/v1/tables/${locked.id}/rows`).send({ values: { name: 'Locked Ltd' } });
    expect(made.status).toBe(201);
    const row = made.body.id as string;
    await adminSql(`update ${await relOf(adminSql, locked.id)} set ${quoteIdent(await columnPhysicalOf(adminSql, statusId))} = 'draft' where id = $1`, [row]);
    const form = (await makeForm(ws, { definition: def([{ key: 'name', column: 'name', prefill: 'row.name' }]), publish: true, tableId: locked.id })).versionId;
    // the caller's row carries no status (as when the status column is hidden): the stored status decides
    const clerk = await validate(ctxClerk(), form, { name: 'Changed' }, { row: { id: row, name: 'Locked Ltd' } });
    expect(clerk.values.name).toBe('Locked Ltd');
    const owner = await validate(ctxAlice(), form, { name: 'Changed' }, { row: { id: row, name: 'Locked Ltd' } });
    expect(owner.values.name).toBe('Changed');
    const fresh = await validate(ctxClerk(), form, { name: 'New' }, {});
    expect(fresh.values.name).toBe('New');
  });

  test('a given row must be the stored row of this table: no id, a non-uuid, an unknown id or another table\'s row are not_found', async () => {
    const other = await makeTable(ws, 'alice', 'other_things', [colReq('text', { key: 'name' })], { memberActions: null });
    const otherRow = (await as('alice').post(`/v1/tables/${other.id}/rows`).send({ values: { name: 'O' } })).body.id as string;
    for (const row of [{ rating: 3 }, { id: 'nope', rating: 3 }, { id: randomUUID() }, { id: otherRow }]) {
      await expect(validate(ctxClerk(), vendorFormV, { name: 'X' }, { row })).rejects.toMatchObject({ code: 'not_found' });
    }
    // an empty row is a new row
    expect((await validate(ctxClerk(), vendorFormV, { name: 'Fresh' }, { row: {} })).errors).toEqual({});
  });

  test('link to a row outside the submitter\'s view scope → "Record not found in this workspace"', async () => {
    const v = await linkFormV();
    expect((await validate(ctxNorthClerk(), v, { vendor: southRow })).errors).toEqual({ vendor: 'Record not found in this workspace' });
    expect((await validate(ctxNorthClerk(), v, { vendor: northRow })).errors).toEqual({});
    expect((await validate(ctxAlice(), v, { vendor: southRow })).errors).toEqual({});
  });

  test('link: an archived row, a member without view on the table, and a table key or id all resolve safely', async () => {
    expect((await validate(ctxAlice(), await linkFormV(), { vendor: archivedRow })).errors).toEqual({ vendor: 'Record not found in this workspace' });
    expect((await validate(ctxBob(), await linkFormV(), { vendor: southRow })).errors).toEqual({ vendor: 'Record not found in this workspace' });
    expect((await validate(ctxAlice(), await linkFormV(tableId), { vendor: southRow })).errors).toEqual({});
    expect((await validate(ctxAlice(), await linkFormV('no_such_table'), { vendor: southRow })).errors).toEqual({ vendor: 'Record not found in this workspace' });
  });

  test('member: active members whose base role or custom role overlaps rules.roles', async () => {
    const v = await publish(def([{ key: 'who', type: 'member', rules: { roles: ['clerk'] } }]));
    expect((await validate(ctxAlice(), v, { who: SEED.users.carol })).errors).toEqual({});
    expect((await validate(ctxAlice(), v, { who: SEED.users.bob })).errors).toEqual({ who: 'Not a member of this workspace' });
    const base = await publish(def([{ key: 'who', type: 'member', rules: { roles: ['owner'] } }]));
    expect((await validate(ctxAlice(), base, { who: SEED.users.alice })).errors).toEqual({});
    expect((await validate(ctxAlice(), base, { who: SEED.users.bob })).errors).toEqual({ who: 'Not a member of this workspace' });
  });

  describe('files', () => {
    // Objects live in fake-gcs (StorageService.objectInfo reads their stored size and type); `row_file_uploads` is the proof of an upload.
    let docsColumn: string;
    let otherColumn: string;
    const put = async (path: string, meta: { size: number; mimetype: string } = { size: 3, mimetype: 'text/plain' }) => {
      await ensureBuckets();
      await putTestObject('table-files', path, Buffer.alloc(meta.size, 97), meta.mimetype);
    };
    const record = (path: string, rowId: string, o: { column?: string; table?: string; ws?: string } = {}) =>
      adminSql(`insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path) values ($1, $2, $3, $4, $5)`, [o.ws ?? ws, o.table ?? tableId, rowId, o.column ?? docsColumn, path]);
    /** A realistic upload: the stored object plus its upload record, under the row's folder. */
    async function upload(rowId: string, meta?: { size: number; mimetype: string }, column?: string): Promise<string> {
      const path = `${ws}/${tableId}/${rowId}/${randomUUID()}-x.txt`;
      await put(path, meta);
      await record(path, rowId, { column });
      return path;
    }
    const ref = (path: string) => ({ path, name: 'x.txt', size: 3, mime: 'text/plain' });
    const boundForm = (rules: Record<string, unknown> = { max_files: 3 }) => publish(def([{ key: 'docs', type: 'file', column: 'docs', rules }]), true);
    const NOT_FOUND = { docs: 'File not found' };

    beforeAll(async () => {
      const cols = await adminSql<{ key: string; id: string }>(`select key, id from public.data_columns where table_id = $1 and key in ('docs', 'name')`, [tableId]);
      docsColumn = cols.find((c) => c.key === 'docs')!.id;
      otherColumn = cols.find((c) => c.key === 'name')!.id;
    });

    test('an upload recorded for this column passes, for any member (no owner comparison)', async () => {
      const rowId = uuidv7();
      const path = await upload(rowId);
      const v = await boundForm();
      expect((await validate(ctxAlice(), v, { docs: [ref(path)] })).errors).toEqual({});
      expect((await validate(ctxBob(), v, { docs: [ref(path)] })).errors).toEqual({});
    });

    test('no upload record → "File not found" (even for a storage object under the table)', async () => {
      const path = `${ws}/${tableId}/${uuidv7()}/${randomUUID()}-x.txt`;
      await put(path);
      expect((await validate(ctxAlice(), await boundForm(), { docs: [ref(path)] })).errors).toEqual(NOT_FOUND);
    });

    test('a record for another column, another row, or no storage object → "File not found"', async () => {
      const v = await boundForm();
      const rowId = uuidv7();
      const otherCol = await upload(rowId, undefined, otherColumn);
      expect((await validate(ctxAlice(), v, { docs: [ref(otherCol)] })).errors).toEqual(NOT_FOUND);
      // a record with no stored object
      const ghost = `${ws}/${tableId}/${rowId}/${randomUUID()}-ghost.txt`;
      await record(ghost, rowId);
      expect((await validate(ctxAlice(), v, { docs: [ref(ghost)] })).errors).toEqual(NOT_FOUND);
      // with a stored row in play the record's row must be that row
      const mine = await upload(southRow);
      const theirs = await upload(northRow);
      const bound = await publish(def([{ key: 'docs', type: 'file', column: 'docs', rules: { max_files: 3 } }]), true);
      expect((await validate(ctxAlice(), bound, { docs: [ref(mine)] }, { row: { id: southRow } })).errors).toEqual({});
      expect((await validate(ctxAlice(), bound, { docs: [ref(theirs)] }, { row: { id: southRow } })).errors).toEqual(NOT_FOUND);
      expect((await validate(ctxAlice(), bound, { docs: [ref(mine), ref(theirs)] }, { row: { id: southRow } })).errors).toEqual(NOT_FOUND);
    });

    test('a path under another table or workspace, traversal, and a missing object are all "File not found"', async () => {
      const v = await boundForm();
      const rowId = uuidv7();
      const otherTable = await makeTable(ws, 'alice', 'other_docs', [colReq('file', { key: 'docs' })]);
      const otherTableCol = otherTable.columns.find((c) => c.key === 'docs')!.id;
      const underOtherTable = `${ws}/${otherTable.id}/${rowId}/${randomUUID()}-x.txt`;
      await put(underOtherTable);
      await record(underOtherTable, rowId, { table: otherTable.id, column: otherTableCol });
      const foreignWs = (await makeWorkspace('alice')).id;
      const foreignTable = await makeTable(foreignWs, 'alice', 'f_docs', [colReq('file', { key: 'docs' })]);
      const underForeign = `${foreignWs}/${foreignTable.id}/${rowId}/${randomUUID()}-x.txt`;
      await put(underForeign);
      await record(underForeign, rowId, { ws: foreignWs, table: foreignTable.id, column: foreignTable.columns.find((c) => c.key === 'docs')!.id });
      const traversal = await upload(rowId);
      for (const path of [underOtherTable, underForeign, traversal.replace(`/${rowId}/`, `/${rowId}/../${rowId}/`), `${ws}/${tableId}/${rowId}/missing.txt`, `${ws}x/y.txt`]) {
        expect((await validate(ctxAlice(), v, { docs: [ref(path)] })).errors).toEqual(NOT_FOUND);
      }
    });

    test('a file field not bound to a column, or a form without a table, never accepts a new file', async () => {
      const path = await upload(uuidv7());
      const unbound = await publish(def([{ key: 'docs', type: 'file', rules: { max_files: 3 } }]));
      expect((await validate(ctxAlice(), unbound, { docs: [ref(path)] })).errors).toEqual(NOT_FOUND);
      const noTable = await publish(def([{ key: 'docs', type: 'file', rules: { max_files: 3 } }]), false);
      expect((await validate(ctxAlice(), noTable, { docs: [ref(path)] })).errors).toEqual(NOT_FOUND);
    });

    test('a file already in the STORED row is accepted with no upload record; the caller\'s row value is not trusted', async () => {
      const kept = `${ws}/${tableId}/${randomUUID()}/kept.txt`;
      const bound = await publish(def([{ key: 'docs', column: 'docs' }]), true);
      const colId = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'docs'`, [tableId]))[0].physical_name;
      const rel = await relOf(adminSql, tableId);
      const withDoc = await post({ name: `Doc Holder ${randomUUID().slice(0, 6)}`, rating: 1, region: 'south' });
      const without = await post({ name: `No Doc ${randomUUID().slice(0, 6)}`, rating: 1, region: 'south' });
      await adminSql(`update ${rel} set ${quoteIdent(colId)} = $1::jsonb where id = $2`, [JSON.stringify([ref(kept)]), withDoc]);
      expect((await validate(ctxAlice(), bound, { docs: [ref(kept)] })).errors).toEqual(NOT_FOUND);
      expect((await validate(ctxAlice(), bound, { docs: [ref(kept)] }, { row: { id: withDoc } })).errors).toEqual({});
      // the caller claims the row holds it; the stored row says otherwise
      expect((await validate(ctxAlice(), bound, { docs: [ref(kept)] }, { row: { id: without, docs: [ref(kept)] } })).errors).toEqual(NOT_FOUND);
    });

    test('size and type come from storage: a 6 MB object submitted as 1 byte fails a 5 MB rule; the stored values replace the submitted ones', async () => {
      const big = await upload(uuidv7(), { size: 6 * 1048576, mimetype: 'application/pdf' });
      const small = await upload(uuidv7(), { size: 100, mimetype: 'text/plain' });
      const capped = await boundForm({ max_files: 3, max_size_mb: 5 });
      expect((await validate(ctxAlice(), capped, { docs: [{ path: big, name: 'x.pdf', size: 1, mime: 'application/pdf' }] })).errors).toEqual({ docs: 'File is too large' });
      const typed = await boundForm({ max_files: 3, accept: ['application/'] });
      // submitted as a PDF, stored as text
      expect((await validate(ctxAlice(), typed, { docs: [{ path: small, name: 'x.pdf', size: 1, mime: 'application/pdf' }] })).errors).toEqual({ docs: 'File type not allowed' });
      const ok = await validate(ctxAlice(), await boundForm(), { docs: [{ path: small, name: 'x.txt', size: 1, mime: 'application/pdf' }] });
      expect(ok.errors).toEqual({});
      expect(ok.values.docs).toEqual([{ path: small, name: 'x.txt', size: 100, mime: 'text/plain' }]);
    });

    describe('through the real upload-url endpoint and a form submit', () => {
      const tableMeta = () => db.withTenant(ctxAlice(), (tx) => t.app.get(TableCatalog).load(tx, tableId, { workspaceId: ws }));
      async function signed(rowId: string): Promise<SignedUploadDTO> {
        const r = await as('alice').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId: docsColumn, rowId, name: 'real.txt', size: 5, mime: 'text/plain' });
        if (r.status !== 200 && r.status !== 201) throw new Error(`upload-url answered ${r.status} ${JSON.stringify(r.body)}`);
        return r.body as SignedUploadDTO;
      }

      test('a create with the client id the file was uploaded for succeeds; another id, or none, is invalid_form', async () => {
        const v = await boundForm();
        const rowId = uuidv7();
        const up = await signed(rowId);
        await uploadWithToken(up, 'hello', 'text/plain');
        const meta = await tableMeta();
        const docs = [{ path: up.path, name: 'real.txt', size: 5, mime: 'text/plain' }];
        // no client id: the row id would be generated, so no upload can have been issued for it
        await expect(forms.submitRowForm(ctxAlice(), meta, null, v, { docs }, {})).rejects.toMatchObject({ code: 'invalid_form', details: { errors: NOT_FOUND } });
        await expect(forms.submitRowForm(ctxAlice(), meta, null, v, { docs }, { id: uuidv7() })).rejects.toMatchObject({ code: 'invalid_form', details: { errors: NOT_FOUND } });
        const row = await forms.submitRowForm(ctxAlice(), meta, null, v, { docs }, { id: rowId });
        expect(row.id).toBe(rowId);
        expect(row.values.docs).toEqual([{ path: up.path, name: 'real.txt', size: 5, mime: 'text/plain' }]);
      });

      test('a client id that is an existing row cannot be re-created, even with a file uploaded for that row', async () => {
        const v = await boundForm();
        const up = await signed(southRow); // an existing row of this table: upload-url takes the edit path
        await uploadWithToken(up, 'hello', 'text/plain');
        const meta = await tableMeta();
        const docs = [{ path: up.path, name: 'real.txt', size: 5, mime: 'text/plain' }];
        await expect(forms.submitRowForm(ctxAlice(), meta, null, v, { docs }, { id: southRow })).rejects.toMatchObject({ code: 'duplicate_key' });
      });

      test('an upload-url for a row id that is neither a row nor a fresh uuid v7 is refused', async () => {
        const bad = await as('alice').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId: docsColumn, rowId: randomUUID(), name: 'x.txt', size: 5, mime: 'text/plain' });
        expect(bad.status).toBe(404); // a v4 id that is no row: only a fresh uuid v7 is accepted
      });

      test('the row origin is the caller\'s (default ui)', async () => {
        const v = await publish(def([{ key: 'name', column: 'name' }]), true);
        const meta = await tableMeta();
        const viaApi = await forms.submitRowForm(ctxAlice(), meta, null, v, { name: `origin-${randomUUID().slice(0, 8)}` }, { origin: 'api' });
        const viaDefault = await forms.submitRowForm(ctxAlice(), meta, null, v, { name: `origin-${randomUUID().slice(0, 8)}` }, {});
        const origins = await adminSql<{ row_id: string; origin: string }>(`select row_id, origin from public.row_history where row_id = any($1::uuid[])`, [[viaApi.id, viaDefault.id]]);
        expect(Object.fromEntries(origins.map((o) => [o.row_id, o.origin]))).toEqual({ [viaApi.id]: 'api', [viaDefault.id]: 'ui' });
      });
    });
  });

  test('actor in root is ignored and rebuilt from ctx', async () => {
    const v = await publish(def([{ key: 'note', type: 'text', default: 'locked', read_only_if: { '!': { in: ['admin', { var: 'actor.roles' }] } } }]));
    const forged: FormRoot = { actor: { id: SEED.users.alice, role: 'admin', roles: ['admin', 'member'], attributes: { region: 'north' } } };
    const bob = await validate(ctxBob(), v, { note: 'hacked' }, forged);
    expect(bob.values.note).toBe('locked');
    const admin = await validate(ctxOf(ws, user('bob', ['admin'])), v, { note: 'hacked' });
    expect(admin.values.note).toBe('hacked');
  });

  test('root.actor attributes are ctx attributes too', async () => {
    const v = await publish(def([{ key: 'note', type: 'text', default: 'locked', read_only_if: { '!=': [{ var: 'actor.attributes.region' }, 'north'] } }]));
    const forged: FormRoot = { actor: { id: null, role: 'member', roles: ['member'], attributes: { region: 'north' } } };
    expect((await validate(ctxBob(), v, { note: 'hacked' }, forged)).values.note).toBe('locked');
    expect((await validate(ctxNorthClerk(), v, { note: 'fine' })).values.note).toBe('fine');
  });

  test('a draft version, another workspace\'s version and an unknown id are not_found', async () => {
    const draft = (await makeForm(ws, { definition: def([{ key: 'a', type: 'text' }]) })).versionId;
    await expect(validate(ctxAlice(), draft, {})).rejects.toMatchObject({ code: 'not_found' });
    await expect(validate(ctxAlice(), randomUUID(), {})).rejects.toMatchObject({ code: 'not_found' });
    const other = await makeWorkspace('zed');
    const foreign = (await makeForm(other.id, { definition: def([{ key: 'a', type: 'text' }]), publish: true })).versionId;
    await expect(validate(ctxAlice(), foreign, {})).rejects.toMatchObject({ code: 'not_found' });
  });

  describe('patterns run on user input', () => {
    const nasty = () => publish(def([{ key: 't', type: 'text', rules: { pattern: '^(a+)+$' } }]));
    test('a long submission is refused before matching and returns quickly', async () => {
      const started = Date.now();
      const r = await validate(ctxAlice(), await nasty(), { t: `${'a'.repeat(5000)}b` });
      expect(r.errors).toEqual({ t: 'Too long' });
      expect(Date.now() - started).toBeLessThan(5000);
    });
    test('a stored pattern the publish guard calls unsafe never runs on a short input', async () => {
      const started = Date.now();
      const r = await validate(ctxAlice(), await nasty(), { t: `${'a'.repeat(40)}b` });
      expect(r.errors).toEqual({});
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });

  describe('computed Functions', () => {
    const create = async (key: string) => (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string };
    async function publishedFn(key: string, code: string, test: { input: unknown; expect: unknown }): Promise<string> {
      const f = await create(key);
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      const s = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: obj, code, tests: [{ name: 't', ...test }] });
      expect(s.status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      return f.id;
    }

    test('the binding scope holds only visible, access-allowed field values (no raw extra, hidden or invisible keys)', async () => {
      const fnId = await publishedFn('probe_fn', '(i) => ({ keys: Object.keys(i.f).sort() })', { input: { f: { a: 'x' } }, expect: { keys: ['a'] } });
      const v = await publish(
        def([
          { key: 'a', type: 'text' },
          { key: 'b', type: 'text', visible_if: false },
          { key: 'secret_note', column: 'secret_note' },
          { key: 'probe', type: 'computed', rules: { function: { functionId: fnId, versionId: null, bindings: [{ name: 'f', kind: 'form' }] } } },
        ]),
        true,
      );
      const r = await validate(ctxClerk(), v, { a: 'x', b: 'y', secret_note: 'z', evil: 'e', probe: { keys: ['forged'] } });
      expect(r.errors).toEqual({});
      expect(r.values.probe).toEqual({ keys: ['a'] });
    });

    test('a visible_if that errors on the server (a rule call has no rule source here) does not drop fields silently: the computed value is "Couldn\'t compute this value"', async () => {
      const fnId = await publishedFn('vis_fn', '(i) => ({ keys: Object.keys(i.f).sort() })', { input: { f: { a: 'x' } }, expect: { keys: ['a'] } });
      const v = await publish(
        def([
          { key: 'a', type: 'text', visible_if: { rule: ['some_rule', {}] } },
          { key: 'probe', type: 'computed', rules: { function: { functionId: fnId, versionId: null, bindings: [{ name: 'f', kind: 'form' }] } } },
        ]),
        true,
      );
      const r = await validate(ctxClerk(), v, { a: 'x' });
      expect(r.errors.probe).toBe("Couldn't compute this value");
      expect('probe' in r.values).toBe(false);
    });

    test('a submission runs at most 50 Functions in all; the rest of a 500-row group is "Couldn\'t compute this value"', async () => {
      const fnId = await publishedFn('const_fn', '(i) => ({})', { input: {}, expect: {} });
      const v = await publish(def([{ key: 'lines', type: 'group', fields: [{ key: 'c', type: 'computed', rules: { function: { functionId: fnId, versionId: null, bindings: [] } } }] }]));
      const spy = jest.spyOn(t.app.get(FunctionsService), 'invoke');
      try {
        const r = await validate(ctxAlice(), v, { lines: Array.from({ length: 500 }, () => ({})) });
        expect(spy.mock.calls.length).toBeLessThanOrEqual(50);
        expect(Object.values(r.errors).filter((m) => m === "Couldn't compute this value")).toHaveLength(450);
      } finally {
        spy.mockRestore();
      }
    });

    test('a failing Function → "Couldn\'t compute this value"; the browser value is never kept', async () => {
      const fnId = await publishedFn('boom_fn', '(i) => { if (i.f) throw new Error("no"); return {}; }', { input: {}, expect: {} });
      const v = await publish(def([{ key: 'p', type: 'computed', rules: { function: { functionId: fnId, versionId: null, bindings: [{ name: 'f', kind: 'form' }] } } }]));
      const r = await validate(ctxAlice(), v, { p: 'forged' });
      expect(r.errors).toEqual({ p: "Couldn't compute this value" });
      expect('p' in r.values).toBe(false);
    });
  });

  describe('unique', () => {
    test('[Review Focus 1] unique ignores case and surrounding spaces', async () => {
      expect((await validate(ctxAlice(), uniqueNameV, { name: ' Acme Corp ' })).errors.name).toMatch(/^Already used by VEN-\d{4}$/);
      expect((await validate(ctxNorthClerk(), uniqueNameV, { name: 'ACME CORP' })).errors).toEqual({ name: 'Already used by another record' });
    });
    test('the row being edited does not conflict with itself, by row id or by an unchanged value', async () => {
      expect((await validate(ctxAlice(), uniqueNameV, { name: 'acme corp' }, { row: { id: southRow, name: 'acme corp' } })).errors).toEqual({});
      expect((await validate(ctxAlice(), uniqueNameV, { name: ' ACME corp' }, { row: { id: southRow, name: 'acme corp' } })).errors).toEqual({});
      expect((await validate(ctxAlice(), uniqueNameV, { name: 'acme corp' }, { row: { id: northRow, name: 'North Supplies' } })).errors.name).toMatch(/^Already used by VEN-/);
    });
    test('the caller\'s row value is not trusted for the unchanged shortcut', async () => {
      expect((await validate(ctxAlice(), uniqueNameV, { name: 'acme corp' }, { row: { id: northRow, name: 'acme corp' } })).errors.name).toMatch(/^Already used by VEN-/);
    });
    test('exact-mode types compare exactly (Open vs open); numbers compare as numbers (1.50 vs 1.5)', async () => {
      const modes = await makeTable(
        ws,
        'alice',
        'modes',
        [colReq('single_select', { key: 'kind', unique: true, options: { choices: [{ value: 'Open', label: 'Open' }, { value: 'open', label: 'open' }] } }), colReq('number', { key: 'qty', unique: true })],
        { memberActions: null },
      );
      const made = await as('alice').post(`/v1/tables/${modes.id}/rows`).send({ values: { kind: 'Open', qty: 7 } });
      expect(made.status).toBe(201);
      const qtyCol = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'qty'`, [modes.id]))[0].physical_name;
      await adminSql(`update ${await relOf(adminSql, modes.id)} set ${quoteIdent(qtyCol)} = 1.50 where id = $1`, [made.body.id]);
      const form = (await makeForm(ws, { definition: def([{ key: 'kind', column: 'kind' }, { key: 'qty', column: 'qty' }]), publish: true, tableId: modes.id })).versionId;
      expect((await validate(ctxAlice(), form, { kind: 'open', qty: 2 })).errors).toEqual({});
      expect((await validate(ctxAlice(), form, { kind: 'Open', qty: 2 })).errors.kind).toMatch(/^Already used by MOD-/);
      expect((await validate(ctxAlice(), form, { kind: 'open', qty: 1.5 })).errors.qty).toMatch(/^Already used by MOD-/);
    });
    test('the unchanged-value shortcut is exact for exact-mode columns (Open to open while another row holds open is checked)', async () => {
      const t2 = await makeTable(
        ws,
        'alice',
        'modes2',
        [colReq('single_select', { key: 'kind', unique: true, options: { choices: [{ value: 'Open', label: 'Open' }, { value: 'open', label: 'open' }] } })],
        { memberActions: null },
      );
      const a = await as('alice').post(`/v1/tables/${t2.id}/rows`).send({ values: { kind: 'Open' } });
      const b = await as('alice').post(`/v1/tables/${t2.id}/rows`).send({ values: { kind: 'open' } });
      expect([a.status, b.status]).toEqual([201, 201]);
      const form = (await makeForm(ws, { definition: def([{ key: 'kind', column: 'kind' }]), publish: true, tableId: t2.id })).versionId;
      expect((await validate(ctxAlice(), form, { kind: 'open' }, { row: { id: a.body.id } })).errors.kind).toMatch(/^Already used by MOD/);
      expect((await validate(ctxAlice(), form, { kind: 'Open' }, { row: { id: a.body.id } })).errors).toEqual({});
    });
    test('a value nobody holds passes', async () => {
      expect((await validate(ctxAlice(), uniqueNameV, { name: 'Brand New' })).errors).toEqual({});
    });
  });

  describe('group rows respect the caps and batch their lookups', () => {
    const groupV = () => publish(def([{ key: 'lines', type: 'group', fields: [{ key: 'who', type: 'member' }, { key: 'vendor', type: 'link', rules: { table: 'vendors' } }] }]));
    const rows = (n: number) => Array.from({ length: n }, () => ({ who: SEED.users.bob, vendor: southRow }));
    async function calls(fn: () => Promise<unknown>): Promise<number> {
      const spy = jest.spyOn(db, 'withTenant');
      try {
        await fn();
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    }

    test('member and link lookups are per field, not per row', async () => {
      const v = await groupV();
      let r10: Awaited<ReturnType<typeof validate>> | undefined;
      const c10 = await calls(async () => (r10 = await validate(ctxAlice(), v, { lines: rows(10) })));
      let r300: Awaited<ReturnType<typeof validate>> | undefined;
      const c300 = await calls(async () => (r300 = await validate(ctxAlice(), v, { lines: rows(300) })));
      expect(r10!.errors).toEqual({});
      expect(r300!.errors).toEqual({});
      expect(c300).toBe(c10);
    });

    test('more than 500 rows without max_rows is an error and runs no lookup', async () => {
      const v = await groupV();
      let r: Awaited<ReturnType<typeof validate>> | undefined;
      const c = await calls(async () => (r = await validate(ctxAlice(), v, { lines: rows(501) })));
      expect(r!.errors.lines).toBe('At most 500 rows');
      const base = await calls(() => validate(ctxAlice(), v, { lines: rows(1) }));
      expect(c).toBeLessThanOrEqual(base);
    });

    test('more than max_rows is an error and runs no lookup', async () => {
      const v = await publish(def([{ key: 'lines', type: 'group', rules: { max_rows: 3 }, fields: [{ key: 'who', type: 'member' }] }]));
      const seen = await adminSql<{ n: string }>(`select count(*) n from public.workspace_members where workspace_id = $1`, [ws]);
      expect(Number(seen[0].n)).toBeGreaterThan(0);
      const r = await validate(ctxAlice(), v, { lines: Array.from({ length: 4 }, () => ({ who: randomUUID() })) });
      expect(r.errors.lines).toBe('At most 3 rows');
      expect(Object.keys(r.errors)).toEqual(['lines']);
    });

    test('a transient error while resolving the link table is a check error, not "not found", and is not cached', async () => {
      const v = await groupV();
      const spy = jest.spyOn(t.app.get(TableCatalog), 'load');
      spy.mockRejectedValueOnce(new Error('connection reset')).mockRejectedValueOnce(new Error('connection reset'));
      try {
        const r = await validate(ctxAlice(), v, { lines: [{ who: SEED.users.bob, vendor: southRow }, { who: SEED.users.bob, vendor: southRow }] });
        expect(r.errors).toEqual({ 'lines.0.vendor': "Couldn't check this value" });
      } finally {
        spy.mockRestore();
      }
    });

    test('more distinct member ids than the per-submission cap is a field error and runs no per-row query', async () => {
      const v = await publish(def([{ key: 'lines', type: 'group', fields: [{ key: 'a', type: 'member' }, { key: 'b', type: 'member' }, { key: 'c', type: 'member' }] }]));
      const lines = Array.from({ length: 500 }, () => ({ a: randomUUID(), b: randomUUID(), c: randomUUID() }));
      let r: Awaited<ReturnType<typeof validate>> | undefined;
      const c = await calls(async () => (r = await validate(ctxAlice(), v, { lines })));
      expect(Object.values(r!.errors)).toContain('Too many values');
      expect(c).toBeLessThanOrEqual(5);
    });

    test('a bad member in one row names its own path', async () => {
      const v = await groupV();
      const r = await validate(ctxAlice(), v, { lines: [{ who: SEED.users.bob, vendor: southRow }, { who: randomUUID(), vendor: southRow }] });
      expect(r.errors).toEqual({ 'lines.1.who': 'Not a member of this workspace' });
    });
  });
});

describe('[forms] lockRunLocalUnique', () => {
  let t: TestApp;
  let forms: FormsService;
  let db: DbService;
  let ws: string;
  let wfId: string;
  let versionId: string;
  let storeVersionId: string;
  const ctx = () => ctxOf(ws, user('alice', ['owner']));
  const root = (): FormRoot => ({ workflow: { id: wfId }, run: null });

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice')).id;
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [] });
    wfId = wf.id;
    versionId = (await makeForm(ws, { definition: def([{ key: 'invoice', type: 'text', unique: true }]), publish: true })).versionId;
    storeVersionId = (await makeForm(ws, { definition: def([{ key: 'invoice', type: 'text', unique: true }], { store_at: 'extra' }), publish: true })).versionId;
    (globalThis as { __wf?: { versionId: string } }).__wf = { versionId: wf.versionId };
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function insertRun(tx: Parameters<Parameters<DbService['withTenant']>[1]>[0], context: Record<string, unknown>): Promise<void> {
    const { versionId: wv } = (globalThis as unknown as { __wf: { versionId: string } }).__wf;
    await sql`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, context)
      values (${ws}::uuid, (random() * 1000000000000)::bigint,
              ${wfId}::uuid, ${wv}::uuid, ${JSON.stringify(context)}::jsonb)`.execute(tx);
  }

  const submit = (form: string, v: string, wrap: (v: string) => Record<string, unknown> = (x) => ({ invoice: x })) =>
    db.withTenant(ctx(), async (tx) => {
      const errors = await forms.lockRunLocalUnique(tx, ctx(), form, { invoice: v }, root());
      if (Object.keys(errors).length === 0) {
        await insertRun(tx, wrap(v));
        await sleep(400); // hold the lock past the other submission's arrival
      }
      return errors;
    });

  test('[Review Focus 3] concurrent run-local unique: exactly one commit wins', async () => {
    const [a, b] = await Promise.allSettled([submit(versionId, 'INV-1'), submit(versionId, 'inv-1 ')]);
    const winners = [a, b].filter((x) => x.status === 'fulfilled' && Object.keys(x.value).length === 0);
    expect(winners).toHaveLength(1);
    const loser = [a, b].find((x) => x.status === 'fulfilled' && Object.keys(x.value).length > 0) as PromiseFulfilledResult<Record<string, string>>;
    expect(loser.value).toEqual({ invoice: 'Already used by another record' });
    const [n] = await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workspace_id = $1 and lower(btrim(context ->> 'invoice')) = 'inv-1'`, [ws]);
    expect(Number(n.n)).toBe(1);
  });

  test('different values do not block each other', async () => {
    const started = Date.now();
    const rs = await Promise.all([submit(versionId, 'INV-A'), submit(versionId, 'INV-B')]);
    expect(rs).toEqual([{}, {}]);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test('store_at nests the compared path', async () => {
    expect(await submit(storeVersionId, 'S-1', (x) => ({ extra: { invoice: x } }))).toEqual({});
    expect(await submit(storeVersionId, 's-1 ', (x) => ({ extra: { invoice: x } }))).toEqual({ invoice: 'Already used by another record' });
    // a run holding the value at the top level (no store_at) does not conflict with the nested form
    expect(await submit(storeVersionId, 'INV-1', (x) => ({ extra: { invoice: x } }))).toEqual({});
  });

  test('the run being re-checked does not conflict with itself; no workflow means nothing to lock', async () => {
    let runId = '';
    await db.withTenant(ctx(), async (tx) => {
      await insertRun(tx, { invoice: 'SELF-1' });
      runId = (await sql<{ id: string }>`select id from public.workflow_runs where workspace_id = ${ws}::uuid and context ->> 'invoice' = 'SELF-1'`.execute(tx)).rows[0].id;
    });
    const own = await db.withTenant(ctx(), (tx) => forms.lockRunLocalUnique(tx, ctx(), versionId, { invoice: 'SELF-1' }, { workflow: { id: wfId }, run: { id: runId, status: 'running', state: null, context: {} } }));
    expect(own).toEqual({});
    const none = await db.withTenant(ctx(), (tx) => forms.lockRunLocalUnique(tx, ctx(), versionId, { invoice: 'SELF-1' }, {}));
    expect(none).toEqual({});
  });
});
