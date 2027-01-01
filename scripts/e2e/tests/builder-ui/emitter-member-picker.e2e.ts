import { expect, test } from '@playwright/test';
import type { MemberDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R3: the notify-a-person emitter picks a member instead of taking a pasted user id.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] emitter: notify a member picker @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`pick a member for a notify emitter and save their id @${width}`, async ({ page }) => {
      test.setTimeout(150_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_nm'), name: `Notify ${uniqueKey('w').slice(-6)}` });
      const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
      const me = members.find((m) => m.status === 'active')!;
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'emitter-member-picker', width, [['main']]);
        return;
      }
      // below xl (1280) the inspector starts closed
      if (width < 1280) await page.getByRole('button', { name: 'Show the inspector' }).click();
      const section = page.getByTestId('workflow-emitters');
      await section.getByRole('button', { name: 'Add emitter', exact: true }).click();
      const card = section.getByTestId('emitter-card').first();
      await card.getByLabel('Emitter target', { exact: true }).click();
      await page.getByRole('option', { name: 'Notify people', exact: true }).click();
      await card.getByLabel('Notify who', { exact: true }).click();
      await page.getByRole('option', { name: 'One person', exact: true }).click();
      await card.getByLabel('Notify user', { exact: true }).click();
      await page.getByRole('option', { name: new RegExp('(^|[\\s(])' + me.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([\\s)]|$)') }).click();
      await card.getByLabel('Notification title', { exact: true }).fill('Hello');
      await expect(card.getByTestId('save-status')).toHaveText('Saved');
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${wf.draftVersionId}`);
      expect(graph.emitters[0]).toMatchObject({ target: 'notify', config: { to: { kind: 'user', value: me.userId }, title: 'Hello' } });
      await axeAndShot(page, 'emitter-member-picker', width, [['[data-testid="emitter-card"]']]);
    });
  }
});
