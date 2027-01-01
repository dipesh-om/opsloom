import { expect, test } from '@playwright/test';
import type { ColumnDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db.ts';
import {
  cleanup, createRule, daysAgo, definitionOf, expectTryNumber, explainRow, makeModule, makeTable, newMade, publishFrom,
  rowValue, runTestsAllPass, setDraft, setFourEyes, today,
} from '../../support/rules-console';

// Spec §12.6 scenarios 1 and 2 (the travel allowance): v1 (15 base km, ₹5 a km) from 2026-01-01, a calculated column,
// a saved row of 185 km → ₹1,000; then v2 (20 base km) effective today: today's rows → ₹1,025 with a history entry,
// older rows unchanged, Explain opens. The rule is built through the console from Track T's travel_allowance JSON.
// The column and rows are set up through the API: the column calc settings screen is Track F Task 59 (not on v3 yet).

test.describe('[rules] travel allowance versions (spec 12.6 scenarios 1 and 2) @core', () => {
  const made = newMade();
  let restoreFourEyes = false;

  test.afterAll(async () => {
    const api = await platformAs('alice');
    await setFourEyes(api, restoreFourEyes);
    await cleanup(api, made);
  });

  test('v1 gives 185 km = 1,000; v2 effective today recomputes today only, with history and Explain', async ({ page }) => {
    test.setTimeout(240_000);
    const api = await platformAs('alice');
    restoreFourEyes = await setFourEyes(api, false); // alice builds and publishes alone here
    const key = uniqueKey('travel_allowance');

    // --- scenario 1: create, test, publish v1 from 2026-01-01 ---
    await signIn(page, 'alice', 'builder');
    const def = definitionOf('travel_allowance'); // base_km_per_day 15, rate_per_km 5, one test "185 km" = 1000
    const ruleId = await createRule(page, api, made, { key, name: `Travel allowance ${key.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, ruleId, def);
    await expectTryNumber(page, { visit_km: 185 }, 1000);
    await page.getByTestId('rule-test-save').click(); // "Save as test" from the try just run
    await runTestsAllPass(page, 2);
    await publishFrom(page, '2026-01-01');
    await expect(page.getByTestId('rule-version')).toHaveCount(1);

    // the calculated column and the rows (API set-up), then the saved row of 185 km
    await makeModule(api, made, 'fuel');
    const table = await makeTable(api, made, 'Fuel trips');
    for (const c of [
      { key: 'visit_km', label: 'Online km', type: 'number' },
      { key: 'day', label: 'Day', type: 'date' },
    ]) await api.post<ColumnDTO>(`/v1/tables/${table.id}/columns`, c);
    await api.post(`/v1/tables/${table.id}/columns`, {
      key: 'travel_amount', label: 'Allowed fuel', type: 'currency',
      calc: { rule: key, pin: null, inputs: { visit_km: { column: 'visit_km' } }, asOf: { column: 'day' } },
    });
    const withCols = await api.get<TableDTO>(`/v1/tables/${table.id}`);
    expect(withCols.columns.find((c) => c.key === 'travel_amount')?.calcStatus).toBe('ready');
    const make = async (day: string) =>
      (await api.post<{ id: string }>(`/v1/tables/${table.id}/rows`, { values: { visit_km: 185, day } })).id;
    const older = await make(daysAgo(40));
    const current = await make(today());
    expect(await rowValue(api, table.id, older, 'travel_amount')).toBe(1000);
    expect(await rowValue(api, table.id, current, 'travel_amount')).toBe(1000);

    // --- scenario 2: v2 with 20 base km effective today ---
    const v2 = definitionOf('travel_allowance');
    (v2.params.base_km_per_day as { value: number }).value = 20;
    v2.tests = (v2.tests as { input: { visit_km: number } }[]).map((t) => (t.input.visit_km === 185 ? { ...t, expect: 1025 } : t)); // the draft's own test follows the new parameter, or publish is blocked
    await setDraft(page, api, ruleId, v2);
    await expectTryNumber(page, { visit_km: 185 }, 1025);
    await publishFrom(page, today());
    await expect(page.getByTestId('rule-version')).toHaveCount(2);

    // today's row recomputes to ₹1,025 (a background job); the older row is untouched
    await expect.poll(() => rowValue(api, table.id, current, 'travel_amount'), { timeout: 90_000 }).toBe(1025);
    expect(await rowValue(api, table.id, older, 'travel_amount')).toBe(1000);
    const history = (rowId: string) =>
      adminSql<{ origin: string; rule_ref: { key: string; versionNo: number } | null }>(
        `select origin, rule_ref from public.row_history where row_id = $1::uuid and origin = 'recompute' order by created_at`,
        [rowId],
      );
    const entries = await history(current);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.rule_ref).toEqual({ key, versionNo: 2 });
    expect(await history(older)).toHaveLength(0);

    // Explain opens: the stored value matches a fresh run, and it names 1,025
    await explainRow(page, withCols, 'travel_amount', current);
    await expect(page.getByTestId('rule-explain-stored')).toHaveAttribute('data-matches', 'true');
    await expect(page.getByTestId('rule-explain-result')).toContainText(/1,?025/);
  });
});
