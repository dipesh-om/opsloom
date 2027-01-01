import { expect, test, type Page } from '@playwright/test';
import { apiAs } from '../../support/api';
import { signIn } from '../../support/auth';
import { axeAndShot } from '../../support/axe-shot';
import { makeOverdueFixture, type OverdueFixture } from '../../support/migration-overdue';
import { pickOption } from '../../support/select';

// MIG1-T5: the "Overdue at migration" queue in ops. Runs adopted with overduePolicy 'hold' wait here until a person with
// `migration_overdue_manage` restarts their timers. Set-up goes through the platform API only (support/migration-overdue.ts).
const WIDTHS = [1440, 1024, 375] as const;
const url = (fx: OverdueFixture) => `/${fx.slug}/migration-overdue`;
const item = (page: Page, runId: string) => page.locator(`[data-testid="overdue-item"][data-run-id="${runId}"]`);

/** No horizontal scroll, and every control of the page (filters and list; the shell's own header is not ours) at least 44 px tall on a phone. */
async function expectPhoneLayout(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const body = page.getByTestId('overdue-body');
  for (const control of [...(await body.getByRole('button').all()), ...(await body.getByRole('combobox').all())]) {
    if (!(await control.isVisible())) continue;
    // controls animate their height when the viewport changes: wait for the settled size
    await expect.poll(async () => (await control.boundingBox())!.height, { message: await control.innerText() }).toBeGreaterThanOrEqual(44);
  }
}

test.describe('[ops-ui] overdue at migration queue (MIG1-T5) @core', () => {
  test.setTimeout(180_000);

  test('overdue queue lists held runs and filters by workflow', async ({ page }) => {
    const fx = await makeOverdueFixture();
    // the owner: a member who only holds the permission cannot read workflow names (the workflow list shows what one may run or design)
    await signIn(page, 'alice', 'ops');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(fx));
    await expect(page.getByRole('heading', { name: 'Overdue at migration' })).toBeVisible();
    await expect(page.getByTestId('overdue-item')).toHaveCount(3);
    // oldest first: A1 (5 h in state), B1 (4 h), A2 (3 h)
    expect(await page.getByTestId('overdue-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-run-id')))).toEqual([fx.runs.a1.runId, fx.runs.b1.runId, fx.runs.a2.runId]);
    const first = item(page, fx.runs.a1.runId);
    await expect(first).toContainText(fx.workflows.a.name);
    await expect(first).toContainText('review');
    await expect(first.locator('time')).toBeVisible();
    // each item opens its record
    await expect(first.getByRole('link').first()).toHaveAttribute('href', `/${fx.slug}/t/${fx.tableId}/r/${fx.runs.a1.rowId}`);

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await expect(page.getByTestId('overdue-item')).toHaveCount(3);
      if (width < 600) await expectPhoneLayout(page);
      await axeAndShot(page, 'migration-overdue-list', width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await pickOption(page, 'Workflow', fx.workflows.b.name);
    await expect(page).toHaveURL(new RegExp(`workflow=${fx.workflows.b.id}`));
    await expect(page.getByTestId('overdue-item')).toHaveCount(1);
    await expect(item(page, fx.runs.b1.runId)).toBeVisible();

    // the filter is in the URL: it survives a reload, and Back undoes it
    await page.reload();
    await expect(page.getByTestId('overdue-item')).toHaveCount(1);
    await page.goBack();
    await expect(page.getByTestId('overdue-item')).toHaveCount(3);

    await pickOption(page, 'Workflow', fx.workflows.a.name);
    await expect(page.getByTestId('overdue-item')).toHaveCount(2);
    // age: the held runs are overdue for about 2 to 4 hours, so "at least a day" matches none of them
    await pickOption(page, 'Overdue for', 'At least 1 day');
    await expect(page).toHaveURL(/minAgeHours=24/);
    await expect(page.getByText('No runs match')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.getByTestId('overdue-item')).toHaveCount(3);
  });

  test('restart timers removes the item and shows a toast', async ({ page }) => {
    const fx = await makeOverdueFixture();
    await signIn(page, fx.manager, 'ops');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(fx));
    await expect(page.getByTestId('overdue-item')).toHaveCount(3);

    // the live region announces the count; rows are told apart by name (two runs share a workflow name)
    const live = page.getByTestId('overdue-live');
    await expect(live).toHaveText('3 runs overdue');
    const buttonNames = await page.getByTestId('overdue-item').getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(new Set(buttonNames).size, buttonNames.join(' | ')).toBe(3);
    const linkNames = await page.getByTestId('overdue-item').getByRole('link').evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()));
    expect(new Set(linkNames).size, linkNames.join(' | ')).toBe(3);

    const target = item(page, fx.runs.a1.runId);
    await target.getByRole('button', { name: 'Restart timers' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText("Timers start from now. This can't be undone.");
    // cancelling changes nothing
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(target).toBeVisible();

    await target.getByRole('button', { name: 'Restart timers' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Restart timers' }).click();
    await expect(page.getByText('Timers restarted').first()).toBeVisible();
    await expect(target).toHaveCount(0);
    await expect(page.getByTestId('overdue-item')).toHaveCount(2);
    // the manager cannot read workflow names, so the table names the run
    await expect(live).toContainText(`Timers restarted for Cases / ${fx.tableName}`);
    await expect(live).toContainText('2 runs overdue');
    // focus moves to the next item's link when its row goes away
    await expect(item(page, fx.runs.b1.runId).getByRole('link')).toBeFocused();
    const alice = await apiAs('alice');
    const left = await alice.get<{ items: { runId: string }[] }>(`/v1/workspaces/${fx.slug}/migration/overdue`);
    expect(left.items.map((i) => i.runId).sort()).toEqual([fx.runs.a2.runId, fx.runs.b1.runId].sort());

    // restarting the rest leaves the empty state, which passes axe at all three widths
    // the last row goes first: focus falls back to the previous item, and to the list region once nothing is left
    for (const [run, focus] of [[fx.runs.a2, 'previous'], [fx.runs.b1, 'region']] as const) {
      await item(page, run.runId).getByRole('button', { name: 'Restart timers' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Restart timers' }).click();
      await expect(item(page, run.runId)).toHaveCount(0);
      if (focus === 'region') await expect(page.getByTestId('overdue-region')).toBeFocused();
      else await expect(page.getByTestId('overdue-item').first().getByRole('link')).toBeFocused();
    }
    await expect(page.getByText('Nothing overdue from the migration.')).toBeVisible();
    await expect(live).toContainText('No runs overdue');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      if (width < 600) await expectPhoneLayout(page);
      await axeAndShot(page, 'migration-overdue-empty', width);
    }
  });

  test('link hidden without permission', async ({ page }) => {
    const fx = await makeOverdueFixture();
    await page.setViewportSize({ width: 1440, height: 900 });
    const link = page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Overdue at migration' });

    // a member without the permission: no link
    await signIn(page, fx.plain, 'ops');
    await page.goto(`/${fx.slug}/tasks`);
    await expect(page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'My tasks' })).toBeVisible();
    await expect(link).toHaveCount(0);

    // the role holder and the owner see it, and it opens the queue
    for (const user of [fx.manager, 'alice'] as const) {
      await page.context().clearCookies();
      await signIn(page, user, 'ops');
      await page.goto(`/${fx.slug}/tasks`);
      await expect(link, user).toBeVisible();
    }
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/${fx.slug}/migration-overdue`));
    await expect(page.getByRole('heading', { name: 'Overdue at migration' })).toBeVisible();
  });

  test('a member without the permission opening the URL sees no access and sends no request', async ({ page }) => {
    const fx = await makeOverdueFixture();
    await page.setViewportSize({ width: 1440, height: 900 });
    const overdueCalls: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/migration/overdue')) overdueCalls.push(`${r.method()} ${r.url()}`); });
    await signIn(page, fx.plain, 'ops');
    await page.goto(url(fx));
    await expect(page.getByText("You don't have access to Overdue at migration")).toBeVisible();
    await expect(page.getByText(/ask a workspace admin/i)).toBeVisible();
    await expect(page.getByTestId('overdue-item')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    // give a stray query time to leave before asserting that none did
    await page.waitForTimeout(1500);
    expect(overdueCalls).toEqual([]);
    await axeAndShot(page, 'migration-overdue-no-access', 1440);
    await page.setViewportSize({ width: 375, height: 800 });
    await axeAndShot(page, 'migration-overdue-no-access', 375);
  });

  test('a refused restart explains itself and refreshes the list', async ({ page }) => {
    const fx = await makeOverdueFixture();
    await signIn(page, fx.manager, 'ops');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(fx));
    await expect(page.getByTestId('overdue-item')).toHaveCount(3);

    const restart = async (runId: string) => {
      await item(page, runId).getByRole('button', { name: 'Restart timers' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Restart timers' }).click();
    };
    const refuse = (status: number, code: string, message: string, details?: unknown) =>
      page.route('**/migration/restart-timers', (route) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code, message, ...(details ? { details } : {}) }) }));

    // 409 not_overdue: someone else restarted it first (done for real through the API, the mock answers as the server would)
    await (await apiAs(fx.manager)).post(`/v1/runs/${fx.runs.a1.runId}/migration/restart-timers`);
    await refuse(409, 'conflict', 'This run has no held timers to restart', { reason: 'not_overdue' });
    const refetched = page.waitForResponse((r) => r.url().includes('/migration/overdue') && r.request().method() === 'GET');
    await restart(fx.runs.a1.runId);
    await expect(page.getByText('Already restarted. The list was refreshed.').first()).toBeVisible();
    await refetched;
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(item(page, fx.runs.a1.runId)).toHaveCount(0);
    await expect(page.getByTestId('overdue-item')).toHaveCount(2);

    // 403: the permission was withdrawn meanwhile; the server's own words are not shown
    await page.unroute('**/migration/restart-timers');
    await refuse(403, 'forbidden', 'internal permission detail migration_overdue_manage');
    await restart(fx.runs.b1.runId);
    await expect(page.getByText("You don't have permission to restart timers.").first()).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.getByText('internal permission detail')).toHaveCount(0);
    await expect(item(page, fx.runs.b1.runId)).toBeVisible();

    // anything else: a generic line, not the raw text
    await page.unroute('**/migration/restart-timers');
    await refuse(500, 'internal', 'pg: relation exploded');
    await restart(fx.runs.b1.runId);
    await expect(page.getByText('The timers could not be restarted. Try again.').first()).toBeVisible();
    await expect(page.getByText('relation exploded')).toHaveCount(0);
  });
});
