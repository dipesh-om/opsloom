import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const live = (text) => text.split('\n').filter((l) => !l.trim().startsWith('#') && !l.trim().startsWith('//'));

describe('[security] server and framework version headers are off (PQ-HDR-1)', () => {
  test('the nginx snippet sets server_tokens off', () => {
    assert.ok(live(read('ops/nginx/hide-versions.conf')).some((l) => /^\s*server_tokens\s+off\s*;\s*$/.test(l)));
  });

  for (const app of ['admin', 'builder', 'ops']) {
    test(`apps/${app}/next.config.ts sets poweredByHeader: false`, () => {
      const lines = live(read(`apps/${app}/next.config.ts`));
      assert.ok(lines.some((l) => /^\s*poweredByHeader:\s*false,?\s*$/.test(l)));
      assert.ok(!lines.some((l) => /poweredByHeader:\s*true/.test(l)));
    });
  }
});
