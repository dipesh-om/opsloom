import { createHash, createHmac } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { type InflowSync, type TableDTO, uuidv7 } from '@wb/types';
import { InflowWebhookGate } from '../../src/modules/inflow/webhook/gate';
import { bcryptOps, signBody } from '../../src/modules/inflow/webhook/webhook-auth';
import { createTestApp, type TestApp } from '../support/app';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { adminSql } from '../support/db';
import { setQueueDepth } from '../support/outbox';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { makeConnection, makeSync } from '../support/inflow';

// Track E Task 13: the public webhook endpoint. Each row goes through RowWriter (tens of ms), so batches stay small.

const sign = (body: string, secret: string): string => `sha256=${signBody(Buffer.from(body), secret)}`;

describe('[inflow] webhook', () => {
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let wh: InflowSync;
  let secret: string;
  const col: Record<string, string> = {};
  let seq = 0;

  const post = (syncId: string, body: string, headers: Record<string, string>) => {
    const r = http().post(`/v1/inflow/webhooks/${syncId}`).set('content-type', 'application/json');
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r.send(body);
  };
  const signed = (body: string, headers: Record<string, string> = {}, id = wh.id, s = secret) => post(id, body, { 'x-wb-signature': sign(body, s), ...headers });
  const uid = (): string => `po-${Date.now()}-${++seq}`;
  const newSync = async (over: Partial<Parameters<typeof makeSync>[2]> = {}, tableId: string = table.id): Promise<{ s: InflowSync; secret: string }> => {
    const s = await makeSync(
      tableId,
      conn,
      {
        name: `Hook ${++seq}`,
        stream: 'payload',
        trigger: 'webhook',
        mode: 'incremental',
        mapping: [
          { source: '$["id"]', columnId: col.ext_id! },
          { source: '$["total"]', columnId: col.total! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'alice' },
    );
    const r = await as('alice').post(`/v1/inflow/syncs/${s.id}/webhook-secret`).expect(201);
    return { s, secret: (r.body as { secret: string }).secret };
  };
  let conn: string;
  const runsOf = (syncId: string): Promise<{ id: string; status: string; trigger: string; rows_inserted: number; rows_failed: number; finished_at: Date | null }[]> =>
    adminSql(`select id, status, trigger, rows_inserted, rows_failed, finished_at from public.inflow_runs where sync_id = $1 order by created_at`, [syncId]);
  const receiptsOf = (syncId: string): Promise<{ idempotency_key: string; status: string; rows: number }[]> =>
    adminSql(`select idempotency_key, status, rows from public.inflow_webhook_receipts where sync_id = $1`, [syncId]);
  const rowsIn = (): Promise<{ ext_id: string; total: string; src: string | null; key: string | null }[]> => {
    const phys = (k: string): string => `"${(meta as { columnsByKey: Map<string, { physicalName: string }> }).columnsByKey.get(k)!.physicalName}"`;
    return adminSql(`select ${phys('ext_id')} ext_id, ${phys('total')}::text total, _source_id::text src, _external_key key from ${metaRel()} order by 1`);
  };
  let meta: unknown;
  const metaRel = (): string => `${(meta as { schema: string }).schema}.${(meta as { physicalName: string }).physicalName}`;

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, webhookIpPerMinute: 1_000_000 } }] });
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'hook_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('number', { key: 'total', label: 'Total' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    const { TableCatalog } = await import('../../src/modules/tables/table-catalog');
    const { DbService } = await import('../../src/db/db.service');
    meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = (await makeConnection(ws, { connectorKey: 'webhook', name: 'Hook', config: {} }, { by: 'alice' })).id;
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
    ({ s: wh, secret } = await newSync());
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('valid HMAC, array body → 202 counts and rows upserted with origin inflow', async () => {
    const a = uid();
    const b = uid();
    const body = JSON.stringify([{ id: a, total: 10 }, { id: b, total: 20 }]);
    const r = await signed(body).expect(202);
    expect(r.body).toEqual({ inserted: 2, updated: 0, unchanged: 0, failed: 0 });
    expect(r.headers['idempotent-replay']).toBeUndefined();
    const rows = (await rowsIn()).filter((x) => [a, b].includes(x.ext_id));
    expect(rows.map((x) => [x.ext_id, x.total, x.src, x.key])).toEqual([a, b].sort().map((id) => [id, id === a ? '10' : '20', wh.id, id]));
    // one finished run per accepted call, trigger webhook
    const runs = await runsOf(wh.id);
    const last = runs[runs.length - 1]!;
    expect(last).toMatchObject({ status: 'succeeded', trigger: 'webhook', rows_inserted: 2, rows_failed: 0 });
    expect(last.finished_at).not.toBeNull();
    // an update and an unchanged record on the next call
    const again = JSON.stringify([{ id: a, total: 11 }, { id: b, total: 20 }]);
    expect((await signed(again).expect(202)).body).toEqual({ inserted: 0, updated: 1, unchanged: 1, failed: 0 });
  });

  test('one rows.upserted for the whole request, origin inflow, carrying the run id; no per-row events', async () => {
    const t2 = await makeTable(ws, 'alice', 'hook_events', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true })]);
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_created', $4, true)`, [ws, uuidv7(), wf, t2.id]);
    const s = await makeSync(t2.id, conn, { name: 'ev', stream: 'payload', trigger: 'webhook', mode: 'incremental', mapping: [{ source: '$["id"]', columnId: t2.columns.find((c) => c.key === 'ext_id')!.id }], upsertKeyColumnId: t2.columns.find((c) => c.key === 'ext_id')!.id }, { by: 'alice' });
    const sec = ((await as('alice').post(`/v1/inflow/syncs/${s.id}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    await signed(JSON.stringify([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }]), {}, s.id, sec).expect(202);
    const [run] = await runsOf(s.id);
    const own = (await adminSql<{ message: { kind: string; payload: { tableId?: string; origin?: string; syncRunId?: string } } }>(`select message from public.queue_outbox where queue = 'wb_events' and message->'payload'->>'tableId' = $1 order by id`, [t2.id])).map((m) => m.message);
    const rowEvents = own.filter((m) => /^rows?\./.test(m.kind));
    expect(rowEvents.map((m) => m.kind)).toEqual(['rows.upserted']);
    expect(rowEvents[0]!.payload).toMatchObject({ origin: 'inflow', syncRunId: run!.id });
  });

  test('single object body accepted; x-wb-secret (bcrypt) accepted', async () => {
    const body = JSON.stringify({ id: uid(), total: 5 });
    expect((await signed(body).expect(202)).body.inserted).toBe(1);
    const other = JSON.stringify({ id: uid(), total: 6 });
    expect((await post(wh.id, other, { 'x-wb-secret': secret }).expect(202)).body.inserted).toBe(1);
  });

  test('[platform-admin] a suspended workspace holds the call (503 + Retry-After, nothing written, retried after resume); a deleting one is 404', async () => {
    const id = uid();
    const body = JSON.stringify({ id, total: 5 });
    const setWs = (status: string): Promise<unknown[]> =>
      adminSql(`update public.workspaces set status = $2, status_reason = null, purge_after = case when $2 = 'deleting' then now() + interval '30 days' end where id = $1`, [ws, status]);
    const runsBefore = (await runsOf(wh.id)).length;
    const receiptsBefore = (await receiptsOf(wh.id)).length;
    try {
      await setWs('suspended');
      const held = await signed(body);
      expect([held.status, held.body.code]).toEqual([503, 'queue_backpressure']);
      expect(Number(held.headers['retry-after'])).toBeGreaterThan(0);
      // an unsigned caller learns nothing about the state: still 401
      expect((await post(wh.id, body, {})).status).toBe(401);
      expect((await rowsIn()).some((x) => x.ext_id === id)).toBe(false);
      expect((await runsOf(wh.id)).length).toBe(runsBefore);
      expect((await receiptsOf(wh.id)).length).toBe(receiptsBefore);
      await setWs('deleting');
      expect((await signed(body)).status).toBe(404);
      expect((await rowsIn()).some((x) => x.ext_id === id)).toBe(false);
      await setWs('active');
      expect((await signed(body)).status).toBe(202); // the sender's retry after the resume is applied (no receipt was left behind)
      expect((await rowsIn()).some((x) => x.ext_id === id)).toBe(true);
    } finally {
      await setWs('active');
    }
  });

  test('bad signature → 401 invalid_signature; unknown or other-tenant sync id → 404; disabled sync → 404', async () => {
    const body = JSON.stringify({ id: uid(), total: 1 });
    for (const h of [{ 'x-wb-signature': sign(body, 'wrong') } as Record<string, string>, { 'x-wb-secret': 'wrong-secret' }, { 'x-wb-signature': 'sha256=zz' }, {}]) {
      const r = await post(wh.id, body, h);
      expect([r.status, r.body.code]).toEqual([401, 'invalid_signature']);
    }
    // a valid MAC over a different body
    expect((await post(wh.id, body, { 'x-wb-signature': sign('{}', secret) })).status).toBe(401);
    // the secret goes in a header only: in the URL it is not looked at
    expect((await http().post(`/v1/inflow/webhooks/${wh.id}?secret=${encodeURIComponent(secret)}&x-wb-secret=${encodeURIComponent(secret)}`).set('content-type', 'application/json').send(body)).status).toBe(401);
    // unknown, malformed
    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const r = await signed(body, {}, id);
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    // a sync of another workspace that is not a webhook sync: 404 whoever asks
    const manual = await makeSync(table.id, conn, { name: 'manual one', stream: 'payload' }, { by: 'alice' });
    expect((await signed(body, {}, manual.id)).status).toBe(404);
    // the workspace in the body is never trusted: it lands where the URL's sync says, and claims change nothing
    const rb = JSON.stringify({ id: uid(), total: 2, workspaceId: '00000000-0000-4000-8000-00000000dead', workspace_id: 'x' });
    expect((await signed(rb).expect(202)).body.inserted).toBe(1);
    // disabled → 404, and a call that was fine before is now refused without touching the table
    const { s: dis, secret: ds } = await newSync();
    await as('alice').patch(`/v1/inflow/syncs/${dis.id}`).send({ enabled: false }).expect(200);
    const r = await signed(body, {}, dis.id, ds);
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    expect(await runsOf(dis.id)).toHaveLength(0);
    // another sync's secret never opens this one
    const { s: other, secret: os } = await newSync();
    expect((await signed(body, {}, wh.id, os)).status).toBe(401);
    expect((await signed(body, {}, other.id, secret)).status).toBe(401);
  });

  test('x-wb-secret: same Idempotency-Key twice → second 202 zeros + Idempotent-Replay; one receipt row', async () => {
    const { s, secret: sec } = await newSync();
    const viaSecret = (body: string, key?: string, id = s.id, sc = sec) => post(id, body, { 'x-wb-secret': sc, ...(key ? { 'idempotency-key': key } : {}) });
    const body = JSON.stringify([{ id: uid(), total: 1 }]);
    const first = await viaSecret(body, 'order-42').expect(202);
    expect(first.body).toEqual({ inserted: 1, updated: 0, unchanged: 0, failed: 0 });
    // even a different body with the same key is a replay
    const second = await viaSecret(JSON.stringify([{ id: uid(), total: 9 }]), 'order-42').expect(202);
    expect(second.body).toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 0 });
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(await receiptsOf(s.id)).toHaveLength(1);
    expect(await runsOf(s.id)).toHaveLength(1);
    // the key is per sync: the same key on another sync is a fresh call
    const { s: s2, secret: sec2 } = await newSync();
    expect((await viaSecret(body, 'order-42', s2.id, sec2).expect(202)).headers['idempotent-replay']).toBeUndefined();
    // an invalid key is 400 and records nothing
    const bad = await viaSecret(body, 'x'.repeat(300));
    expect([bad.status, bad.body.code]).toEqual([400, 'bad_request']);
    // a replay needs valid credentials too
    expect((await post(s.id, body, { 'x-wb-secret': 'nope', 'idempotency-key': 'order-42' })).status).toBe(401);
  });

  test('HMAC calls ignore Idempotency-Key: a captured signed body resent with a NEW key does not apply again', async () => {
    const { s, secret: sec } = await newSync();
    const body = JSON.stringify([{ id: uid(), total: 1 }]);
    await signed(body, { 'idempotency-key': 'key-one-1' }, s.id, sec).expect(202);
    for (const key of ['key-two-2', 'key-three-3', undefined]) {
      const r = await signed(body, key ? { 'idempotency-key': key } : {}, s.id, sec).expect(202);
      expect(r.body).toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 0 });
      expect(r.headers['idempotent-replay']).toBe('true');
      expect(r.headers['idempotency-key-ignored']).toBe(key ? 'true' : undefined);
    }
    expect(await receiptsOf(s.id)).toHaveLength(1);
    expect((await receiptsOf(s.id))[0]!.idempotency_key).toMatch(/^h:[0-9a-f]{64}$/);
    expect(await runsOf(s.id)).toHaveLength(1);
    // a malformed key is 400 on the signed path too (validated before it is ignored), and records nothing
    for (const bad of ['x'.repeat(256), 'a\tb']) {
      const r = await signed(body, { 'idempotency-key': bad }, s.id, sec);
      expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
    }
    expect(await receiptsOf(s.id)).toHaveLength(1);
  });

  test('no Idempotency-Key: identical body replay is detected by payload hash', async () => {
    const { s, secret: sec } = await newSync();
    const body = JSON.stringify([{ id: uid(), total: 3 }]);
    expect((await signed(body, {}, s.id, sec).expect(202)).body.inserted).toBe(1);
    const again = await signed(body, {}, s.id, sec).expect(202);
    expect(again.body).toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 0 });
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(await receiptsOf(s.id)).toHaveLength(1);
    // the same records in a different byte layout are a different payload
    expect((await signed(JSON.stringify(JSON.parse(body), null, 1), {}, s.id, sec).expect(202)).headers['idempotent-replay']).toBeUndefined();
  });

  test('body that is neither an object nor an array of objects → 422 type_mismatch (boundary inflow.webhook)', async () => {
    for (const bad of ['"text"', '42', 'null', '[1,2]', '[{"id":"a"},"x"]', '{not json']) {
      const r = await signed(bad);
      expect([r.status, r.body.code, r.body.details?.boundary]).toEqual([422, 'type_mismatch', 'inflow.webhook']);
    }
    // the signature is checked before parsing: broken JSON with a bad signature is a 401
    expect((await post(wh.id, '{not json', { 'x-wb-signature': sign('x', secret) })).status).toBe(401);
    // a rejected body burns neither its idempotency key nor a run
    const before = (await runsOf(wh.id)).length;
    const body = '[{"id":"a"},"x"]';
    await signed(body).expect(422);
    expect((await receiptsOf(wh.id)).some((x) => x.idempotency_key === `h:${createHash('sha256').update(body).digest('hex')}`)).toBe(false);
    expect((await runsOf(wh.id)).length).toBe(before);
  });

  test('size and record-count limits: over 1 MB or over 250 records → 413 payload_too_large', async () => {
    const big = JSON.stringify({ id: 'x', pad: 'y'.repeat(1024 * 1024 + 10) });
    const r = await signed(big);
    expect([r.status, r.body.code]).toEqual([413, 'payload_too_large']);
    const many = JSON.stringify(Array.from({ length: 251 }, (_, i) => ({ id: `m${i}` })));
    const m = await signed(many);
    expect([m.status, m.body.code]).toEqual([413, 'payload_too_large']);
    // an oversize body with a wrong signature never reaches auth either way: still only 413, no secret work
  });

  test('per-row cell errors → counted failed, stored as run errors, still 202', async () => {
    const { s, secret: sec } = await newSync();
    const good = uid();
    const body = JSON.stringify([{ id: good, total: 1 }, { id: uid(), total: 'not a number' }, { id: uid(), total: { nested: 1 } }]);
    const r = await signed(body, {}, s.id, sec).expect(202);
    expect(r.body).toEqual({ inserted: 1, updated: 0, unchanged: 0, failed: 2 });
    const [run] = await runsOf(s.id);
    expect(run).toMatchObject({ status: 'partial', rows_failed: 2 });
    const errs = await adminSql<{ reason: string; sample: unknown }>(`select reason, sample from public.inflow_run_errors where run_id = $1`, [run!.id]);
    expect(errs).toHaveLength(2);
    // the stored sample never carries the webhook secret
    expect(JSON.stringify(errs)).not.toContain(sec);
  });

  test('burst over 600/min → 429 rate_limited', async () => {
    const { s, secret: sec } = await newSync();
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens) values ($1, $2, -100000)`, [ws, `inflow_webhook:${s.id}`]);
    const r = await signed(JSON.stringify({ id: uid(), total: 2 }), {}, s.id, sec);
    expect([r.status, r.body.code]).toEqual([429, 'rate_limited']);
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(await runsOf(s.id)).toHaveLength(0);
    // the bucket refills: a full bucket lets the same call through
    await adminSql(`update public.rate_buckets set tokens = 600, updated_at = now() where workspace_id = $1 and bucket_key = $2`, [ws, `inflow_webhook:${s.id}`]);
    expect((await signed(JSON.stringify({ id: uid(), total: 2 }), {}, s.id, sec)).status).toBe(202);
  });

  test('failed credentials are rate limited per sync and never reach the work of a valid sender', async () => {
    const { s, secret: sec } = await newSync();
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens) values ($1, $2, -100000)`, [ws, `inflow_webhook_auth:${s.id}`]);
    const body = JSON.stringify({ id: uid(), total: 1 });
    const limited = await post(s.id, body, { 'x-wb-secret': 'guess-2' });
    expect([limited.status, limited.body.code]).toEqual([429, 'rate_limited']);
    expect(limited.headers['retry-after']).toBeDefined();
    // the HMAC path of the real sender is not charged
    expect((await signed(body, {}, s.id, sec)).status).toBe(202);
  });

  test('a sync without a webhook secret rejects every call with 401 invalid_signature', async () => {
    const s = await makeSync(table.id, conn, { name: 'nosecret', stream: 'payload', trigger: 'webhook', mode: 'incremental' }, { by: 'alice' });
    const body = JSON.stringify({ id: 'x' });
    for (const h of [{ 'x-wb-signature': sign(body, '') } as Record<string, string>, { 'x-wb-signature': sign(body, 'undefined') }, { 'x-wb-secret': '' }, { 'x-wb-secret': 'anything' }, {}]) {
      const r = await post(s.id, body, h);
      expect([r.status, r.body.code]).toEqual([401, 'invalid_signature']);
    }
    expect(await runsOf(s.id)).toHaveLength(0);
  });

  test('a rotated secret invalidates the old one at once', async () => {
    const { s, secret: old } = await newSync();
    const fresh = ((await as('alice').post(`/v1/inflow/syncs/${s.id}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    const body = JSON.stringify({ id: uid(), total: 1 });
    expect((await signed(body, {}, s.id, old)).status).toBe(401);
    expect((await signed(body, {}, s.id, fresh)).status).toBe(202);
  });

  test('quota: runs_per_hour reached → 429 quota_exceeded, nothing recorded, and the same call works after the quota is raised', async () => {
    const { s, secret: sec } = await newSync();
    await adminSql(`update workspace_quotas set runs_per_hour = 0 where workspace_id = $1`, [ws]);
    try {
      const body = JSON.stringify({ id: uid(), total: 1 });
      const r = await signed(body, { 'idempotency-key': 'quota-key-1' }, s.id, sec);
      expect([r.status, r.body.code]).toEqual([429, 'quota_exceeded']);
      expect(await receiptsOf(s.id)).toHaveLength(0);
      await adminSql(`update workspace_quotas set runs_per_hour = 1000 where workspace_id = $1`, [ws]);
      expect((await signed(body, { 'idempotency-key': 'quota-key-1' }, s.id, sec)).status).toBe(202);
    } finally {
      await adminSql(`update workspace_quotas set runs_per_hour = 1000 where workspace_id = $1`, [ws]);
    }
  });

  test('capacity: a full queue → 503 queue_backpressure with Retry-After, nothing recorded', async () => {
    const { s, secret: sec } = await newSync();
    await setQueueDepth(ws, (t.app.get(JOBS_CONFIG) as JobsConfig).queueDepthPause + 1);
    try {
      const r = await signed(JSON.stringify({ id: uid(), total: 1 }), {}, s.id, sec);
      expect([r.status, r.body.code]).toEqual([503, 'queue_backpressure']);
      expect(r.headers['retry-after']).toBeDefined();
      expect(await receiptsOf(s.id)).toHaveLength(0);
    } finally {
      await setQueueDepth(ws, 0);
    }
  });

  test('a webhook call never leaks the secret: not in the response, the run or the receipt', async () => {
    const { s, secret: sec } = await newSync();
    const r = await signed(JSON.stringify({ id: uid(), total: 1 }), {}, s.id, sec).expect(202);
    const dump = JSON.stringify([r.body, r.headers, await runsOf(s.id), await receiptsOf(s.id)]);
    expect(dump).not.toContain(sec);
    const bad = await post(s.id, '{}', { 'x-wb-secret': sec + 'x' });
    expect(JSON.stringify([bad.body, bad.headers])).not.toContain(sec);
  });

  test('an unknown sync with x-wb-secret does no bcrypt and answers fast', async () => {
    const spy = jest.spyOn(bcryptOps, 'compare');
    try {
      const t0 = Date.now();
      const r = await post('00000000-0000-4000-8000-000000000001', '{}', { 'x-wb-secret': 'whatever' });
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect(spy).not.toHaveBeenCalled();
      expect(Date.now() - t0).toBeLessThan(500);
      // a secret-less known sync does none either (nothing to compare against)
      const s = await makeSync(table.id, conn, { name: 'nb', stream: 'payload', trigger: 'webhook', mode: 'incremental' }, { by: 'alice' });
      expect((await post(s.id, '{}', { 'x-wb-secret': 'whatever' })).status).toBe(401);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('x-wb-secret is charged to the auth bucket BEFORE the bcrypt compare: a correct secret with an empty bucket is 429', async () => {
    const { s, secret: sec } = await newSync();
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens) values ($1, $2, -100000)`, [ws, `inflow_webhook_auth:${s.id}`]);
    const r = await post(s.id, JSON.stringify({ id: uid(), total: 1 }), { 'x-wb-secret': sec });
    expect([r.status, r.body.code]).toEqual([429, 'rate_limited']);
    expect(r.headers['retry-after']).toBeDefined();
  });

  test('a busy sync (row lock held) → 429 rate_limited + Retry-After, no receipt, no run, the bucket token is refunded', async () => {
    const { s, secret: sec } = await newSync();
    const db = t.app.get(DbService);
    await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens) values ($1, $2, 100)`, [ws, `inflow_webhook:${s.id}`]);
    // a future updated_at clamps the refill to zero, so the stored tokens are exact: 99 after the take, 100 with the refund
    await adminSql(`update public.rate_buckets set updated_at = now() + interval '1 hour' where workspace_id = $1 and bucket_key = $2`, [ws, `inflow_webhook:${s.id}`]);
    await db.withWorker(ws, 'hold-lock', async (tx) => {
      await sql`select 1 from public.inflow_syncs where workspace_id = ${ws}::uuid and id = ${s.id}::uuid for no key update`.execute(tx);
      const t0 = Date.now();
      const r = await signed(JSON.stringify({ id: uid(), total: 1 }), {}, s.id, sec);
      expect([r.status, r.body.code]).toEqual([429, 'rate_limited']);
      expect(r.headers['retry-after']).toBe('1');
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(150); // it did retry for ~200 ms: the contention path really ran
    });
    expect(await receiptsOf(s.id)).toHaveLength(0);
    expect(await runsOf(s.id)).toHaveLength(0);
    const [b] = await adminSql<{ tokens: string }>(`select tokens::text from public.rate_buckets where workspace_id = $1 and bucket_key = $2`, [ws, `inflow_webhook:${s.id}`]);
    expect(Number(b!.tokens)).toBe(100);
    // released: the same call goes through
    expect((await signed(JSON.stringify({ id: uid(), total: 1 }), {}, s.id, sec)).status).toBe(202);
  });

  test('an FK key-share lock on the sync (a run insert elsewhere) does not refuse a call', async () => {
    const { s, secret: sec } = await newSync();
    const db = t.app.get(DbService);
    await db.withWorker(ws, 'hold-key-share', async (tx) => {
      await sql`select 1 from public.inflow_syncs where workspace_id = ${ws}::uuid and id = ${s.id}::uuid for key share`.execute(tx);
      const r = await signed(JSON.stringify({ id: uid(), total: 1 }), {}, s.id, sec);
      expect(r.status).toBe(202);
    });
  });

  test('two concurrent calls on one sync: never a 5xx, at least one 202, the rest retryable 429', async () => {
    const { s, secret: sec } = await newSync();
    const bodies = [0, 1].map(() => JSON.stringify(Array.from({ length: 8 }, () => ({ id: uid(), total: 1 }))));
    const rs = await Promise.all(bodies.map((b) => signed(b, {}, s.id, sec)));
    const st = rs.map((r) => r.status);
    expect(st).toContain(202);
    expect(st.every((x) => x === 202 || x === 429)).toBe(true);
  });

  test('gzip bodies are inflated, then signed-checked over the inflated bytes; a gzip bomb hits the 1 MB cap; a short content-length never applies a partial body', async () => {
    const { s, secret: sec } = await newSync();
    const body = JSON.stringify({ id: uid(), total: 1 });
    const ok = await http().post(`/v1/inflow/webhooks/${s.id}`).set('content-type', 'application/octet-stream').set('content-encoding', 'gzip').set('x-wb-signature', sign(body, sec)).send(gzipSync(body));
    expect([ok.status, ok.body]).toEqual([202, { inserted: 1, updated: 0, unchanged: 0, failed: 0 }]);
    const bomb = gzipSync(Buffer.alloc(5 * 1024 * 1024, 0x20));
    expect(bomb.length).toBeLessThan(100_000);
    const b = await http().post(`/v1/inflow/webhooks/${s.id}`).set('content-type', 'application/octet-stream').set('content-encoding', 'gzip').set('x-wb-signature', sign('x', sec)).send(bomb);
    expect([b.status, b.body.code]).toEqual([413, 'payload_too_large']);
    // a corrupt gzip stream is a client error, never a 500, and applies nothing
    const corrupt = await http().post(`/v1/inflow/webhooks/${s.id}`).set('content-type', 'application/octet-stream').set('content-encoding', 'gzip').set('x-wb-signature', sign(body, sec)).send(Buffer.from('not gzip at all'));
    expect([corrupt.status, corrupt.body.code]).toEqual([400, 'bad_request']);
    const before = (await runsOf(s.id)).length;
    const full = JSON.stringify({ id: uid(), total: 2 });
    let status = 0;
    try {
      status = (await http().post(`/v1/inflow/webhooks/${s.id}`).set('content-type', 'application/json').set('x-wb-signature', sign(full, sec)).set('content-length', '5').send(full)).status;
    } catch {
      status = -1; // the connection was cut: also fine
    }
    expect(status).not.toBe(202);
    expect(status).toBeLessThan(500);
    expect((await runsOf(s.id)).length).toBe(before);
  });

  describe('CE-I2 configurable signature schemes', () => {
    const frappe = { scheme: 'hmac', header: 'x-frappe-webhook-signature', algorithm: 'sha256', encoding: 'base64' } as const;
    const b64 = (body: string, s: string): string => createHmac('sha256', s).update(body).digest('base64');
    const rotate = async (id: string, graceHours?: number): Promise<string> =>
      ((await as('alice').post(`/v1/inflow/syncs/${id}/webhook-secret`).send(graceHours === undefined ? {} : { graceHours }).expect(201)).body as { secret: string }).secret;

    test('a Frappe-signed (base64, named header) call is accepted; wrong signature, the default header and a replayed-with-changed-body call are 401', async () => {
      const { s, secret: sec } = await newSync({ webhookSignature: frappe });
      expect(s.webhookSignature).toMatchObject({ scheme: 'hmac', header: 'x-frappe-webhook-signature' });
      const body = JSON.stringify({ id: uid(), total: 7 });
      expect((await post(s.id, body, { 'x-frappe-webhook-signature': b64(body, sec) })).status).toBe(202);
      expect((await post(s.id, body, { 'x-frappe-webhook-signature': b64(body, 'wrong') })).status).toBe(401);
      expect((await post(s.id, body, { 'x-wb-signature': sign(body, sec) })).status).toBe(401); // the default scheme is off for this endpoint
      const other = JSON.stringify({ id: uid(), total: 8 });
      expect((await post(s.id, other, { 'x-frappe-webhook-signature': b64(body, sec) })).status).toBe(401);
    });

    test('a resent identical call is a no-op replay, never applied twice', async () => {
      const { s, secret: sec } = await newSync({ webhookSignature: frappe });
      const body = JSON.stringify({ id: uid(), total: 9 });
      const h = { 'x-frappe-webhook-signature': b64(body, sec) };
      expect((await post(s.id, body, h)).body).toMatchObject({ inserted: 1 });
      const again = await post(s.id, body, h).expect(202);
      expect(again.body).toEqual({ inserted: 0, updated: 0, unchanged: 0, failed: 0 });
      expect(again.headers['idempotent-replay']).toBe('true');
    });

    test('a signed timestamp outside the window is refused (replay), inside it is accepted', async () => {
      const cfg = { scheme: 'hmac', header: 'x-sig', algorithm: 'sha256', encoding: 'hex', timestampHeader: 'x-ts', toleranceSeconds: 60 } as const;
      const { s, secret: sec } = await newSync({ webhookSignature: cfg });
      const call = (ageSeconds: number) => {
        const body = JSON.stringify({ id: uid(), total: 1 });
        const ts = String(Math.floor(Date.now() / 1000) - ageSeconds);
        return post(s.id, body, { 'x-ts': ts, 'x-sig': createHmac('sha256', sec).update(`${ts}.${body}`).digest('hex') });
      };
      expect((await call(5)).status).toBe(202);
      expect((await call(600)).status).toBe(401);
    });

    test('rotation with a grace window keeps the previous secret valid, and the new one works; without it the old one is revoked at once', async () => {
      const { s, secret: old } = await newSync({ webhookSignature: frappe });
      const fresh = await rotate(s.id, 24);
      const body = () => JSON.stringify({ id: uid(), total: 2 });
      const withSecret = (b: string, k: string) => post(s.id, b, { 'x-frappe-webhook-signature': b64(b, k) });
      expect((await withSecret(body(), old)).status).toBe(202);
      expect((await withSecret(body(), fresh)).status).toBe(202);
      await adminSql(`update public.inflow_syncs set webhook_prev_expires_at = now() - interval '1 minute' where id = $1`, [s.id]);
      expect((await withSecret(body(), old)).status).toBe(401);
      expect((await withSecret(body(), fresh)).status).toBe(202);
      const third = await rotate(s.id);
      expect((await withSecret(body(), fresh)).status).toBe(401);
      expect((await withSecret(body(), third)).status).toBe(202);
    });

    test('a sync with a scheme refuses x-wb-secret (no timestamp window, no body binding); one without keeps it', async () => {
      const plain = await newSync();
      const scheme = await newSync({ webhookSignature: frappe });
      const body = JSON.stringify({ id: uid(), total: 5 });
      expect((await post(plain.s.id, body, { 'x-wb-secret': plain.secret })).status).toBe(202);
      expect((await post(scheme.s.id, body, { 'x-wb-secret': scheme.secret })).status).toBe(401);
    });

    test('moving the trigger off webhook clears the signature scheme; setting one on the new trigger is still refused', async () => {
      const { s } = await newSync({ webhookSignature: frappe });
      const r = await as('alice').patch(`/v1/inflow/syncs/${s.id}`).send({ trigger: 'manual', mode: 'full' });
      expect([r.status, r.body.webhookSignature ?? null]).toEqual([200, null]);
      const [row] = await adminSql<{ webhook_signature: unknown }>(`select webhook_signature from public.inflow_syncs where id = $1`, [s.id]);
      expect(row!.webhook_signature).toBeNull();
      const bad = await as('alice').patch(`/v1/inflow/syncs/${s.id}`).send({ trigger: 'manual', mode: 'full', webhookSignature: frappe });
      expect(bad.status).toBe(422);
    });

    test('the previous secret is removed once its grace window has passed', async () => {
      const { s, secret: old } = await newSync({ webhookSignature: frappe });
      await rotate(s.id, 24);
      const previous = (): Promise<unknown[]> => adminSql(`select 1 from private.secrets where name like $1`, [`%webhook:${s.id}:previous`]);
      expect(await previous()).toHaveLength(1);
      await adminSql(`update public.inflow_syncs set webhook_prev_expires_at = now() - interval '1 minute' where id = $1`, [s.id]);
      const body = JSON.stringify({ id: uid(), total: 1 });
      // signed with the REAL previous secret: refused because the window is over, and the cleanup then runs
      expect((await post(s.id, body, { 'x-frappe-webhook-signature': b64(body, old) })).status).toBe(401);
      const [row] = await adminSql<{ webhook_prev_expires_at: Date | null }>(`select webhook_prev_expires_at from public.inflow_syncs where id = $1`, [s.id]);
      expect(row!.webhook_prev_expires_at).toBeNull();
      expect(await previous()).toHaveLength(0); // the vault entry itself is gone, not only the timestamp
    });

    test('the default scheme also honours the grace window', async () => {
      const { s, secret: old } = await newSync();
      const fresh = await rotate(s.id, 1);
      const b = JSON.stringify({ id: uid(), total: 3 });
      expect((await signed(b, {}, s.id, old)).status).toBe(202);
      expect((await signed(JSON.stringify({ id: uid(), total: 4 }), {}, s.id, fresh)).status).toBe(202);
    });

    test('invalid configs are rejected at save: a forbidden header, a non-webhook sync, an unknown field', async () => {
      const bad = async (over: Partial<Parameters<typeof makeSync>[2]>) => as('alice').post(`/v1/tables/${table.id}/inflow/syncs`).send({ connectionId: conn, name: 'x', stream: 'payload', params: {}, filters: null, trigger: 'webhook', scheduleCron: null, mapping: [], upsertKeyColumnId: null, mode: 'incremental', cursorField: null, onDelete: 'keep', enabled: true, ...over });
      expect((await bad({ webhookSignature: { ...frappe, header: 'authorization' } })).status).toBe(422);
      expect((await bad({ webhookSignature: { ...frappe, header: 'x-wb-secret' } })).status).toBe(422);
      expect((await bad({ webhookSignature: { ...frappe, extra: 1 } as never })).status).toBe(422);
      expect((await bad({ trigger: 'manual', mode: 'full', webhookSignature: frappe })).status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('a sync that holds a matchBy it was saved with before webhooks refused it (forced into the row)', () => {
    let linked: TableDTO;
    let target: TableDTO;
    let hook: InflowSync;
    let hookSecret: string;
    let refCol: string;
    const tcol: Record<string, string> = {};

    beforeAll(async () => {
      linked = await makeTable(ws, 'alice', 'hook_drawdowns', [colReq('text', { key: 'reference', label: 'Reference', unique: true })]);
      refCol = linked.columns.find((c) => c.key === 'reference')!.id;
      target = await makeTable(ws, 'alice', 'hook_instalments', [
        colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
        colReq('link', { key: 'drawdown', label: 'Drawdown', linkTableId: linked.id }),
      ]);
      for (const c of target.columns) tcol[c.key] = c.id;
      ({ s: hook, secret: hookSecret } = await newSync({
        name: 'Hook matchBy',
        mapping: [{ source: '$["id"]', columnId: tcol.ext_id! }, { source: '$["drawdown"]', columnId: tcol.drawdown! }],
        upsertKeyColumnId: tcol.ext_id!,
      }, target.id));
      await adminSql(`update public.inflow_syncs set mapping = $2::jsonb where id = $1`, [hook.id, JSON.stringify([
        { source: '$["id"]', columnId: tcol.ext_id! },
        { source: '$["drawdown"]', columnId: tcol.drawdown!, matchBy: { columnId: refCol } },
      ])]);
    });

    test('a delivery fails the record: 202 with failed:1, the run is partial, no row is written', async () => {
      const body = JSON.stringify([{ id: uid(), drawdown: 'DD-0001' }]);
      const r = await signed(body, {}, hook.id, hookSecret).expect(202);
      expect(r.body).toMatchObject({ inserted: 0, failed: 1 });
      const runs = await runsOf(hook.id);
      expect(runs[runs.length - 1]).toMatchObject({ status: 'partial', rows_inserted: 0, rows_failed: 1 });
      const errs = await adminSql<{ reason: string }>(`select e.reason from public.inflow_run_errors e where e.run_id = $1`, [runs[runs.length - 1]!.id]);
      expect(errs.map((e) => e.reason)).toEqual([expect.stringContaining('A webhook sync cannot match a link column by reference')]);
    });

    test('a preview of such a sync is refused with 422 at mapping[1].matchBy', async () => {
      const r = await as('alice').post(`/v1/inflow/syncs/${hook.id}/preview`).send({ sample: [{ id: 'p1', drawdown: 'DD-0001' }] });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'invalid_config', details: { field: 'mapping[1].matchBy' } });
    });

    test('the run-start check also covers a webhook: a match column that is not unique refuses the delivery before any record is mapped', async () => {
      await adminSql(`update data_columns set "unique" = false where id = $1`, [refCol]);
      try {
        const before = (await runsOf(hook.id)).length;
        const r = await signed(JSON.stringify([{ id: uid(), drawdown: 'DD-0001' }]), {}, hook.id, hookSecret);
        expect(r.status).toBe(422); // the webhook path maps any start refusal other than quota and upsert key to invalid_config
        expect(r.body).not.toMatchObject({ failed: 1 });
        expect((await runsOf(hook.id)).length).toBeGreaterThanOrEqual(before);
      } finally {
        await adminSql(`update data_columns set "unique" = true where id = $1`, [refCol]);
      }
    });
  });
});

describe('[inflow] webhook ip limit', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, webhookIpPerMinute: 3 } }] });
  });
  afterAll(async () => {
    await t?.close();
  });

  test('over the per-IP limit → 429 rate_limited + Retry-After before any database access; malformed ids spend nothing', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await http().post(`/v1/inflow/webhooks/not-a-uuid-${i}`).set('content-type', 'application/json').send('{}');
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    const id = '00000000-0000-4000-8000-000000000002';
    const codes: number[] = [];
    let last;
    for (let i = 0; i < 5; i++) {
      last = await http().post(`/v1/inflow/webhooks/${id}`).set('content-type', 'application/json').send('{}');
      codes.push(last.status);
    }
    expect(codes).toEqual([404, 404, 404, 429, 429]);
    expect(last!.body.code).toBe('rate_limited');
    expect(Number(last!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});

describe('[inflow] webhook concurrency gate', () => {
  let t: TestApp;
  let ws: string;
  let syncId: string;
  let secret: string;
  const uid = (): string => `g-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    t = await createTestApp({
      providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, webhookIpPerMinute: 1_000_000, webhookWorkspaceConcurrency: 1, webhookGlobalConcurrency: 1 } }],
    });
    ws = (await makeWorkspace('alice')).id;
    const table = await makeTable(ws, 'alice', 'gate_target', [colReq('text', { key: 'ext_id', label: 'Ext id', unique: true })]);
    const extId = table.columns.find((c) => c.key === 'ext_id')!.id;
    const c = await makeConnection(ws, { connectorKey: 'webhook', name: 'Hook', config: {} }, { by: 'alice' });
    const s = await makeSync(table.id, c.id, { name: 'gate', stream: 'payload', trigger: 'webhook', mode: 'incremental', mapping: [{ source: '$["id"]', columnId: extId }], upsertKeyColumnId: extId }, { by: 'alice' });
    syncId = s.id;
    secret = ((await as('alice').post(`/v1/inflow/syncs/${s.id}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    await adminSql(`update workspace_quotas set runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const call = (): Promise<{ status: number; headers: Record<string, string>; body: { code?: string } }> => {
    const body = JSON.stringify({ id: uid() });
    // a supertest request only starts when awaited: Promise.resolve starts it now
    return Promise.resolve(http().post(`/v1/inflow/webhooks/${syncId}`).set('content-type', 'application/json').set('x-wb-signature', sign(body, secret)).send(body)) as never;
  };

  test('a full gate answers 503 queue_backpressure + Retry-After without waiting; releasing frees it', async () => {
    const gate = t.app.get(InflowWebhookGate);
    const release = gate.tryAcquire(ws)!; // the only slot (global limit 1)
    expect(release).not.toBeNull();
    try {
      const t0 = Date.now();
      const r = await call();
      expect([r.status, r.body.code]).toEqual([503, 'queue_backpressure']);
      expect(r.headers['retry-after']).toBeDefined();
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      release();
    }
    expect(gate.active).toBe(0);
    expect((await call()).status).toBe(202);
  });

  test('error paths release the slot: a locked-row 429, a 401 and a 413 leave the gate empty', async () => {
    const gate = t.app.get(InflowWebhookGate);
    const db = t.app.get(DbService);
    await db.withWorker(ws, 'hold-lock', async (tx) => {
      await sql`select 1 from public.inflow_syncs where workspace_id = ${ws}::uuid and id = ${syncId}::uuid for no key update`.execute(tx);
      expect((await call()).status).toBe(429);
    });
    expect(gate.active).toBe(0);
    const bad = await http().post(`/v1/inflow/webhooks/${syncId}`).set('content-type', 'application/json').set('x-wb-signature', sign('{}', 'wrong')).send('{}');
    expect(bad.status).toBe(401);
    expect(gate.active).toBe(0);
    const big = JSON.stringify(Array.from({ length: 251 }, (_, i) => ({ id: `q${i}` })));
    expect((await http().post(`/v1/inflow/webhooks/${syncId}`).set('content-type', 'application/json').set('x-wb-signature', sign(big, secret)).send(big)).status).toBe(413);
    expect(gate.active).toBe(0);
    expect((await call()).status).toBe(202);
  });
});
