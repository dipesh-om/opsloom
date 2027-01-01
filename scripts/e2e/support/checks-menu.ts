import type { Page } from '@playwright/test';

/** Adds a check of `kind` through the transition editor's one "Add a check" menu (the "What must be true" step must be open). */
export async function addCheck(page: Page, kind: 'rule' | 'function' | 'api') {
  await page.getByRole('button', { name: 'Add a check' }).click();
  await page.getByRole('menuitem', { name: kind === 'rule' ? /^Rule check/ : kind === 'function' ? /^Function check/ : /^API check/ }).click();
}
