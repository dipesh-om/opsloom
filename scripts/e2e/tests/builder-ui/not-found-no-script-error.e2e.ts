import { test, expect } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { expectNoScriptTagError, expectDarkOnNotFound, expectNotFoundTitle, expectSavedDarkOnNotFound, expectThemeBeforeFirstPaint } from '../../support/no-script-tag-error';

// The "script tag" test runs against `next dev` only: the message exists only in development builds, so it is skipped when E2E_APP_MODE=prod
// (scripts/ui-audit/ci.sh). The other tests here hold in both modes.
test.describe('[builder-ui] not-found page @core', () => {
  test('a missing workspace page logs no "script tag" error in the console', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await expectNoScriptTagError(page, '/w/no-such-ws/settings', /could not be found/i);
  });

  test('dark mode and the Violet choice are on the signed-in landing page before first paint, on a load and a reload', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await expectThemeBeforeFirstPaint(page);
  });

  test('dark mode still applies on the not-found page', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await expectDarkOnNotFound(page, '/w/no-such-ws/settings');
  });

  test('a saved dark choice beats a light OS on the not-found page (end state only: it does not see the first frame)', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await expectSavedDarkOnNotFound(page, '/w/no-such-ws/settings');
  });

  test('with storage denied the page still loads without a page error, follows the OS scheme, and the toggle works', async ({ page }) => {
    // `window.localStorage` is a getter that throws when storage is denied (a browser setting, a sandboxed frame).
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('denied', 'SecurityError');
        },
      });
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.emulateMedia({ colorScheme: 'dark' });
    await signIn(page, 'alice', 'builder');
    const html = page.locator('html');
    await expect(html).toHaveClass(/\bdark\b/);
    await expect(page.getByText(/this page couldn.t load/i)).toHaveCount(0);
    await page.getByRole('button', { name: 'Toggle theme' }).first().click();
    await expect(html).not.toHaveClass(/\bdark\b/);
    expect(pageErrors).toEqual([]);
  });

  test('the tab title says "Page not found"', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    for (const path of ['/w/no-such-ws/settings', '/no-such-page', `/w/${WORKSPACE.slug}/no-such-page`]) await expectNotFoundTitle(page, path);
  });
});
