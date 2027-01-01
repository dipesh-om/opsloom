import { expect, test, type Page } from '@playwright/test';
import type { MemberDTO, ModuleDTO, TableAccessDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
type Endpoint = [string, string];
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');

const SETUP: Endpoint[] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/workspaces/{ws}/roles', 'get'],
  ['/v1/workspaces/{ws}/roles/{key}', 'put'],
  ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
  ['/v1/workspaces/{ws}/attributes', 'get'],
  ['/v1/tables/{id}/access', 'get'],
  ['/v1/tables/{id}/access/{roleKey}', 'put'],
  ['/v1/tables/{id}/access/{roleKey}', 'delete'],
  ['/v1/tables/{id}/column-access', 'put'],
];
const MODULE_ACCESS: Endpoint[] = [['/v1/modules/{id}/access', 'get'], ['/v1/modules/{id}/access/{roleKey}', 'put']];
const CAROL: Endpoint[] = [['/v1/workspaces/{ws}/members', 'get'], ['/v1/workspaces/{ws}/members/{userId}', 'patch']];

/** Skips (before anything is created) only when the server's OpenAPI document lacks an endpoint THIS test calls. */
async function requireEndpoints(extra: Endpoint[]) {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = [...SETUP, ...extra].filter(([path, method]) => !have.get(norm(path))?.[method]);
  test.skip(missing.length > 0, `Task 16 waits on the access endpoints: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
}

/** A fresh module with a table (columns `amount`, `cost`) and two custom roles. */
type Fixture = { mod?: ModuleDTO; table?: TableDTO; clerk: string; approver: string; roles: string[] };

/** Fills `f` as it goes, so `cleanup` can remove a partly built fixture. */
async function fixture(api: Api, f: Fixture) {
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E access ${uniqueKey('m').slice(-6)}` });
  f.mod = mod;
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Access ${uniqueKey('t').slice(-6)}` });
  f.table = table;
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'cost', label: 'Cost', type: 'number' });
  for (const key of [f.clerk, f.approver]) {
    f.roles.push(key);
    await api.put(`/v1/workspaces/${WS}/roles/${key}`, { name: key, description: null, permissions: [] });
  }
  return { mod, table, clerk: f.clerk, approver: f.approver };
}

const newFixture = (): Fixture => ({ clerk: uniqueKey('e2e_clerk', 41), approver: uniqueKey('e2e_appr', 41), roles: [] });

/** Removes what a test made; failures are logged, never thrown. */
async function cleanup(api: Api, f: Fixture) {
  const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
  const { table, mod } = f;
  if (table) {
    await step('archive', () => api.post(`/v1/tables/${table.id}/archive`, {}));
    await step('purge', () => api.post(`/v1/tables/${table.id}/purge`, {}));
  }
  if (mod) await step('module', () => api.del(`/v1/modules/${mod.id}`));
  for (const r of f.roles) await step(`role ${r}`, () => api.del(`/v1/workspaces/${WS}/roles/${r}`));
}

const openAccess = async (page: Page, user: 'alice' | 'carol', tableId: string) => {
  await signIn(page, user, 'builder');
  await page.goto(`${BUILDER()}/w/${WS}/tables/${tableId}?tab=access`);
};

test.describe('[builder-ui] table access @full', () => {
  test('grants actions with a row-scope preset and column levels; module defaults show as inherited', async ({ page }) => {
    await requireEndpoints(MODULE_ACCESS);
    const api = await platformAs('alice');
    const raw = newFixture();
    try {
      const f = await fixture(api, raw);
      // The module default: approver may view.
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/modules`);
      await page.getByTestId('module-row').filter({ hasText: f.mod.name }).getByRole('button', { name: 'Access', exact: true }).click();
      const dialog = page.getByTestId('module-access-dialog');
      const saved = page.waitForResponse((r) => r.url().includes(`/modules/${f.mod.id}/access/${f.approver}`) && r.request().method() === 'PUT');
      await dialog.getByRole('checkbox', { name: `${f.approver} view`, exact: true }).click();
      expect((await saved).ok()).toBe(true);
      await page.keyboard.press('Escape');

      // The table: clerk view / create / edit, edit scoped to "Created by me".
      await page.goto(`${BUILDER()}/w/${WS}/tables/${f.table.id}?tab=access`);
      for (const a of ['view', 'create', 'edit']) {
        const put = page.waitForResponse((r) => r.url().includes(`/tables/${f.table.id}/access/${f.clerk}`) && r.request().method() === 'PUT');
        await page.getByRole('checkbox', { name: `${f.clerk} ${a}`, exact: true }).click();
        expect((await put).ok()).toBe(true);
      }
      await page.getByRole('button', { name: `Row scope ${f.clerk} edit`, exact: true }).click();
      const scope = page.getByTestId('scope-builder');
      await scope.getByRole('button', { name: 'Created by me', exact: true }).click();
      await scope.getByRole('button', { name: 'Save scope', exact: true }).click();
      await expect(scope).toBeHidden();

      // Columns: cost hidden for clerk, amount read.
      for (const [col, level] of [['cost', 'hidden'], ['amount', 'read']] as const) {
        const put = page.waitForResponse((r) => r.url().includes(`/tables/${f.table.id}/column-access`) && r.request().method() === 'PUT');
        await page.getByLabel(`${f.clerk} ${col} level`, { exact: true }).selectOption(level);
        expect((await put).ok()).toBe(true);
      }

      await page.reload();
      const approverRow = page.getByTestId(`access-row-${f.approver}`);
      await expect(approverRow.getByText('From module', { exact: true })).toBeVisible();
      await expect(approverRow.getByRole('checkbox', { name: `${f.approver} view`, exact: true })).toBeChecked();
      await expect(page.getByLabel(`${f.clerk} cost level`, { exact: true })).toHaveValue('hidden');
      await expect(page.getByLabel(`${f.clerk} amount level`, { exact: true })).toHaveValue('read');

      const dto = await api.get<TableAccessDTO>(`/v1/tables/${f.table.id}/access`);
      const grant = dto.grants.find((g) => g.roleKey === f.clerk);
      expect(grant?.actions).toEqual(['view', 'create', 'edit']);
      expect(grant?.scopes.edit).toEqual({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] });
      const cost = (await api.get<TableDTO>(`/v1/tables/${f.table.id}`)).columns.find((c) => c.key === 'cost')!;
      expect(dto.columns.find((c) => c.roleKey === f.clerk && c.columnId === cost.id)?.level).toBe('hidden');
      expect(dto.inherited.find((g) => g.roleKey === f.approver)?.actions).toEqual(['view']);
    } finally {
      await cleanup(api, raw);
    }
  });

  test('a scope the server cannot compile is refused inline and the draft is kept', async ({ page }) => {
    await requireEndpoints([]);
    const api = await platformAs('alice');
    const raw = newFixture();
    try {
      const f = await fixture(api, raw);
      await api.put(`/v1/tables/${f.table.id}/access/${f.clerk}`, { actions: ['view', 'edit'], scopes: {} });
      await openAccess(page, 'alice', f.table.id);
      await page.getByRole('button', { name: `Row scope ${f.clerk} edit`, exact: true }).click();
      const scope = page.getByTestId('scope-builder');
      await scope.getByRole('button', { name: 'Edit JSON', exact: true }).click();
      const json = '{"substr":[{"var":"row.name"},0,1]}';
      const editor = scope.getByRole('textbox');
      await editor.fill(json);
      await editor.blur();
      await scope.getByRole('button', { name: 'Save scope', exact: true }).click();
      // The server's message (it names the table and the path), not the generic catalog title.
      await expect(scope.getByTestId('scope-error')).toContainText(/\S/);
      await expect(scope.getByTestId('scope-error')).not.toHaveText("This row scope can't be applied");
      await expect(scope.getByRole('textbox')).toHaveValue(/substr/);
      await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
      const dto = await api.get<TableAccessDTO>(`/v1/tables/${f.table.id}/access`);
      expect(dto.grants.find((g) => g.roleKey === f.clerk)?.scopes.edit ?? null).toBeNull();
    } finally {
      await cleanup(api, raw);
    }
  });

  // carol's role change is a fixture: set up before, restored after (whatever happens in between).
  test('a non-admin manage_access holder editing a role they hold sees the cell revert', async ({ page }) => {
    await requireEndpoints(CAROL);
    const api = await platformAs('alice');
    const raw = newFixture();
    let carolId: string | undefined;
    let carolRoles: string[] = [];
    try {
      const f = await fixture(api, raw);
      const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
      const carol = members.find((m) => m.email === emailFor('carol'));
      expect(carol, 'carol exists in the seed').toBeTruthy();
      expect(carol!.role, 'carol starts as a plain member').toBe('member');
      const mgr = uniqueKey('e2e_mgr', 41);
      raw.roles.push(mgr);
      await api.put(`/v1/workspaces/${WS}/roles/${mgr}`, { name: mgr, description: null, permissions: ['manage_access'] });
      carolId = carol!.userId; // set first: a patch that fails half way is still undone
      carolRoles = carol!.roleKeys;
      await api.patch(`/v1/workspaces/${WS}/members/${carolId}`, { roleKeys: [mgr] });
      await api.put(`/v1/tables/${f.table.id}/access/${mgr}`, { actions: ['view'], scopes: {} });

      await openAccess(page, 'carol', f.table.id);
      const cell = page.getByRole('checkbox', { name: `${mgr} delete`, exact: true });
      await expect(cell).not.toBeChecked();
      await cell.click();
      // The server's message: the caller holds that role.
      await expect(page.getByText(`You can't change access for "${mgr}": you hold that role.`, { exact: true })).toBeVisible();
      await expect(cell).not.toBeChecked();
      const dto = await api.get<TableAccessDTO>(`/v1/tables/${f.table.id}/access`);
      expect(dto.grants.find((g) => g.roleKey === mgr)?.actions).toEqual(['view']);
    } finally {
      try {
        if (carolId) await api.patch(`/v1/workspaces/${WS}/members/${carolId}`, { roleKeys: carolRoles });
      } finally {
        await cleanup(api, raw);
      }
    }
  });
});
