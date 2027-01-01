// SP2-03 item 4: GET /v1/runs/:id lists each post-action job with the transition it belongs to and a scrubbed outcome of its
// connector call(s) (status, counts, error class, duration, ledger call id), never the job payload or any call input/output.
import type { RunDetailDTO, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, colReq, makeConnector, makeOperation, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';

const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
const strIn = (key: string, required = false) => ({ key, label: key, type: 'string' as const, required });

describe('[engine] run detail: connector outcome per post-action job', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let tableId: string;
  let seq = 0;

  const runWith = async (inputs: Record<string, unknown>, retry: { max: number; backoff: 'fixed'; baseSeconds: number } | null): Promise<string> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `outcome_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done' }],
      emitters: [{ emitOn: 'transition', transitionKey: 'approve', target: 'connector', config: { operation: 'erp.create_vendor', inputs: { name: '$.row.name', ...inputs } }, ...NO_HOOKS, retry }],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
    });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme-Outcome' } });
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    const runId = (started.body as RunDTO).id;
    expect((await as('alice').post(`/v1/runs/${runId}/transitions/approve`).send({ input: {}, confirmWarnings: true })).status).toBe(200);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 10 });
    return runId;
  };
  const detail = async (runId: string) => {
    const r = await as('alice').get(`/v1/runs/${runId}`);
    expect(r.status).toBe(200);
    return r.body as RunDetailDTO & { jobs: Record<string, unknown>[] };
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    tableId = (await makeTable(ws, 'alice', 'outcome_vendors', [colReq('text', { key: 'name' })])).id;
    const c = await makeConnector(ws, { key: 'erp', baseUrl: mocks.url, authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'sk_live_Outcome+1/x!' }).expect(204);
    const control = [strIn('fail'), strIn('status')];
    const query = { fail: '{{inputs.fail}}', status: '{{inputs.status}}' };
    await makeOperation(c.id, { key: 'create_vendor', method: 'POST', path: '/erp/vendors', query, body: { name: '{{inputs.name}}' }, inputs: [strIn('name', true), ...control], idempotent: true });
  });
  beforeEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await mocks?.close();
    await t?.close();
  });

  test('a job that needed three calls: its transition and a scrubbed ok outcome with the failed-call count', async () => {
    const d = await detail(await runWith({ fail: '2' }, { max: 5, backoff: 'fixed', baseSeconds: 1 }));
    const job = d.jobs.find((j) => j.kind === 'connector')!;
    expect(job).toMatchObject({ transitionKey: 'approve', emitOn: 'transition', stateKey: null });
    expect(job.connectorCall).toEqual({ operation: 'erp.create_vendor', outcome: 'ok', httpStatus: 200, errorClass: null, calls: 3, failedCalls: 2, durationMs: expect.any(Number), callId: expect.any(String) });
  });

  test('a permanent 400: failed, http_400, and nothing of the payload, inputs or output rides along', async () => {
    const d = await detail(await runWith({ status: '400' }, null));
    const job = d.jobs.find((j) => j.kind === 'connector')!;
    expect(job.connectorCall).toMatchObject({ operation: 'erp.create_vendor', outcome: 'failed', httpStatus: 400, errorClass: 'http_400', calls: 1, failedCalls: 1 });
    expect(Object.keys(job.connectorCall as object).sort()).toEqual(['callId', 'calls', 'durationMs', 'errorClass', 'failedCalls', 'httpStatus', 'operation', 'outcome']);
    expect(job).not.toHaveProperty('payload');
    expect(JSON.stringify(job.connectorCall)).not.toContain('Acme-Outcome');
  });
});
