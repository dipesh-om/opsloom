import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { browserEnv, defineKitConfig } from './config.ts';

describe('[testing] test-kit config', () => {
  const cfg = defineKitConfig({ testDir: '/tmp/x' });

  test('wires the kit global hooks and reporters, and turns screenshots off', () => {
    assert.match(String(cfg.globalSetup), /global-setup\.ts$/);
    assert.match(String(cfg.globalTeardown), /global-teardown\.ts$/);
    assert.equal(cfg.use?.screenshot, 'off');
    assert.equal(cfg.use?.trace, 'retain-on-failure');
    assert.equal(cfg.workers, 1);
  });

  test('uses only the kit reporters (no list, line or html)', () => {
    const names = (cfg.reporter as [string][]).map((r) => r[0]);
    assert.equal(names.length, 2);
    assert.ok(names.every((n) => /reporters[\\/](junit|summary)\.ts$/.test(n)));
  });

  test('the run key, runner password and API keys do not reach launched browsers', () => {
    const env = { PATH: '/bin', WB_TEST_RUN_KEY: 'wb_secret', WB_TEST_RUNNER_PASSWORD: 'pw', WB_API_KEY_DEV: 'wb_k', SOME_SERVICE_TOKEN: 't', WB_TEST_OPS_URL: 'http://127.0.0.1:1' };
    assert.deepEqual(browserEnv(env), { PATH: '/bin', WB_TEST_OPS_URL: 'http://127.0.0.1:1' });
    process.env.WB_TEST_RUN_KEY = 'wb_secret';
    try {
      const c = defineKitConfig({ testDir: '/tmp/x', projects: [{ name: 'p', use: { launchOptions: { env: { WB_TEST_RUN_KEY: 'wb_secret', A: '1' } } } }] });
      for (const e of [c.use?.launchOptions?.env, c.projects?.[0]?.use?.launchOptions?.env]) {
        assert.ok(e && !('WB_TEST_RUN_KEY' in e));
      }
      assert.equal(c.projects?.[0]?.use?.launchOptions?.env?.A, '1');
    } finally {
      delete process.env.WB_TEST_RUN_KEY;
    }
  });
});
