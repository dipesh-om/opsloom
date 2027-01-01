import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell, header } from '../../support/grid';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { settled } from '../../support/axe-shot';

// CE-O2: image thumbnails and a lightbox for file cells, the record's file field and attachments. SVG and other types stay file chips.
const crc = (b: Buffer) => {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, sum]);
};
/** A 48x48 two-tone PNG, built here so the suite needs no binary fixture. */
function png(): Buffer {
  const w = 48;
  const raw = Buffer.alloc((w * 3 + 1) * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) raw.set(x < 24 ? [29, 78, 216] : [245, 158, 11], y * (w * 3 + 1) + 1 + x * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(w, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = { name: 'site-photo.png', mimeType: 'image/png', buffer: png() };
const SVG = { name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>window.__svg=1</script></svg>') };
const PDF = { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') };

const OPS = `/${WORKSPACE.slug}`;
const docField = (page: Page) => page.getByTestId('details-panel').locator('[data-column="doc"]');

async function attachDocs(page: Page, fx: EveryTypeTable) {
  await page.goto(`${OPS}/t/${fx.itemsId}/r/${fx.rows.apple}`);
  await docField(page).getByRole('button').click();
  await page.locator('input[type=file]').setInputFiles(SVG); // the upload policy refuses SVG outright; the preview allowlist is a second guard
  await expect(page.getByRole('alert').filter({ hasText: 'not allowed' })).toBeVisible();
  for (const f of [PNG, PDF]) {
    await page.locator('input[type=file]').setInputFiles(f);
    await expect(page.getByRole('listitem').filter({ hasText: f.name })).toBeVisible();
  }
  // a second button is named Done (the `History , Done` button of the field): take the popover's primary button
  await page.getByRole('button', { name: 'Done' }).and(page.locator('[data-slot="button"]')).click();
  await expect(page.getByTestId('file-previews-doc')).toBeVisible();
}

async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['main'], ['[role=dialog]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] image previews (CE-O2) @full', () => {
  test('record page: an image shows a thumbnail with a lightbox; a PDF stays a plain file entry and SVG is refused', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await attachDocs(page, fx);
    const previews = page.getByTestId('file-previews-doc');
    const trigger = previews.getByRole('button', { name: 'View site-photo.png' });
    await expect(trigger).toBeVisible();
    await expect(previews.getByRole('button', { name: 'View notes.pdf' })).toHaveCount(0); // no preview control for it
    await expect(previews.getByText('notes.pdf')).toBeVisible();
    await expect(page.locator('img[src*="logo.svg"], iframe, object, embed')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __svg?: number }).__svg)).toBeUndefined();

    // keyboard: Enter opens, focus is inside, alt text is the file name, Esc closes and focus returns to the trigger
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'site-photo.png' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('img', { name: 'site-photo.png' })).toBeVisible();
    await expect.poll(() => dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab'); // the trap: focus never leaves the dialog
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${OPS}/t/${fx.itemsId}/r/${fx.rows.apple}`);
      await expect(page.getByTestId('file-previews-doc').getByRole('button', { name: 'View site-photo.png' })).toBeVisible();
      await axeAndShot(page, 'record-file-thumb', width);
      await page.getByTestId('file-previews-doc').getByRole('button', { name: 'View site-photo.png' }).click();
      await expect(page.getByRole('dialog', { name: 'site-photo.png' })).toBeVisible();
      await axeAndShot(page, 'record-lightbox', width);
      await page.keyboard.press('Escape');
    }
  });

  test('list: the file cell shows a small thumbnail that opens the lightbox without opening the cell editor', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await attachDocs(page, fx);
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await header(page, 'Doc').scrollIntoViewIfNeeded(); // a wide table: the Doc column starts off screen
    const cellThumb = cell(page, 'apple', 'doc').getByRole('button', { name: 'View site-photo.png' });
    await expect(cellThumb).toBeVisible();
    await cellThumb.click();
    await expect(page.getByRole('dialog', { name: 'site-photo.png' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(cellThumb).toBeFocused();
    await expect(page.locator('[data-slot=popover-content]')).toHaveCount(0); // the file editor did not open
    await axeAndShot(page, 'list-file-cell', 1280); // phones show the list as cards (no file column), so the 375px evidence is the record page
  });
});
