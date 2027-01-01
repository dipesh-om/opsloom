// Workspace configuration as code, exporter A (workspace, roles, attributes, tables, access, views, config rows). Everything is read in one
// tenant read transaction and every id of the source workspace is rewritten to a key. Fictional data only.
import { randomUUID } from 'node:crypto';
import { lintPackage, parsePackage, renderPackage, type PackageModel } from '@wb/config-format';
import type { TableDTO } from '@wb/types';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { exportTables } from '../../src/modules/config/export/export-tables';
import { exportWorkspace } from '../../src/modules/config/export/export-workspace';
import { IdKeys } from '../../src/modules/config/export/id-keys';
import { uuidsIn } from '../../src/modules/engine/export-mask';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { relOf } from '../support/physical';
import { colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

let t: TestApp;
let db: DbService;
let ws: string;
let ctx: TenantContext;

beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-config-export-tables' };
});

type Exported = { tables: PackageModel['tables']; workspace: Pick<PackageModel, 'settings' | 'attributes' | 'roles'> };
const exportAll = (): Promise<Exported> =>
  db.withTenantRead(ctx, async (tx) => {
    const ik = await IdKeys.load(tx, ws);
    return { workspace: await exportWorkspace(tx, ctx, ik), tables: await exportTables(tx, ctx, ik) };
  });

const setOptions = async (columnId: string, choices: unknown[]) => expect((await as('alice').put(`/v1/columns/${columnId}/options`).send({ choices })).status).toBe(200);
const setCalc = async (columnId: string, calc: unknown) => {
  const r = await as('alice').patch(`/v1/columns/${columnId}`).send({ calc });
  expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
};
const col = (tb: TableDTO, key: string) => tb.columns.find((c) => c.key === key)!;
const markConfig = async (tb: TableDTO, rowKeyColumn: string) =>
  adminSql(`update public.data_tables set data_role = 'config', row_key_column_id = (select id from public.data_columns where table_id = $1 and key = $2) where id = $1`, [tb.id, rowKeyColumn]);
const addRow = async (tb: TableDTO, values: Record<string, unknown>) => {
  const r = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values });
  expect([r.status, r.body.code]).toEqual([201, undefined]);
  return r.body as { id: string };
};

/** Config tables `schemes` and `slabs` (slabs link to schemes) plus an operational `vehicles` table holding every column type. */
async function fixture() {
  const schemes = await makeTable(ws, 'alice', 'schemes', [
    colReq('text', { key: 'code', label: 'Code', required: true, unique: true }),
    colReq('text', { key: 'label', label: 'Label' }),
    colReq('number', { key: 'rate', label: 'Rate' }),
    colReq('text', { key: 'secret', label: 'Secret' }),
    colReq('file', { key: 'attachment', label: 'Attachment' }),
  ]);
  const slabs = await makeTable(ws, 'alice', 'slabs', [
    colReq('text', { key: 'slab_code', label: 'Slab code', required: true, unique: true }),
    colReq('link', { key: 'scheme', label: 'Scheme', linkTableId: schemes.id }),
    colReq('number', { key: 'limit_km', label: 'Limit km' }),
    colReq('number', { key: 'double_limit', label: 'Double limit' }),
    colReq('member', { key: 'owner_member', label: 'Owner' }),
  ]);
  await setCalc(col(slabs, 'double_limit').id, { expression: { '*': [{ var: 'qty' }, 2] }, pin: null, inputs: { qty: { column: 'limit_km' } }, asOf: null });
  await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = 'secret'`, [schemes.id]);
  await markConfig(schemes, 'code');
  await markConfig(slabs, 'slab_code');

  const vehicles = await makeTable(ws, 'alice', 'vehicles', [
    colReq('text', { key: 'plate', label: 'Plate', required: true, unique: true }),
    colReq('long_text'),
    colReq('email'),
    colReq('url'),
    colReq('phone'),
    colReq('number', { key: 'odo', label: 'Odometer', rules: { min: 0, integer: true } }),
    colReq('currency', { options: { currency: 'INR' } }),
    colReq('date', { key: 'dob', label: 'Date of birth' }),
    colReq('datetime'),
    colReq('checkbox'),
    colReq('single_select', { key: 'colour', label: 'Colour' }),
    colReq('multi_select', { key: 'tags', label: 'Tags' }),
    colReq('member'),
    colReq('link', { key: 'scheme', label: 'Scheme', linkTableId: schemes.id, linkOnDelete: 'restrict' }),
    colReq('file'),
    colReq('photo_checklist'),
    colReq('location'),
    colReq('number', { key: 'price' }),
    colReq('number', { key: 'cost' }),
    colReq('number', { key: 'margin' }),
  ]);
  await setOptions(col(vehicles, 'colour').id, [{ value: 'red', label: 'Red', color: '#aa0000' }, { value: 'blue', label: 'Blue' }, { value: 'grey', label: 'Grey', archived: true }]);
  await setCalc(col(vehicles, 'margin').id, { expression: { '-': [{ var: 'lhs' }, { var: 'rhs' }] }, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null });

  // a status column bound to a published workflow (catalogue rows only: the exporter never reads the physical table of an operational table)
  const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
  const statusId = randomUUID();
  await adminSql(
    `insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, status_workflow_id)
     values ($1, $2, $3, 'stage', 'Stage', 'status', $4, 99, $5)`,
    [ws, statusId, vehicles.id, 'stage', wf.id],
  );

  await adminSql(`insert into public.table_workflows (workspace_id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4)`, [ws, vehicles.id, wf.id, statusId]);

  // row checks, a title column, form ids and the settings that name columns
  const createForm = await makeForm(ws, { tableId: vehicles.id, publish: true });
  const editForm = await makeForm(ws, { tableId: vehicles.id, publish: true });
  const docs = await makeTable(ws, 'alice', 'vehicle_docs', [
    colReq('text', { key: 'doc_type', label: 'Doc type' }),
    colReq('link', { key: 'vehicle', label: 'Vehicle', linkTableId: vehicles.id }),
    colReq('text', { key: 'number', label: 'Number' }),
  ]);
  const check = { key: 'odo_positive', label: 'Odometer', expression: { '>=': [{ var: 'odo_v' }, 0] }, inputs: { odo_v: { column: 'odo' } }, severity: 'block', message: 'Odometer must not be negative', columns: ['odo'] };
  const patch = await as('alice')
    .patch(`/v1/tables/${vehicles.id}`)
    .send({
      titleColumnId: col(vehicles, 'plate').id,
      checks: [check],
      settings: {
        createFormId: createForm.formId,
        editFormId: editForm.formId,
        countPills: { column: 'colour' },
        relatedViews: [
          { key: 'documents', label: 'Documents', source: { kind: 'link', linkColumnId: col(docs, 'vehicle').id, groupBy: col(docs, 'doc_type').id }, columns: [col(docs, 'doc_type').id, col(docs, 'number').id], placements: ['card', 'tab'] },
          { key: 'journey', label: 'Journey', source: { kind: 'step', statusColumnId: statusId }, placements: ['tab'] },
        ],
        birthdayRule: {
          enabled: false,
          dobColumn: 'dob',
          schemeColumn: 'colour',
          contactColumn: 'phone',
          schemes: {},
        },
      },
    });
  expect([patch.status, patch.status === 200 ? '' : JSON.stringify(patch.body)]).toEqual([200, '']);
  return { schemes, slabs, vehicles, docs, createForm, editForm, wf, statusId };
}

describe('[platform] exporter A: tables, access, views, config rows', () => {
  test('export tables: every column type, choices (with archived), calc, checks, related views, birthday rule come out keyed', async () => {
    await fixture();
    const { tables } = await exportAll();
    expect(Object.keys(tables).sort()).toEqual(['schemes', 'slabs', 'vehicle_docs', 'vehicles']);
    const v = tables.vehicles!.table;
    expect(v).toMatchObject({ key: 'vehicles', data: 'operational', titleColumn: 'plate' });
    expect(v.rowKey).toBeUndefined();
    expect(v.module).toMatch(/^m_vehicles/);
    const byKey = Object.fromEntries(v.columns.map((c) => [c.key, c]));
    // system columns are not listed; every other type is
    expect(byKey.row_no).toBeUndefined();
    expect(byKey.created_at).toBeUndefined();
    expect(v.columns.map((c) => c.type).sort()).toEqual(
      ['checkbox', 'currency', 'date', 'datetime', 'email', 'file', 'link', 'location', 'long_text', 'member', 'multi_select', 'number', 'number', 'number', 'number', 'phone', 'photo_checklist', 'single_select', 'status', 'text', 'url'],
    );
    expect(byKey.plate).toMatchObject({ label: 'Plate', type: 'text', required: true, unique: true });
    expect(byKey.odo).toMatchObject({ rules: { min: 0, integer: true } });
    expect(byKey.currency!.options).toMatchObject({ currency: 'INR' });
    expect(byKey.colour!.options!.choices).toEqual([{ value: 'red', label: 'Red', color: '#aa0000' }, { value: 'blue', label: 'Blue' }, { value: 'grey', label: 'Grey', archived: true }]);
    expect(byKey.scheme).toMatchObject({ link: { table: 'schemes', onDelete: 'restrict' } });
    expect(byKey.stage).toMatchObject({ type: 'status', statusWorkflow: expect.stringMatching(/^wf_/) });
    expect(byKey.margin!.calc).toEqual({ expression: { '-': [{ var: 'lhs' }, { var: 'rhs' }] }, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null });
    expect(v.checks).toEqual([expect.objectContaining({ key: 'odo_positive', columns: ['odo'], inputs: { odo_v: { column: 'odo' } } })]);
    expect(v.settings!.createForm).toMatch(/^f_/);
    expect(v.settings!.editForm).toMatch(/^f_/);
    expect(v.settings!.createForm).not.toBe(v.settings!.editForm);
    expect(v.settings!.countPills).toEqual({ column: 'colour' });
    expect(v.settings!.relatedViews).toEqual([
      { key: 'documents', label: 'Documents', source: { kind: 'link', linkColumn: 'vehicle_docs.vehicle', groupBy: 'doc_type' }, columns: ['doc_type', 'number'], placements: ['card', 'tab'] },
      { key: 'journey', label: 'Journey', source: { kind: 'step', statusColumn: 'stage' }, placements: ['tab'] },
    ]);
    expect(v.settings!.birthdayRule).toMatchObject({ enabled: false, dobColumn: 'dob', schemeColumn: 'colour', contactColumn: 'phone', feb29: 'feb28', schemes: {} });
    // config tables: row key and data role
    expect(tables.schemes!.table).toMatchObject({ data: 'config', rowKey: 'code' });
    expect(tables.slabs!.table).toMatchObject({ data: 'config', rowKey: 'slab_code' });
    expect(Object.fromEntries(tables.slabs!.table.columns.map((c) => [c.key, c])).double_limit!.calc).toBeDefined();
  });

  test('export contains no uuid', async () => {
    const f = await fixture();
    await setGrant(ws, f.vehicles.id, 'member', ['view', 'edit']);
    await setColumnLevel(ws, f.vehicles.id, 'cost', 'member', 'hidden');
    const shared = await as('alice').post(`/v1/tables/${f.vehicles.id}/views`).send({ name: 'Red ones', scope: 'shared', isDefault: true, filters: [{ column: 'plate', op: 'contains', value: 'KA' }], sorts: [{ column: 'plate', dir: 'asc' }], search: null, columns: [{ key: 'plate', position: 0 }, { key: 'colour', position: 1, width: 120 }] });
    expect([shared.status, shared.status === 201 ? '' : JSON.stringify(shared.body)]).toEqual([201, '']);
    const target = await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
    await addRow(f.slabs, { slab_code: 'gold_1', scheme: target.id, limit_km: 10 });
    const model = await exportAll();
    expect(uuidsIn(model)).toEqual([]);
    expect(JSON.stringify(model)).not.toContain(ws);
  });

  test('personal views and system roles are not exported', async () => {
    const f = await fixture();
    const save = (name: string, scope: 'personal' | 'shared') =>
      as('alice').post(`/v1/tables/${f.vehicles.id}/views`).send({ name, scope, filters: [], sorts: [{ column: 'plate', dir: 'asc' }], search: null, columns: [{ key: 'plate', position: 0 }] });
    expect((await save('My private view', 'personal')).status).toBe(201);
    expect((await save('Team view', 'shared')).status).toBe(201);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'hub_lead', 'Hub lead', array['manage_tables'], 10)`, [ws]);
    await setGrant(ws, f.vehicles.id, 'hub_lead', ['view', 'edit']);
    await setGrant(ws, f.vehicles.id, 'admin', ['view']);
    await setColumnLevel(ws, f.vehicles.id, 'cost', 'hub_lead', 'hidden');
    await setColumnLevel(ws, f.vehicles.id, 'cost', 'admin', 'read');
    await adminSql(`insert into public.workspace_attributes (workspace_id, key, label, type, options, position) values ($1, 'region', 'Region', 'select', $2::jsonb, 0)`, [ws, JSON.stringify([{ value: 'north', label: 'North' }])]);

    const { tables, workspace } = await exportAll();
    const views = tables.vehicles!.views;
    expect(Object.values(views).map((x) => x.name)).toEqual(['Team view']);
    expect(JSON.stringify(views)).not.toContain('My private view');
    expect(Object.keys(workspace.roles)).not.toContain('owner');
    expect(Object.keys(workspace.roles)).not.toContain('admin');
    expect(workspace.roles.hub_lead).toMatchObject({ key: 'hub_lead', name: 'Hub lead', permissions: ['manage_tables'] });
    const access = tables.vehicles!.access;
    expect(access.grants.map((g) => g.role)).toEqual(expect.arrayContaining(['hub_lead']));
    expect(access.grants.map((g) => g.role)).not.toContain('admin');
    expect(access.columns).toEqual([{ column: 'cost', role: 'hub_lead', level: 'hidden' }]);
    expect(workspace.attributes).toEqual([{ key: 'region', label: 'Region', type: 'select', options: [{ value: 'north', label: 'North' }], source: null, position: 0 }]);
    expect(workspace.settings.modules.map((m) => m.key)).toContain('m_vehicles');
  });

  test('config table rows come out sorted by row key; links to another config table use its row key', async () => {
    const f = await fixture();
    const silver = await addRow(f.schemes, { code: 'silver', label: 'Silver', rate: 3, secret: 'sk-test-0001' });
    const gold = await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
    // a file value on a config table row, written straight to the physical table
    await adminSql(`update ${await relOf(adminSql, f.schemes.id)} set attachment = '[{"name":"rates.pdf"}]'::jsonb where id = $1`, [silver.id]);
    await addRow(f.slabs, { slab_code: 'silver_2', scheme: silver.id, limit_km: 200 });
    await addRow(f.slabs, { slab_code: 'gold_1', scheme: gold.id, limit_km: 100, owner_member: SEED.users.carol });
    await addRow(f.slabs, { slab_code: 'gold_2', scheme: gold.id, limit_km: 150 });
    const { tables } = await exportAll();
    expect(tables.schemes!.rows!.rows).toEqual([
      { code: 'gold', label: 'Gold', rate: 5 },
      { code: 'silver', label: 'Silver', rate: 3 },
    ]);
    // the calc, member, masked and file columns are not written, with or without a value; the link is the target's row key
    expect(tables.slabs!.rows!.rows).toEqual([
      { slab_code: 'gold_1', scheme: 'gold', limit_km: 100 },
      { slab_code: 'gold_2', scheme: 'gold', limit_km: 150 },
      { slab_code: 'silver_2', scheme: 'silver', limit_km: 200 },
    ]);
    const text = JSON.stringify(tables);
    for (const leaked of ['sk-test-0001', 'rates.pdf', SEED.users.carol]) expect(text).not.toContain(leaked);
  });

  test('operational table rows are never exported', async () => {
    const f = await fixture();
    await addRow(f.vehicles, { plate: 'KA01AB1234', odo: 10 });
    const { tables } = await exportAll();
    expect(tables.vehicles!.rows).toBeUndefined();
    expect(tables.vehicle_docs!.rows).toBeUndefined();
    expect(JSON.stringify(tables)).not.toContain('KA01AB1234');
  });
  test('the row key column of a config table cannot be deleted: 409 column_in_use, and the export still works', async () => {
    const f = await fixture();
    const r = await as('alice').delete(`/v1/columns/${col(f.schemes, 'code').id}`);
    expect([r.status, r.body.code, r.body.details?.usedBy?.[0]?.kind]).toEqual([409, 'column_in_use', 'row_key']);
    expect((await exportAll()).tables.schemes!.table.rowKey).toBe('code');
    // a column that is not the row key still goes
    expect((await as('alice').delete(`/v1/columns/${col(f.schemes, 'label').id}`)).status).toBe(204);
  });

  test('an archived config row is not exported (the rows file has no archived field) and a link to it is an empty cell', async () => {
    const f = await fixture();
    const gold = await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
    await addRow(f.schemes, { code: 'silver', label: 'Silver', rate: 3 });
    await addRow(f.slabs, { slab_code: 'gold_1', scheme: gold.id, limit_km: 10 });
    await adminSql(`update ${await relOf(adminSql, f.schemes.id)} set archived_at = now() where id = $1`, [gold.id]);
    const { tables } = await exportAll();
    expect(tables.schemes!.rows!.rows.map((r) => r.code)).toEqual(['silver']);
    expect(tables.slabs!.rows!.rows).toEqual([{ slab_code: 'gold_1', limit_km: 10 }]);
  });

  describe('rows read in a snapshot export keep the schema-version guard', () => {
    // the metadata is read in a repeatable-read snapshot; the rows through a read-committed reader (the guard refuses any other isolation)
    const snapshotExport = (beforeRows?: () => Promise<void>) =>
      db.withTenantRead(
        ctx,
        async (tx) => exportTables(tx, ctx, await IdKeys.load(tx, ws), async (fn) => {
          await beforeRows?.();
          return db.withTenantRead(ctx, fn);
        }),
        { snapshot: true },
      );

    test('a snapshot export reads the config rows', async () => {
      const f = await fixture();
      await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
      expect((await snapshotExport())!.schemes!.rows!.rows).toEqual([{ code: 'gold', label: 'Gold', rate: 5 }]);
    });

    test('a table whose schema version changed between the snapshot and the row read fails the export with 409 schema_changed, nothing is read', async () => {
      const f = await fixture();
      await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
      const bumped = snapshotExport(async () => void (await adminSql(`update public.data_tables set schema_version = schema_version + 1 where id = $1`, [f.schemes.id])));
      await expect(bumped).rejects.toMatchObject({ code: 'schema_changed' });
    });
  });

  test('roles carry module access, a table-sourced attribute names its source table by key, an owner grant is not exported; the model renders and parses back without issues', async () => {
    const f = await fixture();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'hub_lead', 'Hub lead', array['manage_tables'], 10)`, [ws]);
    await adminSql(
      `insert into public.module_access (workspace_id, module_id, role_key, actions, scopes)
       select $1, id, 'hub_lead', '{view,create}', '{}'::jsonb from public.modules where workspace_id = $1 and key like 'm_vehicles%'`,
      [ws],
    );
    await adminSql(`insert into public.workspace_attributes (workspace_id, key, label, type, options, options_source, position) values ($1, 'plan', 'Plan', 'select', '[]'::jsonb, $2::jsonb, 1)`, [
      ws,
      JSON.stringify({ table: f.schemes.id, labelColumn: 'label' }),
    ]);
    await setGrant(ws, f.vehicles.id, 'owner', ['view', 'edit']);
    const { tables, workspace } = await exportAll();
    expect(workspace.roles.hub_lead!.moduleAccess).toEqual([{ module: expect.stringMatching(/^m_vehicles/), actions: ['create', 'view'] }]);
    expect(workspace.attributes).toEqual([{ key: 'plan', label: 'Plan', type: 'select', options: null, source: { table: 'schemes', labelColumn: 'label' }, position: 1 }]);
    expect(tables.vehicles!.access.grants.map((g) => g.role)).not.toContain('owner');
    const model: PackageModel = {
      manifest: { name: 'test', formatVersion: 1, minPlatformVersion: '1.0.0' },
      environments: {}, settings: workspace.settings, attributes: workspace.attributes, roles: workspace.roles, renames: [], tables,
      workflows: {}, forms: {}, functions: {}, rules: {}, reports: {}, connectors: {}, inflows: {}, accessTests: {},
    };
    expect(parsePackage(renderPackage(model)).issues).toEqual([]);
  });

  test('archived tables are absent: link columns and related views to them are left out, a sourced attribute keeps its key with fixed options, no table reference is left unresolved', async () => {
    const f = await fixture();
    await adminSql(`insert into public.workspace_attributes (workspace_id, key, label, type, options, options_source, position) values ($1, 'plan', 'Plan', 'select', '[]'::jsonb, $2::jsonb, 1)`, [
      ws,
      JSON.stringify({ table: f.schemes.id, labelColumn: 'label' }),
    ]);
    await addRow(f.schemes, { code: 'gold', label: 'Gold', rate: 5 });
    for (const id of [f.schemes.id, f.docs.id]) expect((await as('alice').post(`/v1/tables/${id}/archive`)).status).toBe(200);
    const { tables, workspace } = await exportAll();
    expect(Object.keys(tables).sort()).toEqual(['slabs', 'vehicles']);
    expect(tables.slabs!.table.columns.map((c) => c.key)).not.toContain('scheme');
    expect(tables.vehicles!.table.columns.map((c) => c.key)).not.toContain('scheme');
    expect(tables.vehicles!.table.settings!.relatedViews).toEqual([{ key: 'journey', label: 'Journey', source: { kind: 'step', statusColumn: 'stage' }, placements: ['tab'] }]);
    expect(tables.slabs!.rows!.rows.every((r) => !('scheme' in r))).toBe(true);
    expect(workspace.attributes).toEqual([{ key: 'plan', label: 'Plan', type: 'select', options: [], source: null, position: 1 }]);
    const model: PackageModel = {
      manifest: { name: 'test', formatVersion: 1, minPlatformVersion: '1.0.0' },
      environments: {}, settings: workspace.settings, attributes: workspace.attributes, roles: workspace.roles, renames: [], tables,
      workflows: {}, forms: {}, functions: {}, rules: {}, reports: {}, connectors: {}, inflows: {}, accessTests: {},
    };
    const dangling = lintPackage(model).filter((i) => i.code === 'unresolved_ref' && /^(table|column|attribute):/.test(i.message));
    expect(dangling).toEqual([]);
  });
  describe('privacy and determinism (review R332)', () => {
    const modelOf = (e: Exported): PackageModel => ({
      manifest: { name: 'test', formatVersion: 1, minPlatformVersion: '1.0.0' },
      environments: {}, settings: e.workspace.settings, attributes: e.workspace.attributes, roles: e.workspace.roles, renames: [], tables: e.tables,
      workflows: {}, forms: {}, functions: {}, rules: {}, reports: {}, connectors: {}, inflows: {}, accessTests: {},
    });
    const failure = async (): Promise<PlatformError> => {
      try {
        await exportAll();
      } catch (e) {
        return e as PlatformError;
      }
      throw new Error('export did not throw');
    };

    test('a row key column that rows drop (masked) makes the export throw with the table key only, no value', async () => {
      const f = await fixture();
      await addRow(f.schemes, { code: 'zeta-77', label: 'Zeta' });
      await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = 'code'`, [f.schemes.id]);
      const e = await failure();
      expect(e).toBeInstanceOf(PlatformError);
      expect(e.code).toBe('internal');
      expect(e.message).toContain('schemes');
      expect(e.message).not.toContain('zeta-77');
    });

    test('a row key column hidden for a role throws as well', async () => {
      const f = await fixture();
      await addRow(f.schemes, { code: 'zeta-77', label: 'Zeta' });
      await setColumnLevel(ws, f.schemes.id, 'code', 'member', 'hidden');
      const e = await failure();
      expect([e.code, e.message.includes('schemes'), e.message.includes('zeta-77')]).toEqual(['internal', true, false]);
    });

    test('a row whose row key is null is skipped, never written as "null"', async () => {
      const f = await fixture();
      // the row path now refuses a blank row key on a config table, so the blank one is made by hand (data from before the rule)
      await addRow(f.schemes, { code: 'c1', label: 'Alpha' });
      const blank = await addRow(f.schemes, { code: 'c2', label: 'Beta' });
      await adminSql(`update public.data_tables set row_key_column_id = (select id from public.data_columns where table_id = $1 and key = 'label') where id = $1`, [f.schemes.id]);
      await adminSql(`update ${await relOf(adminSql, f.schemes.id)} set label = null where id = $1`, [blank.id]);
      const { tables } = await exportAll();
      expect(tables.schemes!.rows!.rows).toEqual([{ code: 'c1', label: 'Alpha' }]);
      expect(JSON.stringify(tables.schemes)).not.toContain('"null"');
    });

    test('email, phone and location columns, and a column masked or hidden for any role, are not written to rows; the column definition and the access grant stay', async () => {
      const f = await fixture();
      const contacts = await makeTable(ws, 'alice', 'contacts', [
        colReq('text', { key: 'code', label: 'Code', required: true, unique: true }),
        colReq('email', { key: 'mail', label: 'Mail' }),
        colReq('phone', { key: 'tel', label: 'Tel' }),
        colReq('long_text', { key: 'note', label: 'Note' }),
        colReq('number', { key: 'rate', label: 'Rate' }),
        colReq('number', { key: 'cap', label: 'Cap' }),
      ]);
      await markConfig(contacts, 'code');
      await setColumnLevel(ws, contacts.id, 'rate', 'member', 'masked');
      await setColumnLevel(ws, contacts.id, 'cap', 'member', 'hidden');
      await addRow(contacts, { code: 'c1', mail: 'zed@example.test', tel: '+919000000016', note: 'Escalate after 2 days', rate: 5, cap: 9 });
      await addRow(f.schemes, { code: 'gold', rate: 5 });
      const { tables } = await exportAll();
      expect(tables.contacts!.rows!.rows).toEqual([{ code: 'c1', note: 'Escalate after 2 days' }]);
      expect(tables.contacts!.table.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['mail', 'tel', 'rate', 'cap']));
      expect(tables.contacts!.access.columns).toEqual(expect.arrayContaining([{ column: 'cap', role: 'member', level: 'hidden' }, { column: 'rate', role: 'member', level: 'masked' }]));
      expect(JSON.stringify(tables.contacts!.rows)).not.toContain('zed@example.test');
      expect(tables.schemes!.rows!.rows).toEqual([{ code: 'gold', rate: 5 }]);
    });

    test('shared view filters on member, created_by or link columns, on columns rows drop, and the search text are not exported', async () => {
      const f = await fixture();
      await setColumnLevel(ws, f.vehicles.id, 'cost', 'member', 'hidden');
      const gold = await addRow(f.schemes, { code: 'gold', label: 'Gold' });
      const memberCol = f.vehicles.columns.find((c) => c.type === 'member')!.key;
      // written straight to the table: older views were stored without the operator check
      await adminSql(
        `insert into public.table_views (workspace_id, table_id, name, scope, owner_id, filters, sort, search, columns, key) values ($1, $2, 'Team', 'shared', null, $3::jsonb, $4::jsonb, 'KA09ZZ9999', $5::jsonb, 'team')`,
        [
          ws,
          f.vehicles.id,
          JSON.stringify([
            { column: 'plate', op: 'contains', value: 'AB' },
            { column: memberCol, op: 'eq', value: SEED.users.carol },
            { column: 'scheme', op: 'eq', value: gold.id },
            { column: 'cost', op: 'gt', value: 3 },
            { column: 'created_by', op: 'eq', value: SEED.users.carol },
            { any: [{ column: 'plate', op: 'contains', value: 'CD' }, { column: 'scheme', op: 'eq', value: gold.id }] },
            { any: [{ column: 'plate', op: 'contains', value: 'EF' }, { column: 'odo', op: 'gt', value: 1 }] },
          ]),
          JSON.stringify([{ column: 'plate', dir: 'asc' }]),
          JSON.stringify([{ key: 'plate', position: 0 }]),
        ],
      );
      const model = await exportAll();
      const view = Object.values(model.tables.vehicles!.views)[0]!;
      expect(view.filters).toEqual([
        { column: 'plate', op: 'contains', value: 'AB' },
        { any: [{ column: 'plate', op: 'contains', value: 'EF' }, { column: 'odo', op: 'gt', value: 1 }] },
      ]);
      expect(view.search).toBeUndefined();
      expect(uuidsIn(model)).toEqual([]);
      const text = JSON.stringify(model);
      for (const leaked of ['KA09ZZ9999', SEED.users.carol, gold.id]) expect(text).not.toContain(leaked);
    });

    test('legacy views without a key and with the same name get suffixes that do not depend on ids', async () => {
      const f = await fixture();
      const ins = (id: string, plate: string) =>
        adminSql(
          `insert into public.table_views (workspace_id, id, table_id, name, scope, owner_id, filters, sort, columns) values ($1, $2, $3, 'Same name', 'shared', null, $4::jsonb, '[]'::jsonb, '[]'::jsonb)`,
          [ws, id, f.vehicles.id, JSON.stringify([{ column: 'plate', op: 'contains', value: plate }])],
        );
      const [a, b] = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
      await ins(a!, 'AAA');
      await ins(b!, 'BBB');
      // the insert trigger gives every view a key; views saved before keys existed have none
      await adminSql(`update public.table_views set key = null where workspace_id = $1 and name = 'Same name'`, [ws]);
      const first = (await exportAll()).tables.vehicles!.views;
      const tmp = '00000000-0000-4000-8000-0000000000ff';
      await adminSql(`update public.table_views set id = $3 where id = $1 and workspace_id = $2`, [a, ws, tmp]);
      await adminSql(`update public.table_views set id = $3 where id = $1 and workspace_id = $2`, [b, ws, a]);
      await adminSql(`update public.table_views set id = $3 where id = $1 and workspace_id = $2`, [tmp, ws, b]);
      const second = (await exportAll()).tables.vehicles!.views;
      expect(Object.keys(first).sort()).toEqual(['same-name', 'same-name-2']);
      expect(second).toEqual(first);
    });

    test('titleColumn is omitted when its column was left out (link to an archived table), with no unresolved_ref from lint', async () => {
      const f = await fixture();
      await as('alice').patch(`/v1/tables/${f.slabs.id}`).send({ titleColumnId: col(f.slabs, 'scheme').id });
      expect((await as('alice').post(`/v1/tables/${f.schemes.id}/archive`)).status).toBe(200);
      const e = await exportAll();
      expect(e.tables.slabs!.table.titleColumn).toBeUndefined();
      expect(lintPackage(modelOf(e)).filter((i) => i.code === 'unresolved_ref' && /slabs/.test(i.message))).toEqual([]);
    });

    test('determinism: the same workspace twice, and two workspaces with the same config, render byte for byte', async () => {
      const build = async () => {
        const schemes = await makeTable(ws, 'alice', 'schemes', [colReq('text', { key: 'code', required: true, unique: true }), colReq('text', { key: 'label' }), colReq('number', { key: 'rate' }), colReq('number', { key: 'hid' })]);
        const slabs = await makeTable(ws, 'alice', 'slabs', [colReq('text', { key: 'slab_code', required: true, unique: true }), colReq('link', { key: 'scheme', linkTableId: schemes.id }), colReq('number', { key: 'limit_km' })]);
        await markConfig(schemes, 'code');
        await markConfig(slabs, 'slab_code');
        await setColumnLevel(ws, schemes.id, 'hid', 'member', 'hidden');
        await setGrant(ws, slabs.id, 'member', ['view']);
        const silver = await addRow(schemes, { code: 'silver', label: 'Silver', rate: 3 });
        const gold = await addRow(schemes, { code: 'gold', label: 'Gold', rate: 5 });
        await addRow(slabs, { slab_code: 's2', scheme: silver.id, limit_km: 2 });
        await addRow(slabs, { slab_code: 's1', scheme: gold.id, limit_km: 1 });
        for (const name of ['Beta', 'Alpha']) {
          const r = await as('alice').post(`/v1/tables/${slabs.id}/views`).send({ name, scope: 'shared', filters: [{ column: 'limit_km', op: 'gt', value: 0 }], sorts: [{ column: 'slab_code', dir: 'asc' }], search: null, columns: [{ key: 'slab_code', position: 0 }] });
          expect(r.status).toBe(201);
        }
      };
      const render = async () => renderPackage(modelOf(await exportAll()));
      await build();
      const a1 = await render();
      expect(await render()).toEqual(a1);
      ws = (await makeWorkspace('alice', { carol: 'member' })).id;
      ctx = { ...ctx, workspaceId: ws };
      await build();
      expect(await render()).toEqual(a1);
    });
  });
});
