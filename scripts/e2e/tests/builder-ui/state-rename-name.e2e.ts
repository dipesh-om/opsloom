import { expect, test, type Route } from '@playwright/test';
import type { StateDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-STATE-RENAME-DISPLAY-NAME: the state panel has a Name field (the display name); the key is separate and stays.
const WS = tenantFor(currentTier()).slug;
const CORS = { 'access-control-allow-origin': process.env.BUILDER_URL ?? '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
/** Refuses a PATCH (the platform is another origin than the builder: answer the preflight too). */
const refusePatch = (route: Route) =>
  route.request().method() === 'PATCH'
    ? route.fulfill({ status: 403, contentType: 'application/json', headers: CORS, body: JSON.stringify({ code: 'forbidden', message: 'Not allowed here.' }) })
    : route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers: CORS })
      : route.fallback();

test.describe('[builder-ui] rename a state (its display name) @core', () => {
  test('rename in the state panel: the key stays, the canvas and the API answer the new name after a reload; plain text; empty is refused', async ({ page }) => {
    test.setTimeout(120_000);
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_sn'), name: `StateName ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    const review = await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal', position: { x: 300, y: 80 } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('state-node-review').click();
    const panel = page.getByTestId('state-inspector');
    await expect(panel.getByRole('heading', { name: 'Review', exact: true })).toBeVisible();
    const name = panel.getByLabel('Name', { exact: true });
    await expect(name).toHaveValue('Review');

    // an empty name is refused and the saved one comes back
    await name.fill('   ');
    await name.press('Enter');
    await expect(panel.getByTestId('state-name').getByRole('alert')).toContainText('A state needs a name');
    await expect(name).toHaveValue('Review');

    // plain text: markup is shown as typed, and the key does not change
    await name.fill('<b>Manager</b> review');
    await name.press('Enter');
    await expect(panel.getByRole('heading', { name: '<b>Manager</b> review', exact: true })).toBeVisible();
    await expect(panel.locator('code')).toHaveText('review');
    const g = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
    expect(g.states.find((s) => s.id === review.id)).toMatchObject({ key: 'review', name: '<b>Manager</b> review' });

    await page.reload();
    await expect(page.getByTestId('state-node-review')).toContainText('<b>Manager</b> review');
    await page.getByTestId('state-node-review').click();
    await expect(panel.getByLabel('Name', { exact: true })).toHaveValue('<b>Manager</b> review');
  });

  test('Escape reverts; a trailing space is trimmed; a duplicate display name is allowed; a failed save keeps focus and puts the name back', async ({ page }) => {
    test.setTimeout(120_000);
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_sn'), name: `StateName ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal', position: { x: 300, y: 80 } });
    await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'other', name: 'Other', kind: 'normal', position: { x: 560, y: 80 } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('state-node-review').click();
    const panel = page.getByTestId('state-inspector');
    const name = panel.getByLabel('Name', { exact: true });
    await expect(name).toHaveValue('Review');

    await name.fill('Typed then abandoned');
    await name.press('Escape');
    await expect(name, 'Escape puts the saved name back').toHaveValue('Review');

    await name.fill('  Spaced out  ');
    await name.press('Enter');
    await expect(panel.getByRole('heading', { name: 'Spaced out', exact: true })).toBeVisible();
    await expect(name).toHaveValue('Spaced out');

    await name.fill('Other'); // another state already has this display name: allowed (the key is what is unique)
    await name.press('Enter');
    await expect(panel.getByRole('heading', { name: 'Other', exact: true })).toBeVisible();
    expect((await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.filter((x) => x.name === 'Other').length).toBe(2);

    // a failed save: the name comes back in place, the field keeps focus, the reason shows, Escape clears it
    await page.route('**/v1/states/*', refusePatch);
    await name.fill('Refused name');
    await name.press('Enter');
    await expect(panel.getByTestId('state-name').getByRole('alert')).toBeVisible();
    await expect(name).toHaveValue('Other');
    await expect(name, 'focus stays in the field').toBeFocused();
    await name.press('Escape');
    await expect(panel.getByTestId('state-name').getByRole('alert')).toHaveCount(0);
    await page.unroute('**/v1/states/*');
  });

  // BLD-STATE-RENAME-ERROR-CLEARS-ON-RESTORE: the red "A state needs a name" must not stay under the restored old name.
  test('the empty-name message clears on Escape and on leaving the field', async ({ page }) => {
    test.setTimeout(120_000);
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_sn'), name: `StateName ${uniqueKey('w').slice(-6)}` });
    await api.post<StateDTO>(`/v1/workflow-versions/${wf.draftVersionId}/states`, { key: 'review', name: 'Review', kind: 'normal', position: { x: 300, y: 80 } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('state-node-review').click();
    const panel = page.getByTestId('state-inspector');
    const name = panel.getByLabel('Name', { exact: true });
    const alert = panel.getByTestId('state-name').getByRole('alert');
    await name.fill('');
    await name.press('Enter');
    await expect(alert).toBeVisible();
    await expect(name).toHaveValue('Review');
    await name.pressSequentially('X'); // typing again clears it
    await expect(alert, 'typing clears it').toHaveCount(0);
    await name.fill('');
    await name.press('Enter');
    await expect(alert).toBeVisible();
    await name.press('Escape');
    await expect(alert, 'Escape clears it').toHaveCount(0);
    await name.fill('');
    await name.press('Enter');
    await expect(alert).toBeVisible();
    await panel.getByRole('heading', { name: 'Review', exact: true }).click(); // leave the field
    await expect(alert, 'leaving the field clears it').toHaveCount(0);
    await expect(name).toHaveValue('Review');
    // an empty field left with Tab (no Enter): the old name is put back and no message is shown (the `leaving` path)
    await name.fill('');
    await name.press('Tab');
    await expect(name).toHaveValue('Review');
    await expect(alert, 'empty + Tab restores the name without a message').toHaveCount(0);
  });
  test('on a published version the name field is disabled', async ({ page }) => {
    test.setTimeout(120_000);
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_sn'), name: `StateName ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal', position: { x: 300, y: 80 } });
    await api.post(`/v1/workflow-versions/${v}/publish`, {});
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('state-node-review').click();
    await expect(page.getByTestId('state-inspector').getByLabel('Name', { exact: true })).toBeDisabled();
  });
});
