import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, setDraft, tryRule } from '../../support/rules-console';

// Spec §12.6 scenario 5: `plan_matches_asset` as a conditions rule; a 2023 asset against plan PLAN-21 is
// blocked with the failing row named. The rule and the dry run in the console run today. Using it as a transition check
// and dry-running the transition is Track D Task 55 (the pipeline evaluation sites), not on origin/v3 yet.

const PLAN = { city: 'Delhi', business_type: 'daily_rental', make_model: 'Model A', fuel: 'cng', year_from: 2018, year_to: 2022 };
const asset = (year: number) => ({ city: 'Delhi', business_type: 'daily_rental', make_model: 'Model A', fuel: 'cng', year });

test.describe('[rules] plan check dry run (spec 12.6 scenario 5) @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('the rule blocks a 2023 asset against plan PLAN-21 and the trace names the failing condition', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('plan_matches_asset');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Plan PLAN-21 ${key.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, ruleId, definitionOf('plan_matches_asset'));

    const ok = await tryRule(page, { plan: PLAN, asset: asset(2021) });
    expect(ok).toMatch(/true|yes|pass/i);
    const blocked = await tryRule(page, { plan: PLAN, asset: asset(2023) });
    expect(blocked).toMatch(/false|no\b|block/i);
    // the failing condition (the year band) is named in the trace
    await expect(page.getByTestId('rule-trace')).toContainText(/year/i);
  });

  test.fixme(
    '[pending R step 4: D integration] a transition check using the rule blocks a 2023 asset against PLAN-21 in the transition dry run, naming the failing row (spec 12.6 scenario 5, 7.3)',
    async () => {},
  );
});
