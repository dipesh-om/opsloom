import { expect, test } from '@playwright/test';
import { PlatformHttpError } from '@wb/types';
import { appUrl, signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { cleanup, createRule, definitionOf, newMade, openRule, publishFrom, setDraft, setFourEyes, WS } from '../../support/rules-console';

// Spec §12.6 scenario 9: with settings.rules.publisherMustDiffer on, the last editor of the draft cannot publish and
// another publisher can. alice (owner) edits; bob (admin, holds every permission) publishes. Through the console the
// Publish button is disabled for the last editor (checklist item `four_eyes` failing); through the API the server
// refuses with 403 `four_eyes`.

test.describe('[rules] four-eyes publish (spec 12.6 scenario 9) @core', () => {
  const made = newMade();
  let before = false;
  test.afterAll(async () => {
    const api = await platformAs('alice');
    await setFourEyes(api, before);
    await cleanup(api, made);
  });

  test('the last editor is refused (403 four_eyes) and another publisher publishes v1', async ({ page, browser }) => {
    const alice = await platformAs('alice');
    before = await setFourEyes(alice, true);
    const key = uniqueKey('travel_allowance');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, alice, made, { key, name: `Four eyes ${key.slice(-6)}`, kind: 'expression' });
    await setDraft(page, alice, ruleId, definitionOf('travel_allowance'));

    // the console: the last editor cannot publish
    await openRule(page, ruleId);
    await page.getByTestId('rule-publish-panel').scrollIntoViewIfNeeded().catch(() => undefined);
    await expect(page.getByTestId('rule-ready-four_eyes')).toBeVisible();
    await expect(page.getByTestId('rule-publish')).toBeDisabled();

    // the API: the same refusal from the server, 403 and not 409
    const refused = await alice
      .post(`/v1/workspaces/${WS}/rules/${ruleId}/publish`, { effectiveFrom: '2026-01-01' })
      .then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(PlatformHttpError);
    expect({ status: (refused as PlatformHttpError).status, code: (refused as PlatformHttpError).code }).toEqual({ status: 403, code: 'four_eyes' });

    // another publisher (bob) publishes it as v1
    const ctx = await browser.newContext({ baseURL: appUrl('builder'), locale: 'en-US', timezoneId: 'Asia/Kolkata' });
    try {
      const bobPage = await ctx.newPage();
      await signIn(bobPage, 'bob', 'builder');
      await openRule(bobPage, ruleId);
      await publishFrom(bobPage, '2026-01-01');
      await expect(bobPage.getByTestId('rule-version')).toHaveCount(1);
    } finally {
      await ctx.close();
    }
    const detail = await alice.get<{ versions: { versionNo: number; status: string }[] }>(`/v1/workspaces/${WS}/rules/${ruleId}`);
    expect(detail.versions.map((v) => [v.versionNo, v.status])).toEqual([[1, 'published']]);
  });
});
