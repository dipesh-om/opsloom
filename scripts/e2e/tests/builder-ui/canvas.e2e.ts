import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, StateDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-B: the workflow canvas. A state node has a kind header in the tone of its colour; the add-state palette; the header actions under More.
const WS = tenantFor(currentTier()).slug;

/** A table with a bound workflow: its draft has a start and a done state, and a step `review` with no colour and a step `custom` with a colour outside the six. */
async function makeWorkflow() {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E canvas ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Canvas table' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: 'Canvas flow', statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal' });
  await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'custom', name: 'Custom', kind: 'normal', color: '#123456' });
  return { workflow, v, initial: graph.states.find((s) => s.kind === 'initial')!, final: graph.states.find((s) => s.kind === 'final')! };
}

const open = async (page: Page, workflowId: string, width = 1440) => {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
};

/** The canvas is ready for a drop: the first node is drawn and the viewport has stopped moving (the fit settles for ~1.5 s after the pane resizes). */
const canvasSettled = async (page: Page) => {
  await expect(page.getByTestId('state-node-review')).toBeVisible();
  await expect(page.getByTestId('palette-state-normal')).toBeEnabled();
  let last = '';
  let stable = 0;
  await expect
    .poll(
      async () => {
        const t = await page.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
        stable = t === last ? stable + 1 : 0;
        last = t;
        return stable;
      },
      { intervals: [250], timeout: 15_000, message: 'the canvas viewport settles' },
    )
    .toBeGreaterThanOrEqual(4);
};

test.describe('[builder-ui] workflow canvas @core', () => {
  test('a state node shows its kind in the header, in its tone, and nothing smaller than 12px', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    const review = page.getByTestId('state-node-review');
    await expect(review.getByTestId('state-kind')).toHaveText('Step');
    await expect(review).toHaveAttribute('data-tone', 'info');
    const box = await review.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(168);
    const small = await page.locator('[data-testid^="state-node-"] *').evaluateAll((els) => els.filter((e) => e.textContent?.trim() && parseFloat(getComputedStyle(e).fontSize) < 12).length);
    expect(small).toBe(0);
  });

  test('start and done read from the shared suggestion; a colour outside the six is a dot on a neutral header', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    await expect(page.getByTestId(`state-node-${w.initial.key}`).getByTestId('state-kind')).toHaveText('Start');
    await expect(page.getByTestId(`state-node-${w.initial.key}`)).toHaveAttribute('data-tone', 'neutral');
    await expect(page.getByTestId(`state-node-${w.final.key}`).getByTestId('state-kind')).toHaveText('Done');
    await expect(page.getByTestId(`state-node-${w.final.key}`)).toHaveAttribute('data-tone', 'success');
    const custom = page.getByTestId('state-node-custom');
    await expect(custom).toHaveAttribute('data-tone', 'neutral');
    await expect(custom.getByTestId('state-dot')).toBeVisible();
  });

  test('a click on a palette item adds a state of that kind to the right of the others', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    await canvasSettled(page);
    const before = await page.locator('[data-testid^="state-node-"]').count();
    await page.getByTestId('palette-state-final').click();
    await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(before + 1);
    // a screen reader hears it (focus stays on the palette item), and the view pans so the new state is fully inside the canvas
    await expect(page.getByTestId('state-announcement')).toHaveText(/ added$/);
    const pane = page.locator('.react-flow__pane');
    await expect
      .poll(
        async () => {
          const p = (await pane.boundingBox())!;
          const n = (await page.locator('.react-flow__node.selected').boundingBox())!;
          return n.x >= p.x && n.y >= p.y && n.x + n.width <= p.x + p.width && n.y + n.height <= p.y + p.height;
        },
        { intervals: [250], timeout: 10_000, message: 'the new state is inside the canvas pane' },
      )
      .toBe(true);
    const api = await platformAs('alice');
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`);
    const added = graph.states.find((s) => s.kind === 'final' && s.id !== w.final.id)!;
    expect(added.kind).toBe('final');
    expect(added.position.x).toBeGreaterThan(Math.max(...graph.states.filter((s) => s.id !== added.id).map((s) => s.position.x)));
  });

  test('a palette item dropped on the canvas adds a state there', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    await canvasSettled(page);
    const pane = page.locator('.react-flow__pane');
    await page.getByTestId('palette-state-normal').dragTo(pane, { targetPosition: { x: 300, y: 380 } });
    await expect(page.getByTestId('state-node-step')).toBeVisible({ timeout: 15_000 }); // the drop handler's effect: the new node appears
    await expect(page.getByTestId('palette-state-initial')).toBeDisabled(); // a workflow has one start
  });

  test('a state dropped at a point lands there, and a double click on a palette item adds one state', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    await canvasSettled(page);
    const pane = page.locator('.react-flow__pane');
    // the view pans to centre a new state after the add, so the screen box moves: compare in flow units. The drop point
    // (300, 380 in the pane) is mapped through the viewport as it was before the drop; the stored position is the answer.
    const t = await page.locator('.react-flow__viewport').evaluate((el) => {
      const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      return { tx: m.e, ty: m.f, k: m.a };
    });
    const expected = { x: (300 - t.tx) / t.k, y: (380 - t.ty) / t.k };
    await page.getByTestId('palette-state-normal').dragTo(pane, { targetPosition: { x: 300, y: 380 } });
    await expect(page.getByTestId('state-node-step')).toBeVisible({ timeout: 15_000 });
    const platform = await platformAs('alice');
    await expect
      .poll(async () => {
        const g = await platform.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`);
        const at = g.states.find((x) => x.key === 'step')?.position;
        if (!at || typeof at.x !== 'number' || typeof at.y !== 'number') return 9999; // no stored position fails the test at the timeout, it never passes
        return Math.max(Math.abs(at.x - expected.x), Math.abs(at.y - expected.y));
      }, { intervals: [250], timeout: 10_000 })
      .toBeLessThanOrEqual(12);
    // two quick clicks: the second is ignored while the first is saving, so there is one new state, with its own key
    const api = await platformAs('alice');
    const count = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`)).states.length;
    const before = await count();
    await page.getByTestId('palette-state-normal').dblclick();
    await expect.poll(count, { timeout: 10_000 }).toBe(before + 1);
    await page.waitForTimeout(1_000);
    expect(await count()).toBe(before + 1);
    const keys = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`)).states.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('a state just added is selected, and Delete takes it away: the graph and the server are as before', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    await canvasSettled(page);
    const api = await platformAs('alice');
    const names = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`)).states.map((s) => s.name).sort();
    const before = await names();
    await page.getByTestId('palette-state-normal').click();
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(1);
    await expect.poll(async () => (await names()).length).toBe(before.length + 1);
    const picked = page.locator('.react-flow__node.selected');
    await picked.click();
    await expect(picked).toBeFocused(); // React Flow reads the Delete key from the focused node: a key sent before the focus lands is dropped (wb#1025)
    await page.keyboard.press('Delete');
    await expect(page.getByRole('alertdialog')).toBeVisible(); // deleting a state asks first
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect.poll(names, { timeout: 10_000 }).toEqual(before);
    // the same name is free again: adding once more gives the same state name back
    await page.getByTestId('palette-state-normal').click();
    await expect.poll(async () => (await names()).length).toBe(before.length + 1);
    expect(await names()).toContain('Step');
  });

  test('below 1280 the palette-open button does not cover the hint bar', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id, 1100);
    const hint = page.getByText(/^Drag from a state/);
    await expect(hint).toBeVisible();
    const b = (await page.getByTestId('palette-open').boundingBox())!;
    const h = (await hint.boundingBox())!;
    expect(h.x, 'the hint starts to the right of the button').toBeGreaterThanOrEqual(b.x + b.width);
  });

  test('the palette-open button has a name and a tooltip; opening moves focus into the palette; a click outside closes it', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id, 1100);
    const openBtn = page.getByTestId('palette-open');
    await expect(openBtn).toHaveAccessibleName('Show the state palette');
    await expect(openBtn).toHaveAttribute('title', 'Show the state palette');
    await openBtn.click();
    await expect(page.getByTestId('palette')).toBeVisible();
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-testid="palette"]'))).toBe(true); // focus is inside the overlay
    await page.locator('.react-flow__pane').click({ position: { x: 700, y: 300 } }); // outside the overlay
    await expect(page.getByTestId('palette')).toBeHidden();
    await openBtn.click();
    await page.keyboard.press('Escape'); // Escape still closes it and returns focus to the button
    await expect(page.getByTestId('palette')).toBeHidden();
    await expect(openBtn).toBeFocused();
  });

  test('More holds every moved action, at a wide and a narrow width', async ({ page }) => {
    const w = await makeWorkflow();
    await open(page, w.workflow.id);
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      await page.getByRole('button', { name: 'More actions' }).click();
      for (const name of ['Add state', 'Add transition', 'Copy', 'Paste', 'Export', 'Save as template', 'Runs', 'SLA']) await expect(page.getByRole('menuitem', { name })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'History' })).toHaveCount(0); // History exists only once a workflow has a second version
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const name of ['Validate', 'Publish']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  });

  test('a published, read-only version has no palette, so the canvas keeps its width', async ({ page }) => {
    const w = await makeWorkflow();
    const api = await platformAs('alice');
    await api.post(`/v1/workflow-versions/${w.v}/publish`, {});
    await open(page, w.workflow.id);
    await expect(page.getByTestId('palette')).toHaveCount(0);
    await expect(page.getByText('This version is read-only.').first()).toBeVisible();
    await expect(page.locator('[data-testid^="palette-state-"]')).toHaveCount(0);
  });

  test('a palette item dropped on a published, read-only version adds nothing', async ({ page }) => {
    const w = await makeWorkflow();
    const api = await platformAs('alice');
    await api.post(`/v1/workflow-versions/${w.v}/publish`, {});
    await open(page, w.workflow.id);
    await expect(page.getByText('This version is read-only.').first()).toBeVisible();
    const before = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`)).states.length;
    await page.locator('.react-flow__pane').evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData('application/x-wb-state-kind', 'normal');
      const r = el.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.x + 300, clientY: r.y + 300 };
      el.dispatchEvent(new DragEvent('dragover', init));
      el.dispatchEvent(new DragEvent('drop', init));
    });
    await page.waitForTimeout(1_500);
    expect((await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.v}`)).states.length).toBe(before);
    await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(before);
  });
});
