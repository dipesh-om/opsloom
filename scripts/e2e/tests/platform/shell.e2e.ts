import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';

test.describe('[platform] app shells on v3 @core', () => {
  // The picker is skipped only for exactly one workspace: name the others if an earlier spec left carol in a second one.
  test.beforeEach(async () => {
    const mine = (await (await apiAs('carol')).get<{ slug: string }[]>('/v1/workspaces')).map((w) => w.slug);
    expect(mine, 'carol must be in exactly the seeded workspace, or the ops root shows the picker').toEqual([WORKSPACE.slug]);
  });

  // Carol and Alice are members of one workspace only, so the picker redirects straight into its shell, where the
  // workspace name shows in the sidebar switcher and the breadcrumb (hence `.first()`).
  test('carol signs in on ops and lands in the workspace shell (one workspace skips the picker)', async ({ page }) => {
    await signIn(page, 'carol', 'ops');
    await expect(page).toHaveURL(new RegExp(`/${WORKSPACE.slug}`));
    await expect(page.getByText(WORKSPACE.name).first()).toBeVisible();
    await expect(page.getByText('Globex Test')).toHaveCount(0);
  });

  test('one sign-in covers both apps (shared cookie on 127.0.0.1)', async ({ page }) => {
    await signIn(page, 'carol', 'builder');
    await page.goto(process.env.OPS_URL!);
    await expect(page).toHaveURL(new RegExp(`/${WORKSPACE.slug}`));
    await expect(page.getByText(WORKSPACE.name).first()).toBeVisible();
  });

  test('the public invite page renders without a session', async ({ page }) => {
    await page.goto(`${process.env.OPS_URL}/invite/does-not-exist`);
    await expect(page.locator('body')).toBeVisible();
    await expect(page).toHaveURL(/\/invite\/does-not-exist$/); // not bounced to /login
  });
});
