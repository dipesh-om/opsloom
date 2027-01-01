import { expect, test, type Locator } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// UI-AUDIT-RUNS-PHONE-ADJUSTMENT-LINKS-SMALLTARGET: the run links of Recent runs and My tasks are 24px targets (WCAG 2.5.8) and the
// rows do not grow for it (the box is 24px, the layout height stays a line of text: a negative margin).
const ws = WORKSPACE.slug;

test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

/** The link's box, and whether the row it sits in is as tall as it is without the link's padding and margin (i.e. the link costs the row nothing). */
async function probe(link: Locator, row: Locator) {
  await expect(link).toBeVisible();
  const box = (await link.boundingBox())!;
  const rowHeight = async () => (await row.boundingBox())!.height;
  const withLink = await rowHeight();
  await link.evaluate((el) => {
    (el as HTMLElement).dataset.was = el.getAttribute('style') ?? '';
    (el as HTMLElement).style.cssText += ';padding:0;margin:0;min-height:0';
  });
  const without = await rowHeight();
  return { height: box.height, grew: withLink - without };
}

test.describe('[ops-ui] run links are 24px targets that cost no row height @full', () => {
  for (const [width, height] of [[390, 844], [820, 1180], [1440, 900]] as const) {
    test(`Recent runs and My tasks at ${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const fx = await makeEveryTypeTable({ withWorkflow: true });
      const api = await apiAs('alice');
      await api.post(`/v1/tables/${fx.itemsId}/rows/${fx.rows['apple']}/runs/${fx.columns.status!.id}`, { input: {} });
      await page.setViewportSize({ width, height });
      await signIn(page, 'erin', 'ops');
      await page.goto(`/${ws}/runs`);
      const run = await probe(page.locator('[data-testid="run-item"] a').first(), page.locator('[data-testid="run-item"]').first());
      expect(run.height, 'Recent runs: the run link is a 24px target').toBeGreaterThanOrEqual(24);
      expect(Math.abs(run.grew), 'Recent runs: the link adds nothing to the row height').toBeLessThanOrEqual(1);
      await page.goto(`/${ws}/tasks`);
      const task = await probe(page.locator('[data-testid="task-item"] a').first(), page.locator('[data-testid="task-item"]').first());
      expect(task.height, 'My tasks: the task link is a 24px target').toBeGreaterThanOrEqual(24);
      expect(Math.abs(task.grew), 'My tasks: the link adds nothing to the row height').toBeLessThanOrEqual(1);
    });
  }
});
