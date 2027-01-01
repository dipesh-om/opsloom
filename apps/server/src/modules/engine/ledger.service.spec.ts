import type { JobsService } from '../jobs/jobs.service';
import { BullmqTransport } from '../jobs/bullmq-transport';
import { fakeDb } from '../jobs/bullmq-test-harness';
import { LedgerService } from './ledger.service';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const JOB = '0190aaaa-bbbb-7ccc-8ddd-00000000000a';
const OLD = '0190aaaa-bbbb-7ccc-8ddd-00000000000b';

describe('[platform] LedgerService.retry (jobs.msg_id is always null under BullMQ)', () => {
  const setup = (status: string, extra: Record<string, unknown> = {}) => {
    const h = fakeDb((s) => {
      if (s.includes('from public.queue_outbox') && s.includes('job_id')) return [{ id: OLD, queue: 'wb_jobs' }];
      if (s.includes('from public.jobs') && s.includes('for update')) return [{ id: JOB, kind: 'invoke', queue: 'wb_jobs', status, phase: 'pending', idempotency_key: 'k', depth: 0, root_run_id: null, payload: {}, trace_id: null, payload_expired_at: null, ...extra }];
      return [{ id: JOB, status: 'pending' }];
    });
    const transport = { lockMessage: jest.fn().mockResolvedValue(0), cancel: jest.fn().mockResolvedValue(undefined) };
    const enqueue = jest.fn().mockResolvedValue(undefined);
    const ledger = new LedgerService(h.db, { enqueue } as unknown as JobsService, transport as unknown as BullmqTransport);
    return { ledger, transport, enqueue, h };
  };

  test('a failed job: the waiting outbox row found by job_id is locked and cancelled before the fresh message is enqueued', async () => {
    const { ledger, transport, enqueue } = setup('failed');
    await ledger.retry({ workspaceId: WS } as never, JOB);
    expect(transport.lockMessage).toHaveBeenCalledWith(expect.anything(), { queue: 'wb_jobs', msgId: OLD, workspaceId: WS });
    expect(transport.cancel).toHaveBeenCalledWith(expect.anything(), { queue: 'wb_jobs', msgId: OLD, workspaceId: WS });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test('a dead job leaves its (already terminal) rows alone and still enqueues the fresh message', async () => {
    const { ledger, transport, enqueue } = setup('dead');
    await ledger.retry({ workspaceId: WS } as never, JOB);
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test('a job whose payload was scrubbed (90 days) is 409 payload_expired, nothing cancelled or enqueued', async () => {
    const { ledger, transport, enqueue } = setup('dead', { payload_expired_at: '2026-01-01T00:00:00Z' });
    await expect(ledger.retry({ workspaceId: WS } as never, JOB)).rejects.toMatchObject({ code: 'payload_expired' });
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('the retry re-enqueues under the job\'s own trace', async () => {
    const TRACE = '0190aaaa-bbbb-7ccc-8ddd-0000000000ff';
    const { ledger, enqueue } = setup('dead', { trace_id: TRACE });
    await ledger.retry({ workspaceId: WS } as never, JOB);
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ traceId: TRACE }), {});
  });

  test('a job with no trace is re-enqueued untraced (the requester\'s trace is not taken)', async () => {
    const { ledger, enqueue } = setup('dead');
    await ledger.retry({ workspaceId: WS } as never, JOB);
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ traceId: expect.anything() }), { untraced: true });
  });
});
