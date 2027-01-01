import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { PlatformHttpError } from '@wb/core/platform/client';
import { type AttachmentDTO, type ListRowsResult, type MemberDTO, type ModuleDTO, type TableDTO } from '@wb/types';
import { uniqueKey } from '../../support/api';
import { adminSql, closeAdminSql } from '../../support/db';
import { sampleEmail, sampleUser, signInSample, SAMPLE_OPS_TENANT, type SampleRole } from '../../support/sample-ops';

// Collaboration on the Sample Ops work orders: comments with mentions, notifications, attachments, assignees and follows. The workspace
// carries no comments or attachments, so every test writes its own and removes them afterwards (comments and attachments by their
// author, assignees and follows put back). Unavoidable leftovers: the notifications, follows and activity entries those writes generate.
// People: supervisor writes, dispatcher is mentioned (reads every work order), technician reads only the work orders assigned to them,
// approver (a workspace admin) reads everything, zed has a login but no seat in the workspace (scripts/seed/sample-ops/identity.mjs).

const WS = SAMPLE_OPS_TENANT.slug;
const OPS = `/${WS}`;
const NOTE = path.resolve(__dirname, '../../fixtures/note.txt');
const PDF = path.resolve(__dirname, '../../fixtures/sample.pdf');

type Api = Awaited<ReturnType<typeof sampleUser>>;
type Detail = {
  row: { id: string; version: number };
  assignees: { userId: string; statusColumnId: string | null }[];
  attachments: AttachmentDTO[];
  following: boolean;
};
type NotificationItem = { id: string; kind: string; title: string; body: string | null; link: string | null; rowId: string | null };
type Comment = { id: string };
type Visible = { id: string; status: string };

const recordUrl = (tableId: string, row: string, hash?: string) => `${OPS}/t/${tableId}/r/${row}${hash ? `#${hash}` : ''}`;
const unique = (what: string) => uniqueKey(what, 40).replace(/_/g, '-');

test.afterAll(closeAdminSql);

async function workOrders(api: Api): Promise<TableDTO> {
  const modules = await api.get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`);
  const id = modules.flatMap((m) => m.tables).find((t) => t.key === 'work_orders')?.id;
  if (!id) throw new Error('work_orders not found: is the Sample Ops seed complete?');
  return api.get<TableDTO>(`/v1/tables/${id}`);
}

/** The work orders the user can see, in order (first 200: enough for both the T1 and the T2 volume). */
async function visibleRows(api: Api, tableId: string): Promise<Visible[]> {
  const page = await api.get<ListRowsResult>(`/v1/tables/${tableId}/rows`, { limit: '200' });
  return page.rows.map((r) => ({ id: r.id, status: String((r as { values?: Record<string, unknown> }).values?.status ?? '') }));
}

async function members(api: Api): Promise<Record<string, string>> {
  const list = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
  return Object.fromEntries(list.map((m) => [m.email.split('@')[0]!, m.userId]));
}

async function notificationsOf(role: SampleRole): Promise<NotificationItem[]> {
  const page = await (await sampleUser(role)).get<{ items: NotificationItem[] } | NotificationItem[]>(`/v1/workspaces/${WS}/notifications`, { limit: '100' });
  return Array.isArray(page) ? page : page.items;
}

const detailOf = (api: Api, tableId: string, row: string) => api.get<Detail>(`/v1/tables/${tableId}/rows/${row}`);

async function rejection(promise: Promise<unknown>): Promise<PlatformHttpError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof PlatformHttpError) return e;
    throw e;
  }
  throw new Error('expected the request to be refused');
}

test.describe('[collab] comments, notifications, attachments, assignees @full', () => {
  // the people exist only in the Sample Ops world: the core workspace has none

  test('a mention notifies the dispatcher and the notification opens the work order on the comments tab', async ({ page }) => {
    const owner = await sampleUser('owner');
    const t = await workOrders(owner);
    const row = (await visibleRows(owner, t.id)).find((r) => r.status !== 'open')!.id;
    const ids = await members(owner);
    const commenter = await sampleUser('approver'); // a workspace admin: the work orders grants (tables/work_orders/access.yaml) carry no `comment` action
    const earlier = await owner.post<Comment>(`/v1/tables/${t.id}/rows/${row}/comments`, { kind: 'comment', body: `${unique('earlier')} the customer asked for a morning slot`, mentions: [] });
    const stamp = unique('mention');
    const body = `${stamp} please confirm the visit slot @dispatcher`;
    const comment = await commenter.post<Comment>(`/v1/tables/${t.id}/rows/${row}/comments`, { kind: 'comment', body, mentions: [ids.dispatcher!] });
    try {
      await expect.poll(async () => (await notificationsOf('dispatcher')).filter((n) => n.kind === 'mention' && n.rowId === row && (n.body ?? '').includes(stamp)).length, { timeout: 15_000 }).toBe(1);

      await signInSample(page, 'dispatcher', 'ops');
      await page.goto(OPS);
      await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: /Notifications/ }).click();
      await page.getByRole('button', { name: /mentioned you/ }).filter({ hasText: stamp }).first().click();
      await expect(page).toHaveURL(new RegExp(`/t/${t.id}/r/${row}#comments$`));
      // the tab carries a count badge once the row has comments ("Comments 2"), so the name is matched by prefix
      await expect(page.getByRole('tab', { name: /^Comments\b/ })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByTestId('comment-card').filter({ hasText: body })).toBeVisible();
      // the earlier comment is still on the record beside the new one
      await expect(page.getByTestId('comment-card').filter({ hasText: 'the customer asked for a morning slot' }).first()).toBeVisible();
    } finally {
      await commenter.del(`/v1/comments/${comment.id}`);
      await owner.del(`/v1/comments/${earlier.id}`);
    }
  });

  test('a mention of someone who cannot read the row sends no notification', async () => {
    const owner = await sampleUser('owner');
    const t = await workOrders(owner);
    // an open work order has no technician: the technician (row scope: their own work orders) cannot read it, the owner and the approver can
    const technician = await sampleUser('technician');
    const seen = new Set((await visibleRows(technician, t.id)).map((r) => r.id));
    const hidden = (await visibleRows(owner, t.id)).find((r) => !seen.has(r.id));
    expect(hidden, "a work order outside the technician's row scope").toBeTruthy();
    expect((await rejection(technician.get(`/v1/tables/${t.id}/rows/${hidden!.id}`))).status).toBe(404);

    const ids = await members(owner);
    const stamp = unique('hidden');
    const body = `Unassigned job ${stamp} for @technician and @approver`;
    const comment = await owner.post<Comment>(`/v1/tables/${t.id}/rows/${hidden!.id}/comments`, { kind: 'comment', body, mentions: [ids.technician!, ids.approver!] });
    try {
      // the approver (a workspace admin, reads everything) is told, which also proves the notification fan-out has finished
      await expect.poll(async () => (await notificationsOf('approver')).filter((n) => n.rowId === hidden!.id && (n.body ?? '').includes(stamp)).length, { timeout: 15_000 }).toBe(1);
      expect((await notificationsOf('technician')).filter((n) => n.rowId === hidden!.id)).toHaveLength(0);
    } finally {
      await owner.del(`/v1/comments/${comment.id}`);
    }
  });

  test('attach two files to a work order and download the same bytes', async ({ page }) => {
    const owner = await sampleUser('owner');
    const t = await workOrders(owner);
    const row = (await visibleRows(owner, t.id))[0]!.id;
    const bytes = fs.readFileSync(NOTE);
    await signInSample(page, 'owner', 'ops');
    await page.goto(recordUrl(t.id, row, 'attachments'));
    try {
      await page.getByLabel('Attach a file').setInputFiles(NOTE);
      const item = page.getByTestId('attachment').filter({ hasText: 'note.txt' });
      await expect(item).toBeVisible();
      await page.getByLabel('Attach a file').setInputFiles(PDF);
      // the first file is listed beside the second
      await expect(page.getByTestId('attachment').filter({ hasText: 'sample.pdf' })).toBeVisible();
      await expect(item).toBeVisible();
      const download = page.waitForEvent('download');
      await item.getByRole('button', { name: 'Download note.txt' }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe('note.txt');
      const saved = await file.path();
      expect(fs.readFileSync(saved)).toEqual(bytes);
    } finally {
      const detail = await detailOf(owner, t.id, row);
      for (const a of detail.attachments.filter((x) => x.name === 'note.txt' || x.name === 'sample.pdf')) await owner.del(`/v1/attachments/${a.id}`);
    }
    await page.reload();
    await expect(page.getByTestId('attachment').filter({ hasText: 'note.txt' })).toHaveCount(0);
  });

  test('assign the technician on the status column and follow the row', async ({ page }) => {
    const owner = await sampleUser('owner');
    const t = await workOrders(owner);
    const ids = await members(owner);
    const statusColumnId = t.workflows[0]?.statusColumnId;
    expect(statusColumnId, 'the work order status column').toBeTruthy();

    const rows = (await visibleRows(owner, t.id)).filter((r) => r.status !== 'open');
    const row = rows[1]!;
    const other = rows[0]!;
    const before = await detailOf(owner, t.id, row.id);
    const beforeAssignees = before.assignees.filter((a) => a.statusColumnId === statusColumnId).map((a) => a.userId);
    const otherBefore = await detailOf(owner, t.id, other.id);
    const otherAssignees = otherBefore.assignees.filter((a) => a.statusColumnId === statusColumnId).map((a) => a.userId);
    const supervisor = await sampleUser('supervisor');
    try {
      // an assignment and a follow made through the API are listed on the row and seen by the person who follows
      await owner.put(`/v1/tables/${t.id}/rows/${other.id}/assignees`, { statusColumnId, userIds: [ids.technician!] });
      expect((await detailOf(owner, t.id, other.id)).assignees.some((a) => a.userId === ids.technician && a.statusColumnId === statusColumnId)).toBe(true);
      await supervisor.put(`/v1/tables/${t.id}/rows/${other.id}/follow`);
      expect((await detailOf(supervisor, t.id, other.id)).following).toBe(true);

      await signInSample(page, 'owner', 'ops');
      await page.goto(recordUrl(t.id, row.id, 'activity'));
      const picker = page.getByTestId('assignees-status').first();
      await picker.getByRole('button').click();
      const tech = page.getByRole('list', { name: /^Assign / }).getByLabel(/Dev Shah/i);
      if (beforeAssignees.includes(ids.technician!)) await tech.uncheck();
      await tech.check();
      await page.keyboard.press('Escape');
      await expect(picker.getByRole('button', { name: /Dev Shah/i })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Activity', exact: true })).toContainText(/assigned .*Dev Shah/i);
      await expect
        .poll(async () => (await detailOf(owner, t.id, row.id)).assignees.some((a) => a.userId === ids.technician && a.statusColumnId === statusColumnId))
        .toBe(true);

      // follow: toggle from whichever state the page shows (the author may already follow) and check it survives a reload
      const followBtn = page.getByRole('button', { name: /^(Follow|Following)$/ });
      await expect(followBtn).toBeVisible();
      const start = (await followBtn.innerText()).trim();
      const flipped = start === 'Following' ? 'Follow' : 'Following';
      await followBtn.click();
      await expect(page.getByRole('button', { name: flipped, exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole('button', { name: flipped, exact: true })).toBeVisible();
      expect((await detailOf(owner, t.id, row.id)).following).toBe(flipped === 'Following');
      await page.getByRole('button', { name: flipped, exact: true }).click();
      await expect(page.getByRole('button', { name: start, exact: true })).toBeVisible();
    } finally {
      await owner.put(`/v1/tables/${t.id}/rows/${row.id}/assignees`, { statusColumnId, userIds: beforeAssignees });
      await owner.put(`/v1/tables/${t.id}/rows/${other.id}/assignees`, { statusColumnId, userIds: otherAssignees });
      await supervisor.del(`/v1/tables/${t.id}/rows/${other.id}/follow`);
      const now = await detailOf(owner, t.id, row.id);
      if (now.following !== before.following) {
        if (before.following) await owner.put(`/v1/tables/${t.id}/rows/${row.id}/follow`);
        else await owner.del(`/v1/tables/${t.id}/rows/${row.id}/follow`);
      }
    }
  });

  test('mentioning or assigning zed (not a member of the workspace) is refused as not_active_member', async () => {
    const owner = await sampleUser('owner');
    const t = await workOrders(owner);
    const row = (await visibleRows(owner, t.id))[0]!.id;
    const zed = (await adminSql<{ id: string }>(`select id from identity.users where email = '${sampleEmail('zed')}'`))[0]?.id;
    expect(zed, 'zed has a profile').toBeTruthy();
    const ids = await members(owner);
    expect(ids.zed).toBeUndefined();

    const mentionErr = await rejection(owner.post(`/v1/tables/${t.id}/rows/${row}/comments`, { kind: 'comment', body: `zed should not be mentioned ${unique('zed')}`, mentions: [zed!] }));
    expect(mentionErr.code).toBe('not_active_member');
    const assignBefore = (await detailOf(owner, t.id, row)).assignees;
    const assignErr = await rejection(owner.put(`/v1/tables/${t.id}/rows/${row}/assignees`, { userIds: [zed!] }));
    expect(assignErr.code).toBe('not_active_member');
    expect((await detailOf(owner, t.id, row)).assignees).toEqual(assignBefore);
  });
});
