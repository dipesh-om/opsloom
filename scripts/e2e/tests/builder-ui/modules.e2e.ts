import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] modules page @core', () => {
  test('alice creates, renames and reorders modules and adds a table', async ({ page }) => {
    const k = uniqueKey('e2e').slice(-10);
    const nameA = `E2E A ${k}`;
    const nameB = `E2E B ${k}`;
    const renamedA = `E2E A2 ${k}`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);

    for (const name of [nameA, nameB]) {
      await page.getByRole('button', { name: 'New module' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Name').fill(name);
      await expect(dialog.getByLabel('Key')).toHaveValue(/^e2e_[ab]_/);
      await dialog.getByRole('button', { name: 'Create module' }).click();
      await expect(page.getByRole('dialog')).toBeHidden();
      await expect(page.getByTestId('module-row').filter({ hasText: name })).toBeVisible();
    }

    // Rename A.
    await page.getByTestId('module-row').filter({ hasText: nameA }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(renamedA);
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog')).toBeHidden(); // the keyboard drag below must not start into a closing dialog
    await expect(page.getByTestId('module-row').filter({ hasText: renamedA })).toBeVisible();

    // Drag B above A (keyboard sensor: space, arrow up, space).
    const handleB = page.getByTestId('module-row').filter({ hasText: nameB }).getByRole('button', { name: 'Reorder' });
    const reordered = page.waitForResponse((r) => r.url().endsWith('/modules/reorder') && r.request().method() === 'POST');
    // dnd-kit's keyboard sensor listens for the arrows a tick after the pick-up, and a drop before the move registers does nothing (no reorder is sent, so
    // the wait above times out); so each key waits for the announcement the previous one produced.
    const announced = page.locator('[id^="DndLiveRegion"]');
    await handleB.focus();
    await page.keyboard.press('Space');
    await expect(announced).toContainText(`Picked up ${nameB}`);
    await page.keyboard.press('ArrowUp');
    await expect(announced).toContainText(`${nameB} is over`);
    await page.keyboard.press('Space');
    expect((await reordered).status()).toBe(204);
    await page.reload();
    await expect(page.getByTestId('module-row').filter({ hasText: renamedA })).toBeVisible();
    const names = await page.getByTestId('module-row').locator('[data-slot=module-name]').allTextContents();
    expect(names.indexOf(nameB)).toBeGreaterThanOrEqual(0);
    expect(names.indexOf(nameB)).toBeLessThan(names.indexOf(renamedA));

    // Add a table in B.
    await page.getByTestId('module-row').filter({ hasText: nameB }).getByRole('button', { name: 'Add table' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill(`Invoices ${k}`);
    await dialog.getByRole('button', { name: 'Add table' }).click();
    await expect(page).toHaveURL(/\/tables\/[^/?]+\?tab=columns/);
  });

  test('a new table lists its five system columns read-only', async ({ page }) => {
    const k = uniqueKey('e2e').slice(-10);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);
    await page.getByRole('button', { name: 'New module' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(`E2E Sys ${k}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Create module' }).click();
    await page.getByTestId('module-row').filter({ hasText: `E2E Sys ${k}` }).getByRole('button', { name: 'Add table' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(`Sys ${k}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Add table' }).click();
    await expect(page).toHaveURL(/\/tables\/[^/?]+\?tab=columns/);
    for (const c of ['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by']) await expect(page.getByText(c, { exact: true })).toBeVisible();
  });

  test('deleting a module that still has tables shows the refusal', async ({ page }) => {
    const k = uniqueKey('e2e').slice(-10);
    const name = `E2E Full ${k}`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);
    await page.getByRole('button', { name: 'New module' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(name);
    await page.getByRole('dialog').getByRole('button', { name: 'Create module' }).click();
    const row = page.getByTestId('module-row').filter({ hasText: name });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Add table' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill(`Keepers ${k}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Add table' }).click();
    await expect(page).toHaveURL(/\/tables\//);
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);

    await row.getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Remove its tables first')).toBeVisible();
    await expect(row).toBeVisible();
  });

  // the 32 px mouse Close box's left edge is 40 px from the dialog's: a title (spaced or one long word) must end before it
  for (const [kind, text] of [
    ['a long spaced title', 'Create a module for the Sample Operations workspace and give the whole team the right access from the start'],
    ['a title with no spaces', 'Create_a_module_for_the_Sample_Operations_workspace_and_give_the_whole_team_the_right_access_from_the_start'],
  ] as const) {
    for (const width of [1280, 1440]) {
      test(`${kind} ends clear of the Close box with a mouse @${width}`, async ({ page }) => {
        await signIn(page, 'alice', 'builder');
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);
        await page.getByRole('button', { name: 'New module' }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        await dialog.locator('[data-slot="dialog-title"]').evaluate((el, t) => {
          el.textContent = t;
        }, text);
        const edges = await dialog.evaluate((d) => {
          const title = d.querySelector('[data-slot="dialog-title"]')!;
          const range = document.createRange();
          range.selectNodeContents(title);
          return {
            right: Math.max(...[...range.getClientRects()].map((r) => r.right)),
            box: title.getBoundingClientRect().right,
            closeLeft: d.querySelector('[data-slot="dialog-close"]')!.getBoundingClientRect().left,
            lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
          };
        });
        expect(edges.lines).toBeGreaterThanOrEqual(2); // it reaches the right edge, so the clearance is what is measured
        expect(edges.right).toBeLessThanOrEqual(edges.closeLeft); // the last glyph
        expect(edges.box).toBeLessThanOrEqual(edges.closeLeft); // and the whole box
      });
    }
  }

  test('a wrapped dialog title has 20 px between lines and a one-line title keeps its 16 px of layout', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/modules`);
    await page.getByRole('button', { name: 'New module' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toHaveAttribute('data-state', 'open');
    await dialog.evaluate((d) => Promise.all(d.getAnimations({ subtree: true }).map((a) => a.finished))); // the open animation scales the box: measure the settled layout
    const title = dialog.locator('[data-slot="dialog-title"]');
    // the layout the title contributes (its own height plus its margins, never the animated box)
    const layout = () =>
      title.evaluate((el) => {
        const cs = getComputedStyle(el);
        const range = document.createRange();
        range.selectNodeContents(el);
        const tops = [...new Set([...range.getClientRects()].map((r) => Math.round(r.top)))].sort((a, b) => a - b);
        return { contribution: el.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom), lineHeight: cs.lineHeight, tops };
      });
    const one = await layout();
    expect(one.lineHeight).toBe('20px'); // leading-none was 16px
    expect(one.contribution).toBe(16); // one line: no dialog moves
    await title.evaluate((el) => {
      el.textContent = 'Create a module for the Sample Operations workspace and give the whole team the right access from the start';
    });
    const wrapped = await layout();
    expect(wrapped.tops.length).toBeGreaterThanOrEqual(2);
    expect(wrapped.tops[1] - wrapped.tops[0]).toBe(20); // the lines were flush (16 px) with leading-none
  });
});
