import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { fullOnlyFiles } from './support/tier-tags';
import { envUrl } from './support/urls';

// End-to-end suites: scripts/e2e/tests/<tag>/<slug>.e2e.ts, each `test.describe('[<tag>] …')` (02-interfaces §9).
// Needs the seeded stack and the running apps + server (`npm run dev`); run with `npm run test:e2e`.
// There are no default URLs on purpose: ports 3001-3005 on 127.0.0.1 belong to whoever else runs on this box. Export the URLs of YOUR stack
// (BUILDER_URL, OPS_URL, PLATFORM_URL; ADMIN_URL only for the admin specs); a missing one stops the run here.
envUrl('BUILDER_URL');
envUrl('OPS_URL');
envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL'); // e2e set-up calls (support/api.ts)

const root = path.resolve(__dirname, '../..');
// A T1 run selects only @core (--grep), but Playwright still loads every spec file: leave out the files that hold nothing but @full describes.
// E2E_ALL_ON_T1=1 (test:e2e:full:core) runs every test on the T1 stack, so no file is left out.
const t1Skip = process.env.E2E_TIER === 't1' && process.env.E2E_ALL_ON_T1 !== '1' ? fullOnlyFiles(__dirname) : [];
// tests/testing/ is the test-kit's own spec: ESM (import.meta) with its own settings, so this CommonJS runner cannot load it, and one load error stops the whole run.
// A project's testIgnore replaces the top-level one, hence the shared list.
const skip = ['testing/**', ...t1Skip];

export default defineConfig({
  testDir: path.join(__dirname, 'tests'),
  testMatch: '**/*.e2e.ts',
  outputDir: path.join(root, '.test-results/e2e-artifacts'),
  fullyParallel: false,
  workers: 1,
  globalSetup: path.join(__dirname, 'support/global-setup.ts'),
  globalTeardown: path.join(__dirname, 'support/global-teardown.ts'),
  retries: 0,
  // A hung shard (a stuck page or hook that no per-test timeout covers) ended only at the job's 40 min wall. With E2E_GLOBAL_TIMEOUT_MS set (CI) Playwright
  // stops the run itself and reports the tests that were running as interrupted, so the log names the culprit. 0 = no limit (local runs).
  globalTimeout: Number(process.env.E2E_GLOBAL_TIMEOUT_MS) || 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  // stall-reporter ends a run that has made no progress for E2E_STALL_MS (default 5 min) and names the test it stopped in.
  reporter: [['list'], [path.join(__dirname, 'support/stall-reporter.ts')], ['junit', { outputFile: path.join(root, '.test-results/e2e.xml') }]],
  use: {
    baseURL: process.env.OPS_URL,
    // Dates must not shift by a day in a non-UTC browser (Track I review focus 5); ops-ui specs assert en-US formats.
    locale: 'en-US',
    timezoneId: 'Asia/Kolkata',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Builder suites live under tests/builder-ui/; platform console suites under tests/platform-admin/ (admin app); everything else runs against the ops app.
  // Tier tags are not projects: `test:e2e:core` adds `--grep @core` on a T1 stack, `test:e2e:full` runs every test on a T2 stack, `test:e2e:full:core` every test on a T1 core stack.
  projects: [
    { name: 'builder', testMatch: 'builder-ui/**/*.e2e.ts', testIgnore: skip, use: { ...devices['Desktop Chrome'], baseURL: process.env.BUILDER_URL } },
    { name: 'ops', testIgnore: ['builder-ui/**', 'platform-admin/**', ...skip], use: { ...devices['Desktop Chrome'], baseURL: process.env.OPS_URL } },
    { name: 'admin', testMatch: 'platform-admin/**/*.e2e.ts', testIgnore: skip, use: { ...devices['Desktop Chrome'], baseURL: process.env.ADMIN_URL } },
  ],
});
