// SP-CB-01 slice 6: `sensitive.backfill` end to end (trigger, queue, vault, audit, status, isolation). Fictional data only: the ID numbers
// are built at run time (random digits plus the Verhoeff check digit) and never printed.
import { randomInt } from 'node:crypto';
import { verhoeffCheckDigit } from '@wb/types';
import { SensitiveValueService } from '../../src/common/secrets/sensitive-value.service';
import { PlatformError } from '../../src/common/errors';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue, runMaintenanceJobs } from '../support/jobs';
import { relOf } from '../support/physical';
import { readSecret } from '../support/secrets';

jest.setTimeout(300_000);
const REASON = 'Customer asked us to verify the record on a call';
// a fixed fictional range: every number starts 99990000 (never issued), random last digits, then the Verhoeff check digit
const badId = (): string => {
  const i = fakeId();
  return i.slice(0, 11) + String((Number(i[11]) + 1) % 10);
};
const fakeId = (): string => {
  const base = '99990000' + Array.from({ length: 3 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};

describe('[platform] [security] sensitive.backfill end to end', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let n = 0;
  const vaultIds = (w = ws) => adminSql<{ id: string }>(`select id from private.secrets where workspace_id = $1 and name like 'sv:%'`, [w]).then((r) => r.map((x) => x.id));
  const fresh = async (w = ws, owner: 'alice' | 'bob' = 'alice') =>
    makeTable(w, owner, `bf${++n}`, [colReq('text', { key: 'name' }), colReq('text', { key: 'plain_uid' }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
  const add = async (tableId: string, plain: string | null): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x', ...(plain === null ? {} : { plain_uid: plain }) } });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const cells = async (tableId: string): Promise<Record<string, string | null>> => {
    const [c] = await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'uid'`, [tableId]);
    const rows = await adminSql<{ id: string; v: string | null }>(`select id, "${c!.phys}" v from ${await relOf(adminSql, tableId)}`);
    return Object.fromEntries(rows.map((r) => [r.id, r.v]));
  };
  const start = (tableId: string, sourceKey = 'plain_uid', targetKey = 'uid', who: 'alice' | 'bob' = 'alice') => as(who).post(`/v1/tables/${tableId}/sensitive-backfill`).send({ sourceKey, targetKey });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    other = (await makeWorkspace('dave')).id;
    await grantPermissionRole(ws, 'carol', 'revealer', ['unmask_data']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('seals valid values, skips empty and invalid with counts only, audits start and finish, and the vault opens to the source value', async () => {
    const tbl = await fresh();
    const good = [fakeId(), fakeId()];
    const bad = (() => { const i = fakeId(); return i.slice(0, 11) + String((Number(i[11]) + 1) % 10); })();
    const r1 = await add(tbl.id, good[0]!);
    await add(tbl.id, good[1]!);
    await add(tbl.id, bad);
    await add(tbl.id, null);
    const res = await start(tbl.id);
    expect(res.status).toBe(202);
    await runMaintenanceJobs(t);
    const st = await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}`);
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ state: 'finished', counts: { scanned: 4, sealed: 2, skippedEmpty: 1, skippedInvalid: 1, alreadySet: 0 } });
    const cs = await cells(tbl.id);
    expect(Object.values(cs).filter(Boolean)).toHaveLength(2);
    const token = cs[r1]!.slice(0, 36);
    expect((await readSecret(`sv:${ws}:${token}`)) === good[0]).toBe(true);
    // the audited counts carry no value
    const audit = await adminSql(`select action, data from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill' and target_id = $2 order by created_at`, [ws, tbl.id]);
    expect(audit.map((a) => (a as { data: { phase: string } }).data.phase)).toEqual(['start', 'finish']);
    const text = JSON.stringify([audit, st.body, res.body]);
    for (const v of [...good, bad, token]) expect(text.includes(v)).toBe(false);
    // the masked read of the TARGET cell never carries the value (the plain source column still does, by design)
    const row = await as('alice').get(`/v1/tables/${tbl.id}/rows/${r1}`);
    const body = row.body as { values?: Record<string, unknown>; body?: Record<string, unknown> };
    const target = (body.values ?? body.body ?? {}).uid;
    expect(target === undefined || !JSON.stringify(target).includes(good[0]!)).toBe(true);
  });

  test('a rerun seals nothing (already_set), and a run resumed after a partial state ends in the same state with no extra vault rows', async () => {
    const tbl = await fresh();
    const ids = [] as string[];
    for (let i = 0; i < 4; i++) ids.push(await add(tbl.id, fakeId()));
    await start(tbl.id);
    await runMaintenanceJobs(t);
    const first = await cells(tbl.id);
    const vault1 = (await vaultIds()).length;
    const again = await start(tbl.id);
    await runMaintenanceJobs(t);
    expect(await cells(tbl.id)).toEqual(first);
    expect((await vaultIds()).length).toBe(vault1);
    expect((await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${again.body.runId}`)).body.counts).toMatchObject({ sealed: 0, alreadySet: 4 });
    // simulate an interruption after two rows: the other two have no token and no vault row
    const [c] = await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'uid'`, [tbl.id]);
    for (const id of ids.slice(2)) {
      const tok = first[id]!.slice(0, 36);
      await adminSql(`delete from private.secrets where workspace_id = $1 and id = $2`, [ws, tok]);
      await adminSql(`update ${await relOf(adminSql, tbl.id)} set "${c!.phys}" = null where id = $1`, [id]);
    }
    const resumed = await start(tbl.id);
    await runMaintenanceJobs(t);
    expect((await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${resumed.body.runId}`)).body.counts).toMatchObject({ sealed: 2, alreadySet: 2 });
    expect((await vaultIds()).length).toBe(vault1);
    expect(Object.values(await cells(tbl.id)).filter(Boolean)).toHaveLength(4);
  });

  test('a carrier of unmask_data reads the backfilled value through the normal audited unmask', async () => {
    const tbl = await fresh();
    const v = fakeId();
    const rowId = await add(tbl.id, v);
    await start(tbl.id);
    await runMaintenanceJobs(t);
    const ok = await as('carol').post(`/v1/tables/${tbl.id}/rows/${rowId}/columns/uid/unmask`).send({ reason: REASON });
    expect(ok.body).toEqual({ value: v });
  });

  test('refusals: wrong target kind, source already sensitive, same column, unknown column, and nothing is queued or audited for them', async () => {
    const tbl = await fresh();
    const before = await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws]);
    expect((await start(tbl.id, 'plain_uid', 'name')).status).toBe(422);
    expect((await start(tbl.id, 'uid', 'uid')).status).toBe(422);
    expect((await start(tbl.id, 'plain_uid', 'plain_uid')).status).toBe(422);
    expect((await start(tbl.id, 'uid', 'plain_uid')).status).toBe(422);
    expect((await start(tbl.id, 'nope', 'uid')).status).toBe(422);
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws])).length).toBe(before.length);
  });

  test('permission: a member without manage_tables is refused (start and status), and nothing runs', async () => {
    const tbl = await fresh();
    await add(tbl.id, fakeId());
    const denied = await start(tbl.id, 'plain_uid', 'uid', 'bob');
    expect(denied.status).toBe(403);
    expect((await as('bob').get(`/v1/tables/${tbl.id}/sensitive-backfill/00000000-0000-4000-8000-000000000000`)).status).toBe(403);
    await runMaintenanceJobs(t);
    expect(Object.values(await cells(tbl.id)).filter(Boolean)).toHaveLength(0);
  });

  test('workspace isolation: a person of another workspace cannot start or read a run on this table, and a token does not open in another workspace', async () => {
    const tbl = await fresh();
    const rowId = await add(tbl.id, fakeId());
    const res = await start(tbl.id);
    await runMaintenanceJobs(t);
    const intruder = await as('dave').post(`/v1/tables/${tbl.id}/sensitive-backfill`).send({ sourceKey: 'plain_uid', targetKey: 'uid' });
    expect([403, 404]).toContain(intruder.status);
    const peek = await as('dave').get(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}`);
    expect([403, 404]).toContain(peek.status);
    const token = (await cells(tbl.id))[rowId]!.slice(0, 36);
    expect(await vaultIds(other)).not.toContain(token);
    expect((await adminSql(`select 1 from private.secrets where workspace_id = $1 and id = $2`, [other, token])).length).toBe(0);
  });

  test('a config-data table is refused (the silent write would skip the config gate), nothing queued or audited', async () => {
    const tbl = await fresh();
    await adminSql(`update public.data_tables set data_role = 'config', row_key_column_id = (select id from public.data_columns where table_id = $1 and key = 'name') where id = $1`, [tbl.id]);
    const before = await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws]);
    const r = await start(tbl.id);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('config_table');
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws])).length).toBe(before.length);
  });

  test('a vault failure on the 2nd row rolls the whole batch back (no vault rows, no target cells, no successful finish) and a retry succeeds', async () => {
    const tbl = await fresh();
    for (let i = 0; i < 3; i++) await add(tbl.id, fakeId());
    const vaultBefore = (await vaultIds()).length;
    const svc = t.app.get(SensitiveValueService, { strict: false });
    const real = svc.write.bind(svc);
    // the 1st write of every attempt (a batch starts with row 1) is real; every later write fails, so each redelivery fails on the 2nd row
    let calls = 0;
    let inBatch = 0;
    const spy = jest.spyOn(svc, 'write').mockImplementation((...a: Parameters<typeof svc.write>) => {
      calls += 1;
      inBatch += 1;
      if (inBatch >= 2) { inBatch = 0; return Promise.reject(new PlatformError('not_ready', 'vault unavailable')); }
      return real(...a);
    });
    try {
      const res = await start(tbl.id);
      expect(res.status).toBe(202);
      await runMaintenanceJobs(t).catch(() => undefined);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect((await vaultIds()).length).toBe(vaultBefore);
      expect(Object.values(await cells(tbl.id)).filter(Boolean)).toHaveLength(0);
      // never a successful finish: the only finish entry a run can have here is the dead-letter one (outcome failed, counts only)
      const fin = await adminSql<{ outcome: string }>(`select data->>'outcome' outcome from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill' and target_id = $2 and data->>'phase' = 'finish' and data->>'runId' = $3`, [ws, tbl.id, res.body.runId]);
      expect(fin.filter((f) => f.outcome !== 'failed')).toHaveLength(0);
      const failedSt = await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}`);
      expect(failedSt.body).toMatchObject({ clean: false });
      expect(failedSt.body.state).not.toBe('finished');
    } finally {
      spy.mockRestore();
    }
    const retry = await start(tbl.id);
    await runMaintenanceJobs(t);
    expect((await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${retry.body.runId}`)).body).toMatchObject({ state: 'finished', clean: true, counts: { sealed: 3 } });
    expect(Object.values(await cells(tbl.id)).filter(Boolean)).toHaveLength(3);
  });

  test('an archived row is counted as skippedArchived, stays only in the plain column, and the status is not clean', async () => {
    const tbl = await fresh();
    await add(tbl.id, fakeId());
    const arch = await add(tbl.id, fakeId());
    await adminSql(`update ${await relOf(adminSql, tbl.id)} set archived_at = now() where id = $1`, [arch]);
    const res = await start(tbl.id);
    await runMaintenanceJobs(t);
    const st = await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}`);
    expect(st.body).toMatchObject({ state: 'finished', clean: false, counts: { scanned: 2, sealed: 1, skippedArchived: 1 } });
    expect((await cells(tbl.id))[arch]).toBeNull();
  });

  test('a target whose validator is not aadhaar is refused (target_validator), nothing queued or audited', async () => {
    const tbl = await makeTable(ws, 'alice', `bfv${++n}`, [colReq('text', { key: 'plain_uid' }), colReq('sensitive', { key: 'uid', options: { validator: 'none' } })]);
    const before = await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws]);
    const r = await start(tbl.id);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('target_validator');
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill'`, [ws])).length).toBe(before.length);
  });

  test('a second start while the first run has no finish entry is refused 409 run_in_progress; after the run finished a new start is accepted', async () => {
    const tbl = await fresh();
    await add(tbl.id, fakeId());
    const first = await start(tbl.id);
    expect(first.status).toBe(202);
    const second = await start(tbl.id);
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.body)).toContain('run_in_progress');
    await runMaintenanceJobs(t);
    expect((await start(tbl.id)).status).toBe(202);
    await runMaintenanceJobs(t);
  });

  test('scrub: the plain value leaves row_history, events, job payloads, queue_outbox and dead_letters once the run is clean; a dirty run cannot scrub; repeating it is a no-op; the plain column can then be dropped', async () => {
    const tbl = await fresh();
    const [v1, v2, v3] = [fakeId(), fakeId(), fakeId()];
    // a REAL row.updated: the table has an enabled row_updated invoker, so the edit publishes the event (with `previous`) through the outbox
    const { workflowId } = await makeWorkflow(ws, 'alice', {
      key: `scrubwf${++n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const inv = await as('alice').post(`/v1/workflows/${workflowId}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId: tbl.id, config: {}, inputMapping: {} });
    expect(inv.status).toBe(201);
    const created = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x', plain_uid: v1 } });
    expect(created.status).toBe(201);
    await add(tbl.id, v2);
    // an edit of the plain column: history keeps the old and the new value
    const edited = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${created.body.id}`).send({ values: { plain_uid: v3 }, expectedVersion: created.body.version });
    expect(edited.status).toBe(200);
    // an event copy (synthetic: this path is not produced by the edit above) and a dead-letter copy. The dead letter is SYNTHETIC: a consumer
    // failure that exhausts its attempts needs a real failing BullMQ worker; the row has the exact shape `deadLetter()` in bullmq-transport.ts writes
    // ({ queue, message: <QueueMessage>, error }), and the message is a copy of the REAL outbox message produced above.
    await adminSql(`insert into public.events (workspace_id, source, type, table_id, row_id, payload) values ($1, 'row', 'row.updated', $2, $3, $4::jsonb)`, [ws, tbl.id, created.body.id, JSON.stringify({ tableId: tbl.id, previous: { plain_uid: v1 } })]);
    // the REAL consumer: the engine's row-event subscriber reads each row.created/row.updated and queues one `invoke` job per matching invoker,
    // whose payload is { invokerId, payload: { row, rowId, tableId, ... }, eventId }: the row sits one level down
    await drainQueue('wb_events');
    const invokeJobs = await adminSql<{ payload: { payload: { row: Record<string, unknown> } } }>(`select payload from public.jobs where workspace_id = $1 and kind = 'invoke' and payload #>> '{payload,tableId}' = $2`, [ws, tbl.id]);
    expect(invokeJobs.length).toBeGreaterThanOrEqual(1); // failing-first: the row_updated invoker matched the edit (created rows do not match it)
    expect(invokeJobs.some((j) => /^9999[0-9]{8}$/.test(String(j.payload.payload.row.plain_uid)))).toBe(true);
    const invokeOutbox = await adminSql<{ message: Record<string, unknown> }>(`select message from public.queue_outbox where workspace_id = $1 and message ->> 'kind' = 'invoke' and message #>> '{payload,payload,tableId}' = $2 and message::text ~ '9999[0-9]{8}'`, [ws, tbl.id]);
    expect(invokeOutbox.length).toBeGreaterThan(0);
    // a dead invoke message (SYNTHETIC like the row.updated one below, same reason): the dead-letter copy of the real invoke outbox message
    await adminSql(`insert into public.dead_letters (workspace_id, queue, source_queue, message, error) values ($1, 'wb_dlq', 'wb_jobs', $2::jsonb, 'boom')`, [ws, JSON.stringify({ queue: 'wb_jobs', message: invokeOutbox[0]!.message, error: 'boom' })]);
    const realMsg = await adminSql<{ message: Record<string, unknown> }>(`select message from public.queue_outbox where workspace_id = $1 and message #>> '{payload,tableId}' = $2 and message #>> '{payload,previous,plain_uid}' = $3`, [ws, tbl.id, v1]);
    expect(realMsg.length).toBeGreaterThan(0); // the real row.updated is in the outbox with the plain number in previous
    await adminSql(`insert into public.dead_letters (workspace_id, queue, source_queue, message, error) values ($1, 'wb_dlq', 'wb_events', $2::jsonb, 'boom')`, [ws, JSON.stringify({ queue: 'wb_events', message: realMsg[0]!.message, error: 'boom' })]);
    const holders = async (): Promise<number> => {
      const q = (rel: string, col: string, where: string) => adminSql(`select 1 from public.${rel} where workspace_id = $1 and ${col}::text ~ '9999[0-9]{8}' and ${where}`, [ws, tbl.id]);
      const parts = await Promise.all([
        q('row_history', 'changes', 'table_id = $2'),
        q('events', 'payload', 'table_id = $2'),
        q('jobs', 'payload', `(payload->>'tableId' = $2::text or payload #>> '{payload,tableId}' = $2::text)`),
        q('queue_outbox', 'message', `(message #>> '{payload,tableId}' = $2::text or message #>> '{payload,payload,tableId}' = $2::text)`),
        q('dead_letters', 'message', `(message #>> '{message,payload,tableId}' = $2::text or message #>> '{message,payload,payload,tableId}' = $2::text)`),
      ]);
      return parts.reduce((a, b) => a + b.length, 0);
    };
    expect(await holders()).toBeGreaterThan(0); // the problem: before the scrub the plain value is in the history
    const copies = async (rel: string, col: string, tcol: string) => (await adminSql(`select 1 from public.${rel} where workspace_id = $1 and ${col}::text ~ '9999[0-9]{8}' and ${tcol} = $2`, [ws, tbl.id])).length;
    expect(await copies('queue_outbox', 'message', `message #>> '{payload,tableId}'`)).toBeGreaterThan(0); // failing-first: the outbox holds the number
    expect(await copies('dead_letters', 'message', `message #>> '{message,payload,tableId}'`)).toBeGreaterThan(0);
    const res = await start(tbl.id);
    await runMaintenanceJobs(t);
    expect((await as('alice').get(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}`)).body).toMatchObject({ clean: true });

    // a run that is not clean cannot scrub
    const dirtyTbl = await fresh();
    await add(dirtyTbl.id, badId());
    const dirty = await start(dirtyTbl.id, 'plain_uid', 'uid');
    await runMaintenanceJobs(t);
    const refused = await as('alice').post(`/v1/tables/${dirtyTbl.id}/sensitive-backfill/${dirty.body.runId}/scrub`);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('run_not_clean');

    // a member without manage_tables cannot scrub
    expect((await as('bob').post(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}/scrub`)).status).toBe(403);

    const scrub = await as('alice').post(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}/scrub`);
    expect(scrub.status).toBe(200);
    expect(scrub.body).toMatchObject({ done: true });
    expect(scrub.body.scrubbed.history).toBeGreaterThan(0);
    expect(scrub.body.scrubbed.events).toBeGreaterThan(0);
    expect(scrub.body.scrubbed.jobs).toBeGreaterThanOrEqual(1); // the invoke jobs
    const maskedInvoke = await adminSql(`select 1 from public.jobs where workspace_id = $1 and kind = 'invoke' and payload #>> '{payload,tableId}' = $2 and payload #>> '{payload,row,plain_uid}' = '•'`, [ws, tbl.id]);
    expect(maskedInvoke.length).toBeGreaterThanOrEqual(1);
    expect(scrub.body.scrubbed.outbox).toBeGreaterThan(0);
    expect(scrub.body.scrubbed.deadLetters).toBe(2);
    expect(await copies('queue_outbox', 'message', `message #>> '{payload,tableId}'`)).toBe(0);
    expect(await copies('dead_letters', 'message', `message #>> '{message,payload,tableId}'`)).toBe(0);
    const masked = await adminSql(`select 1 from public.queue_outbox where workspace_id = $1 and message #>> '{payload,tableId}' = $2 and message #>> '{payload,previous,plain_uid}' = '•'`, [ws, tbl.id]);
    expect(masked.length).toBeGreaterThan(0);
    expect(await holders()).toBe(0);
    // the history still records that the column changed, as the mask
    const hist = await adminSql<{ changes: { column: string; old: unknown; new: unknown }[] }>(`select changes from public.row_history where workspace_id = $1 and table_id = $2 and row_id = $3 order by created_at`, [ws, tbl.id, created.body.id]);
    const plainChanges = hist.flatMap((h) => h.changes).filter((c) => c.column === 'plain_uid');
    expect(plainChanges.length).toBeGreaterThanOrEqual(2);
    for (const c of plainChanges) for (const v of [c.old, c.new]) expect(v === null || v === '•').toBe(true);
    // idempotent, audited with counts only
    expect((await as('alice').post(`/v1/tables/${tbl.id}/sensitive-backfill/${res.body.runId}/scrub`)).body).toMatchObject({ scrubbed: { history: 0, events: 0, jobs: 0, outbox: 0, deadLetters: 0 }, done: true });
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'sensitive.backfill' and target_id = $2 and data->>'phase' = 'scrub'`, [ws, tbl.id]);
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/9999[0-9]{8}/);
    // now the plain column can go; nothing of the value is left in history, events, jobs or the audit trail
    const [plainCol] = await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'plain_uid'`, [tbl.id]);
    expect((await as('alice').delete(`/v1/columns/${plainCol!.id}`)).status).toBe(204);
    await runMaintenanceJobs(t);
    expect(await holders()).toBe(0);
    expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and data::text ~ '9999[0-9]{8}'`, [ws])).length).toBe(0);
    // the sealed value is still there
    const token = (await cells(tbl.id))[created.body.id]!.slice(0, 36);
    expect((await readSecret(`sv:${ws}:${token}`)) === v3).toBe(true);
  });
});
