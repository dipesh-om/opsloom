// LIM-UNPUBLISH-T5: every start path honors the pointer, and the start race. A retired version never gets a new run (API, bound-row start, webhook, schedule
// tick, event / row_created / row_updated invokers, create_row_and_start, on_create and on_condition bindings, adoption, jobs queued before the unpublish),
// the open run on it still completes (signal), and `#start` takes `for key share` on the `workflows` row so a start and a publish/unpublish/column rename
// serialise without a `40P01` (spec §6.1, §6.5). Fictional data only (parcel_intake, shipments). Tag `[engine]`.
import { randomUUID } from 'node:crypto';
import type { InvokerDTO, RunDTO } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { sql } from 'kysely';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { UnpublishService } from '../../src/modules/engine/engine.service';
import { StartRunService } from '../../src/modules/engine/pipeline/start-run.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STATES = [
  { key: 'start', name: 'Start', kind: 'initial' },
  { key: 'done', name: 'Done', kind: 'final' },
];
const TRANSITIONS = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];

describe('[engine] every start path and the start race', () => {
  let t: TestApp;
  let db: DbService;
  let svc: UnpublishService;
  let starts: StartRunService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    db = t.app.get(DbService);
    svc = t.app.get(UnpublishService);
    starts = t.app.get(StartRunService);
    jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-starts' };
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // ---- helpers
  const newTable = async (): Promise<{ id: string; noteColumnId: string }> => {
    const tb = await makeTable(ws, 'alice', `shipments_starts_${++n}`, [colReq('text', { key: 'note' })]);
    return { id: tb.id, noteColumnId: tb.columns.find((c) => c.key === 'note')!.id };
  };
  /** A published parcel_intake workflow, bound to `tableId` (with `policy`) or unbound. */
  const wf = (over: { tableId?: string; policy?: 'manual' | 'on_create' | 'on_condition'; correlationPath?: string } = {}) => {
    const k = ++n;
    return makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${k}`,
      states: STATES as never,
      transitions: TRANSITIONS as never,
      ...(over.tableId ? { binding: { tableId: over.tableId, statusColumn: { key: `stage_${k}`, label: 'Stage' }, startPolicy: over.policy ?? 'manual' } } : {}),
    }).then(async (w) => {
      if (over.correlationPath) await adminSql(`update public.workflows set correlation_path = $2 where id = $1`, [w.workflowId, over.correlationPath]);
      return w;
    });
  };
  const draftOf = async (workflowId: string): Promise<string> => {
    const d = await as('alice').post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = (versionId: string) => as('alice').post(`/v1/workflow-versions/${versionId}/publish`).send({});
  /** v1 archived, v2 published. */
  const pair = async (over: Parameters<typeof wf>[0] = {}) => {
    const w = await wf(over);
    const v2 = await draftOf(w.workflowId);
    expect((await publish(v2)).status).toBe(200);
    return { workflowId: w.workflowId, v1: w.versionId, v2 };
  };
  const unpublish = (versionId: string, fallback: 'auto' | 'none' = 'auto') => svc.unpublish(ctx, versionId, { fallback });
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;
  const runsOf = (workflowId: string) => adminSql<{ id: string; version_id: string; status: string }>(`select id, version_id, status from public.workflow_runs where workflow_id = $1 order by created_at, id`, [workflowId]);
  const versionOfRun = async (runId: string): Promise<string> => (await adminSql<{ v: string }>(`select version_id as v from public.workflow_runs where id = $1`, [runId]))[0]!.v;
  const versionsOfRuns = async (workflowId: string): Promise<string[]> => (await runsOf(workflowId)).map((r) => r.version_id);
  const jobOf = async (key: string) => (await adminSql<{ status: string; result: Record<string, unknown> | null }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]))[0];
  const queueInvoke = (invokerId: string, key: string, payload: Record<string, unknown>) =>
    db.withWorker(ws, `starts-${randomUUID()}`, (tx) => t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: key, payload: { invokerId, payload }, rootRunId: null, depth: 1 }));
  const invokerRow = async (workflowId: string, kind: string, mode: string, opts: { tableId?: string | null; config?: object; signalKey?: string } = {}): Promise<string> =>
    (
      await adminSql<{ id: string }>(
        `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, table_id, signal_transition_key) values ($1, $2, $3, $4, $5::jsonb, $6, $7) returning id`,
        [ws, workflowId, kind, mode, JSON.stringify(opts.config ?? {}), opts.tableId ?? null, opts.signalKey ?? null],
      )
    )[0]!.id;
  const apiInvoker = async (workflowId: string, body: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/invokers`).send(body);
    expect([r.status, r.body.code]).toEqual([201, undefined]);
    return (r.body as InvokerDTO).id;
  };
  const startApi = (workflowId: string, body: Record<string, unknown> = { input: {} }) => as('alice').post(`/v1/workflows/${workflowId}/runs`).send(body);
  const drainAll = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await drainQueue('wb_events');
      await drainQueue('wb_jobs');
    }
  };

  // lock-wait helpers (the pattern of lim_unpublish_locks.int-spec.ts: scoped to this test's own sessions)
  const waitersOf = async (seeds: number[]): Promise<number> =>
    Number(
      (
        await adminSql<{ n: string }>(
          `with recursive w(pid) as (
             select a.pid from pg_stat_activity a where a.wait_event_type = 'Lock' and pg_blocking_pids(a.pid) && $1::int[]
             union
             select a.pid from pg_stat_activity a, w where a.wait_event_type = 'Lock' and pg_blocking_pids(a.pid) @> array[w.pid]
           ) select count(*)::text as n from w`,
          [seeds],
        )
      )[0]!.n,
    );
  const waitForWaiters = async (seeds: number[], count: number): Promise<void> => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      if ((await waitersOf(seeds)) >= count) return;
      await sleep(40);
    }
    throw new Error(`timed out waiting for ${count} sessions blocked on ${seeds.join(',')}`);
  };
  const deferred = (): { promise: Promise<void>; release: () => void } => {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
  };
  const noDeadlock = (body: unknown): void => expect(JSON.stringify(body)).not.toMatch(/40P01|deadlock/i);
  /** A start (service-level) kept open, uncommitted, until `release()`; it has inserted its run when `started` resolves. */
  const holdingStart = (workflowId: string, bound: false | Record<string, unknown> = false) => {
    const gate = deferred();
    const started = deferred();
    let pid = 0;
    let runId = '';
    const done = db.withTenant(ctx, async (tx) => {
      pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]!.pid;
      const out = await starts.startInTx(tx, ctx, { workflowId, input: {}, startedBy: ctx.actor.userId, ...(bound ? { createRow: bound } : {}) });
      runId = out.run!.id;
      started.release();
      await gate.promise;
    });
    done.then(started.release, started.release);
    return { done, started: started.promise, release: gate.release, pid: () => pid, runId: () => runId };
  };
  /** An unpublish kept open, uncommitted, until `release()`. */
  const holdingUnpublish = (versionId: string) => {
    const gate = deferred();
    const started = deferred();
    let pid = 0;
    const done = db.withTenant(ctx, async (tx) => {
      pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]!.pid;
      await svc.unpublishInTx(tx, ctx, versionId, { fallback: 'auto', source: 'api' });
      started.release();
      await gate.promise;
    });
    done.then(started.release, started.release);
    return { done, started: started.promise, release: gate.release, pid: () => pid };
  };

  // ---- the paths, before and after
  test('start (API) after unpublish to fallback uses the fallback version; after none returns cannot_start', async () => {
    const p = await pair();
    const before = await startApi(p.workflowId);
    expect([before.status, await versionOfRun((before.body as RunDTO).id)]).toEqual([201, p.v2]);
    await unpublish(p.v2);
    const fb = await startApi(p.workflowId);
    expect([fb.status, await versionOfRun((fb.body as RunDTO).id)]).toEqual([201, p.v1]);
    await unpublish(p.v1);
    expect(await pointerOf(p.workflowId)).toBeNull();
    const none = await startApi(p.workflowId);
    expect([none.status, none.body.code]).toEqual([403, 'cannot_start']);
    // the open run on the retired v2 completes
    const open = (await runsOf(p.workflowId)).find((r) => r.version_id === p.v2)!;
    const moved = await as('alice').post(`/v1/runs/${open.id}/transitions/finish`).send({ input: {} });
    expect([moved.status, moved.body.code]).toEqual([200, undefined]);
    expect((await runsOf(p.workflowId)).find((r) => r.id === open.id)!.status).toBe('completed');
    expect((await versionsOfRuns(p.workflowId)).filter((v) => v === p.v2)).toHaveLength(1);
  });

  test('start (bound row route) after unpublish to none returns cannot_start; after fallback runs on the fallback', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${p.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = async (): Promise<string> => ((await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { note: 'a' } })).body as { id: string }).id;
    await unpublish(p.v2);
    const ok = await as('alice').post(`/v1/tables/${tb.id}/rows/${await row()}/runs/${statusColumnId}`).send({ input: {} });
    expect([ok.status, await versionOfRun((ok.body as RunDTO).id)]).toEqual([201, p.v1]);
    await unpublish(p.v1);
    const none = await as('alice').post(`/v1/tables/${tb.id}/rows/${await row()}/runs/${statusColumnId}`).send({ input: {} });
    expect([none.status, none.body.code]).toEqual([403, 'cannot_start']);
  });

  test('start (webhook invoker): fallback runs on the fallback; none starts nothing and the job does not retry', async () => {
    const p = await pair();
    const id = await apiInvoker(p.workflowId, { kind: 'webhook', mode: 'start', config: {} });
    const secret = (await as('alice').post(`/v1/invokers/${id}/secret`)).body.secret as string;
    const hit = (key: string) => http().post(`/v1/invokers/${id}/webhook`).set('x-invoker-secret', secret).set('Idempotency-Key', key).send({});
    await unpublish(p.v2);
    expect((await hit('wh-fb')).status).toBe(202);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    await unpublish(p.v1);
    expect((await hit('wh-none')).status).toBe(202);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    const job = await jobOf(`wh:${id}:wh-none`);
    expect(job?.status).not.toBe('done');
    expect(job?.result?.runId).toBeUndefined();
  });

  test('start (schedule tick): fallback runs on the fallback; a null pointer starts nothing', async () => {
    const p = await pair();
    const id = await apiInvoker(p.workflowId, { kind: 'schedule', mode: 'start', config: { cron: '*/5 * * * *', payload: {} } });
    const tick = async (): Promise<void> => {
      await adminSql(`update public.invokers set next_run_at = now() - interval '2 minutes' where id = $1`, [id]);
      await adminSql(`select private.enqueue_due_invokers()`);
      await drainAll();
    };
    await unpublish(p.v2);
    await tick();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    await unpublish(p.v1);
    await tick();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    // the invoker is untouched and still scheduled (it resumes after a republish)
    expect((await adminSql<{ enabled: boolean; next_run_at: Date | null }>(`select enabled, next_run_at from public.invokers where id = $1`, [id]))[0]).toMatchObject({ enabled: true });
  });

  test('start (event invoker job): fallback runs on the fallback; none starts nothing', async () => {
    const p = await pair();
    const id = await invokerRow(p.workflowId, 'event', 'start');
    await unpublish(p.v2);
    await queueInvoke(id, `ev-fb-${randomUUID()}`, {});
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    await unpublish(p.v1);
    const key = `ev-none-${randomUUID()}`;
    await queueInvoke(id, key, {});
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    expect((await jobOf(key))?.result?.runId).toBeUndefined();
  });

  test('start (create_row_and_start): after fallback the new row runs on the fallback; after none no row is kept and no run starts', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id });
    const id = await invokerRow(p.workflowId, 'webhook', 'create_row_and_start', { tableId: tb.id });
    const rowCount = async (): Promise<number> => ((await as('alice').get(`/v1/tables/${tb.id}/rows`)).body as { rows?: unknown[]; items?: unknown[] }).rows?.length ?? 0;
    await unpublish(p.v2);
    await queueInvoke(id, `cr-fb-${randomUUID()}`, { note: 'x' });
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    const rowsBefore = await rowCount();
    await unpublish(p.v1);
    await queueInvoke(id, `cr-none-${randomUUID()}`, { note: 'y' });
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    expect(await rowCount()).toBe(rowsBefore);
  });

  test('on_create binding: a row created after unpublish-to-none gets no run and no error; after fallback it starts a run on the fallback', async () => {
    const tb = await newTable();
    const p = await pair({ tableId: tb.id, policy: 'on_create' });
    await unpublish(p.v2);
    const a = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { note: 'a' } });
    expect(a.status).toBe(201);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    await unpublish(p.v1);
    const b = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { note: 'b' } });
    expect(b.status).toBe(201);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
  });

  test('on_condition binding and row_created / row_updated invokers: they start on the fallback, and nothing matches with a null pointer', async () => {
    const tb = await newTable();
    const cond = await pair({ tableId: tb.id, policy: 'on_condition' });
    await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workflow_id = $1`, [cond.workflowId, JSON.stringify({ '!=': [{ var: 'row.note' }, null] })]);
    const created = await wf();
    const updated = await wf();
    await apiInvoker(created.workflowId, { kind: 'row_created', mode: 'start', tableId: tb.id, config: {} });
    await apiInvoker(updated.workflowId, { kind: 'row_updated', mode: 'start', tableId: tb.id, config: {} });
    const cu = await draftOf(created.workflowId);
    expect((await publish(cu)).status).toBe(200);
    const uu = await draftOf(updated.workflowId);
    expect((await publish(uu)).status).toBe(200);

    await unpublish(cond.v2); // fallback v1
    await unpublish(cu); // fallback v1
    await unpublish(uu);
    const r1 = (await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { note: 'one' } })).body as { id: string; version: number };
    await as('alice').patch(`/v1/tables/${tb.id}/rows/${r1.id}`).send({ values: { note: 'two' }, expectedVersion: r1.version }).expect(200);
    await drainAll();
    expect(await versionsOfRuns(cond.workflowId)).toEqual([cond.v1]);
    expect(await versionsOfRuns(created.workflowId)).toEqual([created.versionId]);
    expect((await versionsOfRuns(updated.workflowId)).every((v) => v === updated.versionId)).toBe(true);
    expect((await versionsOfRuns(updated.workflowId)).length).toBeGreaterThan(0);

    // to none: no match, no new run, no error on the row write
    const before = [(await runsOf(cond.workflowId)).length, (await runsOf(created.workflowId)).length, (await runsOf(updated.workflowId)).length];
    await unpublish(cond.v1);
    await unpublish(created.versionId);
    await unpublish(updated.versionId);
    const r2 = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { note: 'three' } });
    expect(r2.status).toBe(201);
    await as('alice').patch(`/v1/tables/${tb.id}/rows/${(r2.body as { id: string }).id}`).send({ values: { note: 'four' }, expectedVersion: (r2.body as { version: number }).version }).expect(200);
    await drainAll();
    expect([(await runsOf(cond.workflowId)).length, (await runsOf(created.workflowId)).length, (await runsOf(updated.workflowId)).length]).toEqual(before);
  });

  test('signal invoker still delivers to an open run on the retired version', async () => {
    const p = await pair({ correlationPath: 'order_id' });
    const signal = await invokerRow(p.workflowId, 'webhook', 'signal', { config: { correlationPath: 'order_id' }, signalKey: 'finish' });
    const run = await startApi(p.workflowId, { input: { order_id: 'SG-1' } });
    expect(run.status).toBe(201);
    await unpublish(p.v2);
    await unpublish(p.v1);
    expect(await pointerOf(p.workflowId)).toBeNull();
    await queueInvoke(signal, `sg-${randomUUID()}`, { order_id: 'SG-1' });
    await drainAll();
    const r = (await runsOf(p.workflowId)).find((x) => x.id === (run.body as RunDTO).id)!;
    expect([r.version_id, r.status]).toEqual([p.v2, 'completed']);
  });

  test('queued start job executed after unpublish never uses the retired version', async () => {
    const p = await pair();
    const id = await invokerRow(p.workflowId, 'webhook', 'start');
    const first = `q-fb-${randomUUID()}`;
    await queueInvoke(id, first, {}); // queued while v2 is published, executed after the unpublish
    await unpublish(p.v2);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    const second = `q-none-${randomUUID()}`;
    await queueInvoke(id, second, {});
    await unpublish(p.v1);
    await drainAll();
    expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    expect((await jobOf(second))?.result?.runId).toBeUndefined();
  });

  describe('adoption (migration import)', () => {
    let tableId: string;
    let key: string;
    let batchId: string;
    const base = () => `/v1/workspaces/${ws}/migration`;
    const bearer = () => ({ authorization: `Bearer ${key}` });
    beforeAll(async () => {
      expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
      key = ((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import-starts', scopes: ['migration:write'] })).body as { key: string }).key;
    });
    const batch = async (kind: 'rows' | 'runs'): Promise<string> => {
      const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${randomUUID()}`, kind, tableId, source: 'legacy-a' });
      expect(b.status).toBe(201);
      return (b.body as { id: string }).id;
    };
    const importRow = async (): Promise<string> => {
      const id = randomUUID();
      const r = await http().post(`${base()}/batches/${await batch('rows')}/rows`).set(bearer()).send({ rows: [{ id, values: { note: 'r' } }] });
      expect(r.status).toBe(200);
      return id;
    };
    const adopt = (workflowId: string, rowId: string, more: Record<string, unknown> = {}) =>
      http().post(`${base()}/batches/${batchId}/runs`).set(bearer()).send({ items: [{ workflowId, rowId, stateKey: 'start', startedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(), ...more }] });
    const reasons = (b: unknown): string[] => ((b as { details?: { items?: { reason: string }[] } }).details?.items ?? []).map((i) => i.reason);

    test('without versionNo uses the pointer; with versionNo of a retired version is version_not_usable; none leaves nothing to adopt on', async () => {
      tableId = (await newTable()).id;
      const p = await pair({ tableId });
      batchId = await batch('runs');
      await unpublish(p.v2);
      const rowA = await importRow();
      expect((await adopt(p.workflowId, rowA)).status).toBe(200);
      expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
      const rowB = await importRow();
      const retired = await adopt(p.workflowId, rowB, { versionNo: 2 });
      expect([retired.status, reasons(retired.body)]).toEqual([422, ['version_not_usable']]);
      await unpublish(p.v1);
      const rowC = await importRow();
      const none = await adopt(p.workflowId, rowC);
      expect([none.status, reasons(none.body)]).toEqual([422, ['version_not_usable']]);
      expect(await versionsOfRuns(p.workflowId)).toEqual([p.v1]);
    });
  });

  // ---- the race (spec §6.1, §6.5)
  test('start: a start in flight when unpublish commits either lands as an open run or is refused cannot_start, never a run on a retired version', async () => {
    // order 1: the unpublish holds the workflows row; the start waits, then sees the new pointer
    const a = await pair();
    const hold = holdingUnpublish(a.v2);
    await hold.started;
    const pending = startApi(a.workflowId).then((r) => r);
    await waitForWaiters([hold.pid()], 1);
    hold.release();
    await hold.done;
    const landed = await pending;
    noDeadlock(landed.body);
    expect([landed.status, await versionOfRun((landed.body as RunDTO).id)]).toEqual([201, a.v1]); // the fallback, never the retired v2
    expect(await versionsOfRuns(a.workflowId)).toEqual([a.v1]);

    // same with no fallback: refused
    const b = await wf();
    const holdB = holdingUnpublish(b.versionId);
    await holdB.started;
    const pendingB = startApi(b.workflowId).then((r) => r);
    await waitForWaiters([holdB.pid()], 1);
    holdB.release();
    await holdB.done;
    const refused = await pendingB;
    expect([refused.status, refused.body.code]).toEqual([403, 'cannot_start']);
    expect(await runsOf(b.workflowId)).toHaveLength(0);
  });

  test('concurrent start vs unpublish raises no 40P01 in either order', async () => {
    // order 2: the start holds its run insert; the unpublish waits at the workflows row, then counts the run as open
    const a = await wf();
    const hs = holdingStart(a.workflowId);
    await hs.started;
    const unpub = unpublish(a.versionId);
    await waitForWaiters([hs.pid()], 1);
    hs.release();
    await hs.done;
    const result = await unpub;
    expect(result.openRuns).toBe(1);
    expect(await versionsOfRuns(a.workflowId)).toEqual([a.versionId]);
    expect((await runsOf(a.workflowId))[0]!.id).toBe(hs.runId());
  });

  test('publish: a start in flight when a publish commits is counted by hasOpenRuns so the previous version keeps its rule usages', async () => {
    const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: `fee_cap_${++n}`, name: 'fee_cap', kind: 'expression' });
    expect(rule.status).toBe(201);
    const ruleKey = (rule.body as { rule: { key: string; id: string } }).rule.key;
    const ruleId = (rule.body as { rule: { id: string } }).rule.id;
    const FEE_CAP = { inputs: { amount: { type: 'number', required: true } }, params: {}, body: { '<=': [{ var: 'amount' }, 500] }, output: { type: 'boolean' }, tests: [{ name: 'small', input: { amount: 450 }, expect: true }] };
    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FEE_CAP)).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
    const w = await makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${++n}`,
      states: STATES as never,
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', checks: [{ key: 'fee_ok', label: 'fee_ok', rule: { rule: [ruleKey, { amount: { var: 'input.amount' } }] }, message: 'fee', severity: 'block' }] }] as never,
    });
    const usages = async (v: string): Promise<number> => adminSql<{ x: number }>(`select 1 as x from public.rule_usages where workspace_id = $1 and consumer_kind = 'workflow_version' and consumer_id = $2`, [ws, v]).then((r) => r.length);
    expect(await usages(w.versionId)).toBeGreaterThan(0);
    const v2 = await draftOf(w.workflowId);
    const hs = holdingStart(w.workflowId);
    await hs.started;
    const pub = publish(v2).then((r) => r);
    await waitForWaiters([hs.pid()], 1);
    hs.release();
    await hs.done;
    const res = await pub;
    noDeadlock(res.body);
    expect(res.status).toBe(200);
    expect(await versionsOfRuns(w.workflowId)).toEqual([w.versionId]);
    expect(await usages(w.versionId)).toBeGreaterThan(0); // the in-flight start's run keeps v1's usages
  });

  test('concurrent start vs publish and vs column rename raise no 40P01 in either order', async () => {
    const tb = await newTable();
    const w = await wf({ tableId: tb.id });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const noteKey = { current: 'note' };
    const row = async (): Promise<string> => {
      const r = await as('alice').post(`/v1/tables/${tb.id}/rows`).send({ values: { [noteKey.current]: 'a' } });
      expect([r.status, r.body.code]).toEqual([201, undefined]);
      return (r.body as { id: string }).id;
    };
    const startBound = (rowId: string) => as('alice').post(`/v1/tables/${tb.id}/rows/${rowId}/runs/${statusColumnId}`).send({ input: {} });
    // start first, publish waits
    {
      const v = await draftOf(w.workflowId);
      const hs = holdingStart(w.workflowId, { [noteKey.current]: 'held' });
      await hs.started;
      const pub = publish(v).then((r) => r);
      await waitForWaiters([hs.pid()], 1);
      hs.release();
      await hs.done;
      const r = await pub;
      noDeadlock(r.body);
      expect(r.status).toBe(200);
    }
    // publish first, start waits for its tail
    {
      const v = await draftOf(w.workflowId);
      const [pub, st] = await Promise.all([publish(v), startBound(await row())]);
      noDeadlock(pub.body);
      noDeadlock(st.body);
      expect([pub.status, st.status]).toEqual([200, 201]);
    }
    // rename vs start, both orders (the rename takes the versions for no key update, a start key share)
    for (let i = 0; i < 4; i++) {
      const next = `note_r${++n}`;
      const rename = (): PromiseLike<{ status: number; body: unknown }> => as('alice').post(`/v1/columns/${tb.noteColumnId}/rename`).send({ key: next });
      const rowId = await row(); // created before the rename starts: a row insert racing a physical rename is not under test here
      const results = i % 2 === 0 ? await Promise.all([rename(), startBound(rowId)]) : (await Promise.all([startBound(rowId), rename()])).reverse();
      for (const r of results) noDeadlock(r.body);
      noteKey.current = next;
      expect(results.map((r) => [r.status, r.status >= 400 ? [i, r.body] : 0])).toEqual([[200, 0], [201, 0]]);
    }
    const hs = holdingStart(w.workflowId, { [noteKey.current]: 'held' });
    await hs.started;
    const rn = as('alice').post(`/v1/columns/${tb.noteColumnId}/rename`).send({ key: `note_z${++n}` }).then((r) => r);
    await sleep(300);
    hs.release();
    await hs.done;
    const r = await rn;
    noDeadlock(r.body);
    expect(r.status).toBe(200);
  });

  test('a start does not take the workflow advisory lock: it passes while a lifecycle writer waits behind it', async () => {
    const w = await wf();
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`select pg_advisory_xact_lock(hashtextextended('wf:' || $1::text, 0))`, [w.workflowId]);
      const r = await startApi(w.workflowId); // would hang until the test timeout if the start took the advisory lock
      expect(r.status).toBe(201);
    } finally {
      await c.query('rollback');
      c.release();
    }
  });
});
