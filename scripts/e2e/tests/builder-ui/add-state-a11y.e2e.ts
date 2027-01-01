import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-ADD-STATE-A11Y: with the Add state dialog open (More actions > Add state) every button and link is at least 24 px (WCAG 2.5.8) and a link inside a block of
// text is told apart by more than colour (axe link-in-text-block). The page audit counts both on this dialog's page; this names the elements.
const WS = tenantFor(currentTier()).slug;
const DETECT = fs.readFileSync(path.join(__dirname, '../../../ui-audit/detect.js'), 'utf8');
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

test.describe('[builder-ui] Add state dialog accessibility @full', () => {
  test('every target is at least 24 px and a link in a text block is not told apart by colour only', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    // the workflow the page audit opens: the first one in the list (a seeded, bound workflow has more on its page than a new one)
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    const re = new RegExp(`^/w/${WS}/workflows/[^/]+$`);
    await expect.poll(async () => (await page.$$eval('a[href]', (as) => as.map((a) => (a as HTMLAnchorElement).pathname))).some((h) => re.test(h)), { timeout: 30_000 }).toBe(true);
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => (a as HTMLAnchorElement).pathname));
    await page.goto(`${process.env.BUILDER_URL}${[...new Set(hrefs)].filter((h) => re.test(h)).sort()[0]}`);
    await expect(page.locator('.react-flow').first()).toBeVisible();
    // the first workflow is a published, read-only one: its page is what the audit shows, a new draft of it is what can add a state
    const draft = page.getByRole('button', { name: 'New draft' });
    if (await draft.isVisible()) {
      await draft.click();
      await expect(page.getByText('This version is read-only')).toBeHidden({ timeout: 20_000 });
    }
    await page.locator('header button[aria-label="More actions"]:visible').first().click();
    await page.getByRole('menuitem', { name: 'Add state' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.waitForTimeout(800);
    const small = await page.evaluate(DETECT).then((r) => (r as { smallTargetEls: string[] }).smallTargetEls);
    const links = await page.evaluate(`${AXE};axe.run(document,{runOnly:{type:'rule',values:['link-in-text-block']}}).then(r=>r.violations.flatMap(v=>v.nodes.map(n=>n.target.join(' ')+' :: '+n.html.slice(0,140))))`);
    console.log('SMALL', JSON.stringify(small), 'LINKS', JSON.stringify(links));
    expect(small, 'targets under 24 px').toEqual([]);
    expect(links, 'links told apart by colour only').toEqual([]);
  });
});
