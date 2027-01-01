import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, setDraft } from '../../support/rules-console';

// UI-B15: removing a decision-table row, input or output is one step with an Undo toast that restores the table.

test.describe('[builder-ui] decision table removals can be undone @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('a removed row, input and output come back with Undo; a changed table refuses it', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('undo_band');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Undo band ${key.slice(-6)}`, kind: 'decision_table' });
    await setDraft(page, api, ruleId, { ...definitionOf('balance_band'), tests: [] });
    await expect(page.getByTestId('rule-table-grid')).toBeVisible();

    const rows = page.locator('[data-testid^="rule-table-row-"]:not([data-testid*="problems"])');
    const n = await rows.count();
    expect(n).toBeGreaterThan(2);
    const first = await page.getByTestId('rule-table-cell-1-0').inputValue();

    await page.getByTestId('rule-table-remove-row-1').click();
    await expect(rows).toHaveCount(n - 1);
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Removed row 2' });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(rows).toHaveCount(n);
    await expect(page.getByTestId('rule-table-cell-1-0')).toHaveValue(first);

    // an input: its test goes with it, and comes back with the Undo
    await page.getByTestId('rule-table-add-input').click(); // a table keeps at least one input
    const inputs = page.locator('[data-testid^="rule-table-input-"]');
    const nIn = await inputs.count();
    const tests = await page.locator('[data-testid^="rule-table-cell-1-"]').count();
    expect(tests).toBe(nIn);
    await page.getByTestId('rule-table-grid').getByRole('button', { name: /^Remove input/ }).first().click();
    await expect(inputs).toHaveCount(nIn - 1);
    await page.locator('[data-sonner-toast]').filter({ hasText: /Removed input/ }).getByRole('button', { name: 'Undo' }).click();
    await expect(inputs).toHaveCount(nIn);
    await expect(page.locator('[data-testid^="rule-table-cell-1-"]')).toHaveCount(nIn);
    await expect(page.getByTestId('rule-table-cell-1-0')).toHaveValue(first);

    // an output (needs a second one): its row values go with it and come back
    await page.getByTestId('rule-table-add-output').click();
    const outs = page.locator('[data-testid^="rule-table-output-"]');
    await expect(outs).toHaveCount(2);
    const band = await page.getByTestId('rule-table-out-1-0').inputValue();
    await page.getByTestId('rule-table-grid').getByRole('button', { name: /^Remove output/ }).first().click();
    await expect(outs).toHaveCount(1);
    await page.locator('[data-sonner-toast]').filter({ hasText: /Removed output/ }).getByRole('button', { name: 'Undo' }).click();
    await expect(outs).toHaveCount(2);
    await expect(page.getByTestId('rule-table-out-1-0')).toHaveValue(band);

    // a table that changed since the removal refuses the Undo (nothing is lost)
    await page.getByTestId('rule-table-remove-row-0').click();
    const stale = page.locator('[data-sonner-toast]').filter({ hasText: 'Removed row 1' });
    await expect(stale).toBeVisible();
    await page.getByTestId('rule-table-add-row').click();
    await stale.getByRole('button', { name: 'Undo' }).click();
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: "Can't undo" })).toBeVisible();
    await expect(rows).toHaveCount(n); // removed one, added one
  });
});
