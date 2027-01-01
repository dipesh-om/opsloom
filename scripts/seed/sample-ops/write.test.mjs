import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMPORT_VERSION, SCALES, generateRows } from './rows.mjs';
import { writeLines } from './write.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'sample-ops-'));

describe('[platform] sample-ops writeLines', () => {
  test('IMPORT_VERSION names the generator version', () => {
    assert.equal(IMPORT_VERSION, 'sample-ops-1');
  });

  test('writes one jsonl per table in link order, with counts and a stable sha256', async () => {
    const a = await writeLines(tmp(), generateRows({ scale: 't1' }));
    const dir = tmp();
    const b = await writeLines(dir, generateRows({ scale: 't1' }));
    assert.equal(a.sha256, b.sha256);
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.equal(b.lines, 202);
    assert.deepEqual(b.files, Object.fromEntries(Object.entries(SCALES.t1)));
    assert.deepEqual(readdirSync(dir).sort(), Object.keys(SCALES.t1).map((t) => `${t}.jsonl`).sort());
    const sites = readFileSync(join(dir, 'sites.jsonl'), 'utf8').trimEnd().split('\n');
    assert.equal(sites.length, 12);
    assert.equal(JSON.parse(sites[0]).table, 'sites');
  });

  test('another seed gives another sha256', async () => {
    const a = await writeLines(tmp(), generateRows({ scale: 't1' }));
    const c = await writeLines(tmp(), generateRows({ scale: 't1', seed: 7 }));
    assert.notEqual(a.sha256, c.sha256);
  });
});
