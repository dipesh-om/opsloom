import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { InflowConnection, InflowSync, MemberDTO, ModuleDTO, RowDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
const VENDORS_CSV = path.resolve(__dirname, '../../fixtures/vendors.csv');

// carol holds only `run_inflow_import` (a temporary role) and view/create/edit on the table: the ops table page shows Import, the drawer
// takes a file through upload, preview, Check file and Import, and the rows show in the grid. A table without a CSV sync has no Import.
// The role is put back before the test ends.
// Opens a table and waits until everything the Import button depends on has answered and rendered: the table's own access and its sync and
// connection lists. A "no Import button" check made before that passes whatever the gate does. `lists: 'required'` for someone the gate lets
// request the lists; 'if-asked' for someone it must keep from asking (a request that does come is still waited for, up to 5 s, so a gate
// that wrongly lets it through is seen; one that never asks costs the wait).
async function openSettled(page: Page, tableId: string, lists: 'required' | 'if-asked'): Promise<void> {
  const answered = (path: string, timeout?: number) => page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith(path) && r.ok(), { timeout });
  const access = answered(`/v1/tables/${tableId}/my-access`);
  const listed = [answered(`/v1/tables/${tableId}/inflow/syncs`), answered('/inflow/connections')];
  // 'if-asked': a wait that never sees its response must not fail the test, even when it gives up while the page is still loading (a slow load
  // used to let the 5 s waits reject before anything caught them), and the 5 s only start once the table's access has answered
  const quiet = listed.map((l) => l.catch(() => null));
  await page.goto(`/${WS}/t/${tableId}`);
  await access;
  if (lists === 'required') await Promise.all(listed);
  else await Promise.all(quiet.map((l) => Promise.race([l, new Promise((done) => setTimeout(done, 5_000))])));
  // the answers are rendered once two frames have passed
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

test.describe('[ops-ui] import a CSV file from the table page @core', () => {
  test('carol imports into a table with a CSV sync and sees no Import on one without', async ({ page }) => {
    const api = await platformAs('alice');
    const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
    const carol = members.find((m) => m.email === emailFor('carol'));
    expect(carol, 'carol exists in the seed').toBeTruthy();
    expect(carol!.role, 'carol starts as a plain member').toBe('member');
    const role = uniqueKey('e2e_opsimp', 41);
    const connections: InflowConnection[] = [];
    const tables: TableDTO[] = [];
    let mod: ModuleDTO | undefined;
    const extraRoles: string[] = [];
    let roleMade = false;
    let assigned = false;
    try {
      mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E ops import ${uniqueKey('m').slice(-6)}` });
      const made = async (label: string): Promise<TableDTO> => {
        const t = await api.post<TableDTO>(`/v1/modules/${mod!.id}/tables`, { key: uniqueKey('e2e_t'), name: `${label} ${uniqueKey('n').slice(-7)}` });
        tables.push(t);
        for (const [key, name, type, unique] of [['external_id', 'External id', 'text', true], ['name', 'Name', 'text', false], ['amount', 'Amount', 'number', false]] as const) {
          await api.post(`/v1/tables/${t.id}/columns`, { key, label: name, type, ...(unique ? { unique } : {}) });
        }
        await expect
          .poll(async () => (await api.get<TableDTO>(`/v1/tables/${t.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
          .toBe('ready');
        await api.put(`/v1/tables/${t.id}/access/${role}`, { actions: ['view', 'create', 'edit'], scopes: {} });
        return api.get<TableDTO>(`/v1/tables/${t.id}`);
      };
      await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['run_inflow_import'] });
      roleMade = true;
      const withSync = await made('Vendors');
      const without = await made('No sync');
      const cols = withSync.columns;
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
      const csvSync = await api.post<InflowSync>(`/v1/tables/${withSync.id}/inflow/syncs`, body(csvConn, 'Vendors CSV', 'file'));
      assigned = true;
      await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [role] });

      await signIn(page, 'carol', 'ops');
      await openSettled(page, without.id, 'required');
      await expect(page.getByRole('heading', { name: without.name }).first()).toBeVisible();
      await expect(page.getByTestId('import-button')).toHaveCount(0);

      await page.goto(`/${WS}/t/${withSync.id}`);
      await page.getByTestId('import-button').click();
      const drawer = page.getByTestId('import-drawer');
      await expect(drawer).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      await expect(page.getByTestId('import-button'), 'closing the drawer gives focus back').toBeFocused();
      await page.getByTestId('import-button').click();
      const csv = drawer.getByTestId('csv-import');
      await expect(csv).toContainText(csvSync.name);
      await csv.getByLabel('CSV file', { exact: true }).setInputFiles(VENDORS_CSV);
      await csv.getByRole('button', { name: 'Upload file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Uploaded');
      await expect(csv.getByRole('button', { name: 'Import', exact: true }), 'a file is checked before it is imported').toHaveCount(0);
      await csv.getByRole('button', { name: 'Check file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Would add 3', { timeout: 60_000 });
      expect((await api.get<{ rows: RowDTO[] }>(`/v1/tables/${withSync.id}/rows`)).rows, 'a check writes nothing').toHaveLength(0);
      await csv.getByRole('button', { name: 'Import', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Import started');
      await expect.poll(async () => (await api.get<{ rows: RowDTO[] }>(`/v1/tables/${withSync.id}/rows`)).rows.length, { timeout: 60_000 }).toBe(3);
      await expect(drawer.getByTestId('recent-imports')).toContainText('Finished', { timeout: 60_000 });

      // the button follows the person's own table rights too: neither edit without the import right nor the right with view only shows it
      for (const [what, permissions, actions] of [
        ['edit without the import right', ['view_inflow_runs'], ['view', 'create', 'edit']],
        ['the import right with view only', ['run_inflow_import'], ['view']],
      ] as const) {
        const other = uniqueKey('e2e_opsimp', 41);
        await api.put(`/v1/workspaces/${WS}/roles/${other}`, { name: other, description: null, permissions });
        extraRoles.push(other);
        await api.put(`/v1/tables/${withSync.id}/access/${other}`, { actions, scopes: {} });
        await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [other] });
        await openSettled(page, withSync.id, 'if-asked');
        await expect(page.getByRole('heading', { name: withSync.name }).first(), what).toBeVisible();
        await expect(page.getByTestId('import-button'), what).toHaveCount(0);
      }
    } finally {
      const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
      if (assigned) await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: carol!.roleKeys });
      for (const r of [...extraRoles, ...(roleMade ? [role] : [])]) await step(`role ${r}`, () => api.del(`/v1/workspaces/${WS}/roles/${r}`));
      for (const t of tables) {
        const syncs = await api.get<InflowSync[]>(`/v1/tables/${t.id}/inflow/syncs`).catch(() => [] as InflowSync[]);
        for (const s of syncs) await step(`sync ${s.id}`, () => api.del(`/v1/inflow/syncs/${s.id}`));
      }
      for (const c of connections) await step(`connection ${c.id}`, () => api.del(`/v1/inflow/connections/${c.id}`));
      for (const t of tables) {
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
