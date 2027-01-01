import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import {
  cleanup, createRule, definitionOf, makeModule, makeTable, newMade, numbersIn, publishFrom, rowValue, runTestsAllPass,
  setDraft, setFourEyes, tryRule, today,
} from '../../support/rules-console';

// Spec §12.6 scenario 3: `invoice_due` as a term list (the 13 terms of §14.1); the settle.test.mjs fixture gives ₹4,550; the tip
// edited from ₹50 to ₹80 gives ₹4,520 in the console's preview and in the saved row of `amount_due`.

const FIXTURE = {
  paid_cash: 500, tip: 50, paid_online: 300, expenses: 400, labour: 6000, parts: 1000,
  received: 2500, call_out_fee: 500, extra_mileage: 150, late_fee: 300, storage_fee: 250, old_balance: 200,
  discount: 100,
};

test.describe('[rules] invoice_due term list (spec 12.6 scenario 3) @core', () => {
  const made = newMade();
  let restoreFourEyes = false;
  test.afterAll(async () => {
    const api = await platformAs('alice');
    await setFourEyes(api, restoreFourEyes);
    await cleanup(api, made);
  });

  test('tip 50 gives 4,550 and tip 80 gives 4,520, in the preview and in the saved row', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await platformAs('alice');
    restoreFourEyes = await setFourEyes(api, false);
    const key = uniqueKey('invoice_due');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `INVOICE_DUE ${key.slice(-6)}`, kind: 'term_list' });
    // A calculated column takes a number, so the rule declares the term list's shorthand output ("currency": its total)
    // instead of Track T's {total, lines}; the two tests then expect the total alone.
    const invoice_due = definitionOf('invoice_due');
    invoice_due.output = { ...invoice_due.output, type: 'currency' };
    invoice_due.tests = (invoice_due.tests ?? []).map((t) => ({ ...t, expect: (t.expect as { total: number }).total }));
    await setDraft(page, api, ruleId, invoice_due);

    // the term list editor shows the 13 lines of §14.1
    await expect(page.getByTestId('rule-term-lines')).toBeVisible();
    for (const i of [0, 12]) await expect(page.getByTestId(`rule-term-line-${i}`)).toBeVisible();
    await expect(page.getByTestId('rule-term-line-13')).toHaveCount(0);

    const preview50 = await tryRule(page, FIXTURE);
    expect(numbersIn(preview50), preview50).toContain(4550);
    const preview80 = await tryRule(page, { ...FIXTURE, tip: 80 });
    expect(numbersIn(preview80), preview80).toContain(4520);
    expect(numbersIn(preview80)).not.toContain(4550);

    await runTestsAllPass(page, 2); // Track T's two tests: the fixture and tip 80
    await publishFrom(page, '2026-01-01');

    // `amount_due` on a table; the row with tip 50, then edited to 80
    await makeModule(api, made, 'invoice_due');
    const table = await makeTable(api, made, 'Collections');
    for (const k of Object.keys(FIXTURE)) await api.post(`/v1/tables/${table.id}/columns`, { key: k, label: k, type: 'currency' });
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'day', label: 'Day', type: 'date' });
    await api.post(`/v1/tables/${table.id}/columns`, {
      key: 'amount_due', label: 'Need to collect', type: 'currency',
      calc: { rule: key, pin: null, inputs: Object.fromEntries(Object.keys(FIXTURE).map((k) => [k, { column: k }])), asOf: { column: 'day' } },
    });
    const row = (await api.post<{ id: string }>(`/v1/tables/${table.id}/rows`, { values: { ...FIXTURE, day: today() } })).id;
    expect(await rowValue(api, table.id, row, 'amount_due')).toBe(4550);
    const detail = await api.get<{ row: { version: number } }>(`/v1/tables/${table.id}/rows/${row}`);
    await api.patch(`/v1/tables/${table.id}/rows/${row}`, { expectedVersion: detail.row.version, values: { tip: 80 } });
    expect(await rowValue(api, table.id, row, 'amount_due')).toBe(4520);
  });
});
