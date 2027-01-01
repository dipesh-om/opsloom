import { expect, test } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R7b: a problem link opens the transition's tab it belongs to and puts focus in it.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] problem links open the right tab @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`an access-condition problem opens Access, a check problem opens Checks, focus follows, a closed inspector opens @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_dl'), name: `Deep ${uniqueKey('w').slice(-6)}` });
      const v = wf.draftVersionId;
      const g = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
      const from = g.states.find((s) => s.kind === 'initial')!;
      const to = g.states.find((s) => s.kind === 'final')!;
      const t = await api.post<{ id: string }>(`/v1/workflow-versions/${v}/transitions`, { key: 'go', name: 'Go', fromStateKey: from.key, toStateKey: to.key });
      await api.put(`/v1/transitions/${t.id}/access`, { allowedRoles: [], condition: { no_such_operator: [1] }, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
      await api.patch(`/v1/transitions/${t.id}`, { checks: [{ key: 'bad', label: 'Bad', rule: { other_bad_operator: [1] }, message: 'x', severity: 'block' }] });
      const problems = (await api.post<{ problems: { path?: string; message: string }[] }>(`/v1/workflow-versions/${v}/validate`)).problems;
      const messageAt = (segment: string) => {
        const p = problems.find((x) => x.path === `transitions.go.${segment}` || x.path?.startsWith(`transitions.go.${segment}.`));
        expect(p, `a problem at transitions.go.${segment}`).toBeTruthy();
        return p!.message;
      };
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'deep-link', width, [['main']]);
        return;
      }
      const panel = page.getByTestId('validation-panel');
      await expect(panel).toBeVisible({ timeout: 15_000 });
      const activePanel = page.locator('[data-testid="transition-inspector"] [role="tabpanel"][data-state="active"]');
      const jump = async (problem: string, tab: RegExp) => {
        await panel.getByTestId('problem-goto').filter({ hasText: problem }).first().click();
        // the inspector is shown (it starts closed below 1280), the tab is open and focus is inside it
        await expect(page.getByTestId('transition-inspector')).toBeVisible();
        await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
        await expect(activePanel.locator(':focus')).toHaveCount(1);
      };
      await jump(messageAt('condition'), /^Who/);
      await axeAndShot(page, 'deep-link-access', width, [['[data-testid="transition-inspector"] [role="tabpanel"][data-state="active"]']]);
      await jump(messageAt('checks'), /^What must be true/);
      await axeAndShot(page, 'deep-link-checks', width, [['[data-testid="transition-inspector"] [role="tabpanel"][data-state="active"]']]);
      // the target is already selected and the inspector is closed again: the link opens it and the tab
      if (width < 1280) {
        await page.getByRole('tab', { name: /^Who/ }).click();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('transition-inspector')).toBeHidden();
      } else {
        await page.getByRole('tab', { name: /^Who/ }).click();
      }
      await jump(messageAt('checks'), /^What must be true/);
    });
  }
});
