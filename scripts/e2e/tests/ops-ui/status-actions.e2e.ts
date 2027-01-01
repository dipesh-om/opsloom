import { expect, test, type Page, type Request } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { actionCell, cell, takeRowAction, toggleRowSelection } from '../../support/grid';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// track-g Task 12: status columns (pill + action menu) and the take-action flow with the pipeline checklist.
// Engine-gated: the fixture `makeEveryTypeTable({withWorkflow: true})` binds workflow `approval` (states Draft → Review →
// Approved; `submit` has a form with a `note` field; `approve` has the check amount_ok "Amount over limit" (block, amount > 1000)
// and the warning check weekend "Weekend approval") to column `status`, and workflow `compliance` to column `compliance`
// when asked. It is completed when Track D's endpoints exist on the branch (see every-type-table.ts).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

/**
 * Takes an action of the row from the grid's Action column (the Status cell is the pill only). The named button is the row's first action;
 * the rest, and a second status column's Start, are under "More actions".
 */
const takeAction = (page: Page, rowName: string, action: string) => takeRowAction(page, rowName, action);

/** Starts the `approval` run of a row through the API: the fixture binds it with a manual start, so a row reads "Not started" until then. */
async function startApproval(fx: EveryTypeTable, rowName: string, stage: 'draft' | 'review' = 'draft'): Promise<void> {
  const api = await apiAs('alice');
  const run = await api.post<{ id: string }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[rowName]}/runs/${fx.columns.status!.id}`, { input: {} });
  if (stage === 'review') await api.post(`/v1/runs/${run.id}/transitions/submit`, { input: { note: 'ready' } });
}

async function open(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') {
  await signIn(page, user, 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.describe('[ops-ui] status columns and take action @full', () => {
  test('a row without a run shows Not started and Start', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await open(page, fx);
    await expect(cell(page, 'apple', 'status')).toContainText('Not started');
    await takeAction(page, 'apple', 'Start Approval');
    await expect(cell(page, 'apple', 'status')).toContainText('Draft');
  });

  test('two status columns on one row are independent', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await open(page, fx);
    // one Action column for both: the first Start is the button; once the first run is started the second Start is under More actions
    await takeAction(page, 'apple', 'Start Approval');
    await expect(actionCell(page, 'apple').getByRole('button', { name: /^Submit on / })).toBeVisible(); // the first run's task has loaded: Submit is the button now
    await takeAction(page, 'apple', 'Start Compliance'); // the second status column's Start, under More actions
    await expect(cell(page, 'apple', 'status')).toContainText('Draft');
    await expect(cell(page, 'apple', 'compliance')).toContainText('Draft');
    await takeAction(page, 'apple', 'Submit');
    await page.getByRole('dialog').getByLabel('Note').fill('ready');
    await page.getByTestId('action-submit').click();
    await expect(cell(page, 'apple', 'status')).toContainText('Review');
    await expect(cell(page, 'apple', 'compliance')).toContainText('Draft');
  });

  test('transition form → checklist → confirm updates the pill', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple');
    await open(page, fx);
    await takeAction(page, 'apple', 'Submit');
    await page.getByRole('dialog').getByLabel('Note').fill('ready');
    await page.getByRole('button', { name: 'What will this do?' }).click();
    const list = page.getByRole('list', { name: 'Checklist' });
    await expect(list).toBeVisible();
    await expect(list.locator('[data-status="failed"], [data-status="warned"]')).toHaveCount(0);
    await page.getByTestId('action-submit').click();
    await expect(cell(page, 'apple', 'status')).toContainText('Review');
  });

  test('blocking check shows a failure and disables the action button', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    const alice = await apiAs('alice');
    const stored = await alice.get<{ row: { version: number } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`);
    await alice.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { expectedVersion: stored.row.version, values: { amount: 5000 } });
    await open(page, fx);
    await takeAction(page, 'apple', 'Approve');
    await page.getByTestId('action-submit').click();
    await expect(page.locator('[data-status="failed"]', { hasText: 'Amount over limit' })).toBeVisible();
    await expect(page.getByTestId('action-submit')).toBeDisabled();
  });

  test('warning needs the confirmation checkbox', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'grape', 'review');
    await open(page, fx);
    await takeAction(page, 'grape', 'Approve');
    await page.getByTestId('action-submit').click();
    await expect(page.locator('[data-status="warned"]', { hasText: 'Weekend approval' })).toBeVisible();
    await expect(page.getByTestId('action-submit')).toBeDisabled();
    await page.getByRole('checkbox', { name: 'I have reviewed the warnings' }).check();
    await expect(page.getByTestId('action-submit')).toBeEnabled();
  });

  test('double-clicking the action button commits once', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await open(page, fx);
    const commits: Request[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/transitions\/approve$/.test(r.url()) && !(r.postDataJSON() as { dryRun?: boolean }).dryRun) commits.push(r);
    });
    await takeAction(page, 'apple', 'Approve');
    const confirm = page.getByTestId('action-submit');
    await expect(confirm).toBeEnabled();
    await confirm.dblclick();
    await expect(cell(page, 'apple', 'status')).toContainText('Approved');
    expect(commits).toHaveLength(1);
  });

  // A key already down when the dialog opens (held Enter or Space on the menu item) must not press the action: the key's
  // auto-repeats (Enter) or its release (Space) land on the focused button. Playwright marks a second `down` of a held key as a repeat.
  for (const key of ['Enter', 'Space'] as const) {
    test(`holding ${key} on a More actions menu item does not take the action; a fresh ${key} press afterwards does`, async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeEveryTypeTable({ withWorkflow: true });
      await startApproval(fx, 'apple', 'review');
      // the second status column's run too: its Comply is not the row's first action, so it is only in the menu
      await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows/${fx.rows['apple']}/runs/${fx.columns.compliance!.id}`, { input: {} });
      await open(page, fx);
      const commits: Request[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && /\/transitions\/comply$/.test(r.url()) && !(r.postDataJSON() as { dryRun?: boolean }).dryRun) commits.push(r);
      });
      const actions = actionCell(page, 'apple');
      await expect(actions.getByRole('button', { name: /^Approve on / })).toBeVisible();
      await actions.getByRole('button', { name: /^More actions/ }).click();
      await page.getByRole('menuitem', { name: 'Comply' }).focus();
      await page.keyboard.down(key); // picks the item and opens the dialog; focus lands on the action button
      const confirm = page.getByTestId('action-submit');
      await expect(confirm).toBeFocused();
      for (let i = 0; i < 4; i++) await page.keyboard.down(key); // auto-repeat while the key is held
      await page.keyboard.up(key);
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(confirm).toBeEnabled();
      expect(commits).toHaveLength(0);
      await expect(cell(page, 'apple', 'compliance')).toContainText('Draft');
      await page.keyboard.press(key); // a fresh press on the focused button works
      await expect(cell(page, 'apple', 'compliance')).toContainText('Done');
      expect(commits).toHaveLength(1);
    });
  }

  // The same guarantee on the NAMED button of a waiting row (the row has a task for the viewer: its Action cell). Enter acts on keydown, so its
  // auto-repeats land on the dialog's action button; Space acts on its release, so one press opens the dialog and the next one is a fresh press.
  for (const key of ['Enter', 'Space'] as const) {
    test(`holding ${key} on the Approve button of a waiting row does not approve; a fresh ${key} press afterwards does`, async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeEveryTypeTable({ withWorkflow: true });
      await startApproval(fx, 'apple', 'review');
      await open(page, fx);
      const commits: Request[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && /\/transitions\/approve$/.test(r.url()) && !(r.postDataJSON() as { dryRun?: boolean }).dryRun) commits.push(r);
      });
      const button = actionCell(page, 'apple').getByRole('button', { name: /^Approve on / });
      await expect(button).toBeVisible();
      await button.focus();
      await page.keyboard.down(key);
      if (key === 'Space') await page.keyboard.up(key); // a button acts on the release of Space
      const confirm = page.getByTestId('action-submit');
      await expect(confirm).toBeFocused();
      if (key === 'Enter') {
        for (let i = 0; i < 4; i++) await page.keyboard.down(key); // auto-repeat while the key is held
        await page.keyboard.up(key);
      }
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(confirm).toBeEnabled();
      expect(commits).toHaveLength(0);
      await expect(cell(page, 'apple', 'status')).toContainText('Review');
      await page.keyboard.press(key); // a fresh press on the focused button works
      await expect(cell(page, 'apple', 'status')).toContainText('Approved');
      expect(commits).toHaveLength(1);
    });
  }

  test('a record changed before the press is reported, then the next press is judged on the new data', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await open(page, fx);
    await takeAction(page, 'apple', 'Approve');
    await expect(page.getByTestId('action-submit')).toBeEnabled();
    const api = await apiAs('alice');
    const current = await api.get<{ version: number }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`);
    await api.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { expectedVersion: (current as { row?: { version: number } }).row?.version ?? current.version, values: { amount: 5000 } });
    let sent = 0;
    await page.route('**/v1/runs/*/transitions/*', async (route) => {
      sent++;
      await route.continue();
    });
    await page.getByTestId('action-submit').click();
    await expect(page.getByText('This record changed while you were working. Check it and press again.')).toBeVisible();
    expect(sent).toBe(1);
    await page.getByTestId('action-submit').click();
    await expect(page.locator('[data-status="failed"]', { hasText: 'Amount over limit' })).toBeVisible();
    await expect(page.getByTestId('action-submit')).toBeDisabled();
  });

  test('an action with no form is one confirm with the move in words', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await open(page, fx);
    await takeAction(page, 'apple', 'Approve');
    const dialog = page.getByRole('dialog', { name: 'Approve' });
    await expect(dialog).toContainText('This moves it from');
    await expect(dialog.getByRole('list', { name: 'Checklist' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Continue' })).toHaveCount(0);
    await dialog.getByTestId('action-submit').click();
    await dialog.waitFor({ state: 'hidden' });
  });

  test('a double press sends one request', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await open(page, fx);
    await takeAction(page, 'apple', 'Approve');
    let sent = 0;
    await page.route('**/v1/runs/*/transitions/*', async (route) => {
      sent++;
      await route.continue();
    });
    await page.getByTestId('action-submit').dblclick();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    expect(sent).toBe(1);
  });

  test('a record changed elsewhere is reported, not resubmitted', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await open(page, fx);
    await takeAction(page, 'apple', 'Approve');
    const alice = await apiAs('alice');
    const stored = await alice.get<{ row: { version: number } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`);
    await alice.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { expectedVersion: stored.row.version, values: { amount: 20 } });
    let sent = 0;
    await page.route('**/v1/runs/*/transitions/*', async (route) => {
      sent++;
      await route.continue();
    });
    await page.getByTestId('action-submit').click();
    await expect(page.getByRole('dialog')).toContainText('This record changed while you were working');
    expect(sent).toBe(1);
    await expect(page.getByTestId('action-submit')).toBeEnabled();
  });

  test('[access] unauthorized transitions are not offered', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    const tasks = page.waitForResponse((r) => /\/my-tasks/.test(r.url()) && r.ok()); // "no Approve" means something only once carol's tasks have loaded
    await open(page, fx, 'carol');
    await tasks;
    await expect(cell(page, 'apple', 'status')).toContainText('Review');
    // nothing for carol on this row: its Action cell is empty (no Approve, no More actions)
    await expect(actionCell(page, 'apple').getByRole('button')).toHaveCount(0);
  });
  // The bulk bar's Transition dialog commits many rows at once, so a held key must not press Apply either.
  const bulkPosts = (page: Page) => {
    const posts: Request[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/transitions\/approve\/bulk$/.test(r.url())) posts.push(r);
    });
    return posts;
  };
  async function openBulkDialog(page: Page, how: 'click' | 'held-enter') {
    await toggleRowSelection(page, 'apple');
    await toggleRowSelection(page, 'banana');
    const bar = page.getByRole('button', { name: /Transition…/ });
    if (how === 'click') await bar.click();
    else {
      await bar.focus();
      await page.keyboard.down('Enter'); // opens the dialog on keydown
      for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); // auto-repeat while held
      await page.keyboard.up('Enter');
    }
    await expect(page.getByRole('dialog')).toBeVisible();
  }

  test('holding Enter on the bulk bar\'s Transition button does not apply a change', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await startApproval(fx, 'banana', 'review');
    await open(page, fx);
    const posts = bulkPosts(page);
    await openBulkDialog(page, 'held-enter');
    await expect(page.getByRole('button', { name: 'Apply' })).toBeDisabled(); // nothing chosen yet
    expect(posts).toHaveLength(0);
    await expect(cell(page, 'apple', 'status')).toContainText('Review');
  });

  test('holding Enter on the bulk Apply button sends one request, not one per repeat', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await startApproval(fx, 'apple', 'review');
    await startApproval(fx, 'banana', 'review');
    await open(page, fx);
    const posts = bulkPosts(page);
    await openBulkDialog(page, 'click');
    await page.getByRole('combobox', { name: 'Transition' }).selectOption({ label: 'Approve' });
    const apply = page.getByRole('button', { name: 'Apply' });
    await expect(apply).toBeEnabled();
    await apply.focus();
    await page.keyboard.down('Enter'); // a deliberate press: one request
    for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); // the repeats of the same held key send nothing
    await page.keyboard.up('Enter');
    await expect(page.getByRole('dialog')).toContainText(/Approve: \d+ done/);
    expect(posts).toHaveLength(1);
  });
});
