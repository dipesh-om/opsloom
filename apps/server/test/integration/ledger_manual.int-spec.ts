import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[integrations] ledger manual requests (four eyes)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const lines = (amount: string, bucket = 'payable') => [
    { account: '@external', bucket, amountMinor: `-${amount}` },
    { account: 'd1', bucket, amountMinor: amount },
  ];
  const file = (who: 'bob' | 'erin', amount = '500', extra: Record<string, unknown> = {}) =>
    as(who).post(base() + '/manual-requests').send({ lines: lines(amount), reason: 'top-up', ...extra });
  const balance = async () => (await as('alice').get(base() + '/balances').query({ account: 'd1', bucket: 'payable' })).body[0]?.balanceMinor ?? '0';
  const audit = (action: string) => adminSql<{ data: Record<string, any> }>(`select data from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    await grantPermissionRole(ws, 'bob', 'requester', ['ledger_request_manual', 'ledger_read']);
    await grantPermissionRole(ws, 'carol', 'approver', ['ledger_approve_manual', 'ledger_read']);
    await grantPermissionRole(ws, 'erin', 'both', ['ledger_request_manual', 'ledger_approve_manual', 'ledger_read']);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'d1','D1',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'payable','Payable',false)`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('each step needs its own key', async () => {
    const id = (await file('bob')).body.id;
    expect((await as('dave').post(base() + '/manual-requests').send({ lines: lines('1'), reason: 'x' })).body.code).toBe('missing_permission');
    expect((await as('carol').post(base() + '/manual-requests').send({ lines: lines('1'), reason: 'x' })).body.code).toBe('missing_permission');
    expect((await as('bob').post(`${base()}/manual-requests/${id}/approve`)).body.code).toBe('missing_permission');
    expect((await as('dave').get(base() + '/manual-requests')).status).toBe(403);
    expect((await as('dave').post(`${base()}/entries/${id}/reverse`).send({ reason: 'x' })).body.code).toBe('missing_permission');
  });

  test('a request is filed pending, audited, and changes no balance', async () => {
    const r = await file('bob', '700', { source: { ticket: 'T-1' } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ kind: 'post', state: 'pending', requestedBy: SEED.users.bob, decidedBy: null, entryId: null, reason: 'top-up' });
    expect(r.body.payload.lines).toEqual([
      { account: '@external', bucket: 'payable', amountMinor: '-700', currency: 'INR' },
      { account: 'd1', bucket: 'payable', amountMinor: '700', currency: 'INR' },
    ]);
    expect(await balance()).toBe('0');
    expect((await audit('ledger.manual.request')).some((a) => a.data.payload?.source?.ticket === 'T-1')).toBe(true);
  });

  test('bad requests are refused up front: unbalanced, float, reserved source, no reason, unknown field', async () => {
    const send = (b: Record<string, unknown>) => as('bob').post(base() + '/manual-requests').send(b);
    expect((await send({ lines: [{ account: 'd1', bucket: 'payable', amountMinor: '5' }, { account: '@external', bucket: 'payable', amountMinor: '-4' }], reason: 'x' })).body.details.reason).toBe('ledger_unbalanced');
    expect((await send({ lines: [{ account: 'd1', bucket: 'payable', amountMinor: '5.5' }, { account: '@external', bucket: 'payable', amountMinor: '-5.5' }], reason: 'x' })).body.details.reason).toBe('amount_not_integer_minor_units');
    expect((await send({ lines: lines('5'), reason: 'x', source: { kind: 'refund' } })).body.details.reason).toBe('ledger_source_reserved');
    expect((await send({ lines: lines('5') })).status).toBe(422);
    expect((await send({ lines: lines('5'), reason: 'x', internal: { refund: true } })).status).toBe(422);
    expect((await send({ lines: lines('5'), reason: 'x', approvedBy: SEED.users.alice })).status).toBe(422);
  });

  test('the requester cannot decide their own request; another approver posts it once with manual:{id} and approvedBy', async () => {
    const id = (await file('erin', '300')).body.id;
    const self = await as('erin').post(`${base()}/manual-requests/${id}/approve`);
    expect([self.status, self.body.details.reason]).toEqual([403, 'ledger_manual_self_decision']);
    expect((await as('erin').post(`${base()}/manual-requests/${id}/reject`).send({})).status).toBe(403);
    expect(await balance()).toBe('0');
    const ok = await as('carol').post(`${base()}/manual-requests/${id}/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ state: 'approved', decidedBy: SEED.users.carol });
    const entry = (await as('alice').get(`${base()}/entries/${ok.body.entryId}`)).body;
    expect(entry).toMatchObject({ idempotencyKey: `manual:${id}`, approvedBy: SEED.users.carol, reason: 'top-up' });
    // the entry is exactly what was filed: its request hash is the request's payload hash, posted and approved by the approver (a non-owner wb_app user)
    const [row] = await adminSql<{ request_hash: string; payload_hash: string; posted_by: string; approved_by: string }>(
      `select e.request_hash, r.payload_hash, e.posted_by, e.approved_by from ledger_entries e join ledger_manual_requests r on r.entry_id = e.id and r.workspace_id = e.workspace_id where e.id = $1`,
      [ok.body.entryId],
    );
    expect(row!.request_hash).toBe(row!.payload_hash);
    expect([row!.posted_by, row!.approved_by]).toEqual([SEED.users.carol, SEED.users.carol]);
    expect(await balance()).toBe('300');
    // the same approver retrying is the same answer, not a second posting
    const again = await as('carol').post(`${base()}/manual-requests/${id}/approve`);
    expect([again.status, again.body.entryId]).toEqual([200, ok.body.entryId]);
    expect(await balance()).toBe('300');
    const late = await as('erin').post(`${base()}/manual-requests/${id}/approve`);
    expect(late.status).toBe(409); // already decided wins over the requester check
    const owner = await as('alice').post(`${base()}/manual-requests/${id}/approve`);
    expect([owner.status, owner.body.details.reason]).toEqual([409, 'ledger_manual_decided']);
    expect((await audit('ledger.manual.approve')).some((a) => a.data.entryId === ok.body.entryId)).toBe(true);
  });

  test('two approvers at once: exactly one entry', async () => {
    const id = (await file('bob', '10')).body.id;
    const before = Number(await balance());
    const [a, b] = await Promise.all([as('carol').post(`${base()}/manual-requests/${id}/approve`), as('alice').post(`${base()}/manual-requests/${id}/approve`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(Number(await balance())).toBe(before + 10);
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key = $2`, [ws, `manual:${id}`])).toHaveLength(1);
  });

  test('reject: with a note, final, no entry', async () => {
    const id = (await file('bob', '20')).body.id;
    const before = await balance();
    const r = await as('carol').post(`${base()}/manual-requests/${id}/reject`).send({ note: 'not ours' });
    expect(r.body).toMatchObject({ state: 'rejected', decisionNote: 'not ours', entryId: null });
    expect((await as('carol').post(`${base()}/manual-requests/${id}/approve`)).body.details.reason).toBe('ledger_manual_decided');
    expect(await balance()).toBe(before);
    expect((await audit('ledger.manual.reject')).length).toBeGreaterThan(0);
  });

  test('an approval the poster refuses leaves the request pending and nothing posted', async () => {
    const id = (await as('bob').post(base() + '/manual-requests').send({ lines: [{ account: 'd1', bucket: 'payable', amountMinor: '-999999' }, { account: '@external', bucket: 'payable', amountMinor: '999999' }], reason: 'overdraw' })).body.id;
    const before = await balance();
    const r = await as('carol').post(`${base()}/manual-requests/${id}/approve`);
    expect(r.status).toBe(409);
    expect((await as('alice').get(`${base()}/manual-requests/${id}`)).body.state).toBe('pending');
    expect(await balance()).toBe(before);
    // an unknown account is refused too: the API creates no accounts
    const ghost = (await as('bob').post(base() + '/manual-requests').send({ lines: [{ account: '@ghost', bucket: 'payable', amountMinor: '1' }, { account: 'd1', bucket: 'payable', amountMinor: '-1' }], reason: 'x' })).body.id;
    expect((await as('carol').post(`${base()}/manual-requests/${ghost}/approve`)).status).toBeGreaterThanOrEqual(400);
    expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key = '@ghost'`, [ws])).toHaveLength(0);
  });

  test('reverse is always a request: files, then a second person approves; double and reversal-of-reversal are refused', async () => {
    const posted = (await as('carol').post(`${base()}/manual-requests/${(await file('bob', '40')).body.id}/approve`)).body.entryId;
    const before = Number(await balance());
    const req = await as('bob').post(`${base()}/entries/${posted}/reverse`).send({ reason: 'wrong driver' });
    expect(req.status).toBe(201);
    expect(req.body).toMatchObject({ kind: 'reverse', state: 'pending', payload: { entryId: posted } });
    expect(Number(await balance())).toBe(before); // nothing moved on filing
    const done = await as('carol').post(`${base()}/manual-requests/${req.body.id}/approve`);
    expect(done.status).toBe(200);
    expect(Number(await balance())).toBe(before - 40);
    const rev = (await as('alice').get(`${base()}/entries/${done.body.entryId}`)).body;
    expect(rev).toMatchObject({ kind: 'reversal', reverses: posted, approvedBy: SEED.users.carol, idempotencyKey: `manual:${req.body.id}` });
    const dup = await as('bob').post(`${base()}/entries/${posted}/reverse`).send({ reason: 'again' });
    expect([dup.status, dup.body.details.reason]).toEqual([409, 'ledger_already_reversed']);
    const rr = await as('bob').post(`${base()}/entries/${done.body.entryId}/reverse`).send({ reason: 'undo the undo' });
    expect([rr.status, rr.body.details.reason]).toEqual([409, 'ledger_reversal_of_reversal']);
    expect((await as('bob').post(`${base()}/entries/00000000-0000-4000-8000-000000000000/reverse`).send({ reason: 'x' })).status).toBe(404);
    expect((await as('bob').post(`${base()}/entries/nope/reverse`).send({ reason: 'x' })).status).toBe(404);
    expect((await as('bob').post(`${base()}/entries/${posted}/reverse`).send({})).status).toBe(422);
  });

  test('cancel: only the requester, only while pending; the DB CHECK refuses a self-decision written directly', async () => {
    const id = (await file('bob', '15')).body.id;
    expect((await as('erin').post(`${base()}/manual-requests/${id}/cancel`)).body.details.reason).toBe('ledger_manual_not_requester');
    const c = await as('bob').post(`${base()}/manual-requests/${id}/cancel`);
    expect(c.body).toMatchObject({ state: 'cancelled', entryId: null });
    expect((await as('bob').post(`${base()}/manual-requests/${id}/cancel`)).status).toBe(200); // same answer on retry
    expect((await as('carol').post(`${base()}/manual-requests/${id}/approve`)).body.details.reason).toBe('ledger_manual_decided');
    expect((await audit('ledger.manual.cancel')).length).toBeGreaterThan(0);
    const other2 = (await file('bob', '16')).body.id;
    await expect(adminSql(`update ledger_manual_requests set state = 'rejected', decided_by = requested_by, decided_at = now() where id = $1`, [other2])).rejects.toThrow(/ledger_manual_requests_four_eyes/);
  });

  test('a reverse request stores the canonical lowercase entry id', async () => {
    const posted = (await as('carol').post(`${base()}/manual-requests/${(await file('bob', '3')).body.id}/approve`)).body.entryId as string;
    const r = await as('bob').post(`${base()}/entries/${posted.toUpperCase()}/reverse`).send({ reason: 'case' });
    expect(r.status).toBe(201);
    expect(r.body.payload.entryId).toBe(posted);
    expect((await as('carol').post(`${base()}/manual-requests/${r.body.id}/approve`)).status).toBe(200);
  });

  test('list pages newest first, filters by state; another workspace sees nothing', async () => {
    const all = await as('alice').get(base() + '/manual-requests').query({ limit: 2 });
    expect(all.body.items).toHaveLength(2);
    expect(all.body.nextCursor).toBe(all.body.items[1].id);
    const next = await as('alice').get(base() + '/manual-requests').query({ limit: 2, before: all.body.nextCursor });
    expect(next.body.items.every((i: { id: string }) => i.id < all.body.nextCursor)).toBe(true);
    const pending = await as('alice').get(base() + '/manual-requests').query({ state: 'pending', limit: 100 });
    expect(pending.body.items.every((i: { state: string }) => i.state === 'pending')).toBe(true);
    const foreign = (await as('alice').get(base() + '/manual-requests').query({ limit: 1 })).body.items[0].id;
    expect((await as('zed').get(`/v1/workspaces/${other}/ledger/manual-requests/${foreign}`)).status).toBe(404);
    expect((await as('zed').get(`/v1/workspaces/${other}/ledger/manual-requests`)).body.items).toEqual([]);
    expect((await as('alice').get(`${base()}/manual-requests/not-a-uuid`)).status).toBe(404);
  });

  test('a workspace holds at most 1000 pending requests: the next filing is 409 ledger_manual_queue_full', async () => {
    const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from ledger_manual_requests where workspace_id = $1 and state = 'pending'`, [ws]);
    await adminSql(
      `insert into ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) select $1, 'post', '{}', repeat('a', 64), 'bulk', $2 from generate_series(1, $3::int)`,
      [ws, SEED.users.bob, 1000 - Number(n)],
    );
    const r = await file('bob', '1');
    expect([r.status, r.body.details.reason]).toEqual([409, 'ledger_manual_queue_full']);
  });
});
