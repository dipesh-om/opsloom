import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { CreateInvitationResultDTO, MemberDTO, WorkspaceDTO } from '@wb/types';
import { apiAs, uniqueKey, type SeedUser } from '../../support/api';
import { signIn } from '../../support/auth';
import { emailFor, nameFor, nameRe, queryFor, userIdFor } from '../../support/tenant';
import { settled } from '../../support/axe-shot';

const USER_ID = Object.fromEntries(['alice', 'carol', 'dave', 'erin', 'frank'].map((u) => [u, userIdFor(u)])) as Record<'alice' | 'carol' | 'dave' | 'erin' | 'frank', string>;

// CE-A5 UI: the ops Team screen. A delegate holds a CUSTOM ROLE with manage_members + invite_members (the server checks the
// permission first, then the team rules); the screen shows only their line, edits inside it, and shows the server's reason
// outside it. A plain member gets no Team entry and a refusal on the URL; an admin sees everyone. Axe + shots at 1440/1024/375.
async function axeAndShot(page: Page, label: string, width: number, scope = 'main') {
  await page.waitForTimeout(scope === 'main' ? 0 : 500); // the dialog / popup fade-in must finish: axe reads the blended colour
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [[sel]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  if (scope === 'main') expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

const made: string[] = [];

// A seed user left in a second workspace gets the picker instead of the one-workspace redirect (platform/shell.e2e.ts), so the members go
// when the spec is done; the workspace stays alice's, who is the only member the API cannot remove.
test.afterAll(async () => {
  const alice = await apiAs('alice');
  for (const slug of made) {
    const members = await alice.get<MemberDTO[]>(`/v1/workspaces/${slug}/members`).catch(() => [] as MemberDTO[]);
    for (const m of members.filter((x) => x.userId !== USER_ID.alice)) {
      await alice.del(`/v1/workspaces/${slug}/members/${m.userId}`).catch((e: unknown) => console.warn('e2e cleanup (remove member):', (e as Error).message));
    }
  }
});

/** alice owns a fresh workspace; carol holds the custom role `hr`; dave reports to carol, erin to dave; frank is outside any line; gita is a plain member. */
async function workspace() {
  const alice = await apiAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E team ${uniqueKey('w', 24)}` });
  made.push(ws.slug);
  await alice.put(`/v1/workspaces/${ws.slug}/roles/hr`, { name: 'HR', description: null, permissions: ['manage_members', 'invite_members'] });
  await alice.put(`/v1/workspaces/${ws.slug}/attributes/reports_to`, { label: 'Reports to', position: 0, type: 'member', options: null });
  const join = async (user: SeedUser, roleKeys: string[]) => {
    const [inv] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor(user)], role: 'member', roleKeys, attributes: {} });
    await (await apiAs(user)).post(`/v1/invitations/${inv!.link.split('/').pop()!}/accept`);
  };
  await join('carol', ['hr']);
  for (const u of ['dave', 'erin', 'frank', 'gita'] as const) await join(u, []);
  await alice.patch(`/v1/workspaces/${ws.slug}/members/${USER_ID.dave}`, { attributes: { reports_to: USER_ID.carol } });
  await alice.patch(`/v1/workspaces/${ws.slug}/members/${USER_ID.erin}`, { attributes: { reports_to: USER_ID.dave } });
  return { slug: ws.slug, url: `/${ws.slug}/team` };
}

const rowOf = (page: Page, email: string) => page.locator(`[data-testid="team-row"][data-member="${email}"]`);

test.describe('[ops-ui] Team screen (CE-A5 UI) @full', () => {
  test.setTimeout(150_000); // workspace set-up over the API plus dev-server compiles
  for (const width of [1440, 1024, 375]) {
    test(`a delegate with a custom role sees only their line, edits inside it and is refused outside it @${width}`, async ({ page }) => {
      const fx = await workspace();
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'carol', 'ops');
      await page.goto(fx.url);
      await expect(page.getByTestId('team-list')).toBeVisible();
      // carol, dave and erin only; frank and gita are outside the line
      await expect(page.getByTestId('team-row')).toHaveCount(3);
      await expect(rowOf(page, emailFor('frank'))).toHaveCount(0);
      await expect(rowOf(page, emailFor('erin')).getByTestId('team-value-reports_to')).toContainText(nameFor('dave'));
      await axeAndShot(page, 'team-delegate', width);

      // inside the team: erin → carol
      await rowOf(page, emailFor('erin')).getByTestId('team-edit').click();
      await page.getByTestId('team-attr-reports_to').click();
      await page.getByRole('option', { name: nameRe('carol', '^') }).click();
      await page.getByTestId('team-save').click();
      await expect(rowOf(page, emailFor('erin')).getByTestId('team-value-reports_to')).toContainText(nameFor('carol'));

      // the picker holds only carol and the team: frank is not offered
      await rowOf(page, emailFor('erin')).getByTestId('team-edit').click();
      await expect(page.getByTestId('team-edit-dialog')).toBeVisible();
      await axeAndShot(page, 'team-edit-dialog', width, '[role=dialog]');
      await page.getByTestId('team-attr-reports_to').click();
      await expect(page.getByRole('option', { name: nameRe('frank', '^') })).toHaveCount(0);
      await axeAndShot(page, 'team-picker', width, '[role=listbox]');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');

      // outside the team, straight through the API the screen uses: refused with the server's reason
      const carol = await apiAs('carol');
      await expect(carol.patch(`/v1/workspaces/${fx.slug}/members/${USER_ID.frank}`, { attributes: { reports_to: USER_ID.carol } })).rejects.toMatchObject({ status: 403 });
    });
  }

  test('a stale screen: the server refuses and its reason is shown as text', async ({ page }) => {
    const fx = await workspace();
    await signIn(page, 'carol', 'ops');
    await page.goto(fx.url);
    await rowOf(page, emailFor('erin')).getByTestId('team-edit').click();
    await page.getByTestId('team-attr-reports_to').click();
    await page.getByRole('option', { name: nameRe('carol', '^') }).click();
    // meanwhile an admin moves erin out of carol's line
    await (await apiAs('alice')).patch(`/v1/workspaces/${fx.slug}/members/${USER_ID.erin}`, { attributes: { reports_to: USER_ID.frank } });
    await page.getByTestId('team-save').click();
    await expect(page.getByTestId('team-error')).toContainText('only change "reports_to" for members of your own team');
    await expect(page.getByTestId('team-edit-dialog')).toBeVisible();
  });

  for (const width of [1440, 1024, 375]) {
    test(`a delegate can invite with a reports-to inside their line; the invite dialog offers the same limited picker @${width}`, async ({ page }) => {
      const fx = await workspace();
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'carol', 'ops');
      await page.goto(fx.url);
      await page.getByTestId('team-invite').click();
      await page.getByLabel('Emails').fill(`new-${uniqueKey('i', 8)}@example.com`);
      await axeAndShot(page, 'team-invite-dialog', width, '[role=dialog]');
      await page.getByTestId('team-attr-reports_to').click();
      await expect(page.getByRole('option', { name: nameRe('frank', '^') })).toHaveCount(0);
      await page.getByRole('option', { name: nameRe('dave', '^') }).click();
      await page.getByTestId('team-send').click();
      await expect(page.getByTestId('team-invited')).toBeVisible();
    });
  }

  test('a plain member has no Team entry and is refused on the URL', async ({ page }) => {
    const fx = await workspace();
    await signIn(page, 'gita', 'ops');
    await page.goto(`/${fx.slug}`);
    await expect(page.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0);
    await page.goto(fx.url);
    await expect(page.getByText("You don't have access to Team")).toBeVisible();
    await expect(page.getByTestId('team-list')).toHaveCount(0);
  });

  test('an admin sees everyone, and the Team entry is in the sidebar', async ({ page }) => {
    const fx = await workspace();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${fx.slug}`);
    await expect(page.getByRole('link', { name: 'Team', exact: true })).toBeVisible();
    await page.goto(fx.url);
    await expect(page.getByTestId('team-row')).toHaveCount(6);
    await page.getByPlaceholder('Search people').fill(queryFor('frank'));
    await expect(page.getByTestId('team-row')).toHaveCount(1);
  });

  // the 32 px mouse Close box sits 8 px in: its left edge is 40 px from the dialog's, 16 px inside the 24 px padding
  for (const width of [1280, 1440]) {
    test(`a long dialog title ends clear of the Close box with a mouse @${width}`, async ({ page }) => {
      const fx = await workspace();
      await signIn(page, 'carol', 'ops');
      await page.setViewportSize({ width, height: 800 });
      await page.goto(fx.url);
      await page.getByTestId('team-invite').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.locator('[data-slot="dialog-title"]').evaluate((el) => {
        el.textContent = 'Invite people to the Sample Operations workspace this week and give them the right access from the start';
      });
      const edges = await dialog.evaluate((d) => {
        const title = d.querySelector('[data-slot="dialog-title"]')!;
        const range = document.createRange();
        range.selectNodeContents(title);
        return {
          right: Math.max(...[...range.getClientRects()].map((r) => r.right)),
          box: title.getBoundingClientRect().right,
          closeLeft: d.querySelector('[data-slot="dialog-close"]')!.getBoundingClientRect().left,
          lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
        };
      });
      expect(edges.lines).toBeGreaterThanOrEqual(2); // it reaches the right edge, so the clearance is what is measured
      expect(edges.right).toBeLessThanOrEqual(edges.closeLeft);
      expect(edges.box).toBeLessThanOrEqual(edges.closeLeft);
    });
  }

  test.describe('on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 800 } }); // (pointer: coarse): the Close box is 44 px

    test('a long dialog title ends clear of the Close box', async ({ page }) => {
      const fx = await workspace();
      await signIn(page, 'carol', 'ops');
      await page.goto(fx.url);
      await page.getByTestId('team-invite').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      // a synthetic two-line title: the longest the real ones get
      await dialog.locator('[data-slot="dialog-title"]').evaluate((el) => {
        el.textContent = 'Invite people to the Sample Operations workspace this week';
      });
      const edges = await dialog.evaluate((d) => {
        const title = d.querySelector('[data-slot="dialog-title"]')!;
        const range = document.createRange();
        range.selectNodeContents(title);
        const right = Math.max(...[...range.getClientRects()].map((r) => r.right)); // the last glyph, not the box
        const box = title.getBoundingClientRect().right;
        const centre = (title.getBoundingClientRect().left + box) / 2 - (d.getBoundingClientRect().left + d.getBoundingClientRect().right) / 2;
        return { right, box, centre, closeLeft: d.querySelector('[data-slot="dialog-close"]')!.getBoundingClientRect().left, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size };
      });
      expect(edges.lines).toBeGreaterThanOrEqual(2);
      expect(edges.right).toBeLessThanOrEqual(edges.closeLeft); // the last glyph
      expect(edges.box).toBeLessThanOrEqual(edges.closeLeft); // and the title's whole box, wherever the text wraps
      expect(Math.abs(edges.centre)).toBeLessThanOrEqual(1); // the centred title stays on the dialog's centre
    });

    // the real Edit member header holds a line that does not wrap (avatar + name · e-mail, ~317 px at Sample Ops: wider than the dialog minus 56 px, narrower than the dialog): padding on the header made its column wider than the dialog
    for (const width of [375, 390, 430]) {
      test(`an Edit member header with a long e-mail stays inside the dialog at ${width}`, async ({ page }) => {
        const fx = await workspace();
        await signIn(page, 'carol', 'ops');
        await page.setViewportSize({ width, height: 800 });
        await page.goto(fx.url);
        await rowOf(page, emailFor('erin')).getByTestId('team-edit').click();
        const dialog = page.getByTestId('team-edit-dialog');
        await expect(dialog).toBeVisible();
        await dialog.locator('[data-slot="dialog-title"]').evaluate((el) => {
          el.textContent = 'Edit roles and attributes for Bala Iyer of the Sample Operations team';
        });
        await dialog.locator('[data-slot="dialog-description"]').evaluate((el) => {
          el.style.whiteSpace = 'nowrap';
          el.textContent = 'Bala Iyer · approver@sample-ops.example.test'; // the real ~300 px line: fits the content box, not with 56 px of header padding on top
        });
        const m = await dialog.evaluate((d) => {
          const box = (sel: string) => d.querySelector(sel)!.getBoundingClientRect();
          const mid = (r: DOMRect) => (r.left + r.right) / 2;
          const own = d.getBoundingClientRect();
          const title = box('[data-slot="dialog-title"]');
          return {
            scrollW: d.scrollWidth,
            clientW: d.clientWidth,
            title: mid(title) - mid(own),
            titleRight: title.right,
            footer: mid(box('[data-slot="dialog-footer"]')) - mid(own),
            closeLeft: box('[data-slot="dialog-close"]').left,
          };
        });
        expect(m.scrollW).toBe(m.clientW); // no sideways scroll
        expect(Math.abs(m.title)).toBeLessThanOrEqual(1); // title and footer on the dialog's centre
        expect(Math.abs(m.footer)).toBeLessThanOrEqual(1);
        expect(m.titleRight).toBeLessThanOrEqual(m.closeLeft); // the title's box ends before the Close box
      });
    }
  });
});
