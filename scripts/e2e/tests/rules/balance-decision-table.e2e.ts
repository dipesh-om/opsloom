import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, runTestsAllPass, setDraft, tryRule, WS } from '../../support/rules-console';

// Spec §12.6 scenario 4: `balance_band` as a decision table. Without the catch-all the grid shows a gap warning
// (nothing matches below ₹2,000); adding the default row clears it, and the tests pass (2,400 yellow, 6,800 orange,
// 12,500 red, negative green).

test.describe('[rules] balance band decision table (spec 12.6 scenario 4) @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('a gap warning without the default row, green after adding it, tests pass', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('balance_band');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Balance band ${key.slice(-6)}`, kind: 'decision_table' });

    const def = definitionOf('balance_band');
    const body = def.body as { default?: unknown };
    delete body.default; // no catch-all
    // A saved test that falls in the gap turns the gap warning into the error `table_gap_tested` (no warning then), and
    // Track T's "negative is green" does; so this stage has no saved tests, and they come back with the default row.
    await setDraft(page, api, ruleId, { ...def, tests: [] });

    await expect(page.getByTestId('rule-table-grid')).toBeVisible();
    await expect(page.getByTestId('rule-table-hit-policy')).toBeVisible();
    await expect(page.getByTestId('rule-table-row-2')).toBeVisible();
    await expect(page.getByTestId('rule-table-gaps')).toBeVisible(); // the gap warning

    // fix it with a default row whose output is "green"
    await page.getByTestId('rule-table-toggle-default').click();
    await expect(page.getByTestId('rule-table-default-row')).toBeVisible();
    await page.getByTestId('rule-table-default-0').fill('"green"'); // an output cell is an expression: text is quoted
    await page.getByTestId('rule-table-default-0').blur();
    await expect(page.getByTestId('rule-table-gaps')).toHaveCount(0);
    await expect(page.getByTestId('rule-table-default-problems')).toHaveCount(0);

    // the saved draft is the one with the default row, and the cases give the §14.1 bands
    await expect
      .poll(async () => {
        const d = await api.get<{ draft: { body: { default?: unknown[] } } | null }>(`/v1/workspaces/${WS}/rules/${ruleId}`);
        return JSON.stringify(d.draft?.body.default);
      })
      .toBe(JSON.stringify(['green']));
    await setDraft(page, api, ruleId, { ...def, body: { ...body, default: ['green'] } }); // the saved tests, now that the table has no gap
    expect(await tryRule(page, { balance: 2400 })).toMatch(/yellow/);
    expect(await tryRule(page, { balance: 6800 })).toMatch(/orange/);
    expect(await tryRule(page, { balance: 12500 })).toMatch(/red/);
    expect(await tryRule(page, { balance: -500 })).toMatch(/green/);
    await runTestsAllPass(page, 4);
  });
});
