import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import { WORKSPACE } from '../../support/api';

// Task 14 / D8: break-glass in the console (admin, :3005). quinn = platform_admin. The ops and builder halves are
// added by Task 15. Needs the /v1/platform/access-grants routes (Task 9) on the API under test.
const REASON = 'e2e break-glass check, safe to ignore';

async function clearQuinnGrants() {
  await adminSql(
    `delete from public.platform_access_grants where workspace_id = $1 and user_id = (select id from identity.users where email = 'quinn@example.com')`,
    [WORKSPACE.id],
  );
}

async function requestGrant(page: import('@playwright/test').Page, minutes: string, hidden: boolean) {
  await page.goto(`/workspaces/${WORKSPACE.id}`);
  await page.getByRole('button', { name: 'Request break-glass' }).click();
  const dialog = page.getByRole('dialog');
  const submit = dialog.getByRole('button', { name: 'Request access' });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel('Reason').fill(REASON);
  await dialog.getByLabel(/Duration/).fill('10');
  await expect(submit).toBeDisabled(); // below 15 minutes
  await dialog.getByLabel(/Duration/).fill(minutes);
  await dialog.getByLabel(/Ticket/).fill('E2E-1');
  if (hidden) await dialog.getByLabel("Include hidden columns (needs the workspace owner's approval)").check();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toHaveCount(0);
}

test.describe('[platform-admin] break-glass (console) @full', () => {
  test.beforeEach(clearQuinnGrants);
  test.afterEach(clearQuinnGrants);

  test('quinn requests 30 minutes with a reason; the grant shows active with its expiry; revoke ends it', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await requestGrant(page, '30', false);

    await page.goto('/access-grants');
    const row = page.getByRole('row', { name: /quinn@example\.com/ }).first();
    await expect(row.locator('[data-grant-state="active"]')).toBeVisible();
    await expect(row).toContainText(/UTC/);

    await row.getByRole('button', { name: 'Revoke' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByRole('row', { name: /quinn@example\.com/ }).first().locator('[data-grant-state="revoked"]')).toBeVisible();
  });

  test('the grant dialog offers "Include hidden columns (needs the workspace owner\'s approval)"; the grants table shows the flag state', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await requestGrant(page, '15', true);

    await page.goto('/access-grants');
    const row = page.getByRole('row', { name: /quinn@example\.com/ }).first();
    await expect(row.locator('[data-hidden-state="pending"]')).toHaveText('Requested');
  });

  test('a viewer cannot request or revoke', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto(`/workspaces/${WORKSPACE.id}`);
    await expect(page.getByRole('button', { name: 'Request break-glass' })).toHaveCount(0);
    await page.goto('/access-grants');
    await expect(page.getByRole('button', { name: 'Revoke' })).toHaveCount(0);
  });
});
