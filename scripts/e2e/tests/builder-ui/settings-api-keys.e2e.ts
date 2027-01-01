import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ApiKeyDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');

/**
 * The status a request with this key gets, signed with `signingSecret` (the default signing mode requires it; an unsigned or
 * wrongly signed request is the same generic 401 as an unknown key). 401 = not accepted, 403 = accepted but out of scope
 * (no route takes a key's scope yet).
 */
let calls = 0;
const statusWith = async (workspaceId: string, key: string, signingSecret: string): Promise<number> => {
  // the server refuses a signature it has already accepted (replay), so every call signs a target of its own
  const target = `/v1/workspaces/${workspaceId}?n=${++calls}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = `sha256=${createHmac('sha256', signingSecret).update(`v1\n${ts}\nGET\n${target}\n`).digest('hex')}`;
  return (await fetch(`${PLATFORM}${target}`, { headers: { authorization: `Bearer ${key}`, 'x-wb-timestamp': ts, 'x-wb-signature': signature } })).status;
};

test.describe('[builder-ui] settings: API keys (CE-I5) @core', () => {
  test('create shows the secret once, never again; revoke takes effect at once; rotate shows the new secret once', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Keys ws ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/api-keys`);
    await expect(page.getByText('No API keys yet')).toBeVisible();

    // create: validation first, then the result with the key and the signing secret
    await page.getByRole('button', { name: 'Create key', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
    await expect(dialog.getByText('Give the key a name')).toBeVisible();
    await expect(dialog.getByText('Pick at least one scope')).toBeVisible();
    await dialog.getByRole('textbox', { name: /^Name\b/ }).fill('Partner CRM');
    await dialog.getByLabel(/Read rows/).check();
    await dialog.getByLabel('Request signing').click();
    await page.getByRole('option', { name: 'Required' }).click();
    await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
    const secrets = dialog.getByTestId('api-key-secret');
    await expect(secrets).toHaveCount(2);
    const key = (await dialog.locator('[data-label="API key"]').textContent()) ?? '';
    const signingSecret = (await dialog.locator('[data-label="Signing secret"]').textContent()) ?? '';
    expect(key).toMatch(/^wb_/);
    expect(signingSecret.length).toBeGreaterThan(16);
    expect(await statusWith(ws.id, key, signingSecret)).toBe(403); // accepted and signed; out of scope because no route takes a key's scope yet
    expect(await statusWith(ws.id, key, 'wbs_not-the-secret')).toBe(401);
    await dialog.getByRole('button', { name: /I have saved/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // never again: not on the page, in storage, in the URL, or in what the list endpoint returns
    const leaks = async (needle: string) => {
      const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
      return stored.includes(needle) || page.url().includes(needle) || (await page.locator('body').innerText()).includes(needle);
    };
    expect(await leaks(key)).toBe(false);
    expect(await leaks(signingSecret)).toBe(false);
    await page.reload();
    const row = page.getByTestId('api-key-row').filter({ hasText: 'Partner CRM' });
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('api-key-status')).toHaveText('active');
    await expect(row.getByTestId('api-key-prefix')).toContainText(key.split('_')[2] ?? '');
    expect(await leaks(key)).toBe(false);
    const listed = JSON.stringify(await alice.get<ApiKeyDTO[]>(`/v1/workspaces/${ws.id}/api-keys`));
    expect(listed).not.toContain(key);
    expect(listed).not.toContain(signingSecret);

    // rotate: asks first, then shows the new secret once; the list never carries it
    await row.getByRole('button', { name: 'Rotate the signing secret of Partner CRM' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Rotate', exact: true }).click();
    const rotated = page.getByRole('dialog');
    const next = (await rotated.getByTestId('api-key-secret').textContent()) ?? '';
    expect(next.length).toBeGreaterThan(16);
    expect(next).not.toBe(signingSecret);
    await rotated.getByRole('button', { name: /I have saved/ }).click();
    expect(await leaks(next)).toBe(false);
    // the old signing secret stops working at once, the new one is accepted
    expect(await statusWith(ws.id, key, signingSecret)).toBe(401);
    expect(await statusWith(ws.id, key, next)).toBe(403);

    // revoke: needs a reason; the very next call with the key is refused (401), and the row shows it
    await row.getByRole('button', { name: 'Revoke Partner CRM' }).click();
    const revoke = page.getByRole('dialog');
    await revoke.getByRole('button', { name: 'Revoke key', exact: true }).click();
    await expect(revoke.getByText('A reason is required')).toBeVisible();
    await revoke.getByLabel('Reason').fill('leaked in a ticket');
    await revoke.getByRole('button', { name: 'Revoke key', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await statusWith(ws.id, key, next)).toBe(401);
    await expect(row.getByTestId('api-key-status')).toHaveText('revoked');
    await expect(row.getByRole('button', { name: /Revoke|Rotate/ })).toHaveCount(0);
  });

  test('accessibility: axe finds no violations and nothing overflows at 1280px and 375px (page, create, secrets, revoke)', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Keys a11y ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
    // WB_SHOTS_DIR=<dir> saves evidence screenshots locally; they are never committed
    const shots = process.env.WB_SHOTS_DIR;
    if (shots) fs.mkdirSync(shots, { recursive: true });
    // the page and its dialogs only: the app shell's own sidebar is shared code outside this page
    const check = async (label: string, width: number) => {
      // a dialog still fading in reads as low contrast: let every animation finish first
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      await settled(page);
      await page.evaluate(axeSource);
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { target: unknown }[] }[] }> } }).axe;
        const r = await axe.run({ include: [['main'], ['[role="dialog"]'], ['[role="alertdialog"]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => `${v.id}: ${JSON.stringify(v.nodes.map((n) => n.target)).slice(0, 200)}`);
      });
      expect(violations, `${label} @${width}`).toEqual([]);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${label} @${width} horizontal overflow`).toBeLessThanOrEqual(0);
      // the secrets of a shot are masked: a real-format key must not land in git, even a dead local one
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-${width}.png`), mask: [page.getByTestId('api-key-secret')], maskColor: '#888888' });
    };
    const shown = async (width: number) => {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/api-keys`);
      await expect(page.getByRole('heading', { name: 'API keys' }).first()).toBeVisible();
    };

    for (const width of [1280, 375]) {
      await shown(width);
      await check('1-empty', width);
      await page.getByRole('button', { name: 'Create key', exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await check('2-create-dialog', width);
      await dialog.getByRole('textbox', { name: /^Name\b/ }).fill(`CRM ${width}`);
      await dialog.getByLabel(/Read rows/).check();
      await dialog.getByLabel('Request signing').click();
      await page.getByRole('option', { name: 'Required' }).click();
      await dialog.getByRole('button', { name: 'Create key', exact: true }).click();
      await expect(dialog.getByTestId('api-key-secret')).toHaveCount(2);
      await check('3-secrets', width);
      await dialog.getByRole('button', { name: /I have saved/ }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await check('4-list', width);
      await page.getByRole('button', { name: `Revoke CRM ${width}` }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check('5-revoke-dialog', width);
      await page.getByRole('dialog').getByLabel('Reason').fill('a11y check');
      await page.getByRole('dialog').getByRole('button', { name: 'Revoke key', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });
});
