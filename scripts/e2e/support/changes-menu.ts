import { expect, type Page } from '@playwright/test';

/** Adds a change of `kind` through the transition editor's one "Add a change" menu (the "What changes" step must be open). */
export async function addChange(page: Page, kind: 'function-transform' | 'rule-transform' | 'effect') {
  await page.getByRole('button', { name: 'Add a change' }).click();
  await page.getByRole('menuitem', { name: kind === 'function-transform' ? /^Transform \(a function\)/ : kind === 'rule-transform' ? /^Transform \(a rule\)/ : /^In-commit effect/ }).click();
  // the menu is modal: until it has closed the rest of the page is aria-hidden, so an axe run right after would see focusable content under aria-hidden
  await expect(page.getByRole('menu')).toHaveCount(0);
}
