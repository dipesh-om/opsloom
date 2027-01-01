import { type TableMeta, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { mintMigrationToken } from '../../src/modules/rows/migration-token';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import { relOf as storedRelOf } from '../support/physical';

// [access] [security] The platform state-lock rule: a state lock blocks only a value that CHANGES. A write that sends a locked column with
// its current value drops that cell (as it always did) and writes the others; a write that changes a locked column is refused `state_locked`.
// Every write path (single row, API, bulk/migration) decides on the cells that survived the unchanged-cell reduction, against the row read
// `for update` in the same transaction, with the writer's own equality (`cellValueChanged`).

jest.setTimeout(120_000);

let t: TestApp;
let db: DbService;
let rowWriter: RowWriter;
let tables: TablesService;
const fake = new FakeRowAccess();

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  rowWriter = t.app.get(RowWriter);
  tables = t.app.get(TablesService);
});
afterEach(() => fake.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({ workspaceId, actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} }, requestId: `req-${user}` });
const actorOf = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: [], attributes: {} });

let ws: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});

type ColSpec = Parameters<typeof colReq>;

interface Fixture {
  tableId: string;
  meta: TableMeta;
  ctx: TenantContext;
  wfActor: Actor;
  rowId: string;
  version: number;
}

/** A table with a status column on a workflow whose state `submitted` locks `lockedKeys` (read); one row is created and moved to `submitted`. */
interface LockRow {
  key: string;
  state: string;
  level: 'read' | 'hidden';
}
async function fixture(name: string, cols: ColSpec[], lockedKeys: string[], initial: Record<string, unknown>, opts: { more?: LockRow[]; state?: string | null } = {}): Promise<Fixture> {
  const tbl = await makeTable(ws, 'bob', name, cols.map(([type, o]) => colReq(type, o)));
  const workflowId = uuidv7();
  await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Lifecycle')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
  const ctx = ctxOf('bob', ws);
  const statusCol = await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, workflowId));
  await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [ws, uuidv7(), tbl.id, workflowId, statusCol.id]);
  for (const k of lockedKeys) {
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'submitted', $3, 'read')`, [ws, workflowId, tbl.columns.find((c) => c.key === k)!.id]);
  }
  for (const l of opts.more ?? []) {
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, $3, $4, $5)`, [ws, workflowId, l.state, tbl.columns.find((c) => c.key === l.key)!.id, l.level]);
  }
  const meta = await toTableMeta(tbl);
  const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
  const row = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, null, initial as never, 'api', actorOf('bob')));
  if (opts.state === null) return { tableId: tbl.id, meta, ctx, wfActor, rowId: row.id, version: row.version };
  const sub = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, row.id, { state: opts.state ?? 'submitted' }, 'workflow', wfActor, { runId: uuidv7() }));
  return { tableId: tbl.id, meta, ctx, wfActor, rowId: row.id, version: sub.version };
}

/** An ordinary (non-manage) write: the workflow actor without `skipAccess` is held to the locks like any member. */
const put = (f: Fixture, values: Record<string, unknown>) => db.withTenant(f.ctx, (tx) => rowWriter.write(tx, f.meta, f.rowId, values as never, 'workflow', f.wfActor, { runId: uuidv7() }));

describe('[access] [security] state lock blocks only a value that changes', () => {
  test('emi_plans: an unchanged locked terms is dropped and the changed unlocked rate is written; a changed terms is refused', async () => {
    const f = await fixture('emi_plans', [['number', { key: 'terms' }], ['number', { key: 'rate' }]], ['terms'], { terms: 12, rate: 9 });
    const ok = await put(f, { terms: 12, rate: 10 });
    expect(ok.values.rate).toBe(10);
    expect(ok.values.terms).toBe(12);
    await expect(put(f, { terms: 24, rate: 11 })).rejects.toMatchObject({ code: 'state_locked' });
    const after = await put(f, { rate: 10 });
    expect(after.values.rate).toBe(10); // the refused write left nothing behind
  });

  test('vehicles: hub and eleven more locks in the lifecycle; all sent unchanged + one unlocked change writes; any one changed refuses', async () => {
    const lockedKeys = ['hub', ...Array.from({ length: 11 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`)];
    const initial: Record<string, unknown> = { note: 'a' };
    for (const k of lockedKeys) initial[k] = `v-${k}`;
    const f = await fixture('vehicles', [...lockedKeys.map((k) => ['text', { key: k }] as ColSpec), ['text', { key: 'note' }] as ColSpec], lockedKeys, initial);
    const sent: Record<string, unknown> = { ...initial, note: 'b' };
    const ok = await put(f, sent);
    expect(ok.values.note).toBe('b');
    for (const k of lockedKeys) expect(ok.values[k]).toBe(`v-${k}`);
    await expect(put(f, { ...sent, hub: 'other' })).rejects.toMatchObject({ code: 'state_locked' });
    await expect(put(f, { ...sent, c11: 'other' })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('the equality is the writer\'s: number vs numeric string, null vs empty string, and a case/whitespace difference is a CHANGE', async () => {
    const f = await fixture('eq_cases', [['number', { key: 'n' }], ['text', { key: 'locked_text' }], ['text', { key: 'free' }]], ['n', 'locked_text'], { n: 5, locked_text: 'Abc', free: 'x' });
    // number sent as the numeric string it is stored as: unchanged
    expect((await put(f, { n: '5', free: 'y' })).values.free).toBe('y');
    // a case or whitespace difference is a different value for the DB: refused
    await expect(put(f, { locked_text: 'abc' })).rejects.toMatchObject({ code: 'state_locked' });
    await expect(put(f, { locked_text: 'Abc ' })).rejects.toMatchObject({ code: 'state_locked' });
    // a locked value that is stored: sending null (a clear) is a change
    await expect(put(f, { locked_text: null })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('null vs empty: an empty locked column sent as null or "" is unchanged; sent a value is refused', async () => {
    const f = await fixture('empty_cases', [['text', { key: 'locked_text' }], ['text', { key: 'free' }]], ['locked_text'], { free: 'x' });
    expect((await put(f, { locked_text: null, free: 'a' })).values.free).toBe('a');
    expect((await put(f, { locked_text: '', free: 'b' })).values.free).toBe('b');
    await expect(put(f, { locked_text: 'now', free: 'c' })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('a locked multi-select sent in another order is unchanged; with another member it is refused', async () => {
    const f = await fixture('tags_cases', [['multi_select', { key: 'tags' }], ['text', { key: 'free' }]], ['tags'], { tags: ['a', 'b'], free: 'x' });
    expect((await put(f, { tags: ['b', 'a'], free: 'y' })).values.free).toBe('y');
    await expect(put(f, { tags: ['a', 'b', 'c'] })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('a locked column sent twice (key and the same value again) is judged once, on the changed cell', async () => {
    const f = await fixture('twice_cases', [['text', { key: 'locked_text' }], ['text', { key: 'free' }]], ['locked_text'], { locked_text: 'L', free: 'x' });
    // two writes in one transaction: the first changes only `free`, the second re-sends the locked value with a new free value
    const out = await db.withTenant(f.ctx, async (tx) => {
      const a = await rowWriter.write(tx, f.meta, f.rowId, { locked_text: 'L', free: 'one' } as never, 'workflow', f.wfActor, { runId: uuidv7() });
      return rowWriter.write(tx, f.meta, f.rowId, { locked_text: 'L', free: 'two' } as never, 'workflow', f.wfActor, { runId: uuidv7() }).then((b) => [a, b]);
    });
    expect(out[1]!.values.free).toBe('two');
    // inside one transaction a changed locked value after an unchanged one is still refused (equality is against the stored row, not an earlier send)
    await expect(
      db.withTenant(f.ctx, async (tx) => {
        await rowWriter.write(tx, f.meta, f.rowId, { locked_text: 'L', free: 'three' } as never, 'workflow', f.wfActor, { runId: uuidv7() });
        await rowWriter.write(tx, f.meta, f.rowId, { locked_text: 'M' } as never, 'workflow', f.wfActor, { runId: uuidv7() });
      }),
    ).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('a write that only re-sends the locked value is a no-op, not a refusal (version unchanged)', async () => {
    const f = await fixture('noop_cases', [['text', { key: 'locked_text' }], ['text', { key: 'free' }]], ['locked_text'], { locked_text: 'L', free: 'x' });
    const r = await put(f, { locked_text: 'L' });
    expect(r.version).toBe(f.version);
  });

  test('API PATCH as a member: the unchanged locked value passes with the unlocked change; a changed one is 403 state_locked', async () => {
    const f = await fixture('api_cases', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 12, free: 'x' });
    const ok = await as('carol').patch(`/v1/tables/${f.tableId}/rows/${f.rowId}`).send({ values: { terms: 12, free: 'y' }, expectedVersion: f.version });
    expect(ok.status).toBe(200);
    expect(ok.body.values.free).toBe('y');
    const bad = await as('carol').patch(`/v1/tables/${f.tableId}/rows/${f.rowId}`).send({ values: { terms: 13, free: 'z' }, expectedVersion: ok.body.version });
    expect(bad.status).toBe(403);
    expect(bad.body.code).toBe('state_locked');
  });

  test('concurrent writes: two writers race a locked change and an unlocked change; the locked value never moves', async () => {
    const f = await fixture('race_cases', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 12, free: 'x' });
    const results = await Promise.allSettled([
      put(f, { terms: 12, free: 'p' }),
      put(f, { terms: 99 }),
      put(f, { terms: 12, free: 'q' }),
      put(f, { terms: 98, free: 'r' }),
    ]);
    expect(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason?.code === 'state_locked')).toBe(true);
    const [row] = await adminSql<Record<string, unknown>>(`select * from ${await storedRelOf(adminSql, f.tableId)} where id = $1`, [f.rowId]);
    const terms = f.meta.columnsByKey.get('terms')!.physicalName;
    expect(Number(row![terms])).toBe(12);
  });

  test('bulk/migration writer: unchanged locked + changed unlocked is updated; a changed locked value is refused state_locked', async () => {
    const f = await fixture('bulk_cases', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 12, free: 'x' });
    // a migrated row: inserted by the migration origin, so its only history is a migration one; then put in the locked state by SQL
    const batchId = uuidv7();
    const token = mintMigrationToken(ws, batchId, SEED.users.bob);
    const id = uuidv7();
    const sys = actorOf('bob');
    const first = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { terms: 12, free: 'x' } }], 'migration', sys, { migration: token }));
    expect(first.results[0]!.status).toBe('inserted');
    const rel = await storedRelOf(adminSql, f.tableId);
    const statePhys = 'state'; // a physical column name is its key
    await adminSql(`update ${rel} set ${statePhys} = 'submitted' where id = $1`, [id]);
    // the SQL update leaves an ordinary history entry; the fixture wants the row as a migrated one, so only its migration history stays
    await adminSql(`delete from public.row_history where row_id = $1 and origin <> 'migration'`, [id]);
    const token2 = mintMigrationToken(ws, batchId, SEED.users.bob);
    const out = await db.withTenant(f.ctx, (tx) =>
      rowWriter.writeMany(tx, f.meta, [{ id, values: { terms: 12, free: 'y' } }], 'migration', f.wfActor, { migration: token2 }),
    );
    expect(out.results[0]?.reason ?? 'ok').toBe('ok');
    expect(out.results[0]).toMatchObject({ id, status: 'updated' });
    const token3 = mintMigrationToken(ws, batchId, SEED.users.bob);
    const bad = await db.withTenant(f.ctx, (tx) =>
      rowWriter.writeMany(tx, f.meta, [{ id, values: { terms: 13, free: 'z' } }], 'migration', f.wfActor, { migration: token3 }),
    );
    expect(bad.results[0]).toMatchObject({ id, status: 'refused', reason: 'state_locked' });
  });
  test('a HIDDEN lock keeps the old rule: a wrong and a right guess are both refused state_locked (no oracle), single row, API and bulk', async () => {
    const f = await fixture('hidden_cases', [['text', { key: 'secret' }], ['text', { key: 'free' }]], [], { secret: 'S3', free: 'x' }, { more: [{ key: 'secret', state: 'submitted', level: 'hidden' }] });
    await expect(put(f, { secret: 'wrong', free: 'y' })).rejects.toMatchObject({ code: 'state_locked' });
    await expect(put(f, { secret: 'S3', free: 'y' })).rejects.toMatchObject({ code: 'state_locked' });
    await expect(put(f, { secret: 'S3' })).rejects.toMatchObject({ code: 'state_locked' }); // all unchanged: still refused, not a silent no-op
    const wrong = await as('carol').patch(`/v1/tables/${f.tableId}/rows/${f.rowId}`).send({ values: { secret: 'wrong', free: 'y' }, expectedVersion: f.version });
    const right = await as('carol').patch(`/v1/tables/${f.tableId}/rows/${f.rowId}`).send({ values: { secret: 'S3', free: 'y' }, expectedVersion: f.version });
    expect([wrong.status, wrong.body.code]).toEqual([403, 'state_locked']);
    expect([right.status, right.body.code]).toEqual([403, 'state_locked']);
    // bulk: a migrated row in the hidden state
    const id = uuidv7();
    const mk = () => mintMigrationToken(ws, uuidv7(), SEED.users.bob);
    await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { secret: 'S3', free: 'x' } }], 'migration', actorOf('bob'), { migration: mk() }));
    await adminSql(`update ${await storedRelOf(adminSql, f.tableId)} set state = 'submitted' where id = $1`, [id]);
    await adminSql(`delete from public.row_history where row_id = $1 and origin <> 'migration'`, [id]);
    for (const secret of ['S3', 'wrong']) {
      const out = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { secret, free: 'y' } }], 'migration', f.wfActor, { migration: mk() }));
      expect(out.results[0]).toMatchObject({ id, status: 'refused', reason: 'state_locked' });
    }
  });

  test('the locks are those of the STORED row status, not of the status the write sets', async () => {
    // stored 'draft' (unlocked) + a write that sets 'submitted' and changes the locked terms: allowed (the lock set is the stored row's)
    const open = await fixture('stored_open', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 12, free: 'x' }, { state: null });
    expect((await put(open, { state: 'submitted', terms: 13 })).values.terms).toBe(13);
    // stored 'submitted' (locked) + a write that sets 'draft' and changes terms: refused
    const shut = await fixture('stored_shut', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 12, free: 'x' });
    await expect(put(shut, { state: 'draft', terms: 13 })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('real emi_plans shape (7 locked columns x 4 states: currency, number, date, two links) + a counter: delta written, a changed instalment refused, single row and bulk', async () => {
    const t1 = await makeTable(ws, 'bob', 'emi_t1', [colReq('text', { key: 'name' })]);
    const t2 = await makeTable(ws, 'bob', 'emi_t2', [colReq('text', { key: 'name' })]);
    const m1 = await toTableMeta(t1);
    const m2 = await toTableMeta(t2);
    const a = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, m1, null, { name: 'a' }, 'api', actorOf('bob')));
    const b = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, m2, null, { name: 'b' }, 'api', actorOf('bob')));
    const keys = ['principal', 'instalment', 'terms', 'rate', 'start', 'customer', 'vehicle'];
    const cols: ColSpec[] = [
      ['currency', { key: 'principal' }], ['currency', { key: 'instalment' }], ['number', { key: 'terms' }], ['number', { key: 'rate' }], ['date', { key: 'start' }],
      ['link', { key: 'customer', linkTableId: t1.id }], ['link', { key: 'vehicle', linkTableId: t2.id }], ['number', { key: 'counter' }],
    ];
    const states = ['submitted', 'active', 'overdue', 'closed'];
    const initial = { principal: 1000, instalment: 90.5, terms: 12, rate: 9, start: '2026-01-15', customer: a.id, vehicle: b.id, counter: 0 };
    const more = states.flatMap((state) => keys.map((key) => ({ key, state, level: 'read' as const })));
    const f = await fixture('emi_plans_real', cols, [], initial, { more });
    for (const state of states) {
      await put(f, { state });
      const delta = await put(f, { ...initial, counter: states.indexOf(state) + 1 });
      expect(delta.values.counter).toBe(states.indexOf(state) + 1);
      expect(Number(delta.values.instalment)).toBe(90.5);
      await expect(put(f, { ...initial, instalment: 91, counter: 99 })).rejects.toMatchObject({ code: 'state_locked' });
    }
    // bulk path, the same shapes
    const id = uuidv7();
    const mk = () => mintMigrationToken(ws, uuidv7(), SEED.users.bob);
    await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: initial }], 'migration', actorOf('bob'), { migration: mk() }));
    await adminSql(`update ${await storedRelOf(adminSql, f.tableId)} set state = 'active' where id = $1`, [id]);
    await adminSql(`delete from public.row_history where row_id = $1 and origin <> 'migration'`, [id]);
    const ok = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { ...initial, counter: 7 } }], 'migration', f.wfActor, { migration: mk() }));
    expect(ok.results[0]).toMatchObject({ id, status: 'updated' });
    const bad = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { ...initial, instalment: 91, counter: 8 } }], 'migration', f.wfActor, { migration: mk() }));
    expect(bad.results[0]).toMatchObject({ id, status: 'refused', reason: 'state_locked' });
  });

  test('real vehicles shape (ONE link column hub, locked in 12 states) + odometer: hub unchanged + odometer written in every state; a changed hub refused', async () => {
    const hubs = await makeTable(ws, 'bob', 'hubs_t', [colReq('text', { key: 'name' })]);
    const hm = await toTableMeta(hubs);
    const h1 = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, hm, null, { name: 'h1' }, 'api', actorOf('bob')));
    const h2 = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, hm, null, { name: 'h2' }, 'api', actorOf('bob')));
    const states = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
    const f = await fixture('vehicles_real', [['link', { key: 'hub', linkTableId: hubs.id }], ['number', { key: 'odometer' }]], [], { hub: h1.id, odometer: 0 }, { more: states.map((state) => ({ key: 'hub', state, level: 'read' as const })) });
    let n = 0;
    for (const state of states) {
      await put(f, { state });
      const ok = await put(f, { hub: h1.id, odometer: ++n });
      expect(ok.values.odometer).toBe(n);
      await expect(put(f, { hub: h2.id, odometer: 1000 })).rejects.toMatchObject({ code: 'state_locked' });
    }
    const id = uuidv7();
    const mk = () => mintMigrationToken(ws, uuidv7(), SEED.users.bob);
    await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { hub: h1.id, odometer: 0 } }], 'migration', actorOf('bob'), { migration: mk() }));
    await adminSql(`update ${await storedRelOf(adminSql, f.tableId)} set state = 's7' where id = $1`, [id]);
    await adminSql(`delete from public.row_history where row_id = $1 and origin <> 'migration'`, [id]);
    const ok = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { hub: h1.id, odometer: 5 } }], 'migration', f.wfActor, { migration: mk() }));
    expect(ok.results[0]).toMatchObject({ id, status: 'updated' });
    const bad = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, [{ id, values: { hub: h2.id, odometer: 6 } }], 'migration', f.wfActor, { migration: mk() }));
    expect(bad.results[0]).toMatchObject({ id, status: 'refused', reason: 'state_locked' });
  });
  test('hidden CHECKBOX lock: both guesses refused (no one-probe reveal)', async () => {
    const f = await fixture('hidden_box', [['checkbox', { key: 'flag' }], ['text', { key: 'free' }]], [], { flag: true, free: 'x' }, { more: [{ key: 'flag', state: 'submitted', level: 'hidden' }] });
    await expect(put(f, { flag: true, free: 'y' })).rejects.toMatchObject({ code: 'state_locked' });
    await expect(put(f, { flag: false, free: 'y' })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('a number is compared as a number, text as text, a stored empty string is a value', async () => {
    const f = await fixture('cmp_cases', [['number', { key: 'terms' }], ['currency', { key: 'fee' }], ['text', { key: 'locked_text' }], ['text', { key: 'free' }]], ['terms', 'fee', 'locked_text'], { terms: 5, fee: 90.5, locked_text: 'L', free: 'x' });
    // numerically equal, textually different: unchanged for a number and a currency
    expect((await put(f, { terms: '5.00', fee: '90.50', free: 'y' })).values.free).toBe('y');
    // a stored text value cleared with an empty string is a change
    await expect(put(f, { locked_text: '', free: 'z' })).rejects.toMatchObject({ code: 'state_locked' });
  });

  test('every changed key is checked, not only the first: an unlocked key first, a locked change after it', async () => {
    const f = await fixture('order_cases', [['number', { key: 'terms' }], ['text', { key: 'free' }], ['text', { key: 'free2' }]], ['terms'], { terms: 1, free: 'a', free2: 'b' });
    await expect(put(f, { free: 'y', free2: 'z', terms: 2 })).rejects.toMatchObject({ code: 'state_locked' });
    expect((await put(f, { free: 'y', free2: 'z', terms: 1 })).values.free2).toBe('z'); // the refused write left nothing; the same keys with terms unchanged pass
  });

  test('a MIXED bulk batch (two states, updated / refused / unchanged) is judged per row, and a replay is idempotent', async () => {
    const f = await fixture('mixed_bulk', [['number', { key: 'terms' }], ['text', { key: 'free' }]], ['terms'], { terms: 1, free: 'a' }, { state: null });
    const rel = await storedRelOf(adminSql, f.tableId);
    const mk = () => mintMigrationToken(ws, uuidv7(), SEED.users.bob);
    const ids = { locked: uuidv7(), open: uuidv7(), same: uuidv7(), lockedChange: uuidv7() };
    const rows = Object.values(ids).map((id) => ({ id, values: { terms: 1, free: 'a' } }));
    await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, rows, 'migration', actorOf('bob'), { migration: mk() }));
    // `open` stays in no state (unlocked); the others are in the locked state
    for (const id of [ids.locked, ids.same, ids.lockedChange]) await adminSql(`update ${rel} set state = 'submitted' where id = $1`, [id]);
    await adminSql(`delete from public.row_history where row_id = any($1::uuid[]) and origin <> 'migration'`, [Object.values(ids)]);
    const batch = [
      { id: ids.locked, values: { terms: 1, free: 'b' } }, // read-locked, unchanged lock value + changed free: updated
      { id: ids.open, values: { terms: 9, free: 'b' } }, // unlocked state, changed terms: updated
      { id: ids.same, values: { terms: 1, free: 'a' } }, // nothing changed: unchanged
      { id: ids.lockedChange, values: { terms: 2, free: 'b' } }, // locked and changed: refused
    ];
    const first = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, batch, 'migration', f.wfActor, { migration: mk() }));
    expect(first.results.map((r) => r.status)).toEqual(['updated', 'updated', 'unchanged', 'refused']);
    expect(first.results[3]!.reason).toBe('state_locked');
    const replay = await db.withTenant(f.ctx, (tx) => rowWriter.writeMany(tx, f.meta, batch, 'migration', f.wfActor, { migration: mk() }));
    expect(replay.results.map((r) => r.status)).toEqual(['unchanged', 'unchanged', 'unchanged', 'refused']);
  });
});

describe('[access] edit only while open: a column locked in every state after the first', () => {
  // Stands behind the Sample Ops `work_order` workflow, where `priority` is read-only once a job is assigned (examples/sample-ops/workflows/work_order/workflow.yaml).
  test('a column is editable in the initial state, and refused (state_locked) in each later state it is locked in; an unlocked column stays editable', async () => {
    const lock = (state: string): LockRow => ({ key: 'category', state, level: 'read' });
    const f = await fixture('open_only', [['text', { key: 'category' }], ['text', { key: 'title' }]], [], { category: 'a', title: 't' }, { state: null, more: [lock('assigned'), lock('started'), lock('done')] });
    const move = (state: string) => db.withTenant(f.ctx, (tx) => rowWriter.write(tx, f.meta, f.rowId, { state } as never, 'workflow', f.wfActor, { runId: uuidv7() }));

    expect((await put(f, { category: 'b' })).values.category).toBe('b'); // open: editable
    for (const state of ['assigned', 'started', 'done']) {
      await move(state);
      await expect(put(f, { category: `c-${state}` })).rejects.toMatchObject({ code: 'state_locked' });
      expect((await put(f, { title: `t-${state}` })).values.title).toBe(`t-${state}`); // the other column stays editable
      expect((await put(f, { category: 'b', title: `u-${state}` })).values.category).toBe('b'); // an unchanged value is not a change
    }
  });
});
