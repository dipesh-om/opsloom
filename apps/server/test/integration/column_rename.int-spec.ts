// Column key rename (Task 14): the physical column follows the key, every stored reference to the key moves with it in the same
// transaction (published workflow and form versions through new versions), and the rename lands in the journal that the
// exporter writes as workspace/renames.yaml. Fictional data only; no value ever appears in an assertion message.
import type { TableDTO, TypeSchema } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { journalSince, recordRename } from '../../src/modules/config/rename-journal';
import { EngineService } from '../../src/modules/engine/engine.service';
import { PublishService } from '../../src/modules/engine/publish.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeConnection, makeForm, makeSync, makeTable, makeWorkflow, makeWorkspace, roleKeysOf, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

const qtyIn: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } } };
const sections = (fields: unknown[]) => [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields }];
const formDef = (...cols: string[]) =>
  ({
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
    sections: sections(cols.map((c) => ({ key: `f_${c}`, type: c === 'amount' ? 'number' : 'text', column: c }))),
    actions: [],
  }) as never;

describe('[platform] column rename with dependents', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    // the fixtures make hundreds of calls as one user in one workspace; the per-user bucket is not what these tests are about
    jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-col-rename' };
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const colId = (tb: TableDTO, k: string): string => tb.columns.find((c) => c.key === k)!.id;
  const setCalc = async (id: string, calc: unknown) => {
    const r = await as("alice").patch(`/v1/columns/${id}`).send({ calc });
    expect([r.status, r.status === 200 ? "" : JSON.stringify(r.body)]).toEqual([200, ""]);
  };
  const physicalNames = async (tableId: string): Promise<string[]> => {
    const [tbl] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    const rows = await adminSql<{ attname: string }>(
      `select a.attname from pg_attribute a where a.attrelid = (select (quote_ident(w.schema_name) || '.' || quote_ident($2))::regclass from (select 'data_' || key as schema_name from public.workspaces where id = $1) w) and a.attnum > 0 and not a.attisdropped`,
      [ws, tbl!.physical_name],
    );
    return rows.map((r) => r.attname);
  };

  /** A table with a calculated column and a row check reading `amount`, a row, a view, forms, a report, a bound workflow. */
  async function fixture() {
    const key = `rn_${++n}`;
    const tb = await makeTable(ws, 'alice', key, [colReq('text', { key: 'label' }), colReq('number', { key: 'amount' }), colReq('text', { key: 'note' }), colReq('number', { key: 'twice' })]);
    await setCalc(colId(tb, 'twice'), { expression: { '*': [{ var: 'base' }, 2] }, pin: null, inputs: { base: { column: 'amount' } }, asOf: null });
    const check = { key: 'amt_ok', label: 'Amount', expression: { '>=': [{ var: 'amt' }, 0] }, inputs: { amt: { column: 'amount' } }, severity: 'block', message: 'No negatives', columns: ['amount'] };
    expect((await as('alice').patch(`/v1/tables/${tb.id}`).send({ checks: [check] })).status).toBe(200);
    const row = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { label: 'alpha', amount: 5, note: 'beta' } });
    expect(row.status).toBe(201);
    const view = await as('alice').post(`/v1/tables/${tb.id}/views`).send({
      name: 'Big', scope: 'shared', filters: [{ column: 'amount', op: 'gt', value: 1 }], sorts: [{ column: 'amount', dir: 'asc' }], search: null,
      columns: [{ key: 'amount', position: 0 }, { key: 'label', position: 1 }],
    });
    expect(view.status).toBe(201);
    const published = await makeForm(ws, { tableId: tb.id, publish: true, definition: formDef('amount', 'label') });
    const draftOnly = await makeForm(ws, { tableId: tb.id, definition: formDef('amount') });
    // a form with a published version and a draft on top of it
    const both = await makeForm(ws, { tableId: tb.id, publish: true, definition: formDef('amount') });
    await adminSql(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 2, 'draft', $3::jsonb)`, [ws, both.formId, JSON.stringify(formDef('amount', 'note'))]);
    const reportKey = `rep_${n}`;
    const schema = (await adminSql<{ s: string }>(`select 'data_' || key as s from public.workspaces where id = $1`, [ws]))[0]!.s;
    const physical = (await adminSql<{ p: string }>(`select physical_name p from public.data_tables where id = $1`, [tb.id]))[0]!.p;
    const def = { version: 1, source: { kind: 'table', tableId: tb.id }, joins: [], filters: [], dimensions: [{ key: 'amt', label: 'Amt', ref: colId(tb, 'amount') }], measures: [{ key: 'n', label: 'N', fn: 'count' }] };
    await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);
    await adminSql(
      `insert into public.reports (workspace_id, key, name, definition, live_definition, live_hash, status, source_table_ids, last_refresh_at, last_refresh_rows) values ($1, $2, $2, $3::jsonb, $3::jsonb, 'h', 'ready', $4::uuid[], now(), 1)`,
      [ws, reportKey, JSON.stringify(def), `{${tb.id}}`],
    );
    await adminSql(`create materialized view "${schema}"."r_${reportKey}" as select "amount"::numeric as amt, count(*)::bigint as n from "${schema}"."${physical}" group by 1`);
    const wf = await makeWorkflow(ws, 'alice', {
      key: `wf_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', inputSchema: qtyIn, mappings: { amount: { column: 'amount' } } }],
      binding: { tableId: tb.id, statusColumn: { key: `stage_${n}`, label: 'Stage' } },
    });
    return { tb, rowId: (row.body as { id: string }).id, published, draftOnly, both, reportKey, wf, amountId: colId(tb, 'amount') };
  }

  /** Resolves once a backend whose query matches `queryLike` is waiting on a lock (polls `pg_stat_activity`); fails after 15 s. */
  const waitForLockWaiter = async (queryLike = '%'): Promise<void> => {
    for (let i = 0; i < 150; i++) {
      const [r] = await adminSql<{ n: string }>(`select count(*) n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query ilike $1`, [queryLike]);
      if (Number(r!.n) > 0) return;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('no backend ever waited on a lock');
  };

  const rename = (id: string, key: string, dryRun?: boolean, who: 'alice' | 'bob' = 'alice') => as(who).post(`/v1/columns/${id}/rename`).send({ key, ...(dryRun === undefined ? {} : { dryRun }) });
  const defOf = async (versionId: string): Promise<string> => JSON.stringify((await adminSql<{ d: unknown }>(`select definition d from public.form_versions where id = $1`, [versionId]))[0]!.d);
  const versionsOf = (wfId: string) => adminSql<{ id: string; version: number; status: string; m: unknown }>(
    `select v.id, v.version, v.status, (select t.mappings from public.transitions t where t.version_id = v.id and t.key = 'go') m from public.workflow_versions v where v.workflow_id = $1 order by v.version`, [wfId]);

  test('rename column with data keeps every value and updates calc, checks, forms, views, report, workflow mapping', async () => {
    const f = await fixture();
    const versionBefore = Number((await adminSql<{ schema_version: string }>(`select schema_version from public.data_tables where id = $1`, [f.tb.id]))[0]!.schema_version);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : r.body.code]).toEqual([200, '']);
    expect(r.body).toMatchObject({ id: f.amountId, key: 'qty', previousKey: 'amount', dryRun: false });

    // catalogue and physical table: same id, new key, new physical name; the old name is gone
    const [c] = await adminSql<{ key: string; physical_name: string }>(`select key, physical_name from public.data_columns where id = $1`, [f.amountId]);
    expect(c).toEqual({ key: 'qty', physical_name: 'qty' });
    const phys = await physicalNames(f.tb.id);
    expect(phys).toContain('qty');
    expect(phys).not.toContain('amount');

    // every value is where it was, under the new key; the calculated column still follows
    const got = await as('alice').get(`/v1/tables/${f.tb.id}/rows/${f.rowId}`);
    expect(got.status).toBe(200);
    expect(got.body.row.values).toMatchObject({ label: 'alpha', qty: 5, note: 'beta', twice: 10 });
    expect(got.body.row.values).not.toHaveProperty('amount');
    const bumped = await as('alice').patch(`/v1/tables/${f.tb.id}/rows/${f.rowId}`).send({ values: { qty: 7 }, expectedVersion: got.body.row.version });
    expect(bumped.status).toBe(200);
    expect((await as('alice').get(`/v1/tables/${f.tb.id}/rows/${f.rowId}`)).body.row.values).toMatchObject({ qty: 7, twice: 14 });

    // calc spec and row check
    const [calc] = await adminSql<{ calc: { inputs: Record<string, unknown> } }>(`select calc from public.data_columns where table_id = $1 and key = 'twice'`, [f.tb.id]);
    expect(calc!.calc.inputs).toEqual({ base: { column: 'qty' } });
    const [chk] = await adminSql<{ checks: { inputs: unknown; columns: string[] }[] }>(`select checks from public.data_tables where id = $1`, [f.tb.id]);
    expect(chk!.checks[0]).toMatchObject({ inputs: { amt: { column: 'qty' } }, columns: ['qty'] });

    // views: filter, sort, columns
    const [v] = await adminSql<{ filters: unknown; sort: unknown; columns: unknown }>(`select filters, sort, columns from public.table_views where table_id = $1`, [f.tb.id]);
    expect(JSON.stringify(v)).toContain('"qty"');
    expect(JSON.stringify(v)).not.toContain('"amount"');

    // forms: the published one has a new published version (the old is archived, frozen); the draft one is rewritten in place;
    // the form with both keeps a draft on top of its new published version
    const pubVersions = await adminSql<{ id: string; version: number; status: string }>(`select id, version, status from public.form_versions where form_id = $1 order by version`, [f.published.formId]);
    expect(pubVersions.map((x) => x.status)).toEqual(['archived', 'published']);
    expect(await defOf(pubVersions[0]!.id)).toContain('"column":"amount"');
    expect(await defOf(pubVersions[1]!.id)).toContain('"column":"qty"');
    expect(await defOf(pubVersions[1]!.id)).toContain('"column":"label"');
    expect(await defOf(f.draftOnly.versionId)).toContain('"column":"qty"');
    const bothVersions = await adminSql<{ id: string; status: string }>(`select id, status from public.form_versions where form_id = $1 order by version`, [f.both.formId]);
    // the replacement takes the draft's number, so the draft stays the top version
    expect(bothVersions.map((x) => x.status)).toEqual(['archived', 'published', 'draft']);
    expect(await defOf(bothVersions[1]!.id)).toContain('"column":"qty"');
    expect(await defOf(bothVersions[2]!.id)).toContain('"column":"qty"');
    expect(await defOf(bothVersions[2]!.id)).toContain('"column":"note"');
    const [form] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [f.published.formId]);
    expect(form!.published_version_id).toBe(pubVersions[1]!.id);

    // report: stored by column id, so its definition is untouched and still points at the same column
    const [rep] = await adminSql<{ definition: { dimensions: { ref: string }[] } }>(`select definition from public.reports where workspace_id = $1 and key = $2`, [ws, f.reportKey]);
    expect(rep!.definition.dimensions[0]!.ref).toBe(f.amountId);

    // workflow: a new published version carries the new key, the old one is archived and unchanged
    const wv = await versionsOf(f.wf.workflowId);
    expect(wv.map((x) => x.status)).toEqual(['archived', 'published']);
    expect(wv[0]!.m).toEqual({ amount: { column: 'amount' } });
    expect(wv[1]!.m).toEqual({ amount: { column: 'qty' } });
    const [w] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.workflows where id = $1`, [f.wf.workflowId]);
    expect(w!.published_version_id).toBe(wv[1]!.id);

    // the row key column of a config table keeps its id, so nothing else has to move
    const [tbl] = await adminSql<{ schema_version: string }>(`select schema_version from public.data_tables where id = $1`, [f.tb.id]);
    expect(Number(tbl!.schema_version)).toBe(versionBefore + 1);
  });

  /** Every other place a rename may write: views, user state, settings, access, bindings, invokers, workflow access, module access. */
  const otherRows = async (tableId: string) => ({
    views: await adminSql(`select id, filters, sort, columns, group_by from public.table_views where table_id = $1 order by id`, [tableId]),
    userState: await adminSql(`select user_id, filters, sort, columns, group_by from public.table_user_state where table_id = $1 order by user_id`, [tableId]),
    settings: await adminSql(`select id, settings from public.data_tables where workspace_id = $1 order by id`, [ws]),
    tableAccess: await adminSql(`select id, scopes from public.table_access where workspace_id = $1 order by id`, [ws]),
    moduleAccess: await adminSql(`select module_id, role_key, scopes from public.module_access where workspace_id = $1 order by module_id, role_key`, [ws]),
    bindings: await adminSql(`select id, start_condition, start_checks, start_effects from public.table_workflows where workspace_id = $1 order by id`, [ws]),
    workflowAccess: await adminSql(`select workflow_id, role_key, start_condition from public.workflow_access where workspace_id = $1 order by workflow_id, role_key`, [ws]),
    invokers: await adminSql(`select id, config, input_mapping from public.invokers where workspace_id = $1 order by id`, [ws]),
    jobs: await adminSql(`select id, payload from public.jobs where workspace_id = $1 order by id`, [ws]),
  });

  test('dryRun lists dependents and changes nothing', async () => {
    const f = await fixture();
    const before = {
      cols: await adminSql(`select id, key, physical_name, calc from public.data_columns where table_id = $1 order by id`, [f.tb.id]),
      tbl: await adminSql(`select checks, schema_version from public.data_tables where id = $1`, [f.tb.id]),
      forms: await adminSql(`select id, status, definition from public.form_versions where workspace_id = $1 order by id`, [ws]),
      wfv: await versionsOf(f.wf.workflowId),
      phys: await physicalNames(f.tb.id),
      journal: await adminSql(`select id from public.config_rename_journal where workspace_id = $1 order by id`, [ws]),
      other: await otherRows(f.tb.id),
    };
    const r = await rename(f.amountId, 'qty', true);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dryRun: true, key: 'qty', previousKey: 'amount' });
    const deps = r.body.dependents as string[];
    // kind:key strings only
    for (const d of deps) expect(d).toMatch(/^[a-z_]+:[^\s]+/);
    const kinds = new Set(deps.map((d) => d.split(':')[0]));
    for (const k of ['calc', 'row_check', 'form', 'view', 'report', 'workflow']) expect(kinds).toContain(k);
    expect(deps).toContain('calc:twice');
    expect(deps).toContain(`report:${f.reportKey}`);
    expect(JSON.stringify(deps)).not.toContain('alpha');
    expect(await adminSql(`select id, key, physical_name, calc from public.data_columns where table_id = $1 order by id`, [f.tb.id])).toEqual(before.cols);
    expect(await adminSql(`select checks, schema_version from public.data_tables where id = $1`, [f.tb.id])).toEqual(before.tbl);
    expect(await adminSql(`select id, status, definition from public.form_versions where workspace_id = $1 order by id`, [ws])).toEqual(before.forms);
    expect(await versionsOf(f.wf.workflowId)).toEqual(before.wfv);
    expect(await physicalNames(f.tb.id)).toEqual(before.phys);
    expect(await adminSql(`select id from public.config_rename_journal where workspace_id = $1 order by id`, [ws])).toEqual(before.journal);
    expect(await otherRows(f.tb.id)).toEqual(before.other);
  });

  test('rename to an existing key is 409 duplicate_key', async () => {
    const f = await fixture();
    const r = await rename(f.amountId, 'note');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('duplicate_key');
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
    const same = await rename(f.amountId, 'amount');
    expect([same.status, same.body.code]).toEqual([422, 'validation_failed']);
    expect((await rename(f.amountId, 'Bad Key')).status).toBe(422);
    for (const reserved of ['select', 'ctid', 'id']) {
      const r = await rename(f.amountId, reserved);
      expect([reserved, r.status, r.body.code]).toEqual([reserved, 422, 'validation_failed']);
    }
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('a system column cannot be renamed', async () => {
    const f = await fixture();
    const sys = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'row_no'`, [f.tb.id]))[0]!.id;
    const r = await rename(sys, 'serial');
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('system_column');
  });

  test('the row key column of a config table keeps its id and the exported rowKey follows', async () => {
    const f = await fixture();
    await adminSql(`update public.data_tables set data_role = 'config', row_key_column_id = $2 where id = $1`, [f.tb.id, colId(f.tb, 'label')]);
    const r = await rename(colId(f.tb, 'label'), 'code');
    expect(r.status).toBe(200);
    expect(r.body.dependents).toContain(`row_key:${f.tb.key}`);
    const [row] = await adminSql<{ row_key_column_id: string }>(`select row_key_column_id from public.data_tables where id = $1`, [f.tb.id]);
    expect(row!.row_key_column_id).toBe(colId(f.tb, 'label'));
    const model = await t.app.get(ConfigExportService).exportModel(ctx);
    const exported = Object.values(model.tables).find((b) => b.table.columns.some((c) => c.key === 'code'));
    expect(exported?.table.rowKey).toBe('code');
  });

  test('related views of other tables follow a rename of a column they filter on', async () => {
    const f = await fixture();
    const docs = await makeTable(ws, 'alice', `rn_docs_${n}`, [colReq('text', { key: 'kind' }), colReq('number', { key: 'score' }), colReq('link', { key: 'owner', linkTableId: f.tb.id })]);
    const related = { key: 'docs', label: 'Docs', source: { kind: 'link', linkColumnId: colId(docs, 'owner') }, columns: [colId(docs, 'kind')], filters: [{ column: 'score', op: 'gt', value: 0 }], placements: ['tab'] };
    expect((await as('alice').patch(`/v1/tables/${f.tb.id}`).send({ settings: { relatedViews: [related] } })).status).toBe(200);
    const r = await rename(colId(docs, 'score'), 'points');
    expect(r.status).toBe(200);
    const [s] = await adminSql<{ settings: { relatedViews: { filters: { column: string }[] }[] } }>(`select settings from public.data_tables where id = $1`, [f.tb.id]);
    expect(s!.settings.relatedViews[0]!.filters[0]!.column).toBe('points');
  });

  test('a draft beside a published version that needs the change: a dry run reports it as a blocker, the real rename is 409 and nothing moves', async () => {
    const f = await fixture();
    // a draft on top of the published version
    expect((await as('alice').post(`/v1/workflows/${f.wf.workflowId}/draft`)).status).toBe(200);
    const before = await versionsOf(f.wf.workflowId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.status).toBe(200);
    expect(dry.body.blockers).toEqual([`workflow:${(await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [f.wf.workflowId]))[0]!.key}`]);
    expect(dry.body.dependents).toContain('calc:twice');
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.code, r.body.details?.reason]).toEqual([409, 'conflict', 'draft_in_progress']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
    expect(await physicalNames(f.tb.id)).toContain('amount');
    expect(await versionsOf(f.wf.workflowId)).toEqual(before);
  });

  test('a draft-only bound workflow (never published) is rewritten in place, no new version', async () => {
    const f = await fixture();
    const made = await as('alice').post(`/v1/tables/${f.tb.id}/workflows`).send({ workflowKey: `draftwf_${n}`, workflowName: 'Draft wf', statusColumn: { key: `dstage_${n}`, label: 'DStage' }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(made.status).toBeLessThan(300);
    const wfId = (made.body as { workflowId: string }).workflowId;
    const ver = (await adminSql<{ id: string; status: string }>(`select id, status from public.workflow_versions where workflow_id = $1`, [wfId]));
    expect(ver.map((v) => v.status)).toEqual(['draft']);
    const stRows = await adminSql<{ id: string; key: string }>(`select id, key from public.states where version_id = $1`, [ver[0]!.id]);
    expect(stRows.length).toBe(2);
    const st = [stRows.find((x) => x.key === 'start') ?? stRows[0]!, stRows.find((x) => x.key !== 'start') ?? stRows[1]!];
    await adminSql(
      `insert into public.transitions (workspace_id, version_id, key, name, from_state_id, to_state_id, mappings, condition) select $1, $2, 'mv', 'mv', $3, $4, $5::jsonb, $6::jsonb`,
      [ws, ver[0]!.id, st[0]!.id, st[1]!.id, JSON.stringify({ amount: { column: 'amount' } }), JSON.stringify({ '>': [{ var: 'row.amount' }, 0] })],
    );
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : r.body.code]).toEqual([200, '']);
    expect(r.body.dependents).toContain(`workflow:draftwf_${n}`);
    expect((await adminSql<{ id: string; status: string }>(`select id, status from public.workflow_versions where workflow_id = $1`, [wfId])).map((v) => v.status)).toEqual(['draft']);
    const [tr] = await adminSql<{ mappings: unknown; condition: unknown }>(`select mappings, condition from public.transitions where version_id = $1 and key = 'mv'`, [ver[0]!.id]);
    expect(tr!.mappings).toEqual({ amount: { column: 'qty' } });
    expect(tr!.condition).toEqual({ '>': [{ var: 'row.qty' }, 0] });
  });

  test('tenant wall: another workspace\'s column id is 404', async () => {
    const f = await fixture();
    // the same call from inside the workspace reaches the route (a dry run changes nothing)
    expect((await rename(f.amountId, 'qty', true)).status).toBe(200);
    const r = await as('zed').post(`/v1/columns/${f.amountId}/rename`).send({ key: 'qty' });
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('permission refusal: a member without manage_tables is refused, a dryRun is no way around it', async () => {
    const f = await fixture();
    for (const dryRun of [false, true]) {
      const r = await rename(f.amountId, 'qty', dryRun, 'bob');
      expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    }
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('rollback atomicity: a failure in the middle leaves the old key everywhere', async () => {
    const f = await fixture();
    const spy = jest.spyOn(t.app.get(PublishService), 'publishInTx').mockRejectedValueOnce(new Error('boom'));
    const r = await rename(f.amountId, 'qty');
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect((await adminSql<{ key: string; physical_name: string }>(`select key, physical_name from public.data_columns where id = $1`, [f.amountId]))[0]).toEqual({ key: 'amount', physical_name: 'amount' });
    expect(await physicalNames(f.tb.id)).toContain('amount');
    const [calc] = await adminSql<{ calc: { inputs: unknown } }>(`select calc from public.data_columns where table_id = $1 and key = 'twice'`, [f.tb.id]);
    expect(calc!.calc.inputs).toEqual({ base: { column: 'amount' } });
    expect(await defOf(f.draftOnly.versionId)).toContain('"column":"amount"');
    expect((await versionsOf(f.wf.workflowId)).map((x) => x.status)).toEqual(['published']);
    expect((await adminSql(`select 1 from public.form_versions where form_id = $1`, [f.published.formId])).length).toBe(1);
    const got = await as('alice').get(`/v1/tables/${f.tb.id}/rows/${f.rowId}`);
    expect(got.body.row.values).toMatchObject({ amount: 5, twice: 10 });
  });

  // ---- review fixes -------------------------------------------------------------------------------------------------

  /** A second workflow on the table, bound to its own status column, with a mapping on `amount`. */
  async function secondWorkflow(f: Awaited<ReturnType<typeof fixture>>, suffix: string) {
    return makeWorkflow(ws, 'alice', {
      key: `wfb${suffix}_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', inputSchema: qtyIn, mappings: { amount: { column: 'amount' } } }],
      binding: { tableId: f.tb.id, statusColumn: { key: `stageb${suffix}_${n}`, label: 'Stage B' } },
    });
  }
  /** Sets the scopes of a role's access row on a table or module (the row is created when the factories did not). */
  const setScopes = async (kind: 'table' | 'module', w: string, id: string, scopes: unknown) => {
    const tbl = kind === 'table' ? 'table_access' : 'module_access';
    const col = kind === 'table' ? 'table_id' : 'module_id';
    await adminSql(`delete from public.${tbl} where workspace_id = $1 and ${col} = $2 and role_key = 'member'`, [w, id]);
    await adminSql(`insert into public.${tbl} (workspace_id, ${col}, role_key, actions, scopes) values ($1, $2, 'member', '{view}', $3::jsonb)`, [w, id, JSON.stringify(scopes)]);
  };
  const wfKey = async (id: string) => (await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [id]))[0]!.key;

  test('post-commit work is local to one rename: a withDdl retry (55P03) after the first workflow publish runs its work exactly once', async () => {
    const f = await fixture();
    await secondWorkflow(f, 'r');
    const engine = t.app.get(EngineService);
    const real = engine.publishVersionInTx.bind(engine);
    const ran: string[] = [];
    let calls = 0;
    const spy = jest.spyOn(engine, 'publishVersionInTx').mockImplementation(async (tx, c, id) => {
      calls++;
      if (calls === 2) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
      const r = await real(tx, c, id);
      return { post: [...r.post, { name: 'marker', run: async () => void ran.push(id) }] };
    });
    const r = await rename(f.amountId, 'qty');
    spy.mockRestore();
    expect([r.status, r.status === 200 ? '' : r.body.code]).toEqual([200, '']);
    expect(calls).toBe(4);
    // two workflows published in the attempt that committed: one marker each, none from the attempt that rolled back
    expect(ran.length).toBe(2);
    expect(new Set(ran).size).toBe(2);
  });

  test('two renames at once do not take each other\'s post-commit work', async () => {
    const a = await fixture();
    const b = await fixture();
    const engine = t.app.get(EngineService);
    const real = engine.publishVersionInTx.bind(engine);
    const seen: { id: string; published: boolean }[] = [];
    const spy = jest.spyOn(engine, 'publishVersionInTx').mockImplementation(async (tx, c, id) => {
      const r = await real(tx, c, id);
      await new Promise((res) => setTimeout(res, 150));
      // the marker may run only after the commit of the rename that made it: the version must be visible to everyone by then
      return { post: [...r.post, { name: 'marker', run: async () => void seen.push({ id, published: (await adminSql(`select 1 from public.workflow_versions where id = $1 and status = 'published'`, [id])).length === 1 }) }] };
    });
    const [ra, rb] = await Promise.all([rename(a.amountId, 'qty'), rename(b.amountId, 'qty')]);
    spy.mockRestore();
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(seen.length).toBe(2);
    expect(seen.every((x) => x.published)).toBe(true);
  });

  test('a run still open on the old published version: 409 open_runs listing workflow keys; a dry run shows it as a blocker; nothing moves', async () => {
    const f = await fixture();
    await adminSql(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`,
      [ws, f.wf.workflowId, f.wf.versionId],
    );
    const key = await wfKey(f.wf.workflowId);
    const before = await versionsOf(f.wf.workflowId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.status).toBe(200);
    expect(dry.body.blockers).toEqual([`workflow:${key}`]);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.code, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'conflict', 'open_runs', [key]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
    expect(await versionsOf(f.wf.workflowId)).toEqual(before);
    // once the run is over the rename goes through
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workflow_id = $1`, [f.wf.workflowId]);
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
  });

  test('a workflow that pins a republished form is republished too, even when it names no column', async () => {
    const f = await fixture();
    // a workflow with no mapping on the column whose start form is the published form of this table
    const wf = await makeWorkflow(ws, 'alice', {
      key: `formwf_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const draft = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    await adminSql(`update public.workflow_versions set start_form_id = $2 where id = $1`, [draft.id, f.published.formId]);
    expect((await as('alice').post(`/v1/workflow-versions/${draft.id}/publish`)).status).toBe(200);
    const pinned = async () => adminSql<{ id: string; status: string; fv: string | null }>(`select id, status, start_form_version_id fv from public.workflow_versions where workflow_id = $1 order by version`, [wf.workflowId]);
    const oldPin = (await pinned()).at(-1)!.fv;
    expect(oldPin).not.toBeNull();
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : r.body.code]).toEqual([200, '']);
    expect(r.body.dependents).toContain(`workflow:formwf_${n}`);
    const after = await pinned();
    expect(after.map((v) => v.status)).toEqual(['archived', 'archived', 'published']);
    const [form] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [f.published.formId]);
    expect(after.at(-1)!.fv).toBe(form!.published_version_id);
    expect(after.at(-1)!.fv).not.toBe(oldPin);
  });

  test('a run open on a workflow that only pins a republished form blocks the rename (open_runs); the dry run lists it', async () => {
    const f = await fixture();
    const wf = await makeWorkflow(ws, 'alice', {
      key: `pinwf_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const draft = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    await adminSql(`update public.workflow_versions set start_form_id = $2 where id = $1`, [draft.id, f.published.formId]);
    expect((await as('alice').post(`/v1/workflow-versions/${draft.id}/publish`)).status).toBe(200);
    const pub = (await adminSql<{ id: string }>(`select published_version_id id from public.workflows where id = $1`, [wf.workflowId]))[0]!.id;
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, pub]);
    const key = await wfKey(wf.workflowId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.blockers).toEqual([`workflow:${key}`]);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.code, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'conflict', 'open_runs', [key]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('references the first cut missed: invokers, workflow access, module scopes, link traversal in scopes, a status column, bindings of workflows bound elsewhere, effects of unbound workflows', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const cars = await makeTable(jws, 'alice', 'cars', [colReq('number', { key: 'amount' }), colReq('text', { key: 'code', unique: true })]);
    const docs = await makeTable(jws, 'alice', 'docs', [colReq('text', { key: 'title' }), colReq('link', { key: 'car', linkTableId: cars.id })]);
    const amountId = colId(cars, 'amount');
    // the cars workflow (bound), a docs workflow whose start effects update cars, and an unbound workflow whose commit effect updates cars
    const bound = await makeWorkflow(jws, 'alice', {
      key: 'car_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: cars.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const docFlow = await makeWorkflow(jws, 'alice', {
      key: 'doc_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: docs.id, statusColumn: { key: 'dstage', label: 'DStage' }, startEffects: [{ key: 'bump', kind: 'update_row', table: cars.id, target: { lookup: { column: 'code', value: 'c1' } }, values: { amount: 1 } }] as never },
    });
    const loose = await makeWorkflow(jws, 'alice', {
      key: 'loose_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const lv = (await as('alice').post(`/v1/workflows/${loose.workflowId}/draft`)).body as { id: string };
    await adminSql(`update public.transitions set commit_effects = $2::jsonb where version_id = $1 and key = 'go'`, [lv.id, JSON.stringify([{ key: 'set', kind: 'update_row', table: cars.id, target: { lookup: { column: 'code', value: 'c1' } }, values: { amount: 2 } }])]);
    expect((await as('alice').post(`/v1/workflow-versions/${lv.id}/publish`)).status).toBe(200);

    const scope = (v: string) => ({ view: { '==': [{ var: v }, 5] } });
    await setScopes('table', jws, docs.id, scope('row.car.amount'));
    await setScopes('table', jws, cars.id, scope('row.amount'));
    await setScopes('module', jws, cars.moduleId, scope('row.amount'));
    await adminSql(`delete from public.workflow_access where workspace_id = $1 and workflow_id = $2 and role_key = 'member'`, [jws, bound.workflowId]);
    await adminSql(`insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start, start_condition) values ($1, $2, 'member', true, $3::jsonb)`, [jws, bound.workflowId, JSON.stringify({ '>': [{ var: 'row.amount' }, 0] })]);
    await adminSql(`update public.table_workflows set start_condition = $3::jsonb where workspace_id = $1 and workflow_id = $2`, [jws, bound.workflowId, JSON.stringify({ '>': [{ var: 'row.amount' }, 1] })]);
    await adminSql(
      `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, input_mapping, table_id, key) values ($1, $2, 'row_updated', 'start', $3::jsonb, $4::jsonb, $5, 'on_amount')`,
      [jws, bound.workflowId, JSON.stringify({ columns: ['amount'], condition: { '>': [{ var: 'payload.row.amount' }, 3] } }), JSON.stringify({ amt: '$.payload.row.amount' }), cars.id],
    );

    const dry = await as('alice').post(`/v1/columns/${amountId}/rename`).send({ key: 'qty', dryRun: true });
    expect(dry.status).toBe(200);
    for (const d of ['invoker:on_amount', 'workflow_access:car_flow.member', 'module_access:member', 'access_scope:member', 'access_scope:docs.member', 'binding:doc_flow', 'workflow:loose_flow', 'binding:car_flow']) {
      expect(dry.body.dependents).toContain(d);
    }
    const r = await as('alice').post(`/v1/columns/${amountId}/rename`).send({ key: 'qty' });
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);

    const one = async (q: string, p: unknown[]) => (await adminSql<{ v: unknown }>(q, p))[0]!.v;
    expect(JSON.stringify(await one(`select scopes v from public.table_access where table_id = $1 and role_key = 'member'`, [docs.id]))).toContain('row.car.qty');
    expect(JSON.stringify(await one(`select scopes v from public.table_access where table_id = $1 and role_key = 'member'`, [cars.id]))).toContain('row.qty');
    expect(JSON.stringify(await one(`select scopes v from public.module_access where module_id = $1 and role_key = 'member'`, [cars.moduleId]))).toContain('row.qty');
    expect(await one(`select start_condition v from public.workflow_access where workflow_id = $1 and role_key = 'member'`, [bound.workflowId])).toEqual({ '>': [{ var: 'row.qty' }, 0] });
    expect(await one(`select start_condition v from public.table_workflows where workflow_id = $1`, [bound.workflowId])).toEqual({ '>': [{ var: 'row.qty' }, 1] });
    const [inv] = await adminSql<{ config: unknown; input_mapping: unknown }>(`select config, input_mapping from public.invokers where key = 'on_amount' and workspace_id = $1`, [jws]);
    expect(inv).toEqual({ config: { columns: ['qty'], condition: { '>': [{ var: 'payload.row.qty' }, 3] } }, input_mapping: { amt: '$.payload.row.qty' } });
    // a workflow bound to ANOTHER table whose start effects write to the renamed one, and an unbound one with a commit effect
    expect(await one(`select start_effects v from public.table_workflows where workflow_id = $1`, [docFlow.workflowId])).toMatchObject([{ values: { qty: 1 } }]);
    const looseNow = await adminSql<{ ce: unknown; status: string }>(`select t.commit_effects ce, v.status from public.transitions t join public.workflow_versions v on v.id = t.version_id where v.workflow_id = $1 and t.key = 'go' order by v.version`, [loose.workflowId]);
    expect(looseNow.map((x) => x.status)).toEqual(['archived', 'archived', 'published']);
    expect(looseNow.at(-1)!.ce).toMatchObject([{ values: { qty: 2 } }]);
    expect(looseNow[1]!.ce).toMatchObject([{ values: { amount: 2 } }]);
  });

  test('module scopes shared with another table of the module that has the same key: 409, nothing moves', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const a = await makeTable(jws, 'alice', 'alpha', [colReq('number', { key: 'amount' })]);
    await makeTable(jws, 'alice', 'beta', [colReq('number', { key: 'amount' })], { moduleId: a.moduleId });
    await setScopes('module', jws, a.moduleId, { view: { '==': [{ var: 'row.amount' }, 5] } });
    const id = colId(a, 'amount');
    const dry = await as('alice').post(`/v1/columns/${id}/rename`).send({ key: 'qty', dryRun: true });
    expect(dry.body.blockers).toEqual(['module_access:member']);
    const r = await as('alice').post(`/v1/columns/${id}/rename`).send({ key: 'qty' });
    expect([r.status, r.body.code, r.body.details?.reason]).toEqual([409, 'conflict', 'module_scope_shared']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [id]))[0]!.key).toBe('amount');
  });

  test('a status column cannot be renamed (row._status.<key> would dangle): 422 status_column', async () => {
    const f = await fixture();
    const stageId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = $2`, [f.tb.id, `stage_${n}`]))[0]!.id;
    const r = await rename(stageId, 'phase');
    expect([r.status, r.body.code]).toEqual([422, 'status_column']);
  });

  test('a queued calc_recompute job for the column blocks the rename (409); the dry run lists it', async () => {
    const f = await fixture();
    await adminSql(
      `insert into public.jobs (workspace_id, kind, queue, status, idempotency_key, payload) values ($1, 'calc_recompute', 'wb_calc', 'pending', $2, $3::jsonb)`,
      [ws, `rn-${n}-${Date.now()}`, JSON.stringify({ tableId: f.tb.id, columnKey: 'amount', fromDate: null, ruleKey: null, versionNo: null, calcHash: null, afterId: null })],
    );
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.blockers).toEqual(['calc_recompute:amount']);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.code, r.body.details?.reason]).toEqual([409, 'conflict', 'recompute_queued']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('permission: renaming a column that forms or workflows use needs the rights their publishes need', async () => {
    const f = await fixture();
    await adminSql(`update public.workspace_members set role_keys = '{}' where false`).catch(() => undefined);
    await grantPermissionRole(ws, 'bob', 'table_only', ['manage_tables']);
    const dry = await rename(f.amountId, 'qty', true, 'bob');
    expect([dry.status, dry.body.code, dry.body.details?.permission]).toEqual([403, 'missing_permission', 'manage_forms']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
    await grantPermissionRole(ws, 'bob', 'table_forms', ['manage_tables', 'manage_forms']);
    const next = await rename(f.amountId, 'qty', false, 'bob');
    expect([next.status, next.body.code, next.body.details?.permission]).toEqual([403, 'missing_permission', 'design_workflows']);
    await grantPermissionRole(ws, 'bob', 'table_all', ['manage_tables', 'manage_forms', 'design_workflows', 'publish_workflows']);
    expect((await rename(f.amountId, 'qty', false, 'bob')).status).toBe(200);
  });

  test('a state assignee rule on the column follows in a bound published workflow (new version)', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const tb = await makeTable(jws, 'alice', 'jobs', [colReq('member', { key: 'lead' })]);
    const wf = await makeWorkflow(jws, 'alice', {
      key: 'job_flow',
      states: [{ key: 'start', name: 'Start', kind: 'initial', assigneeRule: { kind: 'column', columnKey: 'lead', onEmpty: { kind: 'unassigned' } } } as never, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tb.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const r = await as('alice').post(`/v1/columns/${colId(tb, 'lead')}/rename`).send({ key: 'owner' });
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    const rows = await adminSql<{ s: string; rule: { columnKey?: string } | null }>(`select v.status s, st.assignee_rule rule from public.states st join public.workflow_versions v on v.id = st.version_id where v.workflow_id = $1 and st.key = 'start' order by v.version`, [wf.workflowId]);
    expect(rows.map((x) => [x.s, x.rule?.columnKey])).toEqual([['archived', 'lead'], ['published', 'owner']]);
  });

  test('the journal numbers entries per workspace: two concurrent recordRename calls get distinct, increasing seq starting at 1', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const jctx: TenantContext = { ...ctx, workspaceId: jws, requestId: 'req-journal-seq' };
    // an explicit barrier: the first transaction holds the workspace's number until the second one is seen waiting for it
    let release!: () => void;
    const released = new Promise<void>((res) => (release = res));
    let holding!: () => void;
    const hasNumber = new Promise<void>((res) => (holding = res));
    const first = db.withTenant(jctx, async (tx) => {
      await recordRename(tx, jws, { kind: 'table', from: 'aa', to: 'ab' });
      holding();
      await released;
    });
    await hasNumber;
    const second = db.withTenant(jctx, (tx) => recordRename(tx, jws, { kind: 'table', from: 'ba', to: 'bb' }));
    await waitForLockWaiter();
    release();
    await Promise.all([first, second]);
    const rows = await adminSql<{ seq: string; from_key: string }>(`select seq, from_key from public.config_rename_journal where workspace_id = $1 order by seq`, [jws]);
    expect(rows.map((r) => [Number(r.seq), r.from_key])).toEqual([[1, 'aa'], [2, 'ba']]);
    expect((await db.withTenantRead(jctx, (tx) => journalSince(tx, jws))).map((e) => e.from)).toEqual(['aa', 'ba']);
  });

  test('UI renames of columns and workflow states land in the journal and in exported renames.yaml in order', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const jctx: TenantContext = { ...ctx, workspaceId: jws, requestId: 'req-col-rename-journal' };
    const tb = await makeTable(jws, 'alice', 'fleet', [colReq('text', { key: 'plate' }), colReq('text', { key: 'colour' })]);
    const wf = await makeWorkflow(jws, 'alice', {
      key: 'intake',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'review', name: 'Review', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
    });
    const draft = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    const stateId = (await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'review'`, [draft.id]))[0]!.id;
    const colourId = tb.columns.find((c) => c.key === 'colour')!.id;
    const plateId = tb.columns.find((c) => c.key === 'plate')!.id;
    expect((await as('alice').post(`/v1/columns/${colourId}/rename`).send({ key: 'paint' })).status).toBe(200);
    expect((await as('alice').post(`/v1/states/${stateId}/rename`).send({ key: 'checking' })).status).toBe(200);
    expect((await as('alice').post(`/v1/columns/${plateId}/rename`).send({ key: 'reg_no' })).status).toBe(200);
    // a dry run records nothing
    expect((await as('alice').post(`/v1/columns/${colourId}/rename`).send({ key: 'shade', dryRun: true })).status).toBe(200);

    // the state rename was made in a draft: it is pending, invisible to the exporter, until that draft is published
    const pending = () => adminSql<{ from_key: string }>(`select from_key from public.config_rename_journal where workspace_id = $1 and draft_version_id = $2 order by seq`, [jws, draft.id]);
    expect((await pending()).map((x) => x.from_key)).toEqual(['intake.review']);
    expect(await db.withTenantRead(jctx, (tx) => journalSince(tx, jws))).toEqual([
      { kind: 'column', from: 'fleet.colour', to: 'fleet.paint' },
      { kind: 'column', from: 'fleet.plate', to: 'fleet.reg_no' },
    ]);
    // a state that only ever existed in the draft is not journalled at all, pending or not
    await adminSql(`insert into public.states (workspace_id, version_id, key, name, kind) select workspace_id, version_id, 'scratch', 'Scratch', 'normal' from public.states where id = $1`, [stateId]);
    const scratchId = (await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'scratch'`, [draft.id]))[0]!.id;
    expect((await as('alice').post(`/v1/states/${scratchId}/rename`).send({ key: 'scratch2' })).status).toBe(200);
    expect((await pending()).map((x) => x.from_key)).toEqual(['intake.review']);
    await adminSql(`delete from public.states where id = $1`, [scratchId]);
    const pub = await as('alice').post(`/v1/workflow-versions/${draft.id}/publish`);
    expect([pub.status, pub.status === 200 ? '' : JSON.stringify(pub.body)]).toEqual([200, '']);
    expect(await pending()).toEqual([]);

    const entries = await db.withTenantRead(jctx, (tx) => journalSince(tx, jws));
    expect(entries).toEqual([
      { kind: 'column', from: 'fleet.colour', to: 'fleet.paint' },
      { kind: 'state', from: 'intake.review', to: 'intake.checking' },
      { kind: 'column', from: 'fleet.plate', to: 'fleet.reg_no' },
    ]);
    const model = await t.app.get(ConfigExportService).exportModel(jctx);
    expect(model.renames).toEqual(entries);
    const files = await t.app.get(ConfigExportService).exportFiles(jctx);
    const text = files.get('workspace/renames.yaml') ?? '';
    const at = (s: string) => text.indexOf(s);
    expect(at('fleet.colour')).toBeGreaterThan(-1);
    expect(at('fleet.colour')).toBeLessThan(at('intake.review'));
    expect(at('intake.review')).toBeLessThan(at('fleet.plate'));
  });
  // ---- review R339CN ----

  const textForm = (col: string) =>
    ({
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: sections([
        { key: 'f_a', type: 'text', column: 'label', prefill: `row.${col}`, visible_if: { '!=': [{ var: `row.${col}` }, null] } },
        { key: 'f_b', type: 'number', column: col, required_if: { '>': [{ var: `row.${col}` }, 0] }, read_only_if: { '==': [{ var: `row.${col}` }, 1] } },
      ]),
      actions: [],
    }) as never;

  test('form text refs follow: prefill and visible_if/required_if/read_only_if in a published form (new version) and in a draft (in place)', async () => {
    const f = await fixture();
    const pub = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: textForm('amount') });
    const dr = await makeForm(ws, { tableId: f.tb.id, definition: textForm('amount') });
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    const [form] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [pub.formId]);
    const live = JSON.parse(await defOf(form!.published_version_id));
    const f0 = live.sections[0].fields;
    expect([f0[0].prefill, f0[0].visible_if, f0[1].required_if, f0[1].read_only_if, f0[1].column]).toEqual([
      'row.qty', { '!=': [{ var: 'row.qty' }, null] }, { '>': [{ var: 'row.qty' }, 0] }, { '==': [{ var: 'row.qty' }, 1] }, 'qty',
    ]);
    const draftText = await defOf(dr.versionId);
    expect(draftText).toContain('row.qty');
    expect(draftText).not.toContain('row.amount');
    // the old published version is frozen as it was
    expect(await defOf(pub.versionId)).toContain('row.amount');
  });

  test('a form publish that races the rename is not lost: the rename waits for the form lock and rewrites what the publish left', async () => {
    const f = await fixture();
    const form = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: formDef('amount') });
    const held = await adminClient();
    try {
      await held.query('begin');
      await held.query(`select 1 from public.forms where id = $1 for update`, [form.formId]);
      let done = false;
      const p = rename(f.amountId, 'qty').then((r) => ((done = true), r));
      await new Promise((res) => setTimeout(res, 1200));
      // the rename is waiting on the form: it has not planned from a stale read
      expect(done).toBe(false);
      // meanwhile a normal publish lands: version 2 adds a column
      const v2 = (await held.query(
        `insert into public.form_versions (workspace_id, form_id, version, status, definition, published_at) values ($1, $2, 2, 'published', $3::jsonb, now()) returning id`,
        [ws, form.formId, JSON.stringify(formDef('amount', 'note'))],
      )).rows[0].id as string;
      await held.query(`update public.form_versions set status = 'archived' where id = $1`, [form.versionId]);
      await held.query(`update public.forms set published_version_id = $2 where id = $1`, [form.formId, v2]);
      await held.query('commit');
      const r = await p;
      expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    } finally {
      await held.query('rollback').catch(() => undefined);
      held.release();
    }
    const [now] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [form.formId]);
    const def = await defOf(now!.published_version_id);
    expect(def).toContain('"note"');
    expect(def).toContain('"qty"');
    expect(def).not.toContain('"amount"');
    expect((await adminSql<{ status: string }>(`select status from public.form_versions where form_id = $1 order by version`, [form.formId])).map((x) => x.status)).toEqual(['archived', 'archived', 'published']);
  });

  test('a dry run names personal views by id and Inflow syncs by key, never by the free text of their name; a non-owner sees no one else\'s text', async () => {
    const f = await fixture();
    await grantPermissionRole(ws, 'bob', 'renamer', ['manage_tables', 'manage_forms', 'design_workflows', 'publish_workflows']);
    const secret = 'zz-private-name-1';
    const pv = await as('alice').post(`/v1/tables/${f.tb.id}/views`).send({
      name: secret, scope: 'personal', filters: [{ column: 'amount', op: 'gt', value: 1 }], sorts: [{ column: 'amount', dir: 'asc' }], search: null, columns: [{ key: 'amount', position: 0 }],
    });
    expect([pv.status, pv.status === 201 ? '' : JSON.stringify(pv.body)]).toEqual([201, '']);
    const conn = await makeConnection(ws, { connectorKey: 'rest', name: 'Fictional feed', config: { baseUrl: 'https://feed.example.test', auth: 'none' } });
    const sync = await makeSync(f.tb.id, conn.id, { name: `${secret}-sync`, mapping: [{ columnId: f.amountId, source: '$.amount' }] as never });
    await adminSql(`update public.inflow_syncs set key = 'feed_sync' where id = $1`, [sync.id]);
    const dry = await rename(f.amountId, 'qty', true, 'bob');
    expect(dry.status).toBe(200);
    const deps = dry.body.dependents as string[];
    expect(JSON.stringify(dry.body)).not.toContain(secret);
    expect(deps).toContain(`personal_view:${(pv.body as { id: string }).id}`);
    expect(deps).toContain('inflow:feed_sync');
  });

  describe('calculated readers in flight block the rename (recompute_queued)', () => {
    const job = (kind: string, status: string, payload: unknown) =>
      adminSql(`insert into public.jobs (workspace_id, kind, queue, status, idempotency_key, payload) values ($1, $2, 'wb_calc', $3, $4, $5::jsonb)`, [ws, kind, status, `rn-${n}-${Math.random()}`, JSON.stringify(payload)]);
    const blocked = async (f: Awaited<ReturnType<typeof fixture>>) => {
      const dry = await rename(f.amountId, 'qty', true);
      expect(dry.status).toBe(200);
      expect((dry.body.blockers as string[]).length).toBeGreaterThan(0);
      const r = await rename(f.amountId, 'qty');
      expect([r.status, r.body.code, r.body.details?.reason]).toEqual([409, 'conflict', 'recompute_queued']);
      expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
    };
    test('a reader whose calc_status is computing', async () => {
      const f = await fixture();
      await adminSql(`update public.data_columns set calc_status = 'computing' where table_id = $1 and key = 'twice'`, [f.tb.id]);
      await blocked(f);
      await adminSql(`update public.data_columns set calc_status = 'ready' where table_id = $1 and key = 'twice'`, [f.tb.id]);
      expect((await rename(f.amountId, 'qty')).status).toBe(200);
    });
    test('a pending recompute of a reader, a pending backfill of a reader, a failed job that will retry', async () => {
      for (const make of [
        (f: Awaited<ReturnType<typeof fixture>>) => job('calc_recompute', 'pending', { tableId: f.tb.id, columnKey: 'twice' }),
        (f: Awaited<ReturnType<typeof fixture>>) => job('calc_backfill', 'pending', { tableId: f.tb.id, columnId: colId(f.tb, 'twice') }),
        (f: Awaited<ReturnType<typeof fixture>>) => job('calc_recompute', 'failed', { tableId: f.tb.id, columnKey: 'twice' }),
      ]) {
        const f = await fixture();
        await make(f);
        await blocked(f);
      }
    });
    test('finished and dead jobs, and jobs for another table, do not block', async () => {
      const f = await fixture();
      await job('calc_recompute', 'done', { tableId: f.tb.id, columnKey: 'twice' });
      await job('calc_recompute', 'dead', { tableId: f.tb.id, columnKey: 'twice' });
      await job('calc_recompute', 'pending', { tableId: '00000000-0000-4000-8000-000000000001', columnKey: 'twice' });
      expect((await rename(f.amountId, 'qty')).status).toBe(200);
    });
  });

  test('republishing a workflow that carries a ledger effect needs ledger_post: a caller without it is 403 and nothing moves', async () => {
    const f = await fixture();
    for (const [k, l] of [['cust', 'Cust'], ['shop', 'Shop']]) await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,$2,$3) on conflict do nothing`, [ws, k, l]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available') on conflict do nothing`, [ws]);
    const effect = { key: 'p', kind: 'ledger_post', table: '', condition: { '>': [{ var: 'row.amount' }, 0] }, ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] } };
    const wf = await makeWorkflow(ws, 'alice', {
      key: `ledgerwf_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', commitEffects: [effect] as never }],
      binding: { tableId: f.tb.id, statusColumn: { key: `stagel_${n}`, label: 'Stage L' } },
    });
    await grantPermissionRole(ws, 'bob', 'no_ledger', ['manage_tables', 'manage_forms', 'design_workflows', 'publish_workflows']);
    const before = await versionsOf(wf.workflowId);
    const r = await rename(f.amountId, 'qty', false, 'bob');
    expect([r.status, r.body.code, r.body.details?.permission]).toEqual([403, 'missing_permission', 'ledger_post']);
    expect(await versionsOf(wf.workflowId)).toEqual(before);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('a draft version that is deleted takes its pending journal entries with it (FK cascade); they never reach the export or the chain check', async () => {
    const jws = (await makeWorkspace('alice')).id;
    const jctx: TenantContext = { ...ctx, workspaceId: jws, requestId: 'req-col-rename-discard' };
    const wf = await makeWorkflow(jws, 'alice', {
      key: 'intake',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'review', name: 'Review', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
    });
    const draft = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    const stateId = (await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'review'`, [draft.id]))[0]!.id;
    expect((await as('alice').post(`/v1/states/${stateId}/rename`).send({ key: 'checking' })).status).toBe(200);
    const pending = () => adminSql<{ to_key: string }>(`select to_key from public.config_rename_journal where workspace_id = $1 and draft_version_id is not null`, [jws]);
    expect((await pending()).map((x) => x.to_key)).toEqual(['intake.checking']);
    await adminSql(`delete from public.workflow_versions where id = $1`, [draft.id]);
    expect(await pending()).toEqual([]);
    expect(await adminSql(`select 1 from public.config_rename_journal where workspace_id = $1`, [jws])).toEqual([]);
    expect(await db.withTenantRead(jctx, (tx) => journalSince(tx, jws))).toEqual([]);
    expect((await t.app.get(ConfigExportService).exportModel(jctx)).renames).toEqual([]);
    // the chain check does not see the discarded entry: renaming the same state again in a fresh draft records exactly one entry
    const again = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    const sid = (await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'review'`, [again.id]))[0]!.id;
    expect((await as('alice').post(`/v1/states/${sid}/rename`).send({ key: 'looking' })).status).toBe(200);
    expect((await adminSql<{ from_key: string; to_key: string }>(`select from_key, to_key from public.config_rename_journal where workspace_id = $1`, [jws])).map((x) => [x.from_key, x.to_key])).toEqual([['intake.review', 'intake.looking']]);
  });

  // ---- review R339CN, second round ----

  test('a computed field\'s rules.expression and a display field\'s rules.text follow (new version for the published form, in place for the draft)', async () => {
    const f = await fixture();
    const def = (col: string) =>
      ({
        schema_version: 3,
        settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
        sections: sections([
          { key: 'f_n', type: 'number', column: 'amount' },
          { key: 'total', type: 'computed', rules: { expression: { '*': [{ var: `row.${col}` }, 2] } } },
          { key: 'info', type: 'display', rules: { text: `Amount {{row.${col}}} units` } },
        ]),
        actions: [],
      }) as never;
    const pub = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: def('amount') });
    const dr = await makeForm(ws, { tableId: f.tb.id, definition: def('amount') });
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    const [form] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [pub.formId]);
    const live = JSON.parse(await defOf(form!.published_version_id)).sections[0].fields;
    expect([live[1].rules.expression, live[2].rules.text]).toEqual([{ '*': [{ var: 'row.qty' }, 2] }, 'Amount {{row.qty}} units']);
    const draft = JSON.parse(await defOf(dr.versionId)).sections[0].fields;
    expect([draft[1].rules.expression, draft[2].rules.text]).toEqual([{ '*': [{ var: 'row.qty' }, 2] }, 'Amount {{row.qty}} units']);
    expect(await defOf(pub.versionId)).toContain('row.amount');
  });

  test('workflow locks are taken in the publish order (a version row, then its workflow): a publish holding the draft and then asking for the workflow does not deadlock with the rename', async () => {
    const f = await fixture();
    const draft = (await as('alice').post(`/v1/workflows/${f.wf.workflowId}/draft`)).body as { id: string };
    const held = await adminClient();
    let p: Promise<{ status: number; body: { code?: string } }> | undefined;
    try {
      await held.query('begin');
      await held.query(`select 1 from public.workflow_versions where id = $1 for update`, [draft.id]);
      p = Promise.resolve(rename(f.amountId, 'qty')) as never; // supertest is lazy: resolving it is what sends the request
      await waitForLockWaiter('%workflow_versions%');
      // the publish's next lock; the rename must not be holding it while it waits for the version
      const got = await Promise.race([held.query(`select 1 from public.workflows where id = $1 for update`, [f.wf.workflowId]).then(() => 'locked'), new Promise((res) => setTimeout(() => res('stuck'), 8000))]);
      expect(got).toBe('locked');
      await held.query('commit');
    } finally {
      await held.query('rollback').catch(() => undefined);
      held.release();
    }
    const r = (await (p as unknown as Promise<{ status: number; body: { code?: string } }>));
    // the draft is somebody's work, so the rename is refused for it, not failed
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
  });

  test('a deadlock (40P01) in a DDL transaction is retried like a lock timeout', async () => {
    const f = await fixture();
    const engine = t.app.get(EngineService);
    const real = engine.versionsWithOpenRuns.bind(engine);
    let calls = 0;
    const spy = jest.spyOn(engine, 'versionsWithOpenRuns').mockImplementation(async (tx, w) => {
      if (++calls === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01', severity: 'ERROR' });
      return real(tx, w);
    });
    const r = await rename(f.amountId, 'qty');
    spy.mockRestore();
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    expect(calls).toBeGreaterThan(1);
  });

  test('the settings lock is narrow: a rename of `day` does not wait on another table whose birthdayRule only has "birthday" in its name', async () => {
    const a = await makeTable(ws, 'alice', `dayt_${++n}`, [colReq('number', { key: 'day' })]);
    const b = await makeTable(ws, 'alice', `bdayt_${n}`, [colReq('text', { key: 'dob' })]);
    await adminSql(`update public.data_tables set settings = $2::jsonb where id = $1`, [b.id, JSON.stringify({ birthdayRule: { dobColumn: 'dob' } })]);
    const held = await adminClient();
    try {
      await held.query('begin');
      await held.query(`select 1 from public.data_tables where id = $1 for update`, [b.id]);
      const r = await Promise.race([rename(colId(a, 'day'), 'dayno'), new Promise<null>((res) => setTimeout(() => res(null), 15000))]);
      expect(r === null ? null : r.status).toBe(200);
    } finally {
      await held.query('rollback').catch(() => undefined);
      held.release();
    }
  });

  test('a form with a draft and a published version: the replacement goes below the draft, so publishing the draft and then drafting again keeps the draft\'s changes', async () => {
    const f = await fixture();
    const form = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: formDef('amount') });
    const d = (await adminSql<{ id: string }>(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 2, 'draft', $3::jsonb) returning id`, [ws, form.formId, JSON.stringify(formDef('amount', 'note'))]))[0]!.id;
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
    const vs = () => adminSql<{ id: string; version: number; status: string }>(`select id, version, status from public.form_versions where form_id = $1 order by version`, [form.formId]);
    const after = await vs();
    expect(after.map((v) => [v.version, v.status])).toEqual([[1, 'archived'], [2, 'published'], [3, 'draft']]);
    expect(after[2]!.id).toBe(d);
    // publish the draft, then draft again: the new draft starts from what was just published (the user's changes), not from the replacement
    expect((await as('alice').post(`/v1/form-versions/${d}/publish`)).status).toBe(200);
    const next = await as('alice').post(`/v1/forms/${form.formId}/draft`);
    expect(next.status).toBe(200);
    const text = JSON.stringify(next.body);
    expect(text).toContain('"note"');
    expect(text).toContain('"qty"');
    expect((await vs()).map((v) => [v.version, v.status])).toEqual([[1, 'archived'], [2, 'archived'], [3, 'published'], [4, 'draft']]);
  });

  test('an open run on an ARCHIVED workflow version that pins a form version being replaced blocks the rename (open_runs); the dry run lists it', async () => {
    const f = await fixture();
    const wf = await makeWorkflow(ws, 'alice', {
      key: `archpin_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const draft = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    await adminSql(`update public.workflow_versions set start_form_id = $2 where id = $1`, [draft.id, f.published.formId]);
    expect((await as('alice').post(`/v1/workflow-versions/${draft.id}/publish`)).status).toBe(200);
    const pinning = (await adminSql<{ id: string }>(`select published_version_id id from public.workflows where id = $1`, [wf.workflowId]))[0]!.id;
    // a later version without the pin replaces it, so the pinning one is archived
    const d2 = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    await adminSql(`update public.workflow_versions set start_form_id = null, start_form_version_id = null where id = $1`, [d2.id]);
    expect((await as('alice').post(`/v1/workflow-versions/${d2.id}/publish`)).status).toBe(200);
    expect((await adminSql<{ status: string }>(`select status from public.workflow_versions where id = $1`, [pinning]))[0]!.status).toBe('archived');
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, pinning]);
    const key = await wfKey(wf.workflowId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.blockers).toEqual([`workflow:${key}`]);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'open_runs', [key]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('a dry run predicts the 422 of a published form that does not pass the publish checks, and changes nothing', async () => {
    const f = await fixture();
    // a text field on a number column is a publish problem; makeForm writes it past the checks
    const body = { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: sections([{ key: 'f_x', type: 'text', column: 'amount' }]), actions: [] };
    await makeForm(ws, { tableId: f.tb.id, publish: true, definition: body as never });
    const dry = await rename(f.amountId, 'qty', true);
    expect([dry.status, dry.body.code]).toEqual([422, 'invalid_definition']);
    const real = await rename(f.amountId, 'qty');
    expect([real.status, real.body.code]).toEqual([422, 'invalid_definition']);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('a dry run predicts the 403 for a ledger effect: a caller without ledger_post is refused on the dry run too', async () => {
    const f = await fixture();
    for (const [k, l] of [['cust', 'Cust'], ['shop', 'Shop']]) await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,$2,$3) on conflict do nothing`, [ws, k, l]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available') on conflict do nothing`, [ws]);
    const effect = { key: 'p', kind: 'ledger_post', table: '', condition: { '>': [{ var: 'row.amount' }, 0] }, ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] } };
    await makeWorkflow(ws, 'alice', {
      key: `ledgerdry_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', commitEffects: [effect] as never }],
      binding: { tableId: f.tb.id, statusColumn: { key: `stagedry_${n}`, label: 'Stage D' } },
    });
    await grantPermissionRole(ws, 'bob', 'no_ledger_dry', ['manage_tables', 'manage_forms', 'design_workflows', 'publish_workflows']);
    const dry = await rename(f.amountId, 'qty', true, 'bob');
    expect([dry.status, dry.body.code, dry.body.details?.permission]).toEqual([403, 'missing_permission', 'ledger_post']);
  });
  test('an open run on a workflow version that pins an OLDER, archived form version that names the column blocks the rename; the dry run lists it', async () => {
    const f = await fixture();
    const form = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: formDef('amount') });
    const wf = await makeWorkflow(ws, 'alice', {
      key: `oldpin_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const publishWf = async (): Promise<string> => {
      const d = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
      await adminSql(`update public.workflow_versions set start_form_id = $2 where id = $1`, [d.id, form.formId]);
      expect((await as('alice').post(`/v1/workflow-versions/${d.id}/publish`)).status).toBe(200);
      return d.id;
    };
    // F v1 / W v1 with an open run, then F v2 and W v2 published: F v1 and W v1 are archived
    const w1 = await publishWf();
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, w1]);
    const d2 = (await adminSql<{ id: string }>(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 2, 'draft', $3::jsonb) returning id`, [ws, form.formId, JSON.stringify(formDef('amount', 'note'))]))[0]!.id;
    expect((await as('alice').post(`/v1/form-versions/${d2}/publish`)).status).toBe(200);
    await publishWf();
    expect((await adminSql<{ status: string }>(`select status from public.form_versions where id = $1`, [form.versionId]))[0]!.status).toBe('archived');
    expect((await adminSql<{ status: string }>(`select status from public.workflow_versions where id = $1`, [w1]))[0]!.status).toBe('archived');
    const key = await wfKey(wf.workflowId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.blockers).toEqual([`workflow:${key}`]);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'open_runs', [key]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('a function binding on another table with a column of the same name is not rewritten (draft form; the dry run lists the form only for its own column)', async () => {
    const f = await fixture();
    const fn = (bindings: unknown[]) => ({ functionId: 'f', versionId: null, bindings });
    const def = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: sections([{ key: 'calc', type: 'computed', rules: { function: fn([{ name: 'p', kind: 'lookup', table: 'prices', column: 'amount', filters: [{ column: 'amount', op: 'gt', value: 1 }] }]) } }]),
      actions: [],
    };
    const form = await makeForm(ws, { tableId: f.tb.id, definition: def as never });
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.dependents).not.toContain(`form:${(await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [form.formId]))[0]!.key}`);
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
    expect(JSON.parse(await defOf(form.versionId))).toEqual(def);
  });

  test('a link_filter in a form of ANOTHER table that links to this one follows; so do a display rules.path and verification rules.inputs of this table\'s forms', async () => {
    const f = await fixture();
    const docs = await makeTable(ws, 'alice', `rn_ldocs_${n}`, [colReq('text', { key: 'title' }), colReq('link', { key: 'car', linkTableId: f.tb.id })]);
    const linkDef = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: sections([{ key: 'car', type: 'link', column: 'car', rules: { table: f.tb.key, link_filter: { '==': [{ var: 'amount' }, 1] } } }]),
      actions: [],
    };
    const docForm = await makeForm(ws, { tableId: docs.id, publish: true, definition: linkDef as never });
    const docDraft = await makeForm(ws, { tableId: docs.id, definition: linkDef as never });
    const own = await makeForm(ws, {
      tableId: f.tb.id,
      definition: {
        schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
        sections: sections([{ key: 'shown', type: 'display', rules: { path: 'row.amount' } }, { key: 'v', type: 'verification', rules: { operation: 'c.op', inputs: { n: '{{row.amount}}' } } }]),
        actions: [],
      } as never,
    });
    const dry = await rename(f.amountId, 'qty', true);
    const keyOf = async (id: string) => (await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [id]))[0]!.key;
    expect(dry.status).toBe(200);
    expect(dry.body.dependents).toEqual(expect.arrayContaining([`form:${await keyOf(docForm.formId)}`, `form:${await keyOf(docDraft.formId)}`, `form:${await keyOf(own.formId)}`]));
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    const live = async (formId: string) => {
      const [fm] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [formId]);
      return JSON.parse(await defOf(fm!.published_version_id)).sections[0].fields[0];
    };
    expect((await live(docForm.formId)).rules.link_filter).toEqual({ '==': [{ var: 'qty' }, 1] });
    expect(JSON.parse(await defOf(docDraft.versionId)).sections[0].fields[0].rules.link_filter).toEqual({ '==': [{ var: 'qty' }, 1] });
    const ownFields = JSON.parse(await defOf(own.versionId)).sections[0].fields;
    expect([ownFields[0].rules.path, ownFields[1].rules.inputs]).toEqual(['row.qty', { n: '{{row.qty}}' }]);
    // the docs form's own `column` is the docs table's, untouched
    expect((await live(docForm.formId)).column).toBe('car');
  });

  test('form problems are not shown before the permission check: a caller without manage_forms gets 403, the owner of forms the 422', async () => {
    const f = await fixture();
    const body = { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: sections([{ key: 'f_x', type: 'text', column: 'amount' }]), actions: [] };
    await makeForm(ws, { tableId: f.tb.id, publish: true, definition: body as never });
    // earlier tests granted bob more: this caller has `manage_tables` and nothing else
    const had = (await roleKeysOf(ws, 'bob')) ?? [];
    await setRoleKeys(ws, 'bob', []);
    await grantPermissionRole(ws, 'bob', 'tables_only_422', ['manage_tables']);
    try {
      for (const dryRun of [true, false]) {
        const r = await rename(f.amountId, 'qty', dryRun, 'bob');
        expect([r.status, r.body.code, r.body.details?.permission, r.body.details?.problems]).toEqual([403, 'missing_permission', 'manage_forms', undefined]);
      }
    } finally {
      await setRoleKeys(ws, 'bob', had);
    }
    const a = await rename(f.amountId, 'qty', true);
    expect([a.status, a.body.code]).toEqual([422, 'invalid_definition']);
  });

  // ---- review round 3 ----

  const docsWithLink = async (f: { tb: { id: string; key: string } }, linkRules: (fkey: string) => Record<string, unknown>, opts: { publish?: boolean } = {}) => {
    const docs = await makeTable(ws, 'alice', `rn_l3_${++n}`, [colReq('text', { key: 'title' }), colReq('link', { key: 'car', linkTableId: f.tb.id })]);
    const def = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: sections([{ key: 'car', type: 'link', column: 'car', rules: linkRules(f.tb.key) }]),
      actions: [],
    };
    const form = await makeForm(ws, { tableId: docs.id, publish: opts.publish ?? true, definition: def as never });
    return { docs, form, def };
  };
  const liveField = async (formId: string) => {
    const [fm] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [formId]);
    return JSON.parse(await defOf(fm!.published_version_id)).sections[0].fields[0];
  };

  test('a bound link field (the target comes from the link column, no rules.table) keeps a link_filter in step; the form is a dependent and is republished', async () => {
    const f = await fixture();
    const { form } = await docsWithLink(f, () => ({ link_filter: { '==': [{ var: 'amount' }, 1] } }));
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.dependents).toContain(`form:${(await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [form.formId]))[0]!.key}`);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    expect((await liveField(form.formId)).rules.link_filter).toEqual({ '==': [{ var: 'qty' }, 1] });
  });

  test('a link field whose rules.table is the TABLE ID (not the key) keeps a link_filter in step', async () => {
    const f = await fixture();
    const { form } = await docsWithLink(f, () => ({ table: f.tb.id, link_filter: { '==': [{ var: 'amount' }, 1] } }));
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
    expect((await liveField(form.formId)).rules.link_filter).toEqual({ '==': [{ var: 'qty' }, 1] });
  });

  test('a link_filter of a link column to ANOTHER table is not touched, and the form is not locked or listed', async () => {
    const f = await fixture();
    const other = await makeTable(ws, 'alice', `rn_oth_${++n}`, [colReq('number', { key: 'amount' })]);
    const docs = await makeTable(ws, 'alice', `rn_l3o_${n}`, [colReq('link', { key: 'thing', linkTableId: other.id })]);
    const def = { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: sections([{ key: 'thing', type: 'link', column: 'thing', rules: { table: other.key, link_filter: { '==': [{ var: 'amount' }, 1] } } }]), actions: [] };
    const form = await makeForm(ws, { tableId: docs.id, publish: true, definition: def as never });
    const held = await adminClient();
    try {
      await held.query('begin');
      await held.query(`select 1 from public.forms where id = $1 for update`, [form.formId]);
      // the lock is held on a form that has nothing to do with this rename: the rename must not wait for it
      const r = await Promise.race([rename(f.amountId, 'qty'), new Promise<null>((res) => setTimeout(() => res(null), 15000))]);
      expect(r === null ? null : r.status).toBe(200);
    } finally {
      await held.query('rollback').catch(() => undefined);
      held.release();
    }
    expect((await liveField(form.formId)).rules.link_filter).toEqual({ '==': [{ var: 'amount' }, 1] });
  });

  test('templates inside a function binding (expr and filters[].value, {{row.x}}) follow in a form of this table', async () => {
    const f = await fixture();
    const fn = { functionId: 'f', versionId: null, bindings: [{ name: 'p', kind: 'lookup', table: 'prices', column: 'amount', expr: '{{row.amount}}', filters: [{ column: 'amount', op: 'eq', value: '{{row.amount}}' }] }] };
    const def = { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: sections([{ key: 'calc', type: 'computed', rules: { function: fn } }]), actions: [] };
    const form = await makeForm(ws, { tableId: f.tb.id, definition: def as never });
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
    const b = JSON.parse(await defOf(form.versionId)).sections[0].fields[0].rules.function.bindings[0];
    // the template names this table's row; the binding's own table (prices) and its columns stay
    expect([b.expr, b.filters[0].value, b.column, b.filters[0].column, b.table]).toEqual(['{{row.qty}}', '{{row.qty}}', 'amount', 'amount', 'prices']);
  });

  test('a lookup binding on THIS table in a form of ANOTHER table follows: the form is listed and its draft rewritten, its own columns stay', async () => {
    const f = await fixture();
    const docs = await makeTable(ws, 'alice', `rn_l4_${++n}`, [colReq('text', { key: 'title' }), colReq('number', { key: 'amount' })]);
    const fn = { functionId: 'f', versionId: null, bindings: [
      { name: 'p', kind: 'lookup', table: f.tb.key, column: 'amount', filters: [{ column: 'amount', op: 'eq', value: 1 }] },
      { name: 'q', kind: 'lookup', table: docs.key, column: 'amount' },
    ] };
    const def = { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: sections([{ key: 'amount', type: 'number', column: 'amount' }, { key: 'calc', type: 'computed', rules: { function: fn } }]), actions: [] };
    const form = await makeForm(ws, { tableId: docs.id, definition: def as never });
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.dependents).toContain(`form:${(await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [form.formId]))[0]!.key}`);
    expect((await rename(f.amountId, 'qty')).status).toBe(200);
    const fields = JSON.parse(await defOf(form.versionId)).sections[0].fields;
    const [p, q] = fields[1].rules.function.bindings;
    expect([fields[0].column, p.column, p.filters[0].column, q.column]).toEqual(['amount', 'qty', 'qty', 'amount']);
  });

  const wfPinning = async (formId: string, how: 'start' | 'transition') => {
    const wf = await makeWorkflow(ws, 'alice', {
      key: `r3pin_${++n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const publish = async (): Promise<string> => {
      const d = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
      if (how === 'start') await adminSql(`update public.workflow_versions set start_form_id = $2 where id = $1`, [d.id, formId]);
      else await adminSql(`update public.transitions set form_id = $3 where version_id = $1 and key = $2`, [d.id, 'go', formId]);
      expect((await as('alice').post(`/v1/workflow-versions/${d.id}/publish`)).status).toBe(200);
      return d.id;
    };
    return { wf, publish };
  };
  const pinOf = async (versionId: string) => (await adminSql<{ s: string | null; t: string | null }>(`select v.start_form_version_id s, (select form_version_id from public.transitions where version_id = v.id and key = 'go') t from public.workflow_versions v where v.id = $1`, [versionId]))[0]!;

  test('a PUBLISHED workflow pinned to an older, archived form version with no open runs is republished and repinned to the replacement', async () => {
    const f = await fixture();
    const form = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: formDef('amount') });
    const { wf, publish } = await wfPinning(form.formId, 'start');
    const w1 = await publish();
    // the form moves on without the workflow: F v1 is archived but still pinned by the published W v1
    const d2 = (await adminSql<{ id: string }>(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 2, 'draft', $3::jsonb) returning id`, [ws, form.formId, JSON.stringify(formDef('amount', 'note'))]))[0]!.id;
    expect((await as('alice').post(`/v1/form-versions/${d2}/publish`)).status).toBe(200);
    expect((await pinOf(w1)).s).toBe(form.versionId);
    const dry = await rename(f.amountId, 'qty', true);
    expect(dry.body.dependents).toContain(`workflow:${await wfKey(wf.workflowId)}`);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']);
    const [w] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.workflows where id = $1`, [wf.workflowId]);
    expect(w!.published_version_id).not.toBe(w1);
    const [fm] = await adminSql<{ published_version_id: string }>(`select published_version_id from public.forms where id = $1`, [form.formId]);
    expect((await pinOf(w!.published_version_id)).s).toBe(fm!.published_version_id);
  });

  test('an open run on a workflow that pins a transition form version naming the column blocks the rename (409 open_runs)', async () => {
    const f = await fixture();
    const form = await makeForm(ws, { tableId: f.tb.id, publish: true, definition: formDef('amount') });
    const { wf, publish } = await wfPinning(form.formId, 'transition');
    const w1 = await publish();
    expect((await pinOf(w1)).t).toBe(form.versionId);
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, w1]);
    const key = await wfKey(wf.workflowId);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'open_runs', [key]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('an open run on a workflow that pins a form of ANOTHER table through its link_filter blocks the rename (409 open_runs)', async () => {
    const f = await fixture();
    const { form } = await docsWithLink(f, () => ({ table: f.tb.key, link_filter: { '==': [{ var: 'amount' }, 1] } }));
    const { wf, publish } = await wfPinning(form.formId, 'start');
    const w1 = await publish();
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, w1]);
    const key = await wfKey(wf.workflowId);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'open_runs', [key]]);
  });
});
