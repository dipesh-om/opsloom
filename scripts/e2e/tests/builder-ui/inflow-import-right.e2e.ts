import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { InflowConnection, InflowSync, MemberDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
const MOCKS = envUrl('MOCKS_URL');
const VENDORS_CSV = path.resolve(__dirname, '../../fixtures/vendors.csv');

// carol holds only `run_inflow_import` (a temporary role) and view/create/edit on the table: the Inflow tab shows the CSV sync only,
// with its import panel and history, and none of Add sync, the editor, Run now or Cancel. The role is put back before the test ends.
test.describe('[builder-ui] inflow import-only right @core', () => {
  test('carol imports a file into the CSV sync and sees no way to change a sync', async ({ page }) => {
    const api = await platformAs('alice');
    const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
    const carol = members.find((m) => m.email === emailFor('carol'));
    expect(carol, 'carol exists in the seed').toBeTruthy();
    expect(carol!.role, 'carol starts as a plain member').toBe('member');
    const role = uniqueKey('e2e_inflowi', 41);
    const connections: InflowConnection[] = [];
    let mod: ModuleDTO | undefined;
    let table: TableDTO | undefined;
    let roleMade = false;
    let assigned = false;
    try {
      mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E import right ${uniqueKey('m').slice(-6)}` });
      table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Vendors ${uniqueKey('n').slice(-7)}` });
      for (const [key, label, type, unique] of [['external_id', 'External id', 'text', true], ['name', 'Name', 'text', false], ['amount', 'Amount', 'number', false]] as const) {
        await api.post(`/v1/tables/${table.id}/columns`, { key, label, type, ...(unique ? { unique } : {}) });
      }
      await expect
        .poll(async () => (await api.get<TableDTO>(`/v1/tables/${table!.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
        .toBe('ready');
      const cols = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns;
      const id = (k: string) => cols.find((c) => c.key === k)!.id;
      const body = (connection: InflowConnection, name: string, stream: string): Record<string, unknown> => ({
        connectionId: connection.id,
        name,
        stream,
        params: stream === 'file' ? {} : { path: '/items', recordPath: '$.data' },
        filters: null,
        trigger: 'manual',
        scheduleCron: null,
        mapping: [
          { source: '$.external_id', columnId: id('external_id') },
          { source: '$.name', columnId: id('name') },
          { source: '$.amount', columnId: id('amount') },
        ],
        upsertKeyColumnId: id('external_id'),
        mode: 'full',
        cursorField: null,
        onDelete: 'keep',
        enabled: true,
      });
      const csvConn = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey: 'csv', name: `csv ${uniqueKey('n').slice(-7)}`, config: {} });
      connections.push(csvConn);
      const restConn = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey: 'rest', name: `rest ${uniqueKey('n').slice(-7)}`, config: { baseUrl: `${MOCKS}/inflow`, auth: 'none' } });
      connections.push(restConn);
      const csvSync = await api.post<InflowSync>(`/v1/tables/${table.id}/inflow/syncs`, body(csvConn, 'Vendors CSV', 'file'));
      const restSync = await api.post<InflowSync>(`/v1/tables/${table.id}/inflow/syncs`, body(restConn, 'Vendors feed', 'endpoint'));

      await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['run_inflow_import'] });
      roleMade = true;
      await api.put(`/v1/tables/${table.id}/access/${role}`, { actions: ['view', 'create', 'edit'], scopes: {} });
      assigned = true;
      await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [role] });

      await signIn(page, 'carol', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=inflow`);
      // only the CSV sync is listed; nothing offers a change
      await expect(page.getByTestId('sync-row')).toHaveCount(1);
      await expect(page.getByRole('button', { name: `Open sync ${csvSync.name}`, exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: `Open sync ${restSync.name}`, exact: true })).toHaveCount(0);
      for (const name of ['Add sync', `Run ${csvSync.name} now`]) await expect(page.getByRole('button', { name, exact: true }), name).toHaveCount(0);
      await page.getByRole('button', { name: `Open sync ${csvSync.name}`, exact: true }).click();
      const ops = page.getByTestId('sync-ops');
      await expect(ops).toBeVisible();
      for (const name of ['Save', 'Delete', 'Cancel run', 'Run now']) await expect(page.getByRole('button', { name, exact: true }), name).toHaveCount(0);

      // import a file: upload, import, history shows the run
      const csv = ops.getByTestId('csv-import');
      await csv.getByLabel('CSV file', { exact: true }).setInputFiles(VENDORS_CSV);
      await csv.getByRole('button', { name: 'Upload file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Uploaded');
      await csv.getByRole('button', { name: 'Check file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Checked', { timeout: 60_000 });
      await csv.getByRole('button', { name: 'Import', exact: true }).click();
      // the import's run, not the check's: Check file leaves a dry run in the history (same trigger, would-be counts, nothing written)
      const item = ops.locator('[data-testid="run-item"]:not([data-dry-run])').first();
      await expect(item.getByTestId('run-status')).toHaveText('Succeeded', { timeout: 60_000 });
      await expect(item.getByTestId('run-counts')).toHaveText('inserted 3 · updated 0 · unchanged 0 · failed 0');
    } finally {
      const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
      if (assigned) await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: carol!.roleKeys });
      if (roleMade) await api.del(`/v1/workspaces/${WS}/roles/${role}`);
      if (table) {
        const syncs = await api.get<InflowSync[]>(`/v1/tables/${table.id}/inflow/syncs`).catch(() => [] as InflowSync[]);
        for (const s of syncs) await step(`sync ${s.id}`, () => api.del(`/v1/inflow/syncs/${s.id}`));
      }
      for (const c of connections) await step(`connection ${c.id}`, () => api.del(`/v1/inflow/connections/${c.id}`));
      if (table) {
        const t = table;
        await step('archive table', () => api.post(`/v1/tables/${t.id}/archive`));
        await step('purge table', () => api.post(`/v1/tables/${t.id}/purge`));
      }
      if (mod) {
        const m = mod;
        await step('module', () => api.del(`/v1/modules/${m.id}`));
      }
    }
  });
});
