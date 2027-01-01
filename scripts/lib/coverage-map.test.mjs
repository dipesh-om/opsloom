import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check } from '../coverage-map.mjs';
import { buildMap, diffMaps, features, renderCoverageMd } from './coverage-map.mjs';
import { FEATURE_TAGS } from './catalog/tags.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const t = (kind, tag, file, fullTitle = 'x') => ({ kind, tag, file, fullTitle });

describe('[testing] coverage map', () => {
  test('every docs/reference/features file is a row', () => {
    const docs = fs.readdirSync(path.join(ROOT, 'docs/reference/features')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
    const feats = features(ROOT);
    assert.deepEqual(feats.map((f) => f.key), docs);
    for (const f of feats) assert.ok(FEATURE_TAGS.includes(f.tag), `${f.key} maps to a real tag`);
  });

  test('a non-tag feature counts tests by its match', () => {
    const scan = {
      tests: [t('server-int', 'security', 'a/mfa_x.int-spec.ts'), t('server-unit', 'security', 'a/other.spec.ts'), t('e2e', 'security', 'e/a.e2e.ts', '[security] MFA sign in')],
      files: [{ kind: 'pgtap', tag: 'security', file: 'db/tests/mfa.test.sql', plan: 4 }],
    };
    const [row] = buildMap(scan, [{ key: 'mfa', tag: 'security', match: ['mfa'] }]);
    assert.deepEqual([row.unit, row.int, row.pgtap, row.e2e], [0, 1, 4, 1]);
  });

  test('a feature with no e2e test is flagged', () => {
    const [a, b] = buildMap({ tests: [t('server-unit', 'rows', 'a'), t('e2e', 'tables', 'b')], files: [] }, [{ key: 'rows', tag: 'rows' }, { key: 'tables', tag: 'tables' }]);
    assert.equal(a.flagged, true);
    assert.equal(b.flagged, false);
  });

  test('output is byte-identical for the same scan', () => {
    const scan = { tests: [t('scripts', 'rows', 'a'), t('contract', 'rows', 'b')], files: [] };
    const f = [{ key: 'rows', tag: 'rows' }];
    assert.equal(renderCoverageMd(buildMap(scan, f)), renderCoverageMd(buildMap(structuredClone(scan), f)));
  });

  test('diff fails when a feature loses its last e2e test', () => {
    const row = (e2e) => ({ feature: 'rows', unit: 1, int: 0, pgtap: 0, e2e, flagged: e2e === 0 });
    assert.deepEqual(diffMaps([row(1)], [row(0)]).lostLastE2e, ['rows']);
    assert.deepEqual(diffMaps([row(2)], [row(1)]).lostLastE2e, []);
    assert.deepEqual(diffMaps([row(0)], [row(0)]).lostLastE2e, []);
  });

  test('check fails on a stale file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-'));
    try {
      fs.mkdirSync(path.join(dir, 'docs/reference/features'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'docs/testing'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs/reference/features/rows.md'), '# rows\n');
      fs.writeFileSync(path.join(dir, 'scripts/coverage-map.features.json'), '{}');
      fs.writeFileSync(path.join(dir, 'docs/testing/coverage.md'), 'old\n');
      assert.equal((await check(dir)).stale, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
