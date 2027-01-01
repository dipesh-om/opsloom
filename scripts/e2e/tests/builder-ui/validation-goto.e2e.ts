import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] validation panel @core', () => {
  test('a problem selects its state, the toggle says whether it is expanded, and the result is announced', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_val'), name: `Val ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Add state', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('State name').fill('Island');
    await dialog.getByRole('button', { name: 'Add state' }).click();
    await expect(page.getByTestId('state-node-island')).toBeVisible();

    // the live region is there before the first result (live validation may already have filled it)
    await expect(page.getByRole('status').first()).toBeAttached();
    await page.getByRole('button', { name: 'Validate' }).click();
    const panel = page.getByTestId('validation-panel');
    await expect(panel).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: /No errors · \d+ warning/ })).toHaveCount(1);
    const toggle = panel.getByRole('button', { expanded: true }).first();
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(panel.getByRole('button', { expanded: false })).toBeVisible();
    await panel.getByRole('button', { expanded: false }).click();

    // select a different thing first, then the problem brings the state back
    await page.getByTestId('transition-edge-finish').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
    await panel.getByTestId('problem-goto').first().click();
    await expect(page.getByTestId('transition-inspector')).toBeHidden();
    await expect(page).toHaveURL(/sel=state(:|%3A)/);
  });
});
