import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, setDraft } from '../../support/rules-console';

// UI-B16: under "First match" the row order is the logic, so rows move up and down without dragging.

test.describe('[builder-ui] decision table rows reorder @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('Move up / Move down swap rows, the ends are disabled, and the first-match hint shows', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('move_band');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Move band ${key.slice(-6)}`, kind: 'decision_table' });
    await setDraft(page, api, ruleId, { ...definitionOf('balance_band'), tests: [] });
    await expect(page.getByTestId('rule-table-grid')).toBeVisible();

    await expect(page.getByTestId('rule-table-order-hint')).toContainText('rows are checked top to bottom');
    await expect(page.getByTestId('rule-table-up-0')).toBeDisabled();
    const a = await page.getByTestId('rule-table-cell-0-0').inputValue();
    const b = await page.getByTestId('rule-table-cell-1-0').inputValue();
    expect(a).not.toBe(b);

    const outA = await page.getByTestId('rule-table-out-0-0').inputValue();
    const outB = await page.getByTestId('rule-table-out-1-0').inputValue();
    // unparsed text in an untouched row survives a move elsewhere
    await page.getByTestId('rule-table-cell-2-0').fill('>=');
    await page.getByTestId('rule-table-down-0').click();
    await expect(page.getByTestId('rule-table-cell-2-0')).toHaveValue('>=');
    await expect(page.getByTestId('rule-table-out-0-0')).toHaveValue(outB);
    await expect(page.getByTestId('rule-table-out-1-0')).toHaveValue(outA);
    await expect(page.getByTestId('rule-table-down-1')).toBeFocused();
    await expect(page.getByTestId('rule-table-cell-0-0')).toHaveValue(b);
    await expect(page.getByTestId('rule-table-cell-1-0')).toHaveValue(a);
    await page.getByTestId('rule-table-up-1').click();
    await expect(page.getByTestId('rule-table-cell-0-0')).toHaveValue(a);
    await expect(page.getByTestId('rule-table-cell-1-0')).toHaveValue(b);

    const last = (await page.locator('[data-testid^="rule-table-down-"]').count()) - 1;
    await expect(page.getByTestId(`rule-table-down-${last}`)).toBeDisabled();

    await page.getByTestId('rule-table-hit-policy').click();
    await page.getByRole('option', { name: 'Collect all matches' }).click();
    await expect(page.getByTestId('rule-table-order-hint')).toBeHidden();
  });
});
