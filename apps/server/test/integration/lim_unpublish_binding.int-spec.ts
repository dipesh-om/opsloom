// LIM-UNPUBLISH-T7: a bound table follows the fallback version. The status column options (and the NOT VALID check) are synced after the commit by
// `unpublish.sync_status_column`; with no fallback they are left alone and an open run on the retired version still moves its row. A lost sync shows as
// `status_options_drift` and `PATCH /v1/table-workflows/:id` repairs it. Also the carried-over T6 note: the `read_as` fallback gate refuses an API-key
// principal as publish does (`principal_cannot_grant`). Fictional data only (parcel_intake, shipments). Tag `[engine]`.
import type { NamedCheck, RunDTO } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import { BindingsService } from '../../src/modules/engine/bindings.service';
import { UnpublishService } from '../../src/modules/engine/engine.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

const hex = (id: string): string => id.replace(/-/g, '');
const STATES = [
  { key: 'start', name: 'Start', kind: 'initial' },
  { key: 'review', name: 'Review', kind: 'normal' },
  { key: 'done', name: 'Done', kind: 'final' },
];
const TRANSITIONS = [
  { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
  { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
];

describe('[engine] bound table and the fallback version', () => {
  let t: TestApp;
  let db: DbService;
  let svc: UnpublishService;
  let ws: string;
  let ctx: TenantContext;
  let secretsTableId: string;
  let n = 0;

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    db = t.app.get(DbService);
    svc = t.app.get(UnpublishService);
    jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-binding' };
    secretsTableId = (await makeTable(ws, 'alice', 'shipment_notes_binding', [colReq('text', { key: 'body' })])).id;
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // ---- helpers
  const newTable = async (): Promise<{ id: string }> => ({ id: (await makeTable(ws, 'alice', `shipments_binding_${++n}`, [colReq('text', { key: 'note' })])).id });
  const draftOf = async (workflowId: string): Promise<string> => {
    const d = await as('alice').post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = async (versionId: string): Promise<void> => {
    const r = await as('alice').post(`/v1/workflow-versions/${versionId}/publish`).send({});
    expect([r.status, r.body.code, r.body.details ?? r.body.message]).toEqual([200, undefined, undefined]);
  };
  const withHold = async (d: string): Promise<void> => {
    expect((await as('alice').post(`/v1/workflow-versions/${d}/states`).send({ key: 'hold', name: 'Hold', kind: 'normal' })).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${d}/transitions`).send({ key: 'park', name: 'Park', fromStateKey: 'review', toStateKey: 'hold' })).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${d}/transitions`).send({ key: 'release', name: 'Release', fromStateKey: 'hold', toStateKey: 'done' })).status).toBeLessThan(300);
  };
  /** v1 (start, review, done) archived, v2 (adds hold) published; bound to `tableId` unless omitted. */
  const pair = async (over: { tableId?: string; policy?: 'manual' | 'on_create' } = {}) => {
    const k = ++n;
    const w = await makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${k}`,
      states: STATES as never,
      transitions: TRANSITIONS as never,
      ...(over.tableId ? { binding: { tableId: over.tableId, statusColumn: { key: `stage_${k}`, label: 'Stage' }, startPolicy: over.policy ?? 'manual' } } : {}),
    });
    const v2 = await draftOf(w.workflowId);
    await withHold(v2);
    await publish(v2);
    return { workflowId: w.workflowId, v1: w.versionId, v2, stageKey: `stage_${k}` };
  };
  const unpublish = (versionId: string, fallback: 'auto' | 'none' = 'auto') => svc.unpublish(ctx, versionId, { fallback });
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;
  const statusColumnOf = async (workflowId: string): Promise<string> => ((await as('alice').get(`/v1/workflows/${workflowId}`)).body as { statusColumnId: string }).statusColumnId;
  const optionValues = async (columnId: string): Promise<string[]> =>
    ((await adminSql<{ options: { choices?: { value: string }[] } | null }>(`select options from public.data_columns where id = $1`, [columnId]))[0]!.options?.choices ?? []).map((c) => c.value);
  /** The status column's options check: `null` when it does not exist, else whether Postgres validated it. */
  const optionsCheck = async (columnId: string): Promise<{ validated: boolean } | null> => {
    const r = await adminSql<{ convalidated: boolean }>(`select convalidated from pg_constraint where conname = $1`, [`ck_${hex(columnId)}_opts`]);
    return r[0] ? { validated: r[0].convalidated } : null;
  };
  const runsOf = (workflowId: string) => adminSql<{ id: string; version_id: string; status: string }>(`select id, version_id, status from public.workflow_runs where workflow_id = $1 order by created_at, id`, [workflowId]);
  const addRow = async (tableId: string, note: string): Promise<{ id: string }> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { note } });
    expect([r.status, r.body.code]).toEqual([201, undefined]);
    return r.body as { id: string };
  };
  const startOnRow = async (tableId: string, columnId: string, rowId: string): Promise<RunDTO> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows/${rowId}/runs/${columnId}`).send({ input: {} });
    expect([r.status, r.body.code, r.body.details]).toEqual([201, undefined, undefined]);
    return r.body as RunDTO;
  };
  const fire = async (runId: string, key: string): Promise<void> => {
    const r = await as('alice').post(`/v1/runs/${runId}/transitions/${key}`).send({ input: {} });
    expect([r.status, r.body.code, r.body.details]).toEqual([200, undefined, undefined]);
  };
  const stageOf = async (tableId: string, rowId: string, stageKey: string): Promise<unknown> => {
    const r = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`);
    expect(r.status).toBe(200);
    return ((r.body as { row?: { values: Record<string, unknown> }; values?: Record<string, unknown> }).row?.values ?? (r.body as { values: Record<string, unknown> }).values)[stageKey];
  };
  const drainAll = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await drainQueue('wb_events');
      await drainQueue('wb_jobs');
    }
  };
  const auditRows = (action: string, targetId: string) =>
    adminSql<{ data: Record<string, any> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at, id`, [ws, action, targetId]);

  // ---- tests
  test('bound table: after fallback the status column options equal the fallback states and the check constraint is NOT VALID as before', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const column = await statusColumnOf(p.workflowId);
    expect(await optionValues(column)).toEqual(['start', 'review', 'hold', 'done']);
    expect(await optionsCheck(column)).toEqual({ validated: false });
    const r = await unpublish(p.v2);
    expect(r).toMatchObject({ changed: true, published: { id: p.v1 }, statusSync: 'queued' });
    expect(await optionValues(column)).toEqual(['start', 'review', 'done']);
    expect(await optionsCheck(column)).toEqual({ validated: false });
    // and the check, still enforced on every new write though NOT VALID for old rows, now lists the kept options and not the dropped one
    const def = (await adminSql<{ d: string }>(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = $1`, [`ck_${hex(column)}_opts`]))[0]!.d;
    expect(def).toContain("'done'");
    expect(def).not.toContain("'hold'");
  });

  test('bound table: after none the options are untouched and a row in a state of the retired version can still be moved by its open run', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const column = await statusColumnOf(p.workflowId);
    const row = await addRow(tb.id, 'a');
    const run = await startOnRow(tb.id, column, row.id);
    await fire(run.id, 'submit');
    await fire(run.id, 'park');
    expect(await stageOf(tb.id, row.id, p.stageKey)).toBe('hold');
    const before = await optionValues(column);
    const r = await unpublish(p.v2, 'none');
    expect(r).toMatchObject({ changed: true, published: null, statusSync: 'none', openRuns: 1 });
    expect(await pointerOf(p.workflowId)).toBeNull();
    expect(await optionValues(column)).toEqual(before);
    expect(await optionsCheck(column)).toEqual({ validated: false });
    // the run is on the retired v2 and its row holds 'hold', a state only v2 has: the run still moves it
    expect((await runsOf(p.workflowId))[0]!.version_id).toBe(p.v2);
    await fire(run.id, 'release');
    expect((await runsOf(p.workflowId))[0]!.status).toBe('completed');
    expect(await stageOf(tb.id, row.id, p.stageKey)).toBe('done');
  });

  test('bound table: rows holding a state the fallback lacks make the gate status_state_in_use skip the fallback (pointer null, options untouched)', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const column = await statusColumnOf(p.workflowId);
    const row = await addRow(tb.id, 'a');
    const run = await startOnRow(tb.id, column, row.id);
    await fire(run.id, 'submit');
    await fire(run.id, 'park');
    const before = await optionValues(column);
    const r = await unpublish(p.v2);
    expect(r).toMatchObject({ changed: true, published: null, statusSync: 'none', fallback: { requested: 'auto', versionId: null, skipped: { gates: expect.arrayContaining(['validation']) } } });
    expect(await pointerOf(p.workflowId)).toBeNull();
    expect(await optionValues(column)).toEqual(before);
    // the validation behind the gate is the state still held by a row
    const report = (await as('alice').post(`/v1/workflow-versions/${p.v1}/validate`)).body as { problems: { code: string; path?: string }[] };
    expect(report.problems).toContainEqual(expect.objectContaining({ code: 'status_state_in_use', path: 'states.hold' }));
    const [skipped] = await auditRows('workflow.unpublish_fallback_skipped', p.v2);
    expect(skipped!.data.gates).toContain('validation');
  });

  test('bound table: sync failure shows status_options_drift on validate and PATCH /table-workflows/:id repairs it', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const column = await statusColumnOf(p.workflowId);
    const spy = jest.spyOn(t.app.get(BindingsService), 'syncOptions').mockRejectedValue(new Error('ddl lock timeout'));
    try {
      expect(await unpublish(p.v2)).toMatchObject({ changed: true, published: { id: p.v1 }, statusSync: 'queued' });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    expect(await pointerOf(p.workflowId)).toBe(p.v1);
    expect(await optionValues(column)).toEqual(['start', 'review', 'hold', 'done']); // behind the pointer
    expect((await auditRows('workflow.status_sync_failed', p.v1))[0]!.data).toMatchObject({ workflowId: p.workflowId, tableId: tb.id, columnId: column, error: 'ddl lock timeout' });
    const drift = (await as('alice').post(`/v1/workflow-versions/${p.v1}/validate`)).body as { problems: { level: string; code: string }[] };
    expect(drift.problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'status_options_drift' }));
    const bindingId = (await adminSql<{ id: string }>(`select id from public.table_workflows where workflow_id = $1`, [p.workflowId]))[0]!.id;
    expect((await as('alice').patch(`/v1/table-workflows/${bindingId}`).send({})).status).toBe(200);
    expect(await optionValues(column)).toEqual(['start', 'review', 'done']);
    const fixed = (await as('alice').post(`/v1/workflow-versions/${p.v1}/validate`)).body as { problems: { code: string }[] };
    expect(fixed.problems.map((x) => x.code)).not.toContain('status_options_drift');
  });

  test('bound table: on_create table, create a row after none: row exists, no run, no error; after republish the next row starts a run', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id, policy: 'on_create' });
    await unpublish(p.v2, 'none');
    expect(await pointerOf(p.workflowId)).toBeNull();
    const a = await addRow(tb.id, 'a');
    await drainAll();
    expect(a.id).toBeTruthy();
    expect(await runsOf(p.workflowId)).toEqual([]);
    // republish: a new draft copied from the latest non-draft version, published
    const v3 = await draftOf(p.workflowId);
    await publish(v3);
    expect(await pointerOf(p.workflowId)).toBe(v3);
    await addRow(tb.id, 'b');
    await drainAll();
    const runs = await runsOf(p.workflowId);
    expect(runs.map((r) => r.version_id)).toEqual([v3]);
  });

  describe('the read_as fallback gate refuses an API-key principal as publish does', () => {
    /** v1 and v2 both have a `read_as: workflow` transition reading the notes table. */
    const readAs = async () => {
      const fn = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: `reader_fn_${++n}`, name: 'reader' });
      const fnId = (fn.body as { id: string }).id;
      const fd = (await as('alice').post(`/v1/functions/${fnId}/draft`)).body as { id: string };
      const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
      const checkOut = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } }, required: ['ok'] };
      const code = "(i) => ({ ok: i.open.length === 0, message: 'open rows: ' + i.open.length })";
      expect((await as('alice').put(`/v1/function-versions/${fd.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: { open: [] }, expect: { ok: true, message: 'open rows: 0' } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${fd.id}/publish`)).status).toBe(200);
      const ref = { functionId: fnId, versionId: null, bindings: [{ name: 'open', kind: 'query' as const, table: 'shipment_notes_binding' }] };
      const check = { key: 'c1', label: 'Check', function: ref, message: 'no', severity: 'block' } as NamedCheck;
      const w = await makeWorkflow(ws, 'alice', {
        key: `parcel_intake_${++n}`,
        states: STATES as never,
        transitions: [TRANSITIONS[0], { ...TRANSITIONS[1], readAs: 'workflow', checks: [check] }] as never,
      });
      const v2 = await draftOf(w.workflowId);
      await publish(v2);
      return { workflowId: w.workflowId, v1: w.versionId, v2 };
    };
    const keyCtx = (): TenantContext => ({ workspaceId: ws, actor: { kind: 'system', userId: SEED.users.alice, roles: [], attributes: {}, apiKeyId: '00000000-0000-4000-8000-0000000000f7' }, requestId: 'req-binding-key' });
    const inTx = (c: TenantContext, versionId: string, key: boolean) => db.withTenant(c, (tx) => svc.unpublishInTx(tx, c, versionId, { fallback: 'auto', source: 'config_apply', key }));

    test('key principal: 403 principal_cannot_grant, nothing changes; a person (same call, key false) lands on the fallback', async () => {
      expect(secretsTableId).toBeTruthy();
      const a = await readAs();
      let err: unknown;
      try {
        await inTx(keyCtx(), a.v2, true);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PlatformError);
      expect(err).toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant' } });
      expect(await pointerOf(a.workflowId)).toBe(a.v2);
      expect((await adminSql<{ s: string }>(`select status as s from public.workflow_versions where id = $1`, [a.v2]))[0]!.s).toBe('published');
      expect(await auditRows('workflow.unpublished', a.v2)).toHaveLength(0);
      const ok = await inTx(ctx, a.v2, false);
      expect(ok.result).toMatchObject({ changed: true, published: { id: a.v1 } });
    });

    test('key principal: the actor alone is enough, a caller that forgets key: true is still refused', async () => {
      const a = await readAs();
      await expect(inTx(keyCtx(), a.v2, false)).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant' } });
      expect(await pointerOf(a.workflowId)).toBe(a.v2);
    });

    test('key principal: a fallback that reads nothing as the workflow is still activated', async () => {
      const tb = await newTable();
      const p = await pair({ tableId: tb.id });
      const { result } = await inTx(keyCtx(), p.v2, true);
      expect(result).toMatchObject({ changed: true, published: { id: p.v1 } });
    });
  });
});
