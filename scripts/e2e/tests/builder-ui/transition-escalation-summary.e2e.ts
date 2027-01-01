import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { RoleDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { inspectorAfterSelect } from '../../support/inspector';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP3-00 R6a: the Who step lists a move's own escalation and its state's escalate timers together, and warns when both are set.
// Reading only: the two stored models are unchanged.
const WS = WORKSPACE.slug;

async function axeAndShot(page: Page, label: string, width: number, scope: string) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [[sel]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
  }
}

test.describe('[builder-ui] SP3-00 R6a escalation summary @core', () => {
  for (const width of [1440, 1024]) {
    test(`the move's hours and the state's escalate timer are listed together, with a warning when both are set @${width}`, async ({ page }) => {
      const api = await platformAs('alice');
      const role = uniqueKey('esc', 41);
      await api.put<RoleDTO>(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: [] });
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_es'), name: `Escalation ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const t = graph.transitions.find((x) => x.key === 'finish')!;
      const from = graph.states.find((s) => s.key === t.fromStateKey)!;

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      // the canvas draws the edges after the graph loads: wait for the edge, and load the page again if it never shows (a production build
      // answers fast enough that a slow first graph load, which `next dev` compile time hid, left the page without an edge for the whole test)
      const open = async () => {
        await expect(async () => {
          await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
          const edge = page.getByTestId('transition-edge-finish');
          await expect(edge).toBeAttached({ timeout: 10_000 });
          await edge.dispatchEvent('click');
          await inspectorAfterSelect(page);
        }).toPass({ timeout: 45_000, intervals: [0] });
      };
      // nothing set: no section
      await open();
      await expect(page.getByTestId('who-summary')).toBeVisible();
      await expect(page.getByTestId('escalation-summary')).toHaveCount(0);

      // the move's own hours: one line, no warning
      await api.put(`/v1/transitions/${t.id}/access`, { allowedRoles: [], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: 4, escalationRoles: [role] });
      await open();
      const summary = page.getByTestId('escalation-summary');
      await expect(summary.getByRole('listitem')).toHaveCount(1);
      await expect(summary).toContainText(`This move: escalates to ${role} after 4 h.`);
      await expect(page.getByTestId('escalation-both')).toHaveCount(0);

      // plus an escalate timer on the state the move leaves: two lines and the warning
      await api.post(`/v1/workflow-versions/${draftId}/timers`, { stateKey: from.key, key: 'chase', afterMinutes: 90, businessHours: true, action: 'escalate', transitionKey: null, roles: [role] });
      await open();
      await expect(summary.getByRole('listitem')).toHaveCount(2);
      await expect(summary).toContainText(`State timer chase: escalates to ${role} after 90 min of business hours in the state.`);
      await expect(page.getByTestId('escalation-both')).toContainText('Two clocks escalate this move');
      await axeAndShot(page, 'escalation-summary', width, '[data-testid=escalation-summary]');

      // reading only: the stored models are as they were
      const stored = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(stored.transitions.find((x) => x.id === t.id)).toMatchObject({ escalateAfterHours: 4, escalationRoles: [role] });
      expect(stored.timers).toHaveLength(1);
    });
  }
});
