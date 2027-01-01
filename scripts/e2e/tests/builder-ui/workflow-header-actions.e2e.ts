import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

// BLD-B4: the workflow builder header keeps Publish and the draft action (and Test on a published version) at every width, Validate down to a phone; the other nine are under More.
test.describe('[builder-ui] workflow builder header actions @core', () => {
  test('the four primary actions stay at every width and the other nine work from More', async ({ page }) => {
    test.setTimeout(180_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfHdr ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_hdr'), name: 'Header actions' });
    const v1 = wf.versions[0]!.id;
    await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
    await alice.post(`/v1/workflows/${wf.id}/draft`, {}); // v2 draft: Publish, Validate, Add state ... show
    await signIn(page, 'alice', 'builder');
    const header = page.locator('[data-slot=page-header]');
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) fs.mkdirSync(dir, { recursive: true });

    for (const width of [1440, 1024, 375]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      await expect(page.getByTestId('version-status')).toHaveText('v2 · draft');
      await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeInViewport({ ratio: 1 }); // the primary is always reachable
      await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeVisible();
      await expect(header.getByRole('button', { name: 'Validate', exact: true })).toHaveCount(width < 600 ? 0 : 1);
      for (const name of ['Add state', 'Add transition', 'Export']) await expect(header.getByRole('button', { name, exact: true })).toHaveCount(0);
      await expect(header.getByTestId('toolbar-more')).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `no sideways page scroll @${width}`).toBeLessThanOrEqual(0);
      if (dir) await page.screenshot({ path: path.join(dir, `workflow-header-${width}.png`) });

      {
        await settled(page);
        await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
        const violations = await page.evaluate(async () => {
          const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
          const r = await axe.run('[data-slot=page-header]', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
          return r.violations.map((v) => v.id);
        });
        expect(violations, `header axe @${width}`).toEqual([]);
        // a collapsed action works from the menu: Add state opens its dialog
        await header.getByTestId('toolbar-more').click();
        await page.getByRole('menuitem', { name: 'Add state', exact: true }).click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    }
  });
  // BLD-HEADER-820-LABEL-CUT: at 820 a published (read-only) workflow's name was cut to "Work or..." while New draft and Test kept their text.
  test('a published workflow keeps its whole short name in the header at 820 and 1024', async ({ page }) => {
    test.setTimeout(120_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfNm ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_nm'), name: 'Work order' });
    const v1 = wf.versions[0]!.id;
    await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
    await signIn(page, 'alice', 'builder');
    for (const width of [820, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      await expect(page.getByTestId('version-status')).toContainText('published');
      const name = page.locator('[data-slot=page-header] h1 > *').first();
      await expect(name).toHaveText('Work order');
      const cut = await name.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(cut, `the name "Work order" is not truncated at ${width} (cut by ${cut}px)`).toBeLessThanOrEqual(0);
      // the draft button keeps its text where there is room (1024) and shows its icon where the name needs the room (820)
      const draftLabel = page.locator('[data-slot=page-header]').getByRole('button', { name: 'New draft' }).locator('span');
      if (width === 820) await expect(draftLabel, 'icon only at 820').toBeHidden();
      else await expect(draftLabel, 'the label stays at 1024').toBeVisible();
    }
  });
  // BLD-HEADER-820-CRUMB-AND-LONG-NAME: at 820 "Maintenance requests" was still cut and the "Workflows" crumb read "Workflov": below 900 the crumb is a back arrow so the name gets the room.
  for (const wfName of ['Maintenance requests', 'Annual maintenance and repair requests for every building on the whole campus.'] as const) {
    test(`the header at 820, 960 and 1024 for a ${wfName.length}-character name: a back arrow below 1024, the name whole when it fits, the full name on hover`, async ({ page }) => {
      test.setTimeout(120_000);
      const alice = await platformAs('alice');
      const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfLn ${uniqueKey('w').slice(-7)}` });
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_ln'), name: wfName });
      const v1 = wf.versions[0]!.id;
      await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
      await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
      await signIn(page, 'alice', 'builder');
      for (const width of [820, 960, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
        await expect(page.getByTestId('version-status')).toContainText('published');
        const header = page.locator('[data-slot=page-header]');
        const name = header.locator('h1 > *').first();
        await expect(name).toHaveText(wfName);
        await expect(name, `the full name is the tooltip at ${width}`).toHaveAttribute('title', wfName);
        const back = header.getByRole('link', { name: 'Back to Workflows' });
        const crumb = header.getByRole('link', { name: 'Workflows', exact: true });
        if (width < 1024) {
          await expect(back, 'a back arrow below 1024').toBeVisible();
          await expect(back).toHaveAttribute('title', 'Back to Workflows');
          await expect(crumb, `no cut crumb at ${width}`).toBeHidden();
        } else {
          await expect(crumb, 'the whole crumb at 1024').toBeVisible();
        }
        if (wfName.length < 30) {
          const cut = await name.evaluate((el) => el.scrollWidth - el.clientWidth);
          expect(cut, `"${wfName}" is whole at ${width} (cut by ${cut}px)`).toBeLessThanOrEqual(0);
        }
      }
    });
  }
  // From 900 px the crumb shrinks as it does on main: the name must keep at least the room it has there (measured on main at these widths; shrink-0 on the crumb took 10-45 px of it).
  const ROOM = [
    { name: 'Maintenance requests', draft: false, width: 900, min: 151 },
    { name: 'Annual maintenance and repair requests for every building on the whole campus.', draft: false, width: 900, min: 188 },
    { name: 'Annual maintenance and repair requests for every building on the whole campus.', draft: true, width: 900, min: 211 },
    { name: 'Annual maintenance and repair requests for every building on the whole campus.', draft: false, width: 1024, min: 301 },
    { name: 'Annual maintenance and repair requests for every building on the whole campus.', draft: true, width: 1024, min: 324 },
  ] as const;
  test('from 900 px the workflow name keeps the room it has on main (the crumb is not given more)', async ({ page }) => {
    test.setTimeout(240_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfRm ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    const made = new Map<string, string>();
    for (const c of ROOM) {
      const k = `${c.name}|${c.draft}`;
      if (!made.has(k)) {
        const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_rm'), name: c.name });
        const v1 = wf.versions[0]!.id;
        await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
        if (c.draft) {
          // a draft keeps its Publish and Validate in the header: the name has less room
        } else {
          await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
        }
        made.set(k, wf.id);
      }
      await page.setViewportSize({ width: c.width, height: 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${made.get(k)!}`);
      await expect(page.getByTestId('version-status')).toContainText(c.draft ? 'draft' : 'published');
      const name = page.locator('[data-slot=page-header] h1 > *').first();
      const w = (await name.boundingBox())!.width;
      expect(w, `"${c.name.slice(0, 20)}" ${c.draft ? 'draft' : 'published'} at ${c.width}: the name box is ${Math.round(w)}px, main gives it ${c.min}`).toBeGreaterThanOrEqual(c.min - 3);
    }
  });
  // BLD-HEADER-PHONE-NAME-AND-MORE: at 360/390 on a touch phone a published workflow's header lost the name (box 0) and cut More off the right edge.
  test.describe('on a touch phone', () => {
    test('the name is visible and More is whole at 360, 390, 431, 500 and 599, published and draft', async ({ browser }) => {
      test.setTimeout(240_000);
      const alice = await platformAs('alice');
      const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfPh ${uniqueKey('w').slice(-7)}` });
      const made: { name: string; draft: boolean; id: string }[] = [];
      for (const name of ['Work order', 'Maintenance requests', 'Annual maintenance and repair requests for every building on the whole campus.']) {
        for (const draft of [false, true]) {
          const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_ph'), name });
          const v1 = wf.versions[0]!.id;
          await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
          if (!draft) await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
          made.push({ name, draft, id: wf.id });
        }
      }
      for (const width of [360, 390, 431, 500, 599]) {
        const ctx = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
        const page = await ctx.newPage();
        await signIn(page, 'alice', 'builder');
        for (const m of made) {
          await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${m.id}`);
          await expect(page.getByTestId('version-status')).toContainText(m.draft ? 'draft' : 'published');
          const label = `"${m.name.slice(0, 20)}" ${m.draft ? 'draft' : 'published'} @${width}`;
          const nameBox = await page.locator('[data-slot=page-header] h1 > *').first().boundingBox();
          expect(nameBox?.width ?? 0, `the name has room: ${label}`).toBeGreaterThan(40);
          const more = await page.locator('[data-slot=page-header]').getByTestId('toolbar-more').boundingBox();
          expect((more?.x ?? 0) + (more?.width ?? 0), `More's right edge is inside the viewport: ${label}`).toBeLessThanOrEqual(width);
          const over = await page.evaluate(() => { const h = document.querySelector('[data-slot=page-header]')!; return h.scrollWidth - h.clientWidth; });
          expect(over, `the header does not overflow: ${label}`).toBeLessThanOrEqual(0);
        }
        await ctx.close();
      }
    });
    test('a disabled Publish shows why on a phone: the error count is visible, the sentence is for assistive tech', async ({ browser }) => {
      test.setTimeout(120_000);
      const alice = await platformAs('alice');
      const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfPe ${uniqueKey('w').slice(-7)}` });
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_pe'), name: 'Work order' });
      const v = wf.draftVersionId;
      // a final state with an exit is an error, so Publish is disabled
      await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'fin', name: 'Finished', kind: 'final' });
      await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: 'reopen', name: 'Reopen', fromStateKey: 'fin', toStateKey: 'start' });
      for (const width of [390, 431, 599, 640]) {
        const ctx = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
        const page = await ctx.newPage();
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
        const header = page.locator('[data-slot=page-header]');
        await expect(header.getByRole('button', { name: 'Publish', exact: true }), 'the live validation disables it').toBeDisabled({ timeout: 20_000 });
        const hint = header.getByTestId('publish-hint');
        await expect(hint, `the sentence is the accessible description @${width}`).toContainText(/errors? blocks? publishing/);
        const count = header.getByTestId('publish-hint-count');
        if (width < 1024) {
          await expect(count, 'a sighted phone user sees the count').toBeVisible();
          await expect(count).toHaveAttribute('title', /^\d+ problems?: open them$/);
          await expect(count.locator('svg'), 'with the warning triangle').toBeVisible();
          await expect(count, 'a number, not an exclamation').toHaveText(/^\d+$/);
        }
        if (width <= 599) {
          const more = await header.getByTestId('toolbar-more').boundingBox();
          expect((more?.x ?? 0) + (more?.width ?? 0), `More is whole @${width}`).toBeLessThanOrEqual(width);
        }
        await ctx.close();
      }
    });
    // M1 re-look: the 64px name floor must be reserved in the row; the name ran UNDER the version picker (320: 24px, 344: touching, 360: 5-12px).
    for (const errs of [1, 12]) {
      test(`the name never runs under the version picker at 320, 344 and 360 (${errs} error${errs > 1 ? 's' : ''})`, async ({ browser }) => {
        test.setTimeout(180_000);
        const alice = await platformAs('alice');
        const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfOv ${uniqueKey('w').slice(-7)}` });
        const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_ov'), name: 'Driver onboarding' });
        const v = wf.draftVersionId;
        await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'fin', name: 'Finished', kind: 'final' });
        for (let i = 0; i < errs; i++) await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: `reopen${i}`, name: `Reopen ${i}`, fromStateKey: 'fin', toStateKey: 'start' });
        for (const width of [320, 344, 360]) {
          const ctx = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
          const page = await ctx.newPage();
          await signIn(page, 'alice', 'builder');
          await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
          const header = page.locator('[data-slot=page-header]');
          await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled({ timeout: 20_000 });
          const name = await header.locator('h1 > *').first().boundingBox();
          const picker = await header.getByRole('combobox', { name: /^Version/ }).boundingBox();
          const more = await header.getByTestId('toolbar-more').boundingBox();
          expect((name?.x ?? 0) + (name?.width ?? 0) + 8, `name.right + 8 <= picker.left @${width}`).toBeLessThanOrEqual(picker?.x ?? 0);
          expect(name?.width ?? 0, `name >= 60 @${width}`).toBeGreaterThanOrEqual(60);
          expect((more?.x ?? 0) + (more?.width ?? 0), `More whole @${width}`).toBeLessThanOrEqual(width);
          await ctx.close();
        }
      });
    }
    // M1: at 320 a draft with a 2-digit error count lost its name (one cut glyph): the name has a floor and a short header drops the number (it stays in the title and the screen reader text).
    test('at 320 a draft with 12 errors still shows the name (at least 60px) and a whole More', async ({ browser }) => {
      test.setTimeout(120_000);
      const alice = await platformAs('alice');
      const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfTw ${uniqueKey('w').slice(-7)}` });
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_tw'), name: 'Driver onboarding' });
      const v = wf.draftVersionId;
      await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'fin', name: 'Finished', kind: 'final' });
      for (let i = 0; i < 12; i++) await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: `reopen${i}`, name: `Reopen ${i}`, fromStateKey: 'fin', toStateKey: 'start' }); // each is a final-state exit: an error
      const ctx = await browser.newContext({ viewport: { width: 320, height: 800 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      const header = page.locator('[data-slot=page-header]');
      await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled({ timeout: 20_000 });
      const count = header.getByTestId('publish-hint-count');
      await expect(count).toHaveAttribute('title', '12 problems: open them');
      await expect(count.locator('svg')).toBeVisible();
      const nameBox = await header.locator('h1 > *').first().boundingBox();
      expect(nameBox?.width ?? 0, 'the name box at 320').toBeGreaterThanOrEqual(60);
      const more = await header.getByTestId('toolbar-more').boundingBox();
      expect((more?.x ?? 0) + (more?.width ?? 0), 'More is whole at 320').toBeLessThanOrEqual(320);
      await ctx.close();
    });
    test('on a phone the version picker tells draft from published: a status dot, and the status in its label and title', async ({ browser }) => {
      test.setTimeout(120_000);
      const alice = await platformAs('alice');
      const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfVs ${uniqueKey('w').slice(-7)}` });
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_vs'), name: 'Work order' });
      const v1 = wf.versions[0]!.id;
      await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
      const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      await signIn(page, 'alice', 'builder');
      const picker = page.locator('[data-slot=page-header]').getByRole('combobox');
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      await expect(page.getByTestId('version-status')).toContainText('draft');
      await expect(picker).toHaveAttribute('aria-label', 'Version: v1 · draft');
      await expect(picker).toHaveAttribute('title', 'v1 · draft');
      const draftDot = await picker.getByTestId('version-dot').evaluate((el) => getComputedStyle(el).backgroundColor);
      await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
      await page.reload();
      await expect(page.getByTestId('version-status')).toContainText('published');
      await expect(picker).toHaveAttribute('title', 'v1 · published');
      const pubDot = await picker.getByTestId('version-dot').evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(pubDot, 'the dot colour differs between draft and published').not.toBe(draftDot);
      await ctx.close();
    });
  });
  // Above 640 nothing changed: Test stays in the bar of a published workflow (it folds only in a header under 600px, a phone).
  test('Test stays in the bar at 768, 820, 900, 1000 and 1440', async ({ page }) => {
    test.setTimeout(120_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfTb ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_tb'), name: 'Work order' });
    const v1 = wf.versions[0]!.id;
    await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
    await signIn(page, 'alice', 'builder');
    for (const width of [768, 820, 900, 1000, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      await expect(page.getByTestId('version-status')).toContainText('published');
      await expect(page.locator('[data-slot=page-header]').getByRole('button', { name: 'Test', exact: true }), `Test is in the bar @${width}`).toBeVisible();
    }
  });
  // wb#941 A3: from 600 px the sentence + Publish + "v1 · draft" made the row wider than the header (More off screen, no sideways scroll). Below 1024 the hint is the triangle and number.
  test('a draft with 12 errors: More is whole and the header does not overflow at 600, 640, 700, 768, 900 and 1023; the sentence from 1024', async ({ page }) => {
    test.setTimeout(180_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfOw ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_ow'), name: 'Driver onboarding' });
    const v = wf.draftVersionId;
    await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'fin', name: 'Finished', kind: 'final' });
    for (let i = 0; i < 12; i++) await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: `reopen${i}`, name: `Reopen ${i}`, fromStateKey: 'fin', toStateKey: 'start' });
    await signIn(page, 'alice', 'builder');
    for (const width of [600, 640, 700, 768, 900, 1023, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      const header = page.locator('[data-slot=page-header]');
      await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled({ timeout: 20_000 });
      const count = header.getByTestId('publish-hint-count');
      const sentence = header.getByTestId('publish-hint').getByText('12 errors block publishing');
      if (width < 1024) { await expect(count, `triangle and number @${width}`).toBeVisible(); expect((await sentence.boundingBox())?.width ?? 0, `the sentence is screen-reader only @${width}`).toBeLessThanOrEqual(2); }
      else { await expect(count, `no count @${width}`).toBeHidden(); await expect(sentence, `sentence @${width}`).toBeVisible(); }
      const m = await header.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, r: el.getBoundingClientRect().right }));
      expect(m.sw - m.cw, `the header does not overflow @${width}`).toBeLessThanOrEqual(0);
      const more = await header.getByTestId('toolbar-more').boundingBox();
      expect((more?.x ?? 0) + (more?.width ?? 0), `More is whole @${width}`).toBeLessThanOrEqual(m.r);
      const name = await header.locator('h1 > *').first().boundingBox();
      expect(name?.width ?? 0, `name >= 60 @${width}`).toBeGreaterThanOrEqual(60);
    }
  });
  // BLD-HEADER-COMPACT-ERRORS-BELOW-1024 (M1, wb#932): at 960 a draft with 12 errors showed the sentence and the name was cut by 2px; below 1024 it is the triangle and number and the name is whole.
  test('a draft with 12 errors keeps its whole name at 768, 820, 960 and 1023 (triangle and number); the sentence from 1024 is unchanged', async ({ page }) => {
    test.setTimeout(180_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `WfNm ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_nm'), name: 'Driver onboarding' });
    const v = wf.draftVersionId;
    await alice.post(`/v1/workflow-versions/${v}/states`, { key: 'fin', name: 'Finished', kind: 'final' });
    for (let i = 0; i < 12; i++) await alice.post(`/v1/workflow-versions/${v}/transitions`, { key: `reopen${i}`, name: `Reopen ${i}`, fromStateKey: 'fin', toStateKey: 'start' });
    await signIn(page, 'alice', 'builder');
    for (const width of [768, 820, 960, 1023, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
      const header = page.locator('[data-slot=page-header]');
      await expect(header.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled({ timeout: 20_000 });
      const count = header.getByTestId('publish-hint-count');
      if (width < 1024) await expect(count, `triangle and number @${width}`).toBeVisible();
      else await expect(header.getByTestId('publish-hint').getByText('12 errors block publishing'), `the sentence @${width}`).toBeVisible();
      if (width < 1024) {
        const cut = await header.locator('h1 > *').first().evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(cut, `the name is not cut @${width}`).toBeLessThanOrEqual(0);
      }
    }
  });
});
