import { fakeDb } from '../jobs/bullmq-test-harness';
import { bindTrace } from '../../db/trace-binding';
import { LedgerService } from './ledger.service';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const CALL = '0190aaaa-bbbb-7ccc-8ddd-0000000000c1';
const RUN = '0190aaaa-bbbb-7ccc-8ddd-0000000000d1';
const TRACE = '0190aaaa-bbbb-7ccc-8ddd-0000000000e1';
const ROW = { operation_id: null, connector_key: 'c', operation_key: 'o', table_id: null, row_id: null, context: 'manual', inputs: {}, ok: true, status_code: 200, output: {}, error: null, duration_ms: 1 };

describe('[integrations] LedgerService.log trace links', () => {
  const run = async (traced: boolean, runId: string | null) => {
    const h = fakeDb((s) => (/insert into .*integration_calls/.test(s) ? [{ id: CALL }] : s.includes('count(*)') ? [{ n: '0' }] : []));
    const ledger = new LedgerService(h.db);
    const ctx = { workspaceId: WS, actor: { kind: 'service' }, requestId: 'r' } as never;
    await h.db.withWorker(WS, 'r', async (tx) => {
      if (traced) bindTrace(tx, { traceId: TRACE, causedBy: { kind: 'job', id: '0190aaaa-bbbb-7ccc-8ddd-0000000000f1' } });
      await ledger.log(ctx, { ...ROW, run_id: runId } as never, tx);
    });
    return h.log.filter((s) => s.sql.includes('trace_links') && s.sql.includes('insert'));
  };

  it('links the call from the running step and from its run', async () => {
    const inserts = await run(true, RUN);
    expect(inserts).toHaveLength(2);
    expect(inserts.map((s) => JSON.stringify(s.params))).toEqual([expect.stringContaining('"job"'), expect.stringContaining(RUN)]);
  });

  it('writes no link without a bound trace', async () => {
    expect(await run(false, RUN)).toHaveLength(0);
  });
});
