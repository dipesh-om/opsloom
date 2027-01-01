import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { WORKSPACE, platformAs, uniqueKey } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP1-03: database roles in the console (admin app). quinn = platform_admin (manage_db_roles), vera = platform_viewer.
const REASON = 'e2e role drift check, safe to ignore';
const ROW = `dbrole-${WORKSPACE.slug}`;

/** The row list is keyset-paged; load more pages until the workspace's row shows. */
async function findRow(page: Page) {
  const row = page.getByTestId(ROW);
  // the first page must be on screen before "no Load more button" means "no more pages" (a slow first fetch looked like the end of the list)
  await expect(page.locator('[data-testid^="dbrole-"]').first()).toBeVisible();
  for (let i = 0; i < 20 && !(await row.isVisible()); i++) {
    const more = page.getByRole('button', { name: 'Load more' });
    if (!(await more.isVisible())) break;
    await more.click();
    await page.waitForTimeout(300);
  }
  await expect(row).toBeVisible();
  return row;
}

test.describe('[platform-admin] database roles @full', () => {
  test('a drifted role is shown, resync fixes it, and the actions are audited', async ({ page }) => {
    // a table of our own, so the role has something to lose a grant on
    const alice = await platformAs('alice');
    const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key: uniqueKey('e2e_m'), name: `E2E roles ${uniqueKey('m').slice(-6)}` });
    await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Roles drift' });
    const [t] = await adminSql<{ role: string; schema: string; rel: string }>(
      `select grantee as role, table_schema as schema, table_name as rel from information_schema.role_table_grants
       where grantee = private.db_role_name($1) and table_schema like 'data\\_%' and privilege_type = 'SELECT' limit 1`,
      [WORKSPACE.id],
    ).catch(() => []);
    expect(t, 'the new table has a SELECT grant for the workspace role').toBeTruthy();
    await adminSql(`revoke select on ${t!.schema}."${t!.rel}" from ${t!.role}`);
    try {
      await signIn(page, 'quinn', 'admin');
      await page.goto('/db-roles');
      let row = await findRow(page);
      await row.getByRole('button', { name: `Check ${WORKSPACE.slug}` }).click();
      let dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('button', { name: 'Check', exact: true })).toBeDisabled();
      await dialog.getByLabel('Reason').fill(REASON);
      await dialog.getByRole('button', { name: 'Check', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      row = await findRow(page);
      await expect(row.locator('[data-status]')).toHaveAttribute('data-status', 'drifted');

      // the unhealthy filter lists it, and Details names the table with its missing grant
      await page.getByLabel('Show').click();
      await page.getByRole('option', { name: /^Unhealthy/ }).click();
      row = await findRow(page);
      await row.getByRole('button', { name: `Details of ${WORKSPACE.slug}` }).click();
      dialog = page.getByRole('dialog');
      await expect(dialog.getByText(new RegExp(`Table not granted: .*${t!.rel}`))).toBeVisible();
      await expect(dialog.getByRole('cell', { name: 'No', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');

      await row.getByRole('button', { name: `Resync ${WORKSPACE.slug}` }).click();
      dialog = page.getByRole('dialog');
      await dialog.getByLabel('Reason').fill(REASON);
      await dialog.getByRole('button', { name: 'Resync', exact: true }).click();
      await expect(dialog).toHaveCount(0);

      await page.getByLabel('Show').click();
      await page.getByRole('option', { name: 'All', exact: true }).click();
      row = await findRow(page);
      await expect(row.locator('[data-status]')).toHaveAttribute('data-status', 'healthy');
      const grants = await adminSql<{ n: number }>(
        `select count(*)::int as n from information_schema.role_table_grants where grantee = $1 and table_name = $2 and privilege_type = 'SELECT'`,
        [t!.role, t!.rel],
      );
      expect(grants[0]!.n).toBe(1);
      const audit = await adminSql<{ action: string }>(
        `select action from public.platform_audit_log where workspace_id = $1 and reason = $2 order by created_at`,
        [WORKSPACE.id, REASON],
      );
      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['platform.db_roles.checked', 'platform.db_roles.resynced']));
    } finally {
      if (t) await adminSql(`grant select on ${t.schema}."${t.rel}" to ${t.role}`);
    }
  });

  test('the drifted-role signal link is a 24 px target on the overview and on System', async ({ page }) => {
    // the console's check and resync are done through the API (quinn's token is cached): only the measuring needs the browser, and the
    // sign-in is rate limited, so a repeat run must not spend a second one on cleanup; the sign-in may back off ~55 s after a 429
    test.setTimeout(120_000);
    const alice = await platformAs('alice');
    const quinn = await platformAs('quinn');
    const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key: uniqueKey('e2e_m'), name: `E2E roles ${uniqueKey('m').slice(-6)}` });
    const made = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Roles target' });
    // the grant of THIS table (not whichever table of the workspace comes first)
    const [t] = await adminSql<{ role: string; schema: string; rel: string }>(
      `select g.grantee as role, g.table_schema as schema, g.table_name as rel
         from information_schema.role_table_grants g join data_tables dt on dt.physical_name = g.table_name
        where dt.id = $2 and g.grantee = private.db_role_name($1) and g.table_schema like 'data\\_%' and g.privilege_type = 'SELECT'`,
      [WORKSPACE.id, made.id],
    ).catch(() => []);
    expect(t, 'the new table has a SELECT grant for the workspace role').toBeTruthy();
    await adminSql(`revoke select on ${t!.schema}."${t!.rel}" from ${t!.role}`);
    try {
      await quinn.post(`/v1/platform/db-roles/${WORKSPACE.id}/check`, { reason: REASON });
      await signIn(page, 'quinn', 'admin');
      for (const url of ['/', '/system']) {
        await page.goto(url);
        const link = page.getByRole('link', { name: /workspace\(s\) have a drifted or missing database role/ });
        await expect(link, `${url} shows the drift signal`).toBeVisible();
        const box = (await link.boundingBox())!;
        expect(box.height, `${url}: the signal link is at least 24 px tall`).toBeGreaterThanOrEqual(24);
      }
    } finally {
      // grant back, then resync so the stored status is not left drifted; a cleanup failure must not hide the assertion's error
      await adminSql(`grant select on ${t!.schema}."${t!.rel}" to ${t!.role}`);
      await quinn.post(`/v1/platform/db-roles/${WORKSPACE.id}/resync`, { reason: REASON }).catch((e) => console.warn('db-roles cleanup resync failed:', e));
    }
  });

  test('recreate asks for the role name before it can be sent', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await page.route('**/v1/platform/db-roles?**', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.items = body.items.slice(0, 1).map((r: Record<string, unknown>) => ({ ...r, status: 'missing_role', problems: [{ kind: 'role_missing', object: r.roleName, expected: 'exists', actual: 'missing' }] }));
      body.nextCursor = null;
      await route.fulfill({ response: res, json: body });
    });
    await page.goto('/db-roles');
    const row = page.locator('[data-testid^=dbrole-]').first();
    await expect(row.getByRole('button', { name: /^Resync / })).toHaveCount(0);
    const roleName = (await row.locator('td').nth(1).innerText()).trim();
    await row.getByRole('button', { name: /^Recreate role / }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Reason').fill(REASON);
    const go = dialog.getByRole('button', { name: 'Recreate role', exact: true });
    await expect(go).toBeDisabled();
    await dialog.getByLabel(`Type ${roleName} to confirm`).fill(roleName);
    await expect(go).toBeEnabled();
  });

  test('Check listed cannot be closed mid-run and stops at the first 403', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    let calls = 0;
    await page.route('**/v1/platform/db-roles/*/check', async (route) => {
      calls++;
      await new Promise((r) => setTimeout(r, 700));
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'missing_permission', message: 'no' } }) });
    });
    await page.goto('/db-roles');
    await expect(page.locator('[data-testid^=dbrole-]')).not.toHaveCount(0);
    expect(await page.locator('[data-testid^=dbrole-]').count()).toBeGreaterThan(1);
    await page.getByRole('button', { name: /^Check listed/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Check listed', exact: true }).click();
    await page.keyboard.press('Escape'); // mid-run: the dialog stays
    await expect(dialog).toBeVisible();
    await expect(page.getByText(/Stopped early: \d+ not checked/)).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(calls).toBe(1);
  });

  test('a viewer sees the roles but no action buttons', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/db-roles');
    await expect(page.getByRole('table', { name: 'Workspace database roles' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Details of / }).first()).toBeVisible();
    for (const name of [/^Check /, /^Resync /, /^Recreate /]) await expect(page.getByRole('button', { name })).toHaveCount(0);
  });

  test('375 / 1024 / 1440: no sideways scroll, axe clean, dialogs fit', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto('/db-roles');
      await expect(page.getByRole('table', { name: 'Workspace database roles' })).toBeVisible();
      const shot = async (label: string) => {
        await settled(page);
        await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
        const violations = await page.evaluate(async () => {
          const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
          const r = await axe.run({ include: [['main'], ['[role=dialog]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
          return r.violations.map((v) => v.id);
        });
        expect(violations, `${label} @${width}`).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} @${width} scrolls sideways`).toBeLessThanOrEqual(0);
        const dialogs = await page.locator('[role=dialog]').evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
        expect(dialogs.every((d) => d <= 0), `${label} @${width} dialog overflows`).toBe(true);
        const dir = process.env.WB_SHOTS_DIR;
        if (dir) {
          fs.mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
        }
      };
      await shot('db-roles-list');
      await page.getByRole('button', { name: /^Details of / }).first().click();
      await expect(page.getByRole('dialog').getByText('Grants are read live')).toBeVisible();
      await expect(page.getByRole('dialog').getByText('Loading…')).toHaveCount(0);
      await page.waitForTimeout(400);
      await shot('db-roles-detail');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: /^Check listed/ }).click();
      await expect(page.getByRole('dialog').getByLabel('Reason')).toBeVisible();
      await page.waitForTimeout(400); // the dialog fades in; axe must not sample a half-transparent overlay
      await shot('db-roles-check-all');
      await page.keyboard.press('Escape');
    }
  });
});
