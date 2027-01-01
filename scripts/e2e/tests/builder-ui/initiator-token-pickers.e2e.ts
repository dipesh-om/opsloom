import { expect, test } from '@playwright/test';
import type { InvokerDTO, ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R3c: an initiator's run-input mapping takes a token from a list. Only tokens the server really renders over the
// payload are offered: a row trigger's `{{payload.row.<column>}}`, a webhook's declared input fields.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] initiator: token picker for the run input @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`pick payload tokens into the run input and save it @${width}`, async ({ page }) => {
      test.setTimeout(150_000);
      const api = await platformAs('alice');
      const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E itokens ${uniqueKey('m').slice(-6)}` });
      const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Claims ${uniqueKey('t').slice(-5)}` });
      await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
      const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
        workflowKey: uniqueKey('e2e_wf'),
        workflowName: `Itokens ${uniqueKey('w').slice(-5)}`,
        statusColumn: { key: uniqueKey('e2e_st'), label: 'Claim status' },
        startPolicy: 'manual',
        restartPolicy: 'never',
      });
      const wf = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
      const rowTrigger = await api.post<InvokerDTO>(`/v1/workflows/${wf.id}/invokers`, { kind: 'row_updated', mode: 'start', tableId: table.id, config: {} });
      const text = { type: 'string', 'x-wb-type': 'text' };
      const hook = await api.post<InvokerDTO>(`/v1/workflows/${wf.id}/invokers`, {
        kind: 'webhook',
        mode: 'start',
        config: { inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { order: { type: 'object', 'x-wb-type': 'object', properties: { id: text } } } } },
      });
      try {
        await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
        if (width < 768) {
          await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
          await axeAndShot(page, 'initiator-token-pickers', width, [['main']]);
          return;
        }
        // below xl (1280) the inspector starts closed
        if (width < 1280) await page.getByRole('button', { name: 'Show the inspector' }).click();
        await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
        const panel = page.getByTestId('invokers-panel');

        // the row trigger: columns of its table under payload.row, plus the id fields; no run/row tokens that would not resolve
        const row = panel.locator('[data-testid="invoker-card"][data-kind="row_updated"]');
        await row.getByRole('button', { name: 'Add input', exact: true }).click();
        await row.getByLabel(/ input name 1$/).fill('claim_amount');
        await row.getByLabel(/^Insert token into .* input value 1$/).click();
        await expect(page.getByRole('option', { name: '{{payload.row.amount}}', exact: true })).toBeVisible();
        await expect(page.getByRole('option', { name: '{{row.amount}}', exact: true })).toHaveCount(0);
        await page.getByRole('option', { name: '{{payload.row.amount}}', exact: true }).click();
        await expect(row.getByRole('textbox', { name: / input value 1$/ })).toHaveValue('{{payload.row.amount}}');
        await expect(row.getByTestId('save-status')).toHaveText('Saved');
        const saved = (await api.get<InvokerDTO[]>(`/v1/workflows/${wf.id}/invokers`)).find((i) => i.id === rowTrigger.id)!;
        expect(saved.inputMapping).toEqual({ claim_amount: '{{payload.row.amount}}' });

        // the webhook: the fields its input schema declares
        const web = panel.locator('[data-testid="invoker-card"][data-kind="webhook"]');
        await web.getByRole('button', { name: 'Add input', exact: true }).click();
        await web.getByLabel(/ input name 1$/).fill('order_id');
        await web.getByLabel(/^Insert token into .* input value 1$/).click();
        await page.getByRole('option', { name: '{{payload.order.id}}', exact: true }).click();
        await expect(web.getByTestId('save-status')).toHaveText('Saved');
        const hooked = (await api.get<InvokerDTO[]>(`/v1/workflows/${wf.id}/invokers`)).find((i) => i.id === hook.id)!;
        expect(hooked.inputMapping).toEqual({ order_id: '{{payload.order.id}}' });
        await axeAndShot(page, 'initiator-token-pickers', width, [['[data-testid="invokers-panel"]']]);
      } finally {
        for (const i of [rowTrigger, hook]) await api.del(`/v1/invokers/${i.id}`).catch(() => {});
      }
    });
  }
});
