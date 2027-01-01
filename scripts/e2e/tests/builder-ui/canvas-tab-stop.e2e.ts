import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] the canvas is one Tab stop @core', () => {
  async function seed() {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_ts'), name: `TabStop ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    for (const [key, name, x] of [['a', 'Alpha', 360], ['b', 'Bravo', 660], ['c', 'Charlie', 960]] as const) await api.post(`/v1/workflow-versions/${v}/states`, { key, name, kind: 'normal', position: { x, y: 60 } });
    for (const [key, from, to] of [['t1', 'start', 'a'], ['t2', 'a', 'b'], ['t3', 'b', 'c']] as const) await api.post(`/v1/workflow-versions/${v}/transitions`, { key, name: `Go ${key}`, fromStateKey: from, toStateKey: to });
    return wf;
  }

  test('one state or transition is a Tab stop, Tab leaves the canvas, the arrow keys step through them and keep the zoom', async ({ page }) => {
    test.setTimeout(120_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect.poll(() => page.locator('.react-flow__node').count(), 'the seeded states are drawn').toBeGreaterThanOrEqual(4);
    await expect.poll(() => page.locator('.react-flow__edge').count(), 'the seeded transitions are drawn').toBeGreaterThanOrEqual(3);
    const tabbable = () => page.locator('.react-flow__node[tabindex="0"], .react-flow__edge[tabindex="0"]').count();
    await expect.poll(tabbable, 'exactly one state or transition is a Tab stop').toBe(1);
    await page.keyboard.press('Shift'); // a key press first, so focus below counts as keyboard focus
    await page.locator('.react-flow__edge').first().focus();
    const zoom = () => page.evaluate(() => /scale\(([\d.]+)\)/.exec((document.querySelector('.react-flow__viewport') as HTMLElement).style.transform)?.[1]);
    const z0 = await zoom();
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-id') ?? document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName);
    const first = await focused();
    await page.keyboard.press('ArrowRight');
    const second = await focused();
    expect(second, 'ArrowRight moves focus to the next transition').not.toBe(first);
    await expect(page.locator('.react-flow__edge:focus')).toHaveCount(1);
    await expect.poll(tabbable, 'the Tab stop follows focus').toBe(1);
    await page.keyboard.press('ArrowLeft');
    expect(await focused(), 'ArrowLeft goes back').toBe(first);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.react-flow__edge:focus')).toHaveCount(1);
    expect(await zoom(), 'stepping with the arrow keys does not change the zoom').toBe(z0);
    // the states come before the transitions: ArrowLeft from the first transition lands on a state
    await page.locator('.react-flow__edge').first().focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.react-flow__node:focus')).toHaveCount(1);
    await expect.poll(tabbable).toBe(1);
    await page.locator('.react-flow__edge').last().focus();
    // every state and every transition is reached by stepping, none twice
    const total = await page.locator('.react-flow__node[tabindex], .react-flow__edge[tabindex]').count();
    expect(total, 'states and transitions on the canvas').toBeGreaterThanOrEqual(7);
    await page.locator('.react-flow__node').first().focus();
    const seen = new Set<string>();
    for (let i = 0; i < total; i++) {
      seen.add(await page.evaluate(() => `${document.activeElement?.className}|${document.activeElement?.getAttribute('data-id')}`));
      await page.keyboard.press('ArrowRight');
    }
    expect(seen.size, 'every state and transition was focused once').toBe(total);
    // a state that was clicked is selected, and a plain arrow still STEPS: it never moves the state
    const node = page.locator('.react-flow__node').nth(1);
    await node.click();
    await node.focus();
    const at = await node.evaluate((n) => (n as HTMLElement).style.transform);
    const idBefore = await focused();
    await page.keyboard.press('ArrowRight');
    expect(await focused(), 'the arrow key steps from a selected state').not.toBe(idBefore);
    expect(await node.evaluate((n) => (n as HTMLElement).style.transform), 'and does not move it').toBe(at);
    await page.locator('.react-flow__edge').last().focus();
    // Tab leaves the canvas in one press
    await page.keyboard.press('Tab');
    const inCanvas = await page.evaluate(() => !!document.activeElement?.closest('.react-flow__node, .react-flow__edge'));
    expect(inCanvas, 'one Tab leaves the states and transitions').toBe(false);
    // and Shift+Tab back lands on the same one stop, not the last
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('.react-flow__edge:focus')).toHaveCount(1);
  });

  test('Escape keeps focus on the same state or transition, with or without a grab; "right" goes right', async ({ page }) => {
    test.setTimeout(120_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect.poll(() => page.locator('.react-flow__node').count()).toBeGreaterThanOrEqual(4);
    const activeId = () => page.evaluate(() => `${document.activeElement?.classList.contains('react-flow__node') ? 'node' : 'edge'}|${document.activeElement?.getAttribute('data-id')}`);
    // a state, no grab
    const state = page.locator('.react-flow__node').nth(1);
    await state.focus();
    const id = await activeId();
    await page.keyboard.press('Escape');
    expect(await activeId(), 'Escape on a state keeps focus on it').toBe(id);
    // grab with Enter, move once, Escape: focus stays; the next arrow steps and moves nothing
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowRight');
    const moved = await state.evaluate((n) => (n as HTMLElement).style.transform);
    await page.keyboard.press('Escape');
    expect(await activeId(), 'Escape on a grabbed state keeps focus on it').toBe(id);
    await page.keyboard.press('ArrowRight');
    expect(await activeId(), 'after Escape the arrow key steps').not.toBe(id);
    expect(await state.evaluate((n) => (n as HTMLElement).style.transform), 'and the state does not move further').toBe(moved);
    // a transition
    await page.locator('.react-flow__edge').first().focus();
    const edgeId = await activeId();
    await page.keyboard.press('Escape');
    expect(await activeId(), 'Escape on a transition keeps focus on it').toBe(edgeId);
    // reading order: ArrowRight through the states never goes back up a row or left within one
    await page.locator('.react-flow__node').first().focus();
    const n = await page.locator('.react-flow__node').count();
    const pos: { row: number; x: number }[] = [];
    for (let i = 0; i < n; i++) {
      pos.push(await page.evaluate(() => { const r = document.activeElement!.getBoundingClientRect(); return { row: Math.round((r.top + r.height / 2) / 80), x: r.left + r.width / 2 }; }));
      await page.keyboard.press('ArrowRight');
    }
    for (let i = 1; i < pos.length; i++) expect(pos[i]!.row * 1e5 + pos[i]!.x, `state ${i} comes after state ${i - 1} in reading order`).toBeGreaterThanOrEqual(pos[i - 1]!.row * 1e5 + pos[i - 1]!.x);
  });

  test('a grabbed state is drawn and announced, and Enter or Escape drops it; Escape in an inspector field keeps focus', async ({ page }) => {
    test.setTimeout(120_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect.poll(() => page.locator('.react-flow__node').count()).toBeGreaterThanOrEqual(4);
    const state = page.locator('.react-flow__node').filter({ hasText: 'Alpha' });
    const status = page.getByTestId('canvas-status');
    await page.keyboard.press('Shift'); // keyboard modality
    await state.focus();
    await expect(state).not.toHaveAttribute('data-grabbed', 'true');
    await page.keyboard.press('Enter');
    await expect(state, 'Enter grabs the state').toHaveAttribute('data-grabbed', 'true');
    await expect(status, 'and says so, by the state\'s real name, with how to drop it').toHaveText('Moving Alpha: arrow keys move it, Enter or Escape to drop');
    await expect(page.getByTestId('canvas-hint'), 'the same words are shown').toHaveText('Moving Alpha: arrow keys move it, Enter or Escape to drop');
    expect(await state.evaluate((n) => getComputedStyle(n).outlineStyle), 'a grabbed state wears a ring').toBe('solid');
    const before = await state.evaluate((n) => (n as HTMLElement).style.transform);
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => state.evaluate((n) => (n as HTMLElement).style.transform), 'a grabbed state moves with the arrow keys').not.toBe(before);
    await page.keyboard.press('Enter');
    await expect(state, 'Enter again drops it').not.toHaveAttribute('data-grabbed', 'true');
    await expect(status, 'letting go is announced by name').toHaveText('Dropped Alpha');
    await page.keyboard.press('Enter');
    await expect(state).toHaveAttribute('data-grabbed', 'true');
    // the hint takes the help bar's place and shares its box with nothing (Enter also selected the state: the inspector is an overlay below 1440)
    for (const width of [1440, 1024, 820]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId('inspector'), `the inspector is open at ${width}`).toBeVisible();
      await expect(page.getByTestId('state-inspector')).toBeVisible();
      const hintBox = page.getByTestId('canvas-hint');
      await expect(hintBox, `the hint is shown at ${width}`).toBeVisible();
      await expect(page.getByTestId('canvas-help'), `the help bar gives its place to the hint at ${width}`).toHaveCount(0);
      const hint = (await hintBox.boundingBox())!;
      // no other overlay shares its box: the inspector, the zoom controls, the minimap (wide screens only)
      for (const [what, loc] of [['the inspector panel (the whole aside, not its content)', page.getByTestId('inspector')], ['the zoom controls', page.locator('.react-flow__controls')], ['the minimap', page.locator('.react-flow__minimap')]] as const) {
        if (!(await loc.isVisible())) continue;
        const o = (await loc.boundingBox())!;
        const overlap = hint.x < o.x + o.width && hint.x + hint.width > o.x && hint.y < o.y + o.height && hint.y + hint.height > o.y;
        expect(overlap, `the hint does not intersect ${what} at ${width}`).toBe(false);
      }
      // and it is what is seen at its own centre (the hint ignores the pointer, so let it take it for the probe)
      const topmost = await hintBox.evaluate((el) => {
        const h = el as HTMLElement;
        h.style.pointerEvents = 'auto';
        const r = h.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        h.style.pointerEvents = '';
        return hit === h || h.contains(hit);
      });
      expect(topmost, `nothing is drawn over the hint at ${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press('Escape');
    await expect(state, 'Escape drops it').not.toHaveAttribute('data-grabbed', 'true');
    await expect(state, 'and keeps focus on it').toBeFocused();
    // Escape inside an inspector text field: focus stays in the field
    await state.click();
    const inspector = page.getByTestId('state-inspector');
    await expect(inspector).toBeVisible();
    const field = inspector.locator('input:visible').first();
    await field.focus();
    await page.keyboard.press('Escape');
    const stillIn = await page.evaluate(() => document.activeElement?.tagName);
    console.log(`Escape in an inspector field: focus on ${stillIn}, inspector visible: ${await inspector.isVisible()}`);
    expect(stillIn, 'Escape in an inspector text field does not drop focus to the page').toBe('INPUT');
  });
  // BLD-CANVAS-GRABBED-NODE-KEEP-IN-VIEW: below 1280 the inspector is an overlay that Enter opens; the grabbed state used to stay hidden under it.
  test('a grabbed state is panned clear of the inspector overlay, and stays clear as the arrow keys move it (820 and 1024)', async ({ page }) => {
    test.setTimeout(150_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    for (const width of [820, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await expect.poll(() => page.locator('.react-flow__node').count()).toBeGreaterThanOrEqual(4);
      await page.waitForTimeout(2_000); // the first fit settles
      const state = page.locator('.react-flow__node').filter({ hasText: 'Charlie' });
      const aside = page.getByTestId('inspector');
      const hidden = async () => {
        const a = (await aside.boundingBox())!;
        const n = (await state.boundingBox())!;
        const pane = (await page.locator('.react-flow__pane').boundingBox())!;
        return { under: n.x < a.x + a.width && n.x + n.width > a.x, off: n.x < pane.x || n.x + n.width > pane.x + pane.width + 1, n, a };
      };
      await page.keyboard.press('Shift');
      await state.focus();
      await page.keyboard.press('Enter');
      await expect(aside, `Enter opens the inspector at ${width}`).toBeVisible();
      await expect.poll(async () => (await hidden()).under, { message: `the grabbed state is not under the inspector at ${width}` }).toBe(false);
      for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(600);
      const after = await hidden();
      expect(after.under, `still clear of the inspector after moving it right at ${width} (node x ${Math.round(after.n.x)}..${Math.round(after.n.x + after.n.width)}, aside from ${Math.round(after.a.x)})`).toBe(false);
      expect(after.off, `and inside the canvas at ${width}`).toBe(false);
      await page.keyboard.press('Escape');
    }
  });
});
