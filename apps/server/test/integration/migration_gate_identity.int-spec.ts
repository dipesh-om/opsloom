import { uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';
import { SOURCE, base, bearer, openBatch, openImport, useWorkspace } from '../support/migration-import';

// MEM-A3: `#gate` sets the transaction-local `wb.migration_key` (the api key id) for the function that makes a user, after the
// key, principal and window checks pass; a read route and a refused gate never set it. The function's own cases are D1's (WXI-H3).
// The setting is read INSIDE the write call's transaction by wrapping `DbService.withTenant`: it reads after the service ran, so it
// does not depend on the route writing an audit entry. No spec sets the setting. Synthetic fixtures only. Tags `[security] [migration]`.

jest.setTimeout(300_000);

let t: TestApp;
let ws: string;
let tableKey: string;
let tableId: string;
let keyId: string;
const ID = '0190b7a0-0000-7000-8000-0000000000aa';
const AT = '2026-01-01T00:00:00Z';

/** What `wb.migration_key` held at the end of each transaction the calls ran, in order. */
let seen: (string | null)[] = [];
/** What it held when each transaction began: a setting that outlived its call would show here, on the pooled connection. */
let before: (string | null)[] = [];
let restore: (() => void) | null = null;

function watchSetting(): void {
  const db = t.app.get(DbService);
  const orig = db.withTenant.bind(db);
  const spy = jest.spyOn(db, 'withTenant').mockImplementation((async (ctx: unknown, fn: (tx: Transaction<never>) => Promise<unknown>, opts?: unknown) =>
    (orig as (c: unknown, f: unknown, o?: unknown) => Promise<unknown>)(
      ctx,
      async (tx: Transaction<never>) => {
        const read = async (): Promise<void> => {
          // a savepoint, so a failed read can never abort the call's own transaction
          await sql`savepoint probe_setting`.execute(tx);
          const r = await sql<{ v: string | null }>`select nullif(current_setting('wb.migration_key', true), '') as v`.execute(tx);
          seen.push(r.rows[0]!.v);
          await sql`release savepoint probe_setting`.execute(tx);
        };
        const start = await sql<{ v: string | null }>`select nullif(current_setting('wb.migration_key', true), '') as v`.execute(tx);
        before.push(start.rows[0]!.v);
        try {
          const out = await fn(tx);
          await read();
          return out;
        } catch (e) {
          await read().catch(() => undefined);
          throw e;
        }
      },
      opts,
    )) as never);
  restore = () => spy.mockRestore();
}

async function seenBy(call: () => Promise<unknown>): Promise<(string | null)[]> {
  seen = [];
  before = [];
  await call();
  return seen;
}

beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  tableKey = `gate_${uuidv7().slice(-8)}`;
  tableId = (await makeTable(ws, 'alice', tableKey, [colReq('text', { key: 'name', required: true })])).id;
  useWorkspace(ws);
  await openImport();
  keyId = (await adminSql<{ id: string }>(`select id from public.api_keys where workspace_id = $1 and scopes = array['migration:write']::text[] and revoked_at is null`, [ws]))[0]!.id;
  watchSetting();
});
afterAll(async () => {
  restore?.();
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const post = (path: string, body: unknown) => http().post(`${base()}${path}`).set(bearer()).send(body as object);

describe('[security] [migration] the gate sets wb.migration_key', () => {
  test('the setting is the key id inside a write route, in every batch route', async () => {
    const rows = await openBatch('rows', tableId);
    const runs = await openBatch('runs', tableId);
    const history = await openBatch('history', tableId);
    const ledger = await openBatch('ledger');
    const calls: [string, () => Promise<unknown>][] = [
      ['open', () => post('/batches', { key: `k-${uuidv7()}`, kind: 'members', source: SOURCE })],
      ['rows', () => post(`/batches/${rows}/rows`, { rows: [{ id: ID, values: {} }] })],
      ['rows/bulk', () => post(`/batches/${rows}/rows/bulk`, { rows: [{ id: ID, values: {} }] })],
      ['runs', () => post(`/batches/${runs}/runs`, { items: [{ workflowId: ID, rowId: ID, stateKey: 's', startedAt: AT }] })],
      ['runs/bulk', () => post(`/batches/${runs}/runs/bulk`, { items: [{ workflowId: ID, rowId: ID, stateKey: 's', startedAt: AT }] })],
      ['history', () => post(`/batches/${history}/history`, { rows: [{ rowId: ID, entries: [{ key: 'e1', at: AT, changes: { name: { to: 'x' } } }] }] })],
      ['ledger', () => post(`/batches/${ledger}/ledger`, { entries: [{ key: 'l1', effectiveAt: AT, lines: [{ account: 'a', bucket: 'b', amountMinor: '100' }, { account: 'c', bucket: 'b', amountMinor: '-100' }] }] })],
    ];
    for (const [route, call] of calls) {
      const s = await seenBy(call);
      expect({ route, seen: s.length > 0 ? s[s.length - 1] : 'no transaction seen' }).toEqual({ route, seen: keyId });
    }
  });

  test('it never reaches the next transaction', async () => {
    // read on the connection pool the app uses, at the start of every transaction: a setting that was not transaction-local would show
    before = [];
    for (let n = 0; n < 6; n++) await post('/batches', { key: `k-${uuidv7()}`, kind: 'members', source: SOURCE });
    await post('/count', { table: tableKey });
    expect(before.length).toBeGreaterThanOrEqual(7);
    expect(before.every((v) => v === null)).toBe(true);
  });

  test('closing a batch and reading the deployment go through the gate and set it', async () => {
    const id = await openBatch('members');
    const s = await seenBy(() => post(`/batches/${id}/close`, {}));
    expect(s[s.length - 1]).toBe(keyId);
    const d = await seenBy(() => http().get(`${base()}/current-deployment`).set(bearer()));
    expect(d[d.length - 1]).toBe(keyId);
  });

  test('a read route does not set it', async () => {
    const s = await seenBy(() => post('/count', { table: tableKey }));
    expect(s.length).toBeGreaterThan(0);
    expect(s.every((v) => v === null)).toBe(true);
  });

  // a refused call enters `#gate`, so a transaction is seen and the setting is still empty at its end
  async function refused(): Promise<void> {
    const s = await seenBy(async () => expect((await post('/batches', { key: `k-${uuidv7()}`, kind: 'members', source: SOURCE })).status).toBe(403));
    expect(s.length).toBeGreaterThan(0);
    expect(s.every((v) => v === null)).toBe(true);
  }

  test('a refused gate never sets it: the window is closed', async () => {
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    await refused();
  });

  test('a refused gate never sets it: the opener of the window is no longer an owner', async () => {
    expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
    try {
      await refused();
    } finally {
      await adminSql(`update public.workspace_members set role = 'owner' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
    }
  });

  // a workspace has one owner at a time: the ownership moves to dave, who opens a live window; the key alice minted is then refused after the window check passed
  test('a refused gate never sets it: a new owner opened the window and the owner who minted the key was demoted', async () => {
    const setRole = (user: string, role: string) => adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, $3) on conflict (workspace_id, user_id) do update set role = excluded.role`, [ws, user, role]);
    await setRole(SEED.users.alice, 'admin');
    await setRole(SEED.users.dave, 'owner');
    try {
      expect((await as('dave').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
      await refused();
    } finally {
      await setRole(SEED.users.dave, 'admin');
      await setRole(SEED.users.alice, 'owner');
    }
  });

  // last in the file: it revokes the workspace's one migration key; a revoked key is refused by the guard before `#gate` runs
  test('a revoked key is refused before the gate', async () => {
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys/${keyId}/revoke`).send({ reason: 'test' })).status).toBe(200);
    const s = await seenBy(async () => expect((await post('/batches', { key: `k-${uuidv7()}`, kind: 'members', source: SOURCE })).status).toBe(401));
    expect(s).toEqual([]);
  });
});
