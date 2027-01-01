import { fileURLToPath } from 'node:url';
import { defineConfig, devices, type PlaywrightTestConfig, type PlaywrightTestOptions, type PlaywrightWorkerOptions, type Project } from '@playwright/test';
import { outDirOf } from './settings.ts';

export { devices };

export interface KitConfigInput {
  testDir: string;
  fixturesDir?: string;
  projects?: Project[];
  timeoutMs?: number;
}

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

// the run key, the runner password, API keys, and any variable named like a secret
const SECRET_ENV = /^(WB_TEST_RUN_KEY|WB_TEST_RUNNER_PASSWORD|WB_API_KEY_.*)$|(KEY|PASSWORD|TOKEN|SECRET)(_[A-Z0-9]+)?$/i;

/** The environment a launched browser gets: this process's, without the run key, the runner password or any API key. */
export function browserEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !SECRET_ENV.test(e[0])));
}

export function defineKitConfig(o: KitConfigInput): PlaywrightTestConfig {
  if (o.fixturesDir) process.env.WB_TEST_FIXTURES_DIR ??= o.fixturesDir;
  return defineConfig({
    testDir: o.testDir,
    testMatch: '**/*.e2e.ts',
    timeout: o.timeoutMs ?? 60_000,
    workers: 1,
    fullyParallel: false,
    globalSetup: here('./global-setup.ts'),
    globalTeardown: here('./global-teardown.ts'),
    outputDir: `${outDirOf()}/pw`,
    // the kit's reporters only: no list/line/html, so no raw error text reaches stdout
    reporter: [[here('./reporters/junit.ts')], [here('./reporters/summary.ts')]],
    use: {
      baseURL: process.env.WB_TEST_OPS_URL,
      trace: 'retain-on-failure',
      screenshot: 'off',
      launchOptions: { env: browserEnv() },
    },
    projects: (o.projects ?? [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]).map(scrubLaunchEnv),
  });
}

/** A project's own launch env (if any) is scrubbed too, so no project can hand the key to a browser. */
function scrubLaunchEnv(p: Project): Project {
  const use: Partial<PlaywrightTestOptions & PlaywrightWorkerOptions> = p.use ?? {};
  const launch = use.launchOptions ?? {};
  return { ...p, use: { ...use, launchOptions: { ...launch, env: browserEnv(launch.env ?? process.env) } } };
}
