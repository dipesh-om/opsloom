// Config as code, task 19: the data-safety checks of a plan. One test per code: the verdict, the count, at most 20 record keys and no field value anywhere in the plan.
// Fictional data only. Every value below that is a canary ("canary-...") must appear nowhere in a finding or in the report.
import { hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import type { Change } from '@wb/config-format';
import type { CheckFinding, PlanDTO } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { dataSafetyCheck } from '../../src/modules/config/checks/data-safety.check';
import { ConfigPlanService } from '../../src/modules/config/plan/config-plan.service';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeConnection, makeConnector, makeRunningRunRaw, makeSync, makeTable, makeWorkflow, makeWorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { approve, call, deploy, filesOf, makePlan, newPlanWs, planBody, planRow, url, type PlanWs } from '../support/config-plan';
import { dataSchemaOf, physicalOf, primeWorkspaceKey } from '../support/physical';
import { SEED } from '../support/tokens';

jest.setTimeout(300_000);

let t: TestApp;
let exporter: ConfigExportService;
let applier: ConfigApplyService;
const CANARY = 'canary-data-5521';

beforeAll(async () => {
  t = await createTestApp();
  exporter = t.app.get(ConfigExportService);
  applier = t.app.get(ConfigApplyService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const tableId = async (ws: string, key: string): Promise<string> => (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = $2`, [ws, key]))[0]!.id;
const addRow = async (ws: string, table: string, values: Record<string, unknown>): Promise<void> => {
  const r = await as('alice').post(`/v1/tables/${await tableId(ws, table)}/rows`).send({ values });
  expect({ s: r.status, b: r.status === 201 ? null : r.body }).toEqual({ s: 201, b: null });
};

/** A plan of the workspace's own export with `edit` applied to it (the dev environment the workspace is set to). */
async function planOf(w: PlanWs, edit: (m: PackageModel) => void, env = 'dev'): Promise<PlanDTO> {
  const m = clone(await exporter.exportModel(w.ctx()));
  edit(m);
  return makePlan(t, w, planBody(filesOf(m), { environment: { name: env, values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } }));
}
const codes = (p: PlanDTO): string[] => p.findings.map((f) => f.code).sort();
const one = (p: PlanDTO, code: string) => {
  const f = p.findings.filter((x) => x.code === code);
  expect({ code, found: f.length }).toEqual({ code, found: 1 });
  return f[0]!;
};
/** The findings keep to codes, ids, counts and at most 20 record keys; no value of a field (the canary) is in them or in the report. */
function expectNoValues(p: PlanDTO): void {
  for (const f of p.findings) expect((f.recordKeys ?? []).length).toBeLessThanOrEqual(20);
  expect(JSON.stringify(p.findings) + p.reportMarkdown).not.toContain(CANARY);
}
const drop = (m: PackageModel, table: string, column: string): void => {
  const cols = m.tables[table]!.table.columns;
  cols.splice(cols.findIndex((c) => c.key === column), 1);
};
const col = (m: PackageModel, table: string, column: string) => m.tables[table]!.table.columns.find((c) => c.key === column)!;

/** The export of a workspace plus a config table `levels` (keyed by `code`) holding `rows` and an operational table `accounts` whose `level` links to it. */
const levelsModel = (base: PackageModel, rows: Record<string, unknown>[]): PackageModel => {
  const d = clone(base);
  d.tables.levels = {
    table: { key: 'levels', module: 'ref', name: 'Levels', singularName: 'Level', position: 0, recordPrefix: 'LVL', titleColumn: 'label', data: 'config', rowKey: 'code', columns: [
      { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
      { key: 'label', label: 'Label', type: 'text', position: 6, required: true },
    ] },
    access: { grants: [], columns: [] }, views: {}, rows: { rows },
  } as never;
  d.tables.accounts = {
    table: { key: 'accounts', module: 'ref', name: 'Accounts', singularName: 'Account', position: 1, recordPrefix: 'ACC', titleColumn: 'name', data: 'operational', columns: [
      { key: 'name', label: 'Name', type: 'text', position: 5 },
      { key: 'level', label: 'Level', type: 'link', position: 6, link: { table: 'levels', onDelete: 'restrict' } },
    ] },
    access: { grants: [], columns: [] }, views: {},
  } as never;
  return d;
};

describe('[platform] config plan data safety: columns', () => {
  test('column_has_data: removing a column that holds values blocks, with the count and 20 record keys at most', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    for (let i = 0; i < 25; i++) await addRow(w.id, 'vehicles', { plate: `P${i}`, note: `${CANARY}-${i}` });
    const p = await planOf(w, (m) => drop(m, 'vehicles', 'note'));
    const f = one(p, 'column_has_data');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId, blocked: p.blocked }).toEqual({ verdict: 'blocks', count: 25, objectId: 'column:vehicles.note', blocked: true });
    expect(f.recordKeys).toHaveLength(20);
    expect(f.recordKeys![0]).toMatch(/^vehicles #\d+$/);
    expectNoValues(p);
  });

  test('column_has_data: a type change with non-null values blocks, an empty column does not', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'seats' })]);
    await addRow(w.id, 'vehicles', { plate: 'P1', seats: `${CANARY}-5` });
    await addRow(w.id, 'vehicles', { plate: 'P2' });
    const p = await planOf(w, (m) => (col(m, 'vehicles', 'seats').type = 'number'));
    const f = one(p, 'column_has_data');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 1, objectId: 'column:vehicles.seats' });
    expectNoValues(p);
    const empty = await newPlanWs();
    await makeTable(empty.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'seats' })]);
    const q = await planOf(empty, (m) => (col(m, 'vehicles', 'seats').type = 'number'));
    expect(codes(q)).not.toContain('column_has_data');
  });

  test('required_violations: making a column required blocks while rows have no value', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    for (let i = 0; i < 3; i++) await addRow(w.id, 'vehicles', { plate: `P${i}` });
    await addRow(w.id, 'vehicles', { plate: 'P9', note: `${CANARY}-9` });
    const p = await planOf(w, (m) => (col(m, 'vehicles', 'note').required = true));
    const f = one(p, 'required_violations');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 3, objectId: 'column:vehicles.note' });
    expect(f.recordKeys).toHaveLength(3);
    expectNoValues(p);
  });

  test('unique_violations: making a column unique blocks while rows share a value', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'code' })]);
    for (const c of ['a', 'a', 'b', 'b', 'c']) await addRow(w.id, 'vehicles', { plate: `P-${c}`, code: `${CANARY}-${c}` });
    const p = await planOf(w, (m) => (col(m, 'vehicles', 'code').unique = true));
    const f = one(p, 'unique_violations');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 4, objectId: 'column:vehicles.code' });
    expect(f.recordKeys).toHaveLength(4);
    expectNoValues(p);
  });

  test('choice_in_use: removing a choice that rows hold blocks with the hint archived: true; archiving it passes', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('single_select', { key: 'grade' })]);
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-1`, grade: 'c' });
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-2`, grade: 'c' });
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-3`, grade: 'a' });
    const removed = await planOf(w, (m) => {
      const o = col(m, 'vehicles', 'grade').options!;
      o.choices = o.choices!.filter((c) => c.value !== 'c');
    });
    const f = one(removed, 'choice_in_use');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 2, objectId: 'column:vehicles.grade' });
    expect(f.message).toContain('archived: true');
    expect(f.recordKeys).toHaveLength(2);
    expectNoValues(removed);
    const archived = await planOf(w, (m) => {
      for (const c of col(m, 'vehicles', 'grade').options!.choices!) if (c.value === 'c') c.archived = true;
    });
    expect(codes(archived)).not.toContain('choice_in_use');
  });

  test('irreversible: dropping a column warns (an empty one does not block)', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    const p = await planOf(w, (m) => drop(m, 'vehicles', 'note'));
    const f = one(p, 'irreversible');
    expect({ verdict: f.verdict, objectId: f.objectId, blocked: p.blocked }).toEqual({ verdict: 'warns', objectId: 'column:vehicles.note', blocked: false });
    expect(codes(p)).not.toContain('column_has_data');
  });

  test('data-safety: a hand-renamed column is a blocked remove plus an add, with a hint to use wb rename', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate_no' })]);
    await addRow(w.id, 'vehicles', { plate_no: `${CANARY}-1` });
    // the file's key is changed by hand, with no entry in renames.yaml
    const p = await planOf(w, (m) => (col(m, 'vehicles', 'plate_no').key = 'plate'));
    expect(p.changes.filter((c) => c.kind === 'column').map((c) => `${c.op} ${c.id}`).sort()).toEqual(['add column:vehicles.plate', 'remove column:vehicles.plate_no']);
    expect(p.blocked).toBe(true);
    const f = one(p, 'column_has_data');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 1, objectId: 'column:vehicles.plate_no' });
    expect(f.message).toContain('wb rename');
    const hint = one(p, 'rename_hint');
    expect({ verdict: hint.verdict, objectId: hint.objectId }).toEqual({ verdict: 'safe', objectId: 'column:vehicles.plate' });
    expect(hint.message).toContain('wb rename column vehicles.plate_no vehicles.plate');
    expectNoValues(p);
  });
});


describe('[platform] config plan data safety: columns in combined edits', () => {
  test('required_violations / unique_violations: a type change in the same edit gives a finding or a clean refusal, never a failed plan', async () => {
    const empty = await newPlanWs();
    await makeTable(empty.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('checkbox', { key: 'flag' })]);
    const p = await planOf(empty, (m) => {
      const c = col(m, 'vehicles', 'flag');
      c.type = 'text';
      c.unique = true;
      c.required = true;
    });
    expect(codes(p)).not.toContain('unique_violations');
    expect(codes(p)).not.toContain('required_violations');
    const held = await newPlanWs();
    await makeTable(held.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('checkbox', { key: 'flag' })]);
    await addRow(held.id, 'vehicles', { plate: 'P1', flag: true });
    const q = await planOf(held, (m) => {
      const c = col(m, 'vehicles', 'flag');
      c.type = 'text';
      c.unique = true;
    });
    const f = one(q, 'column_has_data');
    expect({ verdict: f.verdict, count: f.count, blocked: q.blocked }).toEqual({ verdict: 'blocks', count: 1, blocked: true });
    expect(codes(q)).not.toContain('unique_violations');
  });

  test('column_has_data: removing a table is one table-level finding and one irreversible warning, not one per column', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' }), colReq('text', { key: 'extra' })]);
    await addRow(w.id, 'vehicles', { plate: 'P1', note: 'n', extra: 'e' });
    await addRow(w.id, 'vehicles', { plate: 'P2', note: 'n', extra: 'e' });
    const p = await planOf(w, (m) => {
      delete m.tables.vehicles;
    });
    expect(p.findings.filter((f) => f.code === 'column_has_data').map((f) => ({ id: f.objectId, count: f.count }))).toEqual([{ id: 'table:vehicles', count: 2 }]);
    expect(p.findings.filter((f) => f.code === 'irreversible').map((f) => f.objectId)).toEqual(['table:vehicles']);
    expect(p.blocked).toBe(true);
  });

  test('required_violations: a column change inside a table renamed in the same package is still checked', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    await addRow(w.id, 'vehicles', { plate: 'P1' });
    await addRow(w.id, 'vehicles', { plate: 'P2', note: `${CANARY}-1` });
    const p = await planOf(w, (m) => {
      m.tables.cars = m.tables.vehicles!;
      delete m.tables.vehicles;
      m.tables.cars.table.key = 'cars';
      m.renames.push({ kind: 'table', from: 'vehicles', to: 'cars' });
      col(m, 'cars', 'note').required = true;
    });
    expect(p.changes.some((c) => c.kind === 'table' && c.op === 'rename')).toBe(true);
    const f = one(p, 'required_violations');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId }).toEqual({ verdict: 'blocks', count: 1, objectId: 'column:cars.note' });
    expectNoValues(p);
  });
});

describe('[platform] config plan data safety: rows, states, runs and connectors', () => {
  /** A published workflow bound to a table through the API (so the export holds it), its status column and rows in the given states. */
  async function boundFlow(w: PlanWs, states: string[]): Promise<{ key: string; workflowId: string; versionId: string }> {
    const tbl = await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    const key = `flow_${Math.random().toString(36).slice(2, 8)}`;
    const wf = await makeWorkflow(w.id, 'alice', {
      key,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'review', name: 'Review', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tbl.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    for (const [i, s] of states.entries()) await addRow(w.id, 'vehicles', { plate: `P${i}` });
    const phys = (await adminSql<{ t: string; c: string }>(`select t.physical_name t, c.physical_name c from public.data_tables t join public.data_columns c on c.table_id = t.id where t.id = $1 and c.key = 'stage'`, [tbl.id]))[0]!;
    const rows = await adminSql<{ id: string }>(`select id from "${await schemaOf(w.id)}"."${phys.t}" order by row_no`);
    for (const [i, s] of states.entries()) await adminSql(`update "${await schemaOf(w.id)}"."${phys.t}" set "${phys.c}" = $1 where id = $2`, [s, rows[i]!.id]);
    return { key, ...wf };
  }
  const dropState = (m: PackageModel, wf: string, state: string): void => {
    m.workflows[wf]!.workflow.states = m.workflows[wf]!.workflow.states.filter((x) => x.key !== state);
  };

  test('state_in_use: removing a state that rows still hold blocks, with the count, through a real plan', async () => {
    const w = await newPlanWs();
    const f = await boundFlow(w, ['review', 'review', 'review', 'done']);
    const p = await planOf(w, (m) => dropState(m, f.key, 'review'));
    expect(p.changes.some((c) => c.kind === 'workflow' && c.op === 'change' && ((c.fields ?? []) as string[]).includes('states[review]'))).toBe(true);
    const found = one(p, 'state_in_use');
    expect({ verdict: found.verdict, count: found.count, objectId: found.objectId, blocked: p.blocked }).toEqual({ verdict: 'blocks', count: 3, objectId: `state:${f.key}.review`, blocked: true });
    expect(found.recordKeys).toHaveLength(3);
    expect(found.recordKeys![0]).toMatch(/^vehicles #\d+$/);
    expectNoValues(p);
    // a state no row holds is removed without a finding
    const free = await planOf(w, (m) => dropState(m, f.key, 'start'));
    expect(codes(free)).not.toContain('state_in_use');
  });

  test('state_in_use: a state renamed through the journal is not a removed state', async () => {
    const w = await newPlanWs();
    const f = await boundFlow(w, ['review', 'review']);
    const p = await planOf(w, (m) => {
      for (const s of m.workflows[f.key]!.workflow.states) if (s.key === 'review') s.key = 'checking';
      m.renames.push({ kind: 'state', from: `${f.key}.review`, to: `${f.key}.checking` });
    });
    expect(p.changes.some((c) => c.kind === 'workflow' && ((c.fields ?? []) as string[]).includes('renames.state.review'))).toBe(true);
    expect(codes(p)).not.toContain('state_in_use');
  });

  test('open_runs_on_old_version: changing a workflow with open runs warns, with the count, through a real plan', async () => {
    const w = await newPlanWs();
    const f = await boundFlow(w, []);
    const fx = { id: f.workflowId, versionId: f.versionId, states: {}, transitions: {} };
    await makeRunningRunRaw(w.id, fx);
    await makeRunningRunRaw(w.id, fx);
    const done = await makeRunningRunRaw(w.id, fx);
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where id = $1`, [done.id]);
    const p = await planOf(w, (m) => dropState(m, f.key, 'review'));
    const found = one(p, 'open_runs_on_old_version');
    expect({ verdict: found.verdict, count: found.count, objectId: found.objectId }).toEqual({ verdict: 'warns', count: 2, objectId: `workflow:${f.key}` });
    expect(found.recordKeys).toHaveLength(2);
    expect(codes(await planOf(w, () => undefined))).not.toContain('open_runs_on_old_version');
  });

  test('config_row_linked: dropping a config row that a live row links to blocks, with the count', async () => {
    const w = await newPlanWs();
    const base = clone(await exporter.exportModel(w.ctx()));
    base.settings.modules = [{ key: 'ref', name: 'Reference', position: 0 }];
    const levels = (rows: Record<string, unknown>[]): PackageModel => levelsModel(base, rows);
    const ctx = w.ctx();
    await applier.applyModel(ctx, levels([{ code: 'gold', label: 'Gold' }, { code: 'silver', label: 'Silver' }]), {
      planHash: hashModel(renderPackage(await exporter.exportModel(ctx))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee1' },
    });
    const silver = (await adminSql<{ id: string }>(`select id from "${await schemaOf(w.id)}"."levels" where code = 'silver'`))[0]!;
    await addRow(w.id, 'accounts', { name: `${CANARY}-Asha`, level: silver.id });
    const p = await makePlan(t, w, planBody(filesOf(levels([{ code: 'gold', label: 'Gold' }])), { environment: { name: 'dev', values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } }));
    const f = one(p, 'config_row_linked');
    expect({ verdict: f.verdict, count: f.count, keys: f.recordKeys, blocked: p.blocked }).toEqual({ verdict: 'blocks', count: 1, keys: ['levels #silver'], blocked: true });
    expect(f.message).toContain('archived: true');
    expectNoValues(p);
  });

  const without = (key: string) => (m: PackageModel): void => {
    delete m.connectors[key];
  };
  const connectorIn = (p: PlanDTO, id = 'connector:erp') => {
    const f = p.findings.filter((x) => x.code === 'connector_in_use' && x.objectId === id);
    expect({ id, found: f.length }).toEqual({ id, found: 1 });
    return f[0]!;
  };

  test('connector_in_use: an invoker and the preCall of a published version block, through a real plan', async () => {
    const w = await newPlanWs();
    await makeConnector(w.id, { key: 'erp' });
    const wf = await makeWorkflowFixture(w.id, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, config) values ($1, $2, 'manual', $3::jsonb)`, [w.id, wf.id, JSON.stringify({ operation: 'erp.get_vehicle' })]);
    await setPreCall(wf.transitions.go!, 'erp.get_vehicle');
    const p = await planOf(w, without('erp'));
    const f = connectorIn(p);
    expect({ verdict: f.verdict, count: f.count, blocked: p.blocked }).toEqual({ verdict: 'blocks', count: 2, blocked: true });
    expect(codes(await planOf(w, () => undefined))).not.toContain('connector_in_use');
  });

  test('connector_in_use: a version that is no longer published but has a running run still counts; one with none does not', async () => {
    const w = await newPlanWs();
    await makeConnector(w.id, { key: 'erp' });
    const wf = await makeWorkflowFixture(w.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    await setPreCall(wf.transitions.go!, 'erp.get_vehicle');
    // an archived (retired) version with no run: nothing executes it
    await setVersionStatus(wf.versionId, 'archived');
    expect(codes(await planOf(w, without('erp')))).not.toContain('connector_in_use');
    await makeRunningRunRaw(w.id, wf);
    const f = connectorIn(await planOf(w, without('erp')));
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: 1 });
  });

  test('connector_in_use: a connector emitter of a live version blocks', async () => {
    const w = await newPlanWs();
    await makeConnector(w.id, { key: 'erp' });
    const wf = await makeWorkflowFixture(w.id, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    const cl = await adminClient();
    try {
      await cl.query('begin');
      await cl.query(`set local session_replication_role = replica`);
      await cl.query(`insert into public.emitters (workspace_id, version_id, transition_id, emit_on, target, config) values ($1, $2, $3, 'transition', 'connector', $4::jsonb)`, [w.id, wf.versionId, wf.transitions.go, JSON.stringify({ operation: 'erp.notify' })]);
      await cl.query('commit');
    } finally {
      cl.release();
    }
    const f = connectorIn(await planOf(w, without('erp')));
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: 1 });
    expect(f.message).toContain('1 emitters');
  });

  test('connector_in_use: an inflow sync that names the connector blocks', async () => {
    const w = await newPlanWs();
    await makeConnector(w.id, { key: 'erp' });
    const tbl = await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    const conn = await makeConnection(w.id, { connectorKey: 'rest', name: 'Fictional feed', config: { baseUrl: 'https://feed.example.test', auth: 'bearer' } }, { secret: 'fictional-secret-0001' });
    const sync = await makeSync(tbl.id, conn.id);
    await adminSql(`update public.inflow_syncs set params = $2::jsonb where id = $1`, [sync.id, JSON.stringify({ operation: 'erp.list_vehicles' })]);
    // a REST inflow cannot be in a package yet (the plan refuses it), so the package drops the sync together with the connector
    const pl = await planOf(w, (m) => {
      without('erp')(m);
      m.inflows = {};
    });
    const f = connectorIn(pl);
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: 1 });
    expect(f.message).toContain('1 inflows');
  });

  test('connector_in_use: a published form action that names the connector blocks; a draft form version does not', async () => {
    const w = await newPlanWs();
    await makeConnector(w.id, { key: 'erp' });
    const [form] = await adminSql<{ id: string }>(`insert into public.forms (workspace_id, key, name) values ($1, 'intake', 'Intake') returning id`, [w.id]);
    const def = JSON.stringify({ schema_version: 3, actions: [{ id: 'a1', operation: 'erp.get_vehicle', trigger: { button: true }, inputs: {}, map: {}, on_error: 'message' }] });
    await adminSql(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 1, 'draft', $3::jsonb)`, [w.id, form!.id, def]);
    expect(codes(await planOf(w, without('erp')))).not.toContain('connector_in_use');
    await adminSql(`update public.form_versions set status = 'published', published_at = now() where form_id = $1`, [form!.id]);
    const f = connectorIn(await planOf(w, without('erp')));
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: 1 });
    expect(f.message).toContain('1 published form versions');
  });

  test('connector_in_use: removing one operation while the connector stays blocks while a live version calls it', async () => {
    const w = await newPlanWs();
    const c = await makeConnector(w.id, { key: 'erp' });
    for (const op of ['get_vehicle', 'list_vehicles']) await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, path) values ($1, $2, $3, $3, '/x')`, [w.id, c.id, op]);
    // a version the package cannot hold (a draft with a running run): the package's own reference check does not see it, this check does
    const wf = await makeWorkflowFixture(w.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    await setPreCall(wf.transitions.go!, 'erp.get_vehicle');
    await makeRunningRunRaw(w.id, wf);
    const drop1 = (op: string) => (m: PackageModel): void => {
      delete m.connectors.erp!.operations[op];
    };
    const f = connectorIn(await planOf(w, drop1('get_vehicle')), 'operation:erp.get_vehicle');
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: 1 });
    expect(codes(await planOf(w, drop1('list_vehicles')))).not.toContain('connector_in_use');
  });
});

const setPreCall = async (transitionId: string, operation: string): Promise<void> => {
  // a published version is locked: write what it holds with the triggers off, in one transaction
  const cl = await adminClient();
  try {
    await cl.query('begin');
    await cl.query(`set local session_replication_role = replica`);
    await cl.query(`update public.transitions set pre_calls = $2::jsonb where id = $1`, [transitionId, JSON.stringify([{ key: 'p', operation, inputs: {}, map: {}, pass: true, message: 'no', timeoutMs: 1000, maxAgeMinutes: 10 }])]);
    await cl.query('commit');
  } finally {
    cl.release();
  }
};
const setVersionStatus = async (versionId: string, status: string): Promise<void> => {
  const cl = await adminClient();
  try {
    await cl.query('begin');
    await cl.query(`set local session_replication_role = replica`);
    await cl.query(`update public.workflow_versions set status = $2 where id = $1`, [versionId, status]);
    await cl.query('commit');
  } finally {
    cl.release();
  }
};

describe('[platform] [security] config plan data safety: what may be accepted', () => {
  /** A plan that drops a column with data, in the environment `env`. */
  async function dropPlan(env: string): Promise<{ w: PlanWs; plan: PlanDTO }> {
    const w = await newPlanWs(env);
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    await addRow(w.id, 'vehicles', { plate: 'P1', note: `${CANARY}-1` });
    const plan = await planOf(w, (m) => drop(m, 'vehicles', 'note'), env);
    expect(codes(plan)).toContain('column_has_data');
    return { w, plan };
  }
  const accepting = (w: PlanWs, planId: string, accept: string[]) => call(t, 'bob', 'post', url(w, `plans/${planId}/approve`)).send({ accept });
  const reasonOf = (r: { status: number; body?: { details?: { reason?: string; codes?: string[] } } }) => ({ status: r.status, reason: r.body?.details?.reason, codes: r.body?.details?.codes });

  test('dev may accept column_has_data on an approved plan; qa and prod never do (fail closed)', async () => {
    const dev = await dropPlan('dev');
    expect((await accepting(dev.w, dev.plan.id, ['column_has_data'])).status).toBe(200);
    expect(reasonOf(await deploy(t, dev.w, { planId: dev.plan.id }))).toEqual({ status: 409, reason: 'plan_blocked', codes: ['column_has_data'] });
    const ok = await deploy(t, dev.w, { planId: dev.plan.id, accept: ['column_has_data'] });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 201, result: 'applied' });

    for (const env of ['qa', 'prod']) {
      const { w, plan } = await dropPlan(env);
      expect((await accepting(w, plan.id, ['column_has_data'])).status).toBe(200);
      expect(reasonOf(await deploy(t, w, { planId: plan.id, accept: ['column_has_data'] }))).toEqual({ status: 409, reason: 'plan_blocked', codes: ['column_has_data'] });
      expect((await planRow(plan.id)).status).toBe('ready');
    }
  });
});

describe('[platform] config plan data safety: more cases', () => {
  test('choice_in_use: removing a choice that a multi_select cell holds blocks, with the count and the record keys', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('multi_select', { key: 'tags' })]);
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-1`, tags: ['a', 'c'] });
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-2`, tags: ['c'] });
    await addRow(w.id, 'vehicles', { plate: `${CANARY}-3`, tags: ['a', 'b'] });
    const p = await planOf(w, (m) => {
      const o = col(m, 'vehicles', 'tags').options!;
      o.choices = o.choices!.filter((c) => c.value !== 'c');
    });
    const f = one(p, 'choice_in_use');
    expect({ verdict: f.verdict, count: f.count, objectId: f.objectId, keys: f.recordKeys!.length }).toEqual({ verdict: 'blocks', count: 2, objectId: 'column:vehicles.tags', keys: 2 });
    expect(f.recordKeys![0]).toMatch(/^vehicles #\d+$/);
    expectNoValues(p);
  });

  test('required_violations / unique_violations: the record keys are the first rows by record number', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' }), colReq('text', { key: 'code' })]);
    for (let i = 0; i < 30; i++) await addRow(w.id, 'vehicles', { plate: `P${i}`, code: i % 2 === 0 ? 'x' : 'y' });
    const nos = (await adminSql<{ n: string }>(`select row_no n from "${await schemaOf(w.id)}"."${await physicalOf(adminSql, await tableId(w.id, 'vehicles'))}" order by row_no limit 20`)).map((r) => `vehicles #${r.n}`);
    const p = await planOf(w, (m) => {
      col(m, 'vehicles', 'note').required = true;
      col(m, 'vehicles', 'code').unique = true;
    });
    expect(one(p, 'required_violations').recordKeys).toEqual(nos);
    expect(one(p, 'unique_violations').recordKeys).toEqual(nos);
    expect(one(p, 'required_violations').count).toBe(30);
  });

  test('config_row_linked: many linking rows give the right count and at most 20 keys', async () => {
    const w = await newPlanWs();
    const ctx = w.ctx();
    const base = clone(await exporter.exportModel(ctx));
    base.settings.modules = [{ key: 'ref', name: 'Reference', position: 0 }];
    const all = Array.from({ length: 25 }, (_, i) => ({ code: `lv${String(i).padStart(2, '0')}`, label: `Level ${i}` }));
    await applier.applyModel(ctx, levelsModel(base, all), { planHash: hashModel(renderPackage(await exporter.exportModel(ctx))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee2' } });
    const ids = await adminSql<{ id: string }>(`select id from "${await schemaOf(w.id)}"."levels" order by code`);
    // two accounts per level: 50 linking rows, 25 distinct targets
    for (const [i, l] of ids.entries()) for (const k of [0, 1]) await addRow(w.id, 'accounts', { name: `${CANARY}-${i}-${k}`, level: l.id });
    const p = await makePlan(t, w, planBody(filesOf(levelsModel(base, [])), { environment: { name: 'dev', values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } }));
    const f = one(p, 'config_row_linked');
    expect({ verdict: f.verdict, count: f.count, keys: f.recordKeys!.length }).toEqual({ verdict: 'blocks', count: 50, keys: 20 });
    expect(f.recordKeys![0]).toMatch(/^levels #lv\d\d$/);
    expectNoValues(p);
  });

  test('connector_in_use: an operation renamed in the same change is not a removed one; the one that is dropped still blocks', async () => {
    const w = await newPlanWs();
    const c = await makeConnector(w.id, { key: 'erp' });
    for (const op of ['get_vehicle', 'list_vehicles']) await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, path) values ($1, $2, $3, $3, '/x')`, [w.id, c.id, op]);
    const wf = await makeWorkflowFixture(w.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }, { key: 'stop', allowedRoles: ['member'] }] });
    await setPreCall(wf.transitions.go!, 'erp.get_vehicle');
    await setPreCall(wf.transitions.stop!, 'erp.list_vehicles');
    await makeRunningRunRaw(w.id, wf);
    const p = await planOf(w, (m) => {
      const ops = m.connectors.erp!.operations;
      ops.fetch_vehicle = { ...ops.get_vehicle!, key: 'fetch_vehicle' };
      delete ops.get_vehicle;
      delete ops.list_vehicles;
      m.renames.push({ kind: 'operation', from: 'erp.get_vehicle', to: 'erp.fetch_vehicle' });
    });
    expect(p.changes.some((x) => x.kind === 'connector' && ((x.fields ?? []) as string[]).includes('renames.operation.get_vehicle'))).toBe(true);
    expect(p.findings.filter((x) => x.code === 'connector_in_use').map((x) => x.objectId)).toEqual(['operation:erp.list_vehicles']);
  });
});

describe('[platform] [security] config plan data safety: fail closed', () => {
  /** The check run by hand on the live state of a workspace with a change the state cannot back (a column the target does not hold). */
  async function runWith(w: PlanWs, changes: Change[], edit: (m: PackageModel) => void): Promise<CheckFinding[]> {
    const ctx = w.ctx();
    const current = clone(await exporter.exportModel(ctx));
    edit(current);
    const db = t.app.get(DbService);
    return db.withTenantRead(
      ctx,
      (tx) =>
        dataSafetyCheck.run({
          tx, ctx, now: new Date(), reader: (fn) => db.withTenantRead(ctx, fn, { primary: true }), current, desired: clone(current), resolved: clone(current), changes, env: planBody({}).environment, replay: 0, paused: [], minPlatformVersion: '1.0.0', platformVersion: '1.0.0', configMode: 'open',
        }),
      { primary: true },
    );
  }

  test('a change to a column the workspace cannot be read for is could_not_check and blocks; an add is not checked', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    const ghost = { key: 'ghost', label: 'Ghost', type: 'text', position: 99 } as never;
    const withGhost = (m: PackageModel): void => void m.tables.vehicles!.table.columns.push(ghost);
    const removeGhost: Change = { op: 'remove', id: 'column:vehicles.ghost', kind: 'column', key: 'vehicles.ghost' };
    const found = await runWith(w, [removeGhost], withGhost);
    expect(found.map((f) => ({ code: f.code, verdict: f.verdict, objectId: f.objectId }))).toEqual([{ code: 'could_not_check', verdict: 'blocks', objectId: 'column:vehicles.ghost' }]);
    // the model does not even hold the column: still a block, not a pass
    expect((await runWith(w, [removeGhost], () => undefined)).map((f) => f.code)).toEqual(['could_not_check']);
    expect(await runWith(w, [{ ...removeGhost, op: 'add' }], withGhost)).toEqual([]);
    // a removed table, and removed config rows, of a table the workspace does not hold
    const ghostTable: Change = { op: 'remove', id: 'table:nowhere', kind: 'table', key: 'nowhere' };
    expect((await runWith(w, [ghostTable], () => undefined)).map((f) => f.code)).toEqual(['could_not_check']);
    const rows: Change = { op: 'change', id: 'rows:nowhere', kind: 'rows', key: 'nowhere', rows: { added: [], changed: [], removed: ['x'] } } as never;
    expect((await runWith(w, [rows], () => undefined)).map((f) => f.code)).toEqual(['could_not_check']);
  });

  test('a scan that throws fails the plan with a code, never a ready plan that skipped the check', async () => {
    const w = await newPlanWs();
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' })]);
    const unregister = t.app.get(ConfigPlanService).register({
      name: 'broken_scan',
      run: () => {
        // what a cancelled scan or a stale schema version (WB001) does: a driver error with a message that could hold anything
        throw Object.assign(new Error(`canceling statement ${CANARY}`), { code: '57014' });
      },
    });
    try {
      const plan = await planOf(w, () => undefined);
      expect({ status: plan.status, blocked: plan.blocked, codes: codes(plan) }).toEqual({ status: 'failed', blocked: true, codes: ['internal'] });
      expect(JSON.stringify(plan)).not.toContain(CANARY);
    } finally {
      unregister();
    }
  });
});

describe('[platform] [security] config data safety at apply', () => {
  const physical = async (ws: string, table: string): Promise<{ rel: string; col: string }> => {
    const r = (await adminSql<{ t: string; c: string }>(`select t.physical_name t, c.physical_name c from public.data_tables t join public.data_columns c on c.table_id = t.id where t.workspace_id = $1 and t.key = $2 and c.key = 'note'`, [ws, table]))[0]!;
    return { rel: `"${await schemaOf(ws)}"."${r.t}"`, col: `"${r.c}"` };
  };
  const reason = (r: { status: number; body?: { details?: { reason?: string; codes?: string[] } } }) => ({ status: r.status, reason: r.body?.details?.reason, codes: r.body?.details?.codes });

  async function plannedDrop(env: string): Promise<{ w: PlanWs; plan: PlanDTO }> {
    const w = await newPlanWs(env);
    await makeTable(w.id, 'alice', 'vehicles', [colReq('text', { key: 'plate' }), colReq('text', { key: 'note' })]);
    const plan = await planOf(w, (m) => drop(m, 'vehicles', 'note'), env);
    expect({ blocked: plan.blocked, held: codes(plan).includes('column_has_data') }).toEqual({ blocked: false, held: false });
    return { w, plan };
  }

  test('a column that was empty when planned and holds a row at apply refuses the apply; the column and the row are intact', async () => {
    const { w, plan } = await plannedDrop('dev');
    expect((await approve(t, w, plan.id)).status).toBe(200);
    await addRow(w.id, 'vehicles', { plate: 'P1', note: `${CANARY}-1` });
    const r = await deploy(t, w, { planId: plan.id });
    expect(reason(r)).toEqual({ status: 409, reason: 'plan_blocked', codes: ['column_has_data'] });
    const live = await adminSql(`select 1 from public.data_columns c join public.data_tables t on t.id = c.table_id where t.workspace_id = $1 and t.key = 'vehicles' and c.key = 'note' and c.deleted_at is null`, [w.id]);
    expect(live).toHaveLength(1);
    const p = await physical(w.id, 'vehicles');
    expect((await adminSql<{ v: string }>(`select ${p.col} v from ${p.rel}`)).map((x) => x.v)).toEqual([`${CANARY}-1`]);
    expect((await planRow(plan.id)).status).toBe('ready');
    expect(JSON.stringify(r.body)).not.toContain(CANARY);
  });

  test('dev may still accept it at apply, with an approval that covers the code; qa never does', async () => {
    const dev = await plannedDrop('dev');
    await addRow(dev.w.id, 'vehicles', { plate: 'P1', note: `${CANARY}-1` });
    expect((await approve(t, dev.w, dev.plan.id)).status).toBe(200);
    expect(reason(await deploy(t, dev.w, { planId: dev.plan.id, accept: ['column_has_data'] })).reason).toBe('accept_not_approved');
    expect((await call(t, 'bob', 'post', url(dev.w, `plans/${dev.plan.id}/approve`)).send({ accept: ['column_has_data'] })).status).toBe(200);
    const ok = await deploy(t, dev.w, { planId: dev.plan.id, accept: ['column_has_data'] });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 201, result: 'applied' });

    const qa = await plannedDrop('qa');
    await addRow(qa.w.id, 'vehicles', { plate: 'P1', note: `${CANARY}-2` });
    expect((await call(t, 'bob', 'post', url(qa.w, `plans/${qa.plan.id}/approve`)).send({ accept: ['column_has_data'] })).status).toBe(200);
    expect(reason(await deploy(t, qa.w, { planId: qa.plan.id, accept: ['column_has_data'] }))).toEqual({ status: 409, reason: 'plan_blocked', codes: ['column_has_data'] });
  });

  test('an empty column is still dropped when nothing was written', async () => {
    const { w, plan } = await plannedDrop('dev');
    expect((await approve(t, w, plan.id)).status).toBe(200);
    const ok = await deploy(t, w, { planId: plan.id });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 201, result: 'applied' });
  });
});

const schemaOf = async (ws: string): Promise<string> => {
  await primeWorkspaceKey(adminSql, ws);
  return dataSchemaOf(ws);
};
