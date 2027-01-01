import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import type { FreshWorkspace } from './env.ts';
import { bindWbKey, resolveWbBin, runWb } from './wb.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'kit-wb-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const fresh = (): FreshWorkspace => {
  const f: FreshWorkspace = { workspace: { slug: 's', id: 'i', key: 's' }, env: 'kit_aaaaaaaa', pkgCopy: dir, serverUrl: 'http://127.0.0.1:9', planId: '', deploymentId: '' };
  bindWbKey(f, 'wb_fake.key.value');
  return f;
};

describe('[testing] test-kit wb', () => {
  test('runWb adds --json and --dir and returns the exit code', async () => {
    process.env.WB_BIN = join(here, '__test__', 'fake-wb.mjs');
    const r = await runWb(fresh(), ['lint', '--env', 'kit_aaaaaaaa']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.json, { ok: true });
  });

  test('a non-zero wb exit becomes wb_failed with the command name only', async () => {
    process.env.WB_BIN = join(here, '__test__', 'fake-wb.mjs');
    await assert.rejects(runWb(fresh(), ['explode', '--env', 'kit_aaaaaaaa']), (e: Error) => {
      assert.equal((e as { code?: string }).code, 'wb_failed');
      assert.equal(e.message, 'wb_failed command=explode exit=1');
      assert.ok(!e.message.includes('Asha'));
      return true;
    });
  });

  test('resolveWbBin: WB_BIN, else node on the CLI', () => {
    assert.deepEqual(resolveWbBin({ WB_BIN: '/x/wb' }), ['/x/wb']);
    const d = resolveWbBin({});
    assert.equal(d[0], process.execPath);
    assert.match(d[1]!, /packages[\\/]cli[\\/]bin[\\/]wb\.mjs$/);
  });
});
