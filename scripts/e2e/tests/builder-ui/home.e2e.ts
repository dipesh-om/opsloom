import { expect, test, type Browser, type BrowserContext } from '@playwright/test';
import type { CreateInvitationResultDTO, RuleDTO, WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { emailFor } from '../../support/tenant';
import { envUrl } from '../../support/urls';

const BUILDER = () => envUrl('BUILDER_URL');

/** A throwaway workspace (alice owns it); the names are recognisable by the prefix "E2E home ". */
async function makeWorkspace() {
  const alice = await platformAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E home ${uniqueKey('w', 24)}` });
  return { alice, ws };
}

// BLD-C2: the builder opens on Home, and Home asks only for what the person may read.
test.describe('[builder-ui] home @core', () => {
  test('the builder opens on Home with its blocks', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Home flow' });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page).toHaveURL(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Builder' }).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('home-tile-workflows')).toContainText(/\d/);
    await expect(page.getByRole('region', { name: 'Recent changes' })).toBeVisible();
  });

  test('a member who may open only Workflows and Runs sees only that, with no refused request', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    // a member with no permission at all is refused the builder by the layout; one permission that opens no section (as shell.e2e.ts uses) leaves Workflows and Runs
    await alice.put(`/v1/workspaces/${ws.slug}/roles/exporter`, { name: 'Exporter', description: null, permissions: ['export_data'] });
    const [inv] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('mohan')], role: 'member', roleKeys: ['exporter'], attributes: {} });
    await (await platformAs('mohan')).post(`/v1/invitations/${inv!.link.split('/').pop()!}/accept`);
    const refused: string[] = [];
    page.on('response', (r) => {
      if (r.status() === 403) refused.push(r.url());
    });
    await signIn(page, 'mohan', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByTestId('home-tile-workflows')).toBeVisible();
    for (const key of ['modules', 'forms', 'rules']) await expect(page.getByTestId(`home-tile-${key}`)).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Recent changes' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Start from a template' })).toHaveCount(0); // may not create workflows
    expect(refused).toEqual([]);
  });

  test('a template card opens the new-from-template dialog with it chosen', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Template source' });
    await alice.post(`/v1/workflow-versions/${wf.versions[0]!.id}/states`, { key: 'review', name: 'Review', kind: 'normal' });
    const name = `Tpl ${uniqueKey('t').slice(-6)}`;
    await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: wf.versions[0]!.id, name, description: 'Two steps' });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await page.getByRole('region', { name: 'Start from a template' }).getByRole('button', { name: new RegExp(name) }).click();
    await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Template' })).toContainText(name);
  });

  test('first steps go away once done and stay away', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByRole('region', { name: 'First steps' })).toBeVisible(); // a new workspace has done none of the four
    await page.evaluate((slug) => localStorage.setItem(`wb-first-steps-done:${slug}`, '1'), ws.slug);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'First steps' })).toHaveCount(0);
  });
  // The reviewer's narrow-screen findings (390 px): a long template name, touch targets, the header title, and each block's own states.
  test.describe('at 390 px', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true }); // hasTouch makes Chromium report (pointer: coarse)

    test('a template card with a long name stays inside its container', async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Long source' });
      // one unbroken word at the API's limit (WORKFLOW_TEMPLATE_NAME_MAX = 80): far wider than a 358 px card, and it cannot wrap
      const name = `Long${'x'.repeat(76)}`;
      await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: wf.versions[0]!.id, name, description: 'y'.repeat(100) });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const region = page.getByRole('region', { name: 'Start from a template' });
      await expect(region.getByRole('button', { name: /^Longxxxx/ })).toBeVisible();
      // the name is cut inside its own card; only the list scrolls sideways (the New workflow card sits past the edge by design), never the page
      const card = region.getByRole('listitem').first();
      const cardBox = (await card.boundingBox())!;
      const nameBox = (await region.getByRole('button', { name: /^Longxxxx/ }).locator('span').first().boundingBox())!;
      expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    });

    test('Tab through the template cards: each one, the middle ones too, scrolls fully into view with its focus ring inside the list', async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Ring source' });
      for (let i = 0; i < 4; i++) await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: wf.versions[0]!.id, name: `Tpl ${i}`, description: 'x' });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const region = page.getByRole('region', { name: 'Start from a template' });
      await expect(region.getByRole('button', { name: /^Tpl 3/ })).toBeVisible();
      const names = [/^Tpl 0/, /^Tpl 1/, /^Tpl 2/, /^Tpl 3/, /^New workflow/];
      await region.getByRole('button', { name: names[0]! }).focus();
      for (const [i, name] of names.entries()) {
        const card = region.getByRole('button', { name });
        if (i > 0) await page.keyboard.press('Tab');
        await expect(card).toBeFocused();
        await expect.poll(async () => {
          const list = (await region.getByRole('list').boundingBox())!;
          const b = (await card.boundingBox())!;
          return b.x - 3 >= list.x - 0.5 && b.x + b.width + 3 <= list.x + list.width + 0.5; // the 3 px ring is inside the list's visible box
        }, { message: `card ${i} is fully in view` }).toBe(true);
      }
    });

    test.describe('on a touch phone', () => {
      test.use({ isMobile: true });

      test('a touch swipe scrolls the template row sideways and the page stays put', async ({ page }) => {
        const { alice, ws } = await makeWorkspace();
        const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Swipe source' });
        for (let i = 0; i < 4; i++) await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: wf.versions[0]!.id, name: `Tpl ${i}`, description: 'x' });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${ws.slug}`);
        const region = page.getByRole('region', { name: 'Start from a template' });
        await expect(region.getByRole('button', { name: /^Tpl 3/ })).toBeVisible();
        const list = region.getByRole('list');
        const box = (await list.boundingBox())!;
        const left = () => list.evaluate((el) => el.scrollLeft);
        expect(await left()).toBe(0);
        const cdp = await page.context().newCDPSession(page);
        // real touch events: Input.synthesizeScrollGesture moves nothing in this Chromium, not even a plain overflow-x div
        const x0 = box.x + box.width - 20;
        const y0 = box.y + box.height / 2;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
        for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - i * 20, y: y0 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect.poll(left).toBeGreaterThan(100);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      });
    });

    test('on a touch screen the placeholder lists are as tall as the lists that replace them (2 rows: Needs attention; 4 rows: First steps)', async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      for (let i = 0; i < 2; i++) await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: `Draft ${i}` });
      await signIn(page, 'alice', 'builder');
      await page.context().addCookies([{ name: `wb-home-shape-${ws.slug}`, value: '2:1', url: BUILDER() }]); // the second visit: what the first drew is reserved
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      await page.route(new RegExp(`/v1/workspaces/${ws.id}/(modules|workflows|forms|rules|workflow-templates|audit|runs)(\\?|$)`), async (route) => {
        await gate;
        await route.continue();
      });
      try {
        await page.goto(`${BUILDER()}/w/${ws.slug}`);
        const attention = page.getByTestId('home-skeleton-attention');
        const steps = page.getByTestId('home-skeleton-first-steps');
        await expect(attention).toBeVisible();
        await expect(steps).toBeVisible();
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
        // a box is null when the skeleton was swapped out between the check and the read (it remounts while the page hydrates): read both again until they are there
        const held = { attention: 0, steps: 0 };
        await expect(async () => {
          const [a, b] = [await attention.boundingBox({ timeout: 1000 }), await steps.boundingBox({ timeout: 1000 })];
          expect(a).not.toBeNull();
          expect(b).not.toBeNull();
          held.attention = a!.height;
          held.steps = b!.height;
        }).toPass();
        release();
        await expect(attention).toHaveCount(0);
        await expect(steps).toHaveCount(0);
        const real = async (name: string) => {
          let h = NaN;
          await expect(async () => {
            const box = await page.getByRole('region', { name }).getByRole('list').boundingBox({ timeout: 1000 });
            expect(box).not.toBeNull();
            h = box!.height;
          }).toPass();
          return h;
        };
        expect(Math.abs((await real('Needs attention')) - held.attention), 'Needs attention list height').toBeLessThanOrEqual(0.25);
        expect(Math.abs((await real('First steps')) - held.steps), 'First steps list height').toBeLessThanOrEqual(0.25);
      } finally {
        release();
      }
    });

    test('a long draft name is cut with an ellipsis and the Draft badge stays; the sentence is not repeated on every row', async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      const name = `Draft${'y'.repeat(75)}`;
      await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const row = page.getByRole('region', { name: 'Needs attention' }).getByRole('link').first();
      await expect(row).toBeVisible();
      const box = (await row.boundingBox())!;
      const badge = (await row.getByText('Draft', { exact: true }).boundingBox())!;
      expect(badge.x + badge.width).toBeLessThanOrEqual(box.x + box.width + 0.5); // the badge is inside the row, not pushed out by the name
      await expect(row.getByText('has an unpublished draft')).toHaveClass(/sr-only/); // read by a screen reader, not drawn on every row (Playwright counts an sr-only box as visible)
    });

    test('rows on Home are at least 44 px tall and the title is not clipped', async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Draft flow' }); // a new workflow has an unpublished draft
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      const rows = [page.getByRole('region', { name: 'Needs attention' }).getByRole('link'), page.getByRole('region', { name: 'First steps' }).getByRole('link')];
      for (const links of rows) {
        await expect(links.first()).toBeVisible();
        for (const l of await links.all()) expect((await l.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      const h1 = page.getByRole('heading', { name: 'Home', level: 1 });
      expect(await h1.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(page.getByRole('button', { name: 'More actions' }).or(page.getByRole('button', { name: 'More' }))).toBeVisible(); // From template / New workflow collapsed
    });
  });

  test('a list that fails to load shows its own message and Retry, not a missing tile', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    let fail = true;
    await page.route(`**/v1/workspaces/${ws.id}/modules`, (route) => (fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"x"}}' }) : route.continue()));
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const tiles = page.getByRole('list', { name: 'Summary' });
    await expect(tiles.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByTestId('home-tile-workflows')).toBeVisible(); // the others are not held back
    await expect(page.getByRole('region', { name: 'First steps' }).getByRole('button', { name: 'Retry' })).toBeVisible();
    fail = false;
    await tiles.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('home-tile-modules')).toBeVisible();
  });

  // Held until the test lets the response go (no timer): the page must not jump when the data arrives.
  const cases = [[0, 1280, 0] as const, ...([390, 820, 1280] as const).flatMap((w) => ([0, 1, 5] as const).map((t) => [2, w, t] as const))];
  for (const [drafts, width, templates] of cases) {
    test(`the blocks hold their place while loading (${drafts ? `${drafts} drafts` : 'an empty workspace'}, ${templates} templates, ${width} px): nothing below moves when the data arrives`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const { alice, ws } = await makeWorkspace();
      const made: WorkflowDTO[] = [];
      for (let i = 0; i < drafts; i++) made.push(await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: `Draft ${i}` })); // a new workflow has an unpublished draft
      if (templates > 0) {
        // the templates come from one of the two drafts: a third workflow would be a third row against the two-row placeholder
        const src = made[0]!;
        for (let i = 0; i < templates; i++) await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: src.versions[0]!.id, name: `Tpl ${i}`, description: 'Two steps and a long description that wraps onto a second line' });
      }
      await signIn(page, 'alice', 'builder');
      // every Home read is held behind one gate and released together (no timer), so each block is measured with all of them still loading
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      await page.route(new RegExp(`/v1/workspaces/${ws.id}/(modules|workflows|forms|rules|workflow-templates|audit|runs)(\\?|$)`), async (route) => {
        await gate;
        await route.continue();
      });
      // Home reserves what the LAST load of the workspace drew, and a brand-new workspace has none: this is the second visit (the cookie the first one writes, set here), which is the case the reservation is for
      await page.context().addCookies([{ name: `wb-home-shape-${ws.slug}`, value: `${drafts}:1`, url: BUILDER() }]);
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      await expect(page.getByTestId('home-skeleton-tiles')).toHaveCount(4);
      // an empty workspace remembers 0 rows: Needs attention reserves (and draws) nothing
      if (drafts > 0) await expect(page.getByTestId('home-skeleton-attention')).toBeVisible();
      else await expect(page.getByTestId('home-skeleton-attention')).toHaveCount(0);
      await expect(page.getByTestId('home-skeleton-first-steps')).toBeVisible();
      const top = (await page.getByTestId('home-skeleton-tiles').first().boundingBox())!.y;
      // a heading that is expected is waited for until it is visible (First steps remounts while the page hydrates); one that is expected absent (Needs attention in an empty workspace) must stay absent: nothing is read from a box that may be gone
      const y = async (name: string) => {
        const h = page.getByRole('heading', { name });
        if (name === 'Needs attention' && drafts === 0) {
          await expect(h).toHaveCount(0);
          return NaN;
        }
        let at = NaN;
        await expect(async () => {
          const box = await h.boundingBox({ timeout: 1000 }); // null when the heading was swapped out between the check and the read: look again
          expect(box).not.toBeNull();
          at = box!.y;
        }).toPass();
        return at;
      };
      const names = ['Needs attention', 'First steps', 'Start from a template', 'Recent changes'];
      const before = await Promise.all(names.map(y));
      release();
      await expect(page.getByTestId('home-tile-workflows')).toBeVisible();
      await expect(page.getByTestId('home-skeleton-tiles')).toHaveCount(0);
      await expect(page.getByTestId('home-skeleton-attention')).toHaveCount(0);
      await expect(page.getByTestId('home-skeleton-first-steps')).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Start from a template' }).getByRole('button', { name: 'New workflow' })).toBeVisible();
      expect((await page.getByTestId('home-tile-modules').boundingBox())!.y).toBe(top); // the first tile lands where its skeleton was
      const after = await Promise.all(names.map(y));
      // phones scroll one row; from 640 px the cards wrap (2 a row below 1024 px, 4 from there) and each row past the first adds its 88 px + 12 gap
      const perRow = width < 1024 ? 2 : 4;
      const extraRows = width < 640 ? 0 : Math.ceil((templates + 1) / perRow) - 1;
      names.forEach((n, i) => expect(Number.isNaN(before[i]!) ? Number.isNaN(after[i]!) : Math.abs(after[i]! - before[i]! - (n === 'First steps' || n === 'Recent changes' ? extraRows * 100 : 0)) <= 1, `${n} moved`).toBe(true));
    });
  }

  test('with no templates the New workflow card is still there; a failed templates read says "Couldn\'t load templates"', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    let fail = true;
    await page.route(`**/v1/workspaces/${ws.id}/workflow-templates`, (route) => (fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"x"}}' }) : route.continue()));
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const region = page.getByRole('region', { name: 'Start from a template' });
    await expect(region.getByText("Couldn't load templates", { exact: true })).toBeVisible();
    fail = false;
    await region.getByRole('button', { name: 'Retry' }).click();
    await expect(region.getByRole('button', { name: 'New workflow' })).toBeVisible(); // a new workspace has no templates
  });

  test('Recent changes rows say who and which thing, and each is a link to it', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const key = uniqueKey('e2e_rule', 24);
    const { rule } = await alice.post<{ rule: RuleDTO }>(`/v1/workspaces/${ws.id}/rules`, { key, name: key, kind: 'expression' }); // a rule create is audited (rule.created)
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const rows = page.getByRole('region', { name: 'Recent changes' }).getByRole('link');
    const own = rows.filter({ hasText: key }).first();
    await expect(own).toBeVisible();
    expect(await own.textContent()).toMatch(/· \S/); // a who: a name, a short id or System
    await expect(own).toHaveAttribute('href', new RegExp(`/w/${ws.slug}/rules/${rule.id}$`));
    await own.click();
    await expect(page).toHaveURL(new RegExp(`/rules/${rule.id}$`));
  });

  // BLD-HOME-RECENT-WORDING-FOLLOWUPS: on a phone the row used to cut both the phrase and the name ("Cr... e2e_rule..."): two lines, the phrase and the whole name wrapping, then who and when.
  for (const width of [320, 390]) {
    test(`at ${width} px a Recent changes row shows what happened and the whole long name, then who and when on a second line`, async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      const key = uniqueKey('onboarding_approval_rules', 41); // long words with underscores between: wider than a 320 px row; 41 chars, the longest key the API takes: the row names the rule by its key
      const name = key;
      await alice.post<{ rule: RuleDTO }>(`/v1/workspaces/${ws.id}/rules`, { key, name, kind: 'expression' });
      await page.setViewportSize({ width, height: 844 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const row = page.getByRole('region', { name: 'Recent changes' }).getByRole('link').filter({ hasText: key }).first();
      await expect(row).toBeVisible();
      await expect(async () => {
        const m = await row.evaluate((el, nm) => {
          const link = el.getBoundingClientRect();
          const spans = [...el.querySelectorAll<HTMLElement>('span')];
          const named = spans.find((s) => s.textContent?.trim() === nm && !s.querySelector('span'));
          const first = el.firstElementChild as HTMLElement;
          const second = el.lastElementChild as HTMLElement;
          const clipped = spans.filter((s) => s.scrollWidth > s.clientWidth + 1 && getComputedStyle(s).overflow !== 'visible').map((s) => s.textContent);
          return { clipped, named: !!named, firstBottom: first.getBoundingClientRect().bottom, secondTop: second.getBoundingClientRect().top, right: Math.max(...spans.map((s) => s.getBoundingClientRect().right)), linkRight: link.right, doc: document.documentElement.scrollWidth };
        }, name);
        expect(m.named, 'the whole name is in the row').toBe(true);
        expect(m.clipped, 'nothing in the row is cut with an ellipsis').toEqual([]);
        expect(m.secondTop, 'who and when are on a second line').toBeGreaterThanOrEqual(m.firstBottom - 1);
        expect(m.right, 'nothing runs past the row').toBeLessThanOrEqual(m.linkRight + 1);
        expect(m.doc, 'no sideways scroll').toBeLessThanOrEqual(width);
      }).toPass();
      // BLD-HOME-RECENT-PHONE-SEPARATOR-AND-WORDBREAK: a dot reads who and when as two facts, and a long key wraps after an underscore, not in a word
      const lineTwo = await row.evaluate((el) => (el.lastElementChild as HTMLElement).innerText);
      expect(lineTwo, 'a separator dot sits between who and when').toMatch(/\S\s*·\s*\S/);
      const breaks = await row.evaluate((el, nm) => {
        const host = [...el.querySelectorAll<HTMLElement>('span')].find((s) => s.textContent?.trim() === nm && !s.querySelector('span'))!;
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        const bad: string[] = [];
        let prev: { ch: string; top: number } | null = null;
        for (let t = walker.nextNode() as Text | null; t; t = walker.nextNode() as Text | null) {
          for (let i = 0; i < t.length; i++) {
            if (!t.data[i]!.trim()) continue;
            const range = document.createRange();
            range.setStart(t, i);
            range.setEnd(t, i + 1);
            const top = Math.round(range.getBoundingClientRect().top);
            if (prev && top > prev.top + 2 && prev.ch !== '_') bad.push(`${prev.ch}|${t.data[i]}`);
            prev = { ch: t.data[i]!, top };
          }
        }
        return bad;
      }, name);
      expect(breaks, 'the name only wraps after an underscore').toEqual([]);
    });
  }

  // From sm up a row is ONE line whatever the key (the underscore break points are for the phone line only): 36 px, as on main. When the row is too narrow the phrase stays whole and the NAME is the one that is ellipsised (and keeps its title), so a name that lost its truncate would be caught below.
  for (const width of [640, 768, 820, 1024]) {
    test(`at ${width} px a Recent changes row with a long key stays one line and keeps its verb whole`, async ({ page }) => {
      const { alice, ws } = await makeWorkspace();
      // the longest key a rule takes (41 characters), made of wide letters: a random suffix (narrow j, i and digits) sometimes fitted whole at 820, so the
      // cut was luck. The workspace is this test's own, so the key need not be unique.
      const key = 'onboarding_approval_rules_mmwwmmwwmmwwmmw';
      await alice.post<{ rule: RuleDTO }>(`/v1/workspaces/${ws.id}/rules`, { key, name: key, kind: 'expression' });
      await page.setViewportSize({ width, height: 844 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const row = page.getByRole('region', { name: 'Recent changes' }).getByRole('link').filter({ hasText: key }).first();
      await expect(row).toBeVisible();
      await expect(async () => {
        const m = await row.evaluate((el, k) => {
          const what = [...el.querySelectorAll<HTMLElement>('span')].find((s) => s.textContent === 'Created rule')!;
          const name = [...el.querySelectorAll<HTMLElement>('span')].find((s) => s.textContent === k)!;
          return { height: el.getBoundingClientRect().height, phraseCut: what.scrollWidth > what.clientWidth + 1, nameCut: name.scrollWidth > name.clientWidth, nameOverflow: getComputedStyle(name).textOverflow, nameTitle: name.title };
        }, key);
        expect(m.height, 'one line, as before').toBeLessThanOrEqual(40);
        expect(m.phraseCut, 'the phrase is whole: when the row is too narrow it is the name that is ellipsised').toBe(false);
        // the wide 41-character key is cut where the row is tight (768 and 820); elsewhere it may or may not fit; the style that cuts it is always there
        expect(m.nameOverflow, 'the name truncates with an ellipsis').toBe('ellipsis');
        if (width === 768 || width === 820) expect(m.nameCut, 'the name is the one ellipsised (it keeps its truncate)').toBe(true);
        expect(m.nameTitle, 'the ellipsised name keeps its tooltip').toBe(key);
      }).toPass();
    });
  }

  // The two dialogs have no trigger of their own: Radix cannot return focus, so Home does, to whatever opened them.
  for (const [width, label] of [[390, 'phone'], [820, 'tablet'], [1280, 'desktop']] as const) {
    test(`at ${width} px (${label}) the New workflow card in the template block gives focus back to it when the dialog closes`, async ({ page }) => {
      const { ws } = await makeWorkspace();
      await page.setViewportSize({ width, height: 844 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      const card = page.getByRole('region', { name: 'Start from a template' }).getByRole('button', { name: 'New workflow' });
      await card.click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(card).toBeFocused({ timeout: 2500 });
    });
  }

  test('the From template header button (desktop) gets focus back when its dialog closes', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await page.setViewportSize({ width: 1280, height: 844 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const button = page.getByRole('button', { name: 'From template' });
    await button.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(button).toBeFocused({ timeout: 2500 });
  });

  test('at 390 px the dialog opened from More gives focus back to More when it closes', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const more = page.getByRole('button', { name: 'More actions' }).or(page.getByRole('button', { name: 'More' }));
    await more.click();
    await page.getByRole('menuitem', { name: 'From template' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(more).toBeFocused({ timeout: 2500 });
  });

  test('an archived rule is not counted in the Rules tile', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const add = (key: string) => alice.post<{ rule: RuleDTO }>(`/v1/workspaces/${ws.id}/rules`, { key, name: key, kind: 'expression' });
    await add(uniqueKey('e2e_live', 24));
    const old = await add(uniqueKey('e2e_old', 24));
    await alice.post(`/v1/workspaces/${ws.id}/rules/${old.rule.id}/archive`, {});
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByTestId('home-tile-rules')).toContainText('1');
    await expect(page.getByTestId('home-tile-rules')).not.toContainText('2');
  });

  test('an archived workflow is not counted, listed as a draft, or counted as a first step', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Soon archived' });
    await signIn(page, 'alice', 'builder');
    await page.route(`**/v1/workspaces/${ws.id}/workflows`, async (route) => {
      const res = await route.fetch();
      const rows = (await res.json()) as { id: string }[];
      await route.fulfill({ response: res, json: rows.map((r) => (r.id === wf.id ? { ...r, archivedAt: new Date().toISOString() } : r)) });
    });
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByTestId('home-tile-workflows')).toContainText('0');
    await expect(page.getByRole('region', { name: 'Needs attention' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'First steps' }).getByRole('listitem').filter({ hasText: 'Create a workflow' })).not.toContainText('Done');
  });

  test('the template block is not drawn for a person who may not create workflows', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await alice.put(`/v1/workspaces/${ws.slug}/roles/exporter`, { name: 'Exporter', description: null, permissions: ['export_data'] });
    const [inv] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('mohan')], role: 'member', roleKeys: ['exporter'], attributes: {} });
    await (await platformAs('mohan')).post(`/v1/invitations/${inv!.link.split('/').pop()!}/accept`);
    await signIn(page, 'mohan', 'builder');
    const asked: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('workflow-templates')) asked.push(r.url());
    });
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByTestId('home-tile-workflows')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Start from a template' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New workflow' })).toHaveCount(0);
    expect(asked).toEqual([]);
  });

  test('a failed runs read says so on Needs attention, with Retry, instead of showing nothing', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.route(`**/v1/workspaces/${ws.id}/runs?*status=failed*`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"x"}}' }));
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    const region = page.getByRole('region', { name: 'Needs attention' });
    await expect(region.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
  test('with First steps finished, Home loads without a hydration error and never draws the First steps heading', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && /hydrat/i.test(m.text())) problems.push(`console: ${m.text().slice(0, 200)}`);
    });
    // set the flag before any page script runs, and watch the DOM from the first parse for the First steps heading
    await page.addInitScript((slug) => {
      localStorage.setItem(`wb-first-steps-done:${slug}`, '1');
      const w = window as unknown as { __firstStepsSeen: boolean };
      w.__firstStepsSeen = false;
      new MutationObserver(() => {
        if (document.getElementById('home-first-steps')) w.__firstStepsSeen = true;
      }).observe(document, { childList: true, subtree: true });
    }, ws.slug);
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Recent changes' })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __firstStepsSeen: boolean }).__firstStepsSeen)).toBe(false);
    expect(problems).toEqual([]);
  });

  // BLD-C-HOME-REMEMBERED-HEIGHTS: the page reserves what the last load of THIS workspace showed, from the first paint. The first paint is the server's HTML with no script
  // run (the scripts are aborted; the inline streaming ones still run), so what is measured is the layout before hydration and before any data.
  test.describe('remembered heights', () => {
    const HEADINGS = ['Start from a template', 'First steps', 'Recent changes'];
    const firstPaint = async (browser: Browser, state: Awaited<ReturnType<BrowserContext['storageState']>>, url: string, width: number) => {
      const ctx = await browser.newContext({ storageState: state, viewport: { width, height: 900 } });
      try {
        const p = await ctx.newPage();
        await p.route('**/*.js', (route) => route.abort());
        await p.goto(url);
        await expect(p.getByRole('heading', { name: 'Recent changes' })).toBeVisible();
        const ys: Record<string, number | null> = {};
        // count first: boundingBox() waits for an element that is correctly absent
        for (const h of [...HEADINGS, 'Needs attention']) ys[h] = (await p.getByRole('heading', { name: h }).count()) > 0 ? (await p.getByRole('heading', { name: h }).boundingBox())!.y : null;
        return ys;
      } finally {
        await ctx.close();
      }
    };
    for (const [drafts, width] of [0, 1, 2, 6].flatMap((d) => ([390, 1280] as const).map((w) => [d, w] as const))) {
      test(`the first paint reserves what the last load showed: ${drafts ? `${drafts} drafts` : 'an empty workspace'}, ${width} px: nothing below the tiles moves when the data lands`, async ({ page, browser }) => {
        await page.setViewportSize({ width, height: 900 });
        const { alice, ws } = await makeWorkspace();
        for (let i = 0; i < drafts; i++) await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: `Draft ${i}` });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${ws.slug}`); // the first load: reserves nothing, remembers what it drew
        await expect(page.getByTestId('home-tile-workflows')).toBeVisible();
        await expect(page.getByTestId('home-skeleton-attention')).toHaveCount(0);
        const rows = Math.min(drafts, 5) + (drafts > 5 ? 1 : 0);
        await expect.poll(async () => (await page.context().cookies()).find((c) => c.name === `wb-home-shape-${ws.slug}`)?.value).toBe(`${rows}:1:1`); // no templates: the one New workflow card
        const loaded: Record<string, number | null> = {};
        for (const h of HEADINGS) loaded[h] = (await page.getByRole('heading', { name: h }).boundingBox())?.y ?? null;
        const first = await firstPaint(browser, await page.context().storageState(), `${BUILDER()}/w/${ws.slug}`, width);
        for (const h of HEADINGS) expect(Math.abs(first[h]! - loaded[h]!), `${h} moved`).toBeLessThanOrEqual(1);
        expect(first['Needs attention'] !== null, 'Needs attention is reserved only when the last load drew rows').toBe(rows > 0);
      });
    }

    // BLD-HOME-REMEMBER-TEMPLATE-ROWS: the template block reserves the cards the last load drew, so what sits below it (First steps, Recent changes) does not move on a second visit
    for (const [templates, width] of [0, 1, 5].flatMap((t) => ([390, 820, 1280] as const).map((w) => [t, w] as const))) {
      test(`the first paint reserves the template cards: ${templates} templates, ${width} px: Recent changes stays put when they land`, async ({ page, browser }) => {
        await page.setViewportSize({ width, height: 900 });
        const { alice, ws } = await makeWorkspace();
        const made: WorkflowDTO[] = [];
        for (let i = 0; i < 2; i++) made.push(await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: `Draft ${i}` }));
        for (let i = 0; i < templates; i++) await alice.post(`/v1/workspaces/${ws.id}/workflow-templates`, { versionId: made[0]!.versions[0]!.id, name: `Tpl ${i}`, description: 'Two steps' });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${ws.slug}`); // the first load remembers the cards
        await expect(page.getByRole('region', { name: 'Start from a template' }).getByRole('button', { name: 'New workflow' })).toBeVisible();
        await expect.poll(async () => (await page.context().cookies()).find((c) => c.name === `wb-home-shape-${ws.slug}`)?.value).toBe(`2:1:${templates + 1}`);
        const loaded: Record<string, number | null> = {};
        for (const h of HEADINGS) loaded[h] = (await page.getByRole('heading', { name: h }).boundingBox())?.y ?? null;
        const first = await firstPaint(browser, await page.context().storageState(), `${BUILDER()}/w/${ws.slug}`, width);
        for (const h of HEADINGS) expect(Math.abs(first[h]! - loaded[h]!), `${h} moved`).toBeLessThanOrEqual(1);
      });
    }

    test('a cookie from before the card count was remembered still reserves what it did (the one New workflow card)', async ({ page, browser }) => {
      const { alice, ws } = await makeWorkspace();
      await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Draft' });
      await signIn(page, 'alice', 'builder');
      await page.context().addCookies([{ name: `wb-home-shape-${ws.slug}`, value: '1:1', url: BUILDER() }]);
      const first = await firstPaint(browser, await page.context().storageState(), `${BUILDER()}/w/${ws.slug}`, 1280);
      expect(first['Needs attention']).not.toBeNull();
      expect(first['Start from a template']).not.toBeNull();
    });

    test('a workspace never loaded before reserves nothing (the first load is the one shift)', async ({ page, browser }) => {
      const { alice, ws } = await makeWorkspace();
      await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_home'), name: 'Draft' });
      await signIn(page, 'alice', 'builder');
      const state = await page.context().storageState();
      state.cookies = state.cookies.filter((c) => !c.name.startsWith('wb-home-shape-'));
      const first = await firstPaint(browser, state, `${BUILDER()}/w/${ws.slug}`, 1280);
      expect(first['Needs attention']).toBeNull();
      expect(first['First steps']).toBeNull();
    });
  });

});
