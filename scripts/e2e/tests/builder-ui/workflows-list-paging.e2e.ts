import { expect, test } from '@playwright/test';
import type { WorkflowSummaryDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;
const PAGE = 50;

// UI-B35: a long workflows list draws one page and adds more on request.
test.describe('[builder-ui] workflows list paging @core', () => {
  test('draws 50 rows with a Show more that reveals the rest', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await platformAs('alice');
    const have = (await api.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${WS}/workflows`)).filter((w) => !w.archivedAt).length;
    for (let made = have; made < PAGE + 5; made += 5) {
      await Promise.all(Array.from({ length: Math.min(5, PAGE + 5 - made) }, () => api.post(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_pg'), name: `Paging ${uniqueKey('p').slice(-6)}` })));
    }
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    const rows = page.getByTestId('workflow-row');
    const shown = page.getByTestId('workflows-shown');
    const more = page.getByTestId('workflows-more');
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
  });
});
