import { expect, test, type Page } from '@playwright/test';
import type { ExplainResult, ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
type Endpoint = [string, string];
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');

const NEEDED: Endpoint[] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}/rows', 'post'],
  ['/v1/tables/{id}/rows', 'get'],
  ['/v1/tables/{id}/explain', 'post'],
  ['/v1/workspaces/{ws}/roles/{key}', 'put'],
  ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
  ['/v1/tables/{id}/access/{roleKey}', 'put'],
  ['/v1/tables/{id}/column-access', 'put'],
];
/** Only for the record-action check: without them the fixture has no bound workflow and that check is skipped. */
const BINDING: Endpoint[] = [
  ['/v1/tables/{id}/workflows', 'post'],
  ['/v1/workflows/{id}', 'get'],
  ['/v1/workflow-versions/{id}', 'get'],
  ['/v1/workflow-versions/{id}/transitions', 'post'],
  ['/v1/transitions/{id}/access', 'put'],
  ['/v1/workflow-versions/{id}/publish', 'post'],
];

/** Skips (before anything is created) only when the server's OpenAPI document lacks an endpoint this suite calls. */
async function requireEndpoints() {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const lacks = ([path, method]: Endpoint) => !have.get(norm(path))?.[method];
  const missing = NEEDED.filter(lacks);
  test.skip(missing.length > 0, `Task 17 waits on ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')}: not on this server yet`);
  return !BINDING.some(lacks);
}

type Fixture = { mod?: ModuleDTO; table?: TableDTO; clerk: string; roles: string[] };

/** A module with a table (`amount`, `cost`, one row), a clerk role that views it, cost hidden and amount read for clerk. */
async function fixture(api: Api, f: Fixture, bind = false) {
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E viewas ${uniqueKey('m').slice(-6)}` });
  f.mod = mod;
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `ViewAs ${uniqueKey('t').slice(-6)}` });
  f.table = table;
  const amount = await api.post<{ id: string }>(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const cost = await api.post<{ id: string }>(`/v1/tables/${table.id}/columns`, { key: 'cost', label: 'Cost', type: 'number' });
  f.roles.push(f.clerk);
  await api.put(`/v1/workspaces/${WS}/roles/${f.clerk}`, { name: f.clerk, description: null, permissions: [] });
  await api.put(`/v1/tables/${table.id}/access/${f.clerk}`, { actions: ['view'], scopes: {} });
  await api.put(`/v1/tables/${table.id}/column-access`, [
    { columnId: cost.id, roleKey: f.clerk, level: 'hidden' },
    { columnId: amount.id, roleKey: f.clerk, level: 'read' },
  ]);
  await api.post(`/v1/tables/${table.id}/rows`, { values: { amount: 12, cost: 7 } });
  if (!bind) return { mod, table };
  // A bound workflow with one transition, so the record preview has an action to show.
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
    workflowKey: uniqueKey('e2e_wf'),
    workflowName: `Flow ${table.name}`,
    statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' },
    startPolicy: 'manual',
    restartPolicy: 'never',
  });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const draftId = workflow.versions.find((v) => v.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const submit = await api.post<{ id: string }>(`/v1/workflow-versions/${draftId}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  // The clerk may fire it, and the version is published: the server reads transitions only from the published version.
  await api.put(`/v1/transitions/${submit.id}/access`, { allowedRoles: [f.clerk], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
  await api.post(`/v1/workflow-versions/${draftId}/publish`);
  return { mod, table };
}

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

/** A cell of the previewed grid (the shared grid's `data-column` hook). */
const previewCell = (page: Page, key: string) => page.getByTestId('preview-rows').locator(`[role=row][data-row-id] [data-column="${key}"]`);

const open = async (page: Page, tableId: string, as: string) => {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${BUILDER()}/w/${WS}/tables/${tableId}?tab=access&as=${encodeURIComponent(as)}`);
};

test.describe('[builder-ui] view as @full', () => {
  test('previewing clerk hides hidden columns, shows read-only cells and explains why', async ({ page }) => {
    await requireEndpoints();
    const api = await platformAs('alice');
    const f: Fixture = { clerk: uniqueKey('e2e_clerk', 41), roles: [] };
    try {
      const { table } = await fixture(api, f);
      await open(page, table.id, `role:${f.clerk}`);
      await expect(page.getByTestId('view-as-banner')).toHaveText(`Previewing as role ${f.clerk} — read-only`);
      // The rows are the shared grid's, rendered with the subject's access: cost is absent, amount is locked.
      const amountHeader = page.getByTestId('preview-rows').getByRole('columnheader', { name: 'Amount' });
      await expect(amountHeader).toBeVisible();
      await expect(amountHeader.getByLabel('Read-only column')).toBeVisible();
      await expect(page.getByTestId('preview-rows').getByRole('columnheader', { name: 'Cost' })).toHaveCount(0);
      await expect(previewCell(page, 'amount')).toHaveAttribute('data-value', '12');
      await expect(previewCell(page, 'cost')).toHaveCount(0);

      // The popover shows the server's own reason.
      const explain = await api.post<ExplainResult>(`/v1/tables/${table.id}/explain`, { as: { roleKey: f.clerk } });
      const reason = explain.reasons.find((r) => r.subject === 'column' && r.key === 'cost');
      expect(reason?.because, 'the server explains the hidden column').toBeTruthy();
      await page.getByRole('button', { name: 'Why Cost is hidden', exact: true }).click();
      await expect(page.getByTestId('why-text')).toHaveText(reason!.because);
    } finally {
      await cleanup(api, f);
    }
  });

  // Needs P2 (row scopes by member attribute, e.g. erin's region) and a workflow with a transition condition.
  test.fixme('previewing member erin restricts rows to her region and disables approve outside it', async () => {
    // Blocked on: the P2 region attribute + scoped rows in the seed, and a bound workflow with `approve`.
  });

  test('the preview never writes', async ({ page }) => {
    const canBind = await requireEndpoints();
    const api = await platformAs('alice');
    const f: Fixture = { clerk: uniqueKey('e2e_clerk', 41), roles: [] };
    try {
      const { table } = await fixture(api, f, canBind);
      await signIn(page, 'alice', 'builder');
      // Everything set up (through the API client, not the page) before the listener starts.
      const writes: string[] = [];
      let explains = 0;
      page.on('request', (r) => {
        // Every origin, not only /v1/: the one allowed non-GET is the explain POST.
        if (r.method() === 'POST' && r.url().endsWith('/explain')) explains++;
        else if (r.method() !== 'GET' && r.method() !== 'OPTIONS') writes.push(`${r.method()} ${r.url()}`);
      });
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=access&as=${encodeURIComponent(`role:${f.clerk}`)}`);
      await expect(previewCell(page, 'amount')).toHaveAttribute('data-value', '12');
      const cell = previewCell(page, 'amount');
      await cell.click();
      await cell.dblclick();
      await page.keyboard.press('Enter');
      await page.keyboard.type('99');
      await page.keyboard.press('Enter');
      await cell.click(); // a read-only cell: the click opens the record preview
      await expect(page.getByTestId('record-preview')).toBeVisible();
      const buttons = await page.getByRole('button', { name: /^submit$/ }).all();
      expect(buttons.length, 'the bound workflow shows its action').toBe(canBind ? 1 : 0); // canBind: this server has the binding endpoints
      for (const b of buttons) await b.click({ force: true });
      if (canBind) await expect(page.getByTestId('record-action-state-submit')).toHaveText('Would be allowed');
      await expect(previewCell(page, 'amount')).toHaveAttribute('data-value', '12');
      expect(explains, 'the listener saw the preview\'s explain request').toBeGreaterThan(0);
      expect(writes).toEqual([]);
      const rows = await api.get<{ rows: { values: Record<string, unknown> }[] }>(`/v1/tables/${table.id}/rows`, {});
      expect(rows.rows[0]?.values.amount).toBe(12);
    } finally {
      await cleanup(api, f);
    }
  });
});
