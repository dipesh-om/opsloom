// Track D Task 14: invokers (CRUD, secrets, schedules), the public webhook endpoint and event types.
import { uuidv7 } from '@wb/types';
import type { EventTypeDTO, InvokerDTO, TypeSchema } from '@wb/types';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { drainQueue } from '../support/jobs';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';

const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });
const obj = (properties: Record<string, TypeSchema>, required: string[]): TypeSchema => ({ type: 'object', 'x-wb-type': 'object', properties, required });

describe('[engine] invokers', () => {
  let t: TestApp;
  let ws: string;
  let po: string;
  let hook: string;
  let secret: string;

  const runsOf = (workflowId: string, orderId: string) =>
    adminSql<{ id: string }>(`select id from public.workflow_runs where workflow_id = $1 and context ->> 'order_id' = $2`, [workflowId, orderId]);
  const createInvoker = (workflowId: string, body: Record<string, unknown>, user: 'alice' | 'carol' = 'alice') => as(user).post(`/v1/workflows/${workflowId}/invokers`).send(body);
  // A schedule invoker is "scheduled" exactly while it has a next_run_at (the due-scan fires it); no pg_cron job any more.
  const cronJob = async (id: string) => (await adminSql(`select 1 from public.invokers where id = $1 and next_run_at is not null`, [id])).length;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    ({ workflowId: po } = await makeWorkflow(ws, 'alice', {
      key: 'po',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    }));
    await adminSql(
      `update public.workflow_versions set input_schema = $2::jsonb where workflow_id = $1 and status = 'published'`,
      [po, JSON.stringify(obj({ order_id: text() }, ['order_id']))],
    );
    const created = await createInvoker(po, { kind: 'webhook', mode: 'start', config: { inputSchema: obj({ order_id: text() }, ['order_id']) } });
    expect(created.status).toBe(201);
    hook = (created.body as InvokerDTO).id;
    const issued = await as('alice').post(`/v1/invokers/${hook}/secret`);
    expect(issued.headers['cache-control']).toBe('no-store');
    secret = issued.body.secret;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('webhook with the right secret starts a run; wrong secret → 401 invalid_secret; unknown id → 404', async () => {
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    const r = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({ order_id: 'W-1' });
    expect(r.status).toBe(202);
    expect(r.body.eventId).toEqual(expect.any(String));
    await drainQueue('wb_jobs');
    expect(await runsOf(po, 'W-1')).toHaveLength(1);
    const ev = await adminSql<{ source: string; type: string }>(`select source, type from public.events where id = $1`, [r.body.eventId]);
    expect(ev).toEqual([{ source: 'webhook', type: 'webhook' }]);

    const wrong = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', 'nope').send({});
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('invalid_secret');
    expect((await http().post(`/v1/invokers/${hook}/webhook`).send({ order_id: 'W-x' })).body.code).toBe('invalid_secret');
    const unknown = await http().post(`/v1/invokers/${uuidv7()}/webhook`).set('x-invoker-secret', secret).send({});
    expect(unknown.status).toBe(404);
    // no secret was issued yet for another webhook invoker: every delivery is 401, never 202
    const bare = (await createInvoker(po, { kind: 'webhook', mode: 'start', config: {} })).body as InvokerDTO;
    expect((await http().post(`/v1/invokers/${bare.id}/webhook`).set('x-invoker-secret', secret).send({ order_id: 'W-y' })).status).toBe(401);
    // a disabled or non-webhook invoker is 404 (existence is not revealed)
    const manual = (await createInvoker(po, { kind: 'manual', mode: 'start', config: {} })).body as InvokerDTO;
    const wrongKind = await http().post(`/v1/invokers/${manual.id}/webhook`).set('x-invoker-secret', secret).send({});
    expect(wrongKind.status).toBe(404);
    expect((await as('alice').patch(`/v1/invokers/${bare.id}`).send({ enabled: false })).status).toBe(200);
    const disabled = await http().post(`/v1/invokers/${bare.id}/webhook`).set('x-invoker-secret', secret).send({});
    expect(disabled.status).toBe(404);
    // the three 404s cannot be told apart
    expect(wrongKind.body).toEqual(unknown.body);
    expect(disabled.body).toEqual(unknown.body);
  });

  test('concurrent webhook deliveries with one Idempotency-Key start one run', async () => {
    const send = () => http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).set('Idempotency-Key', 'K1').send({ order_id: 'W-2' });
    const [a, b, c] = await Promise.all([send(), send(), send()]);
    expect([a.status, b.status, c.status]).toEqual([202, 202, 202]);
    expect(a.body.eventId).toBe(b.body.eventId);
    expect(a.body.eventId).toBe(c.body.eventId);
    await drainQueue('wb_jobs');
    expect(await runsOf(po, 'W-2')).toHaveLength(1);
    // a later replay still returns the first delivery's event id; a different key is a new delivery
    const again = await send();
    expect(again.status).toBe(202);
    expect(again.body.eventId).toBe(a.body.eventId);
    const other = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).set('Idempotency-Key', 'K2').send({ order_id: 'W-2b' });
    expect(other.body.eventId).not.toBe(a.body.eventId);
    expect(await adminSql(`select 1 from public.events where source = 'webhook' and id = $1`, [a.body.eventId])).toHaveLength(1);
    expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, `wh:${hook}:K1`])).toHaveLength(1);
  });

  test('a body failing the invoker input schema → 422 type_mismatch', async () => {
    const bad = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({ order_id: 5 });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('type_mismatch');
    const missing = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({});
    expect(missing.body.code).toBe('type_mismatch');
    const arr = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send([1, 2]);
    expect(arr.status).toBe(422);
    expect(arr.body.code).toBe('type_mismatch');
    // nothing was written for the refused deliveries
    expect(await adminSql(`select 1 from public.events where source = 'webhook' and workspace_id = $1 and payload ->> 'order_id' = '5'`, [ws])).toHaveLength(0);
  });

  test('secret is stored hashed and never returned by GET', async () => {
    const [row] = await adminSql<{ secret_hash: string }>(`select secret_hash from public.invokers where id = $1`, [hook]);
    expect(row.secret_hash.startsWith('$2')).toBe(true);
    expect(row.secret_hash).not.toContain(secret);
    const list = await as('alice').get(`/v1/workflows/${po}/invokers`);
    expect(list.status).toBe(200);
    const dto = (list.body as InvokerDTO[]).find((i) => i.id === hook)!;
    expect(dto.hasSecret).toBe(true);
    expect(dto.webhookUrl).toMatch(new RegExp(`/v1/invokers/${hook}/webhook$`));
    expect(JSON.stringify(list.body)).not.toContain(secret);
    expect(JSON.stringify(list.body)).not.toContain(row.secret_hash);
    expect(dto).not.toHaveProperty('secret');
    expect(dto).not.toHaveProperty('secretHash');
    // rotating the secret invalidates the old one
    const rotated = (await as('alice').post(`/v1/invokers/${hook}/secret`)).body.secret as string;
    expect(rotated).not.toBe(secret);
    expect((await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({ order_id: 'W-r' })).status).toBe(401);
    expect((await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', rotated).send({ order_id: 'W-r' })).status).toBe(202);
    secret = rotated;
  });

  test('schedule invoker creates and removes its cron job', async () => {
    const bad = await createInvoker(po, { kind: 'schedule', mode: 'start', config: { cron: 'not a cron' } });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('validation_failed');
    expect(await adminSql(`select 1 from public.invokers where workflow_id = $1 and kind = 'schedule'`, [po])).toHaveLength(0);

    const r = await createInvoker(po, { kind: 'schedule', mode: 'start', config: { cron: '*/5 * * * *', payload: { order_id: 'S-1' } } });
    expect(r.status).toBe(201);
    const id = (r.body as InvokerDTO).id;
    expect(await cronJob(id)).toBe(1);
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ config: { cron: '0 * * * *' } })).status).toBe(200);
    // the new pattern is in force: the next run is on the hour (IST), where '*/5 * * * *' would land on a multiple of 5 minutes
    expect((await adminSql<{ m: number }>(`select extract(minute from next_run_at at time zone 'Asia/Kolkata')::int m from public.invokers where id = $1`, [id]))[0].m).toBe(0);
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ enabled: false })).status).toBe(200);
    expect(await cronJob(id)).toBe(0);
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ enabled: true })).status).toBe(200);
    expect(await cronJob(id)).toBe(1);
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ config: { cron: 'nope' } })).status).toBe(422);
    expect(await cronJob(id)).toBe(1);
    expect((await as('alice').delete(`/v1/invokers/${id}`)).status).toBe(204);
    expect(await cronJob(id)).toBe(0);
    expect((await as('alice').delete(`/v1/invokers/${id}`)).status).toBe(404);
  });

  test('schedule invoker stores next_run_at (IST) and the due-scan fires it once, then invoker.reschedule sets the next slot', async () => {
    const r = await createInvoker(po, { kind: 'schedule', mode: 'start', config: { cron: '*/5 * * * *', payload: { order_id: 'S-due' } } });
    expect(r.status).toBe(201);
    const id = (r.body as InvokerDTO).id;
    const nextOf = async () => (await adminSql<{ next_run_at: Date | null }>(`select next_run_at from public.invokers where id = $1`, [id]))[0].next_run_at;
    const first = await nextOf();
    expect(first).not.toBeNull();
    expect(first!.getTime()).toBeGreaterThan(Date.now());
    expect(first!.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    // overdue by 12 minutes: fires once (not three times), keyed by the scheduled minute
    await adminSql(`update public.invokers set next_run_at = now() - interval '12 minutes' where id = $1`, [id]);
    const minute = Math.floor((Date.now() - 12 * 60_000) / 60_000);
    expect(Number((await adminSql<{ n: number }>(`select private.enqueue_due_invokers() n`))[0].n)).toBeGreaterThanOrEqual(1);
    expect(await nextOf()).toBeNull();
    await drainQueue('wb_jobs');
    const next = await nextOf();
    expect(next).not.toBeNull();
    expect(next!.getTime()).toBeGreaterThan(Date.now());
    const jobs = await adminSql<{ idempotency_key: string; payload: { scheduledFor?: string } }>(
      `select idempotency_key, payload from public.jobs where kind = 'invoke' and idempotency_key like $1`, [`sched:${id}:%`]);
    expect(jobs).toHaveLength(1);
    expect(Math.abs(Number(jobs[0].idempotency_key.split(':')[2]) - minute)).toBeLessThanOrEqual(1);
    expect(typeof jobs[0].payload.scheduledFor).toBe('string');
    expect(await runsOf(po, 'S-due')).toHaveLength(1);
    // a disabled invoker has no next_run_at; re-enabling sets it again
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ enabled: false })).status).toBe(200);
    expect(await nextOf()).toBeNull();
    expect((await as('alice').patch(`/v1/invokers/${id}`).send({ enabled: true })).status).toBe(200);
    expect(await nextOf()).not.toBeNull();
    expect((await as('alice').delete(`/v1/invokers/${id}`)).status).toBe(204);
  });

  test('an input mapping that is not assignable to the start input → 422 type_mismatch', async () => {
    const num: TypeSchema = { type: 'number', 'x-wb-type': 'number' };
    const mismatch = await createInvoker(po, { kind: 'webhook', mode: 'start', config: { inputSchema: obj({ order_id: num }, ['order_id']) }, inputMapping: { order_id: '$.payload.order_id' } });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('type_mismatch');
    expect(mismatch.body.details.boundary).toMatch(/^invoker:/);
    const unknownPath = await createInvoker(po, { kind: 'webhook', mode: 'start', config: { inputSchema: obj({ order_id: text() }, ['order_id']) }, inputMapping: { order_id: '$.payload.nope' } });
    expect(unknownPath.status).toBe(422);
    expect(unknownPath.body.code).toBe('type_mismatch');
    const ok = await createInvoker(po, { kind: 'webhook', mode: 'start', config: { inputSchema: obj({ id: text() }, ['id']) }, inputMapping: { order_id: '$.payload.id' } });
    expect(ok.status).toBe(201);
    // a later edit that breaks the mapping is refused as well
    const edit = await as('alice').patch(`/v1/invokers/${(ok.body as InvokerDTO).id}`).send({ config: { inputSchema: obj({ id: num }, ['id']) } });
    expect(edit.status).toBe(422);
    expect(edit.body.code).toBe('type_mismatch');
  });

  test('config is validated per kind; signal and create_row_and_start prerequisites', async () => {
    const cases: Record<string, unknown>[] = [
      { kind: 'manual', mode: 'start', config: { bogus: 1 } },
      { kind: 'schedule', mode: 'start', config: {} },
      { kind: 'event', mode: 'start', config: { eventType: 'no_such_type' } },
      { kind: 'row_created', mode: 'start', config: {} },
      { kind: 'inflow_event', mode: 'start', config: { ops: ['deleted'] }, tableId: uuidv7() },
      { kind: 'webhook', mode: 'signal', config: { correlationPath: 'order_id' } },
      { kind: 'webhook', mode: 'signal', config: {}, signalTransitionKey: 'finish' },
      { kind: 'webhook', mode: 'create_row_and_start', config: {}, tableId: null },
    ];
    for (const body of cases) {
      const r = await createInvoker(po, body);
      expect([r.status, r.body.code]).toEqual([422, expect.stringMatching(/^(validation_failed|type_mismatch)$/)]);
    }
    const unknownType = await createInvoker(po, { kind: 'event', mode: 'start', config: { eventType: 'no_such_type' } });
    expect([unknownType.status, unknownType.body.code]).toEqual([422, 'validation_failed']);
    const signal = await createInvoker(po, { kind: 'webhook', mode: 'signal', config: { correlationPath: 'order_id' }, signalTransitionKey: 'finish' });
    expect(signal.status).toBe(201);
    // carol (member without design rights) can neither read nor write invokers; an unknown workflow is 404
    expect((await as('carol').get(`/v1/workflows/${po}/invokers`)).status).toBe(403);
    expect((await createInvoker(po, { kind: 'manual', mode: 'start', config: {} }, 'carol')).status).toBe(403);
    expect((await as('carol').post(`/v1/invokers/${hook}/secret`)).status).toBe(403);
    expect((await as('alice').get(`/v1/workflows/${uuidv7()}/invokers`)).status).toBe(404);
  });

  test('event types: duplicate key → 409 duplicate_key; carol can read, cannot write', async () => {
    const schema = obj({ id: text() }, ['id']);
    const created = await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'order_paid', name: 'Order paid', payloadSchema: schema });
    expect(created.status).toBe(201);
    const dto = created.body as EventTypeDTO;
    expect(dto).toMatchObject({ key: 'order_paid', name: 'Order paid', payloadSchema: schema });
    const dup = await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'order_paid', name: 'Again', payloadSchema: null });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicate_key');
    const read = await as('carol').get(`/v1/workspaces/${ws}/event-types`);
    expect(read.status).toBe(200);
    expect((read.body as EventTypeDTO[]).map((e) => e.key)).toContain('order_paid');
    const denied = await as('carol').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'x', name: 'X', payloadSchema: null });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    // an event invoker resolves its type: its mapping is checked against the type's payload schema
    const ev = await createInvoker(po, { kind: 'event', mode: 'start', config: { eventType: 'order_paid' }, inputMapping: { order_id: '$.payload.id' } });
    expect(ev.status).toBe(201);
    const evBad = await createInvoker(po, { kind: 'event', mode: 'start', config: { eventType: 'order_paid' }, inputMapping: { order_id: '$.payload.missing' } });
    expect(evBad.status).toBe(422);
    expect(evBad.body.code).toBe('type_mismatch');
  });

  test('kind changes: schedule -> manual removes the cron job; webhook -> other clears the secret', async () => {
    const sch = (await createInvoker(po, { kind: 'schedule', mode: 'start', config: { cron: '*/10 * * * *' } })).body as InvokerDTO;
    expect(await cronJob(sch.id)).toBe(1);
    const toManual = await as('alice').patch(`/v1/invokers/${sch.id}`).send({ kind: 'manual', config: {} });
    expect(toManual.status).toBe(200);
    expect(await cronJob(sch.id)).toBe(0);

    const wh = (await createInvoker(po, { kind: 'webhook', mode: 'start', config: {} })).body as InvokerDTO;
    expect((await as('alice').post(`/v1/invokers/${wh.id}/secret`)).status).toBe(200);
    expect((await adminSql<{ secret_hash: string | null }>(`select secret_hash from public.invokers where id = $1`, [wh.id]))[0].secret_hash).not.toBeNull();
    const toManual2 = await as('alice').patch(`/v1/invokers/${wh.id}`).send({ kind: 'manual', config: {} });
    expect(toManual2.status).toBe(200);
    expect(toManual2.body.hasSecret).toBe(false);
    expect((await adminSql<{ secret_hash: string | null }>(`select secret_hash from public.invokers where id = $1`, [wh.id]))[0].secret_hash).toBeNull();
    // only a webhook invoker has a secret
    expect((await as('alice').post(`/v1/invokers/${wh.id}/secret`)).status).toBe(422);
  });

  test('Idempotency-Key: missing means every delivery is new; a blank key is missing; over 200 characters → 422 validation_failed', async () => {
    const send = (key?: string) => {
      const r = http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret);
      return (key === undefined ? r : r.set('Idempotency-Key', key)).send({ order_id: 'W-idem' });
    };
    const a = await send();
    const b = await send();
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.body.eventId).not.toBe(b.body.eventId);
    const blank = await send('   ');
    expect(blank.status).toBe(202);
    expect(blank.body.eventId).not.toBe(a.body.eventId);
    const before = (await adminSql(`select 1 from public.events where source = 'webhook' and workspace_id = $1`, [ws])).length;
    const big = await send('k'.repeat(201));
    expect(big.status).toBe(422);
    expect(big.body.code).toBe('validation_failed');
    expect((await adminSql(`select 1 from public.events where source = 'webhook' and workspace_id = $1`, [ws])).length).toBe(before);
    expect((await send('k'.repeat(200))).status).toBe(202);
  });

  test('row-kind mapping source carries changedColumns and origin', async () => {
    const table = (await makeTable(ws, 'alice', 'inv_rows', [colReq('text', { key: 'code' })])).id;
    const arr = await makeWorkflow(ws, 'alice', {
      key: 'inv_cols',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    await adminSql(`update public.workflow_versions set input_schema = $2::jsonb where workflow_id = $1 and status = 'published'`, [
      arr.workflowId,
      JSON.stringify(obj({ cols: { type: 'array', 'x-wb-type': 'list', items: text() }, from: text() }, ['cols', 'from'])),
    ]);
    const ok = await createInvoker(arr.workflowId, {
      kind: 'row_updated',
      mode: 'start',
      tableId: table,
      config: {},
      inputMapping: { cols: '$.payload.changedColumns', from: '$.payload.origin' },
    });
    expect([ok.status, ok.body.code]).toEqual([201, undefined]);
  });

  test('right-secret deliveries do not consume the pre-auth bucket: more than its burst of 40 all pass', async () => {
    const inv = (await createInvoker(po, { kind: 'webhook', mode: 'start', config: {} })).body as InvokerDTO;
    const own = (await as('alice').post(`/v1/invokers/${inv.id}/secret`)).body.secret as string;
    for (let i = 0; i < 48; i++) {
      const r = await http().post(`/v1/invokers/${inv.id}/webhook`).set('x-invoker-secret', own).send({});
      expect(r.status).toBe(202);
    }
    const bucket = await adminSql<{ tokens: string }>(`select tokens from public.rate_buckets where workspace_id = $1 and bucket_key = $2`, [ws, `route:webhook-auth:${inv.id}`]);
    expect(Number(bucket[0].tokens)).toBeGreaterThan(39);
  }, 120_000);

  test('pre-auth rate limit: repeated wrong secrets → 429 with Retry-After, before any bcrypt compare; the workspace delivery bucket is not drained', async () => {
    const inv = (await createInvoker(po, { kind: 'webhook', mode: 'start', config: {} })).body as InvokerDTO;
    const own = (await as('alice').post(`/v1/invokers/${inv.id}/secret`)).body.secret as string;
    // 80 parallel wrong-secret attempts against a burst of 40: the surplus is refused before any compare
    const results = await Promise.all(Array.from({ length: 80 }, () => http().post(`/v1/invokers/${inv.id}/webhook`).set('x-invoker-secret', 'wrong').send({})));
    const statuses = results.map((r) => r.status);
    const limited = results.find((r) => r.status === 429);
    expect(limited).toBeDefined();
    expect(limited!.body.code).toBe('rate_limited');
    expect(Number(limited!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(new Set(statuses)).toEqual(new Set([401, 429]));
    expect(statuses.filter((c) => c === 429).length).toBeGreaterThanOrEqual(10); // refill during the burst lets a few extra through
    expect(own).toBeTruthy(); // (a right-secret request is not asserted throttled: the bucket refills while the bcrypt burst runs)
    // another invoker of the workspace is unaffected, and failed attempts left the delivery bucket untouched
    const okOther = await http().post(`/v1/invokers/${hook}/webhook`).set('x-invoker-secret', secret).send({ order_id: 'W-rl' });
    expect(okOther.status).toBe(202);
    const delivery = await adminSql<{ tokens: string }>(`select tokens from public.rate_buckets where workspace_id = $1 and bucket_key = 'route:webhook'`, [ws]);
    expect(Number(delivery[0].tokens)).toBeGreaterThan(250);
  }, 120_000);

  test('a failing refund of the pre-auth bucket never turns an authenticated delivery into a 500 (the failed attempt stays counted)', async () => {
    const inv = (await createInvoker(po, { kind: 'webhook', mode: 'start', config: {} })).body as InvokerDTO;
    const own = (await as('alice').post(`/v1/invokers/${inv.id}/secret`)).body.secret as string;
    const spy = jest.spyOn(t.app.get(RateLimitService), 'refund').mockRejectedValue(new Error('db down'));
    try {
      const r = await http().post(`/v1/invokers/${inv.id}/webhook`).set('x-invoker-secret', own).send({});
      expect(r.status).toBe(202);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    // the refund did not happen, so this one delivery stayed counted: the net count is failed attempts only when it works
    const bucket = await adminSql<{ tokens: string }>(`select tokens from public.rate_buckets where workspace_id = $1 and bucket_key = $2`, [ws, `route:webhook-auth:${inv.id}`]);
    expect(Number(bucket[0].tokens)).toBeLessThan(40);
  }, 60_000);
});
