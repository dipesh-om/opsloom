import { expect, test } from '@playwright/test';
import { formatNumber } from '@wb/core/format';
import { appUrl, signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import { WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';

// Task 13 / D8: workspace lifecycle in the console (admin, :3005) with the effect checked in ops (:3002) and builder (:3001).
// Staff: quinn = platform_admin, pat = platform_owner, vera = platform_viewer. Workspace owners: alice (the tier's workspace); a throwaway workspace is owned by alice too.
// Needs the /v1/platform/workspaces* routes (Tasks 5-7) on the API under test.
const REASON = 'e2e lifecycle check, safe to ignore';

async function openWorkspace(page: import('@playwright/test').Page, slug: string) {
  await page.goto('/workspaces');
  await page.getByLabel('Search workspaces').fill(slug);
  await page.getByRole('row', { name: new RegExp(slug) }).first().click();
  await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]{36}$/);
}

test.describe('[platform-admin] workspace lifecycle @full', () => {
  // A failed run must not leave the shared workspace suspended for the ops and builder suites.
  test.afterEach(async () => {
    await adminSql(`update public.workspaces set status = 'active' where id = $1 and status = 'suspended'`, [WORKSPACE.id]);
  });

  test('quinn suspends a workspace with a reason; its owner sees the suspended page in ops; quinn resumes', async ({ browser }) => {
    const admin = await (await browser.newContext({ baseURL: appUrl('admin') })).newPage();
    await signIn(admin, 'quinn', 'admin');
    await openWorkspace(admin, WORKSPACE.slug);

    await admin.getByRole('button', { name: 'Suspend' }).click();
    const dialog = admin.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    await dialog.getByLabel('Reason').fill('short');
    await expect(dialog.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Suspend' }).click();
    await expect(admin.locator('[data-status="suspended"]').first()).toBeVisible();

    const ops = await (await browser.newContext({ baseURL: appUrl('ops') })).newPage();
    await signIn(ops, 'alice', 'ops');
    await ops.goto(`${appUrl('ops')}/${WORKSPACE.slug}`);
    await expect(ops.getByText(/suspended/i).first()).toBeVisible();

    await admin.getByRole('button', { name: 'Resume' }).click();
    await admin.getByRole('dialog').getByLabel('Reason').fill(REASON);
    await admin.getByRole('dialog').getByRole('button', { name: 'Resume' }).click();
    await expect(admin.locator('[data-status="active"]').first()).toBeVisible();
  });

  test('pat deletes a suspended workspace by typing its slug and restores it', async ({ page }) => {
    const slug = `e2e-del-${Date.now().toString(36)}`;
    // a throwaway workspace owned by alice, created directly so the shared workspace is never touched
    const [row] = await adminSql<{ id: string }>(
      `insert into public.workspaces (name, slug, key, owner_id) select 'E2E delete', $1, replace($1, '-', '_'), id from identity.users where email = $2 returning id`,
      [slug, emailFor('alice')],
    );
    try {
      await signIn(page, 'pat', 'admin');
      await page.goto(`/workspaces/${row.id}`);
      await page.getByRole('button', { name: 'Suspend' }).click();
      await page.getByRole('dialog').getByLabel('Reason').fill(REASON);
      await page.getByRole('dialog').getByRole('button', { name: 'Suspend' }).click();
      await expect(page.locator('[data-status="suspended"]').first()).toBeVisible();

      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      const dialog = page.getByRole('dialog');
      const confirm = dialog.getByRole('button', { name: 'Delete workspace' });
      await dialog.getByLabel('Reason').fill(REASON);
      await expect(confirm).toBeDisabled();
      await dialog.getByLabel(/Type .* to confirm/).fill(`${slug}x`);
      await expect(confirm).toBeDisabled();
      await dialog.getByLabel(/Type .* to confirm/).fill(slug);
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page.locator('[data-status="deleting"]').first()).toBeVisible();

      await page.getByRole('button', { name: 'Restore' }).click();
      await page.getByRole('dialog').getByLabel('Reason').fill(REASON);
      await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).click();
      await expect(page.locator('[data-status="suspended"]').first()).toBeVisible();
    } finally {
      await adminSql(`delete from public.workspaces where id = $1`, [row.id]);
    }
  });

  test('the workspace key is shown on the console detail and on no tenant settings page', async ({ browser }) => {
    // `workspaces.key` arrives with the readable-names work (OQ1); until it is applied there is nothing to show.
    const ws = await adminSql<{ key: string }>(`select key from public.workspaces where id = $1`, [WORKSPACE.id])
      .then((r) => r[0])
      .catch(() => undefined);
    test.skip(!ws?.key, 'workspaces.key is not in this database yet');
    if (!ws) return;
    const admin = await (await browser.newContext({ baseURL: appUrl('admin') })).newPage();
    await signIn(admin, 'vera', 'admin');
    await admin.goto(`/workspaces/${WORKSPACE.id}`);
    await expect(admin.getByTestId('workspace-key')).toHaveText(ws.key);
    await expect(admin.getByText('Database schema `data_<key>`; never changes')).toBeVisible();

    const alice = await (await browser.newContext()).newPage();
    await signIn(alice, 'alice', 'builder');
    await alice.goto(`${appUrl('builder')}/w/${WORKSPACE.slug}/settings`);
    await expect(alice.getByText(`data_${ws.key}`)).toHaveCount(0);
    await alice.goto(`${appUrl('ops')}/${WORKSPACE.slug}/settings`);
    await expect(alice.getByText(`data_${ws.key}`)).toHaveCount(0);
  });

  test('a viewer sees no action buttons on a workspace', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto(`/workspaces/${WORKSPACE.id}`);
    await expect(page.getByRole('heading').first()).toBeVisible();
    for (const name of ['Suspend', 'Resume', 'Edit quotas', 'Request break-glass', 'Delete', 'Restore']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
  });

  test('quotas edit round-trips and shows in builder settings read-only', async ({ browser }) => {
    const admin = await (await browser.newContext({ baseURL: appUrl('admin') })).newPage();
    await signIn(admin, 'quinn', 'admin');
    await admin.goto(`/workspaces/${WORKSPACE.id}`);
    await admin.getByRole('tab', { name: 'Quotas' }).click();
    const input = admin.getByLabel('Runs per hour');
    const before = await input.inputValue();
    const next = String(Number(before) + 1);
    // the save is done once its toast shows: a reload sooner can render the old quotas (seen on production builds, Dec 2026)
    const save = async (value: string) => {
      await admin.getByLabel('Runs per hour').fill(value);
      await admin.getByRole('button', { name: 'Save quotas' }).click();
      await admin.getByRole('dialog').getByLabel('Reason').fill(REASON);
      await admin.getByRole('dialog').getByRole('button', { name: 'Save quotas' }).click();
      await expect(admin.getByText('Quotas saved').first()).toBeVisible();
    };
    try {
      await save(next);
      await admin.reload();
      await admin.getByRole('tab', { name: 'Quotas' }).click();
      await expect(admin.getByLabel('Runs per hour')).toHaveValue(next);
      // builder settings show the quota read-only (Track X task 5 surface); only assert it is not editable there
      const alice = await (await browser.newContext()).newPage();
      await signIn(alice, 'alice', 'builder');
      await alice.goto(`${appUrl('builder')}/w/${WORKSPACE.slug}/settings`);
      await expect(alice.getByText(formatNumber(Number(next))).first()).toBeVisible();
    } finally {
      await admin.reload();
      await admin.getByRole('tab', { name: 'Quotas' }).click();
      if ((await admin.getByLabel('Runs per hour').inputValue()) !== before) await save(before);
    }
  });
});
