import { expect, type Locator, type Page } from '@playwright/test';

// Page-object helpers for the ops grid. Only the frozen hooks of 02-interfaces §11.3 plus visible text: role=grid,
// role=columnheader named by the label, rows with aria-label = display id (and data-row-id), body cells with
// data-column=<key>, data-value=<JSON raw> and aria-readonly. The header's "<label> column menu" button is DataGrid's.

export const rowByName = (page: Page, rowName: string): Locator =>
  page.locator('[role=row][data-row-id]', { has: page.locator('[data-column="name"]', { hasText: new RegExp(`^\\s*${escapeRe(rowName)}\\s*$`) }) });

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The cell of column `key` in the row whose `name` cell reads `rowName`. */
export function cell(page: Page, rowName: string, key: string): Locator {
  return rowByName(page, rowName).locator(`[data-column="${key}"]`);
}

/** The Action cell (the ops grid's own column, pinned at the right) of the row whose `name` cell reads `rowName`. */
export const actionCell = (page: Page, rowName: string): Locator => cell(page, rowName, '__action');

/**
 * Takes an action of the row from its Action cell: the named button when the action is the main one, else through "More actions"
 * (or the single menu of a narrow cell). The cell changes while the page loads (the rows first, then the access and the tasks: a row
 * with a second status column shows that column's Start until the tasks arrive, then the waiting action takes its place), so the
 * action is looked for again until it is reachable, and a miss fails in 30 s with what was in the cell instead of hanging.
 */
export async function takeRowAction(page: Page, rowName: string, action: string): Promise<void> {
  const c = actionCell(page, rowName);
  const exact = new RegExp(`^${escapeRe(action)}( on |$)`);
  await expect(async () => {
    const direct = c.getByRole('button', { name: exact });
    if (await direct.count()) {
      await direct.click({ timeout: 5_000 });
      return;
    }
    const more = c.getByRole('button', { name: /^More actions/ });
    expect(await more.count(), `no "${action}" in the Action cell yet`).toBeGreaterThan(0);
    await more.click({ timeout: 5_000 });
    const item = page.getByRole('menuitem', { name: action, exact: true });
    try {
      await item.click({ timeout: 2_000 });
    } catch (err) {
      await page.keyboard.press('Escape'); // not there (yet): close the menu and look again
      throw err;
    }
  }).toPass({ timeout: 30_000 });
}

/** The column header whose label is `label`. */
export function header(page: Page, label: string): Locator {
  return page.getByRole('columnheader', { name: label, exact: true });
}

/** Opens a header's column menu, chooses "Filter…" and resolves once the filter popover is showing. */
export async function openColumnFilter(page: Page, label: string): Promise<Locator> {
  await header(page, label).hover();
  await page.getByRole('button', { name: `${label} column menu` }).click();
  await page.getByRole('menuitem', { name: 'Filter…' }).click();
  const popover = page.getByRole('dialog', { name: `Filter ${label}` });
  await expect(popover).toBeVisible();
  return popover;
}

/** A filter chip whose text contains `text`. */
export function chip(page: Page, text: string): Locator {
  return page.getByTestId('filter-chip').filter({ hasText: text });
}

/** The `name` cells of the rendered (virtualized) rows, top to bottom. */
export async function gridRowNames(page: Page): Promise<string[]> {
  const names = await page.locator('[role=row][data-row-id] [data-column="name"]').allInnerTexts();
  return names.map((n) => n.trim());
}

/** Ticks (or unticks) the selection checkbox of the row whose `name` cell reads `rowName`. */
export async function toggleRowSelection(page: Page, rowName: string): Promise<void> {
  await rowByName(page, rowName).getByRole('checkbox', { name: 'Select row' }).click();
}

/** The header labels, left to right (the checkbox/select column and empty cells excluded; the multi-sort order digit is not part of the label). */
export async function headerLabels(page: Page): Promise<string[]> {
  const buttons = page.getByRole('columnheader').locator('button[data-slot="sort-button"]');
  return (await buttons.evaluateAll((els) => els.map((e) => {
    const c = e.cloneNode(true) as HTMLElement;
    c.querySelectorAll('[data-slot="sort-index"]').forEach((n) => n.remove());
    return (c.textContent ?? '').trim();
  })));
}

/** Scrolls the grid to the end of what is loaded, which triggers the next page. */
export async function scrollGridToBottom(page: Page): Promise<void> {
  await page.getByRole('grid').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
}

/** Rows loaded so far (the grid is virtualized, so this reads the virtual height / row height, not the DOM rows). */
export async function loadedRowCount(page: Page): Promise<number> {
  return page.getByRole('grid').locator('[role=rowgroup]').evaluate((el) => Math.round(parseFloat((el as HTMLElement).style.height) / 32));
}

/** The inline draft row ("+ New row"): the grid's row labelled "New row" (it has no display id yet). */
export const draftRow = (page: Page): Locator => page.locator('[role=row][aria-label="New row"]');

/** A cell of the inline draft row. */
export const draftCell = (page: Page, key: string): Locator => draftRow(page).locator(`[data-column="${key}"]`);

/** Opens the column's filter popover, ticks the given list values (by label), applies and waits for it to close. */
export async function applyListFilter(page: Page, label: string, values: string[], mode: 'Include' | 'Exclude' = 'Include'): Promise<void> {
  const popover = await openColumnFilter(page, label);
  if (mode === 'Exclude') await popover.getByRole('radio', { name: 'Exclude' }).click();
  for (const v of values) await popover.getByRole('checkbox', { name: new RegExp(escapeRe(v)) }).check();
  await popover.getByRole('button', { name: 'Apply' }).click();
  await expect(popover).toBeHidden();
}

/** Opens a checkbox column's popover, chooses Checked (`is_true`) or Not checked (`is_false`) and applies. */
export async function applyCheckboxFilter(page: Page, label: string, op: 'is_true' | 'is_false'): Promise<void> {
  const popover = await openColumnFilter(page, label);
  await popover.getByRole('radio', { name: op === 'is_true' ? 'Checked' : 'Not checked', exact: true }).click();
  await popover.getByRole('button', { name: 'Apply' }).click();
  await expect(popover).toBeHidden();
}

/** Opens the filter builder ("Filters" button in the bar above the grid) and returns its popover. */
export async function openBuilder(page: Page): Promise<Locator> {
  const builder = page.getByRole('dialog', { name: 'Filters', exact: true });
  if (!(await builder.isVisible())) await page.getByRole('button', { name: /^Filters\b/ }).click();
  await expect(builder).toBeVisible();
  return builder;
}

/** Closes the builder with Escape and waits until it is gone, so a following click or openBuilder never races the closing popover. */
export async function closeBuilder(page: Page): Promise<void> {
  const builder = page.getByRole('dialog', { name: 'Filters', exact: true });
  if (!(await builder.isVisible())) return;
  await page.keyboard.press('Escape');
  await expect(builder).toBeHidden();
}

/** The n-th (0-based) condition row of the open builder. */
export const builderRow = (page: Page, n: number): Locator => page.getByRole('dialog', { name: 'Filters', exact: true }).getByTestId('builder-row').nth(n);

/**
 * Adds a condition in the open builder: chooses the column and operator by label, then either fills the scalar input
 * (`value`) or ticks list values (`pick`, by label).
 */
export async function addBuilderRow(page: Page, spec: { column: string; op?: string; value?: string; pick?: string[] }): Promise<void> {
  const builder = await openBuilder(page);
  const before = await builder.getByTestId('builder-row').count();
  await builder.getByRole('button', { name: 'Add filter' }).click();
  const row = builderRow(page, before);
  await expect(row).toBeVisible();
  await row.getByLabel(/^Condition \d+ column$/).selectOption({ label: spec.column });
  if (spec.op) await row.getByLabel(/^Condition \d+ operator$/).selectOption({ label: spec.op });
  if (spec.value !== undefined) await row.locator('input').first().fill(spec.value);
  for (const v of spec.pick ?? []) await row.getByRole('checkbox', { name: new RegExp(escapeRe(v)) }).check();
}

/** The views dropdown in the page header (its label is the selected view's name, else "Views"). */
export const viewsMenu = (page: Page): Locator => page.getByTestId('views-menu');

/**
 * Waits until a closing Radix layer (dialog or menu) has handed control back: body pointer-events is no longer 'none' and no layer is still
 * exiting. With `focusTrigger` it also waits for the views trigger to hold focus again (the focus restore of the layer that just closed).
 * Clicking the trigger earlier lands while the exiting layer still blocks the page, and the click is swallowed or the menu it opens is closed
 * by the late focus restore.
 */
export async function settleAfterOverlay(page: Page, opts: { focusTrigger?: boolean } = {}): Promise<void> {
  await page.waitForFunction(
    (focusTrigger) => {
      if (document.body.style.pointerEvents === 'none') return false;
      if (document.querySelector('[role="dialog"][data-state="closed"], [role="menu"][data-state="closed"]')) return false;
      return !focusTrigger || document.activeElement === document.querySelector('[data-testid="views-menu"]');
    },
    opts.focusTrigger ?? false,
    { timeout: 5_000 },
  );
}

/** Opens the views dropdown and returns its menu. */
export async function openViewsMenu(page: Page): Promise<Locator> {
  await settleAfterOverlay(page);
  await viewsMenu(page).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  return menu;
}

/** Saves the current filters, sort and search as a new view through the menu's dialog and waits for it to be selected. */
export async function saveViewAs(page: Page, name: string, opts: { scope?: 'personal' | 'shared'; isDefault?: boolean } = {}): Promise<void> {
  const menu = await openViewsMenu(page);
  await menu.getByRole('menuitem', { name: 'Save as new view…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save as new view' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('View name').fill(name);
  if (opts.scope === 'shared') await dialog.getByRole('radio', { name: /^Shared/ }).check();
  if (opts.isDefault) await dialog.getByRole('checkbox', { name: 'Set as default' }).check();
  await dialog.getByRole('button', { name: 'Save view' }).click();
  await expect(dialog).toBeHidden();
  await expect(viewsMenu(page)).toHaveText(name);
}

/** Chooses a view in the views dropdown. */
export async function selectView(page: Page, name: string): Promise<void> {
  const menu = await openViewsMenu(page);
  await menu.getByRole('menuitemradio', { name: new RegExp(`^${escapeRe(name)}`) }).click();
  // choosing closes the menu; wait for it to be gone so a follow-up openViewsMenu does not click the trigger mid-close
  await expect(menu).toBeHidden();
  await expect(viewsMenu(page)).toHaveText(name);
}
