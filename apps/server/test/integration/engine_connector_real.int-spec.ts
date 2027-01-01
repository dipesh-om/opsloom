// Track D follow-up (Tasks 13 / 13b on Track O's services): the connector post-action through the REAL IntegrationsService
// (prepareCall / performCall / finishCall under the workflow's service identity) against the mock ERP, with a bearer secret in
// the Vault. The fake-driven cases of transition_pipeline.int-spec.ts keep the fault injection (crash after perform, pending
// upstream); these prove the real seam: classification, the ledger row, the idempotency key and that no secret leaks.
import type { EmitterInput, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeConnector, makeOperation, makeTable, makeWorkflow, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';
import { POST_ACTION_EXECUTOR } from '../../src/modules/engine/automation/post-action-executor.port';
import { SqlPreCallLedger } from '../../src/modules/engine/pipeline/pre-call.port';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { SEED } from '../support/tokens';
import { dataSchemaOf } from '../support/physical';

const SECRET = 'sk_live_EngineReal+7/q!';
const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
const strIn = (key: string, required = false) => ({ key, label: key, type: 'string' as const, required });

describe('[engine] connector post-actions through the real IntegrationsService', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let tableId: string;
  let seq = 0;
  let connectorId = '';
  let vendorRef = '';
  let noteRef = '';

  const physical = async (): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const colOf = async (key: string): Promise<string> => `"${(await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]))[0].physical_name}"`;
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const jobOf = async (runId: string) =>
    (await adminSql<{ status: string; attempts: number; dead_reason: string | null; idempotency_key: string }>(`select status, attempts, dead_reason, idempotency_key from public.jobs where run_id = $1 and kind = 'connector'`, [runId]))[0];
  const calls = (runId: string) =>
    adminSql<{ context: string; ok: boolean; status_code: number | null; actor_id: string | null }>(
      `select context, ok, status_code, actor_id from public.integration_calls where run_id = $1 order by created_at, id`,
      [runId],
    );
  const erpStats = async (key: string): Promise<{ calls: number; created: number }> => (await fetch(`${mocks.url}/erp/stats/${encodeURIComponent(key)}`)).json() as never;
  const noteCalls = async (): Promise<number> => ((await (await fetch(`${mocks.url}/erp/notes/stats`)).json()) as { calls: number }).calls;

  const workflowWith = async (operation: string, inputs: Record<string, unknown>, over: Partial<EmitterInput> = {}): Promise<{ run: string; rowId: string }> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `real_erp_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'awaiting', name: 'Awaiting', kind: 'normal' },
        { key: 'erp_sync_failed', name: 'ERP sync failed', kind: 'final' },
      ],
      transitions: [
        { key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'awaiting' },
        { key: 'erp_failed', name: 'ERP failed', fromStateKey: 'awaiting', toStateKey: 'erp_sync_failed', systemOnly: true },
      ],
      emitters: [
        {
          emitOn: 'transition',
          transitionKey: 'approve',
          target: 'connector',
          config: { operation, inputs: { name: '$.row.name', ...inputs } },
          ...NO_HOOKS,
          onFailure: { notify: ['ops'], fireTransition: 'erp_failed' },
          ...over,
        },
      ],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
    });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme' } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    if (started.status !== 201) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.body)}`);
    return { run: (started.body as RunDTO).id, rowId: row.body.id as string };
  };
  const approve = async (runId: string): Promise<void> => {
    const r = await as('alice').post(`/v1/runs/${runId}/transitions/approve`).send({ input: {}, confirmWarnings: true });
    expect(r.status).toBe(200);
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp();
    expect(t.app.get(POST_ACTION_EXECUTOR)).toBeInstanceOf(IntegrationsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
    tableId = (await makeTable(ws, 'alice', 'real_erp_vendors', [colReq('text', { key: 'name' }), colReq('text', { key: 'erp_id' })])).id;
    const c = await makeConnector(ws, { key: 'erp', baseUrl: mocks.url, authType: 'bearer' });
    connectorId = c.id;
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const control = [strIn('fail'), strIn('status'), strIn('retryAfter'), strIn('echoAuth')];
    const query = { fail: '{{inputs.fail}}', status: '{{inputs.status}}', retryAfter: '{{inputs.retryAfter}}', echoAuth: '{{inputs.echoAuth}}' };
    const vendor = await makeOperation(c.id, { key: 'create_vendor', method: 'POST', path: '/erp/vendors', query, body: { name: '{{inputs.name}}' }, inputs: [strIn('name', true), ...control], idempotent: true });
    const note = await makeOperation(c.id, { key: 'create_note', method: 'POST', path: '/erp/notes', query, body: { name: '{{inputs.name}}' }, inputs: [strIn('name', true), ...control], idempotent: false });
    vendorRef = `erp.${vendor.key}`;
    noteRef = `erp.${note.key}`;
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/erp/notes`, { method: 'DELETE' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await mocks?.close();
    await t?.close();
  });

  test('write_back stores the ERP id once; the ledger row is the service identity\'s post_action call', async () => {
    const { run, rowId } = await workflowWith(vendorRef, {}, { writeBack: { 'body.erp_id': { column: 'erp_id' } } });
    await approve(run);
    await drainQueue('wb_jobs');
    const job = await jobOf(run);
    expect(job).toMatchObject({ status: 'done', attempts: 0 });
    const [{ v }] = await adminSql<{ v: string }>(`select ${await colOf('erp_id')} as v from ${await physical()} where id = $1`, [rowId]);
    expect(v).toMatch(/^ERP-/);
    expect(await calls(run)).toEqual([{ context: 'post_action', ok: true, status_code: 200, actor_id: null }]);
    expect(await erpStats(job.idempotency_key)).toEqual({ calls: 1, created: 1 });
  });

  test('503 twice then 200 retries with one Idempotency-Key: three ledger rows, one vendor', async () => {
    const { run, rowId } = await workflowWith(vendorRef, { fail: '2' }, { retry: { max: 5, backoff: 'fixed', baseSeconds: 1 }, writeBack: { 'body.erp_id': { column: 'erp_id' } } });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 10 });
    const job = await jobOf(run);
    expect(job).toMatchObject({ status: 'done', attempts: 2 });
    expect((await calls(run)).map((c) => c.status_code)).toEqual([503, 503, 200]);
    expect(await erpStats(job.idempotency_key)).toEqual({ calls: 3, created: 1 });
    const [{ v }] = await adminSql<{ v: string }>(`select ${await colOf('erp_id')} as v from ${await physical()} where id = $1`, [rowId]);
    expect(v).toMatch(/^ERP-/);
  });

  const setEnabled = async (enabled: boolean): Promise<void> => {
    await as('alice').patch(`/v1/connectors/${connectorId}`).send({ enabled }).expect(200);
  };

  test('SP-CB-02: a post-action against a switched-off connector is dead at once (no retry), sends nothing, and does not fire when the connector is switched back on', async () => {
    await setEnabled(false);
    try {
      const { run } = await workflowWith(vendorRef, {}, { retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } });
      await approve(run);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await jobOf(run)).toMatchObject({ status: 'dead', attempts: 1 });
      expect(await calls(run)).toEqual([]);
      await setEnabled(true);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await jobOf(run)).toMatchObject({ status: 'dead', attempts: 1 });
      expect(await calls(run)).toEqual([]);
      expect(await erpStats((await jobOf(run)).idempotency_key)).toEqual({ calls: 0, created: 0 });
    } finally {
      await setEnabled(true);
    }
  });

  test('SP-CB-02: a recent pre-call answer in the ledger is not reused while the connector is switched off', async () => {
    const { run } = await workflowWith(vendorRef, {});
    const [op] = await adminSql<{ key: string }>(`select o.key from public.connector_operations o where o.connector_id = $1 and o.key = 'create_vendor'`, [connectorId]);
    await adminSql(
      `insert into public.integration_calls (workspace_id, connector_key, operation_key, run_id, context, inputs, ok, status_code, output) values ($1, 'erp', $2, $3, 'pre_call', '{}'::jsonb, true, 200, '{"ok":true}'::jsonb)`,
      [ws, op.key, run],
    );
    const ledger = t.app.get(SqlPreCallLedger, { strict: false });
    const ctx = { workspaceId: ws, requestId: 'req-reuse', actor: { kind: 'workflow' as const, userId: null, roles: [], attributes: {} } };
    const ask = () => ledger.findReusable(ctx, { runId: run, operation: vendorRef, inputs: {}, maxAgeMinutes: 10 });
    expect(await ask()).not.toBeNull();
    await setEnabled(false);
    try {
      expect(await ask()).toBeNull();
    } finally {
      await setEnabled(true);
    }
    expect(await ask()).not.toBeNull();
  });

  test('a 400 is permanent: dead at once, one ledger row, on_failure runs (notification and the fallback transition)', async () => {
    const { run } = await workflowWith(vendorRef, { status: '400' }, { retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await jobOf(run)).toMatchObject({ status: 'dead', attempts: 1 });
    expect(await calls(run)).toEqual([{ context: 'post_action', ok: false, status_code: 400, actor_id: null }]);
    expect(await stateOf(run)).toBe('erp_sync_failed');
    const n = await adminSql(`select 1 from public.notifications where workspace_id = $1 and user_id = $2 and kind = 'action_failed' and run_id = $3`, [ws, SEED.users.bob, run]);
    expect(n).toHaveLength(1);
    // the emitter's fallback is audited too: the system acts (no actor), the move names no failed transition (a post-action failed, not a transition)
    const audits = await adminSql<{ actor_id: string | null; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = 'run.fallback_fire' and target_id = $2`, [ws, run]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_id).toBeNull();
    expect(audits[0]!.data).toMatchObject({ transition: 'erp_failed', via: 'fallback' });
    expect(audits[0]!.data).not.toHaveProperty('failedTransition');
    const [h] = await adminSql<{ steps: { key?: string; message?: string; detail?: Record<string, unknown> }[] }>(`select steps from public.run_history where run_id = $1 and transition_key = 'erp_failed'`, [run]);
    expect(h!.steps.find((s) => s.key === 'fallback')).toMatchObject({ message: 'Fired by the system as the configured fallback of a failed post-action', detail: { via: 'fallback' } });
  });

  test('a 500 on a NON-idempotent operation is unknown: never re-sent, dead reconcile_failed, on_failure once', async () => {
    const { run } = await workflowWith(noteRef, { status: '500' }, { retry: { max: 3, backoff: 'fixed', baseSeconds: 1 } });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await jobOf(run)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
    expect(await noteCalls()).toBe(1);
    expect(await stateOf(run)).toBe('erp_sync_failed');
  });

  /** Every place a run leaves data behind: jobs (payload, result, last_error), history, ledger, notifications and the run. */
  const dumpOf = async (run: string): Promise<string> =>
    (
      await adminSql<{ t: string }>(
        `select (select coalesce(string_agg(j::text || coalesce(j.last_error, ''), ''), '') from public.jobs j where run_id = $1)
             || (select coalesce(string_agg(h::text, ''), '') from public.run_history h where run_id = $1)
             || (select coalesce(string_agg(c::text, ''), '') from public.integration_calls c where run_id = $1)
             || (select coalesce(string_agg(n::text, ''), '') from public.notifications n where run_id = $1)
             || (select r::text from public.workflow_runs r where id = $1) as t`,
        [run],
      )
    )[0].t;
  const noSecretIn = (dump: string): void => {
    expect(dump.length).toBeGreaterThan(100);
    for (const form of [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1), Buffer.from(SECRET).toString('base64')]) expect(dump).not.toContain(form);
  };
  const erpRequests = async (): Promise<{ key: string | null; authorization: string | null }[]> => (await fetch(`${mocks.url}/erp/requests`)).json() as Promise<{ key: string | null; authorization: string | null }[]>;

  test('the connector secret is sent as a Bearer header but is in no job payload, history step, run, ledger row or notification', async () => {
    const { run } = await workflowWith(vendorRef, { fail: '1' }, { retry: { max: 3, backoff: 'fixed', baseSeconds: 1 } });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 10 });
    const job = await jobOf(run);
    // the ERP really received the credential on every attempt (a leak test that never sent it would pass for nothing)
    const sent = (await erpRequests()).filter((r) => r.key === job.idempotency_key);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.every((r) => r.authorization === `Bearer ${SECRET}`)).toBe(true);
    noSecretIn(await dumpOf(run));
  });

  test('a 4xx whose body echoes the Authorization header is scrubbed: the secret reaches no stored row, error, notification or job', async () => {
    const { run } = await workflowWith(vendorRef, { status: '400', echoAuth: '1' }, { retry: { max: 3, backoff: 'fixed', baseSeconds: 1 } });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 10 });
    const job = await jobOf(run);
    expect(job).toMatchObject({ status: 'dead' });
    const sent = (await erpRequests()).filter((r) => r.key === job.idempotency_key);
    expect(sent).toHaveLength(1);
    expect(sent[0].authorization).toBe(`Bearer ${SECRET}`);
    expect(await calls(run)).toEqual([{ context: 'post_action', ok: false, status_code: 400, actor_id: null }]);
    noSecretIn(await dumpOf(run));
  });
});
