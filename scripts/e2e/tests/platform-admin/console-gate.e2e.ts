import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';

// Task 12 / D8: the console is its own app (ADMIN_URL, project `admin`). Platform staff (pat, quinn, vera) are members
// of no workspace; everyone else gets /no-access from `GET /v1/platform/me` → `role: null`.
test.describe('[platform-admin] console gate @full', () => {
  test('a workspace owner without a platform role lands on /no-access', async ({ page }) => {
    await signIn(page, 'alice', 'admin');
    await page.goto('/');
    await expect(page).toHaveURL(/\/no-access$/);
  });

  test('pat sees the overview and every nav item', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await page.goto('/');
    await expect(page).not.toHaveURL(/\/no-access/);
    await expect(page.getByRole('navigation', { name: 'Console' }).getByRole('link')).toHaveCount(9);
  });
});
