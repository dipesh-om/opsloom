// Setting a `hidden` state lock answers with the `state_lock_hides_read` warnings it causes (spec 2026-11-20-state-lock-hidden-reads, D12): on the
// edited workflow's own transitions, on a transition that leaves from any state, and on ANOTHER workflow bound to the same table.
import { makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, EMPTY_FORM_DEFINITION, makeForm, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { DbService } from '../../src/db/db.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import type { TableMeta } from '@wb/types';

const rowCheck = { key: 'margin', label: 'Margin', message: 'm', severity: 'block', function: { functionId: '00000000-0000-4000-8000-000000000001', versionId: null, bindings: [{ name: 'r', kind: 'row' }] } };

describe('[security] [access] the lock update reports the reads it hides', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  const lockBody = (columnId: string) => [{ stateKey: 'review', columnId, level: 'hidden' }];
  const setChecks = (transitionId: string, checks: unknown[], readAs = 'actor') => adminSql(`update public.transitions set checks = $2::jsonb, read_as = $3 where id = $1`, [transitionId, JSON.stringify(checks), readAs]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    const tbl = await makeAccessTable(ws, 'lockwarn', { name: 'text', stage: 'status', stage2: 'status', stage3: 'status', price: 'number' });
    orders = await t.app.get(DbService).withWorker(ws, 'reload-lock-warn', (tx) => loadTableMeta(tx, tbl.table.id));
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a function check that reads the row is warned, and read_as: workflow silences it', async () => {
    const wf = await makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'review'], transitions: [{ key: 'go', allowedRoles: [], from: 'review', to: 'draft' }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' } });
    await setChecks(wf.transitions.go!, [rowCheck]);
    const price = orders.columnsByKey.get('price')!.id;
    const warned = await as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send(lockBody(price));
    expect(warned.status).toBe(200);
    expect(warned.body.locks).toHaveLength(1);
    expect(warned.body.warnings.map((w: { code: string; path: string }) => `${w.code} ${w.path}`)).toEqual(['state_lock_hides_read transitions.go.checks.margin']);
    await setChecks(wf.transitions.go!, [rowCheck], 'workflow');
    expect((await as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send(lockBody(price))).body.warnings).toEqual([]);
  });

  test('a transition with no from-state is warned for a lock on any state', async () => {
    const wf = await makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'review'], transitions: [{ key: 'any', allowedRoles: [], from: null, to: 'draft' }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage2' } });
    await setChecks(wf.transitions.any!, [rowCheck]);
    const r = await as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send(lockBody(orders.columnsByKey.get('price')!.id));
    expect(r.body.warnings.map((w: { path: string }) => w.path)).toContain('transitions.any.checks.margin');
  });

  test('a lock of one workflow warns the checks of another workflow on the same table', async () => {
    // the first workflow of this table locks; the second one's `any` check (still read_as: actor) is in the warnings, under its own key
    const locker = (await adminSql<{ id: string }>(`select workflow_id as id from public.table_workflows where table_id = $1 order by created_at limit 1`, [orders.table.id]))[0]!;
    const r = await as('alice').put(`/v1/workflows/${locker.id}/state-locks`).send(lockBody(orders.columnsByKey.get('price')!.id));
    expect(r.body.warnings.some((w: { path: string }) => w.path.startsWith('workflows.'))).toBe(true);
  });

  test('a form computed field that reads the row is warned for the states of the transitions that use the form, naming the field, the column and the state', async () => {
    // `fill` leaves `review` and uses the form; the lock set also hides price in `draft`, which no transition using the form leaves
    const wf = await makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'review'], transitions: [{ key: 'fill', allowedRoles: [], from: 'review', to: 'draft' }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage3' } });
    const price = orders.columnsByKey.get('price')!.id;
    const put = await as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send([{ stateKey: 'review', columnId: price, level: 'hidden' }, { stateKey: 'draft', columnId: price, level: 'hidden' }]);
    expect(put.status).toBe(200);
    const computed = { key: 'margin', label: 'Margin', type: 'computed', rules: { function: { functionId: '00000000-0000-4000-8000-000000000001', versionId: null, bindings: [{ name: 'r', kind: 'row' }] } } };
    const form = await makeForm(ws, { tableId: orders.table.id, definition: { ...EMPTY_FORM_DEFINITION, sections: [{ key: 's1', title: 'S', fields: [computed] }] } as never });
    await adminSql(`update public.transitions set form_id = $2 where id = $1`, [wf.transitions.fill!, form.formId]);
    const r = await as('alice').post(`/v1/form-versions/${form.versionId}/check`);
    expect(r.status).toBe(200);
    const warned = (r.body.warnings as { path: string; message: string }[]).filter((w) => w.path === 'fields.margin');
    expect(warned).toHaveLength(1);
    expect(warned[0]!.message).toContain("'margin'");
    expect(warned[0]!.message).toContain("'review' (price)");
    expect(warned[0]!.message).not.toContain("'draft' (price)");
  });
});
