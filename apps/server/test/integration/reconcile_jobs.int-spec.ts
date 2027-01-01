import { uuidv7 } from '@wb/types';
import { Client } from 'pg';
import { DbService } from '../../src/db/db.service';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';

// Track N Task 13a (Rev 7 H9): private.reconcile_jobs() against concurrent writers, on the real database. The pgTAP
// suite (rev7_hardening) pins the single-session rules; this file pins what only two sessions can show.


async function client(): Promise<Client> {
  const c = new Client({
    connectionString: process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT,
    application_name: 'wb-test-reconcile',
  });
  await c.connect();
  return c;
}

describe('[platform] private.reconcile_jobs under concurrency (Rev 7 H9)', () => {
  const clients: Client[] = [];
  let t: TestApp;
  let db: DbService;
  let jobsSvc: JobsService;
  beforeAll(async () => {
    t = await createTestApp(); // makeWorkspace creates through the API
    db = t.app.get(DbService);
    jobsSvc = t.app.get(JobsService);
  });
  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => undefined);
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('a stale in_flight job locked by a live transaction is skipped, not waited on', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const [locked, free] = [uuidv7(), uuidv7()];
    await adminSql(
      `insert into public.jobs (workspace_id, id, kind, queue, status, phase, idempotency_key, updated_at) values
         ($1, $2, 'connector', 'wb_jobs', 'pending', 'in_flight', 'rc-locked', now() - interval '4 minutes'),
         ($1, $3, 'connector', 'wb_jobs', 'pending', 'in_flight', 'rc-free', now() - interval '4 minutes')`,
      [ws, locked, free],
    );
    const [holder, reconciler] = [await client(), await client()];
    clients.push(holder, reconciler);
    await holder.query('begin');
    await holder.query(`select 1 from public.jobs where workspace_id = $1 and id = $2 for update`, [ws, locked]);
    await reconciler.query(`set statement_timeout = '5s'`);
    try {
      await reconciler.query('select private.reconcile_jobs()');
    } finally {
      await holder.query('rollback');
    }
    const phases = await adminSql<{ idempotency_key: string; phase: string }>(
      `select idempotency_key, phase from public.jobs where workspace_id = $1 order by idempotency_key`,
      [ws],
    );
    await adminSql(`delete from public.queue_outbox where queue = 'wb_jobs' and message->>'workspaceId' = $1`, [ws]);
    expect(phases).toEqual([
      { idempotency_key: 'rc-free', phase: 'reconcile' },
      { idempotency_key: 'rc-locked', phase: 'in_flight' },
    ]);
  }, 30_000);

  test('a job enqueued through JobsService.enqueue (jobs.msg_id recorded) is not re-sent by reconcile_jobs', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const jobId = uuidv7();
    const key = `rc-enq-${jobId}`;
    await adminSql(
      `insert into public.jobs (workspace_id, id, kind, queue, status, run_after, idempotency_key)
       values ($1, $2, 'notify', 'wb_jobs', 'pending', now() - interval '1 minute', $3)`,
      [ws, jobId, key],
    );
    const sent = await db.withWorker(ws, 'req-rc-enq', (tx) =>
      jobsSvc.enqueue(tx, { workspaceId: ws, kind: 'notify', jobId, idempotencyKey: key, depth: 0, rootRunId: null, payload: {} }),
    );
    await adminSql('select private.reconcile_jobs()');
    const copies = await adminSql<{ id: string }>(`select id::text id from public.queue_outbox where queue = 'wb_jobs' and message->>'jobId' = $1`, [jobId]);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_jobs' and message->>'workspaceId' = $1`, [ws]);
    expect(copies.map((c) => c.id)).toEqual([sent]); // one outbox row: reconcile does not re-send (the ledger's msg_id stays null)
  }, 30_000);
});
