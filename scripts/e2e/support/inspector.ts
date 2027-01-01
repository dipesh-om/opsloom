import { expect, type Page } from '@playwright/test';

/**
 * After a state or move is selected, the inspector opens by itself below 1280 (the selection lives in the URL, so it lands a moment after the click).
 * Wait for it; never click the opener after a selection: when the panel opens between the click's checks and the click, the opener is hidden and the panel's
 * own buttons sit where it was, so the click never lands and the test runs out of time.
 */
export async function inspectorAfterSelect(page: Page) {
  await expect(page.getByTestId('inspector')).toBeVisible();
}
