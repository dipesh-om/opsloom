import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R1e: the run variables of a draft version are declared in the workflow inspector (Workflow tab) and saved with
// PATCH /v1/workflow-versions/:id.
const WS = tenantFor(currentTier()).slug;

async function makeStandalone(name: string) {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rv'), name: `${name} ${uniqueKey('n').slice(-5)}` });
  const v = wf.versions.find((x) => x.status === 'draft')!.id;
  const stored = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).version.runVariablesSchema;
  return { workflow: wf, stored };
}

async function open(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  if (width < 1280) await page.getByTestId('inspector-open').click();
  await expect(page.getByTestId('workflow-inspector')).toBeVisible();
}

test.describe('[builder-ui] workflow run variables @core', () => {
  for (const width of [1440, 1024]) {
    test(`declare a run variable, it is stored; removing it clears the schema @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeStandalone('Vars');
      await open(page, m.workflow.id, width);
      const section = page.getByTestId('run-variables');
      await section.getByRole('button', { name: 'Add field' }).click();
      await section.getByLabel('Field name').fill('reviewer');
      await expect.poll(async () => Object.keys((await m.stored())?.properties ?? {})).toEqual(['reviewer']);
      await expect(section.getByTestId('run-variables-status').getByTestId('save-status')).toHaveText('Saved');
      await axeAndShot(page, 'workflow-run-variables', width, [['[data-testid="run-variables"]']]);

      await section.getByRole('button', { name: 'Remove reviewer' }).click();
      await expect.poll(async () => m.stored()).toBeNull();
    });
  }

  test('the designer is too narrow at 375, and the page passes axe', async ({ page }) => {
    const m = await makeStandalone('Narrow');
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${m.workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'workflow-run-variables', 375, [['main']]);
  });
});
