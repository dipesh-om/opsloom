import { expect, type Page } from '@playwright/test';

// The five lower sections of the record page (Workflows, Links to, Related records, Workflow runs, Change history) start closed on
// every page open. Open one by its title: the header is a button with aria-expanded.
export async function openSection(page: Page, title: string) {
  const header = page.getByRole('button', { name: title, exact: true });
  await expect(header).toBeVisible();
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
}
