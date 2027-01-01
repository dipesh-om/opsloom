import { expect, test } from '@playwright/test';

// Task 16 / D8: the console sends strict security headers on every response (project `admin`).
test.describe('[platform-admin] console security headers @core', () => {
  for (const path of ['/login', '/no-access', '/']) {
    test(`headers on ${path}`, async ({ request }) => {
      const res = await request.get(path, { maxRedirects: 0 });
      const h = res.headers();
      expect(h['x-frame-options']).toBe('DENY');
      expect(h['referrer-policy']).toBe('no-referrer');
      expect(h['x-content-type-options']).toBe('nosniff');
      const csp = h['content-security-policy'] ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).not.toMatch(/\*/);
    });
  }

  test('the login page still renders and hydrates under the CSP', async ({ page }) => {
    const violations: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    const response = await page.goto('/login');
    try {
      await expect(page.getByRole('button', { name: /sign in|log in/i }).first()).toBeVisible();
    } catch (e) {
      // CI does not upload error-context.md, so the failure itself has to say which page this was (the login form, an error shell, a 404).
      const text = (await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '(no body)')).replace(/\s+/g, ' ').trim().slice(0, 400);
      const shell = await page.locator('html').getAttribute('id').catch(() => null);
      throw new Error(
        `no Sign in button on /login: url ${page.url()} | status ${response?.status()} | <html id=${shell}> | title "${await page.title().catch(() => '?')}" | visible text: ${text} | ` +
          `console errors: ${JSON.stringify(consoleErrors)} | page errors: ${JSON.stringify(pageErrors)} | CSP violations: ${JSON.stringify(violations)}\n${(e as Error).message}`,
      );
    }
    expect(violations).toEqual([]);
  });
});
