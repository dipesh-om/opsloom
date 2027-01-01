// Config as code, task 22: the live-state check of a plan. The records that sit in a state now are evaluated on the graph the package would publish.
// Fictional data only. "canary-..." is a record value that must appear nowhere in a finding, the report or a log of the plan.
import { hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import type { CheckFinding, PlanDTO } from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { liveStateCheck, liveStateCap } from '../../src/modules/config/shadow/live-state.check';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { primeWorkspaceKey, relOf } from '../support/physical';
import { as } from '../support/http';
import { filesOf, makePlan, newPlanWs, planBody, type PlanWs } from '../support/config-plan';
import { SEED } from '../support/tokens';

jest.setTimeout(300_000);

let t: TestApp;
let exporter: ConfigExportService;
let applier: ConfigApplyService;
const CANARY = 'canary-live-4417';
const RECORDS = 30;
const EMPTY = [4, 17];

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

const workflow = (key: string, states: string[], transition: string, extra: Record<string, unknown> = {}): unknown => ({
  workflow: {
    format: 'wb.workflow',
    formatVersion: 2,
    workflow: { key, name: `Workflow ${key}`, description: null, correlationPath: null },
    version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
    states: states.map((s, i) => ({ key: s, name: s, kind: i === 0 ? 'initial' : 'final', position: { x: i * 240, y: 0 }, waitsForSignal: false, color: null })),
    emitters: [], timers: [], bindings: [], invokers: [], access: { grants: [] }, stateLocks: [],
  },
  transitions: {
    [transition]: {
      key: transition, name: transition, fromStateKey: states[0], toStateKey: states[1], formKey: null, isAutomatic: false, systemOnly: false, priority: 0, condition: null, allowedRoles: [],
      checks: [], preCalls: [], transforms: [], mappings: {}, commitEffects: [], escalateAfterHours: null, escalationRoles: [], fourEyes: null, inputSchema: null, onPrecheckFailure: null, readAs: 'actor', requireAssignee: false,
      ...extra,
    },
  },
  samples: {},
});

function seeded(m: PackageModel): PackageModel {
  const d = clone(m);
  d.settings.modules = [{ key: 'fleet', name: 'Fleet', position: 0 }];
  d.tables.vehicles = {
    table: { key: 'vehicles', module: 'fleet', name: 'Vehicles', singularName: 'Vehicle', position: 0, recordPrefix: 'VEH', titleColumn: 'reg', data: 'operational', columns: [
      { key: 'reg', label: 'Reg', type: 'text', position: 5, required: true, unique: true },
      { key: 'odometer', label: 'Odometer', type: 'number', position: 6 },
      { key: 'note', label: 'Note', type: 'text', position: 7 },
    ] },
    access: { grants: [], columns: [] },
    views: {},
  } as never;
  d.rules.odo_ok = {
    rule: { key: 'odo_ok', name: 'Odometer ok', description: 'The odometer reads above zero', kind: 'expression', effectiveFrom: new Date().toISOString().slice(0, 10), inputs: { odometer: { required: true, type: 'number' } }, params: {}, output: { type: 'boolean' }, body: { '>': [{ var: 'odometer' }, 0] } },
    tests: { tests: [{ name: 'reads', input: { odometer: 5 }, expect: true }] },
  } as never;
  d.workflows.vehicle_service = workflow('vehicle_service', ['waiting', 'serviced'], 'service') as never;
  d.workflows.vehicle_wash = workflow('vehicle_wash', ['dirty', 'clean', 'parked'], 'wash') as never;
  return d;
}

let w: PlanWs;
let tableId: string;
const keyOfReg = new Map<string, string>();

beforeAll(async () => {
  w = await newPlanWs('dev');
  const desired = seeded(await exporter.exportModel(w.ctx()));
  const dep = await applier.applyModel(w.ctx(), desired, { planHash: hashModel(renderPackage(await exporter.exportModel(w.ctx()))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee1' } });
  expect(dep.result).toBe('applied');
  tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'vehicles'`, [w.id]))[0]!.id;
  const rowIds: string[] = [];
  for (let i = 0; i < RECORDS; i++) {
    const values: Record<string, unknown> = { reg: `V-${i}`, note: CANARY };
    if (!EMPTY.includes(i)) values.odometer = 1000 + i;
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    rowIds.push((r.body as { id: string }).id);
  }
  const wf = (await adminSql<{ id: string; v: string }>(`select id, published_version_id v from public.workflows where workspace_id = $1 and key = 'vehicle_service'`, [w.id]))[0]!;
  const waiting = (await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'waiting'`, [wf.v]))[0]!.id;
  for (const id of rowIds) {
    await adminSql(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, current_state_id)
       values ($1, (select coalesce(max(run_no), 0) + 1 from public.workflow_runs where workspace_id = $1 and workflow_id = $2), $2, $3, 'running', $4, $5, $6)`,
      [w.id, wf.id, wf.v, tableId, id, waiting],
    );
  }
  await primeWorkspaceKey(adminSql, w.id);
  for (const r of await adminSql<{ row_no: string; reg: string }>(`select r.row_no::text, r.reg from ${await relOf(adminSql, tableId)} r`)) {
    keyOfReg.set(r.reg, `vehicles #${r.row_no}`);
  }
});

let turn = 0;
async function planOf(edit: (m: PackageModel) => void): Promise<PlanDTO> {
  const m = clone(await exporter.exportModel(w.ctx()));
  edit(m);
  const body = planBody(filesOf(m), { environment: { name: 'dev', values: {}, schedules: { run: [] }, allowedHosts: null, mocks: null } });
  const who = (['alice', 'bob', 'carol'] as const)[turn++ % 3]!;
  for (let tries = 0; ; tries++) {
    try {
      return await makePlan(t, w, body, who);
    } catch (e) {
      if (tries >= 5 || !/rate_limited|Received: 429/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 1100));
    }
  }
}
const liveOf = (p: PlanDTO, objectId: string): CheckFinding[] => p.findings.filter((f) => f.check === 'live_state' && f.objectId === objectId);

/** A check that calls a rule whose input is required: the call fails on a record whose odometer is empty. */
const odoCheck = { key: 'odo_check', label: 'Odometer', message: 'Odometer missing', severity: 'block', rule: { rule: ['odo_ok', { odometer: { var: 'row.odometer' } }] } };

describe('[platform] config plan live state', () => {
  test('a new check that throws on an empty odometer reports transition_errors with the count and the record keys', async () => {
    const p = await planOf((m) => void (m.workflows.vehicle_service!.transitions.service!.checks = [odoCheck] as never));
    const f = liveOf(p, 'workflow:vehicle_service').find((x) => x.code === 'transition_errors')!;
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: EMPTY.length });
    expect(f.message).toContain(`${EMPTY.length} of ${RECORDS} records`);
    expect([...(f.recordKeys ?? [])].sort()).toEqual(EMPTY.map((i) => keyOfReg.get(`V-${i}`)!).sort());
    expect(p.blocked).toBe(true);
  });

  test('a workflow the plan does not change is not read', async () => {
    const p = await planOf((m) => void (m.workflows.vehicle_wash!.workflow.workflow.name = 'Wash (renamed)'));
    expect(p.findings.filter((f) => f.check === 'live_state')).toEqual([]);
  });

  test('a state the package removes while records are in it blocks', async () => {
    const p = await planOf((m) => {
      const wf = m.workflows.vehicle_service!;
      wf.workflow.states = [wf.workflow.states[0]!, { ...wf.workflow.states[1]!, key: 'done' }] as never;
      wf.transitions.service!.toStateKey = 'done';
      wf.workflow.states[0]!.key = 'queued';
      wf.transitions.service!.fromStateKey = 'queued';
    });
    const f = liveOf(p, 'workflow:vehicle_service').find((x) => x.code === 'state_removed_with_records')!;
    expect({ verdict: f.verdict, count: f.count }).toEqual({ verdict: 'blocks', count: RECORDS });
    expect(p.blocked).toBe(true);
  });

  test('findings carry no field values', async () => {
    const p = await planOf((m) => void (m.workflows.vehicle_service!.transitions.service!.checks = [odoCheck] as never));
    const text = JSON.stringify(p.findings) + p.reportMarkdown;
    expect(text).not.toContain(CANARY);
    for (let i = 0; i < RECORDS; i++) expect(text).not.toContain(`V-${i}`);
    for (const f of p.findings) expect((f.recordKeys ?? []).length).toBeLessThanOrEqual(20);
  });

  test('live-state: plan holds no lock stronger than ACCESS SHARE on data tables', async () => {
    const ctx = w.ctx();
    const db = t.app.get(DbService);
    const current = clone(await exporter.exportModel(ctx));
    const desired = clone(current);
    desired.workflows.vehicle_service!.transitions.service!.checks = [odoCheck] as never;
    let modes: string[] = [];
    let judged = 0;
    await db.withTenantRead(
      ctx,
      (tx) =>
        liveStateCheck.run({
          tx, ctx, now: new Date(), resolved: clone(current), current, desired,
          reader: (fn) =>
            db.withTenantRead(
              ctx,
              async (rtx) => {
                const got = await fn(rtx);
                judged = (got as unknown as unknown[]).length;
                const pid = Number((await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(rtx)).rows[0]!.pid);
                const rows = await adminSql<{ mode: string }>(
                  `select l.mode from pg_locks l join pg_class c on c.oid = l.relation join pg_namespace n on n.oid = c.relnamespace where l.pid = $1 and n.nspname like 'data\\_%' escape '\\'`,
                  [pid],
                );
                modes = [...new Set(rows.map((r) => r.mode))];
                return got;
              },
              { primary: true },
            ),
          changes: [{ op: 'change', id: 'workflow:vehicle_service', kind: 'workflow', key: 'vehicle_service' } as never],
          env: planBody({}).environment, replay: 0, paused: [], minPlatformVersion: '1.0.0', platformVersion: '1.0.0', configMode: 'open',
        }),
      { primary: true },
    );
    expect(judged).toBeGreaterThan(0);
    expect(modes.length).toBeGreaterThan(0);
    expect(modes.filter((m) => m !== 'AccessShareLock')).toEqual([]);
  });

  test('the cap is 2,000 records per state', () => {
    expect(liveStateCap).toBe(2000);
  });
});
