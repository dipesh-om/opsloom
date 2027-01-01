import path from 'node:path';
import { defineConfig } from '@playwright/test';

// Page audit (scripts/ui-audit/README in audit.spec.ts header): needs a running stack + builder/ops/admin apps, like scripts/e2e.
// Output goes to scripts/ui-audit/out (git-ignored); `npm run audit:ui` runs this and then compares against baseline.json.
// There are no default URLs on purpose: ports 3001-3005 on 127.0.0.1 belong to whoever else runs on this box. Pass the URLs of YOUR stack's apps
// (scripts/ui-audit/ci.sh shows the full set, the ports come from .env.stack).
for (const v of ['BUILDER_URL', 'OPS_URL', 'ADMIN_URL']) {
  if (!process.env[v]) throw new Error(`${v} is not set: point it at this stack's app (e.g. http://127.0.0.1:<base>01 builder, 02 ops, 05 admin)`);
}

export default defineConfig({
  testDir: __dirname,
  testMatch: 'audit.spec.ts',
  outputDir: path.join(__dirname, 'out/test-results'),
  workers: 1,
  retries: 0,
  timeout: 45 * 60_000,
  reporter: [['list']],
  // navigationTimeout: a goto that hangs fails with a Playwright message and the artifact in 2 min, not at the 60 min job timeout with nothing (wb#789)
  use: { locale: 'en-US', timezoneId: 'Asia/Kolkata', headless: true, navigationTimeout: 120_000 },
});
