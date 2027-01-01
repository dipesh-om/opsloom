import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, expectTryNumber, newMade, runTestsAllPass, setDraft, tryRule } from '../../support/rules-console';

// Spec §12.6 scenario 8: `expense_allowance` and `expense_auto_approve`. The console part runs today (food ₹150 a trip
// × 3 = ₹450; auto-approve at ₹450, not at ₹600). The expense form (justification required over the allowance) is Track O
// Tasks 57 and 58 and the automatic transition is Track D Task 55; neither is on origin/v3 yet.

test.describe('[rules] expense form (spec 12.6 scenario 8) @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('the allowance is 450 for 3 food trips; auto-approve holds at 450 and waits at 600', async ({ page }) => {
    const api = await platformAs('alice');
    await signIn(page, 'alice', 'builder');

    const allowance = uniqueKey('expense_allowance');
    const aId = await createRule(page, api, made, { key: allowance, name: `Expense allowance ${allowance.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, aId, definitionOf('expense_allowance'));
    await expectTryNumber(page, { kind: 'food', trips: 3 }, 450);
    await runTestsAllPass(page, 1);

    const approve = uniqueKey('expense_auto_approve');
    const pId = await createRule(page, api, made, { key: approve, name: `Expense auto approve ${approve.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, pId, definitionOf('expense_auto_approve'));
    expect(await tryRule(page, { amount: 450 })).toMatch(/true|yes/i);
    expect(await tryRule(page, { amount: 600 })).toMatch(/false|no\b/i);
    await runTestsAllPass(page, 2);
  });

  test.fixme(
    '[pending R step 4: O integration] the expense form requires a justification over the allowance, and the automatic transition fires at 450 and waits at 600 (spec 12.6 scenario 8, 7.3, 7.4)',
    async () => {},
  );
});
