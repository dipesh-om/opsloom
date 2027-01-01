import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R8b: a transition that can be fired from any state is drawn from one "Any state" node; enter and exit emitters are counted apart.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] canvas: from-anywhere transitions and emitter badges @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`the Any state node, its edge and the enter/exit badges @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_any'), name: `Anywhere ${uniqueKey('w').slice(-6)}` });
      const v = wf.draftVersionId;
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'cancel_any', name: 'Cancel', fromStateKey: 'start', toStateKey: 'start' });
      // The API cannot create a from-anywhere transition (fromStateKey must be non-empty); definitions that have one come from import or seed, so make it the same way: no source state.
      await adminSql('update public.transitions set from_state_id = null where version_id = $1 and key = $2', [v, 'cancel_any']);
      const emitter = (emitOn: string) => ({ emitOn, target: 'notify', config: { title: 'Hi' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'start' });
      await api.post(`/v1/workflow-versions/${v}/emitters`, emitter('state_enter'));
      await api.post(`/v1/workflow-versions/${v}/emitters`, emitter('state_enter'));
      await api.post(`/v1/workflow-versions/${v}/emitters`, emitter('state_exit'));
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        // the designer is not offered on a phone; the page says so (axe on that notice)
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'canvas-anywhere', width, [['main']]);
        return;
      }
      await expect(page.getByTestId('anywhere-node')).toBeVisible();
      await expect(page.getByTestId('transition-edge-cancel_any')).toBeVisible();
      await expect(page.getByTestId('badge-emitters')).toHaveText(/2 on enter/);
      await expect(page.getByTestId('badge-emitters-exit')).toHaveText(/1 on exit/);
      await page.getByTestId('transition-edge-cancel_any').click();
      await expect(page.getByTestId('transition-inspector')).toBeVisible();
      // axe on the canvas only: the inspector beside it has existing violations that are not part of this change
      await axeAndShot(page, 'canvas-anywhere', width, [['.react-flow']]);
    });
  }
});
