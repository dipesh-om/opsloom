import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { readKitSettings, runnerPassword } from './settings.ts';

const pkg = mkdtempSync(join(tmpdir(), 'kit-settings-'));
mkdirSync(join(pkg, 'environments'));
writeFileSync(join(pkg, 'environments', 'dev.yaml'), 'key: dev\nserver: http://127.0.0.1:55501\nworkspace: main\n');
after(() => rmSync(pkg, { recursive: true, force: true }));

const base = { WB_TEST_ENV: 'dev', WB_TEST_PKG_DIR: pkg, WB_TEST_OPS_URL: 'http://127.0.0.1:55502', WB_TEST_RUNNER_EMAIL: 'runner@example.test' };

describe('[testing] test-kit settings', () => {
  test('readKitSettings needs WB_TEST_OPS_URL and names the missing variable', () => {
    const { WB_TEST_OPS_URL: _omit, ...rest } = base;
    assert.throws(() => readKitSettings(rest), /WB_TEST_OPS_URL/);
  });

  test('serverUrl comes from the env file and WB_SERVER_<ENV> overrides it', () => {
    assert.equal(readKitSettings(base).serverUrl, 'http://127.0.0.1:55501');
    assert.equal(readKitSettings({ ...base, WB_SERVER_DEV: 'http://127.0.0.1:55999' }).serverUrl, 'http://127.0.0.1:55999');
  });

  test('allowedHosts, outDir defaults', () => {
    const s = readKitSettings({ ...base, WB_TEST_ALLOWED_HOSTS: 'qa.example.test, ops.example.test ,' });
    assert.deepEqual(s.allowedHosts, ['qa.example.test', 'ops.example.test']);
    assert.match(s.outDir, /\.test-results[\\/]kit$/);
  });

  test('the returned settings never contain the runner password', () => {
    const s = readKitSettings({ ...base, WB_TEST_RUNNER_PASSWORD: 'not-a-real-password-1' });
    assert.ok(!JSON.stringify(s).includes('not-a-real-password-1'));
    assert.equal(runnerPassword({ WB_TEST_RUNNER_PASSWORD: 'not-a-real-password-1' }), 'not-a-real-password-1');
    assert.throws(() => runnerPassword({}), /WB_TEST_RUNNER_PASSWORD/);
  });

  test('rejects traversal in the env name and credentials in urls', () => {
    assert.throws(() => readKitSettings({ ...base, WB_TEST_ENV: '../x' }), /WB_TEST_ENV/);
    assert.throws(() => readKitSettings({ ...base, WB_TEST_OPS_URL: 'http://u:p@127.0.0.1:1' }), /must not contain credentials/);
    assert.equal(readKitSettings({ ...base, WB_TEST_ENV: 'DEV' }).env, 'dev');
  });
});
