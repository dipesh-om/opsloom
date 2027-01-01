import { type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { afterCommit } from '../../src/db/after-commit';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { DeadJobError } from '../../src/modules/jobs/dead-job.error';
import { EventBus } from '../../src/modules/jobs/event-bus';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import type { PreparedBase } from '../../src/modules/jobs/three-phase';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { drainQueue } from '../support/jobs';
import { outboxDepth, purgeDeadLetters, purgeOutbox } from '../support/outbox';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';

// afterCommit hook (human-approved 2026-09-29, Track P/D/E need): callbacks registered on a DbService transaction or a
// JobContext run once after a SUCCESSFUL commit, in order, outside the transaction; dropped on rollback, on a retried
// attempt that did not commit and on a failed listener savepoint; a failing callback never fails the committed work.
// Own test queue `wb_test_ac` (created here, dropped in afterAll); listeners use the real wb_events queue.

// the otherwise idle outbox queue (queues are implicit now, the outbox only accepts its five names)
const TEST_QUEUE = 'wb_platform' as QueueName;
const ALICE = '11111111-1111-1111-1111-111111111111';
const alice: Actor = { kind: 'user', userId: ALICE, roles: [], attributes: {} };

/** Everything the tests observe, in order. */
const seen: string[] = [];
/** What the callback saw when it ran: a committed marker row (from another connection) and the job's status. */
const marker = async (key: string): Promise<number> =>
  Number((await adminSql<{ n: string }>(`select count(*) n from public.audit_log where target_id = $1`, [key]))[0].n);
const mark = (tx: Transaction<DB>, ws: string, key: string) =>
  sql`insert into public.audit_log (workspace_id, action, target_id) values (${ws}::uuid, 'ac.mark', ${key})`.execute(tx);
const lockTimeout = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03', severity: 'ERROR' });

@QueueConsumer(TEST_QUEUE, { kinds: ['test.ac'] })
class SingleConsumer implements QueueHandler {
  impl: (msg: QueueMessage, ctx: JobContext) => Promise<unknown> = async () => ({});
  onDeadImpl: (ctx: JobContext) => Promise<void> = async () => undefined;
  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    return this.impl(msg, ctx);
  }
  async onDead(_msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    await this.onDeadImpl(ctx);
  }
}

@QueueConsumer(TEST_QUEUE, { kinds: ['test.ac3'] })
class ThreePhaseConsumer implements QueueHandler<PreparedBase, { ok: true }> {
  onPrepare: (tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext) => Promise<void> = async () => undefined;
  onFinish: (tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext) => Promise<unknown> = async () => undefined;
  onDeadImpl: (ctx: JobContext) => Promise<void> = async () => undefined;
  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<PreparedBase> {
    await this.onPrepare(tx, msg, ctx);
    return { requestHash: 'h', idempotent: true };
  }
  async perform(): Promise<{ ok: true }> {
    return { ok: true };
  }
  async finish(tx: Transaction<DB>, _result: unknown, msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    return (await this.onFinish(tx, msg, ctx)) ?? { done: true };
  }
  async onDead(_msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    await this.onDeadImpl(ctx);
  }
}

const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'test.ac': TEST_QUEUE, 'test.ac3': TEST_QUEUE },
  dlqOf: { ...DLQ_OF, [TEST_QUEUE]: 'wb_dlq' },
};
const single = new SingleConsumer();
const threePhase = new ThreePhaseConsumer();

describe('[platform] afterCommit hook', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let ws: string;
  let ctx: TenantContext;
  const keys: string[] = [];
  const newKey = (): string => {
    const k = uuidv7();
    keys.push(k);
    return k;
  };

  async function send(kind: string, key = newKey()): Promise<{ jobId: string; key: string }> {
    const jobId = uuidv7();
    await adminSql(`insert into public.jobs (workspace_id, id, kind, queue, idempotency_key) values ($1, $2, $3, $4, $5)`, [ws, jobId, kind, config.routes[kind], key]);
    const m: QueueMessage = { workspaceId: ws, kind, jobId, idempotencyKey: key, depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    return { jobId, key };
  }
  const jobStatus = async (jobId: string): Promise<string> =>
    (await adminSql<{ status: string }>(`select status from public.jobs where workspace_id = $1 and id = $2`, [ws, jobId]))[0].status;
  // one delivery round (a retry is a new generation, delivered by the next call)
  const runQueue = () => drainQueue(TEST_QUEUE, { ignoreDelay: true, maxRounds: 1 });

  beforeAll(async () => {
    t = await createTestApp({
      providers: [
        { provide: JOBS_CONFIG, useValue: config },
        { provide: SingleConsumer, useValue: single },
        { provide: ThreePhaseConsumer, useValue: threePhase },
      ],
    });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: 'req-ac' };
    const bus = t.app.get(EventBus);
    bus.subscribe(
      'row.created',
      async (m, jc) => {
        if (m.workspaceId !== ws || m.payload !== 'ac') return;
        jc.afterCommit(() => void seen.push('listener-ok'));
      },
      { subscriber: 'ac_ok' },
    );
    bus.subscribe(
      'row.created',
      async (m, jc) => {
        if (m.workspaceId !== ws || m.payload !== 'ac') return;
        jc.afterCommit(() => void seen.push('listener-failed'));
        throw new Error('listener failed');
      },
      { subscriber: 'ac_fail' },
    );
  });

  beforeEach(async () => {
    seen.length = 0;
    single.impl = async () => ({});
    single.onDeadImpl = async () => undefined;
    threePhase.onPrepare = async () => undefined;
    threePhase.onFinish = async () => undefined;
    threePhase.onDeadImpl = async () => undefined;
    await purgeOutbox(TEST_QUEUE);
    await purgeOutbox('wb_events', { workspaceId: ws });
  });

  afterAll(async () => {
    await purgeDeadLetters(keys);
    await purgeOutbox('wb_events', { idempotencyKeys: keys });
    await purgeOutbox(TEST_QUEUE);
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  // ------------------------------------------------------------------------------------------------- DbService

  test('runs after COMMIT: another connection sees the row; it may open its own transaction', async () => {
    const key = newKey();
    let inside = -1;
    let outside = -1;
    const r = await db.withTenant(ctx, async (tx) => {
      await mark(tx, ws, key);
      afterCommit(tx, async () => {
        outside = await marker(key);
        // the connection is free: a callback reading through DbService (like RealtimeService.notify*) works
        await db.withTenantRead(ctx, async (rtx) => void (await sql`select 1`.execute(rtx)));
        seen.push('cb');
      });
      inside = await marker(key);
      return 'value';
    });
    expect(r).toBe('value');
    expect(inside).toBe(0);
    expect(outside).toBe(1);
    expect(seen).toEqual(['cb']);
  });

  test('not run when the transaction rolls back', async () => {
    const key = newKey();
    await expect(
      db.withTenant(ctx, async (tx) => {
        await mark(tx, ws, key);
        afterCommit(tx, () => void seen.push('cb'));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(seen).toEqual([]);
    expect(await marker(key)).toBe(0);
  });

  test('not run when a pre-commit failure rolls the transaction back at the last moment', async () => {
    const { beforeCommit } = await import('../../src/db/pre-commit');
    await expect(
      db.withTenant(ctx, async (tx) => {
        afterCommit(tx, () => void seen.push('cb'));
        beforeCommit(tx, async () => {
          throw new Error('hook failed');
        });
      }),
    ).rejects.toThrow('hook failed');
    expect(seen).toEqual([]);
  });

  test('withDdl lock-timeout retry: only the committed attempt keeps its callbacks, once', async () => {
    let calls = 0;
    await db.withDdl(ctx, null, async (tx) => {
      const n = ++calls;
      afterCommit(tx, () => void seen.push(`attempt${n}`));
      if (n < 3) throw lockTimeout();
    });
    expect(calls).toBe(3);
    expect(seen).toEqual(['attempt3']);
  });

  test('registration order is kept; a throwing or rejecting callback neither stops the others nor fails the commit', async () => {
    const key = newKey();
    const r = await db.withTenant(ctx, async (tx) => {
      await mark(tx, ws, key);
      afterCommit(tx, () => void seen.push('1'));
      afterCommit(tx, () => {
        throw new Error('sync');
      });
      afterCommit(tx, async () => {
        seen.push('3');
        throw new Error('async');
      });
      afterCommit(tx, async () => {
        await new Promise((res) => setTimeout(res, 20));
        seen.push('4');
      });
      afterCommit(tx, () => void seen.push('5'));
      return 7;
    });
    expect(r).toBe(7);
    expect(seen).toEqual(['1', '3', '4', '5']);
    expect(await marker(key)).toBe(1);
  });

  test('a read-only withTenantRead transaction runs its callbacks after commit', async () => {
    await db.withTenantRead(ctx, async (tx) => {
      afterCommit(tx, () => void seen.push('read'));
      await sql`select 1`.execute(tx);
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(['read']);
  });

  test('withUser and withQueue run their callbacks too', async () => {
    await db.withUser(alice, 'req-u', async (tx) => void afterCommit(tx, () => void seen.push('user')));
    await db.withQueue('req-q', async (tx) => void afterCommit(tx, () => void seen.push('queue')));
    expect(seen).toEqual(['user', 'queue']);
  });

  // ------------------------------------------------------------------------------------------------- jobs

  test('single-phase handle: runs once after the job committed (job done, row visible), before the drain returns', async () => {
    const { jobId, key } = await send('test.ac');
    let statusInCb = '';
    let rowsInCb = -1;
    single.impl = async (msg, jc) => {
      await mark(jc.tx, ws, msg.idempotencyKey);
      jc.afterCommit(async () => {
        statusInCb = await jobStatus(jobId);
        rowsInCb = await marker(key);
        seen.push('cb');
      });
      return {};
    };
    expect(await runQueue()).toBe(1);
    expect(seen).toEqual(['cb']);
    expect([statusInCb, rowsInCb]).toEqual(['done', 1]);
  });

  test('single-phase handle: not run when the handler throws; the retry runs its own callbacks once on success', async () => {
    const { jobId } = await send('test.ac');
    let attempt = 0;
    single.impl = async (_msg, jc) => {
      const n = ++attempt;
      jc.afterCommit(() => void seen.push(`attempt${n}`));
      if (n === 1) throw new Error('first attempt fails');
      return {};
    };
    await runQueue();
    expect(seen).toEqual([]);
    expect(await jobStatus(jobId)).toBe('failed');
    await runQueue();
    expect(seen).toEqual(['attempt2']);
    expect(await jobStatus(jobId)).toBe('done');
    await runQueue();
    expect(seen).toEqual(['attempt2']);
  });

  test('a throwing job callback is logged and never fails or retries the committed job', async () => {
    const { jobId } = await send('test.ac');
    single.impl = async (_msg, jc) => {
      jc.afterCommit(() => {
        throw new Error('push failed');
      });
      jc.afterCommit(() => void seen.push('after'));
      return {};
    };
    await runQueue();
    expect(seen).toEqual(['after']);
    expect(await jobStatus(jobId)).toBe('done');
    expect(await outboxDepth(TEST_QUEUE)).toBe(0);
  });

  test('onDead: callbacks registered in the dead-letter transaction run once after it commits', async () => {
    const { jobId } = await send('test.ac');
    single.impl = async (_msg, jc) => {
      jc.afterCommit(() => void seen.push('handler-lost'));
      throw new DeadJobError('nope');
    };
    single.onDeadImpl = async (jc) => jc.afterCommit(() => void seen.push('on-dead'));
    await runQueue();
    expect(await jobStatus(jobId)).toBe('dead');
    expect(seen).toEqual(['on-dead']);
  });

  test('onDead that registers a callback then throws in the finish transaction: the rolled-back attempt\'s callback is dropped, the after-commit rerun\'s runs once', async () => {
    const { jobId } = await send('test.ac3');
    let n = 0;
    threePhase.onFinish = async () => ({ reason: 'permanent' });
    threePhase.onDeadImpl = async (jc) => {
      const attempt = ++n;
      jc.afterCommit(() => void seen.push(`on-dead${attempt}`));
      if (attempt === 1) throw new Error('on-dead failed');
    };
    await runQueue();
    expect(await jobStatus(jobId)).toBe('dead');
    expect(n).toBe(2);
    expect(seen).toEqual(['on-dead2']);
  });

  test('three-phase: prepare and finish callbacks belong to their own transactions', async () => {
    const { jobId, key } = await send('test.ac3');
    let statusAtFinishCb = '';
    threePhase.onPrepare = async (_tx, _m, jc) => jc.afterCommit(() => void seen.push('prepare'));
    threePhase.onFinish = async (tx, m, jc) => {
      await mark(tx, ws, m.idempotencyKey);
      jc.afterCommit(async () => {
        statusAtFinishCb = await jobStatus(jobId);
        seen.push(`finish:${await marker(key)}`);
      });
    };
    await runQueue();
    expect(seen).toEqual(['prepare', 'finish:1']);
    expect(statusAtFinishCb).toBe('done');
  });

  test('three-phase: a throwing finish rolls back and drops its callbacks; the retry runs them once', async () => {
    const { jobId } = await send('test.ac3');
    let n = 0;
    threePhase.onFinish = async (_tx, _m, jc) => {
      const attempt = ++n;
      jc.afterCommit(() => void seen.push(`finish${attempt}`));
      if (attempt === 1) throw new Error('finish failed');
    };
    await runQueue();
    expect(seen).toEqual([]);
    expect(await jobStatus(jobId)).toBe('failed');
    await runQueue();
    expect(seen).toEqual(['finish2']);
  });

  test("EventBus: a failed listener's callbacks are dropped, its successful sibling's are kept", async () => {
    const key = newKey();
    const m: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: 'ac' };
    await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    await drainQueue('wb_events', { ignoreDelay: true, maxRounds: 1 });
    expect(seen).toEqual(['listener-ok']);
    const rows = await adminSql<{ subscriber: string; status: string }>(
      // only this test's listeners: createTestApp boots the whole AppModule, whose own subscribers (Track P `collab.follows`) also write rows
      `select subscriber, status from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and subscriber in ('ac_ok', 'ac_fail') order by subscriber`,
      [ws, key],
    );
    expect(rows).toEqual([
      { subscriber: 'ac_fail', status: 'failed' },
      { subscriber: 'ac_ok', status: 'done' },
    ]);
    // the kept message redelivers only the failed listener: its callback is dropped again, the done one does not re-run
    await drainQueue('wb_events', { ignoreDelay: true, maxRounds: 1 });
    expect(seen).toEqual(['listener-ok']);
  });
});
