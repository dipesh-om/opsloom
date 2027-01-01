import { expect, test } from '@playwright/test';
import type { RuleDetailDTO, WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] field errors are tied to their control @core', () => {
  test('an invalid rule key is aria-invalid and described by its error', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/rules`);
    await page.getByRole('button', { name: 'New rule' }).first().click();
    const key = page.getByTestId('rule-create-key');
    await expect(key).not.toHaveAttribute('aria-invalid', 'true');
    await key.fill('Bad Key!');
    await expect(key).toHaveAttribute('aria-invalid', 'true');
    await expect(key).toHaveAttribute('aria-describedby', 'rule-key-error');
    await expect(page.locator('#rule-key-error')).toHaveText(/Lowercase letters/);
  });

  test('a refused add-state shows its reason next to the field, not only in a toast', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b22'), name: `B22 ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect(page.getByRole('button', { name: 'More actions' })).toBeVisible();
    // published elsewhere while this page is open: the version is locked under it
    await api.post(`/v1/workflow-versions/${wf.draftVersionId}/publish`);
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Add state', exact: true }).click();
    const name = page.getByLabel('State name');
    await name.fill('Review');
    await page.getByRole('dialog').getByRole('button', { name: 'Add state' }).click();
    await expect(page.locator('#state-name-error')).toBeVisible();
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    await expect(name).toHaveAttribute('aria-describedby', 'state-name-error');
  });
});

test.describe('[builder-ui] selection and tabs live in the URL @core', () => {
  test('a selected state survives a reload', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b28'), name: `B28 ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('state-node-done').click();
    await expect(page).toHaveURL(/[?&]sel=state(:|%3A)/);
    await expect(page.getByTestId('state-inspector')).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('state-inspector')).toBeVisible();
  });

  test('the rule tab is kept across a reload', async ({ page }) => {
    const api = await platformAs('alice');
    const rule = await api.post<RuleDetailDTO>(`/v1/workspaces/${WS}/rules`, { key: uniqueKey('e2e_b28'), name: 'B28 rule', kind: 'expression' });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/rules/${rule.rule.id}`);
    await page.getByTestId('rule-tab-json').click();
    await expect(page).toHaveURL(/[?&]tab=json/);
    await page.reload();
    await expect(page.getByTestId('rule-tab-json')).toHaveAttribute('data-state', 'active');
  });
});
