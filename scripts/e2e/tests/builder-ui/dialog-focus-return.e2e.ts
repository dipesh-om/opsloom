import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-ADD-STATE-ESCAPE-FOCUS: Escape (or Cancel) on the Add state / Add transition dialog, opened from More actions, puts focus back on More actions, not on the page body.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] Add state and Add transition return focus to More actions @core', () => {
  async function open(page: import('@playwright/test').Page) {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_df'), name: `FocusRet ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const more = page.locator('header button[aria-label="More actions"]:visible').first();
    await expect(more).toBeVisible();
    await expect(page.locator('.react-flow__pane')).toBeVisible(); // a menu opened while the workflow still loads is drawn again and loses its focus
    return more;
  }

  // Asserted ONCE after the dialog is gone and focus has had time to settle: a retrying `toBeFocused` waits up to 5 s and passes when focus lands late (the bug), so it would not catch it.
  async function focusSettledOn(page: import('@playwright/test').Page, label: string) {
    await expect(page.getByRole('dialog')).toBeHidden();
    await page.waitForTimeout(600);
    const active = await page.evaluate(() => { const a = document.activeElement; return `${a?.tagName}:${a?.getAttribute('aria-label') ?? ''}`; });
    expect(active, 'the focused element once the dialog has closed').toBe(`BUTTON:${label}`);
  }

  // Escape straight after opening is restored by Radix itself; the bug shows once focus has MOVED INSIDE the dialog.
  async function moveFocusInside(page: import('@playwright/test').Page) {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    expect(inside, 'focus is inside the dialog before it closes').toBe(true);
  }

  for (const item of ['Add state', 'Add transition']) {
    test(`${item}: Escape after opening by mouse`, async ({ page }) => {
      const more = await open(page);
      await more.click();
      await page.getByRole('menuitem', { name: item }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await moveFocusInside(page);
      await page.keyboard.press('Escape');
      await focusSettledOn(page, 'More actions');
    });

    test(`${item}: Escape after opening by keyboard`, async ({ page }) => {
      const more = await open(page);
      await more.focus();
      await page.keyboard.press('Enter');
      const entry = page.getByRole('menuitem', { name: item });
      await expect(page.getByRole('menuitem', { name: 'Add state' })).toBeFocused(); // the menu focuses its first item a moment after it opens, and would take focus back from `entry`
      await entry.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toBeVisible();
      await moveFocusInside(page);
      await page.keyboard.press('Escape');
      await focusSettledOn(page, 'More actions');
    });
  }

  for (const item of ['Add state', 'Add transition']) {
    test(`${item}: Cancel returns focus too`, async ({ page }) => {
      const more = await open(page);
      await more.click();
      await page.getByRole('menuitem', { name: item }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await focusSettledOn(page, 'More actions');
    });
  }

  test('Add state: a click outside the dialog returns focus too', async ({ page }) => {
    const more = await open(page);
    await more.click();
    await page.getByRole('menuitem', { name: 'Add state' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await moveFocusInside(page);
    await expect(page.locator('[role="menu"]')).toHaveCount(0); // a menu that is still closing takes the click, and the dialog stays open
    await page.mouse.click(4, 4); // on the overlay, outside the dialog
    await focusSettledOn(page, 'More actions');
  });
});

// Most dialogs are opened from a button or a menu item, not from a DialogTrigger. Closing one must give focus back to what opened it, not drop it on the page body.
test.describe('[builder-ui] closing a dialog gives focus back @core', () => {
  test('to the button that opened it, or to the button of the menu it was opened from', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('e2e_focus', 40);
    await api.put(`/v1/workspaces/${WS}/roles/${key}`, { name: 'Focus check', description: null, permissions: [] });
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/settings/roles`);
      const actions = page.locator(`[data-testid="role-column"][data-role="${key}"]`).getByRole('button', { name: /^Actions for/ });
      const create = page.getByRole('button', { name: 'New role' });
      await expect(actions).toBeVisible();
      for (const { opener, item, role } of [
        { opener: create, item: null, role: 'dialog' },
        { opener: actions, item: 'Edit details', role: 'dialog' },
        { opener: actions, item: 'Delete', role: 'alertdialog' },
      ] as const) {
        await opener.click();
        if (item) await page.getByRole('menuitem', { name: item }).click();
        await expect(page.getByRole(role)).toBeVisible();
        // The closing menu restores focus late and would hide a dialog that drops it. By CSS: an open dialog hides the menu from getByRole.
        await expect(page.locator('[role="menu"]')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.locator(`[role="${role}"]`)).toHaveCount(0);
        await expect.soft(opener, `after ${item ?? 'New role'}`).toBeFocused();
      }
    } finally {
      await api.del(`/v1/workspaces/${WS}/roles/${key}`).catch(() => undefined);
    }
  });
});
