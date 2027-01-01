import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { nameRe, queryFor } from '../../support/tenant';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { grantColumns, grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// track-g Task 14: record page collaboration (activity, comments, notes, attachments, assignees, follow).
const OPS = `/${WORKSPACE.slug}`;
const SAMPLE_PDF = path.resolve(__dirname, '../../fixtures/sample.pdf');

test.afterEach(archiveFixtures);
test.beforeEach(() => requires('collab'));

const recordUrl = (fx: EveryTypeTable, row: string, tab?: string) => `${OPS}/t/${fx.itemsId}/r/${row}${tab ? `#${tab}` : ''}`;
// a tab's label may carry its count ("Comments 3")
const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}( \\d+)?$`) });
const activity = (page: Page) => page.getByRole('list', { name: 'Activity', exact: true });

/** Lets the `member` role view and comment, so carol can open the record and be mentioned on it. */
async function grantComment(fx: Pick<EveryTypeTable, 'moduleId'>) {
  await (await apiAs('alice')).put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'comment'], scopes: {} });
}

async function editRow(fx: EveryTypeTable, row: string, values: Record<string, unknown>) {
  const api = await apiAs('alice');
  const detail = await api.get<{ row: { version: number } }>(`/v1/tables/${fx.itemsId}/rows/${row}`);
  await api.patch(`/v1/tables/${fx.itemsId}/rows/${row}`, { values, expectedVersion: detail.row.version });
}

test.describe('[ops-ui] record collaboration @full', () => {
  test('comment with a mention → carol is notified → the link opens the comments tab', async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await grantComment(fx);
    await (await apiAs('carol')).post('/v1/notifications/read', { all: true });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'comments'));
    const box = page.getByLabel('Comment', { exact: true });
    await box.click();
    await page.keyboard.type(`@${queryFor('carol')}`);
    const option = page.getByRole('option', { name: nameRe('carol') });
    await expect(option).toBeVisible();
    await page.keyboard.press('ArrowDown'); // the picker is keyboard operable; one option, so this wraps to it
    await page.keyboard.press('Enter');
    await page.keyboard.type('please check');
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(page.getByTestId('comment-card').filter({ hasText: 'please check' })).toBeVisible();

    const ctx = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Kolkata' });
    try {
      const carol = await ctx.newPage();
      await signIn(carol, 'carol', 'ops');
      await carol.goto(OPS);
      await carol.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: /Notifications/ }).click();
      await carol.getByRole('button', { name: /mention/i }).first().click();
      await expect(carol).toHaveURL(new RegExp(`/r/${fx.rows.apple}#comments$`));
      await expect(tab(carol, 'Comments')).toHaveAttribute('aria-selected', 'true');
      await expect(carol.getByTestId('comment-card').filter({ hasText: 'please check' })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test('tabs show counts for comments, notes and files', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    for (const [kind, body] of [['comment', 'one'], ['comment', 'two'], ['note', 'a note']] as const) {
      await api.post(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}/comments`, { kind, body, mentions: [], ...(kind === 'note' ? { title: 'T' } : {}) });
    }
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple));
    await expect(page.getByRole('tab', { name: 'Comments 2', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Notes 1', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Attachments', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Activity', exact: true })).toBeVisible();
  });

  test('empty and over-long comments show an inline error', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'comments'));
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /cannot be empty/ })).toBeVisible();
    await page.getByLabel('Comment', { exact: true }).fill('x'.repeat(20_001));
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /too long/i })).toBeVisible();
  });

  test('notes tab keeps title and body', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'notes'));
    await page.getByLabel('Note title').fill('Supplier plan');
    await page.getByLabel('Note body').fill('first line\nsecond line');
    await page.getByRole('button', { name: 'Add note' }).click();
    const card = page.getByTestId('comment-card').filter({ hasText: 'Supplier plan' });
    await expect(card).toContainText('first line');
    await expect(card).toContainText('second line');
    await page.reload();
    await expect(tab(page, 'Notes')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('comment-card').filter({ hasText: 'Supplier plan' })).toContainText('second line');
    // the comments tab does not list notes
    await tab(page, 'Comments').click();
    await page.getByLabel('Comment', { exact: true }).fill('a plain comment');
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(page.getByTestId('comment-card').filter({ hasText: 'a plain comment' })).toBeVisible(); // list loaded
    await expect(page.getByTestId('comment-card').filter({ hasText: 'Supplier plan' })).toHaveCount(0);
    // deleting a comment asks first, and the button says whose comment it is (O3)
    const mine = page.getByTestId('comment-card').filter({ hasText: 'a plain comment' });
    await mine.getByRole('button', { name: /^Delete comment by / }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(mine).toBeVisible();
    await mine.getByRole('button', { name: /^Delete comment by / }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(mine).toHaveCount(0);
  });

  test('attach and download a file', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'attachments'));
    await page.getByLabel('Attach a file').setInputFiles(SAMPLE_PDF);
    const item = page.getByTestId('attachment').filter({ hasText: 'sample.pdf' });
    await expect(item).toBeVisible();
    const download = page.waitForEvent('download');
    await item.getByRole('button', { name: 'Download sample.pdf' }).click();
    expect((await download).suggestedFilename()).toBe('sample.pdf');
    // a file type outside the allow-list is refused before any request
    await page.getByLabel('Attach a file').setInputFiles({ name: 'run.html', mimeType: 'text/html', buffer: Buffer.from('<b>x</b>') });
    await expect(page.getByRole('alert').filter({ hasText: /not allowed/ })).toBeVisible();
    // deleting asks first; Cancel keeps the file, Delete removes it (O2)
    await item.getByRole('button', { name: 'Delete sample.pdf' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(item).toBeVisible();
    await item.getByRole('button', { name: 'Delete sample.pdf' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('attachment')).toHaveCount(0);
  });

  test('several files upload in turn, say so, and a photo gets a thumbnail to view', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'attachments'));
    const png = { name: 'tiny.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') };
    await page.getByLabel('Attach a file').setInputFiles([png, { name: 'sample.pdf', mimeType: 'application/pdf', buffer: readFileSync(SAMPLE_PDF) }]);
    await expect(page.getByTestId('attachment')).toHaveCount(2);
    await expect(page.getByRole('status').filter({ hasText: /^Uploaded/ })).toHaveCount(1); // the last one announced
    await expect(page.getByTestId('upload')).toHaveCount(0);
    const thumb = page.getByRole('button', { name: 'View tiny.png' });
    await expect(thumb).toBeVisible();
    await expect.poll(() => thumb.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await thumb.click();
    await expect(page.getByRole('dialog').getByRole('img', { name: 'tiny.png' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /^View sample/ })).toHaveCount(0); // a PDF is not previewed
  });

  test('an upload shows progress and can be cancelled', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'attachments'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await page.route('**/*', async (route) => {
      const req = route.request();
      if (req.method() !== 'POST' || !(req.headers()['content-type'] ?? '').startsWith('multipart/form-data')) return route.fallback();
      await gate; // the storage upload hangs until the test lets go
      await route.abort().catch(() => {});
    });
    await page.getByLabel('Attach a file').setInputFiles(SAMPLE_PDF);
    await expect(page.getByRole('progressbar', { name: 'Uploading sample.pdf' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel upload of sample.pdf' }).click();
    await expect(page.getByTestId('upload')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Cancelled sample.pdf' })).toHaveCount(1);
    await expect(page.getByRole('alert').filter({ hasText: /failed/ })).toHaveCount(0);
    expect(await page.getByTestId('attachment').count()).toBe(0);
    release();
  });

  test('assign per status column and follow', async ({ page }) => {
    // The per-status-column picker needs a status column, i.e. the workflow fixture (see the fixme below); this covers
    // the row-level assignee picker and follow.
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple));
    await page.getByTestId('assignees-row').getByRole('button', { name: /^Assignees:/ }).click();
    await page.getByLabel(nameRe('dave')).check();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('assignees-row').getByRole('button', { name: nameRe('dave') })).toBeVisible();
    await tab(page, 'Activity').click();
    await expect(activity(page)).toContainText(nameRe('dave', 'assigned .*'));

    // The creator of a row follows it from `row.created` (async, reason `author`), so alice may already be following:
    // toggle from whichever state the page shows and check the flip survives a reload.
    const followBtn = page.getByRole('button', { name: /^(Follow|Following)$/ });
    await expect(followBtn).toBeVisible();
    const start = (await followBtn.innerText()).trim();
    const flipped = start === 'Following' ? 'Follow' : 'Following';
    await followBtn.click();
    await expect(page.getByRole('button', { name: flipped, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name: flipped, exact: true })).toBeVisible();
    await page.getByRole('button', { name: flipped, exact: true }).click();
    await expect(page.getByRole('button', { name: start, exact: true })).toBeVisible();
  });

  test('the note title has a visible label, not just a placeholder', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'notes'));
    await expect(page.locator('label', { hasText: 'Note title' })).toBeVisible();
    await expect(page.getByLabel('Note title')).toBeVisible();
  });

  test('on a phone an idle composer is one line and opens on focus or a draft', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(recordUrl(fx, fx.rows.apple, 'comments'));
    const box = page.getByRole('combobox', { name: 'Comment' });
    const send = page.getByRole('button', { name: 'Comment', exact: true });
    await expect(box).toBeVisible();
    await expect(send).toBeHidden();
    expect((await box.boundingBox())!.height).toBeLessThan(48);
    await box.focus();
    await expect(send).toBeVisible();
    expect((await box.boundingBox())!.height).toBeGreaterThan(64);
    await box.fill('half a thought');
    await page.getByRole('tab', { name: /^Activity/ }).click();
    await page.getByRole('tab', { name: /^Comments/ }).click();
    await expect(send).toBeVisible(); // a draft keeps it open
    await box.fill('');
    await page.getByTestId('record-title').click();
    await expect(send).toBeHidden(); // an empty, blurred composer collapses again
    await expect(box).toHaveAttribute('placeholder', 'Add a comment…');
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(send).toBeVisible(); // from lg it is always open, with its hint
    await expect(box).toHaveAttribute('placeholder', /type @ to mention/);
  });

  test('a long assignee list is searchable and a change is announced', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    // pad the workspace with people so the picker is long enough to offer search
    await page.route('**/v1/workspaces/*/members', async (route) => {
      const res = await route.fetch();
      const real = (await res.json()) as Record<string, unknown>[];
      const pad = Array.from({ length: 8 }, (_, i) => ({ ...real[0], userId: `00000000-0000-4000-8000-00000000000${i}`, fullName: `Pad Person ${i}`, email: `pad${i}@example.test` }));
      await route.fulfill({ response: res, json: [...real, ...pad] });
    });
    await page.goto(recordUrl(fx, fx.rows.apple));
    await page.getByTestId('assignees-row').getByRole('button', { name: /^Assignees:/ }).click();
    const rows = page.getByRole('list', { name: 'Assign Assignees' }).getByRole('checkbox');
    expect(await rows.count()).toBeGreaterThan(8);
    await page.getByLabel('Search Assignees members').fill(queryFor('dave'));
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    await expect(page.getByTestId('assignees-row').getByRole('status')).toContainText(nameRe('dave', 'Assigned to .*'));
    await page.getByLabel('Search Assignees members').fill('nobody-by-this-name');
    await expect(page.getByText('No one matches')).toBeVisible();
  });

  test('rapid assignee toggles are all kept after reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple));
    const trigger = () => page.getByTestId('assignees-row').getByRole('button', { name: /^Assignees:/ });
    await trigger().click();
    const boxes = page.getByRole('list', { name: 'Assign Assignees' }).getByRole('checkbox');
    await expect(boxes.nth(1)).toBeVisible();
    await boxes.nth(0).click();
    await boxes.nth(1).click();
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    await page.reload();
    await trigger().click();
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
  });

  // Engine-gated: needs makeEveryTypeTable({withWorkflow}), which binds `approval` through D's endpoints.
  test('assign Dave to a status column shows in the activity feed', async ({ page }) => {
    await requires('engine');
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'activity'));
    const picker = page.getByTestId('assignees-status').first();
    await picker.getByRole('button').click();
    await page.getByLabel(nameRe('dave')).check();
    await page.keyboard.press('Escape');
    await expect(activity(page)).toContainText(nameRe('dave', 'assigned .*', '.* on '));
  });

  test("an edit shows in the activity feed; a hidden column's edit is not shown to carol", async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { amount: 'hidden' });
    // two quick edits by alice collapse into one item; the second one also touches the hidden column
    await editRow(fx, fx.rows.apple, { notes: 'green fruit' });
    await editRow(fx, fx.rows.apple, { notes: 'sweet fruit', amount: 11 });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple, 'activity'));
    const edits = activity(page).locator('[data-kind=edit]');
    await expect(edits).toHaveCount(1);
    // line 1 is who and when, no field names, no strikethrough on the old value
    await expect(edits.locator('time').first()).toBeVisible();
    await expect(edits).toContainText(/updated at /);
    await expect(edits.locator('s, del, .line-through')).toHaveCount(0);
    await expect(edits).toContainText(/Notes: red fruit → changed to sweet fruit/);
    await expect(edits).toContainText(/Amount: 10 → changed to 11/);

    const ctx = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Kolkata' });
    try {
      const carol = await ctx.newPage();
      await signIn(carol, 'carol', 'ops');
      await carol.goto(recordUrl(fx, fx.rows.apple, 'activity'));
      const list = activity(carol);
      await expect(list.locator('[data-kind=edit]')).toContainText(/Notes: red fruit → changed to sweet fruit/);
      await expect(list).not.toContainText('Amount');
    } finally {
      await ctx.close();
    }
  });

  test('opening a #notes link while on the page switches tab without reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, fx.rows.apple));
    await expect(tab(page, 'Activity')).toHaveAttribute('aria-selected', 'true');
    await page.evaluate(() => {
      (window as unknown as { __marker: number }).__marker = 1;
    });
    await page.evaluate(() => {
      window.location.hash = '#notes';
    });
    await expect(tab(page, 'Notes')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('Note title')).toBeVisible();
    await page.evaluate(() => {
      window.location.hash = '#attachments';
    });
    await expect(tab(page, 'Attachments')).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(1); // same document
    await page.goBack(); // Back walks the hashes too
    await expect(tab(page, 'Notes')).toHaveAttribute('aria-selected', 'true');
  });
});
