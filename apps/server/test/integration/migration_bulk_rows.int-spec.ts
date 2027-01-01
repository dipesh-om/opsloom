import { MIGRATION_BULK_MAX_ROWS, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// MIG1-T1: bulk row import (`POST v1/workspaces/:ws/migration/batches/:id/rows/bulk`). Up to 5000 rows per call, import-mode rules
// unchanged (migration key only, no events/runs/outbox/notifications, history origin `migration`, `user_modified` refusals), and a
// refused row never rolls back the good ones. Synthetic fixtures only. Tags `[rows]`, `[migration]`.

jest.setTimeout(300_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

type Row = { id: string; values: Record<string, unknown>; legacy?: { source: string; id: string }; createdAt?: string };
type BulkResult = { results: { id: string; status: string; reason?: string }[]; inserted: number; updated: number; unchanged: number; refused: number };

let ws: string;
let key: string;
const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = () => ({ authorization: `Bearer ${key}` });
const SOURCE = 'legacy-synth';

const USER_KEYS = ['name', 'tier', 'qty', 'tags', 'due', 'done', 'owner'];
const COLUMNS = () => [
  colReq('text', { key: 'name', required: true }),
  colReq('single_select', { key: 'tier' }),
  colReq('number', { key: 'qty', defaultValue: 3 }),
  colReq('multi_select', { key: 'tags' }),
  colReq('date', { key: 'due' }),
  colReq('checkbox', { key: 'done' }),
  colReq('member', { key: 'owner' }),
];

async function openImport(): Promise<void> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  key = (k.body as { key: string }).key;
}
async function openBatch(tableId: string): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId, source: SOURCE });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
const bulk = (batchId: string, rows: Row[]) => http().post(`${base()}/batches/${batchId}/rows/bulk`).set(bearer()).send({ rows });
const single = (batchId: string, rows: Row[]) => http().post(`${base()}/batches/${batchId}/rows`).set(bearer()).send({ rows });

/** A synthetic row; `i` picks deterministic values. */
const synth = (i: number, over: Partial<Row> = {}): Row => ({
  id: uuidv7(),
  values: {
    name: `item-${i}`,
    tier: ['a', 'b', 'c'][i % 3],
    ...(i % 4 === 0 ? {} : { qty: i % 50 }),
    tags: i % 2 === 0 ? ['a', 'c'] : ['b'],
    due: `2024-0${(i % 9) + 1}-1${i % 10}`,
    done: i % 5 === 0,
    ...(i % 7 === 0 ? { owner: SEED.users.bob } : {}),
  },
  legacy: { source: SOURCE, id: `SYN-${i}` },
  ...over,
});

const count = async (q: string, p: unknown[]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;

/** Every live row of the table by id, its values keyed by column key (physical names differ per table). */
async function valuesOf(tableId: string): Promise<Map<string, Record<string, unknown>>> {
  const cols = await adminSql<{ key: string; phys: string }>(`select key, physical_name phys from public.data_columns where table_id = $1 and key = any($2)`, [tableId, USER_KEYS]);
  const rows = await adminSql<Record<string, unknown> & { id: string }>(`select * from ${await relOf(adminSql, tableId)}`);
  return new Map(rows.map((r) => [r.id, Object.fromEntries(cols.map((c) => [c.key, r[c.phys] instanceof Date ? (r[c.phys] as Date).toISOString() : r[c.phys]]))]));
}
/** Per row: its history entries as `origin:changed keys`, in order. */
async function historyOf(tableId: string): Promise<Map<string, string[]>> {
  const cols = await adminSql<{ key: string; phys: string }>(`select key, physical_name phys from public.data_columns where table_id = $1`, [tableId]);
  const byPhys = new Map(cols.map((c) => [c.phys, c.key]));
  const rows = await adminSql<{ row_id: string; origin: string; changes: Record<string, unknown>; migration_batch_id: string | null }>(
    `select row_id, origin, changes, migration_batch_id from public.row_history where table_id = $1 order by created_at, id`,
    [tableId],
  );
  const out = new Map<string, string[]>();
  for (const h of rows) {
    const keys = Object.keys(h.changes).map((k) => byPhys.get(k) ?? k).sort();
    out.set(h.row_id, [...(out.get(h.row_id) ?? []), `${h.origin}:${h.migration_batch_id ? 'batch' : '-'}:${keys.join(',')}`]);
  }
  return out;
}
const legacyOf = async (tableId: string): Promise<Map<string, string>> =>
  new Map((await adminSql<{ row_id: string; legacy_id: string }>(`select row_id, legacy_id from public.migration_legacy_ids where table_id = $1`, [tableId])).map((r) => [r.row_id, r.legacy_id]));

describe('[rows] [migration] bulk rows', () => {
  let tableId: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', `bulk_${uuidv7().slice(-8)}`, COLUMNS())).id;
    await openImport();
  });

  test('bulk_inserts_5000_rows_with_history_and_legacy_ids', async () => {
    const batchId = await openBatch(tableId);
    const rows = Array.from({ length: MIGRATION_BULK_MAX_ROWS }, (_, i) => synth(i));
    const r = await bulk(batchId, rows);
    expect(r.status).toBe(200);
    const body = r.body as BulkResult;
    expect({ inserted: body.inserted, updated: body.updated, unchanged: body.unchanged, refused: body.refused }).toEqual({ inserted: 5000, updated: 0, unchanged: 0, refused: 0 });
    expect(body.results).toHaveLength(5000);
    expect(body.results.map((x) => x.id)).toEqual(rows.map((x) => x.id));
    expect(body.results.every((x) => x.status === 'inserted')).toBe(true);
    expect(await count(`select count(*)::int n from ${await relOf(adminSql, tableId)}`, [])).toBe(5000);
    // every row has exactly one history entry, origin migration, carrying this batch id
    const hist = await adminSql<{ origin: string; batch: string; rows: number; n: number }>(
      `select origin, migration_batch_id::text batch, count(distinct row_id)::int rows, count(*)::int n from public.row_history where table_id = $1 group by 1, 2`,
      [tableId],
    );
    expect(hist).toEqual([{ origin: 'migration', batch: batchId, rows: 5000, n: 5000 }]);
    const legacy = await legacyOf(tableId);
    expect(legacy.size).toBe(5000);
    expect(await count(`select inserted n from public.migration_batches where id = $1`, [batchId])).toBe(5000);
    // every legacy ref resolves through by-legacy-id (a sample: the route is per pair)
    for (const i of [0, 1, 2499, 4999]) {
      const hit = await as('alice').get(`/v1/tables/${tableId}/rows/by-legacy-id`).query({ source: SOURCE, id: `SYN-${i}` });
      expect(hit.status).toBe(200);
      expect((hit.body as { row?: { id: string }; id?: string }).row?.id ?? (hit.body as { id: string }).id).toBe(rows[i]!.id);
    }
    // and all of them map to the row they were sent with
    expect(rows.every((x) => legacy.get(x.id) === x.legacy!.id)).toBe(true);
  });

  test('bulk_matches_single_row_path', async () => {
    const twinId = (await makeTable(ws, 'alice', `twin_${uuidv7().slice(-8)}`, COLUMNS())).id;
    const rows = Array.from({ length: 200 }, (_, i) => synth(i, { createdAt: new Date(Date.UTC(2021, 0, 1 + (i % 28))).toISOString() }));
    const viaSingle = await single(await openBatch(tableId), rows);
    expect(viaSingle.status).toBe(200);
    const viaBulk = await bulk(await openBatch(twinId), rows);
    expect(viaBulk.status).toBe(200);
    expect((viaBulk.body as BulkResult).inserted).toBe((viaSingle.body as { inserted: number }).inserted);
    // a second pass with some edits goes the update path on both sides
    const second = rows.map((r, i) => (i % 10 === 0 ? { ...r, createdAt: undefined, values: { ...r.values, name: `edited-${i}`, tags: ['c'] } } : { ...r, createdAt: undefined }));
    const s2 = await single(await openBatch(tableId), second);
    const b2 = await bulk(await openBatch(twinId), second);
    expect(s2.body).toEqual({ inserted: 0, updated: 20, unchanged: 180 });
    expect(b2.body).toMatchObject({ inserted: 0, updated: 20, unchanged: 180, refused: 0 });

    const [va, vb] = [await valuesOf(tableId), await valuesOf(twinId)];
    expect(vb.size).toBe(200);
    for (const r of rows) expect(vb.get(r.id)).toEqual(va.get(r.id));
    const createdOf = async (tid: string) => new Map((await adminSql<{ id: string; c: Date; v: number }>(`select id, created_at c, version v from ${await relOf(adminSql, tid)}`)).map((x) => [x.id, `${x.c.toISOString()}/${x.v}`]));
    expect(await createdOf(twinId)).toEqual(await createdOf(tableId));
    const [ha, hb] = [await historyOf(tableId), await historyOf(twinId)];
    for (const r of rows) expect(hb.get(r.id)).toEqual(ha.get(r.id));
    expect(await legacyOf(twinId)).toEqual(await legacyOf(tableId));
  });

  test('bulk_partial_refusal', async () => {
    const batchId = await openBatch(tableId);
    // a migrated row a user then edited
    const touched = synth(100);
    expect((await bulk(batchId, [touched])).status).toBe(200);
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${touched.id}`);
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${touched.id}`).send({ values: { name: 'by-user' }, expectedVersion: cur.body.row.version })).status).toBe(200);

    const good = Array.from({ length: 8 }, (_, i) => synth(i));
    const badEnum = synth(50, { values: { name: 'bad-enum', tier: 'not-a-choice' } });
    const rows = [good[0]!, good[1]!, { ...touched, values: { ...touched.values, name: 'importer-again' } }, good[2]!, good[3]!, badEnum, good[4]!, good[5]!, good[6]!, good[7]!];
    const r = await bulk(batchId, rows);
    expect(r.status).toBe(200);
    const body = r.body as BulkResult;
    expect({ inserted: body.inserted, updated: body.updated, unchanged: body.unchanged, refused: body.refused }).toEqual({ inserted: 8, updated: 0, unchanged: 0, refused: 2 });
    expect(body.results.map((x) => x.id)).toEqual(rows.map((x) => x.id));
    expect(body.results[2]).toEqual({ id: touched.id, status: 'refused', reason: 'user_modified' });
    expect(body.results[5]).toEqual({ id: badEnum.id, status: 'refused', reason: 'invalid_values' });
    expect(JSON.stringify(body)).not.toContain('not-a-choice'); // a reason is a code, never a value
    // the 8 are committed; the refused ones are untouched and claim no legacy id
    const values = await valuesOf(tableId);
    for (const g of good) expect(values.get(g.id)?.name).toBe(g.values.name);
    expect(values.get(touched.id)?.name).toBe('by-user');
    expect(values.has(badEnum.id)).toBe(false);
    const legacy = await legacyOf(tableId);
    expect(legacy.has(badEnum.id)).toBe(false);
    expect(legacy.size).toBe(9); // touched (from its first import) + the 8
    expect(await count(`select inserted n from public.migration_batches where id = $1`, [batchId])).toBe(9);
  });

  test('bulk_resend_is_idempotent', async () => {
    const batchId = await openBatch(tableId);
    const rows = Array.from({ length: 50 }, (_, i) => synth(i));
    expect((await bulk(batchId, rows)).body).toMatchObject({ inserted: 50, refused: 0 });
    const again = await bulk(batchId, rows);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ inserted: 0, updated: 0, unchanged: 50, refused: 0 });
    expect((again.body as BulkResult).results.every((x) => x.status === 'unchanged')).toBe(true);
    const edited = rows.map((r, i) => (i < 3 ? { ...r, values: { ...r.values, qty: 1000 + i } } : r));
    const third = await bulk(batchId, edited);
    expect(third.body).toMatchObject({ inserted: 0, updated: 3, unchanged: 47, refused: 0 });
    expect((third.body as BulkResult).results.slice(0, 3).map((x) => x.status)).toEqual(['updated', 'updated', 'updated']);
    // one history entry per insert and one per real change, nothing for the unchanged resends; legacy ids not doubled
    expect(await count(`select count(*)::int n from public.row_history where table_id = $1`, [tableId])).toBe(53);
    expect((await legacyOf(tableId)).size).toBe(50);
    const versions = await adminSql<{ v: number; n: number }>(`select version v, count(*)::int n from ${await relOf(adminSql, tableId)} group by 1 order by 1`);
    expect(versions).toEqual([{ v: 1, n: 47 }, { v: 2, n: 3 }]);
  });

  test('bulk_seals_sensitive_values', async () => {
    const sensId = (await makeTable(ws, 'alice', `sens_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' }), colReq('sensitive', { key: 'secret', options: { validator: 'none' } })])).id;
    const batchId = await openBatch(sensId);
    const plain = (i: number) => `SYNTH-SECRET-${1000 + i}-ZQX`;
    const rows: Row[] = Array.from({ length: 5 }, (_, i) => ({ id: uuidv7(), values: { name: `s${i}`, secret: plain(i) } }));
    const r = await bulk(batchId, rows);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ inserted: 5, refused: 0 });
    expect(JSON.stringify(r.body)).not.toContain('SYNTH-SECRET');
    const [c] = await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'secret'`, [sensId]);
    const stored = await adminSql<{ id: string; v: string }>(`select id, "${c!.phys}" v from ${await relOf(adminSql, sensId)}`);
    expect(stored).toHaveLength(5);
    for (const s of stored) {
      expect(s.v).not.toContain('SYNTH-SECRET');
      expect(s.v).toMatch(/^[0-9a-f-]{36}\.[^.]{1,4}$/); // token plus the clear tail, as on the single-row path
    }
    expect(await count(`select count(*)::int n from private.secrets where workspace_id = $1 and name like 'sv:%'`, [ws])).toBe(5);
    // history and audit never hold the value
    const hist = await adminSql<{ c: string }>(`select changes::text c from public.row_history where table_id = $1`, [sensId]);
    expect(hist.map((h) => h.c).join('\n')).not.toContain('SYNTH-SECRET');
    const audit = await adminSql<{ d: string }>(`select data::text d from public.audit_log where workspace_id = $1`, [ws]);
    expect(audit.map((a) => a.d).join('\n')).not.toContain('SYNTH-SECRET');
  });

  test('bulk_rejects_5001_rows', async () => {
    const batchId = await openBatch(tableId);
    const r = await bulk(batchId, Array.from({ length: MIGRATION_BULK_MAX_ROWS + 1 }, (_, i) => synth(i)));
    expect(r.status).toBe(422);
    expect(await count(`select count(*)::int n from ${await relOf(adminSql, tableId)}`, [])).toBe(0);
    expect(await count(`select count(*)::int n from public.migration_legacy_ids where table_id = $1`, [tableId])).toBe(0);
  });

  test('bulk_refuses_legacy_conflict_and_bad_created_at', async () => {
    const batchId = await openBatch(tableId);
    const first = synth(1);
    expect((await bulk(batchId, [first])).status).toBe(200);
    const clash = synth(2, { legacy: first.legacy }); // another row claiming a legacy id already linked
    const future = synth(3, { createdAt: new Date(Date.now() + 86_400_000).toISOString() });
    const ancient = synth(4, { createdAt: '1960-01-01T00:00:00.000Z' });
    const fine = synth(5);
    const r = await bulk(batchId, [clash, future, ancient, fine]);
    expect(r.status).toBe(200);
    const body = r.body as BulkResult;
    expect(body.results.map((x) => x.reason ?? x.status)).toEqual(['legacy_id_conflict', 'invalid_values', 'invalid_values', 'inserted']);
    expect({ inserted: body.inserted, refused: body.refused }).toEqual({ inserted: 1, refused: 3 });
    const values = await valuesOf(tableId);
    for (const x of [clash, future, ancient]) expect(values.has(x.id)).toBe(false);
    expect(values.has(fine.id)).toBe(true);
    expect((await legacyOf(tableId)).get(first.id)).toBe('SYN-1'); // the first link is intact
  });

  test('bulk_large_body_needs_a_live_key', async () => {
    const batchId = await openBatch(tableId);
    const pad = 'x'.repeat(8000);
    const rows = Array.from({ length: 200 }, (_, i) => synth(i, { values: { name: `item-${i}-${pad}` } })); // ~1.6 MB, over the ordinary 1 MB limit
    // a well-formed but unknown key gets the ordinary limit: refused as too large, never parsed at the bulk limit
    const fake = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
    expect((await http().post(`${base()}/batches/${batchId}/rows/bulk`).set({ authorization: `Bearer ${fake}` }).send({ rows })).status).toBe(413);
    expect((await http().post(`${base()}/batches/${batchId}/rows/bulk`).set({ authorization: 'Bearer wb_' }).send({ rows })).status).toBe(413);
    // the real key gets the bulk limit
    const ok = await bulk(batchId, rows);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ inserted: 200 });
  });

  test('bulk_no_events_or_outbox', async () => {
    const before = {
      events: await count(`select count(*)::int n from public.events where workspace_id = $1`, [ws]),
      outbox: await count(`select count(*)::int n from public.queue_outbox where workspace_id = $1`, [ws]),
      jobs: await count(`select count(*)::int n from public.jobs where workspace_id = $1`, [ws]),
      notifications: await count(`select count(*)::int n from public.notifications where workspace_id = $1`, [ws]),
      runs: await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`, [ws]),
    };
    const batchId = await openBatch(tableId);
    const rows = Array.from({ length: 300 }, (_, i) => synth(i));
    expect((await bulk(batchId, rows)).body).toMatchObject({ inserted: 300 });
    expect((await bulk(batchId, rows.map((r) => ({ ...r, values: { ...r.values, name: `${String(r.values.name)}-v2` } })))).body).toMatchObject({ updated: 300 });
    const after = {
      events: await count(`select count(*)::int n from public.events where workspace_id = $1`, [ws]),
      outbox: await count(`select count(*)::int n from public.queue_outbox where workspace_id = $1`, [ws]),
      jobs: await count(`select count(*)::int n from public.jobs where workspace_id = $1`, [ws]),
      notifications: await count(`select count(*)::int n from public.notifications where workspace_id = $1`, [ws]),
      runs: await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`, [ws]),
    };
    expect(after).toEqual(before);
    expect(await count(`select count(*)::int n from public.row_history where table_id = $1 and origin <> 'migration'`, [tableId])).toBe(0);
    // the route takes the migration key only: a user session is refused
    const user = await as('alice').post(`${base()}/batches/${batchId}/rows/bulk`).send({ rows: [synth(9999)] });
    expect(user.status).toBeGreaterThanOrEqual(401);
    expect(user.status).toBeLessThan(500);
  });
});
