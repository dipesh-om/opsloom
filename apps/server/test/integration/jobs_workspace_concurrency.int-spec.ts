import { type QueueMessage, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { drainQueue } from '../support/jobs';
import { outboxRows, purgeDeadLetters, purgeOutbox } from '../support/outbox';

// FF1: perWorkspaceConcurrency is enforced in Redis. Real app, real Redis limiter, real BullmqRunner.process (driven in-process by drainQueue).
const TEST_QUEUE = 'wb_platform' as QueueName;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@QueueConsumer(TEST_QUEUE, { kinds: ['test.conc'], perWorkspaceConcurrency: 1 })
class ConcConsumer implements QueueHandler {
  running = new Map<string, number>();
  peak = new Map<string, number>();
  overlap = 0;
  handled = 0;
  async handle(msg: QueueMessage, _ctx: JobContext): Promise<unknown> {
    const n = (this.running.get(msg.workspaceId) ?? 0) + 1;
    this.running.set(msg.workspaceId, n);
    this.peak.set(msg.workspaceId, Math.max(this.peak.get(msg.workspaceId) ?? 0, n));
    if ([...this.running.entries()].filter(([w, c]) => w !== msg.workspaceId && c > 0).length > 0) this.overlap++;
    await sleep(250);
    this.running.set(msg.workspaceId, n - 1);
    this.handled++;
    return { ok: true };
  }
}

const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'test.conc': TEST_QUEUE },
  dlqOf: { ...DLQ_OF, [TEST_QUEUE]: 'wb_dlq' },
};
const consumer = new ConcConsumer();

describe('[platform] per-workspace job concurrency (FF1)', () => {
  let t: TestApp;
  let jobs: JobsService;
  let db: DbService;
  let a: string;
  let b: string;
  const keys: string[] = [];

  async function send(workspaceId: string) {
    const jobId = uuidv7();
    const idempotencyKey = uuidv7();
    keys.push(idempotencyKey);
    await adminSql(`insert into public.jobs (workspace_id, id, kind, queue, idempotency_key) values ($1, $2, 'test.conc', $3, $4)`, [workspaceId, jobId, TEST_QUEUE, idempotencyKey]);
    const m: QueueMessage = { workspaceId, kind: 'test.conc', jobId, idempotencyKey, depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(workspaceId, 'req-conc', (tx) => jobs.enqueue(tx, m));
    return jobId;
  }

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: JOBS_CONFIG, useValue: config }, { provide: ConcConsumer, useValue: consumer }] });
    jobs = t.app.get(JobsService);
    db = t.app.get(DbService);
    a = (await makeWorkspace('alice', { bob: 'member' })).id;
    b = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await purgeDeadLetters(keys);
    await purgeOutbox(TEST_QUEUE, { workspaceId: a });
    await purgeOutbox(TEST_QUEUE, { workspaceId: b });
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('three jobs of one workspace run one at a time while another workspace runs alongside; the delays spend no attempt', async () => {
    const ids = [await send(a), await send(a), await send(a)];
    const other = await send(b);
    await drainQueue(TEST_QUEUE, { maxRounds: 1 });
    expect(consumer.handled).toBe(4);
    expect(consumer.peak.get(a)).toBe(1); // before the fix all three ran at once
    expect(consumer.overlap).toBeGreaterThanOrEqual(1);
    for (const id of [...ids, other]) {
      const [row] = await adminSql<{ status: string; attempts: number }>(`select status, attempts from public.jobs where id = $1`, [id]);
      expect(row).toEqual({ status: 'done', attempts: 0 });
    }
    expect((await outboxRows(TEST_QUEUE, 'consumed', { workspaceId: a })).every((r) => r.message._wbAttempts === undefined)).toBe(true);
  });
});
