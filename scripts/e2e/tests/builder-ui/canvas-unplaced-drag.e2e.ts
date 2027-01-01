import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { currentTier, tenantFor } from '../../support/tenant';

const WS = tenantFor(currentTier()).slug;
type Pos = { x: number; y: number };

test.describe('[builder-ui] canvas: states stored without a position @core', () => {
  async function seedUnplaced() {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_up'), name: `Unplaced ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    for (const [i, name] of ['Submitted', 'Assign driver', 'In transit'].entries()) await api.post(`/v1/workflow-versions/${v}/states`, { key: `s${i}`, name, kind: 'normal', position: { x: 0, y: 0 } });
    // an imported workflow: no state has a position
    await adminSql('update public.states set position = null where version_id = $1', [v]);
    const read = async () => Object.fromEntries((await api.get<{ states: { key: string; position: Pos }[] }>(`/v1/workflow-versions/${v}`)).states.map((s) => [s.key, s.position]));
    const stored = async () => (await adminSql('select key, position from public.states where version_id = $1', [v])) as { key: string; position: Pos | null }[];
    return { wf, api, read, stored };
  }

  test('the first drag keeps every other state where it was drawn, also after a reload', async ({ page }) => {
    test.setTimeout(120_000);
    const { wf, read, stored } = await seedUnplaced();
    const drawn = await read();
    expect(Object.keys(drawn).length).toBeGreaterThanOrEqual(5);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const node = page.getByTestId('state-node-s1');
    await expect(node).toBeVisible();
    await page.waitForTimeout(1_500);
    // opening writes nothing
    expect((await stored()).every((r) => r.position === null)).toBe(true);
    const box = (await node.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2 + 150, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await read()).s1).not.toEqual(drawn.s1);
    await page.reload();
    await expect(page.getByTestId('state-node-s1')).toBeVisible();
    const after = await read();
    for (const [key, p] of Object.entries(drawn)) if (key !== 's1') expect(after[key], `${key} stays where it was drawn`).toEqual(p);
    expect((await stored()).every((r) => r.position !== null)).toBe(true);
  });

  test('two first drags at once both keep their dragged position (the backfill does not overwrite the other drag)', async () => {
    test.setTimeout(120_000);
    // overlapping first drags used to clash: one transaction's backfill of the unplaced states overwrote the other's drag. Several workflows, as the clash is a race.
    for (let round = 0; round < 6; round++) {
      const { wf, api, read } = await seedUnplaced();
      const ids = Object.fromEntries((await api.get<{ states: { id: string; key: string }[] }>(`/v1/workflow-versions/${wf.draftVersionId}`)).states.map((x) => [x.key, x.id]));
      const a = { x: 1111, y: 222 };
      const b = { x: 2222, y: 333 };
      await Promise.all([api.patch(`/v1/states/${ids.s0}`, { position: a }), api.patch(`/v1/states/${ids.s1}`, { position: b })]);
      const after = await read();
      expect(after.s0, `round ${round}: s0`).toEqual(a);
      expect(after.s1, `round ${round}: s1`).toEqual(b);
    }
  });

  test('a single state read or update answers with the place it is drawn at, not 0,0', async () => {
    const { wf, api, read } = await seedUnplaced();
    const drawn = await read();
    const s = (await api.get<{ states: { id: string; key: string }[] }>(`/v1/workflow-versions/${wf.draftVersionId}`)).states.find((x) => x.key === 's2')!;
    const out = await api.patch<{ position: Pos }>(`/v1/states/${s.id}`, { name: 'In transit 2' });
    expect(out.position).toEqual(drawn.s2);
    expect(out.position).not.toEqual({ x: 0, y: 0 });
    // a rename stores nothing: the state is still unplaced
    expect((await adminSql('select position from public.states where id = $1', [s.id]))[0]).toEqual({ position: null });
    const created = await api.post<{ position: Pos }>(`/v1/workflow-versions/${wf.draftVersionId}/states`, { key: 'extra', name: 'Extra', kind: 'normal' });
    expect(created.position).not.toEqual({ x: 0, y: 0 });
    expect((await read()).extra).toEqual(created.position);
  });
});
