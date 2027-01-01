import { expect, test, type Page, type Route } from '@playwright/test';
import type { MemberDTO, ModuleDTO, RoleDTO, StateDTO, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowAccessDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn, type SeedUser } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { adminSql } from '../../support/db';
import { currentTier, emailFor, tenantFor } from '../../support/tenant';

// SP3-00 R5: the state panel holds the state's kind, colour, column locks and the order of its automatic transitions.
const WS = tenantFor(currentTier()).slug;
/** A refusal for a cross-origin fetch (the platform is another origin than the builder), including the preflight. */
const refuse = (route: Route, method: string) =>
  route.request().method() === method
    ? route.fulfill({ status: 403, contentType: 'application/json', headers: { 'access-control-allow-origin': process.env.BUILDER_URL ?? '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }, body: JSON.stringify({ code: 'forbidden', message: 'Not allowed here.' }) })
    : route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers: { 'access-control-allow-origin': process.env.BUILDER_URL ?? '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } })
      : route.fallback();

const STATE_PANEL = '[data-testid="state-inspector"]';

/** A table (columns `amount`, `region`) with a bound workflow; its draft has an initial and a final state and a second normal state `review`. */
async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E sp ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'region', label: 'Region', type: 'text' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const review = await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal' });
  const columns = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns;
  return { api, table, workflow, v, initial, final, review, amount: columns.find((c) => c.key === 'amount')!, region: columns.find((c) => c.key === 'region')! };
}

const open = async (page: Page, user: SeedUser, workflowId: string, width: number) => {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, user, 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
};

const selectState = async (page: Page, key: string, name: string, via: 'node' | 'outline' = 'node') => {
  // the outline is for a state whose node sits under another node or outside the viewport (and is only open from 1280)
  await page.getByTestId(via === 'node' ? `state-node-${key}` : `outline-state-${key}`).click();
  // wait for THIS state's panel: the previous one may still be showing
  await expect(page.getByTestId('state-inspector').getByRole('heading', { name, exact: true })).toBeVisible();
};

test.describe('[builder-ui] state panel @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`kind and colour save, locks and automatic order live in the state panel @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('Panel');
      const { api, v, workflow, initial, review, amount, region } = m;
      // two automatic transitions out of `review`, equal priority: a_first then b_second by key
      const a = await api.post<TransitionDTO>(`/v1/workflow-versions/${v}/transitions`, { key: 'a_first', name: 'A first', fromStateKey: review.key, toStateKey: m.final.key, isAutomatic: true, priority: 0 });
      const b = await api.post<TransitionDTO>(`/v1/workflow-versions/${v}/transitions`, { key: 'b_second', name: 'B second', fromStateKey: review.key, toStateKey: m.final.key, isAutomatic: true, priority: 0 });
      // a lock of ANOTHER state that no panel edit may drop
      await api.put(`/v1/workflows/${workflow.id}/state-locks`, [{ stateKey: initial.key, columnId: region.id, level: 'hidden' }]);
      try {
        await open(page, 'alice', workflow.id, width);
        if (width < 768) {
          await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
          await axeAndShot(page, 'state-panel', width, [['main']]);
          return;
        }
        await selectState(page, review.key, 'Review');
        const panel = page.getByTestId('state-inspector');

        // kind and colour: Amber is no kind's suggested colour, so the kind change keeps it (Blue is Step's own default and would turn Done's green: see state-color.test.ts)
        await panel.getByRole('radio', { name: 'Amber', exact: true }).click();
        await expect(panel.getByRole('radio', { name: 'Amber', exact: true })).toHaveAttribute('aria-checked', 'true');
        await panel.getByRole('combobox', { name: 'Kind' }).click();
        await page.getByRole('option', { name: 'Done', exact: true }).click();
        // review has two transitions out: a Done state would never fire them, so it asks first
        await page.getByRole('alertdialog').getByRole('button', { name: 'Change kind' }).click();
        await expect.poll(async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.find((s) => s.id === review.id)).toMatchObject({ kind: 'final', color: '#d97706' });
        await panel.getByRole('combobox', { name: 'Kind' }).click();
        await page.getByRole('option', { name: 'Step', exact: true }).click();
        await expect.poll(async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.find((s) => s.id === review.id)?.kind).toBe('normal');

        // two lock edits in a row: the second builds on the first (the newest list), the other state's lock is kept
        await panel.getByLabel(`Lock for ${amount.label} in ${review.name}`, { exact: true }).click();
        await page.getByRole('option', { name: 'Read only', exact: true }).click();
        await panel.getByLabel(`Lock for ${region.label} in ${review.name}`, { exact: true }).click();
        await page.getByRole('option', { name: 'Hidden', exact: true }).click();
        await expect(panel.getByTestId('locks-status')).toHaveText('Saved');
        await expect(page.getByTestId(`state-node-${review.key}`).getByTestId('badge-locks')).toContainText('2 locks');
        const access = await api.get<WorkflowAccessDTO>(`/v1/workflows/${workflow.id}/access`);
        expect(access.stateLocks.map((l) => `${l.stateKey}:${l.columnId}:${l.level}`).sort()).toEqual(
          [`${review.key}:${amount.id}:read`, `${review.key}:${region.id}:hidden`, `${initial.key}:${region.id}:hidden`].sort(),
        );

        // automatic order: move B before A
        await expect(panel.getByTestId('auto-order').getByRole('listitem')).toHaveText([/A first/, /B second/]);
        await panel.getByRole('button', { name: 'Try B second earlier' }).click();
        await expect(panel.getByTestId('auto-order').getByRole('listitem')).toHaveText([/B second/, /A first/]);
        const after = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).transitions;
        expect(after.find((t) => t.id === b.id)!.priority).toBeGreaterThan(after.find((t) => t.id === a.id)!.priority);
        // make A manual: it leaves the ordered list
        await panel.getByRole('switch', { name: 'A first: fires automatically' }).click();
        await expect(panel.getByTestId('auto-order').getByRole('listitem')).toHaveCount(1);

        await axeAndShot(page, 'state-panel', width, [[STATE_PANEL]]);
      } finally {
        await api.put(`/v1/workflows/${workflow.id}/state-locks`, []).catch(() => {});
      }
    });
  }

  test('from-anywhere order, kind guards, focus after a move, and failed saves say so @1440', async ({ page }) => {
    test.setTimeout(180_000);
    const { api, v, workflow, initial, review, final, amount } = await makeBound('Guards');
    await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'a_first', name: 'A first', fromStateKey: review.key, toStateKey: final.key, isAutomatic: true, priority: 0 });
    const any = await api.post<TransitionDTO>(`/v1/workflow-versions/${v}/transitions`, { key: 'any_auto', name: 'Any auto', fromStateKey: review.key, toStateKey: final.key, isAutomatic: true, priority: 0 });
    // the API cannot create a from-anywhere transition: make it as import or seed would, with no source state
    await adminSql('update public.transitions set from_state_id = null where id = $1', [any.id]);
    const kindOf = async (id: string) => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.find((x) => x.id === id)!.kind;
    try {
      await open(page, 'alice', workflow.id, 1440);
      await selectState(page, review.key, 'Review', 'outline');
      const panel = page.getByTestId('state-inspector');
      const order = panel.getByTestId('auto-order').getByRole('listitem');

      // a from-anywhere automatic transition is tried from this state too: it is in the order list and says so
      await expect(order).toHaveText([/A first/, /Any auto.*from anywhere/]);
      await panel.getByRole('button', { name: 'Try Any auto earlier' }).click();
      await expect(order).toHaveText([/Any auto/, /A first/]);
      // focus is back on the moved row (its earlier button is now disabled: the later one takes it) and the move is announced
      await expect(panel.getByRole('button', { name: 'Try Any auto later' })).toBeFocused();
      await expect(panel.getByTestId('outgoing-status')).toHaveText('Any auto moved to place 1 of 2');

      // a failed reorder says why and shows the server's order again
      await page.route('**/v1/transitions/*', (r) => refuse(r, 'PATCH'));
      await panel.getByRole('button', { name: 'Try Any auto later' }).click();
      await expect(panel.getByTestId('outgoing-error')).toContainText("You don't have access to do that");
      await expect(order).toHaveText([/Any auto/, /A first/]);
      await expect(panel.getByRole('button', { name: 'Try Any auto later' })).toBeEnabled();
      await page.unroute('**/v1/transitions/*');

      // a second Start is refused with the reason, nothing is sent; the only Start asks before it is demoted
      await panel.getByRole('combobox', { name: 'Kind' }).click();
      await page.getByRole('option', { name: 'Start', exact: true }).click();
      await expect(panel.getByTestId('kind-blocked')).toContainText('"Start" is already the Start state');
      expect(await kindOf(review.id)).toBe('normal');
      await selectState(page, initial.key, 'Start', 'outline');
      await panel.getByRole('combobox', { name: 'Kind' }).click();
      await page.getByRole('option', { name: 'Step', exact: true }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('only Start state');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
      expect(await kindOf(initial.id)).toBe('initial');

      // a failed lock save says so and the list goes back to the saved locks
      await selectState(page, review.key, 'Review', 'outline');
      await page.route('**/v1/workflows/*/state-locks', (r) => refuse(r, 'PUT'));
      await panel.getByLabel(`Lock for ${amount.label} in ${review.name}`, { exact: true }).click();
      await page.getByRole('option', { name: 'Read only', exact: true }).click();
      await expect(panel.getByTestId('locks-error')).toContainText("You don't have access to do that");
      await expect(panel.getByLabel(`Lock for ${amount.label} in ${review.name}`, { exact: true })).toContainText('Not locked');
      expect((await api.get<WorkflowAccessDTO>(`/v1/workflows/${workflow.id}/access`)).stateLocks).toEqual([]);
    } finally {
      await api.put(`/v1/workflows/${workflow.id}/state-locks`, []).catch(() => {});
    }
  });

  test('a caller without manage_access sees no locks section and the locks stay untouched', async ({ page }) => {
    test.setTimeout(120_000);
    const { api, workflow, review, region } = await makeBound('NoAccess');
    await api.put(`/v1/workflows/${workflow.id}/state-locks`, [{ stateKey: review.key, columnId: region.id, level: 'read' }]);
    const user: SeedUser = 'mohan';
    const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
    const member = members.find((x) => x.email === emailFor(user));
    expect(member, 'the member user exists in the seed').toBeTruthy();
    const role = uniqueKey('e2e_dsg', 41);
    const before = member!.roleKeys;
    try {
      await api.put<RoleDTO>(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['design_workflows'] });
      await api.put(`/v1/workflows/${workflow.id}/access/${role}`, { canStart: false, startCondition: null, canViewRuns: false, canDesign: true, canPublish: false });
      await api.patch(`/v1/workspaces/${WS}/members/${member!.userId}`, { roleKeys: [role] });
      await open(page, user, workflow.id, 1440);
      await selectState(page, review.key, 'Review', 'outline');
      // the rest of the panel is there (they may design) but not the locks
      await expect(page.getByTestId('kind-colour')).toBeVisible();
      await expect(page.getByTestId('locks-grid')).toHaveCount(0);
      await expect(page.getByLabel(/^Lock for /)).toHaveCount(0);
      const access = await api.get<WorkflowAccessDTO>(`/v1/workflows/${workflow.id}/access`);
      expect(access.stateLocks).toEqual([{ workflowId: workflow.id, stateKey: review.key, columnId: region.id, level: 'read' }]);
    } finally {
      await api.patch(`/v1/workspaces/${WS}/members/${member!.userId}`, { roleKeys: before }).catch(() => {});
      await api.put(`/v1/workflows/${workflow.id}/state-locks`, []).catch(() => {});
      await api.put(`/v1/workflows/${workflow.id}/access/${role}`, { canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false }).catch(() => {});
      await api.del(`/v1/workspaces/${WS}/roles/${role}`).catch(() => {});
    }
  });
});
