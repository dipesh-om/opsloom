import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { http } from '../support/http';
import { SOURCE, base, bearer, openBatch, openImport, useWorkspace } from '../support/migration-import';

// MEM-A2: a `members` migration batch opens with no table and takes no rows, runs, history or ledger entries; each other
// kind of batch still takes only its own. Synthetic fixtures only. Tags `[migration]`.

jest.setTimeout(300_000);

let t: TestApp;
let ws: string;
let tableId: string;
const ID = '0190b7a0-0000-7000-8000-0000000000aa';
const AT = '2026-01-01T00:00:00Z';

/** A body that passes the route's validation, so the batch kind is what decides the answer (an empty body would fail validation first). */
const VALID_BODY: Record<string, object> = {
  rows: { rows: [{ id: ID, values: {} }] },
  'rows/bulk': { rows: [{ id: ID, values: {} }] },
  runs: { items: [{ workflowId: ID, rowId: ID, stateKey: 's', startedAt: AT }] },
  'runs/bulk': { items: [{ workflowId: ID, rowId: ID, stateKey: 's', startedAt: AT }] },
  history: { rows: [{ rowId: ID, entries: [{ key: 'e1', at: AT, changes: { name: { to: 'x' } } }] }] },
  ledger: { entries: [{ key: 'l1', effectiveAt: AT, lines: [{ account: 'a', bucket: 'b', amountMinor: '100' }, { account: 'c', bucket: 'b', amountMinor: '-100' }] }] },
};

beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  tableId = (await makeTable(ws, 'alice', `mem_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name', required: true })])).id;
  useWorkspace(ws);
  await openImport();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[security] [migration] a members batch', () => {
  test('opens without a table', async () => {
    const id = await openBatch('members');
    const r = await adminSql('select kind, table_id from public.migration_batches where id = $1::uuid', [id]);
    expect(r).toEqual([{ kind: 'members', table_id: null }]);
  });

  test('refuses a table, and a rows batch refuses to open without one', async () => {
    const withTable = await http().post(`${base()}/batches`).set(bearer()).send({ key: `m-${uuidv7()}`, kind: 'members', tableId, source: SOURCE });
    expect(withTable.status).toBe(422);
    const rowsNoTable = await http().post(`${base()}/batches`).set(bearer()).send({ key: `r-${uuidv7()}`, kind: 'rows', source: SOURCE });
    expect(rowsNoTable.status).toBe(422);
  });

  test('takes no rows, runs, history or ledger entries', async () => {
    const id = await openBatch('members');
    for (const route of Object.keys(VALID_BODY)) {
      const r = await http().post(`${base()}/batches/${id}/${route}`).set(bearer()).send(VALID_BODY[route]);
      expect({ route, status: r.status, code: (r.body as { code?: string }).code }).toEqual({ route, status: 422, code: 'invalid_values' });
    }
  });

  test('the same bodies are not refused by the kind check on a batch of the right kind', async () => {
    // so the test above cannot pass by validation alone: a right-kind batch gets past the kind check (it may answer another refusal, never "does not take")
    const rows = await openBatch('rows', tableId);
    const r = await http().post(`${base()}/batches/${rows}/rows`).set(bearer()).send(VALID_BODY.rows);
    expect(JSON.stringify(r.body)).not.toContain('does not take');
    const ledger = await openBatch('ledger');
    const l = await http().post(`${base()}/batches/${ledger}/ledger`).set(bearer()).send(VALID_BODY.ledger);
    expect(JSON.stringify(l.body)).not.toContain('does not take');
  });

  test('a replayed batch key never describes another kind', async () => {
    const k = `same-${uuidv7()}`;
    expect((await http().post(`${base()}/batches`).set(bearer()).send({ key: k, kind: 'rows', tableId, source: SOURCE })).status).toBe(201);
    expect((await http().post(`${base()}/batches`).set(bearer()).send({ key: k, kind: 'members', source: SOURCE })).status).toBe(409);
  });

  test('a replayed ledger key never describes a members batch', async () => {
    const k = `same-${uuidv7()}`;
    expect((await http().post(`${base()}/batches`).set(bearer()).send({ key: k, kind: 'ledger', source: SOURCE })).status).toBe(201);
    expect((await http().post(`${base()}/batches`).set(bearer()).send({ key: k, kind: 'members', source: SOURCE })).status).toBe(409);
  });
});
