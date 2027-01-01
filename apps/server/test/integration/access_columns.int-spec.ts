// Track K Task 10: the hidden-column contract (`src/common/access/column-guard.ts`), pinned once at the guard-helper
// level and once end to end through `AccessService`/`columnLevels` on a real table. A's rows/table endpoints
// (GET row, GET table, PATCH row) don't exist yet on this branch (Track A hasn't merged) — those checks are
// `test.todo` per 03-interface-resolutions.md "Track K notes" ("K pins the same behaviour at the service level").
import type { EffectiveAccess } from '@wb/types';
import { assertReadable, assertWritable, stripHidden } from '../../src/common/access/column-guard';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[access] column permissions on every path', () => {
  let t: TestApp;
  let db: DbService;
  let accessService: AccessService;
  let ws: string;
  let tableId: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    accessService = t.app.get(AccessService);
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const orders = await makeAccessTable(ws, 'orders', { salary: 'number', amount: 'number', title: 'text' });
    tableId = orders.table.id;
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
    await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { salary: 1, amount: 2, title: 'x' } }]);

    await setColumnLevel(ws, tableId, 'salary', 'member', 'hidden');
    await setColumnLevel(ws, tableId, 'amount', 'member', 'read');
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('guard helpers', () => {
    const acc: EffectiveAccess = {
      tableId: 't',
      actions: ['view', 'edit'],
      columns: { salary: 'hidden', amount: 'read', title: 'edit' },
      transitions: {},
      startable: [],
      canManage: false,
    };
    expect(stripHidden({ salary: 1, amount: 2, title: 'x' }, acc)).toEqual({ amount: 2, title: 'x' });
    expect(() => assertReadable(acc, ['salary'])).toThrow(expect.objectContaining({ code: 'hidden_column' }));
    expect(() => assertWritable(acc, ['salary'])).toThrow(expect.objectContaining({ code: 'column_hidden' }));
    expect(() => assertWritable(acc, ['amount'])).toThrow(expect.objectContaining({ code: 'column_read_only' }));
  });

  test('effectiveAccess/my-access reflect the explicit column_access levels for a member (member holds view+comment, no edit)', async () => {
    const r = await as('carol').get(`/v1/tables/${tableId}/my-access`);
    expect(r.status).toBe(200);
    expect(r.body.columns.salary).toBe('hidden');
    expect(r.body.columns.amount).toBe('read');
    expect(r.body.columns.title).toBe('read'); // no explicit override: derives from 'view' only (member has no edit)
  });

  test('owner column levels ignore column_access entirely (always edit, status/system capped at read)', async () => {
    const r = await as('alice').get(`/v1/tables/${tableId}/my-access`);
    expect(r.body.columns.salary).toBe('edit');
    expect(r.body.columns.amount).toBe('edit');
  });

  // Paths owned by later tracks/tasks carry their own "[access] hidden column <path>" tests (Task 15's contract
  // table): A's rows/table endpoints below are pending A (03-interface-resolutions.md "Track K notes").
  test.todo('GET row and row detail omit hidden values and hidden columns (pending A rows endpoints)');
  test.todo('GET table omits hidden columns for non-managers (pending A rows endpoints)');
  test.todo('PATCH row with a read column -> column_read_only, hidden -> column_hidden, status -> column_read_only (pending A RowWriter)');
});
