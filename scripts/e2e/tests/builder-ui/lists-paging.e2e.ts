import { expect, test, type Locator } from '@playwright/test';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;
const PAGE = 50;

/** Clicks Show more until everything is drawn; checks the first page, the footer text and the end state. */
async function pageThrough(rows: Locator, shown: Locator, more: Locator) {
  await expect(rows).toHaveCount(PAGE);
  // the total comes from the page itself: other specs share this workspace
  const total = Number(/of (\d+)$/.exec((await shown.textContent()) ?? '')?.[1]);
  expect(total).toBeGreaterThan(PAGE);
  await more.click();
  await expect(rows).toHaveCount(Math.min(total, PAGE * 2));
  while (await more.isEnabled()) {
    const n = await rows.count();
    await more.click();
    await expect.poll(() => rows.count()).toBeGreaterThan(n);
  }
  await expect(shown).toHaveText(/^Showing all \d+$/);
  await expect(more).toBeDisabled();
}

// UI-B35: the rules, functions and reports lists draw one page and add more on request.
test.describe('[builder-ui] lists paging @core', () => {
  test('rules list', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await platformAs('alice');
    for (let made = 0; made < PAGE + 5; made += 5) {
      await Promise.all(Array.from({ length: 5 }, () => api.post(`/v1/workspaces/${WS}/rules`, { key: uniqueKey('e2e_pg'), name: `Paging ${uniqueKey('p').slice(-6)}`, kind: 'expression' })));
    }
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/rules`);
    await pageThrough(page.getByTestId('rule-row'), page.getByTestId('rules-shown'), page.getByTestId('rules-more'));
  });

  test('functions list', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await platformAs('alice');
    for (let made = 0; made < PAGE + 5; made += 5) {
      await Promise.all(Array.from({ length: 5 }, () => api.post(`/v1/workspaces/${WS}/functions`, { key: uniqueKey('e2e_pg', 30), name: `Paging ${uniqueKey('p').slice(-6)}` })));
    }
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/functions`);
    await pageThrough(page.getByTestId('function-row'), page.getByTestId('functions-shown'), page.getByTestId('functions-more'));
  });

  // Reports need a built source table each, so the list is answered by a stub (the page itself is the real one); the builder calls it by workspace id, not slug.
  test('reports list', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.route('**/v1/workspaces/*/reports*', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const body = Array.from({ length: PAGE + 7 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        key: `pg_${i}`,
        name: `Paging report ${i}`,
        source: 'Orders',
        status: 'ready',
        lastRefreshAt: null,
        nextRefreshAt: null,
        rows: i,
      }));
      return route.fulfill({ json: body });
    });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/reports`);
    await pageThrough(page.getByTestId('report-row'), page.getByTestId('reports-shown'), page.getByTestId('reports-more'));
  });
});
