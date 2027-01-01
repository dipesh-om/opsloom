import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures, newFixtureModuleKey, trackFixture } from '../../support/cleanup';
import { settled } from '../../support/axe-shot';

// CE-O3 PR 2: the photo checklist on the record page (upload queue, N/A, verdict, discard, save, reload), axe and screenshots
// at 1440 / 1024 / 375, and a throttled-3G run at 375.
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
function png(shade: number): Buffer {
  const w = 48;
  const raw = Buffer.alloc((w * 3 + 1) * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) raw.set(x < 24 ? [29, 78, shade] : [245, 158, 11], y * (w * 3 + 1) + 1 + x * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(w, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const photo = (name: string, shade = 216) => ({ name, mimeType: 'image/png', buffer: png(shade) });
const HEIC = { name: 'door.heic', mimeType: 'image/heic', buffer: Buffer.from('not really a heic') };

const CHECKLIST = {
  groups: [
    { id: 'front', title: 'Front & Back', verdict: true, shots: [{ id: 'bumper', label: 'Front bumper', max: 3 }, { id: 'plate', label: 'Number plate', allowNa: false, max: 1 }] },
    { id: 'tools', title: 'Tools & Battery', shots: [{ id: 'jack', label: 'Jack', required: false }] },
  ],
};

const OPS = `/${WORKSPACE.slug}`;

async function fixture() {
  const api = await apiAs('alice');
  const key = newFixtureModuleKey();
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
  const created = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `insp_${key.slice(4)}`, name: 'inspections' });
  await api.post(`/v1/tables/${created.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  await api.post(`/v1/tables/${created.id}/columns`, { key: 'photos', label: 'Photos', type: 'photo_checklist', options: { checklist: CHECKLIST } });
  const table = await api.get<TableDTO>(`/v1/tables/${created.id}`);
  await api.patch(`/v1/tables/${created.id}`, { titleColumnId: table.columns.find((c) => c.key === 'name')!.id });
  const row = await api.post<{ id: string }>(`/v1/tables/${created.id}/rows`, { values: { name: 'KA01' } });
  trackFixture(mod.id, key, [created.id]);
  return { tableId: created.id, rowId: row.id, url: `${OPS}/t/${created.id}/r/${row.id}` };
}

async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

const block = (page: Page) => page.getByTestId('photo-checklist-photos');
const shot = (page: Page, id: string) => page.getByTestId(`checklist-shot-${id}`);
const attach = (page: Page, id: string, ...files: ReturnType<typeof photo>[]) => page.getByTestId(`checklist-file-${id}`).setInputFiles(files);
const save = (page: Page) => block(page).getByRole('button', { name: 'Save checklist' });

/**
 * Save checklist stays disabled while any attached photo is still queued or uploading ("Wait for the photos to finish uploading.").
 * Waits for every named shot to leave that state first, then for Save, and on a timeout says WHICH of the two it was and what each
 * shot and the Save area showed (the failing CI job does not upload error-context.md, so the message has to carry it).
 */
async function expectSaveReady(page: Page, shots: string[]) {
  const snapshot = async () => {
    const text = async (l: Locator) => (await l.innerText({ timeout: 2_000 }).catch(() => '(not found)')).replace(/\s+/g, ' ').trim();
    const rows = await Promise.all(shots.map(async (id) => `${id}: ${await text(shot(page, id))}`));
    return `${rows.join(' | ')} | Save area: ${await text(save(page).locator('xpath=..'))} | Save disabled: ${await save(page).isDisabled().catch(() => '?')}`;
  };
  try {
    for (const id of shots) await expect(shot(page, id)).not.toContainText(/Waiting…|Uploading…/, { timeout: 40_000 });
  } catch (e) {
    throw new Error(`a photo is still uploading after 40 s: ${await snapshot()}\n${(e as Error).message}`);
  }
  try {
    await expect(save(page)).toBeEnabled({ timeout: 40_000 });
  } catch (e) {
    throw new Error(`every photo finished uploading but Save checklist stayed disabled: ${await snapshot()}\n${(e as Error).message}`);
  }
}

const idbCount = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const r = indexedDB.open('wb-ops-pending-photos');
        r.onsuccess = () => {
          const db = r.result;
          if (!db.objectStoreNames.contains('photos')) return resolve(0);
          const q = db.transaction('photos').objectStore('photos').count();
          q.onsuccess = () => resolve(q.result);
        };
        r.onerror = () => resolve(-1);
      }),
  );
const failUploads = (page: Page) => page.route('**/v1/tables/*/files/upload-url', (route) => route.abort());
const failedRow = (page: Page, name: string) => shot(page, 'bumper').getByRole('listitem').filter({ hasText: name }).getByRole('alert');

test.afterEach(archiveFixtures);

test.describe('[ops-ui] photo checklist (CE-O3) @core', () => {
  test('add photos, N/A, verdict, discard, save, and read back after a reload', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await expect(block(page).getByTestId('checklist-missing-photos')).toContainText('Front bumper');

    // a type that is not a photo is refused before any upload
    await attach(page, 'bumper', { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await expect(shot(page, 'bumper').getByRole('alert')).toContainText('not a photo type');

    // photos: the queue finishes, thumbnails appear, Save turns on only then
    await attach(page, 'bumper', photo('front-1.png'), photo('front-2.png', 120));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-2.png' })).toBeVisible();
    await expect(shot(page, 'bumper')).toContainText('2 of 3 photos');
    // the per-shot cap holds
    await attach(page, 'bumper', photo('a.png', 1), photo('b.png', 2));
    await expect(shot(page, 'bumper').getByRole('alert')).toContainText('At most 3');

    // HEIC is accepted as-is and shows a labelled placeholder until it is saved
    await attach(page, 'jack', HEIC);
    await expect(shot(page, 'jack')).toContainText('preview after save');

    // Discard drops everything unsaved, including remark text
    await shot(page, 'bumper').getByLabel('Remark on front-1.png in Front bumper').fill('scratch');
    await block(page).getByRole('button', { name: 'Discard changes' }).click();
    await expect(shot(page, 'bumper')).toContainText('0 of 3 photos');
    await expect(save(page)).toBeDisabled();

    // again, then N/A on the shot with photos asks first; the plate cannot be N/A
    await attach(page, 'bumper', photo('front-1.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await expect(shot(page, 'plate').getByLabel('N/A')).toHaveCount(0);
    await attach(page, 'plate', photo('plate.png', 90));
    await expect(shot(page, 'plate').getByRole('button', { name: 'View plate.png' })).toBeVisible();
    await shot(page, 'jack').getByLabel('N/A').check();
    await shot(page, 'bumper').getByLabel('Remark on front-1.png in Front bumper').fill('scratch on the left');
    await shot(page, 'bumper').getByLabel('Remark on Front bumper').fill('ok');
    await block(page).getByRole('radio', { name: 'Ok', exact: true }).check();
    await expect(block(page).getByTestId('checklist-missing-photos')).toHaveCount(0);

    await expectSaveReady(page, ['bumper', 'plate']);
    await save(page).click();
    await expect(page.getByTestId('save-status-photos')).toHaveText('Saved');
    await expect(save(page)).toBeDisabled();

    await page.reload();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await expect(shot(page, 'bumper').getByLabel('Remark on front-1.png in Front bumper')).toHaveValue('scratch on the left');
    await expect(shot(page, 'jack').getByLabel('N/A')).toBeChecked();
    await expect(block(page).getByRole('radio', { name: 'Ok', exact: true })).toBeChecked();

    // N/A on a shot that has photos: a dialog asks, Keep photos leaves it
    await shot(page, 'bumper').getByLabel('N/A').click(); // controlled: a dialog asks first, the box stays unchecked
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep photos' }).click();
    await expect(shot(page, 'bumper').getByLabel('N/A')).not.toBeChecked();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
  });

  test('a refused save keeps the draft', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('front-1.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await page.route('**/v1/tables/*/rows/*', (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"internal","message":"boom"}' }) : route.continue()));
    await save(page).click();
    await expect(block(page).getByRole('alert').or(page.getByTestId('details-panel').getByRole('alert')).first()).toBeVisible();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible(); // still in the draft
    await expect(save(page)).toBeEnabled();
    await page.unroute('**/v1/tables/*/rows/*');
    await save(page).click();
    await expect(page.getByTestId('save-status-photos')).toHaveText('Saved');
  });

  test('a change made while a save is in flight stays unsaved', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('front-1.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await page.route('**/v1/tables/*/rows/*', async (route) => {
      if (route.request().method() === 'PATCH') await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await save(page).click();
    await expect(block(page).getByRole('button', { name: 'Saving…' })).toBeVisible();
    const remark = shot(page, 'bumper').getByLabel('Remark on front-1.png in Front bumper');
    await remark.fill('added while saving');
    await remark.press('Enter');
    await expect(page.getByTestId('save-status-photos')).toHaveText('Saved');
    // the late change was not part of the save: the draft is still dirty and can be saved
    await expect(save(page)).toBeEnabled();
    await expect(block(page).getByRole('button', { name: 'Discard changes' })).toBeVisible();
    await expect(remark).toHaveValue('added while saving');
    await page.unroute('**/v1/tables/*/rows/*');
    await save(page).click();
    await expect(save(page)).toBeDisabled();
    await page.reload();
    await expect(shot(page, 'bumper').getByLabel('Remark on front-1.png in Front bumper')).toHaveValue('added while saving');
  });

  test('Discard while a photo is still uploading: the late photo never lands', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('front-1.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible();
    await page.route('**/v1/tables/*/files/upload-url', async (route) => {
      await new Promise((r) => setTimeout(r, 2000));
      await route.continue().catch(() => undefined);
    });
    await attach(page, 'bumper', photo('late.png', 60));
    await expect(block(page).getByText('Uploading…').or(block(page).getByText('Waiting…')).first()).toBeVisible();
    await block(page).getByRole('button', { name: 'Discard changes' }).click();
    await page.waitForTimeout(3500);
    await expect(shot(page, 'bumper')).toContainText('0 of 3 photos');
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View late.png' })).toHaveCount(0);
    await expect(save(page)).toBeDisabled();
  });

  // The restore of device copies (a Web Lock claim that can arrive late, then an IndexedDB read) must not outlive what the user
  // does meanwhile: both steps are held so the click lands while the read is in flight. The init script keeps only the LAST
  // release hook, which is fine: the restore reads the scope once.
  type Held = Window & { __claimLock?: () => void; __releaseRead?: () => void };
  const holdRestore = (page: Page) =>
    page.addInitScript(() => {
      const w = window as Held;
      const request = navigator.locks.request.bind(navigator.locks) as (...a: unknown[]) => Promise<unknown>;
      (navigator.locks as unknown as { request: unknown }).request = (...a: unknown[]) => new Promise((resolve) => (w.__claimLock = () => resolve(request(...a))));
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (this: IDBIndex, ...a: Parameters<IDBIndex['getAll']>) {
        const real = getAll.apply(this, a);
        const held = new Promise<void>((resolve) => (w.__releaseRead = resolve));
        const out = { result: undefined as unknown, error: null as unknown, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        real.onsuccess = () => {
          out.result = real.result;
          void held.then(() => out.onsuccess?.());
        };
        real.onerror = () => {
          out.error = real.error;
          void held.then(() => out.onerror?.());
        };
        return out as unknown as IDBRequest;
      };
    });
  // two uploaded photos, the restore started and its read held; the caller acts, then the read is released
  async function restoreReading(page: Page) {
    await holdRestore(page);
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await attach(page, 'bumper', photo('front-1.png'), photo('front-2.png', 120));
    await expect(shot(page, 'bumper')).toContainText('2 of 3 photos');
    await expect.poll(() => idbCount(page)).toBe(2);
    await page.evaluate(() => (window as Held).__claimLock?.());
    await expect.poll(() => page.evaluate(() => (window as Held).__releaseRead !== undefined)).toBe(true);
  }
  const releaseRead = (page: Page) => page.evaluate(() => (window as Held).__releaseRead?.());

  test('Discard while the device restore is still reading: the restored photos never come back', async ({ page }) => {
    await restoreReading(page);
    await block(page).getByRole('button', { name: 'Discard changes' }).click();
    await expect(shot(page, 'bumper')).toContainText('0 of 3 photos');
    await releaseRead(page); // the store runs one operation at a time: Discard's removal waits behind the held read
    await expect.poll(() => idbCount(page)).toBe(0);
    await expect(shot(page, 'bumper')).toContainText('0 of 3 photos');
    await expect(save(page)).toBeDisabled();
  });

  test('removing one photo while the device restore is still reading: it does not come back', async ({ page }) => {
    await restoreReading(page);
    await shot(page, 'bumper').getByRole('button', { name: 'Remove front-1.png from Front bumper' }).click();
    await expect(shot(page, 'bumper')).toContainText('1 of 3 photos');
    await releaseRead(page);
    await expect.poll(() => idbCount(page)).toBe(1);
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-2.png' })).toBeVisible();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toHaveCount(0);
    await expect(shot(page, 'bumper')).toContainText('1 of 3 photos');
  });

  // The CI "Number plate 2 of 1 photos": a photo picked while the restore waits for its lock, whose upload lands while the
  // restore's read is in flight, is read back without its uploaded ref and is no longer in the queue. The read must leave it
  // alone: one upload, one photo, and its device copy kept until the checklist is saved.
  test('a photo whose upload lands while the device restore is still reading is not uploaded again', async ({ page }) => {
    await holdRestore(page);
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    let uploads = 0;
    let letUpload = () => {};
    const uploadHeld = new Promise<void>((resolve) => (letUpload = resolve));
    await page.route('**/v1/tables/*/files/upload-url', async (route) => {
      uploads++;
      await uploadHeld;
      await route.continue().catch(() => undefined);
    });
    await attach(page, 'plate', photo('plate.png', 90));
    await expect.poll(() => uploads).toBe(1);
    await expect.poll(() => idbCount(page)).toBe(1); // the device copy is stored, without a ref
    await page.evaluate(() => (window as Held).__claimLock?.());
    await expect.poll(() => page.evaluate(() => (window as Held).__releaseRead !== undefined)).toBe(true);
    letUpload(); // the upload lands while the read is held
    await expect(shot(page, 'plate').getByRole('button', { name: 'View plate.png' })).toBeVisible();
    await expect(shot(page, 'plate')).toContainText('1 of 1 photos');
    await releaseRead(page);
    await page.waitForTimeout(2_000); // a second upload of the same photo would start at once
    await expect(shot(page, 'plate')).not.toContainText(/Waiting…|Uploading…/);
    expect(uploads).toBe(1);
    await expect(shot(page, 'plate')).toContainText('1 of 1 photos');
    await expect.poll(() => idbCount(page)).toBe(1);
  });

  test('a failed photo retried after another one filled the shot is dropped, not added over the cap', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await failUploads(page);
    await attach(page, 'plate', photo('first.png', 30));
    await expect(shot(page, 'plate').getByRole('button', { name: 'Retry' })).toBeVisible();
    await page.unroute('**/v1/tables/*/files/upload-url');
    await attach(page, 'plate', photo('plate.png', 90)); // a failed photo does not count against the cap
    await expect(shot(page, 'plate').getByRole('button', { name: 'View plate.png' })).toBeVisible();
    await shot(page, 'plate').getByRole('button', { name: 'Retry' }).click();
    await expect(shot(page, 'plate').getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(shot(page, 'plate')).not.toContainText(/Waiting…|Uploading…/);
    await expect(shot(page, 'plate')).toContainText('1 of 1 photos');
    await expect(shot(page, 'plate').getByRole('button', { name: 'View first.png' })).toHaveCount(0);
    await expect.poll(() => idbCount(page)).toBe(1); // the dropped photo's device copy goes too
  });

  for (const width of [1440, 1024, 375]) test(`photos added offline wait on the device and upload when the connection returns @${width}`, async ({ page, context }) => {
    const fx = await fixture();
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await context.setOffline(true);
    await expect(block(page).getByTestId('checklist-offline')).toBeVisible();
    await attach(page, 'bumper', photo('offline-1.png'));
    await expect(shot(page, 'bumper').getByText('Waiting for a connection…')).toBeVisible();
    await expect(block(page).getByText('1 photo waiting for a connection')).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await axeAndShot(page, 'checklist-offline', width);
    await context.setOffline(false);
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View offline-1.png' })).toBeVisible({ timeout: 20_000 });
    await expect(block(page).getByTestId('checklist-offline')).toHaveCount(0);
  });

  for (const width of [1440, 1024, 375]) test(`a photo that had not uploaded survives a reload, uploads, and a removed one stays gone @${width}`, async ({ page }) => {
    const fx = await fixture();
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    // the uploads fail: the photos are only on this device
    await page.route('**/v1/tables/*/files/upload-url', (route) => route.abort());
    await attach(page, 'bumper', photo('keep.png'), photo('drop.png', 40));
    await expect(shot(page, 'bumper').getByRole('listitem').filter({ hasText: 'keep.png' }).getByRole('alert')).toBeVisible();
    await expect(shot(page, 'bumper').getByRole('listitem').filter({ hasText: 'drop.png' }).getByRole('alert')).toBeVisible();
    await shot(page, 'bumper').getByRole('listitem').filter({ hasText: 'drop.png' }).getByRole('button', { name: /remove|cancel/i }).click();
    await page.unroute('**/v1/tables/*/files/upload-url');
    await page.goto(fx.url);
    await expect(block(page).getByTestId('checklist-restored')).toContainText('1 photo that was not saved yet was restored');
    await axeAndShot(page, 'checklist-restored', width);
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View keep.png' })).toBeVisible({ timeout: 20_000 });
    await expect(shot(page, 'bumper')).not.toContainText('drop.png');
    await expect(save(page)).toBeEnabled();
    // reloading again after it uploaded but before the checklist is saved restores it once more (the device copy stays until Save: the next test),
    // and the removed photo is still gone
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await expect(block(page).getByTestId('checklist-restored')).toContainText('1 photo that was not saved yet was restored');
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View keep.png' })).toBeVisible({ timeout: 20_000 });
    await expect(shot(page, 'bumper')).not.toContainText('drop.png');
  });

  test('a photo that uploaded but was not saved comes back after a reload, and is not restored once saved', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('uploaded.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View uploaded.png' })).toBeVisible();
    await page.goto(fx.url); // the tab goes away before Save
    await expect(block(page).getByTestId('checklist-restored')).toBeVisible();
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View uploaded.png' })).toBeVisible();
    await expect(shot(page, 'bumper')).toContainText('1 of 3 photos');
    await block(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(block(page).getByTestId('checklist-restored')).toHaveCount(0);
    await attach(page, 'bumper', photo('second.png', 60));
    await attach(page, 'plate', photo('plate.png', 90));
    await shot(page, 'jack').getByLabel('N/A').check();
    await block(page).getByRole('radio', { name: 'Ok', exact: true }).check();
    await save(page).click();
    await expect(page.getByTestId('save-status-photos')).toHaveText('Saved');
    await expect.poll(() => idbCount(page)).toBe(0); // saved: the device copies have done their job
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await expect(block(page).getByTestId('checklist-restored')).toHaveCount(0);
    await expect(shot(page, 'bumper')).toContainText('2 of 3 photos');
  });

  test('Discard purges the device copies, even of a photo whose upload failed', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('uploaded.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View uploaded.png' })).toBeVisible();
    await failUploads(page);
    await attach(page, 'bumper', photo('failed.png', 40));
    await expect(failedRow(page, 'failed.png')).toBeVisible();
    await expect.poll(() => idbCount(page)).toBe(2);
    await block(page).getByRole('button', { name: 'Discard changes' }).click();
    await expect.poll(() => idbCount(page)).toBe(0);
    await page.unroute('**/v1/tables/*/files/upload-url');
    await page.goto(fx.url);
    await expect(block(page)).toBeVisible();
    await expect(block(page).getByTestId('checklist-restored')).toHaveCount(0);
    await expect(shot(page, 'bumper')).toContainText('0 of 3 photos');
  });

  test('removing an uploaded photo or cancelling a failed one deletes its device copy', async ({ page }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await attach(page, 'bumper', photo('uploaded.png'));
    await expect(shot(page, 'bumper').getByRole('button', { name: 'View uploaded.png' })).toBeVisible();
    await failUploads(page);
    await attach(page, 'bumper', photo('failed.png', 40));
    await expect(failedRow(page, 'failed.png')).toBeVisible();
    await expect.poll(() => idbCount(page)).toBe(2);
    await shot(page, 'bumper').getByRole('button', { name: 'Cancel failed.png' }).click();
    await expect.poll(() => idbCount(page)).toBe(1);
    await shot(page, 'bumper').getByRole('button', { name: /Remove uploaded.png/ }).click();
    await expect.poll(() => idbCount(page)).toBe(0);
  });

  test('signing out clears the device copies, and another user on the same browser sees and uploads nothing', async ({ page, context }) => {
    const fx = await fixture();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await failUploads(page);
    await attach(page, 'bumper', photo('private.png'));
    await expect(failedRow(page, 'private.png')).toBeVisible();
    await expect.poll(() => idbCount(page)).toBe(1);

    // user switch without a sign-out (session replaced): the next page load purges the other user's photos
    await page.unroute('**/v1/tables/*/files/upload-url');
    await context.clearCookies();
    let uploads = 0;
    page.on('request', (r) => r.url().includes('/files/upload-url') && uploads++);
    await signIn(page, 'bob', 'ops');
    await page.goto(OPS);
    await expect.poll(() => idbCount(page)).toBe(0);
    expect(uploads).toBe(0);

    // sign-out: the purge runs before the request goes out
    await context.clearCookies();
    await signIn(page, 'alice', 'ops');
    await page.goto(fx.url);
    await failUploads(page);
    await attach(page, 'bumper', photo('private2.png'));
    await expect(failedRow(page, 'private2.png')).toBeVisible();
    await expect.poll(() => idbCount(page)).toBe(1);
    await page.getByTestId('workspace-switcher').click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await page.waitForURL(/login/);
    expect(await idbCount(page)).toBe(0);
  });

  for (const width of [1440, 1024, 375]) {
    test(`axe and screenshot at ${width}px${width === 375 ? ' on throttled 3G' : ''}`, async ({ page }) => {
      const fx = await fixture();
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'ops');
      await page.goto(fx.url);
      await expect(block(page)).toBeVisible();
      await axeAndShot(page, 'checklist-empty', width);
      if (width === 375) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 });
      }
      await attach(page, 'bumper', photo('front-1.png'));
      await attach(page, 'plate', photo('plate.png', 90));
      await attach(page, 'jack', HEIC);
      await expect(shot(page, 'bumper').getByRole('button', { name: 'View front-1.png' })).toBeVisible({ timeout: 40_000 });
      await expect(shot(page, 'plate').getByRole('button', { name: 'View plate.png' })).toBeVisible({ timeout: 40_000 });
      await expectSaveReady(page, ['bumper', 'plate', 'jack']);
      await axeAndShot(page, 'checklist-filled', width);
      // touch targets: every control of the block is at least 44px on the phone
      if (width === 375) {
        const small = await block(page).evaluate((el) => {
          const bad: string[] = [];
          for (const c of el.querySelectorAll<HTMLElement>('button, label, input[type=text], input:not([type])')) {
            if (c.closest('.hidden') || getComputedStyle(c).display === 'none') continue;
            const r = c.getBoundingClientRect();
            if (r.width > 0 && (r.height < 43.5 || r.width < 43.5)) bad.push(`${c.tagName} ${c.getAttribute('aria-label') ?? c.textContent?.trim().slice(0, 20)} ${Math.round(r.width)}x${Math.round(r.height)}`);
          }
          return bad;
        });
        expect(small).toEqual([]);
      }
    });
  }
});
