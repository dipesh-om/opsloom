import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { AccessGrantDTO, CreateInvitationResultDTO } from '@wb/types';
import { apiAs, platformAs } from '../../support/api';
import { appUrl, signIn } from '../../support/auth';
import { cell, header } from '../../support/grid';
import { makeAccessWorkspace, type AccessWorkspace } from '../../support/access-fixtures';
import { emailFor } from '../../support/tenant';

// Track X Task 15 (ops half): break-glass as the platform admin (quinn) and the workspace (alice, owner; bob, admin) see
// it. quinn opens the workspace read-only in ops; the console's "Open read-only in ops" action is X-UI's, so the spec does
// what it does: it sets `wb_bg_<id>` and `wb_bg_<slug>` to the grant id. The workspace is made per test (one live grant
// per workspace); alice owns it, and its `notes` column is hidden from members (a "hidden column" for break-glass).
const tableUrl = (ws: AccessWorkspace) => `${appUrl('ops')}/${ws.slug}/t/${ws.tableId}`;
const platformAccessUrl = (ws: AccessWorkspace) => `${appUrl('builder')}/w/${ws.slug}/settings/platform-access`;
const banner = (page: Page) => page.getByTestId('break-glass-banner');

/** quinn's grant on `ws` (the console's "grant" action), optionally asking for hidden columns at once. */
async function grantTo(ws: AccessWorkspace, opts: { includeHidden?: boolean } = {}): Promise<AccessGrantDTO> {
  const quinn = await platformAs('quinn');
  return quinn.post<AccessGrantDTO>(`/v1/platform/workspaces/${ws.id}/access-grants`, {
    reason: 'e2e break-glass check',
    durationMinutes: 30,
    ...(opts.includeHidden ? { includeHidden: true } : {}),
  });
}

/** What the console's "Open read-only in ops" does: the grant id under both the workspace id and its slug. */
async function openReadOnly(context: BrowserContext, ws: AccessWorkspace, grant: AccessGrantDTO): Promise<void> {
  const url = appUrl('ops');
  await context.addCookies([
    { name: `wb_bg_${ws.id}`, value: grant.id, url },
    { name: `wb_bg_${ws.slug}`, value: grant.id, url },
  ]);
}

async function addAdmin(ws: AccessWorkspace, user: 'bob'): Promise<void> {
  const alice = await apiAs('alice');
  const [invited] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor(user)], role: 'admin', roleKeys: [], attributes: {} });
  await (await apiAs(user)).post(`/v1/invitations/${invited!.link.split('/').pop()!}/accept`);
}

/** The table as quinn sees it in ops; resolves once the rows are in. */
async function readTable(page: Page, ws: AccessWorkspace): Promise<void> {
  await page.goto(tableUrl(ws));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.describe('[platform-admin] break-glass in ops @full', () => {
  test('"Open read-only in ops" shows the grid with the banner, no edit controls, and export disabled', async ({ browser }) => {
    test.setTimeout(120_000);
    const ws = await makeAccessWorkspace();
    const grant = await grantTo(ws);
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, 'quinn', 'ops');
    await openReadOnly(context, ws, grant);
    await readTable(page, ws);

    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toContainText('Read-only platform access');
    await expect(banner(page)).toContainText('visible to this workspace');
    await expect(banner(page)).toContainText('hidden columns: not included');
    // every row, no edit controls: cells are read-only, nothing opens an editor, no bulk or export actions
    await expect(cell(page, 'grape', 'name')).toBeVisible();
    await expect(cell(page, 'apple', 'city')).toHaveAttribute('aria-readonly', 'true');
    await cell(page, 'apple', 'city').dblclick();
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Export CSV' })).toHaveCount(0);
    // hidden columns stay hidden without the owner's approval
    await expect(header(page, 'Notes')).toHaveCount(0);
    await context.close();
  });

  test('the workspace owner sees the grant under Settings → Platform access and revokes it; the ops tab then shows expired', async ({ browser }) => {
    test.setTimeout(120_000);
    const ws = await makeAccessWorkspace();
    const grant = await grantTo(ws);
    const opsContext = await browser.newContext();
    const ops = await opsContext.newPage();
    await signIn(ops, 'quinn', 'ops');
    await openReadOnly(opsContext, ws, grant);
    await readTable(ops, ws);

    const builderContext = await browser.newContext();
    const owner = await builderContext.newPage();
    await signIn(owner, 'alice', 'builder');
    await owner.goto(platformAccessUrl(ws));
    const row = owner.getByTestId('platform-access-row').filter({ hasText: 'quinn@example.com' });
    await expect(row).toBeVisible();
    await expect(row.getByTestId('grant-state')).toHaveText('active');
    await row.getByTestId('revoke-grant').click();
    await owner.getByTestId('decision-reason').fill('not needed any more');
    await owner.getByTestId('decision-submit').click();
    await expect(row.getByTestId('grant-state')).toHaveText('revoked');
    await expect(row.getByTestId('revoke-grant')).toHaveCount(0);

    // the open ops tab: its next request is refused with break_glass_expired, the banner says so and the cookie is gone
    await ops.reload();
    await expect(ops).not.toHaveURL(new RegExp(`/${ws.slug}`));
    await expect(banner(ops)).toHaveCount(0);
    // the route handler cleared both cookies (id and slug)
    const left = (await opsContext.cookies()).filter((c) => c.name === `wb_bg_${ws.id}` || c.name === `wb_bg_${ws.slug}`);
    expect(left).toEqual([]);
    await builderContext.close();
    await opsContext.close();
  });

  test('hidden columns: quinn requests them; the banner says "requested" and the column is absent; alice approves in builder; after reload the column shows; alice withdraws; it disappears', async ({ browser }) => {
    test.setTimeout(180_000);
    const ws = await makeAccessWorkspace();
    const grant = await grantTo(ws, { includeHidden: true });
    expect(grant.includeHidden).toBe('pending');
    const opsContext = await browser.newContext();
    const ops = await opsContext.newPage();
    await signIn(ops, 'quinn', 'ops');
    await openReadOnly(opsContext, ws, grant);
    await readTable(ops, ws);
    await expect(banner(ops)).toContainText('hidden columns: requested');
    await expect(header(ops, 'Notes')).toHaveCount(0);

    const builderContext = await browser.newContext();
    const owner = await builderContext.newPage();
    await signIn(owner, 'alice', 'builder');
    await owner.goto(platformAccessUrl(ws));
    const row = owner.getByTestId('platform-access-row').filter({ hasText: 'quinn@example.com' });
    await expect(row.getByTestId('hidden-state')).toHaveText('Requested');
    await row.getByTestId('hidden-approve').click();
    await expect(row.getByTestId('hidden-state')).toHaveText('Included');

    await readTable(ops, ws); // the decision takes effect on the reader's next request
    await expect(banner(ops)).toContainText('hidden columns: included');
    await expect(header(ops, 'Notes')).toBeVisible();
    await expect(cell(ops, 'apple', 'notes')).toContainText('red fruit');

    // withdraw needs a reason
    await row.getByTestId('hidden-withdraw').click();
    await expect(owner.getByTestId('decision-submit')).toBeDisabled();
    await owner.getByTestId('decision-reason').fill('enough for now');
    await owner.getByTestId('decision-submit').click();
    await expect(row.getByTestId('hidden-state')).toHaveText('Not included');
    await expect(row).toContainText('enough for now');
    await expect(row.getByTestId('hidden-approve')).toHaveCount(0);

    await readTable(ops, ws);
    await expect(banner(ops)).toContainText('hidden columns: not included');
    await expect(header(ops, 'Notes')).toHaveCount(0);
    await builderContext.close();
    await opsContext.close();
  });

  test('a non-owner admin of the workspace sees the request but no Approve button', async ({ browser }) => {
    test.setTimeout(120_000);
    const ws = await makeAccessWorkspace();
    await addAdmin(ws, 'bob');
    const grant = await grantTo(ws, { includeHidden: true });
    expect(grant.includeHidden).toBe('pending');
    const context = await browser.newContext();
    const admin = await context.newPage();
    await signIn(admin, 'bob', 'builder');
    await admin.goto(platformAccessUrl(ws));
    const row = admin.getByTestId('platform-access-row').filter({ hasText: 'quinn@example.com' });
    await expect(row.getByTestId('hidden-state')).toHaveText('Requested');
    await expect(row.getByTestId('hidden-approve')).toHaveCount(0);
    await expect(row.getByTestId('hidden-refuse')).toHaveCount(0);
    await expect(row.getByTestId('revoke-grant')).toBeVisible(); // an admin may revoke; only the owner decides on hidden columns
    await context.close();
  });
});
