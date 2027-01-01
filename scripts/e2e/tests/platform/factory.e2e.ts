import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { createForm, createRow, createTable, createWorkflow, fire, grant, publish, startRun } from '../../support/factory';

test.describe('[platform] data factory builds a table, workflow, form and run from nothing @core', () => {
  test('table -> form -> workflow -> row -> run -> transition, stored and visible', async () => {
    const alice = await apiAs('alice');
    const table = await createTable(alice, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }] });
    await grant(alice, { role: 'member', tableId: table.id, actions: ['view', 'create', 'edit'] });
    await createForm(alice, { ws: WORKSPACE.slug, tableId: table.id, fields: [{ key: 'name', type: 'text' }], required: ['name'] });

    const wf = await createWorkflow(alice, {
      tableId: table.id,
      states: ['open', 'done'],
      transitions: [{ key: 'close', from: 'open', to: 'done', roles: ['member'] }],
    });
    await publish(alice, wf);

    const row = await createRow(alice, table.id, { name: 'factory row' });
    const { runId } = await startRun(alice, { tableId: table.id, rowId: row.id, workflowId: wf.id });
    await fire(alice, runId, 'close');

    // Stored: the run reached the final state. Visible: the row detail reports it.
    await expect.poll(async () => {
      const r = await alice.get<{ statuses: { workflowId: string; run: { state: { key: string } | null } | null }[] }>(`/v1/tables/${table.id}/rows/${row.id}`);
      return r.statuses.find((s) => s.workflowId === wf.id)?.run?.state?.key;
    }, { timeout: 20_000 }).toBe('done');
    const stored = await alice.get<{ row: { id: string; values: Record<string, unknown> } }>(`/v1/tables/${table.id}/rows/${row.id}`);
    expect(stored.row.values.name).toBe('factory row');
  });
});
