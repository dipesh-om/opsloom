import { expect, test, type Page } from '@playwright/test';
import { decodeFilters } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { applyCheckboxFilter, applyListFilter, cell, gridRowNames, header, openColumnFilter } from '../../support/grid';
import { makeEveryTypeTable, seedManyRows, USER_ID, type EveryTypeTable } from '../../support/every-type-table';
import { memberLabel, nameFor, nameRe } from '../../support/tenant';

// track-g Task 7: the header menu and the filter popover, which stays open until applied, closed or clicked outside,
// with facet lists that cascade on the other filters. Default order is newest first: cherry, Apple pie, banana, grape, apple.
const ALL = ['cherry', 'Apple pie', 'banana', 'grape', 'apple'];
const USER_CAROL = USER_ID.carol;
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const filtersInUrl = (page: Page) => decodeFilters(new URL(page.url()).searchParams.get('f')!);

async function openGrid(page: Page, fx: EveryTypeTable) {
  await signIn(page, 'alice', 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] column filter popover @full', () => {
  test('regression: the popover opened from the header menu stays open', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await header(page, 'Stage').hover();
    await page.getByRole('button', { name: 'Stage column menu' }).click();
    await page.getByRole('menuitem', { name: 'Filter…' }).click();
    const pop = page.getByRole('dialog', { name: 'Filter Stage' });
    await expect(pop).toBeVisible();
    await page.waitForTimeout(1000); // v2 closed it immediately
    await expect(pop).toBeVisible();
    await pop.getByRole('searchbox').fill('Al');
    await expect(pop).toBeVisible(); // the facet refetch does not remount or close it
    await expect(pop.getByRole('checkbox', { name: /Alpha/ })).toBeVisible();
    await expect(pop.getByRole('checkbox', { name: /Beta/ })).toHaveCount(0);
    await pop.getByRole('checkbox', { name: /Alpha/ }).check();
    await expect(pop).toBeVisible();
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('keyboard path (Alt+ArrowDown on a cell) also stays open', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await cell(page, 'apple', 'stage').click();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitem').first()).toBeFocused(); // typeahead only works once the menu has taken focus
    await page.keyboard.press('F'); // typeahead onto "Filter…"
    await expect(page.getByRole('menuitem', { name: /^Filter/ })).toBeFocused(); // the menu moves focus in a setTimeout: Enter must not beat it
    await page.keyboard.press('Enter');
    const pop = page.getByRole('dialog', { name: 'Filter Stage' });
    await expect(pop).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(pop).toBeVisible();
  });

  test('outside click and Esc close without applying', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let pop = await openColumnFilter(page, 'Stage');
    await pop.getByRole('checkbox', { name: /Beta/ }).check();
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    expect(await gridRowNames(page)).toEqual(ALL);
    expect(new URL(page.url()).searchParams.get('f')).toBeNull();

    pop = await openColumnFilter(page, 'Stage');
    await pop.getByRole('checkbox', { name: /Beta/ }).check();
    await page.getByRole('grid').click({ position: { x: 700, y: 450 } });
    await expect(pop).toBeHidden();
    expect(await gridRowNames(page)).toEqual(ALL);
    // and the close button
    pop = await openColumnFilter(page, 'Stage');
    await pop.getByRole('button', { name: 'Close filter' }).click();
    await expect(pop).toBeHidden();
  });

  test('cascading values: after Done = checked, other lists show only remaining values with counts', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    const pop = await openColumnFilter(page, 'Owner');
    await expect(pop.getByRole('checkbox')).toHaveText([new RegExp(`${nameFor('carol')}.*2$`)]);
  });

  test("the column's own list still shows all its values while it is filtered", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    const pop = await openColumnFilter(page, 'Stage');
    await expect(pop.getByRole('checkbox')).toHaveText([/Alpha\s*2/, /Beta\s*1/, /Gamma\s*1/, /\(Empty\)\s*1/]);
    await expect(pop.getByRole('checkbox', { name: /Alpha/ })).toHaveAttribute('aria-checked', 'true');
  });

  test('link column lists linked row titles and filters by row id (v2 bug)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Vendor', ['V1 Acme']);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'vendor', op: 'in', value: [fx.vendorRows.V1] }]);
  });

  test('(Empty) filters to empty cells', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['(Empty)']);
    await expect.poll(() => gridRowNames(page)).toEqual(['banana']);
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'stage', op: 'in', value: [null] }]);
  });

  test('Exclude turns the list into not_in', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha'], 'Exclude');
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'stage', op: 'not_in', value: ['a'] }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'banana', 'grape']);
  });

  test('Clear removes the column filter', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    const pop = await openColumnFilter(page, 'Stage');
    await pop.getByRole('button', { name: 'Clear' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
  });

  test('number range and relative date presets', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let pop = await openColumnFilter(page, 'Amount');
    await pop.getByLabel('Operator').selectOption('between');
    await pop.getByLabel('Amount from').fill('10');
    await pop.getByLabel('Amount to').fill('20');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'amount', op: 'between', value: [10, 20] }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'grape', 'apple']);

    pop = await openColumnFilter(page, 'Due');
    await pop.getByLabel('Operator').selectOption('eq');
    await pop.getByLabel('Relative date').selectOption('last_7_days');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => filtersInUrl(page)).toEqual([
      { column: 'amount', op: 'between', value: [10, 20] },
      { column: 'due', op: 'eq', value: { relative: 'last_7_days' } },
    ]);
    await expect(page.getByText('Rows could not be loaded')).toHaveCount(0);
  });

  test('relative date presets select the right rows (dates set relative to today)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    // the seed dates are fixed; make them relative to today (in the browser's zone, Asia/Kolkata) so the assertion never rots
    const api = await apiAs('alice');
    const day = (offset: number) => {
      const d = new Date(Date.now() + offset * 86_400_000);
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    };
    const listed = await api.get<{ rows: { id: string; version: number }[] }>(`/v1/tables/${fx.itemsId}/rows`, { limit: '100' });
    const version = new Map(listed.rows.map((r) => [r.id, r.version]));
    const setDue = async (name: string, due: string | null) => {
      const id = fx.rows[name]!;
      await api.patch(`/v1/tables/${fx.itemsId}/rows/${id}`, { values: { due }, expectedVersion: version.get(id)! });
    };
    await setDue('grape', day(0));
    await setDue('apple', day(-3));
    await setDue('Apple pie', day(-40));
    await setDue('cherry', day(10));
    await openGrid(page, fx);
    for (const [preset, rows] of [['today', ['grape']], ['last_7_days', ['grape', 'apple']]] as const) {
      const pop = await openColumnFilter(page, 'Due');
      await pop.getByLabel('Operator').selectOption('eq');
      await pop.getByLabel('Relative date').selectOption(preset);
      await pop.getByRole('button', { name: 'Apply' }).click();
      await expect(pop).toBeHidden();
      await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'due', op: 'eq', value: { relative: preset } }]);
      await expect.poll(() => gridRowNames(page)).toEqual(rows);
    }
  });

  test('a between with the low end after the high end cannot be applied', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const pop = await openColumnFilter(page, 'Amount');
    await pop.getByLabel('Operator').selectOption('between');
    await pop.getByLabel('Amount from').fill('30');
    await pop.getByLabel('Amount to').fill('10');
    await expect(pop.getByRole('alert')).toHaveText('The first value must not be after the second');
    await expect(pop.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await pop.getByLabel('Amount from').fill('5');
    await expect(pop.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  test('text column: an operator, and Pick from list switches to the values', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let pop = await openColumnFilter(page, 'Name');
    await pop.getByLabel('Name value').fill('apple');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'name', op: 'contains', value: 'apple' }]);
    pop = await openColumnFilter(page, 'Name');
    await pop.getByRole('button', { name: 'Pick from list' }).click();
    await pop.getByRole('checkbox', { name: /banana/ }).check();
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'name', op: 'in', value: ['banana'] }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['banana']);
  });

  test('multi-select column filters with has_any', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Tags', ['z']);
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'tags', op: 'has_any', value: ['z'] }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie']);
  });

  test('partial facets ask for a search term', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await page.route('**/v1/tables/*/facets/*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ values: [], partial: true }) }));
    const pop = await openColumnFilter(page, 'Stage');
    await expect(pop.getByText('Too many values — type to search')).toBeVisible();
  });

  test('closing the popover by clicking another control leaves the focus on that control', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    // stands in for the toolbar search box (Task 10): any control outside the grid and the popover
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'probe';
      input.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:60;width:160px';
      document.body.appendChild(input);
    });
    const pop = await openColumnFilter(page, 'Stage');
    await page.locator('#probe').click();
    await expect(pop).toBeHidden();
    await expect(page.locator('#probe')).toBeFocused();
    // Esc still hands the focus back to the grid
    const again = await openColumnFilter(page, 'Stage');
    await page.keyboard.press('Escape');
    await expect(again).toBeHidden();
    await expect(page.getByRole('grid')).toBeFocused();
  });

  test('datetime "is on" filters the whole day and has no "is not on"', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let pop = await openColumnFilter(page, 'At');
    const labels = await pop.getByLabel('Operator').locator('option').allTextContents();
    expect(labels).toContain('is on');
    expect(labels).not.toContain('is not on');
    await pop.getByLabel('Operator').selectOption('eq');
    await pop.getByLabel('At value').fill('2026-09-27'); // apple 01:30 and grape 15:30 IST that day
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'at', op: 'between', value: ['2026-09-26T18:30:00.000Z', '2026-09-27T18:29:59.999Z'] }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['grape', 'apple']);
    pop = await openColumnFilter(page, 'At'); // reopens as "is on" that day
    await expect(pop.getByLabel('Operator')).toHaveValue('eq');
    await expect(pop.getByLabel('At value')).toHaveValue('2026-09-27');
  });

  test('chosen values that cascaded out of the list keep their names (link and member)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Vendor', ['V1 Acme']);
    await applyListFilter(page, 'Owner', [memberLabel('carol')]);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await applyCheckboxFilter(page, 'Done', 'is_false'); // Alpha rows are all done: no row is left, so V1 and Carol drop out of the lists
    await expect.poll(() => gridRowNames(page)).toEqual([]);
    let pop = await openColumnFilter(page, 'Vendor');
    await expect(pop.getByRole('checkbox', { name: /V1 Acme/ })).toHaveAttribute('aria-checked', 'true');
    await expect(pop.getByText(fx.vendorRows.V1)).toHaveCount(0);
    await pop.getByRole('button', { name: 'Close filter' }).click();
    pop = await openColumnFilter(page, 'Owner');
    await expect(pop.getByRole('checkbox', { name: nameRe('carol') })).toHaveAttribute('aria-checked', 'true');
    await expect(pop.getByText(USER_CAROL)).toHaveCount(0);
  });

  test('multi-select can be filtered on empty and not empty, and reopens with that choice', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let pop = await openColumnFilter(page, 'Tags');
    await pop.getByLabel('Operator').selectOption('is_empty');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'tags', op: 'is_empty' }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'banana']);
    pop = await openColumnFilter(page, 'Tags');
    await expect(pop.getByLabel('Operator')).toHaveValue('is_empty');
    await pop.getByLabel('Operator').selectOption('is_not_empty');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'tags', op: 'is_not_empty' }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'grape', 'apple']);
  });

  test('list hints: typing a search is not "too many"; a full list says more may exist', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    let partial = true;
    await page.route('**/v1/tables/*/facets/*', (route) => {
      const values = partial ? [] : Array.from({ length: 200 }, (_, i) => ({ value: `v${i}`, label: `Value ${i}`, count: 1 }));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ values, partial }) });
    });
    const pop = await openColumnFilter(page, 'Stage');
    await expect(pop.getByText('Too many values — type to search')).toBeVisible();
    await pop.getByRole('searchbox').fill('Al');
    await expect(pop.getByText('Too many values — type to search')).toHaveCount(0);
    partial = false;
    await pop.getByRole('searchbox').fill('Alp');
    await expect(pop.getByText('Showing the first 200 values — type to search for others')).toBeVisible();
  });
});

// OPS-GRID-CTRL-END-NOT-SIDEWAYS: Ctrl+End jumps to the last row; with enough rows that row is not drawn yet, and the grid used to scroll down but not sideways to the last column.
// 80 extra rows make the last row far below the drawn window (with 5 rows it is always drawn and the bug never shows).
test.describe('[ops-ui] Ctrl+End scrolls to the last column @core', () => {
  for (const width of [820, 1440] as const) {
    for (const pinned of [false, true]) {
      test(`at ${width} px${pinned ? ' with Name pinned left' : ''}, Ctrl+End from the first row brings the last column fully into view`, async ({ page }) => {
        const fx = await makeEveryTypeTable();
        await seedManyRows(fx, 80);
        await page.setViewportSize({ width, height: 900 });
        // not openGrid(): it waits for 'apple', the oldest row, which is the last of 85 (newest first) and never drawn
        await signIn(page, 'alice', 'ops');
        await page.goto(tableUrl(fx.itemsId));
        await expect(page.locator('[role=gridcell][data-column="name"]').first()).toBeVisible();
        if (pinned) {
          await header(page, 'Name').hover();
          await page.getByRole('button', { name: 'Name column menu' }).click();
          await page.getByRole('menuitem', { name: 'Pin left' }).click();
          await expect(page.getByRole('menu')).toHaveCount(0);
        }
        await page.locator('[role=gridcell][data-column="name"]').first().click();
        await expect(page.locator('[role=grid]:focus')).toHaveCount(1);
        await page.keyboard.press('Control+End');
        await expect
          .poll(() =>
            page.evaluate(() => {
              const grid = document.querySelector<HTMLElement>('[role=grid]:focus');
              const active = grid?.getAttribute('aria-activedescendant');
              const el = active ? document.getElementById(active) : null;
              if (!grid || !el) return null;
              const box = el.getBoundingClientRect();
              const edge = grid.getBoundingClientRect();
              return { sideways: grid.scrollLeft > 0, down: grid.scrollTop > 0, inside: box.right <= edge.right + 1 && box.left >= edge.left - 1 };
            }),
          )
          .toEqual({ sideways: true, down: true, inside: true });
      });
    }
  }
});

// OPS-GRID-CTRL-HOME-SIDEWAYS: Ctrl+Home goes to the first (pinned checkbox) column, which the active-cell scroll leaves alone, so the grid stayed scrolled far right with ID hidden.
// Set up without openGrid(): it waits for 'apple', the oldest of the 85 rows, which is never drawn.
test.describe('[ops-ui] Ctrl+Home scrolls back to the first column @core', () => {
  for (const width of [820, 1440] as const) {
    for (const pinned of [false, true]) {
      test(`at ${width} px${pinned ? ' with Name pinned left' : ''}, Ctrl+Home after Ctrl+End leaves the grid scrolled to the start`, async ({ page }) => {
        const fx = await makeEveryTypeTable();
        await seedManyRows(fx, 80);
        await page.setViewportSize({ width, height: 900 });
        await signIn(page, 'alice', 'ops');
        await page.goto(tableUrl(fx.itemsId));
        await expect(page.locator('[role=gridcell][data-column="name"]').first()).toBeVisible();
        if (pinned) {
          await header(page, 'Name').hover();
          await page.getByRole('button', { name: 'Name column menu' }).click();
          await page.getByRole('menuitem', { name: 'Pin left' }).click();
          await expect(page.getByRole('menu')).toHaveCount(0);
        }
        await page.locator('[role=gridcell][data-column="name"]').first().click();
        await expect(page.locator('[role=grid]:focus')).toHaveCount(1);
        const scrollLeft = () => page.evaluate(() => document.querySelector<HTMLElement>('[role=grid]:focus')?.scrollLeft ?? null);
        await page.keyboard.press('Control+End');
        await expect.poll(scrollLeft).toBeGreaterThan(0);
        await page.keyboard.press('Control+Home');
        await expect.poll(scrollLeft).toBe(0);
      });
    }
  }
});

// OPS-GRID-EMPTY-SELECT-ALL-TABSTOP: an empty grid has nothing to select, so Tab from the grid goes past the header's Select-all checkbox.
test.describe('[ops-ui] empty grid Tab @core', () => {
  test('Tab from an empty grid does not stop on Select all rows', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows/archive`, { rowIds: Object.values(fx.rows) });
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const grid = page.locator('[role=grid]').first();
    await expect(grid).toBeVisible();
    await expect(page.locator('[role=gridcell]')).toHaveCount(0);
    await grid.focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).not.toBe('Select all rows');
  });
});

// OPS-GRID-ACTIVE-CELL-COLUMN-JUMP: hiding a column left of the active cell must leave the active cell on the same column, not on the one that took its index.
test.describe('[ops-ui] active cell survives a hidden column @core', () => {
  test('hiding Name, left of the active Amount cell, keeps the active cell on Amount', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 1440, height: 900 });
    await openGrid(page, fx);
    await cell(page, 'apple', 'amount').click();
    const activeColumn = () =>
      page.evaluate(() => {
        const id = document.querySelector<HTMLElement>('[role=grid]')?.getAttribute('aria-activedescendant');
        return (id ? document.getElementById(id) : null)?.getAttribute('data-column') ?? null;
      });
    await expect.poll(activeColumn).toBe('amount');
    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect(header(page, 'Name')).toHaveCount(0);
    await page.locator('[role=grid]').focus(); // aria-activedescendant is only set while the grid has the focus, and the menu click took it
    await expect.poll(activeColumn).toBe('amount');
  });

  // OPS-GRID-PINNED-SCROLL-INTO-VIEW: hiding a column shrinks the grid and the browser moves scrollLeft: the active cell was left under the sticky columns.
  for (const pinName of [false, true]) {
    test(`at 820 px${pinName ? ' with Name pinned' : ''}, hiding the column right of the active Phone cell leaves it clear of the sticky columns`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await page.setViewportSize({ width: 820, height: 900 });
      await openGrid(page, fx);
      if (pinName) {
        await header(page, 'Name').hover();
        await page.getByRole('button', { name: 'Name column menu' }).click();
        await page.getByRole('menuitem', { name: 'Pin left' }).click();
        await expect(page.getByRole('menu')).toHaveCount(0);
      }
      await cell(page, 'apple', 'name').click();
      await expect(page.locator('[role=grid]:focus')).toHaveCount(1);
      for (let i = 0; i < 12; i++) {
        const col = await page.evaluate(() => {
          const id = document.querySelector<HTMLElement>('[role=grid]')?.getAttribute('aria-activedescendant');
          return (id ? document.getElementById(id) : null)?.getAttribute('data-column') ?? null;
        });
        if (col === 'phone') break;
        await page.keyboard.press('ArrowRight');
      }
      await header(page, 'Price').hover();
      await page.getByRole('button', { name: 'Price column menu' }).click();
      await page.getByRole('menuitem', { name: 'Hide column' }).click();
      await expect(header(page, 'Price')).toHaveCount(0);
      await page.locator('[role=grid]').focus();
      await expect(async () => {
        const at = await page.evaluate(() => {
          const grid = document.querySelector<HTMLElement>('[role=grid]')!;
          const id = grid.getAttribute('aria-activedescendant');
          const el = id ? document.getElementById(id) : null;
          if (!el) return null;
          let edge = grid.getBoundingClientRect().left;
          for (const c of grid.querySelectorAll<HTMLElement>('[role=gridcell],[role=columnheader]')) {
            if (getComputedStyle(c).position === 'sticky') edge = Math.max(edge, c.getBoundingClientRect().right);
          }
          const box = el.getBoundingClientRect();
          return { col: el.getAttribute('data-column'), left: box.left, right: box.right, edge, gridRight: grid.getBoundingClientRect().right };
        });
        expect(at, 'the grid has an active cell').not.toBeNull();
        expect(at!.col).toBe('phone');
        expect(at!.left, 'starts at or after the sticky columns').toBeGreaterThanOrEqual(at!.edge - 0.5);
        expect(at!.right, 'ends inside the grid').toBeLessThanOrEqual(at!.gridRight + 0.5);
      }).toPass();
    });
  }
});

// The grid scrolls sideways to keep the keyboard-active cell in view, but a pinned column is sticky: a cell scrolled to the left edge sat under it, ring hidden.
test.describe('[ops-ui] active cell beside a pinned column @core', () => {
  test('at 820 px, walking left with the keyboard never leaves the active cell under the pinned column', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 820, height: 900 });
    await openGrid(page, fx);
    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await page.getByRole('menuitem', { name: 'Pin left' }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await cell(page, 'apple', 'name').click();
    await expect(page.locator('[role=grid]:focus')).toHaveCount(1);
    await page.keyboard.press('End'); // the last column: the grid scrolls right
    const clear = () =>
      page.evaluate(() => {
        const grid = document.querySelector<HTMLElement>('[role=grid]:focus');
        const active = grid?.getAttribute('aria-activedescendant');
        const el = active ? document.getElementById(active) : null;
        const pinned = grid?.querySelector<HTMLElement>('[role=gridcell][data-column="name"]');
        if (!grid || !el || !pinned) return null;
        return { active: el.getBoundingClientRect().left, edge: pinned.getBoundingClientRect().right, col: el.getAttribute('data-column') };
      });
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('ArrowLeft');
      const at = await clear();
      expect(at, 'the grid has an active cell').not.toBeNull();
      if (at!.col === 'name') break; // the pinned cell itself
      expect(at!.active, `the active ${at!.col} cell starts at or after the pinned edge`).toBeGreaterThanOrEqual(at!.edge - 0.5);
    }
  });
});

// Typeahead sent while the menu is still fading in picks nothing and Enter then takes the first item (Sort): focus "Filter…" itself and wait until it has the focus.
const pickFilter = async (page: Page) => {
  const item = page.getByRole('menuitem', { name: 'Filter…' });
  await item.focus();
  await expect(item).toBeFocused();
  await page.keyboard.press('Enter');
};

// A small @core set: the keyboard menu must name the column the cell is in once a column is pinned (the pinned one is drawn first).
test.describe('[ops-ui] column menu with a pinned column @core', () => {
  test('with a later column pinned, the keyboard menu is for the column of the cell, not another one', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await header(page, 'Stage').hover();
    await page.getByRole('button', { name: 'Stage column menu' }).click();
    await page.getByRole('menuitem', { name: 'Pin left' }).click(); // Stage is drawn first now, ahead of Name
    await expect(page.getByRole('menu')).toHaveCount(0); // let the menu finish closing: it hands focus back to its trigger as it goes
    for (const [key, label] of [['name', 'Name'], ['stage', 'Stage']] as const) {
      await cell(page, 'apple', key).click();
      await expect(page.locator('[role=grid]:focus')).toHaveCount(1); // the grid has the focus, not a header trigger
      await page.keyboard.press('Alt+ArrowDown');
      await expect(page.getByRole('menu')).toBeVisible();
      await expect(page.getByRole('menuitem').first()).toBeFocused();
      await pickFilter(page);
      await expect(page.getByRole('dialog', { name: `Filter ${label}` })).toBeVisible(); // not the filter of a neighbour
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    // the arrow keys walk the columns in the order drawn (tick box, Stage, ID, Name): from the pinned Stage cell, ArrowRight is ID, then Name
    await cell(page, 'apple', 'stage').click();
    await expect(page.locator('[role=grid]:focus')).toHaveCount(1);
    for (const label of ['ID', 'Name']) {
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Alt+ArrowDown');
      await expect(page.getByRole('menu')).toBeVisible();
      await expect(page.getByRole('menuitem').first()).toBeFocused();
      await pickFilter(page);
      await expect(page.getByRole('dialog', { name: `Filter ${label}` })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('[role=grid]:focus')).toHaveCount(1); // the grid has the focus back, still on the cell just left
    }
  });
});
