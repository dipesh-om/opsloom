import { expect, test } from '@playwright/test';
import type { ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R3: a notification body takes a token from a list instead of a typed `{{...}}`.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] emitter: token picker for the notification body @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`pick tokens into the body and save it @${width}`, async ({ page }) => {
      test.setTimeout(150_000);
      const api = await platformAs('alice');
      const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E tokens ${uniqueKey('m').slice(-6)}` });
      const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Claims ${uniqueKey('t').slice(-5)}` });
      await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
      const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
        workflowKey: uniqueKey('e2e_wf'),
        workflowName: `Tokens ${uniqueKey('w').slice(-5)}`,
        statusColumn: { key: uniqueKey('e2e_st'), label: 'Claim status' },
        startPolicy: 'manual',
        restartPolicy: 'never',
      });
      const wf = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'emitter-token-pickers', width, [['main']]);
        return;
      }
      // below xl (1280) the inspector starts closed
      if (width < 1280) await page.getByRole('button', { name: 'Show the inspector' }).click();
      const section = page.getByTestId('workflow-emitters');

      // a notification: a typed body, then tokens appended with a space; the server renders title and body only
      await section.getByRole('button', { name: 'Add emitter', exact: true }).click();
      const note = section.getByTestId('emitter-card').first();
      await note.getByLabel('Emitter target', { exact: true }).click();
      await page.getByRole('option', { name: 'Notify people', exact: true }).click();
      await note.getByLabel('Notify who', { exact: true }).click();
      await page.getByRole('option', { name: 'Workspace admins', exact: true }).click();
      await note.getByLabel('Notification title', { exact: true }).fill('Claim update');
      await note.getByLabel('Insert token into notification title', { exact: true }).click();
      await page.getByRole('option', { name: '{{run.workflow}}', exact: true }).click();
      await expect(note.getByLabel('Notification title', { exact: true })).toHaveValue('Claim update {{run.workflow}}');
      await note.getByLabel('Notification body', { exact: true }).fill('Amount is');
      await note.getByLabel('Insert token into notification body', { exact: true }).click();
      await page.getByRole('option', { name: '{{row.amount}}', exact: true }).click();
      await expect(note.getByLabel('Notification body', { exact: true })).toHaveValue('Amount is {{row.amount}}');
      await note.getByLabel('Insert token into notification body', { exact: true }).click();
      await page.getByRole('option', { name: '{{run.state}}', exact: true }).click();
      await expect(note.getByLabel('Notification body', { exact: true })).toHaveValue('Amount is {{row.amount}} {{run.state}}');
      await expect(note.getByTestId('save-status')).toHaveText('Saved');
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters[0]).toMatchObject({ target: 'notify', config: { title: 'Claim update {{run.workflow}}', body: 'Amount is {{row.amount}} {{run.state}}' } });
      await axeAndShot(page, 'emitter-token-pickers', width, [['[data-testid="emitter-card"]']]);
    });
  }
});
