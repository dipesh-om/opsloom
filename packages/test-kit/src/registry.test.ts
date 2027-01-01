import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { newRunId, readRun, workspaceName, writeRun } from './registry.ts';

const dir = mkdtempSync(join(tmpdir(), 'kit-registry-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('[testing] test-kit registry', () => {
  test('run.json is written 0600 and round-trips', () => {
    const r = { runId: newRunId(), workspaces: [{ slug: 'wbtest-1-a', key: 'main', id: 'w1', env: 'dev', createdAt: '2026-10-21T00:00:00Z' }], users: [], rows: { 'work_orders/wo-1': 'r1' } };
    writeRun(join(dir, 'nested'), r);
    assert.equal(statSync(join(dir, 'nested', 'run.json')).mode & 0o777, 0o600);
    assert.deepEqual(readRun(join(dir, 'nested')), r);
  });

  test('workspaceName matches ^wbtest-\\d{9,11}-[0-9a-f]{8}$', () => {
    assert.match(workspaceName(newRunId()), /^wbtest-\d{9,11}-[0-9a-f]{8}$/);
    assert.equal(workspaceName('0123abcd', 1_700_000_000_500), 'wbtest-1700000000-0123abcd');
  });

  test('a missing registry is a coded error with no path text', () => {
    assert.throws(() => readRun(join(dir, 'none')), (e: Error) => (e as { code?: string }).code === 'wb_failed');
  });

  test('an existing 0644 run.json ends 0600; extra fields are not written; bad shape is refused', () => {
    const d = join(dir, 'over');
    mkdirSync(d);
    writeFileSync(join(d, 'run.json'), '{}', { mode: 0o644 });
    writeRun(d, { runId: 'aaaaaaaa', workspaces: [], users: [{ role: 'r', email: 'e@example.test', userId: 'u', workspace: 'w', password: 'x' } as never], rows: {} });
    assert.equal(statSync(join(d, 'run.json')).mode & 0o777, 0o600);
    assert.ok(!readFileSync(join(d, 'run.json'), 'utf8').includes('password'));
    writeFileSync(join(d, 'run.json'), '{"runId":"a"}');
    assert.throws(() => readRun(d), (e: Error) => (e as { code?: string }).code === 'wb_failed');
  });
});
