import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-B: a dense workflow (14 states, 35 transitions) draws its transition labels clear of the state nodes. The page audit's detector samples 40 overlaps per page, so a
// regression can hide behind the cap; this counts them all (the cap is lifted for this test only) and must not exceed what main's canvas draws on the same graph.
const WS = tenantFor(currentTier()).slug;
const DETECT = fs.readFileSync(path.join(__dirname, '../../../ui-audit/detect.js'), 'utf8');

/** What main's canvas (before the node header strip) counts on the graph below: the PR may not draw more. */
const MAIN_UNCAPPED = { desktop: 27, laptop: 19 }; // counted on main's canvas (origin/main 1123) with this graph, at 1440 and 1024

const NAMES = ['Parking reject', 'CM reject from DM approved', 'Shift handover', 'Maintenance drop', 'Returned', 'Escalate to site head', 'Reopen after inspection', 'Vendor reassign', 'Hold for parts', 'Approve spend', 'Reject spend', 'Close out', 'Back to draft', 'Recall'];

async function seedDense() {
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E dense ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Dense table' });
    const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: 'Dense flow', statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
    const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const v = workflow.versions.find((x) => x.status === 'draft')!.id;
    const graph = await api.get<{ states: { id: string; key: string; kind: string }[] }>(`/v1/workflow-versions/${v}`);
    const keys = ['start'];
    // the bound workflow starts with a start and a done state; 12 more in rows of five, 260 apart as the builder lays them out
    const start = graph.states.find((s) => s.kind === 'initial')!;
    const done = graph.states.find((s) => s.kind === 'final')!;
    keys[0] = start.key;
    for (let i = 0; i < 12; i++) {
      const key = `s${i}`;
      await api.post(`/v1/workflow-versions/${v}/states`, { key, name: ['Draft', 'Submitted', 'In review', 'Approved', 'Parked', 'Returned', 'Maintenance drop', 'Shift end', 'Rejected', 'Reopened', 'Vendor', 'Hold'][i], kind: 'normal', position: { x: 300 + (i % 5) * 260, y: 60 + Math.floor(i / 5) * 190 } });
      keys.push(key);
    }
    keys.push(done.key);
    let n = 0;
    const link = async (a: number, b: number) => {
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: `t${n}`, name: NAMES[n % NAMES.length]! + (n >= NAMES.length ? ` ${Math.floor(n / NAMES.length) + 1}` : ''), fromStateKey: keys[a]!, toStateKey: keys[b]! });
      n++;
    };
    for (let i = 0; i < 13; i++) await link(i, i + 1);
    for (let i = 0; i < 12; i++) await link(i, i + 2);
    for (let i = 0; n < 35; i++) await link(i, (i + 3) % 14);
    expect(n).toBe(35);
    return { workflow };

}

test.describe('[builder-ui] dense workflow canvas @core', () => {
  test('the labels of 35 transitions over 14 states overlap no more than on main, counted without the audit cap', async ({ page }) => {
    test.setTimeout(120_000);
    const { workflow } = await seedDense();

    await signIn(page, 'alice', 'builder');
    const counts: Record<string, number> = {};
    for (const [name, width, height] of [['desktop', 1440, 900], ['laptop', 1024, 768]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
      await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(14);
      await page.waitForTimeout(4_000); // the view and the label places settle
      await page.evaluate(() => ((window as unknown as { __AUDIT_OVERLAP_CAP: number }).__AUDIT_OVERLAP_CAP = 100_000));
      const r = (await page.evaluate(DETECT)) as { overlaps: { a: string; b: string }[] };
      counts[name] = r.overlaps.length;
      console.log(`dense overlaps ${name}: ${r.overlaps.length}\n${r.overlaps.map((o) => `  ${o.a} | ${o.b}`).join('\n')}`);
    }
    console.log(`DENSE_COUNTS ${JSON.stringify(counts)}`);
    expect(counts.desktop, 'desktop').toBeLessThanOrEqual(MAIN_UNCAPPED.desktop);
    expect(counts.laptop, 'laptop').toBeLessThanOrEqual(MAIN_UNCAPPED.laptop);
  });

  test('on a first and on a warm load every state of a ten-state workflow lies inside the canvas, not under the inspector', async ({ page }) => {
    test.setTimeout(120_000);
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E mid ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Mid table' });
    const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: 'Mid flow', statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
    const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const v = workflow.versions.find((x) => x.status === 'draft')!.id;
    const graph = await api.get<{ states: { key: string; kind: string }[] }>(`/v1/workflow-versions/${v}`);
    const keys = [graph.states.find((x) => x.kind === 'initial')!.key];
    // start and done plus eight: three columns 260 apart (about 990px wide with the start and done states, more than the canvas shows at the dense zoom floor)
    for (let i = 0; i < 8; i++) {
      await api.post(`/v1/workflow-versions/${v}/states`, { key: `m${i}`, name: ['Draft', 'Submitted', 'In review', 'Approved', 'Parked', 'Returned', 'Rejected', 'Reopened'][i], kind: 'normal', position: { x: 300 + (i % 3) * 260, y: 60 + Math.floor(i / 3) * 190 } });
      keys.push(`m${i}`);
    }
    keys.push(graph.states.find((x) => x.kind === 'final')!.key);
    for (let i = 0; i < keys.length - 1; i++) await api.post(`/v1/workflow-versions/${v}/transitions`, { key: `t${i}`, name: `Step ${i}`, fromStateKey: keys[i]!, toStateKey: keys[i + 1]! });
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const load of ['first', 'warm', 'warm again']) {
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
      await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(10);
      await page.waitForTimeout(3_000); // the view settles
      const pane = (await page.locator('.react-flow__pane').boundingBox())!;
      const outside: string[] = [];
      for (const node of await page.locator('[data-testid^="state-node-"]').all()) {
        const b = (await node.boundingBox())!;
        if (b.x < pane.x - 1 || b.y < pane.y - 1 || b.x + b.width > pane.x + pane.width + 1 || b.y + b.height > pane.y + pane.height + 1) outside.push(`${await node.getAttribute('data-testid')} x${Math.round(b.x)}-${Math.round(b.x + b.width)} y${Math.round(b.y)}-${Math.round(b.y + b.height)}`);
      }
      console.log(`MID ${load}: pane x${Math.round(pane.x)}-${Math.round(pane.x + pane.width)}, outside: ${outside.join(' | ') || 'none'}`);
      expect(outside, `${load} load: states outside the canvas`).toEqual([]);
      // the graph was too wide for the open palette: it is an overlay now, and its open button does not sit on the hint
      const btn = (await page.getByTestId('palette-open').boundingBox())!;
      const hint = (await page.getByText(/^Drag from a state/).boundingBox())!;
      expect(hint.x, `${load} load: the hint starts right of the palette button`).toBeGreaterThanOrEqual(btn.x + btn.width);
    }
  });

  test('on a first and on a warm load every state of the audit workflow lies inside the canvas', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    const href = await page.locator(`a[href^="/w/${WS}/workflows/"]`).first().getAttribute('href');
    for (const load of ['first', 'warm', 'warm again']) {
      await page.goto(`${process.env.BUILDER_URL}${href}`);
      await expect(page.locator('[data-testid^="state-node-"]').first()).toBeVisible();
      await page.waitForTimeout(3_000); // the view settles
      const pane = (await page.locator('.react-flow__pane').boundingBox())!;
      const nodes = await page.locator('[data-testid^="state-node-"]').all();
      const outside: string[] = [];
      for (const node of nodes) {
        const b = (await node.boundingBox())!;
        if (b.x < pane.x - 1 || b.y < pane.y - 1 || b.x + b.width > pane.x + pane.width + 1 || b.y + b.height > pane.y + pane.height + 1) outside.push(`${await node.getAttribute('data-testid')} x${Math.round(b.x)}-${Math.round(b.x + b.width)} y${Math.round(b.y)}-${Math.round(b.y + b.height)}`);
      }
      console.log(`WARM ${load}: ${nodes.length} states, pane x${Math.round(pane.x)}-${Math.round(pane.x + pane.width)} y${Math.round(pane.y)}-${Math.round(pane.y + pane.height)}, outside: ${outside.join(' | ') || 'none'}`);
      expect(outside, `${load} load: states outside the canvas`).toEqual([]);
    }
  });

  /** A DP-lifecycle-shaped workflow: 12 states in the lanes of the real diagram and 39 transitions: the 15 of the diagram plus the exits every state has. */
  async function seedDpLifecycle() {
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E dp ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'DP table' });
    const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: 'DP lifecycle', statusColumn: { key: uniqueKey('e2e_st'), label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const v = workflow.versions.find((x) => x.status === 'draft')!.id;
    const graph = await api.get<{ states: { key: string; kind: string }[] }>(`/v1/workflow-versions/${v}`);
    const startKey = graph.states.find((x) => x.kind === 'initial')!.key;
    const doneKey = graph.states.find((x) => x.kind === 'final')!.key;
    // [key, name, lane row, column]: the diagram's lanes are rows, its columns are 260 apart
    const layout: [string, string, number, number][] = [
      ['verification', 'Verification', 0, 1], ['agreement', 'Agreement', 0, 2], ['ready', 'Ready', 0, 3], ['on_road', 'On road', 0, 4],
      ['recovered', 'Recovered', 1, 2], ['vehicle_in_service', 'Vehicle in service', 1, 3], ['temp_dropped', 'Temp dropped', 1, 4],
      ['reactivated', 'Reactivated', 2, 1], ['to_onboard', 'To onboard', 2, 3], ['blacklisted', 'Blacklisted', 3, 4],
    ];
    for (const [key, name, row, col] of layout) await api.post(`/v1/workflow-versions/${v}/states`, { key, name, kind: 'normal', position: { x: 60 + col * 260, y: 60 + row * 190 } });
    const all = [startKey, ...layout.map((l) => l[0]), doneKey]; // the final state stands for "Permanent dropped"
    const real: [string, string, string][] = [
      [startKey, 'verification', 'submit docs'], ['verification', 'agreement', 'verify'], ['agreement', 'ready', 'sign'], ['ready', 'on_road', 'hand-over'], ['on_road', 'temp_dropped', 'temp drop'],
      ['temp_dropped', 'on_road', 'resume'], ['on_road', 'vehicle_in_service', 'service'], ['vehicle_in_service', 'on_road', 'done'], ['on_road', 'recovered', 'recovery'], ['recovered', doneKey, 'drop'],
      ['recovered', 'to_onboard', 're-check'], [doneKey, 'reactivated', 'reactivate'], ['reactivated', 'verification', 're-verify'], ['to_onboard', 'ready', 'ready again'], ['on_road', 'blacklisted', 'blacklist'],
    ];
    let n = 0;
    const seen = new Set<string>();
    const add = async (from: string, to: string, name: string) => {
      if (from === to || seen.has(`${from}>${to}`)) return false;
      seen.add(`${from}>${to}`);
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: `d${n++}`, name, fromStateKey: from, toStateKey: to });
      return true;
    };
    for (const [a, b, name] of real) await add(a, b, name);
    // the exits: any live state can be blacklisted or dropped for good, and sent back to verification
    for (const key of all) if (n < 39) await add(key, 'blacklisted', `Blacklist from ${key.replace(/_/g, ' ')}`);
    for (const key of all) if (n < 39) await add(key, doneKey, `Drop ${key.replace(/_/g, ' ')} for good`);
    for (const key of all) if (n < 39) await add(key, 'verification', `Re-verify ${key.replace(/_/g, ' ')}`);
    expect(n).toBe(39);
    return { workflow };
  }

  test('on the 39 transitions of the DP lifecycle no label sits on a state or on another label, at 1440 and 820; at 390 the designer is not offered', async ({ page }) => {
    test.setTimeout(180_000);
    const { workflow } = await seedDpLifecycle();
    await signIn(page, 'alice', 'builder');
    for (const [width, height] of [[1440, 900], [820, 1180]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
      await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(12);
      await page.waitForTimeout(4_000); // the view and the label places settle
      const r = await page.evaluate(() => {
        const box = (e: Element) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
        const hit = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) => a.x < b.x + b.w - 1 && a.x + a.w > b.x + 1 && a.y < b.y + b.h - 1 && a.y + a.h > b.y + 1;
        const labels = [...document.querySelectorAll('[data-testid^="transition-edge-"]')].map((e) => ({ id: e.getAttribute('data-testid')!, b: box(e) }));
        const states = [...document.querySelectorAll('[data-testid^="state-node-"]')].map((e) => ({ id: e.getAttribute('data-testid')!, b: box(e) }));
        const onState = labels.flatMap((l) => states.filter((s) => hit(l.b, s.b)).map((s) => `${l.id} on ${s.id}`));
        const onLabel = labels.flatMap((l, i) => labels.slice(i + 1).filter((q) => hit(l.b, q.b)).map((q) => `${l.id} x ${q.id}`));
        // every leader starts ON its own edge's path and ends at ITS label's centre (a leader drawn from a wrong point would pass the overlap counts)
        const badLeaders: string[] = [];
        for (const lead of document.querySelectorAll<SVGPathElement>('[data-testid^="label-leader-"]')) {
          const key = lead.getAttribute('data-testid')!.replace('label-leader-', '');
          const nums = (lead.getAttribute('d') ?? '').match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
          const [sx, sy, ex, ey] = nums as [number, number, number, number];
          const edge = lead.parentElement?.querySelector<SVGPathElement>('path.react-flow__edge-path');
          const label = document.querySelector<HTMLElement>(`[data-testid="transition-edge-${key}"]`);
          const at = /translate\(([-\d.]+)px, ([-\d.]+)px\)\s*$/.exec(label?.style.transform ?? '');
          if (!edge || !at) { badLeaders.push(`${key}: no edge path or label`); continue; }
          let near = Infinity;
          const len = edge.getTotalLength();
          for (let d = 0; d <= len; d += 2) { const q = edge.getPointAtLength(d); near = Math.min(near, Math.hypot(q.x - sx, q.y - sy)); }
          if (near > 3) badLeaders.push(`${key}: starts ${Math.round(near)}px off its edge`);
          if (Math.hypot(Number(at[1]) - ex, Number(at[2]) - ey) > 1) badLeaders.push(`${key}: ends ${Math.round(Math.hypot(Number(at[1]) - ex, Number(at[2]) - ey))}px from its label`);
        }
        return { labels: labels.length, onState, onLabel, badLeaders, leaders: document.querySelectorAll('[data-testid^="label-leader-"]').length };
      });
      console.log(`DP lifecycle @${width}: ${r.labels} labels, ${r.leaders} leaders, on a state ${r.onState.length}, on a label ${r.onLabel.length}`);
      expect(r.labels, "the 39 transitions seeded and the one the bound workflow starts with").toBeGreaterThanOrEqual(39);
      expect(r.onState, `@${width}: labels on a state`).toEqual([]);
      expect(r.onLabel, `@${width}: labels on another label`).toEqual([]);
      expect(r.leaders, `@${width}: some labels are tied back by a leader`).toBeGreaterThan(0);
      expect(r.badLeaders, `@${width}: leaders that do not start on their edge or end at their label`).toEqual([]);
    }
    // a leader follows its edge: grey at rest, the primary colour while the edge is hovered
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
    await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(12);
    await page.waitForTimeout(4_000);
    const leader = page.locator('[data-testid^="label-leader-"]').first();
    const stroke = () => leader.evaluate((l) => getComputedStyle(l).stroke);
    const primary = await page.evaluate(() => { const s = document.createElement('span'); s.style.color = 'var(--primary)'; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c; });
    const rest = await stroke();
    expect(rest, 'at rest the leader is not primary').not.toBe(primary);
    // a free point on the leader's own edge line (the edge's hit area, not a label or state drawn over it)
    const pt = await leader.evaluate((l) => {
      const g = l.parentElement!;
      const edge = g.querySelector<SVGPathElement>('path.react-flow__edge-path')!;
      const m = edge.getScreenCTM()!;
      const len = edge.getTotalLength();
      for (let f = 0.05; f < 0.96; f += 0.01) {
        const q = edge.getPointAtLength(len * f);
        const x = q.x * m.a + q.y * m.c + m.e, y = q.x * m.b + q.y * m.d + m.f;
        const hit = document.elementFromPoint(x, y);
        if (hit && g.contains(hit)) return { x, y };
      }
      return null;
    });
    expect(pt, 'a free point on the leader\'s edge').not.toBeNull();
    await page.mouse.move(pt!.x, pt!.y);
    await expect.poll(stroke, 'hovering the edge draws its leader primary').toBe(primary);
    await page.mouse.move(2, 2);
    await expect.poll(stroke).toBe(rest);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
  });

  test('a canvas loaded while the page is busy is fitted to Start, inside the canvas (the first fit is not lost to a re-render)', async ({ page }) => {
    test.setTimeout(300_000);
    const { workflow } = await seedDense();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 820, height: 1180 });
    // A busy page paints late: hold every animation frame 150 ms, so the page re-renders between a fit being scheduled and it running.
    await page.addInitScript(() => {
      const raf = window.requestAnimationFrame.bind(window);
      const held = new Map<number, ReturnType<typeof setTimeout>>();
      let n = 0;
      window.requestAnimationFrame = (cb) => {
        const id = ++n;
        held.set(id, setTimeout(() => { held.delete(id); raf(cb); }, 150));
        return id;
      };
      window.cancelAnimationFrame = (id) => { clearTimeout(held.get(id)); held.delete(id); };
    });
    await page.route('**/v1/**', async (route) => {
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 140));
      await route.continue();
    });
    for (let i = 0; i < 6; i++) {
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`, { waitUntil: 'commit', timeout: 60_000 });
      await expect(page.locator('[data-testid^="state-node-"]')).toHaveCount(14, { timeout: 60_000 });
      await page.waitForTimeout(3_000); // the view settles
      const pane = (await page.locator('.react-flow__pane').boundingBox())!;
      const start = (await page.getByTestId('state-node-start').boundingBox())!;
      expect(start.x, `load ${i + 1}: Start at x=${Math.round(start.x)}, pane from x=${Math.round(pane.x)}`).toBeGreaterThanOrEqual(pane.x - 1);
      expect(start.x + start.width, `load ${i + 1}: Start's right edge`).toBeLessThanOrEqual(pane.x + pane.width + 1);
    }
  });

  test('a workflow with an Any state transition is fitted too (the Any state node has no measured size)', async ({ page }) => {
    test.setTimeout(120_000);
    const { workflow } = await seedDense();
    const api = await platformAs('alice');
    const v = (await api.get<WorkflowDTO>(`/v1/workflows/${workflow.id}`)).versions.find((x) => x.status === 'draft')!.id;
    await adminSql('update public.transitions set from_state_id = null where version_id = $1 and key = $2', [v, 't0']);
    await signIn(page, 'alice', 'builder');
    for (const width of [1440, 820]) {
      await page.setViewportSize({ width, height: width === 820 ? 1180 : 900 });
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
      await expect(page.getByTestId('anywhere-node')).toBeVisible();
      await page.waitForTimeout(2_500);
      const pane = (await page.locator('.react-flow__pane').boundingBox())!;
      const start = (await page.getByTestId('state-node-start').boundingBox())!;
      const t = await page.locator('.react-flow__viewport').evaluate((el) => getComputedStyle(el).transform);
      expect(t, `@${width}: the canvas was fitted (not translate(0,0) scale(1))`).not.toBe('matrix(1, 0, 0, 1, 0, 0)');
      expect(start.x, `@${width}: Start at x=${Math.round(start.x)}, pane from x=${Math.round(pane.x)}`).toBeGreaterThanOrEqual(pane.x - 1);
    }
  });
});
