import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, runTestsAllPass, setDraft, tryRule } from '../../support/rules-console';

// Spec §12.6 scenario 7: `is_site_visit` and `business_day`. The console part runs today (02:30 IST on 11 Sep belongs to
// 10 Sep; a rental service uuid passes the filter). The Inflow sync with the filter and the `business_day` calculated
// column is Track E Task 53 (filters, transforms and the sync asOf), not on origin/v3 yet.

test.describe('[rules] Inflow business day (spec 12.6 scenario 7) @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('a 02:30 IST trip belongs to the previous day, and the rental filter accepts a rental service', async ({ page }) => {
    const api = await platformAs('alice');
    await signIn(page, 'alice', 'builder');

    const bd = uniqueKey('business_day');
    const bdId = await createRule(page, api, made, { key: bd, name: `Business day ${bd.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, bdId, definitionOf('business_day'));
    // 02:30 IST on 11 Sep 2026 = 2026-09-10T21:00:00Z
    const day = await tryRule(page, { at: '2026-09-10T21:00:00.000Z' }, '2026-09-11');
    expect(day).toMatch(/2026-09-10|Sep(tember)? 10, 2026|10 Sep(tember)? 2026|10\/09\/2026|9\/10\/2026/);
    await runTestsAllPass(page, 1);

    const rental = uniqueKey('is_site_visit');
    const rentalId = await createRule(page, api, made, { key: rental, name: `Rental trip ${rental.slice(-6)}`, kind: 'expression' });
    const def = definitionOf('is_site_visit');
    await setDraft(page, api, rentalId, def);
    const uuids = (def.params.visit_service_ids as { value: string[] }).value;
    expect(await tryRule(page, { service_uuid: uuids[0] })).toMatch(/true|yes/i);
    expect(await tryRule(page, { service_uuid: 'not-a-rental-service' })).toMatch(/false|no\b/i);
  });

  test.fixme(
    '[pending R step 4: E integration] an Inflow sync with the is_site_visit filter and a business_day calculated column lands a 02:30 trip on the previous day (spec 12.6 scenario 7, 7.2)',
    async () => {},
  );
});
