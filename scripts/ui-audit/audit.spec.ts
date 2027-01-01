// Page audit: a fixed, deterministic route list per app, at 375/1024/1440, plus the dialogs a safe button opens.
// Ported from the ui-audit crawler (audit.spec.ts / audit4.spec.ts); the crawl is replaced by lists built from the app route trees.
// Each page/viewport/dialog is run through detect.js; raw findings land in out/raw-<app>.json and scripts/ui-audit/cli.mjs compares them to baseline.json.
// Env: E2E_TIER=t1 (core workspace `core`, users <role>@core.example.com); AUDIT_WS overrides the slug;
// AUDIT_ADMIN_EMAIL the console user (default platform@core.example.com); AUDIT_SHOTS=1 saves PNGs.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SEED_PASSWORD, appUrl, signIn } from '../e2e/support/auth.ts';
import { currentTier, tenantFor } from '../e2e/support/tenant.ts';
import { failMessage, retryable } from './load-check.cjs';
import { auditRoutes } from './routes.cjs';

const OUT = path.join(__dirname, 'out');
const DETECT = fs.readFileSync(path.join(__dirname, 'detect.js'), 'utf8');
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const VIEWPORTS = { desktop: { width: 1440, height: 900 }, laptop: { width: 1024, height: 768 }, phone: { width: 375, height: 812 } } as const;
const WS = process.env.AUDIT_WS ?? tenantFor(currentTier()).slug;

// Only buttons that OPEN something; never destructive or submitting actions (from audit4.spec.ts).
const OPENERS = /^(\+\s*)?(invite|new role|new|add|create|edit|transfer ownership|reset password link|grant access|view as|filters?|columns?)\b/i;
/** Menu items under a header's More actions that open a dialog and mutate nothing by opening. */
const MORE_OPENERS = ['Add transition', 'Add state'];
const NEVER = /delete|remove|revoke|suspend|deactivate|purge|discard|replay|retry|save|send|confirm|approve|reject|cancel|restore|resume|sign ?out|log ?out|transfer|owner/i;

// Static pages come from the app route trees (routes.mjs), so a new page is audited without editing a list here.
const ROUTES = { builder: auditRoutes('builder', WS), ops: auditRoutes('ops', WS), admin: auditRoutes('admin', WS) };

// Where the crawl is, for the job log when it stops early (cli.mjs prints it through summary.mjs); never read by the audit itself.
const progress: { retries: number; apps: Record<string, { snapshots: number; last: { page: string; viewport: string } | null }> } = { retries: 0, apps: {} };
const writeProgress = () => {
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'progress.json'), JSON.stringify(progress));
  } catch {
    // a diagnostic only: it must never fail the crawl
  }
};

const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').slice(0, 100) || 'root';
const settle = async (p: Page) => {
  await p.waitForLoadState('load').catch(() => {});
  await p.waitForLoadState('networkidle', { timeout: 2_500 }).catch(() => {});
  await p.waitForTimeout(600);
  // A client-rendered page (the workflow editor) keeps filling in after the network goes quiet: wait until the DOM has stopped changing
  // (3 identical readings 400 ms apart, at most 10 s), so a cold and a warm dev server audit the same page.
  let last = '', same = 0;
  for (let i = 0; i < 25 && same < 3; i++) {
    const cur = await p.evaluate(() => `${document.body.innerHTML.length}:${document.querySelectorAll('[aria-busy=true],[data-loading=true],.animate-pulse').length}`).catch(() => '');
    same = cur === last ? same + 1 : 0;
    last = cur;
    await p.waitForTimeout(400);
  }
};

async function snap(page: Page, results: object[], app: string, name: string, vp: string) {
  const r = await page.evaluate(DETECT).catch((e) => ({ error: String(e).slice(0, 200) }));
  if (process.env.AUDIT_SHOTS) {
    fs.mkdirSync(path.join(OUT, 'shots', app), { recursive: true });
    await page.screenshot({ path: path.join(OUT, 'shots', app, `${slug(name)}__${vp}.png`), fullPage: true, timeout: 15_000 }).catch(() => {});
  }
  // colour contrast is read off a dialog that is still fading in (opacity changes between runs), so it is only checked on full pages
  const axe = await page.evaluate(`${AXE};axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']},resultTypes:['violations'],rules:{'color-contrast':{enabled:${!name.includes('#dialog-')}}}}).then(r=>r.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target.join(' ')).slice(0,40)})))`).catch(() => null);
  results.push({ app, ws: WS, page: `${app}:${name}`, viewport: vp, ...(r as object), axe });
  const a = (progress.apps[app] ??= { snapshots: 0, last: null });
  a.snapshots += 1;
  a.last = { page: `${app}:${name}`, viewport: vp };
  writeProgress();
}

/** Load a page and assert it answered below 400. A 5xx or 429 (a cold dev compile, a rate limit) is tried once more after 2 s and logged; a 4xx is never retried.
 *  The assertion names the url, the status and the first 200 characters of the body. Returns the final response. */
async function gotoChecked(page: Page, url: string) {
  let resp = await page.goto(url);
  if (resp && retryable(resp.status())) {
    console.warn(`page-audit: ${url} answered ${resp.status()}; trying once more after 2 s`);
    progress.retries += 1;
    await page.waitForTimeout(2_000);
    resp = await page.goto(url);
  }
  const status = resp?.status() ?? 200;
  expect(status, failMessage(url, status, status >= 400 ? await resp?.text().catch(() => '') : '')).toBeLessThan(400);
  return resp;
}

async function audit(page: Page, app: 'builder' | 'ops' | 'admin', base: string, paths: string[], results: object[]) {
  const only = process.env.AUDIT_ONLY ? new RegExp(process.env.AUDIT_ONLY) : null; // a local re-run of a few routes (never for the baseline)
  const routes = paths.filter((r) => !only || only.test(r));
  // next dev compiles a route on its first request, and on a busy box that cold compile can answer 500 or outlast the check below (/account/security, the first
  // route of the ops app, did on two runners: ports base+02). Visit the first route once and ignore the answer: the crawl then audits the page, not the compile. A route that
  // really errors still fails below, on every viewport.
  if (routes[0]) {
    await page.goto(`${base}${routes[0]}`, { timeout: 90_000 }).catch(() => {});
    await settle(page);
  }
  for (const route of routes) {
    for (const [vn, vp] of Object.entries(VIEWPORTS)) {
      const url = `${base}${route}`;
      await page.setViewportSize(vp);
      await gotoChecked(page, url);
      await settle(page);
      expect(page.url(), `${url} bounced to login`).not.toMatch(/\/login(\?|$)/);
      const p = new URL(page.url()).pathname === new URL(url).pathname ? route : new URL(page.url()).pathname; // a redirect is audited under where it lands
      await snap(page, results, app, p, vn);
      const btns = page.locator('main button:visible, [role=main] button:visible, header button:visible');
      const n = Math.min(await btns.count(), 40);
      const seen = new Set<string>();
      for (let i = 0; i < n; i++) {
        const b = btns.nth(i);
        const label = ((await b.innerText().catch(() => '')) || (await b.getAttribute('aria-label').catch(() => '')) || '').trim().replace(/\s+/g, ' ');
        if (!label || seen.has(label) || !OPENERS.test(label) || NEVER.test(label)) continue;
        // never click what submits or mutates: submit buttons, anything inside a form, disabled controls
        if (await b.evaluate((el) => el.matches('[type=submit],[disabled],[aria-disabled=true]') || !!el.closest('form')).catch(() => true)) continue;
        seen.add(label);
        await b.click({ timeout: 3000 }).catch(() => {});
        await page.locator('[role=dialog]:visible, [role=alertdialog]:visible').first().waitFor({ state: 'visible', timeout: 2_500 }).catch(() => {});
        await page.waitForTimeout(300);
        if (await page.locator('[role=dialog]:visible, [role=alertdialog]:visible').count()) await snap(page, results, app, `${p}#dialog-${label}`, vn);
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(300);
        if (new URL(page.url()).pathname !== new URL(url).pathname) { await page.goto(url); await settle(page); }
      }
      // Header actions that live in the More menu (the narrow list of dialog openers that moved there); same snapshot ids as when they were buttons.
      // Desktop only: as a button it was reached at desktop only (the baseline has no laptop or phone snapshot of it).
      for (const label of vn === 'desktop' ? MORE_OPENERS : []) {
        const more = page.locator('header button[aria-label="More actions"]:visible').first();
        if (!(await more.count())) break;
        await more.click({ timeout: 3000 }).catch(() => {});
        const item = page.getByRole('menuitem', { name: label, exact: true });
        if (!(await item.waitFor({ state: 'visible', timeout: 2_500 }).then(() => true, () => false))) { await page.keyboard.press('Escape').catch(() => {}); continue; }
        await item.click({ timeout: 3000 }).catch(() => {});
        await page.locator('[role=dialog]:visible, [role=alertdialog]:visible').first().waitFor({ state: 'visible', timeout: 2_500 }).catch(() => {});
        await page.waitForTimeout(300);
        if (await page.locator('[role=dialog]:visible, [role=alertdialog]:visible').count()) await snap(page, results, app, `${p}#dialog-${label}`, vn);
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(300);
      }
    }
  }
}

/** The first link on `from` matching `re` (sorted, so the choice is deterministic); null if the seed has none after 30 s (a cold dev compile fills the list late). */
async function firstLink(page: Page, from: string, re: RegExp): Promise<string | null> {
  await page.goto(from, { timeout: 90_000 });
  await settle(page);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => (a as HTMLAnchorElement).pathname));
    const hit = [...new Set(hrefs)].filter((h) => re.test(h)).sort()[0];
    if (hit || Date.now() > deadline) return hit ?? null;
    await page.waitForTimeout(1_000);
  }
}

/** A login form that has rendered: a cold dev server can leave the page without it (the admin sign-in waited out the whole 45 min test timeout), so reload up to 3 times. */
async function loginForm(page: Page, url: string) {
  const form = page.locator('form', { has: page.locator('#login-password') });
  for (let i = 0; i < 3; i++) {
    await page.goto(url, { timeout: 90_000 }).catch(() => {});
    if (await form.locator('#login-email').waitFor({ timeout: 30_000 }).then(() => true, () => false)) return form;
  }
  throw new Error(`${url}: the login form did not render in 3 tries`);
}

const save = (app: string, results: object[]) => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `raw-${app}.json`), JSON.stringify(results, null, 1));
};

test('audit builder + ops (workspace member)', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await ctx.newPage();
  await signIn(page, 'alice', 'builder'); // the session cookie covers builder and ops
  await settle(page);
  const B = appUrl('builder'), O = appUrl('ops');
  const table = await firstLink(page, `${B}/w/${WS}/tables`, new RegExp(`^/w/${WS}/tables/[^/]+$`)) ?? await firstLink(page, `${B}/w/${WS}/modules`, new RegExp(`^/w/${WS}/tables/[^/]+$`));
  const wf = await firstLink(page, `${B}/w/${WS}/workflows`, new RegExp(`^/w/${WS}/workflows/[^/]+$`));
  const builder: object[] = [];
  // a detail page that cannot be found is a coverage loss, not a skip
  if (!table || !wf) throw new Error(`no table (${table}) or workflow (${wf}) detail link found; the seed or the list UI changed`);
  await audit(page, 'builder', B, [...ROUTES.builder, table, wf], builder);
  save('builder', builder);
  const ops: object[] = [];
  await audit(page, 'ops', O, ROUTES.ops, ops);
  save('ops', ops);
  await ctx.close();
});

test('audit admin console (platform member)', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await ctx.newPage();
  const A = appUrl('admin');
  // the platform member of the core stack, signed in by email
  const form = await loginForm(page, `${A}/login`);
  await form.locator('#login-email').fill(process.env.AUDIT_ADMIN_EMAIL ?? 'platform@core.example.com', { timeout: 15_000 });
  await form.locator('#login-password').fill(SEED_PASSWORD, { timeout: 15_000 });
  await form.locator('button[type=submit]').click({ timeout: 15_000 });
  await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });
  await settle(page);
  // the workspace rows open with router.push (no <a>): click the first data cell and read where it lands
  await page.goto(`${A}/workspaces`);
  await settle(page);
  // the grid's first column is the selection checkbox; the second cell of the first row opens the workspace
  await page.locator('[role=grid] [role=gridcell]').nth(1).click({ timeout: 15_000 });
  // the row opens /workspaces/<id>, a route the dev server compiles on this first request: a cold compile on a busy box took more than 10 s
  await page.waitForURL(/\/workspaces\/[^/]+$/, { timeout: 45_000 });
  const ws = new URL(page.url()).pathname;
  const admin: object[] = [];
  await audit(page, 'admin', A, [...ROUTES.admin, ws], admin);
  save('admin', admin);
  await ctx.close();
});
