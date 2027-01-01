import { chromium } from '@playwright/test';
import { appUrl, SEED_PASSWORD } from './auth.ts';
import { emailFor, tenantFor } from './tenant.ts';
import type { Tier } from './tier.ts';
import { warmTargets } from './warm.ts';

/**
 * `next dev` compiles a route on its first request, and CI starts a fresh dev server per shard: the first test to open a
 * workflow page then waits out the compile (over a minute on a shared runner). E2E_WARM=1 (scripts/ui-audit/ci.sh) signs in
 * once and opens every builder and ops page here, so the tests only see warm routes. Failures are ignored: this only saves time.
 */
export async function warmBuilder(tier: Tier): Promise<void> {
  const base = appUrl('builder');
  const targets = warmTargets(process.cwd(), tenantFor(tier).slug);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(150_000);
    await page.goto(`${base}/login`);
    await page.locator('#login-email').fill(emailFor('alice'));
    await page.locator('#login-password').fill(SEED_PASSWORD);
    await page.locator('form:has(#login-password) button[type=submit]').click();
    await page.waitForURL((u) => !/\/login(\?|$)/.test(u.pathname + u.search), { timeout: 60_000 }).catch(() => undefined);
    // the session cookie is shared by builder and ops (same host), so one sign-in warms both
    for (const t of targets) {
      for (const r of t.routes) await page.goto(`${appUrl(t.app)}${r}`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      console.log(`[e2e] warmed ${t.routes.length} ${t.app} routes`);
    }
  } finally {
    await browser.close();
  }
}
