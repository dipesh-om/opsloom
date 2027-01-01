import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from '../../support/auth';
import { settled } from '../../support/axe-shot';

// SP1-05: export of the platform audit log from /audit. quinn = platform_admin, vera = platform_viewer; both hold view_platform.

async function exportFile(page: Page, format: 'CSV' | 'JSON Lines'): Promise<string> {
  await page.getByRole('button', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export audit log' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Format' }).click();
  await page.getByRole('option', { name: format, exact: true }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^platform-audit-\d{8}-\d{8}\.(csv|jsonl)$/);
  const file = await download.path();
  await expect(dialog).toBeHidden();
  return fs.readFileSync(file, 'utf8');
}

test.describe('[platform-admin] audit export @full', () => {
  test('exports the filtered range, and the export shows up in the next one', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await page.goto('/audit');
    await page.getByLabel('Action prefix').fill('platform.audit.');
    await exportFile(page, 'CSV'); // writes platform.audit.exported
    const jsonl = await exportFile(page, 'JSON Lines');
    const rows = jsonl.trimEnd().split('\n').map((l) => JSON.parse(l) as { action: string; actorEmail: string | null });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => r.action.startsWith('platform.audit.'))).toBe(true);
    // the viewer shows the same entry: it does not refetch on its own, so narrowing the prefix asks for the log again
    await page.getByLabel('Action prefix').fill('platform.audit.exported');
    await expect(page.getByRole('grid', { name: 'Platform audit log' }).or(page.getByRole('table', { name: 'Platform audit log' })).getByText('platform.audit.exported').first()).toBeVisible();
  });

  test('the range is required and ordered; a viewer can export', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/audit');
    await page.getByRole('button', { name: 'Export' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export audit log' });
    await dialog.getByLabel('From (your local time)').fill('');
    await expect(dialog.getByRole('button', { name: 'Download' })).toBeDisabled();
    await dialog.getByLabel('From (your local time)').fill('2030-01-02T00:00');
    await dialog.getByLabel('To (your local time)').fill('2030-01-01T00:00');
    await expect(dialog.getByText('The start must not be after the end.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Download' })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect((await exportFile(page, 'CSV')).split('\r\n')[0]).toContain('id,createdAt');
  });

  test('375 / 1024 / 1440: dialog fits, no sideways scroll, axe clean', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto('/audit');
      await page.getByRole('button', { name: 'Export' }).click();
      const dialog = page.getByRole('dialog', { name: 'Export audit log' });
      await expect(dialog).toBeVisible();
      await settled(page);
      await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, `@${width}`).toEqual([]);
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      for (const btn of [dialog.getByRole('button', { name: 'Download' }), dialog.getByRole('button', { name: 'Cancel' })]) {
        expect((await btn.boundingBox())!.height, `@${width} target`).toBeGreaterThanOrEqual(width < 600 ? 44 : 28);
      }
      const dir = process.env.WB_SHOTS_DIR;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `audit-export-${width}.png`) });
      }
    }
  });

  // ADMIN-AUDIT-PLACEHOLDER-CUT: the filter placeholders fit their fields, at a laptop and at a phone width (an input clips a placeholder without a sign).
  for (const width of [1280, 390]) {
    test(`at ${width} px no audit filter placeholder is cut off`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await signIn(page, 'quinn', 'admin');
      await page.goto('/audit');
      const inputs = page.locator('main input[placeholder]');
      await expect(inputs.first()).toBeVisible();
      const cut = await inputs.evaluateAll((els) => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        return (els as HTMLInputElement[]).flatMap((el) => {
          const cs = getComputedStyle(el);
          ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          const need = ctx.measureText(el.placeholder).width;
          return need > room ? [`${el.placeholder}: needs ${Math.ceil(need)} px, has ${Math.floor(room)} px`] : [];
        });
      });
      expect(cut, 'placeholders wider than their field').toEqual([]);
    });
  }

  // ADMIN-AUDIT-FILTER-VISIBLE-LABELS: each filter has a short visible label above it, which stays when text is typed; at phone and tablet widths on touch nothing overlaps and the page does not scroll sideways.
  test.describe('visible filter labels', () => {
    test.use({ hasTouch: true });
    for (const width of [320, 390, 820]) {
      test(`at ${width} px touch the three filters show their label, apart and inside the page`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await signIn(page, 'quinn', 'admin');
        await page.goto('/audit');
        const boxes = [];
        for (const name of ['Action prefix', 'Actor', 'Workspace']) {
          const input = page.getByRole('textbox', { name, exact: true });
          await expect(input).toBeVisible();
          const label = page.locator('main label', { hasText: new RegExp(`^${name}`) });
          await expect(label).toBeVisible();
          expect((await label.locator('input').count()), `${name} label wraps its input`).toBe(1);
          const [lb, ib] = [(await label.boundingBox())!, (await input.boundingBox())!];
          expect(lb.y, `${name} label sits above its input`).toBeLessThan(ib.y);
          expect(ib.x + ib.width, `${name} input inside the screen`).toBeLessThanOrEqual(width);
          if (width < 640) {
            // phones: the filter fills the row (ADMIN-AUDIT-FILTERS-FULL-WIDTH-PHONE)
            const row = (await label.evaluate((el) => { const r = el.parentElement!; const cs = getComputedStyle(r); return r.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); }));
            expect(ib.width, `${name} input spans the row`).toBeGreaterThanOrEqual(row - 1);
          }
          boxes.push(lb);
        }
        for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
          const [p, q] = [boxes[a]!, boxes[b]!];
          const apart = p.x + p.width <= q.x + 0.5 || q.x + q.width <= p.x + 0.5 || p.y + p.height <= q.y + 0.5 || q.y + q.height <= p.y + 0.5;
          expect(apart, `filters ${a} and ${b} do not overlap`).toBe(true);
        }
        // the two words of "Action prefix" read as two words: at least 3 px of real gap between their boxes
        const gap = await page.locator('main label', { hasText: /^Action prefix/ }).evaluate((el) => {
          const words = [...el.querySelectorAll('span > span')] as HTMLElement[];
          const [a, b] = [words[0]!.getBoundingClientRect(), words[1]!.getBoundingClientRect()];
          return b.left - a.right;
        });
        expect(gap, 'px between "Action" and "prefix"').toBeGreaterThanOrEqual(3);
        await page.getByRole('textbox', { name: 'Actor', exact: true }).fill('u-1');
        await expect(page.locator('main label', { hasText: /^Actor/ })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });
    }
  });
});
