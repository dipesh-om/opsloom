import { expect, test, type Page, type Route } from '@playwright/test';
import type { AttributeDefinitionDTO, MemberDTO, ModuleDTO, RoleDTO, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');

type Endpoint = [string, string];
const ROLES: Endpoint[] = [
  ['/v1/permissions', 'get'],
  ['/v1/workspaces/{ws}/roles', 'get'],
  ['/v1/workspaces/{ws}/roles/{key}', 'put'],
  ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
];
const IN_USE: Endpoint[] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}/workflows', 'post'],
  ['/v1/workflows/{id}', 'get'],
  ['/v1/workflow-versions/{id}', 'get'],
  ['/v1/workflow-versions/{id}/transitions', 'post'],
  ['/v1/transitions/{id}/access', 'put'],
  ['/v1/workflow-versions/{id}/publish', 'post'],
];
const ATTRIBUTES: Endpoint[] = [
  ['/v1/workspaces/{ws}/attributes', 'get'],
  ['/v1/workspaces/{ws}/attributes/{key}', 'put'],
  ['/v1/workspaces/{ws}/attributes/{key}', 'delete'],
  ['/v1/workspaces/{ws}/members', 'get'],
  ['/v1/workspaces/{ws}/members/{userId}', 'patch'],
];
const AUDIT: Endpoint[] = [['/v1/workspaces/{ws}/audit', 'get'], ['/v1/workspaces/{ws}/roles/{key}', 'put']];

/** Skips (before anything is created) when the server's OpenAPI document lacks an endpoint THIS test calls. */
async function requireStack(endpoints: Endpoint[]) {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = endpoints.filter(([p, method]) => !have.get(norm(p))?.[method]);
  test.skip(missing.length > 0, `Task 22 waits on the WorkspaceModule: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
}

const open = (page: Page, sub: string) => page.goto(`${BUILDER()}/w/${WS}/settings/${sub}`);
/** Best-effort cleanup through the API; a refusal (role still in use, module not empty) is not a test failure. */
const quietly = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch {
    /* left behind: the unique key keeps it out of the way */
  }
};
const role = async (api: Awaited<ReturnType<typeof platformAs>>, key: string) => (await api.get<RoleDTO[]>(`/v1/workspaces/${WS}/roles`)).find((r) => r.key === key);

/** A JSON answer for a cross-origin fetch (the platform is another origin than the builder), including the preflight. */
const fulfilJson = (route: Route, body: unknown, status: number) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': BUILDER(), 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' },
    body: JSON.stringify(body),
  });

test.describe('[builder-ui] settings: roles, attributes, audit @full', () => {
  test('create a role, toggle permissions in the matrix, a refused toggle reverts, delete', async ({ page }) => {
    await requireStack(ROLES);
    const api = await platformAs('alice');
    const key = uniqueKey('clerk', 41);
    // A name of its own: the in-use test below leaves its role behind, so a shared name matches every earlier run's too.
    const name = `E2E clerk ${uniqueKey('c').slice(-6)}`;
    await signIn(page, 'alice', 'builder');
    await open(page, 'roles');

    await page.getByRole('button', { name: 'New role', exact: true }).click();
    const dialog = page.getByTestId('role-dialog');
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByLabel('Key').fill(key);
    await dialog.getByRole('button', { name: 'Create role', exact: true }).click();
    await expect(page.getByTestId('role-column').and(page.locator(`[data-role="${key}"]`))).toBeVisible();
    expect(await role(api, key)).toMatchObject({ name, permissions: [], isSystem: false });

    // Owner and admin are full and locked.
    await expect(page.getByTestId('perm-owner-manage_forms')).toBeChecked();
    await expect(page.getByTestId('perm-owner-manage_forms')).toBeDisabled();
    await expect(page.getByTestId('perm-admin-manage_forms')).toBeDisabled();

    const forms = page.getByTestId(`perm-${key}-manage_forms`);
    const audit = page.getByTestId(`perm-${key}-view_audit`);
    await forms.click();
    await expect(forms).toBeChecked();
    await audit.click();
    await expect.poll(async () => (await role(api, key))?.permissions).toEqual(['manage_forms', 'view_audit']);
    await forms.click();
    await expect.poll(async () => (await role(api, key))?.permissions).toEqual(['view_audit']);
    await page.reload();
    await expect(page.getByTestId(`perm-${key}-manage_forms`)).not.toBeChecked();
    await expect(page.getByTestId(`perm-${key}-view_audit`)).toBeChecked();

    // A refused toggle reverts the cell and says why (the refusal is forced here: a real one needs a second admin tier).
    await page.route(`**/v1/workspaces/*/roles/${key}`, (r) =>
      r.request().method() === 'PUT' ? fulfilJson(r, { code: 'not_grantable', message: 'no', details: { missing: ['manage_access'] } }, 403) : r.request().method() === 'OPTIONS' ? fulfilJson(r, {}, 204) : r.fallback(),
    );
    await page.getByTestId(`perm-${key}-manage_access`).click();
    await expect(page.getByText("You can't grant access you don't hold: manage_access")).toBeVisible();
    await expect(page.getByTestId(`perm-${key}-manage_access`)).not.toBeChecked();
    await page.unroute(`**/v1/workspaces/*/roles/${key}`);

    await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete role', exact: true }).click();
    await expect(page.getByTestId('role-column').and(page.locator(`[data-role="${key}"]`))).toHaveCount(0);
    expect(await role(api, key)).toBeUndefined();
  });

  test('delete is refused while a published transition names the role', async ({ page }) => {
    await requireStack([...ROLES, ...IN_USE]);
    const api = await platformAs('alice');
    const key = uniqueKey('inuse', 41);
    const name = `E2E clerk ${uniqueKey('c').slice(-6)}`;
    await api.put(`/v1/workspaces/${WS}/roles/${key}`, { name, description: null, permissions: [] });
    await signIn(page, 'alice', 'builder');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E roles ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Role use' });
    const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
      workflowKey: uniqueKey('e2e_wf'),
      workflowName: 'Role use flow',
      statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' },
      startPolicy: 'manual',
      restartPolicy: 'never',
    });
    const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const draftId = workflow.versions.find((v) => v.status === 'draft')!.id;
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    const transition = await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, {
      key: 'submit',
      name: 'Submit',
      fromStateKey: graph.states.find((s) => s.kind === 'initial')!.key,
      toStateKey: graph.states.find((s) => s.kind === 'final')!.key,
    });
    await api.put(`/v1/transitions/${transition.id}/access`, { allowedRoles: [key], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
    await api.post(`/v1/workflow-versions/${draftId}/publish`);

    await open(page, 'roles');
    await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete role', exact: true }).click();
    await expect(page.getByText('A published workflow or a running run still uses this role in a transition.')).toBeVisible();
    expect(await role(api, key)).toBeDefined();
    await quietly(() => api.del(`/v1/workspaces/${WS}/roles/${key}`)); // refused while the published version names it
    await quietly(() => api.del(`/v1/modules/${mod.id}`)); // refused while it holds the table
  });

  test('the Inflow link opens the matrix on the permissions it names', async ({ page }) => {
    await requireStack(ROLES);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${WS}/settings/roles?permission=manage_inflow&permission=view_inflow_runs`);
    await expect(page.getByTestId('permission-row')).toHaveCount(2);
    await expect(page.getByTestId('permission-focus')).toContainText('Showing 2 permissions');
    await page.getByRole('button', { name: 'Show all' }).click();
    expect(await page.getByTestId('permission-row').count()).toBeGreaterThan(2);
  });

  test('define a select attribute and set it on a member', async ({ page }) => {
    await requireStack([...ATTRIBUTES]);
    const api = await platformAs('alice');
    const key = uniqueKey('region', 40);
    // A label of its own: a failed run leaves its attribute behind, and the member dialog lists every attribute.
    const label = `E2E region ${uniqueKey('r').slice(-6)}`;
    await signIn(page, 'alice', 'builder');
    await open(page, 'attributes');

    await page.getByRole('button', { name: 'New attribute', exact: true }).click();
    const dialog = page.getByTestId('attribute-dialog');
    await dialog.getByLabel('Label').fill(label);
    await dialog.getByLabel('Key').fill(key);
    await dialog.getByLabel('Type').click();
    await page.getByRole('option', { name: 'Single choice' }).click();
    // A select needs options.
    await expect(dialog.getByRole('button', { name: 'Create attribute', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Add option' }).click();
    await dialog.getByLabel('Option 1 label').fill('South');
    await dialog.getByLabel('Option 1 value').fill('south');
    await dialog.getByRole('button', { name: 'Create attribute', exact: true }).click();
    await expect(page.getByTestId('attribute-row').and(page.locator(`[data-key="${key}"]`))).toContainText(label);
    const defs = await api.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${WS}/attributes`);
    expect(defs.find((d) => d.key === key)).toMatchObject({ type: 'select', options: [{ value: 'south', label: 'South' }] });

    // Set it on a member through the members screen.
    const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
    const target = members.find((m) => m.role === 'member');
    test.skip(!target, 'the seeded workspace has no plain member to set the attribute on');
    await open(page, 'members');
    const row = page.getByTestId('member-row').filter({ hasText: target!.email });
    await row.getByRole('button', { name: /^Actions for/ }).click();
    await page.getByRole('menuitem', { name: /Edit roles/ }).click();
    const member = page.getByRole('dialog');
    await member.getByLabel(label, { exact: true }).click();
    await page.getByRole('option', { name: 'South' }).click();
    await member.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`)).find((m) => m.userId === target!.userId)?.attributes[key]).toBe('south');

    // A value stored on a member keeps the attribute: the delete is refused and the row stays.
    await open(page, 'attributes');
    const row_ = page.getByTestId('attribute-row').and(page.locator(`[data-key="${key}"]`));
    const deleteIt = async () => {
      await page.getByRole('button', { name: `Actions for ${label}`, exact: true }).click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete attribute', exact: true }).click();
    };
    await deleteIt();
    await expect(page.getByText(/This attribute is still in use/)).toBeVisible();
    await expect(row_).toHaveCount(1);
    // With the value cleared (`attributes` replaces the stored object), it goes.
    const held = (await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`)).find((m) => m.userId === target!.userId)!.attributes;
    const rest = Object.fromEntries(Object.entries(held).filter(([k]) => k !== key));
    await api.patch(`/v1/workspaces/${WS}/members/${target!.userId}`, { attributes: rest });
    await deleteIt();
    await expect(row_).toHaveCount(0);
  });

  test('the audit log lists a role change made through the matrix and filters by action, actor and target', async ({ page }) => {
    await requireStack([...ROLES, ...AUDIT, ['/v1/workspaces/{ws}/members', 'get']]);
    const alice = await platformAs('alice');
    const key = uniqueKey('audited', 41);
    await alice.put(`/v1/workspaces/${WS}/roles/${key}`, { name: 'Audited', description: null, permissions: [] });
    try {
      const members = await alice.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
      const aliceMember = members.find((m) => m.email === emailFor('alice'))!;
      const other = members.find((m) => m.userId !== aliceMember.userId);

      // The change under test is made through the UI, not the API.
      await signIn(page, 'alice', 'builder');
      await open(page, 'roles');
      await page.getByTestId(`perm-${key}-view_audit`).click();
      await expect.poll(async () => (await role(alice, key))?.permissions).toEqual(['view_audit']);

      await open(page, 'audit');
      await page.getByLabel('Filter by target').fill(key);
      await page.getByLabel('Filter by target').press('Enter');
      await page.getByLabel('Filter by action').click();
      await page.getByRole('option', { name: 'role.upsert', exact: true }).click();
      // The API-made create and the UI-made toggle: newest first, and the newest carries the new permissions.
      const rows = page.getByTestId('audit-row');
      await expect(rows).toHaveCount(2);
      await expect(rows.first()).toHaveAttribute('data-action', 'role.upsert');
      await expect(rows.first()).toContainText('view_audit');
      await expect(rows.first().getByTestId('audit-actor')).toContainText(aliceMember.fullName || aliceMember.email);
      await expect(rows.first()).toContainText(key);

      // The actor filter: alice made both; another member made none.
      await page.getByLabel('Filter by actor').click();
      await page.getByRole('option', { name: aliceMember.fullName || aliceMember.email }).click();
      await expect(rows).toHaveCount(2);
      if (other) {
        await page.getByLabel('Filter by actor').click();
        await page.getByRole('option', { name: other.fullName || other.email }).click();
        await expect(rows).toHaveCount(0);
      }
    } finally {
      await quietly(() => alice.del(`/v1/workspaces/${WS}/roles/${key}`));
    }
  });

  test.describe('on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 800 } });

    test('the Edit member dialog does not scroll sideways with a very long e-mail', async ({ page }) => {
      await requireStack([...ATTRIBUTES]);
      await signIn(page, 'alice', 'builder');
      await open(page, 'members');
      // the first row is the caller's own and has no actions menu: take the first row that has one
      await page.getByRole('button', { name: /^Actions for/ }).first().click();
      await page.getByRole('menuitem', { name: /Edit roles/ }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('Edit member')).toBeVisible();
      // the e-mail line, much longer than any phone: it has to truncate, not widen the dialog
      await dialog.locator('[data-slot="dialog-description"] span.truncate').evaluate((el) => {
        el.textContent = `Bala Iyer · ${'very.long.address.'.repeat(8)}approver@sample-ops.example.test`;
      });
      const m = await dialog.evaluate((d) => ({ scrollW: d.scrollWidth, clientW: d.clientWidth }));
      expect(m.scrollW).toBe(m.clientW);
    });
  });
});
