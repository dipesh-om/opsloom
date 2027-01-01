import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, setDraft } from '../../support/rules-console';

// UI-B17: a half-typed cell is not an error until the cell loses focus; the error is tied to its cell and announced politely.

test.describe('[builder-ui] decision table cell errors @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('the error appears on blur, is described by id, is a polite status, and clears when fixed', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('err_band');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Err band ${key.slice(-6)}`, kind: 'decision_table' });
    await setDraft(page, api, ruleId, { ...definitionOf('balance_band'), tests: [] });
    const cell = page.getByTestId('rule-table-cell-0-0');
    await expect(cell).toBeVisible();
    await cell.fill('>=');
    await expect(page.getByTestId('rule-table-grid').locator('[role="alert"]')).toHaveCount(0);
    await expect(page.getByTestId('rule-table-grid').locator('p[role="status"]')).toHaveCount(0);
    await expect(cell).toHaveAttribute('aria-invalid', 'false');
    await cell.blur();
    const msg = page.getByTestId('rule-table-grid').locator('p[role="status"]');
    await expect(msg).toHaveCount(1);
    await expect(cell).toHaveAttribute('aria-invalid', 'true');
    const id = await msg.getAttribute('id');
    expect(id).toBeTruthy();
    await expect(cell).toHaveAttribute('aria-describedby', id!);
    expect(await msg.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(12);
    await cell.fill('>= red');
    await expect(msg).toHaveCount(0);
    await expect(cell).not.toHaveAttribute('aria-describedby', /.+/);
    // Enter validates too, without leaving the cell, and fixing then leaving keeps it clean
    await cell.fill('>=');
    await cell.press('Enter');
    await expect(msg).toHaveCount(1);
    await cell.fill('>= orange');
    await cell.blur();
    await expect(msg).toHaveCount(0);
    await expect(cell).toHaveAttribute('aria-invalid', 'false');
  });
});
