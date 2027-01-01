import type { Browser, BrowserContext, Page } from '@playwright/test';
import { createPlatformClient, type PlatformClient } from '@wb/core/platform/client';
import type { CreateInvitationResultDTO, MemberDTO } from '@wb/types';
import { apiAs, WORKSPACE, platformUrl, uniqueKey, type SeedUser } from './api.ts';
import type { Tenant } from './tenant.ts';
import { appUrl } from './auth.ts';
import { latestMessageTo } from './mailpit.ts';

// A brand-new member made the way a person does it: an inviter creates the invitation, the magic link arrives in
// Mailpit, following it signs the invitee in (a new auth user, created by the mail), and the invitation is accepted.
// Every call uses a fresh address, so runs never reuse the seeded omar/nina invitations or each other's users.

export type Invitee = {
  email: string;
  userId: string;
  token: string;
  /** A signed-in browser page for the invitee (shared cookie, so ops and builder alike). */
  page: Page;
  context: BrowserContext;
  /** The invitee's own platform client (their access token from the magic link). */
  api: PlatformClient;
};

/** The first href in the mail whose path is the Better Auth magic-link verify endpoint (matched by path, not origin: the mail's host is whatever the stack advertises). */
function verifyLink(html: string): string {
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = m[1]!.replace(/&amp;/g, '&').replace(/&#x3D;/gi, '=').replace(/&#38;/g, '&');
    try {
      if (new URL(href).pathname.endsWith('/auth/magic-link/verify')) return href;
    } catch {
      // not an absolute URL
    }
  }
  throw new Error('no /auth/magic-link/verify link in the invitation mail');
}

export const freshEmail = (prefix: string) => `${uniqueKey(prefix, 24).replace(/_/g, '')}@example.com`;

export type InviteOptions = {
  inviter?: SeedUser;
  roleKeys?: string[];
  /** Attribute values by key: a list for a multi-value attribute (hub/city CODEs, or row ids when table-sourced), a single string for a single select (e.g. Sample Ops region). */
  attributes?: Record<string, string | string[]>;
  prefix?: string;
  /** The workspace to invite into; default the run's own (`WORKSPACE`). */
  tenant?: Tenant;
  /** The inviter's client when the inviter is not a demo seed user (e.g. a Sample Ops person); wins over `inviter`. */
  inviterApi?: PlatformClient;
  /** A client that may list members of `tenant`, used to find the accepted member; default bob (demo). */
  adminApi?: PlatformClient;
};

/** Invites, reads the magic link from Mailpit, signs the invitee in in a new browser context, but does NOT accept. */
export async function inviteViaMail(browser: Browser, opts: InviteOptions = {}): Promise<Omit<Invitee, 'userId'> & { accessToken: string; emailSent: boolean }> {
  const tenant = opts.tenant ?? WORKSPACE;
  const inviter = opts.inviterApi ?? (await apiAs(opts.inviter ?? 'carol'));
  const email = freshEmail(opts.prefix ?? 'inv');
  const [result] = await inviter.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${tenant.slug}/invitations`, {
    emails: [email],
    role: 'member',
    roleKeys: opts.roleKeys ?? ['onboarding_agent'],
    attributes: opts.attributes ?? {},
  });
  const token = result!.link.split('/').pop()!;
  const mail = await latestMessageTo(email);
  const link = verifyLink(mail.html);

  // The one-time link is followed by the browser: the verify redirect sets the Better Auth session cookie (shared with
  // the platform, loopback cookies ignore the port), which then buys the invitee's access token for API calls.
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(link);
  await page.waitForURL(`${appUrl('ops')}/invite/**`, { timeout: 30_000 });
  const tokenRes = await context.request.get(`${platformUrl()}/v1/auth/token`);
  const accessToken = ((await tokenRes.json().catch(() => ({}))) as { token?: string }).token;
  if (!tokenRes.ok() || !accessToken) throw new Error(`magic link signed the browser in but /v1/auth/token answered ${tokenRes.status()}`);
  const api = createPlatformClient({ baseUrl: platformUrl(), client: 'ops', getAccessToken: async () => accessToken });
  return { email, token, page, context, api, accessToken, emailSent: result!.emailSent };
}

/**
 * `inviteViaMail`, then the invitee accepts the invitation (`POST /v1/invitations/:token/accept` with their own
 * session: the ops invite page is still a placeholder in v3, so the accept goes straight to the platform).
 */
export async function inviteAndAccept(browser: Browser, opts: InviteOptions = {}): Promise<Invitee> {
  const inv = await inviteViaMail(browser, opts);
  await inv.api.post(`/v1/invitations/${inv.token}/accept`);
  const admin = opts.adminApi ?? (await apiAs('bob'));
  const members = await admin.get<MemberDTO[]>(`/v1/workspaces/${(opts.tenant ?? WORKSPACE).slug}/members`);
  const me = members.find((m) => m.email === inv.email);
  if (!me) throw new Error(`${inv.email} is not a member after accepting`);
  return { email: inv.email, userId: me.userId, token: inv.token, page: inv.page, context: inv.context, api: inv.api };
}
