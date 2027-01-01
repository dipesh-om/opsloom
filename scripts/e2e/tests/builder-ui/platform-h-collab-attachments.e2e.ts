import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { AttachmentDTO, CommentDTO, NotificationDTO } from '@wb/types';
import { PlatformHttpError } from '@wb/core/platform/client';
import { apiAs, WORKSPACE } from '../../support/api';
import { nameRe, queryFor } from '../../support/tenant';
import { appUrl, signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable, USER_ID, type EveryTypeTable } from '../../support/every-type-table';

// Platform e2e scenario H (coordinator plan e2e-builder-platform.md): collaboration and attachments on the ops record page.
// Two browser contexts work one record (no lost edit), a comment mentions a colleague (stored comment + notification), a file
// is uploaded (XHR progress bar), downloaded (the bytes match) and deleted; an oversize file and a disallowed type are refused
// with a message and nothing is stored. The specs drive the ops app (full URLs) from the builder-ui project.
const SAMPLE_PDF = path.resolve(__dirname, '../../fixtures/sample.pdf');
const recordUrl = (fx: EveryTypeTable, row: string, tab?: string) => `${appUrl('ops')}/${WORKSPACE.slug}/t/${fx.itemsId}/r/${row}${tab ? `#${tab}` : ''}`;
const details = (page: Page) => page.getByTestId('details-panel');
const field = (page: Page, key: string) => details(page).locator(`[data-column="${key}"]`);

type RowDetail = { row: { version: number; values: Record<string, unknown> }; attachments: AttachmentDTO[] };
async function rowDetail(fx: EveryTypeTable, row: string): Promise<RowDetail> {
  return (await apiAs('alice')).get<RowDetail>(`/v1/tables/${fx.itemsId}/rows/${row}`);
}

test.afterEach(archiveFixtures);

test.describe('[builder-ui] platform H: collaboration and attachments @full', () => {
  // The product has no presence indicator on a record or a workflow (no "who else is here"): grep -i presence over apps/ and
  // packages/core finds none, and the realtime channels carry row_changed ids only. Kept as a fixme so it flips on when built.
  test.fixme('H1 a second session on the same record shows up as present', async () => {
    // product gap: no presence indicator exists on the record page or the workflow canvas (owner: collab / realtime lane)
  });

  test('H2 two browsers edit one record: both edits are kept, each sees the other, a clash is not overwritten silently', async ({ page, browser }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    const row = fx.rows.apple;
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, row));
    await expect(field(page, 'name')).toHaveAttribute('data-value', '"apple"');
    const ctx = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Kolkata' });
    try {
      const bob = await ctx.newPage();
      await signIn(bob, 'bob', 'ops');
      await bob.goto(recordUrl(fx, row));
      await expect(field(bob, 'name')).toHaveAttribute('data-value', '"apple"');

      // alice edits the name, bob the amount (different columns): both are stored, and each browser shows the other's edit
      await field(page, 'name').click();
      await page.getByLabel('Edit cell').fill('alice name');
      await page.keyboard.press('Enter');
      await expect(field(page, 'name')).not.toHaveAttribute('data-pending', 'true');
      await expect(field(bob, 'name')).toHaveAttribute('data-value', '"alice name"', { timeout: 10_000 });
      await field(bob, 'amount').click();
      await bob.getByLabel('Edit cell').fill('4242');
      await bob.keyboard.press('Enter');
      await expect(field(page, 'amount')).toHaveAttribute('data-value', '4242', { timeout: 10_000 });
      const stored = (await rowDetail(fx, row)).row.values;
      expect(stored.name, 'alice edit kept').toBe('alice name');
      expect(stored.amount, 'bob edit kept').toBe(4242);

      // a deterministic clash: alice's page stops receiving live updates (the realtime websocket is swallowed and the page reloaded),
      // so it cannot learn of bob's write before she saves. alice opens the notes cell; bob then writes the same cell through the
      // API; alice saves her draft against the version she loaded -> a conflict dialog, not an overwrite.
      await page.routeWebSocket(/\/v1\/realtime/, () => {});
      await page.reload();
      await expect(field(page, 'name')).toHaveAttribute('data-value', '"alice name"');
      await field(page, 'notes').click();
      await page.getByLabel('Edit cell').fill('alice draft');
      const bobApi = await apiAs('bob');
      await bobApi.patch(`/v1/tables/${fx.itemsId}/rows/${row}`, { values: { notes: 'bob wins' }, expectedVersion: (await rowDetail(fx, row)).row.version });
      await page.keyboard.press('Enter');
      const conflict = page.getByRole('dialog', { name: 'Edit conflict' });
      await expect(conflict).toBeVisible();
      expect((await rowDetail(fx, row)).row.values.notes, 'nothing written on a conflict').toBe('bob wins');
      await conflict.getByRole('button', { name: 'Reload cell' }).click();
      await expect(field(page, 'notes')).toHaveAttribute('data-value', '"bob wins"');
      expect((await rowDetail(fx, row)).row.values.notes).toBe('bob wins');
    } finally {
      await ctx.close();
    }
  });

  test('H3 a comment that mentions carol is stored and she is notified', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const alice = await apiAs('alice');
    await alice.put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'comment'], scopes: {} });
    const carol = await apiAs('carol');
    const startedAt = new Date(Date.now() - 2_000).toISOString(); // only notifications made by this test count (carol's other unread ones stay as they are)
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'comments'));
    const text = `please check ${Date.now().toString(36)}`;
    await page.getByLabel('Comment', { exact: true }).click();
    await page.keyboard.type(`@${queryFor('carol')}`);
    const suggestion = page.getByRole('option', { name: nameRe('carol') });
    await expect(suggestion).toBeVisible();
    await suggestion.click(); // by name, not by position in the list
    await page.keyboard.type(text);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(page.getByTestId('comment-card').filter({ hasText: text })).toBeVisible();

    const comments = await alice.get<CommentDTO[]>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}/comments`, { kind: 'comment' });
    const stored = comments.find((c) => c.body.includes(text));
    expect(stored?.kind, 'the comment is stored').toBe('comment');
    expect(stored!.mentions, 'it records the mention of carol').toEqual([USER_ID.carol]);
    await expect
      .poll(async () => (await carol.get<{ items: NotificationDTO[] }>(`/v1/workspaces/${WORKSPACE.slug}/notifications`)).items.filter((n) => n.kind === 'mention' && n.rowId === fx.rows.apple && n.createdAt >= startedAt).length, { message: 'carol has a mention notification for this row made by this test', timeout: 30_000 })
      .toBe(1);
  });

  test('H4 upload with a progress bar, download the same bytes, delete', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const row = fx.rows.apple;
    const bytes = Buffer.concat([readFileSync(SAMPLE_PDF), Buffer.from(`\n% e2e ${Date.now()} ${Math.random()}\n`)]);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, row, 'attachments'));

    // hold the storage POST (the XHR) so the progress bar is observable, then let it through
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await page.route('**/*', async (route) => {
      const req = route.request();
      if (req.method() === 'POST' && (req.headers()['content-type'] ?? '').startsWith('multipart/form-data')) await gate;
      return route.fallback();
    });
    await page.getByLabel('Attach a file').setInputFiles({ name: 'h4-report.pdf', mimeType: 'application/pdf', buffer: bytes });
    const bar = page.getByRole('progressbar', { name: 'Uploading h4-report.pdf' });
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('aria-valuemin', '0');
    await expect(bar).toHaveAttribute('aria-valuemax', '100');
    release();
    const item = page.getByTestId('attachment').filter({ hasText: 'h4-report.pdf' });
    await expect(item).toBeVisible();
    await expect(page.getByTestId('upload')).toHaveCount(0);

    const stored = (await rowDetail(fx, row)).attachments;
    expect(stored.map((a) => a.name)).toEqual(['h4-report.pdf']);
    expect(stored[0]!.size, 'stored size').toBe(bytes.length);
    expect(stored[0]!.mime).toBe('application/pdf');

    const downloading = page.waitForEvent('download');
    await item.getByRole('button', { name: 'Download h4-report.pdf' }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe('h4-report.pdf');
    const got = readFileSync((await download.path())!);
    expect(got.equals(bytes), `downloaded ${got.length} bytes, uploaded ${bytes.length}`).toBe(true);

    await item.getByRole('button', { name: 'Delete h4-report.pdf' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('attachment')).toHaveCount(0);
    expect((await rowDetail(fx, row)).attachments, 'deleted from the record').toHaveLength(0);
    const gone = await (await apiAs('alice')).get(`/v1/attachments/${stored[0]!.id}/download-url`).catch((e: unknown) => e);
    expect(gone, 'the download link is gone with the attachment').toBeInstanceOf(PlatformHttpError);
    expect([(gone as PlatformHttpError).status, (gone as PlatformHttpError).code]).toEqual([404, 'not_found']);
  });

  test('H5 an oversize file and a disallowed type are refused with a message and nothing is stored', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const row = fx.rows.apple;
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, row, 'attachments'));
    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/attachments(\/upload-url)?$/.test(new URL(r.url()).pathname)) sent.push(r.url());
    });
    const alert = page.locator('p[role=alert]:not(:empty)'); // the inline upload error (other panels keep empty alerts, the route announcer is also an alert)

    await page.getByLabel('Attach a file').setInputFiles({ name: 'huge.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(25 * 1024 * 1024 + 1, 0x20) });
    await expect(alert).toContainText('huge.pdf');
    await expect(alert).toContainText('over 25 MB');
    await page.getByLabel('Attach a file').setInputFiles({ name: 'run.html', mimeType: 'text/html', buffer: Buffer.from('<b>x</b>') });
    await expect(alert).toContainText('not allowed');
    await page.getByLabel('Attach a file').setInputFiles({ name: 'evil.exe', mimeType: 'application/x-msdownload', buffer: Buffer.from('MZ') });
    await expect(alert).toContainText('not allowed');
    await page.getByLabel('Attach a file').setInputFiles({ name: 'photo.png', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-') }); // mime and extension must agree
    await expect(alert).toContainText('photo.png');

    expect(sent, 'the browser refused all four before any request').toEqual([]);
    await expect(page.getByTestId('attachment')).toHaveCount(0);
    expect((await rowDetail(fx, row)).attachments, 'nothing stored').toHaveLength(0);

    // the server refuses them too (a client that skips the check), with a coded message, and stores nothing
    const api = await apiAs('alice');
    const big = await api.post(`/v1/tables/${fx.itemsId}/rows/${row}/attachments/upload-url`, { name: 'huge.pdf', size: 25 * 1024 * 1024 + 1, mime: 'application/pdf' }).catch((e: unknown) => e);
    expect(big).toBeInstanceOf(PlatformHttpError);
    expect([400, 413, 422]).toContain((big as PlatformHttpError).status);
    const html = await api.post(`/v1/tables/${fx.itemsId}/rows/${row}/attachments/upload-url`, { name: 'run.html', size: 8, mime: 'text/html' }).catch((e: unknown) => e);
    expect(html).toBeInstanceOf(PlatformHttpError);
    expect([400, 415, 422]).toContain((html as PlatformHttpError).status);
    expect((await rowDetail(fx, row)).attachments).toHaveLength(0);
  });
});
