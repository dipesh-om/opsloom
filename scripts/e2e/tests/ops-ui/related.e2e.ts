import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, RowDTO, RowDetailDTO, TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { USER_ID } from '../../support/every-type-table';
import { signIn } from '../../support/auth';
import { axeAndShot as axeShot, settled } from '../../support/axe-shot';
import { archiveFixtures, newFixtureModuleKey, trackFixture } from '../../support/cleanup';
import { openSection } from '../../support/record-sections';

// CE-O6: the Related card on the record page: latest per group, History behind a button (paged), change history of a column.
async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] related records (CE-O6) @full', () => {
  for (const width of [1440, 1024, 375]) test(`a vehicle shows its latest allotment, the older ones behind History, and its hub changes @${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const vehicles = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `veh_${key.slice(4)}`, name: 'vehicles' });
    await api.post(`/v1/tables/${vehicles.id}/columns`, { key: 'plate', label: 'Plate', type: 'text' });
    await api.post(`/v1/tables/${vehicles.id}/columns`, { key: 'hub', label: 'Hub', type: 'text' });
    const allot = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `alt_${key.slice(4)}`, name: 'allotments' });
    await api.post(`/v1/tables/${allot.id}/columns`, { key: 'driver', label: 'Driver', type: 'text' });
    await api.post(`/v1/tables/${allot.id}/columns`, { key: 'vehicle', label: 'Vehicle', type: 'link', linkTableId: vehicles.id });
    trackFixture(mod.id, key, [allot.id, vehicles.id]);

    const car = await api.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { plate: 'MH12-0001', hub: 'Kothrud' } });
    for (const driver of ['Asha', 'Bilal', 'Chitra']) await api.post(`/v1/tables/${allot.id}/rows`, { values: { driver, vehicle: car.id } });
    for (const hub of ['Hinjewadi', 'Andheri']) {
      const d = await api.get<RowDetailDTO>(`/v1/tables/${vehicles.id}/rows/${car.id}`);
      await api.patch(`/v1/tables/${vehicles.id}/rows/${car.id}`, { values: { hub }, expectedVersion: d.row.version });
    }

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${vehicles.id}/r/${car.id}`);
    const panel = page.getByTestId('related-panel');
    await expect(panel).toBeVisible();
    await openSection(page, 'Related records');
    await openSection(page, 'Change history');

    // the latest allotment (newest first) is shown; the older ones only after History
    const links = panel.getByTestId('related-link');
    await expect(links.getByText('Chitra')).toBeVisible();
    await expect(links.getByText('Asha')).toHaveCount(0);
    await links.getByRole('button', { name: 'History' }).click();
    await expect(links.getByText('Bilal')).toBeVisible();
    await expect(links.getByText('Asha')).toBeVisible();

    // the hub's change history: latest change, then the earlier one
    const changes = panel.getByTestId('related-field_history').getByRole('region', { name: 'Hub' });
    await expect(changes.getByText('Andheri')).toBeVisible();
    await changes.getByRole('button', { name: 'History' }).click();
    await expect(changes.getByText('Hinjewadi').first()).toBeVisible();

    await page.waitForTimeout(500);
    await axeAndShot(page, 'related-card', width);
  });

  // one vehicle with 25 allotments: history pages (limit 20), order, no duplicates, focus and announcement, Retry
  test('History pages: 20 then the rest, newest first, no duplicates, focus on the first new record; a failed page retries', async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const vehicles = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `veh_${key.slice(4)}`, name: 'vehicles' });
    await api.post(`/v1/tables/${vehicles.id}/columns`, { key: 'plate', label: 'Plate', type: 'text' });
    const allot = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `alt_${key.slice(4)}`, name: 'allotments' });
    await api.post(`/v1/tables/${allot.id}/columns`, { key: 'driver', label: 'Driver', type: 'text' });
    await api.post(`/v1/tables/${allot.id}/columns`, { key: 'vehicle', label: 'Vehicle', type: 'link', linkTableId: vehicles.id });
    trackFixture(mod.id, key, [allot.id, vehicles.id]);
    const car = await api.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { plate: 'MH12-0002' } });
    const names = Array.from({ length: 25 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
    for (const driver of names) await api.post(`/v1/tables/${allot.id}/rows`, { values: { driver, vehicle: car.id } });

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${vehicles.id}/r/${car.id}`);
    await openSection(page, 'Related records');
    const box = page.getByTestId('related-link').getByRole('region').first();
    await expect(box.getByText('D25')).toBeVisible();

    // the first History request fails once: a message with Retry, then the page loads
    let offline = true;
    await page.route((u) => u.search.includes('history=all'), (route) => (offline ? route.abort() : route.continue()));
    await box.getByRole('button', { name: /^History/ }).click();
    await expect(box.getByText('History could not be loaded')).toBeVisible();
    offline = false;
    await box.getByRole('button', { name: 'Retry' }).click();
    const list = box.getByRole('list', { name: /older records/ });
    await expect(list.getByRole('listitem')).toHaveCount(20);

    await box.getByRole('button', { name: /^Load more/ }).click();
    await expect(list.getByRole('listitem')).toHaveCount(24);
    await expect(box.getByRole('button', { name: /^Load more/ })).toHaveCount(0);
    // focus moved to the first new record (not lost with the button), and the append was announced
    await expect(list.getByRole('listitem').nth(20)).toBeFocused();
    await expect(box.getByRole('status').filter({ hasText: '4 more records loaded' })).toBeAttached();
    const drivers = (await list.getByRole('listitem').allInnerTexts()).map((t) => /D\d\d/.exec(t)?.[0]);
    expect(drivers).toEqual(names.slice(0, 24).reverse()); // D24 … D01: newest first, none twice, none missing
  });

  // a masked value stays masked (and is read out as masked); a collapsed History does not carry over to another record
  test('masked values stay masked, and following a link to another record starts collapsed', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const vehicles = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `veh_${key.slice(4)}`, name: 'vehicles' });
    await api.post(`/v1/tables/${vehicles.id}/columns`, { key: 'plate', label: 'Plate', type: 'text' });
    trackFixture(mod.id, key, [vehicles.id]);
    const one = await api.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { plate: 'ONE' } });
    const two = await api.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { plate: 'TWO' } });
    const row = (id: string, driver: string) => ({ id, rowNo: 1, displayId: `ALT-${driver}`, version: 1, createdAt: '2026-10-01T00:00:00Z', createdBy: null, updatedAt: '2026-10-01T00:00:00Z', updatedBy: null, archivedAt: null, values: { plate: '••••••' }, masked: ['plate'], ruleIssues: [] });
    await page.route((u) => u.pathname.endsWith('/related') && u.searchParams.get('kind') === 'link', (route) => route.fulfill({
      json: { groups: [{ group: { kind: 'link', key: 'c1', label: 'allotments · vehicle' }, latest: { type: 'row', tableId: vehicles.id, row: row(two.id, 'X') } }] },
    }));

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${vehicles.id}/r/${one.id}`);
    await openSection(page, 'Related records');
    const box = page.getByTestId('related-link').getByRole('region').first();
    await expect(box.getByText('••••••')).toBeVisible();
    await expect(box.getByText('(masked)')).toBeAttached();
    await page.route((u) => u.search.includes('history=all'), (route) => route.fulfill({ json: { groups: [{ group: { kind: 'link', key: 'c1', label: 'allotments · vehicle' }, latest: null, history: [], nextCursor: null }] } }));
    await box.getByRole('button', { name: /^History/ }).click();
    await expect(box.getByText('No older records.')).toBeVisible();
    // the record link inside the card goes to another record of the same table: History starts collapsed there
    await box.getByRole('link', { name: 'ALT-X' }).click();
    await expect(page).toHaveURL(new RegExp(`/r/${two.id}`));
    // a new record starts with every section closed; open it again to see History collapsed
    await expect(page.getByRole('button', { name: 'Related records', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await openSection(page, 'Related records');
    await expect(page.getByTestId('related-link').getByRole('region').first().getByRole('button', { name: /^History/ })).toHaveAttribute('aria-expanded', 'false');
  });

  // a reader whose row scope hides every linking record gets no box for the group (no count, no placeholder), but keeps the rest
  test('a reader whose scope hides the linking rows sees no box for them', async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const alice = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const vehicles = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `veh_${key.slice(4)}`, name: 'vehicles' });
    await alice.post(`/v1/tables/${vehicles.id}/columns`, { key: 'hub', label: 'Hub', type: 'text' });
    const allot = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `alt_${key.slice(4)}`, name: 'allotments' });
    await alice.post(`/v1/tables/${allot.id}/columns`, { key: 'vehicle', label: 'Vehicle', type: 'link', linkTableId: vehicles.id });
    trackFixture(mod.id, key, [allot.id, vehicles.id]);
    const car = await alice.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { hub: 'Kothrud' } });
    await alice.post(`/v1/tables/${allot.id}/rows`, { values: { vehicle: car.id } });
    const d = await alice.get<RowDetailDTO>(`/v1/tables/${vehicles.id}/rows/${car.id}`);
    await alice.patch(`/v1/tables/${vehicles.id}/rows/${car.id}`, { values: { hub: 'Andheri' }, expectedVersion: d.row.version });

    const role = `rel_${key.slice(4, 12)}`;
    await alice.put(`/v1/workspaces/${WORKSPACE.slug}/roles/${role}`, { name: 'Vehicles only', description: null, permissions: [] });
    await alice.put(`/v1/tables/${vehicles.id}/access/${role}`, { actions: ['view'], scopes: {} });
    // a table grant replaces the module default for that role: the reader's roles may only view allotments whose Vehicle is empty (none here)
    const none = { actions: ['view'], scopes: { view: { '==': [{ var: 'row.vehicle' }, null] } } };
    for (const r of ['member', role]) await alice.put(`/v1/tables/${allot.id}/access/${r}`, none);
    const members = await alice.get<{ userId: string; roleKeys: string[] }[]>(`/v1/workspaces/${WORKSPACE.slug}/members`);
    const dave = members.find((m) => m.userId === USER_ID.dave)!;
    await alice.patch(`/v1/workspaces/${WORKSPACE.slug}/members/${USER_ID.dave}`, { roleKeys: [role] });
    try {
      await signIn(page, 'dave', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${vehicles.id}/r/${car.id}`);
      await expect(page.getByTestId('related-field_history')).toBeVisible();
      // the section header is always there; what the reader may not see is not: no box and no mention of the allotments
      await openSection(page, 'Related records');
      await openSection(page, 'Change history');
      await expect(page.getByTestId('related-link').getByRole('region')).toHaveCount(0);
      await expect(page.getByTestId('related-panel').getByText(/allotments/i)).toHaveCount(0);
    } finally {
      await alice.patch(`/v1/workspaces/${WORKSPACE.slug}/members/${USER_ID.dave}`, { roleKeys: dave.roleKeys });
    }
  });

  // the step groups come from the engine's run port: stubbed here (the real path is rows_related_step.int-spec.ts / rows_related_views_step.int-spec.ts)
  for (const width of [1440, 1024, 375]) test(`the workflow runs card: the newest run, "No run yet", and the state path behind History, paged @${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const vehicles = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `veh_${key.slice(4)}`, name: 'vehicles' });
    await api.post(`/v1/tables/${vehicles.id}/columns`, { key: 'plate', label: 'Plate', type: 'text' });
    trackFixture(mod.id, key, [vehicles.id]);
    const car = await api.post<RowDTO>(`/v1/tables/${vehicles.id}/rows`, { values: { plate: 'MH12-0003' } });
    const step = (runNo: number, from: string | null, to: string, at: string) => ({ type: 'step', runId: `r${runNo}`, runNo, kind: 'transition', fromState: from ? { key: from.toLowerCase(), name: from } : null, toState: { key: to.toLowerCase(), name: to }, transitionKey: 'go', actorKind: 'user', actorId: null, at });
    const cursors: (string | null)[] = [];
    await page.route((u) => u.pathname.endsWith('/related') && u.searchParams.get('kind') === 'step', (route) => {
      const u = new URL(route.request().url());
      if (u.searchParams.get('history') === 'all') {
        const cursor = u.searchParams.get('cursor');
        cursors.push(cursor);
        const forS1 = u.searchParams.get('key') === 's1';
        const items = !forS1 ? [] : cursor ? [step(3, null, 'Draft', '2026-10-01T09:00:00Z')] : [step(3, 'Submitted', 'In review', '2026-10-02T10:30:00Z'), step(3, 'Draft', 'Submitted', '2026-10-01T12:00:00Z')];
        return route.fulfill({ json: { groups: [{ group: { kind: 'step', key: u.searchParams.get('key'), label: forS1 ? 'Approval' : 'Inspection' }, latest: null, history: items, nextCursor: forS1 && !cursor ? 'p2' : null }] } });
      }
      return route.fulfill({
        json: {
          groups: [
            { group: { kind: 'step', key: 's1', label: 'Approval' }, latest: { type: 'run', run: { id: 'r1', runNo: 3, workflowId: 'w1', workflowName: 'Vehicle approval', status: 'running', state: { key: 'review', name: 'In review' }, startedAt: '2026-10-01T09:00:00Z', updatedAt: '2026-10-02T10:30:00Z' } } },
            { group: { kind: 'step', key: 's2', label: 'Inspection' }, latest: null },
          ],
        },
      });
    });

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${vehicles.id}/r/${car.id}`);
    const card = page.getByTestId('related-step');
    await expect(card).toBeVisible();
    await openSection(page, 'Workflow runs');
    const approval = card.getByRole('region', { name: 'Approval' });
    await expect(approval.getByText('Vehicle approval')).toBeVisible();
    await expect(approval.getByText('· running · In review')).toBeVisible();
    // Spec (ops-screens design) line 176: below 1024px a related group with nothing in it is hidden (OPS-C3, wb#704), "No run yet." included
    const inspection = card.getByRole('region', { name: 'Inspection' });
    const narrow = width < 1024;
    if (narrow) await expect(inspection).toHaveCount(0);
    else await expect(inspection.getByText('No run yet.')).toBeVisible();
    expect(cursors).toEqual([]);
    // History pages the state path (newest first): from → to, run, time; then Load more brings the older move
    await approval.getByRole('button', { name: 'History' }).click();
    const path = approval.getByRole('list', { name: 'Approval, older records' });
    await expect(path.getByRole('listitem')).toHaveCount(2);
    await expect(path.getByRole('listitem').first()).toContainText('Submitted');
    await expect(path.getByRole('listitem').first()).toContainText('In review');
    await expect(path.getByRole('listitem').first()).toContainText('run #3');
    await approval.getByRole('button', { name: 'Load more, Approval' }).click();
    await expect(path.getByRole('listitem')).toHaveCount(3);
    await expect(path.getByRole('listitem').last()).toContainText('Draft');
    expect(cursors).toEqual([null, 'p2']);
    if (!narrow) {
      await inspection.getByRole('button', { name: 'History' }).click();
      await expect(inspection.getByText('No older records.')).toBeVisible();
    }
    await page.waitForTimeout(500);
    await axeShot(page, 'workflow-runs', width);
  });
});
