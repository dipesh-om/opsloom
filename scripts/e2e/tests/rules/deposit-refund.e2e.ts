import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, numbersIn, runTestsAllPass, setDraft, tryRule } from '../../support/rules-console';

// `deposit_refund`: a decision table with an amount. Under 30 active days it refuses with a reason; after that it gives the
// deposit less the dues.

test.describe('[rules] Deposit refund @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('the refund rule refuses at 12 days and gives 3,300 at 45 days', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('deposit_refund');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Deposit refund ${key.slice(-6)}`, kind: 'decision_table' });
    await setDraft(page, api, ruleId, definitionOf('deposit_refund'));

    const no = await tryRule(page, { active_days: 12, deposit_paid: 4000, dues: 0 });
    expect(no).toMatch(/active < 30 days/);
    expect(no).toMatch(/false/i);
    const yes = await tryRule(page, { active_days: 45, deposit_paid: 4000, dues: 700 });
    expect(numbersIn(yes)).toContain(3300);
    expect(yes).toMatch(/true/i);
    await runTestsAllPass(page, 2);
  });
});
