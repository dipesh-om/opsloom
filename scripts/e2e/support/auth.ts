import { emailFor } from './tenant.ts';
import { adminSql } from './db.ts';
import { expect, test, type Page } from '@playwright/test';
import { envUrl } from './urls.ts';
import { alreadySignedIn, retryOnLogin } from './login-retry.ts';

/** The seeded users (db/seed.sql, scripts/platform-bootstrap.mjs for the platform users); each signs in as `<name>@example.com`. */
export type SeedUser =
  | 'alice'
  | 'bob'
  | 'carol'
  | 'dave'
  | 'erin'
  | 'zed'
  | 'frank'
  | 'gita'
  | 'hari'
  | 'isha'
  | 'jaya'
  | 'kiran'
  | 'leela'
  | 'mohan'
  | 'pat'
  | 'quinn'
  | 'vera';

export type AppName = 'builder' | 'ops' | 'admin';

export const SEED_PASSWORD = 'password123';

export function appUrl(app: AppName): string {
  if (app === 'builder') return envUrl('BUILDER_URL');
  if (app === 'admin') return envUrl('ADMIN_URL');
  return envUrl('OPS_URL');
}

/**
 * Password sign-in through the app's login page. The Better Auth session cookie is shared by both apps on 127.0.0.1,
 * so one sign-in covers builder and ops. Resolves once the app has left `/login`.
 */
export async function signIn(page: Page, user: SeedUser, app: AppName): Promise<void> {
  await signInWithEmail(page, emailFor(user), app);
}

/** The same sign-in for any address that holds the dev password (the Sample Ops people, `<role>@sample-ops.example.test`). */
export async function signInWithEmail(page: Page, email: string, app: AppName): Promise<void> {
  // a sign-in that ends on /login (the app stayed there after the credentials were sent) is tried once more; the retry may take another 30 s
  await retryOnLogin(page, () => signInOnce(page, email, app), () => test.setTimeout(test.info().timeout + 45_000));
}

async function signInOnce(page: Page, email: string, app: AppName): Promise<void> {
  await page.goto(`${appUrl(app)}/login`);
  // a retry after a first try that did create the session (the landing page was only slow): the login page sent us away, nothing to fill
  if (alreadySignedIn(page)) return;
  const form = page.locator('form', { has: page.locator('#login-password') });
  await clearSignInRateLimit();
  // whether the credential request has gone out: the first click was then not lost, and the answer is only slow
  let posted = false;
  const onRequest = (r: { url(): string; method(): string }): void => {
    if (r.method() === 'POST' && r.url().includes('/api/auth/sign-in')) posted = true;
  };
  page.on('request', onRequest);
  await form.locator('#login-email').fill(email);
  await form.locator('#login-password').fill(SEED_PASSWORD);
  await form.locator('button[type=submit]').click();
  // the sign-in limiter is 10/min per address (a full console run signs the same staff user in many times): wait out the window once
  const limited = page.getByText(/too many requests/i);
  const left = await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 8_000 }).then(() => true, () => false);
  if (!left && (await limited.isVisible().catch(() => false))) {
    console.log(`[e2e] sign-in limiter hit for ${email}; waiting 61 s before retrying`);
    test.setTimeout(test.info().timeout + 65_000);
    await page.waitForTimeout(61_000);
    await form.locator('button[type=submit]').click();
  } else if (!left && !posted) {
    // still on the login page, no limiter message, and nothing was sent: the first click can land before the form is hydrated (a cold compile of the first page, a narrow viewport) and submit nothing; fill and submit once more.
    // Bounded: if the page has moved on meanwhile (the form is gone), there is nothing to fill and the wait below decides.
    await form.locator('#login-email').fill(email, { timeout: 5_000 }).catch(() => undefined);
    await form.locator('#login-password').fill(SEED_PASSWORD, { timeout: 5_000 }).catch(() => undefined);
    await form.locator('button[type=submit]').click({ timeout: 5_000 }).catch(() => undefined);
  }
  page.off('request', onRequest);
  await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });
}

/**
 * Better Auth allows 10 credential requests a minute per IP and path (spec 9.8), and every test signs in from loopback,
 * so a run of short tests trips "Too many requests". The limit stays on in the product; on a local dev stack the
 * counters are emptied before a sign-in (as scripts/lib/db/legacy.mjs does on a reset). Opt-in with
 * E2E_CLEAR_RATE_LIMITS=1, and only when the database URL parses to a loopback host or a unix socket.
 */
export function isLoopbackDbUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const socketDir = u.searchParams.get('host');
  if (socketDir) return socketDir.startsWith('/');
  const host = decodeURIComponent(u.hostname).replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

type SqlRun = (sql: string) => Promise<unknown>;

/**
 * Empties the sign-in counters and the API token buckets (`public.rate_buckets`: 300 a minute per user, 600 a minute per workspace). A production
 * build loads a page in about 30 API calls and the photo specs reload three times each, so one run passes the buckets on its own. Opt-in with
 * E2E_CLEAR_RATE_LIMITS=1 and only on a loopback database; the limits themselves stay as they are, and a spec that tests a limit signs in first.
 */
export async function clearSignInRateLimit(env: NodeJS.ProcessEnv = process.env, run: SqlRun = adminSql): Promise<void> {
  const url = env.DB_URL ?? env.DATABASE_URL_DIRECT;
  if (env.E2E_CLEAR_RATE_LIMITS !== '1' || !url || !isLoopbackDbUrl(url)) return;
  await run('delete from identity.rate_limits');
  await run('delete from public.rate_buckets');
}
