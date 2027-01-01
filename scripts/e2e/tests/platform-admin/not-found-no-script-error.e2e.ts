import { test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { expectNoScriptTagError, expectDarkOnNotFound, expectNotFoundTitle, expectSavedDarkOnNotFound, expectThemeBeforeFirstPaint } from '../../support/no-script-tag-error';

// The "script tag" test runs against `next dev` only: the message exists only in development builds, so it is skipped when E2E_APP_MODE=prod
// (scripts/ui-audit/ci.sh). The other tests here hold in both modes.
// @full: the platform staff (pat) have no stand-in on the T1 core workspace.
test.describe('[platform-admin] not-found page @full', () => {
  test('a missing page logs no "script tag" error in the console', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await expectNoScriptTagError(page, '/no-such-page', /could not be found/i);
  });

  test('dark mode and the Violet choice are on the signed-in landing page before first paint, on a load and a reload', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await expectThemeBeforeFirstPaint(page);
  });

  test('dark mode still applies on the not-found page', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await expectDarkOnNotFound(page, '/no-such-page');
  });

  test('a saved dark choice beats a light OS on the not-found page (end state only: it does not see the first frame)', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await expectSavedDarkOnNotFound(page, '/no-such-page');
  });

  test('the tab title says "Page not found"', async ({ page }) => {
    await signIn(page, 'pat', 'admin');
    await expectNotFoundTitle(page, '/no-such-page');
  });
});
