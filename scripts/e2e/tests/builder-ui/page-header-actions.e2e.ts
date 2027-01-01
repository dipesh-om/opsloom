import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';

const BUILDER = () => envUrl('BUILDER_URL');

// UX-DS 1g: the page header's actions follow the toolbar's priority rule: the primary stays, lower priorities collapse into "More".
test.describe('[builder-ui] page header actions overflow @full', () => {
  test('Rules: both actions in the bar when wide; at 375 Compare moves into More and still works', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Hdr ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    const header = page.locator('[data-slot=page-header]');
    const shot = async (name: string, width: number) => {
      const dir = process.env.WB_SHOTS_DIR;
      if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      await header.screenshot({ path: path.join(dir, `${name}-${width}.png`) });
    };

    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/rules`);
      await expect(page.getByTestId('rule-create')).toBeVisible();
      await expect(page.getByTestId('rule-compare')).toBeVisible();
      await expect(header.getByTestId('toolbar-more')).toHaveCount(0);
      await shot('rules-header', width);
    }

    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${BUILDER()}/w/${ws.slug}/rules`);
    await expect(page.getByTestId('rule-create')).toBeVisible(); // the primary never collapses
    await expect(header.getByTestId('rule-compare')).toHaveCount(0);
    const more = header.getByRole('button', { name: 'More actions' });
    await expect(more).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no sideways page scroll').toBeLessThanOrEqual(0);
    const box = await header.boundingBox();
    expect(box?.height).toBe(48);
    await shot('rules-header', 375);
    await more.focus();
    await page.keyboard.press('Enter'); // reachable from the keyboard
    await page.getByRole('menuitem', { name: 'Compare column' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  // The actions box scrolls (overflow-x-auto), which clips anything outside it: the 3px focus ring must fit in its padding.
  test('focus rings of the header actions are not clipped, wide and narrow', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Ring ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    const header = page.locator('[data-slot=page-header]');
    const actions = header.locator('[data-slot=page-header-actions]');
    for (const [width, ids] of [[1440, ['rule-create', 'rule-compare']], [375, ['rule-create', 'toolbar-more']]] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/rules`);
      await expect(page.getByTestId('rule-create')).toBeVisible();
      for (const id of ids) {
        const target = header.getByTestId(id);
        await target.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab'); // keyboard focus, so :focus-visible applies
        await expect(target).toBeFocused();
        const [t, a] = [(await target.boundingBox())!, (await actions.boundingBox())!];
        const ring = 3;
        expect(t.y - ring, `${id} @${width} top`).toBeGreaterThanOrEqual(a.y);
        expect(t.y + t.height + ring, `${id} @${width} bottom`).toBeLessThanOrEqual(a.y + a.height);
        expect(t.x + t.width + ring, `${id} @${width} right`).toBeLessThanOrEqual(a.x + a.width);
        const dir = process.env.WB_SHOTS_DIR;
        if (dir) {
          fs.mkdirSync(dir, { recursive: true });
          await header.screenshot({ path: path.join(dir, `focus-${id}-${width}.png`) });
        }
      }
    }
  });
});
