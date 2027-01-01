import { type QueueMessage, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { purgeOutbox } from '../support/outbox';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED, type SeedUser } from '../support/tokens';

// Track N Task 4: JobsService.enqueue is a transactional outbox on public.queue_outbox (N-1, C1/N-5).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keys: string[] = [];

/** A QueueMessage for `ws` with a fresh idempotency key (remembered for cleanup). */
function msg(ws: string, kind: string): QueueMessage {
  const idempotencyKey = uuidv7();
  keys.push(idempotencyKey);
  return { workspaceId: ws, kind, jobId: uuidv7(), idempotencyKey, depth: 0, rootRunId: null, payload: {} };
}

const actorOf = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: [], attributes: {} });
const ctxOf = (user: SeedUser, ws: string): TenantContext => ({ workspaceId: ws, actor: actorOf(user), requestId: `req-${uuidv7()}` });

const countByKey = async (queue: string, key: string): Promise<number> =>
  Number((await adminSql<{ n: string }>(`select count(*) n from public.queue_outbox where queue = $1 and message->>'idempotencyKey' = $2`, [queue, key]))[0].n);

describe('[platform] JobsService.enqueue', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
  });
  afterAll(async () => {
    for (const q of ['wb_jobs', 'wb_events']) await purgeOutbox(q, { idempotencyKeys: keys });
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a message enqueued in a committed tenant transaction is in the outbox with the QueueMessage body', async () => {
    const ws = await makeWorkspace('alice');
    const m = msg(ws.id, 'notify');
    const id = await db.withTenant(ctxOf('alice', ws.id), (tx) => jobs.enqueue(tx, m));
    expect(id).toMatch(UUID);
    const [row] = await adminSql<{ message: unknown; vt: Date }>(`select message, available_at vt from public.queue_outbox where queue = 'wb_jobs' and id = $1::uuid`, [id]);
    expect(row.message).toEqual(m);
    // no delay: visible now
    expect(row.vt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test('the kind picks the queue: row.created goes to wb_events', async () => {
    const ws = await makeWorkspace('alice');
    const m = msg(ws.id, 'row.created');
    const id = await db.withTenant(ctxOf('alice', ws.id), (tx) => jobs.enqueue(tx, m));
    const rows = await adminSql(`select 1 from public.queue_outbox where queue = 'wb_events' and id = $1::uuid and message->>'idempotencyKey' = $2`, [id, m.idempotencyKey]);
    expect(rows).toHaveLength(1);
    expect(await countByKey('wb_jobs', m.idempotencyKey)).toBe(0);
  });

  test('a rolled-back transaction leaves no message (outbox)', async () => {
    const ws = await makeWorkspace('alice');
    const m = msg(ws.id, 'notify');
    let sentId: string | null = null;
    await expect(
      db.withTenant(ctxOf('alice', ws.id), async (tx) => {
        sentId = await jobs.enqueue(tx, m);
        throw new Error('boom after enqueue');
      }),
    ).rejects.toThrow('boom after enqueue');
    expect(sentId).toMatch(UUID); // the send itself ran, inside the transaction
    expect(await countByKey('wb_jobs', m.idempotencyKey)).toBe(0);
  });

  test('delaySeconds sets available_at in the future', async () => {
    const ws = await makeWorkspace('alice');
    const id = await db.withTenant(ctxOf('alice', ws.id), (tx) => jobs.enqueue(tx, msg(ws.id, 'timer'), { delaySeconds: 30 }));
    const [row] = await adminSql<{ ahead: boolean }>(`select available_at > now() + interval '25 seconds' ahead from public.queue_outbox where queue = 'wb_jobs' and id = $1::uuid`, [id]);
    expect(row.ahead).toBe(true);
  });

  test('a negative or fractional delay is refused', async () => {
    const ws = await makeWorkspace('alice');
    for (const delaySeconds of [-1, 1.5, Number.NaN]) {
      await expect(db.withTenant(ctxOf('alice', ws.id), (tx) => jobs.enqueue(tx, msg(ws.id, 'notify'), { delaySeconds }))).rejects.toMatchObject({
        code: 'validation_failed',
      });
    }
  });

  test('a tenant transaction cannot enqueue for another workspace', async () => {
    const m = msg(SEED.ws.globex, 'notify');
    await expect(db.withTenant(ctxOf('carol', SEED.ws.acme), (tx) => jobs.enqueue(tx, m))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await countByKey('wb_jobs', m.idempotencyKey)).toBe(0);
  });

  test('a worker transaction cannot enqueue for another workspace; for its own it can', async () => {
    const other = msg(SEED.ws.globex, 'notify');
    await expect(db.withWorker(SEED.ws.acme, 'req-w', (tx) => jobs.enqueue(tx, other))).rejects.toMatchObject({ code: 'forbidden' });
    const own = msg(SEED.ws.acme, 'notify');
    await db.withWorker(SEED.ws.acme, 'req-w', (tx) => jobs.enqueue(tx, own));
    expect(await countByKey('wb_jobs', own.idempotencyKey)).toBe(1);
  });

  test('a withQueue transaction (no claims) cannot enqueue for any workspace', async () => {
    const m = msg(SEED.ws.acme, 'notify');
    await expect(db.withQueue('req-q', (tx) => jobs.enqueue(tx, m))).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('a malformed message is refused before sending', async () => {
    const { workspaceId: _omit, ...noWs } = msg(SEED.ws.acme, 'notify');
    await expect(
      db.withTenant(ctxOf('carol', SEED.ws.acme), (tx) => jobs.enqueue(tx, noWs as unknown as QueueMessage)),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await countByKey('wb_jobs', noWs.idempotencyKey)).toBe(0);
  });

  test('a workspace id that is not a uuid is refused as validation_failed (not a database cast error)', async () => {
    await expect(db.withTenant(ctxOf('carol', SEED.ws.acme), (tx) => jobs.enqueue(tx, msg('not-a-uuid', 'notify')))).rejects.toMatchObject({
      code: 'validation_failed',
    });
  });

  test('an unknown kind is refused', async () => {
    await expect(db.withTenant(ctxOf('carol', SEED.ws.acme), (tx) => jobs.enqueue(tx, msg(SEED.ws.acme, 'nope')))).rejects.toThrow(
      'unknown_kind: nope',
    );
  });
});
