// CE-O1: `POST /v1/tables/:tableId/transitions/:key/bulk`. Fixture: orders (stage status, region, name) bound to a published
// workflow (draft -submit[clerk]-> submitted -approve/reject[approver]-> approved; `approve_fe` is four-eyes against `submit`).
// erin is an approver whose edit scope is region = south; dave is a clerk (no approve right).
import { randomUUID } from 'node:crypto';
import type { BulkTransitionResult, TableMeta } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, addRunHistoryEntry, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

describe('[engine] bulk transitions (CE-O1)', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let stageColumnId: string;
  let flow: WorkflowFixture;
  const runOf: Record<string, string> = {};
  const rowOf: Record<string, string> = {};

  const mk = async (key: string, region: string, stateKey = 'submitted'): Promise<void> => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: `Order ${key}`, region, stage: stateKey } }]);
    rowOf[key] = rowId;
    runOf[key] = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: stageColumnId, stateKey })).id;
  };
  const stateOf = async (key: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runOf[key]]))[0].key;
  const historyCount = async (key: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1 and kind = 'transition'`, [runOf[key]]))[0].n);
  const bulk = (user: SeedUser, transition: string, keys: string[], extra: Record<string, unknown> = {}, idem: string | null = `k-${randomUUID()}`) => {
    const req = as(user).post(`/v1/tables/${orders.table.id}/transitions/${transition}/bulk`);
    if (idem !== null) req.set('idempotency-key', idem);
    return req.send({ workflowId: flow.id, rowIds: keys.map((k) => rowOf[k]), ...extra });
  };
  const codes = (b: BulkTransitionResult): Record<string, string> => Object.fromEntries(b.failed.map((f) => [f.rowId, f.code]));

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', region: 'text', name: 'text' });
    stageColumnId = orders.columnsByKey.get('stage')!.id;
    await setGrant(ws, orders.table.id, 'member', ['view'], {});
    await setGrant(ws, orders.table.id, 'clerk', ['view', 'edit'], {});
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], { edit: { '==': [{ var: 'row.region' }, 'south'] } });
    flow = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'submitted', 'approved', 'rejected'],
      transitions: [
        { key: 'submit', allowedRoles: ['clerk'], from: 'draft', to: 'submitted' },
        { key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
        { key: 'reject', allowedRoles: ['approver'], from: 'submitted', to: 'rejected' },
        { key: 'approve_fe', allowedRoles: ['approver'], from: 'submitted', to: 'approved', fourEyes: { notActorOf: 'submit' } },
      ],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('fires the rows it may, reports the rest per row (scope, no run), and audits the batch', async () => {
    await mk('a1', 'south');
    await mk('a2', 'south');
    await mk('a3north', 'north'); // outside erin's edit scope
    const [noRun] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: 'No run', region: 'south' } }]);
    rowOf.norun = noRun;
    const r = await bulk('erin', 'approve', ['a1', 'a2', 'a3north', 'norun'], { reason: ' checked in the morning round ' });
    expect(r.status).toBe(200);
    const body = r.body as BulkTransitionResult;
    expect(body.fired.map((f) => f.rowId).sort()).toEqual([rowOf.a1, rowOf.a2].sort());
    expect(body.fired.every((f) => f.state === 'approved')).toBe(true);
    expect(codes(body)).toEqual({ [rowOf.a3north]: 'row_scope', [rowOf.norun]: 'not_found' });
    expect(await stateOf('a1')).toBe('approved');
    expect(await stateOf('a3north')).toBe('submitted'); // refused rows are not fired
    const audit = await adminSql<{ data: { reason: string; firedRunIds: string[]; requested: number } }>(
      `select data from audit_log where workspace_id = $1 and action = 'transition.bulk' and target_id = $2`,
      [ws, orders.table.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].data.reason).toBe('checked in the morning round');
    expect(audit[0].data.requested).toBe(4);
    expect([...audit[0].data.firedRunIds].sort()).toEqual([runOf.a1, runOf.a2].sort());
  });

  test('a retry with the same Idempotency-Key replays the committed rows: nothing fires twice', async () => {
    await mk('r1', 'south');
    await mk('r2', 'south');
    const key = `retry-${randomUUID()}`;
    const first = await bulk('erin', 'approve', ['r1', 'r2'], {}, key);
    expect((first.body as BulkTransitionResult).fired).toHaveLength(2);
    const before = [await historyCount('r1'), await historyCount('r2')];
    const again = await bulk('erin', 'approve', ['r1', 'r2'], {}, key);
    expect(again.status).toBe(200);
    expect((again.body as BulkTransitionResult).fired.map((f) => f.runId).sort()).toEqual([runOf.r1, runOf.r2].sort());
    expect((again.body as BulkTransitionResult).failed).toEqual([]);
    expect([await historyCount('r1'), await historyCount('r2')]).toEqual(before);
    // the audit entries tell the first request's fires from the retry's replays
    const audit = await adminSql<{ data: { firedRunIds: string[]; replayedRunIds: string[] } }>(
      `select data from audit_log where workspace_id = $1 and action = 'transition.bulk' and target_id = $2 and data->'firedRunIds' @> $3::jsonb order by created_at`,
      [ws, orders.table.id, JSON.stringify([runOf.r1, runOf.r2])],
    );
    expect(audit).toHaveLength(2);
    expect(audit[0].data.replayedRunIds).toEqual([]);
    expect([...audit[1].data.replayedRunIds].sort()).toEqual([runOf.r1, runOf.r2].sort());
  });

  test('a retry after a partial failure fires only the rows that did not commit', async () => {
    await mk('p1', 'south');
    await mk('p2', 'south');
    const key = `partial-${randomUUID()}`;
    expect((await bulk('erin', 'approve', ['p1'], {}, key)).status).toBe(200); // p1 committed under this key's derivation
    const all = await bulk('erin', 'approve', ['p1', 'p2'], {}, key);
    const body = all.body as BulkTransitionResult;
    expect(body.failed).toEqual([]);
    expect(body.fired).toHaveLength(2);
    expect(await historyCount('p1')).toBe(1);
    expect(await stateOf('p2')).toBe('approved');
  });

  test('the same key for another transition is a per-row idempotency_mismatch and fires nothing', async () => {
    await mk('m1', 'south');
    const key = `mismatch-${randomUUID()}`;
    expect((await bulk('erin', 'approve', ['m1'], {}, key)).status).toBe(200);
    const r = await bulk('erin', 'reject', ['m1'], {}, key);
    expect(r.status).toBe(200);
    expect(codes(r.body as BulkTransitionResult)).toEqual({ [rowOf.m1]: 'idempotency_mismatch' });
    expect(await stateOf('m1')).toBe('approved');
  });

  test('the shared reason is part of the per-row request: the same key with another reason is a per-row idempotency_mismatch', async () => {
    await mk('q1', 'south');
    const key = `reason-${randomUUID()}`;
    expect((await bulk('erin', 'approve', ['q1'], { reason: 'first' }, key)).status).toBe(200);
    expect(codes((await bulk('erin', 'approve', ['q1'], { reason: 'first' }, key)).body)).toEqual({}); // same reason: replay
    const r = await bulk('erin', 'approve', ['q1'], { reason: 'changed' }, key);
    expect(codes(r.body as BulkTransitionResult)).toEqual({ [rowOf.q1]: 'idempotency_mismatch' });
    expect(await historyCount('q1')).toBe(1);
  });

  test('four-eyes is enforced per row: the row erin submitted is refused, the other is fired', async () => {
    await mk('f1', 'south');
    await mk('f2', 'south');
    await addRunHistoryEntry(ws, runOf.f1, { actorId: SEED.users.erin, transitionKey: 'submit' });
    await addRunHistoryEntry(ws, runOf.f2, { actorId: SEED.users.dave, transitionKey: 'submit' });
    const r = await bulk('erin', 'approve_fe', ['f1', 'f2']);
    const body = r.body as BulkTransitionResult;
    expect(codes(body)).toEqual({ [rowOf.f1]: 'four_eyes' });
    expect(body.fired.map((f) => f.rowId)).toEqual([rowOf.f2]);
    expect(await stateOf('f1')).toBe('submitted');
    expect(await stateOf('f2')).toBe('approved');
  });

  test('a caller without the transition role fires nothing: every row is reported', async () => {
    await mk('d1', 'south');
    await mk('d2', 'south');
    const r = await bulk('dave', 'approve', ['d1', 'd2']);
    const body = r.body as BulkTransitionResult;
    expect(body.fired).toEqual([]);
    expect(Object.values(codes(body))).toEqual(['transition_role', 'transition_role']);
    expect(await stateOf('d1')).toBe('submitted');
  });

  test('expectedVersions: a row edited since the caller looked is row_changed and not fired', async () => {
    await mk('v1', 'south');
    await mk('v2', 'south');
    const r = await bulk('erin', 'approve', ['v1', 'v2'], { expectedVersions: { [rowOf.v1]: 999 } });
    const body = r.body as BulkTransitionResult;
    expect(codes(body)).toEqual({ [rowOf.v1]: 'row_changed' });
    expect(body.fired.map((f) => f.rowId)).toEqual([rowOf.v2]);
    expect(await stateOf('v1')).toBe('submitted');
  });

  test('Idempotency-Key is required (400), and the rows stay untouched', async () => {
    await mk('k1', 'south');
    const r = await bulk('erin', 'approve', ['k1'], {}, null);
    expect(r.status).toBe(400);
    expect(await stateOf('k1')).toBe('submitted');
  });

  test('another table\'s run cannot be addressed: a run id is never taken from the caller, rows resolve inside the path\'s table', async () => {
    await mk('x1', 'south');
    const r = await as('erin')
      .post(`/v1/tables/${randomUUID()}/transitions/approve/bulk`)
      .set('idempotency-key', `x-${randomUUID()}`)
      .send({ workflowId: flow.id, rowIds: [rowOf.x1] });
    expect(r.status).toBe(404);
    expect(await stateOf('x1')).toBe('submitted');
  });

  test('an actor cannot run more than BULK_TRANSITION_CONCURRENCY batches at once: the rest are rate_limited and fire nothing', async () => {
    const batches: string[][] = [];
    for (let b = 0; b < 4; b++) {
      const keys: string[] = [];
      for (let i = 0; i < 25; i++) { await mk(`c${b}_${i}`, 'south'); keys.push(`c${b}_${i}`); }
      batches.push(keys);
    }
    const answers = await Promise.all(batches.map((keys) => bulk('erin', 'approve', keys)));
    const limited = answers.filter((a) => a.status === 429);
    expect(limited.length).toBeGreaterThanOrEqual(1);
    expect(limited.every((a) => (a.body as { code: string }).code === 'rate_limited')).toBe(true);
    expect(answers.filter((a) => a.status === 200).length).toBeGreaterThanOrEqual(2);
    // a limited batch fired nothing, and retrying it afterwards works
    const idx = answers.findIndex((a) => a.status === 429);
    expect(await stateOf(`c${idx}_0`)).toBe('submitted');
    expect((await bulk('erin', 'approve', batches[idx])).status).toBe(200);
    expect(await stateOf(`c${idx}_0`)).toBe('approved');
  }, 120_000);

  test('200 rows: per-row results, the refused ones reported and not fired', async () => {
    const north = new Set<number>();
    const keys: string[] = [];
    for (let i = 0; i < 200; i++) {
      const k = `big${i}`;
      if (i % 20 === 0) north.add(i);
      await mk(k, north.has(i) ? 'north' : 'south');
      keys.push(k);
    }
    const r = await bulk('erin', 'approve', keys);
    const body = r.body as BulkTransitionResult;
    expect(body.fired.length + body.failed.length).toBe(200);
    expect(body.failed).toHaveLength(10);
    expect(body.failed.every((f) => f.code === 'row_scope')).toBe(true);
    expect(body.fired).toHaveLength(190);
    expect(await stateOf('big0')).toBe('submitted');
    expect(await stateOf('big1')).toBe('approved');
  }, 180_000);
});
