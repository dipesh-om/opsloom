import { test, expect } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { expectNoScriptTagError, expectDarkOnNotFound, expectNotFoundTitle, expectSavedDarkOnNotFound, expectThemeBeforeFirstPaint } from '../../support/no-script-tag-error';

// The "script tag" test runs against `next dev` only: the message exists only in development builds, so it is skipped when E2E_APP_MODE=prod
// (scripts/ui-audit/ci.sh). The other tests here hold in both modes.
test.describe('[ops-ui] not-found page @core', () => {
  test('a missing workspace page logs no "script tag" error in the console', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await expectNoScriptTagError(page, '/w/no-such-ws/no-such-page', /not found|could not be found/i);
  });

  test('dark mode and the Violet choice are on the signed-in landing page before first paint, on a load and a reload', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await expectThemeBeforeFirstPaint(page);
  });

  test('dark mode still applies on the not-found page', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await expectDarkOnNotFound(page, '/w/no-such-ws/no-such-page');
  });

  test('a saved dark choice beats a light OS on the not-found page (end state only: it does not see the first frame)', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await expectSavedDarkOnNotFound(page, '/w/no-such-ws/no-such-page');
  });

  test('the tab title says "Page not found"', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    for (const path of ['/w/no-such-ws/no-such-page', '/no-such-ws', '/no-such-ws/tasks', `/${WORKSPACE.slug}/no-such-page`, '/login/no-such-page']) await expectNotFoundTitle(page, path);
  });

  test('an unknown workspace is not offered "My tasks" (that link is another not-found); a workspace of mine is', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto('/no-such-ws/no-such-page');
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Workspaces' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'My tasks' })).toHaveCount(0);
    await page.goto(`/${WORKSPACE.slug}/no-such-page`);
    await expect(page.getByRole('link', { name: 'My tasks' })).toHaveAttribute('href', `/${WORKSPACE.slug}/tasks`);
  });
});
