import type { Page } from '@playwright/test';

/** Choose an option in a design-system (Radix) Select by its accessible name and the option's text. */
export const pickOption = async (page: Page, name: string, option: string | RegExp) => {
  await page.getByRole('combobox', { name, exact: true }).click();
  await page.getByRole('option', { name: option, exact: typeof option === 'string' }).click();
};
