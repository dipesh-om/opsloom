// LIM-UNPUBLISH-T3 and T4: the shared version-lock helper (spec §6.1/§6.2). One global order for a workflow: the draft version, the other versions by id
// (`for no key update`, `for share` on a dry run), then the `workflows` row (`for update`, `for share`), all after the workflow's advisory lock
// (`wf:<id>`, taken first by every lifecycle writer; it closes the no-draft window). Column rename moves onto it, which removes its latent cycle with
// publish. Each lock-wait test asserts that every session completes and no `40P01` is raised. Waiters are counted only among the backends blocked
// (transitively) by the test's own sessions, never database-wide. Fictional data only. Tag `[engine]`.
import type { TenantContext } from '../../src/common/request-context';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { lockWorkflowVersions, UnpublishService, WorkflowsService } from '../../src/modules/engine/engine.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(180_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[engine] workflow version locks', () => {
  let t: TestApp;
  let db: DbService;
  let svc: UnpublishService;
  let ws: string;
  let ctx: TenantContext;
  let tableId: string;
  let noteColumnId: string;
  let n = 0;

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    db = t.app.get(DbService);
    svc = t.app.get(UnpublishService);
    jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-version-locks' };
    const table = await makeTable(ws, 'alice', 'shipments_locks', [colReq('text', { key: 'note' })]);
    tableId = table.id;
    noteColumnId = table.columns.find((c) => c.key === 'note')!.id;
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A published parcel_intake workflow bound to the shipments table. */
  const makeWf = (): Promise<{ workflowId: string; versionId: string }> =>
    makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${++n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: 'Stage' } },
    });
  const draftOf = async (workflowId: string): Promise<string> => {
    const d = await as('alice').post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = (versionId: string) => as('alice').post(`/v1/workflow-versions/${versionId}/publish`).send({});
  const rename = (key: string) => as('alice').post(`/v1/columns/${noteColumnId}/rename`).send({ key });
  /** Starts a supertest call now (it is lazy until awaited). */
  const go = <T>(f: () => PromiseLike<T>): Promise<T> => (async () => f())();
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;

  /** A published workflow whose draft id sorts ABOVE the published (previous) id: the order that makes a by-id locker take the previous version first. */
  const forcedOrder = async (): Promise<{ workflowId: string; previousId: string; draftId: string }> => {
    for (let i = 0; i < 20; i++) {
      const w = await makeWf();
      const draftId = await draftOf(w.workflowId);
      if (w.versionId < draftId) return { workflowId: w.workflowId, previousId: w.versionId, draftId };
    }
    throw new Error('could not force previous id < draft id');
  };

  const pidOf = async (c: { query: (q: string) => Promise<{ rows: { pid: number }[] }> }): Promise<number> => (await c.query('select pg_backend_pid() as pid')).rows[0]!.pid;
  /** Backends waiting for a lock that is held (transitively) by one of `seeds`: scoped to this test's own sessions, so another suite's waiters never count. */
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
  const waitUntil = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await ok()) return true;
      await sleep(40);
    }
    if (ms >= 10_000) throw new Error(`timed out: ${what}`);
    return false;
  };
  const waitForWaiters = (seeds: number[], n: number): Promise<boolean> => waitUntil(`${n} sessions waiting on ${seeds.join(',')}`, async () => (await waitersOf(seeds)) >= n);
  /** Sessions queued for the workflow's advisory lock (`wf:<id>`), by lock key. */
  const advisoryWaiters = async (workflowId: string): Promise<number> =>
    Number(
      (
        await adminSql<{ n: string }>(
          `select count(*)::text as n from pg_locks where locktype = 'advisory' and not granted and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
          ['wf:' + workflowId],
        )
      )[0]!.n,
    );
  /** Whether another session cannot take `mode` on the row now (a `nowait` probe in its own transaction). */
  const isHeld = async (table: 'workflow_versions' | 'workflows', id: string, mode: 'for update' | 'for no key update' | 'for share' | 'for key share'): Promise<boolean> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      try {
        await c.query(`select id from public.${table} where id = $1 ${mode} nowait`, [id]);
        return false;
      } catch (e) {
        if ((e as { code?: string }).code === '55P03') return true;
        throw e;
      } finally {
        await c.query('rollback');
      }
    } finally {
      c.release();
    }
  };
  const deferred = (): { promise: Promise<void>; release: () => void } => {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
  };
  const noDeadlock = (rs: { status: number; body: unknown }[]): void => {
    for (const r of rs) {
      expect(JSON.stringify(r.body)).not.toMatch(/40P01|deadlock/i);
      expect(r.status).toBe(200);
    }
  };

  /** Runs `lockWorkflowVersions` in a tenant transaction that stays open until `release()`; `locked` resolves once the helper returned (or failed). */
  const holdingHelper = (workflowId: string, mode: 'write' | 'share') => {
    const gate = deferred();
    const locked = deferred();
    let attempts = 0;
    let pid = 0;
    const done = db.withTenant(ctx, async (tx) => {
      pid = ((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]!).pid;
      attempts = (await lockWorkflowVersions(tx, ws, [workflowId], mode)).attempts;
      locked.release();
      await gate.promise;
    });
    done.then(locked.release, locked.release);
    return { done, locked: locked.promise, release: gate.release, attempts: () => attempts, pid: () => pid };
  };

  test('version locks: lockWorkflowVersions takes the draft first, then the other versions by id (for no key update), then the workflow row (for update)', async () => {
    const w = await makeWf();
    const d2 = await draftOf(w.workflowId);
    expect((await publish(d2)).status).toBe(200); // the first version is archived now
    const draftId = await draftOf(w.workflowId);
    const others = [w.versionId, d2].sort();
    const [lo, hi] = [others[0]!, others[1]!];

    // another session holds the HIGHER other version: the helper must already hold the draft and the lower one, and not yet the workflow row
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for no key update`, [hi]);
      const h = holdingHelper(w.workflowId, 'write');
      await waitForWaiters([await pidOf(x)], 1);
      expect(await isHeld('workflow_versions', draftId, 'for no key update')).toBe(true);
      expect(await isHeld('workflow_versions', lo, 'for no key update')).toBe(true);
      expect(await isHeld('workflows', w.workflowId, 'for update')).toBe(false);
      await x.query('commit');
      await h.locked;
      // done: the workflow row is held for update; no version row is held for update (a start's key share still passes)
      expect(await isHeld('workflows', w.workflowId, 'for update')).toBe(true);
      expect(await isHeld('workflows', w.workflowId, 'for key share')).toBe(true);
      for (const id of [draftId, lo, hi]) {
        expect(await isHeld('workflow_versions', id, 'for no key update')).toBe(true);
        expect(await isHeld('workflow_versions', id, 'for key share')).toBe(false);
      }
      h.release();
      await h.done;
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }

    // a dry run shares: versions and the workflow row take `for share` (a reader passes, a writer waits)
    const dry = holdingHelper(w.workflowId, 'share');
    await dry.locked;
    expect(await isHeld('workflow_versions', draftId, 'for share')).toBe(false);
    expect(await isHeld('workflow_versions', draftId, 'for no key update')).toBe(true);
    expect(await isHeld('workflows', w.workflowId, 'for share')).toBe(false);
    expect(await isHeld('workflows', w.workflowId, 'for no key update')).toBe(true);
    dry.release();
    await dry.done;
  });

  test('lock-wait: publish vs rename-column with forced id order (previous version id sorts below the draft id) completes without 40P01', async () => {
    const w = await forcedOrder();
    const x = await adminClient();
    try {
      // the publish queues first on the draft, then the rename; when the draft frees, the publish holds it and wants the previous version
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for update`, [w.draftId]);
      const seeds = [await pidOf(x)];
      const pub = go(() => publish(w.draftId));
      await waitForWaiters(seeds, 1);
      const ren = go(() => rename(`memo_${++n}`));
      await waitForWaiters(seeds, 2);
      await x.query('commit');
      const [p, r] = await Promise.all([pub, ren]);
      noDeadlock([p, r]);
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await pointerOf(w.workflowId)).toBe(w.draftId);
    expect((await adminSql<{ status: string }>(`select status from public.workflow_versions where id = $1`, [w.previousId]))[0]!.status).toBe('archived');
    // put the column key back so the next rename starts from a known name
    const key = (await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key;
    expect(key).toMatch(/^memo_/);
    expect((await rename('note')).status).toBe(200);
  });

  test('lock-wait: no-draft window: the helper waits for the workflows row held by createDraft, a draft appears and is published, the helper retries and nothing deadlocks', async () => {
    const w = await makeWf(); // published, no draft
    const y = await adminClient();
    let newDraft = '';
    let pub: Promise<{ status: number; body: unknown }> | undefined;
    try {
      // a createDraft: it holds the workflows row, inserts the draft (with its graph) and commits while the helper waits for that row
      await y.query('begin');
      await y.query(`select id from public.workflows where id = $1 for update`, [w.workflowId]);
      const h = holdingHelper(w.workflowId, 'write');
      await waitForWaiters([await pidOf(y)], 1);
      newDraft = (await y.query<{ id: string }>(`insert into public.workflow_versions (workspace_id, workflow_id, version, status) values ($1, $2, 2, 'draft') returning id`, [ws, w.workflowId])).rows[0]!.id;
      const start = (await y.query<{ id: string }>(`insert into public.states (workspace_id, version_id, key, name, kind) values ($1, $2, 'start', 'Start', 'initial') returning id`, [ws, newDraft])).rows[0]!.id;
      const done = (await y.query<{ id: string }>(`insert into public.states (workspace_id, version_id, key, name, kind) values ($1, $2, 'done', 'Done', 'final') returning id`, [ws, newDraft])).rows[0]!.id;
      await y.query(`insert into public.transitions (workspace_id, version_id, key, name, from_state_id, to_state_id, allowed_roles) values ($1, $2, 'finish', 'Finish', $3, $4, '{member}')`, [ws, newDraft, start, done]);
      await y.query('commit');
      // the helper took the workflows row, found a draft it does not hold, went back to its savepoint and locked the draft first
      await h.locked;
      expect(h.attempts()).toBe(2);
      expect(await isHeld('workflow_versions', newDraft, 'for no key update')).toBe(true);
      // the new draft is published meanwhile: it queues behind the helper on the workflow's advisory lock, holding nothing
      pub = go(() => publish(newDraft));
      await waitForWaiters([h.pid()], 1);
      expect(await advisoryWaiters(w.workflowId)).toBe(1);
      h.release();
      await h.done;
    } finally {
      await y.query('rollback').catch(() => undefined);
      y.release();
    }
    noDeadlock([await pub!]);
    expect(await pointerOf(w.workflowId)).toBe(newDraft);
  });

  test('no-draft window (MED-1): the helper holds the published version and waits, a createDraft would commit a draft and its publish would take the workflows row first; the advisory lock keeps the helper whole and nothing deadlocks', async () => {
    const w = await makeWf(); // published P, no draft
    const x0 = await adminClient();
    let pub: Promise<{ status: number; body: unknown }> | undefined;
    let h: ReturnType<typeof holdingHelper> | undefined;
    try {
      // X0 holds P, so the helper (queued first) takes P only when X0 lets go
      await x0.query('begin');
      await x0.query(`select id from public.workflow_versions where id = $1 for no key update`, [w.versionId]);
      const seeds = [await pidOf(x0)];
      h = holdingHelper(w.workflowId, 'write');
      await waitForWaiters(seeds, 1);
      // a createDraft now: without the advisory lock it commits the draft at once (the helper's first read already ran); with it, it queues behind the helper
      let draftRes: { status: number; body: unknown } | undefined;
      const c = go(() => as('alice').post(`/v1/workflows/${w.workflowId}/draft`).send({}));
      void c.then((r) => (draftRes = r));
      await waitUntil('createDraft done or queued', async () => draftRes !== undefined || (await waitersOf(seeds)) >= 2, 3_000);
      if (draftRes) {
        // the publish of that draft takes the draft and the workflows row, then queues for P behind the helper
        pub = go(() => publish((draftRes!.body as { id: string }).id));
        await waitForWaiters(seeds, 2);
      } else {
        expect(await advisoryWaiters(w.workflowId)).toBe(1);
      }
      await x0.query('commit'); // the helper gets P: in the broken order it now waits for the workflows row held by the publish, which waits for P
      await h.locked;
      h.release();
      const helper = (await Promise.allSettled([h.done]))[0]!;
      const created = await c;
      pub ??= go(() => publish((created.body as { id: string }).id));
      const published = await pub;
      expect(helper.status === 'rejected' ? String(helper.reason) : 'ok').toBe('ok');
      noDeadlock([created, published]);
      expect(await pointerOf(w.workflowId)).toBe((created.body as { id: string }).id);
    } finally {
      await x0.query('rollback').catch(() => undefined);
      x0.release();
      h?.release();
    }
  });

  /** Holds the workflow's advisory lock exclusively (a lifecycle writer), runs `call`, checks it queued on the lock and did nothing (`untouched`) until the holder let go, then that it finished cleanly. */
  const withHolder = async (workflowId: string, call: () => PromiseLike<{ status: number; body: unknown }>, untouched: () => Promise<boolean>): Promise<void> => {
    const h = holdingHelper(workflowId, 'write');
    await h.locked;
    const r = go(call);
    await waitUntil('writer queued on the advisory lock', async () => (await advisoryWaiters(workflowId)) >= 1);
    expect(await untouched()).toBe(true);
    h.release();
    await h.done;
    const res = await r;
    expect(JSON.stringify(res.body)).not.toMatch(/40P01|deadlock/i);
    expect(res.status).toBeLessThan(300); // 200 or 201
  };
  const hasDraft = async (workflowId: string): Promise<boolean> => (await adminSql(`select 1 from public.workflow_versions where workflow_id = $1 and status = 'draft'`, [workflowId])).length > 0;

  test('every lifecycle writer queues behind a holder of the workflow advisory lock: createDraft, rollbackTo and publish do nothing until it lets go', async () => {
    const a = await makeWf(); // published, no draft
    await withHolder(a.workflowId, () => as('alice').post(`/v1/workflows/${a.workflowId}/draft`).send({}), async () => !(await hasDraft(a.workflowId)));
    expect(await hasDraft(a.workflowId)).toBe(true);

    const b = await makeWf();
    const bDraft = await draftOf(b.workflowId);
    await withHolder(b.workflowId, () => publish(bDraft), async () => (await pointerOf(b.workflowId)) === b.versionId);
    expect(await pointerOf(b.workflowId)).toBe(bDraft);

    // rollback to the archived first version of b (no draft now)
    await withHolder(b.workflowId, () => as('alice').post(`/v1/workflow-versions/${b.versionId}/rollback`).send({}), async () => !(await hasDraft(b.workflowId)));
    expect(await hasDraft(b.workflowId)).toBe(true);
  });

  test('rename-column (MED-2): a workflow that only shows up after the locks (a publish archived a version with an open run meanwhile) is refused with 409 lock_contention, nothing written, and a retry succeeds', async () => {
    const v = await makeWf(); // bound to the table: the rename locks it
    // an unrelated standalone workflow W with a published P holding an open run, and a draft
    const w = await makeWorkflow(ws, 'alice', {
      key: `standalone_${++n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, w.workflowId, w.versionId]);
    const wDraft = await draftOf(w.workflowId);
    const before = (await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key;
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflows where id = $1 for update`, [v.workflowId]); // the rename waits for V's workflows row
      const ren = go(() => rename(`memo_${++n}`));
      await waitForWaiters([await pidOf(x)], 1);
      expect((await publish(wDraft)).status).toBe(200); // W's P is archived with its run still open, while the rename has already chosen its workflows
      await x.query('commit');
      const r = await ren;
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).toContain('lock_contention');
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key).toBe(before); // nothing written
    const again = await rename(`memo_${++n}`); // the next attempt reads the run state first and locks the whole sorted set at once
    expect(again.status).toBe(200);
    expect((await rename(before)).status).toBe(200);
  });

  test('every other lifecycle writer queues behind the advisory lock too: a workflow grant PUT, a transition-access PUT and draftFromDocInTx', async () => {
    // workflow grant PUT (workflow-access.service lockWorkflow)
    const a = await makeWf();
    const grantOf = async (): Promise<number> => (await adminSql(`select 1 from public.workflow_access where workflow_id = $1 and role_key = 'member'`, [a.workflowId])).length;
    await withHolder(
      a.workflowId,
      () => as('alice').put(`/v1/workflows/${a.workflowId}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }),
      async () => (await grantOf()) === 0,
    );
    expect(await grantOf()).toBe(1);

    // transition-access PUT (putTransitionAccessInTx), on a draft transition
    const b = await makeWf();
    const bDraft = await draftOf(b.workflowId);
    const tid = (await adminSql<{ id: string }>(`select id from public.transitions where version_id = $1 and key = 'finish'`, [bDraft]))[0]!.id;
    const rolesOf = async (): Promise<string> => (await adminSql<{ r: string }>(`select allowed_roles::text as r from public.transitions where id = $1`, [tid]))[0]!.r;
    const before = await rolesOf();
    await withHolder(
      b.workflowId,
      () => as('alice').put(`/v1/transitions/${tid}/access`).send({ allowedRoles: ['admin'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] }),
      async () => (await rolesOf()) === before,
    );
    expect(await rolesOf()).not.toBe(before);

    // draftFromDocInTx for an existing workflow (config apply)
    const c = await makeWf();
    const wfs = t.app.get(WorkflowsService);
    const doc = await wfs.exportVersion(ctx, c.versionId);
    const call = async (): Promise<{ status: number; body: unknown }> => {
      await db.withTenant(ctx, (tx) => wfs.draftFromDocInTx(tx, ctx, doc, { workflowId: c.workflowId }));
      return { status: 200, body: {} };
    };
    await withHolder(c.workflowId, call, async () => !(await hasDraft(c.workflowId)));
    expect(await hasDraft(c.workflowId)).toBe(true);
  });

  // ---- LIM-UNPUBLISH-T4b: dry runs and previews take the advisory lock SHARED ----
  test('shared advisory lock: two previews (share) hold it together; a writer (write) is excluded by a preview and a preview by a writer', async () => {
    const w = await makeWf();
    const p1 = holdingHelper(w.workflowId, 'share');
    await p1.locked;
    const p2 = holdingHelper(w.workflowId, 'share');
    await Promise.race([p2.locked, sleep(5_000)]);
    expect(p2.attempts()).toBe(1); // the second share holder got through while the first still holds
    expect(await advisoryWaiters(w.workflowId)).toBe(0);
    // a writer queues behind both previews
    const wr = holdingHelper(w.workflowId, 'write');
    await waitUntil('writer queued behind the shared holders', async () => (await advisoryWaiters(w.workflowId)) >= 1);
    expect(wr.attempts()).toBe(0);
    p1.release();
    p2.release();
    await Promise.all([p1.done, p2.done]);
    await wr.locked;
    expect(wr.attempts()).toBe(1);
    // and the other way round: a share holder queues behind a writer
    const pv = holdingHelper(w.workflowId, 'share');
    await waitUntil('share queued behind the writer', async () => (await advisoryWaiters(w.workflowId)) >= 1);
    expect(pv.attempts()).toBe(0);
    wr.release();
    await Promise.all([wr.done, pv.locked]);
    pv.release();
    await pv.done;
  });

  test('preview (service) does not serialise with another preview, but waits for a publish that holds the lock and a publish waits for it', async () => {
    const w = await twoVersions();
    const d = await draftOf(w.workflowId); // before the holder: a createDraft is a writer and would queue behind it
    // a preview holds the lock shared (test helper in share mode); a second preview through the service completes meanwhile
    const holder = holdingHelper(w.workflowId, 'share');
    await holder.locked;
    const second = await svc.preview(ctx, w.v2);
    expect(second.changed).toBe(false);
    // a publish queues behind the shared holder and does nothing until it lets go
    const p = go(() => publish(d));
    await waitUntil('publish queued behind the preview', async () => (await advisoryWaiters(w.workflowId)) >= 1);
    expect(await pointerOf(w.workflowId)).toBe(w.v2);
    holder.release();
    await holder.done;
    expect((await p).status).toBe(200);
    // the other way: a writer holds the lock, the preview queues and returns afterwards
    const writer = holdingHelper(w.workflowId, 'write');
    await writer.locked;
    let done = false;
    const pv = svc.preview(ctx, d).finally(() => (done = true)).catch((e) => e);
    await waitUntil('preview queued behind the writer', async () => (await advisoryWaiters(w.workflowId)) >= 1);
    expect(done).toBe(false);
    writer.release();
    await writer.done;
    const out = await pv;
    expect(JSON.stringify(out)).not.toMatch(/40P01|deadlock/i);
  });

  test('rename dry run takes the advisory lock shared: two dry runs do not block each other, a real rename and a publish wait for them', async () => {
    const w = await makeWf(); // bound to the table
    const holder = holdingHelper(w.workflowId, 'share'); // stands for a first dry run
    await holder.locked;
    const dry = await as('alice').post(`/v1/columns/${noteColumnId}/rename`).send({ key: `memo_${++n}`, dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true });
    const before = (await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key;
    const real = go(() => rename(`memo_${++n}`));
    await waitUntil('real rename queued behind the dry run', async () => (await advisoryWaiters(w.workflowId)) >= 1);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key).toBe(before);
    holder.release();
    await holder.done;
    expect((await real).status).toBe(200);
    expect((await rename(before)).status).toBe(200);
  });

  // ---- LIM-UNPUBLISH-T4: UnpublishService against the other lifecycle writers (spec §6.3) ----
  type Settled = { ok: true; changed: boolean } | { ok: false; code?: string; reason?: string; raw: string };
  /** Starts an unpublish now and settles it (no throw): the response is checked for `40P01` by `clean`. */
  const unpub = (versionId: string, fallback: 'auto' | 'none' = 'none'): Promise<Settled> =>
    go(async (): Promise<Settled> => {
      try {
        return { ok: true, changed: (await svc.unpublish(ctx, versionId, { fallback })).changed };
      } catch (e) {
        const err = e as { code?: string; details?: { reason?: string } };
        return { ok: false, code: err.code, reason: err.details?.reason, raw: `${String(e)} ${JSON.stringify(e)}` };
      }
    });
  const clean = (rs: (Settled | { status: number; body: unknown })[]): void => {
    for (const r of rs) expect('raw' in r ? r.raw : JSON.stringify(r)).not.toMatch(/40P01|deadlock/i);
  };
  const statusOf = async (id: string) => (await adminSql<{ s: string }>(`select status as s from public.workflow_versions where id = $1`, [id]))[0]!.s;
  /** v1 archived, v2 published (the unpublish target); no draft. */
  const twoVersions = async (): Promise<{ workflowId: string; v1: string; v2: string }> => {
    const w = await makeWf();
    const v2 = await draftOf(w.workflowId);
    expect((await publish(v2)).status).toBe(200);
    return { workflowId: w.workflowId, v1: w.versionId, v2 };
  };

  test('lock-wait: unpublish vs publish with forced id order, in both start orders, completes without 40P01 and leaves one consistent end state', async () => {
    for (const unpublishFirst of [true, false]) {
      const w = await forcedOrder(); // published P (id below the draft id), draft D
      const x = await adminClient();
      try {
        await x.query('begin');
        await x.query(`select id from public.workflow_versions where id = $1 for update`, [w.draftId]); // both writers need the draft first
        const seeds = [await pidOf(x)];
        let u: Promise<Settled>;
        let p: Promise<{ status: number; body: unknown }>;
        if (unpublishFirst) {
          u = unpub(w.previousId);
          await waitForWaiters(seeds, 1);
          p = go(() => publish(w.draftId));
        } else {
          p = go(() => publish(w.draftId));
          await waitForWaiters(seeds, 1);
          u = unpub(w.previousId);
        }
        await waitForWaiters(seeds, 2); // the second one queues behind the first on the advisory lock
        await x.query('commit');
        const [ur, pr] = await Promise.all([u, p]);
        clean([ur, pr]);
        expect(await pointerOf(w.workflowId)).toBe(w.draftId); // the draft is always published in the end
        expect(await statusOf(w.draftId)).toBe('published');
        if (unpublishFirst) {
          expect(ur).toMatchObject({ ok: true, changed: true });
          expect(pr.status).toBe(200);
          expect(await statusOf(w.previousId)).toBe('retired');
        } else {
          // the publish archived P first: nothing left to unpublish
          expect(ur).toMatchObject({ ok: false, code: 'conflict', reason: 'not_published' });
          expect(await statusOf(w.previousId)).toBe('archived');
        }
      } finally {
        await x.query('rollback').catch(() => undefined);
        x.release();
      }
    }
  });

  test('lock-wait: unpublish with fallback auto (gates run on the older version) vs publish of a newer draft, in both start orders, completes without 40P01', async () => {
    for (const unpublishFirst of [true, false]) {
      const w = await twoVersions(); // v1 archived (the fallback candidate), v2 published
      const d = await draftOf(w.workflowId);
      const x = await adminClient();
      try {
        await x.query('begin');
        await x.query(`select id from public.workflow_versions where id = $1 for update`, [d]); // both writers need the draft first
        const seeds = [await pidOf(x)];
        let u: Promise<Settled>;
        let p: Promise<{ status: number; body: unknown }>;
        if (unpublishFirst) {
          u = unpub(w.v2, 'auto');
          await waitForWaiters(seeds, 1);
          p = go(() => publish(d));
        } else {
          p = go(() => publish(d));
          await waitForWaiters(seeds, 1);
          u = unpub(w.v2, 'auto');
        }
        await waitForWaiters(seeds, 2);
        await x.query('commit');
        const [ur, pr] = await Promise.all([u, p]);
        clean([ur, pr]);
        expect(await pointerOf(w.workflowId)).toBe(d);
        expect(await statusOf(d)).toBe('published');
        expect(pr.status).toBe(200);
        if (unpublishFirst) {
          // v2 is retired and v1 was activated by the gates, then the publish archived v1 again
          expect(ur).toMatchObject({ ok: true, changed: true });
          expect([await statusOf(w.v1), await statusOf(w.v2)]).toEqual(['archived', 'retired']);
        } else {
          expect(ur).toMatchObject({ ok: false, code: 'conflict', reason: 'not_published' });
          expect([await statusOf(w.v1), await statusOf(w.v2)]).toEqual(['archived', 'archived']);
        }
      } finally {
        await x.query('rollback').catch(() => undefined);
        x.release();
      }
    }
  });

  test('lock-wait: a preview running concurrently with an unpublish or a publish of the same workflow ends without 40P01 and without writing', async () => {
    const pv = (versionId: string): Promise<Settled> => go(async (): Promise<Settled> => {
      try {
        await svc.preview(ctx, versionId);
        return { ok: true, changed: false };
      } catch (e) {
        const err = e as { code?: string; details?: { reason?: string } };
        return { ok: false, code: err.code, reason: err.details?.reason, raw: `${String(e)} ${JSON.stringify(e)}` };
      }
    });
    // preview vs unpublish, both start orders, with an unrelated holder making the first writer wait on a row so the second queues on the advisory lock
    for (const previewFirst of [true, false]) {
      const w = await twoVersions();
      const x = await adminClient();
      try {
        await x.query('begin');
        await x.query(`select id from public.workflow_versions where id = $1 for no key update`, [w.v1]);
        const seeds = [await pidOf(x)];
        let u: Promise<Settled>;
        let p: Promise<Settled>;
        if (previewFirst) {
          p = pv(w.v2);
          await waitForWaiters(seeds, 1); // the preview's `for share` on v1 waits for the holder, with the advisory lock held shared
          u = unpub(w.v2, 'auto');
        } else {
          u = unpub(w.v2, 'auto');
          await waitForWaiters(seeds, 1);
          p = pv(w.v2);
        }
        await waitUntil('both are in flight', async () => (await advisoryWaiters(w.workflowId)) >= 1 || (await waitersOf(seeds)) >= 2, 3_000);
        await x.query('commit');
        const [ur, pr] = await Promise.all([u, p]);
        clean([ur, pr]);
        expect(ur).toMatchObject({ ok: true, changed: true });
        // the preview ends with an answer, or with the 409 of a version that is no longer published; it never writes
        if (!pr.ok) expect(pr).toMatchObject({ code: 'conflict', reason: 'not_published' });
      } finally {
        await x.query('rollback').catch(() => undefined);
        x.release();
      }
      expect(await statusOf(w.v2)).toBe('retired');
      expect(await pointerOf(w.workflowId)).toBe(w.v1);
      expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'workflow.unpublished' and target_id = $2`, [ws, w.v2])).length).toBe(1); // the preview wrote none
    }
    // preview vs publish
    const w = await twoVersions();
    const d = await draftOf(w.workflowId);
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for update`, [d]);
      const seeds = [await pidOf(x)];
      const p = go(() => publish(d));
      await waitForWaiters(seeds, 1);
      const r = pv(w.v2);
      await waitUntil('preview queued behind the publish', async () => (await advisoryWaiters(w.workflowId)) >= 1);
      await x.query('commit');
      const [pr, rr] = await Promise.all([p, r]);
      clean([pr, rr]);
      expect(pr.status).toBe(200);
      if (!rr.ok) expect(rr).toMatchObject({ code: 'conflict', reason: 'not_published' });
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await pointerOf(w.workflowId)).toBe(d);
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'workflow.unpublished' and target_id = $2`, [ws, w.v2])).length).toBe(0);
  });

  test('lock-wait: unpublish vs createDraft completes without 40P01; the draft is created once and the version is retired', async () => {
    const w = await twoVersions();
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for no key update`, [w.v1]); // the unpublish holds the advisory lock and waits here
      const seeds = [await pidOf(x)];
      const u = unpub(w.v2);
      await waitForWaiters(seeds, 1);
      const d = go(() => as('alice').post(`/v1/workflows/${w.workflowId}/draft`).send({}));
      await waitUntil('createDraft queued on the advisory lock', async () => (await advisoryWaiters(w.workflowId)) >= 1);
      await x.query('commit');
      const [ur, dr] = await Promise.all([u, d]);
      clean([ur, dr]);
      expect(ur).toMatchObject({ ok: true, changed: true });
      expect(dr.status).toBe(200);
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await statusOf(w.v2)).toBe('retired');
    expect((await adminSql(`select 1 from public.workflow_versions where workflow_id = $1 and status = 'draft'`, [w.workflowId])).length).toBe(1);
  });

  test('lock-wait: unpublish vs rollbackTo completes without 40P01', async () => {
    const w = await twoVersions();
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for no key update`, [w.v1]);
      const seeds = [await pidOf(x)];
      const u = unpub(w.v2);
      await waitForWaiters(seeds, 1);
      const r = go(() => as('alice').post(`/v1/workflow-versions/${w.v1}/rollback`).send({}));
      await waitUntil('rollback queued on the advisory lock', async () => (await advisoryWaiters(w.workflowId)) >= 1);
      await x.query('commit');
      const [ur, rr] = await Promise.all([u, r]);
      clean([ur, rr]);
      expect(ur).toMatchObject({ ok: true, changed: true });
      expect(rr.status).toBeLessThan(500); // 200 (a draft copy) or a 4xx refusal, never a deadlock or a crash
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await statusOf(w.v2)).toBe('retired');
  });

  test('lock-wait: two unpublishes of the same version: one retires it, the other returns changed:false, one audit row, no 40P01', async () => {
    const w = await twoVersions();
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for no key update`, [w.v1]);
      const seeds = [await pidOf(x)];
      const a = unpub(w.v2, 'auto');
      await waitForWaiters(seeds, 1);
      const b = unpub(w.v2, 'none');
      await waitForWaiters(seeds, 2);
      expect(await advisoryWaiters(w.workflowId)).toBe(1);
      await x.query('commit');
      const rs = await Promise.all([a, b]);
      clean(rs);
      expect(rs.map((r) => (r.ok ? r.changed : null)).sort()).toEqual([false, true]);
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await statusOf(w.v2)).toBe('retired');
    expect(await pointerOf(w.workflowId)).toBe(w.v1); // the first (auto) one decided; the repeat moved nothing
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'workflow.unpublished' and target_id = $2`, [ws, w.v2])).length).toBe(1);
  });

  test('lock-wait: unpublish vs rename-column on the bound table completes without 40P01 (rename takes the same advisory lock and lock set)', async () => {
    const w = await forcedOrder(); // bound to the table; draft D above P
    const before = (await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [noteColumnId]))[0]!.key;
    const x = await adminClient();
    try {
      await x.query('begin');
      await x.query(`select id from public.workflow_versions where id = $1 for update`, [w.draftId]);
      const seeds = [await pidOf(x)];
      const u = unpub(w.previousId);
      await waitForWaiters(seeds, 1);
      const ren = go(() => rename(`memo_${++n}`));
      await waitForWaiters(seeds, 2);
      expect(await advisoryWaiters(w.workflowId)).toBe(1); // the rename queues on the workflow's advisory lock behind the unpublish
      await x.query('commit');
      const [ur, rr] = await Promise.all([u, ren]);
      clean([ur, rr]);
      expect(ur).toMatchObject({ ok: true, changed: true });
      expect(rr.status).toBe(200);
    } finally {
      await x.query('rollback').catch(() => undefined);
      x.release();
    }
    expect(await statusOf(w.previousId)).toBe('retired');
    expect((await rename(before)).status).toBe(200);
  });
});
