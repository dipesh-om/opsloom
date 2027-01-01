import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseFixtureFile } from './fixture-files.ts';

const yaml = `key: site_code
rows:
  - site_code: S-1
    name: North Depot
  - site_code: S-2
    name: South Depot
`;
const csv = 'site_code,name\nS-1,North Depot\nS-2,South Depot\n';

describe('[testing] test-kit fixture files', () => {
  test('YAML and CSV give the same FixtureFile', () => {
    const a = parseFixtureFile('10-sites.yaml', yaml);
    const b = parseFixtureFile('10-sites.csv', csv);
    assert.deepEqual(a, b);
    assert.equal(a.table, 'sites');
    assert.equal(a.keyColumn, 'site_code');
    assert.deepEqual(a.rows[0], { key: 'S-1', values: { site_code: 'S-1', name: 'North Depot' } });
  });

  test('a $link to a later row is refused with its key', () => {
    const text = `key: wo_no
rows:
  - wo_no: WO-1
    site: { $link: sites/S-9 }
  - wo_no: WO-2
    site: { $link: work_orders/WO-3 }
  - wo_no: WO-3
`;
    assert.throws(() => parseFixtureFile('30-work_orders.yaml', text), (e: Error) => {
      assert.equal((e as { code?: string }).code, 'unknown_row');
      assert.match(e.message, /work_orders\/WO-3/);
      return true;
    });
  });

  test('a link to the same file above it, or to another table, is accepted', () => {
    const f = parseFixtureFile('30-work_orders.yaml', 'key: wo_no\nrows:\n  - wo_no: WO-1\n  - wo_no: WO-2\n    parent: { $link: work_orders/WO-1 }\n    site: { $link: sites/S-1 }\n');
    assert.equal(f.rows.length, 2);
  });

  test('a duplicate row key is refused', () => {
    assert.throws(() => parseFixtureFile('10-sites.csv', 'site_code,name\nS-1,a\nS-1,b\n'), (e: Error) => (e as { code?: string }).code === 'field_mismatch');
  });

  test('a file name without <nn>-<table> is refused', () => {
    assert.throws(() => parseFixtureFile('sites.yaml', yaml), (e: Error) => (e as { code?: string }).code === 'wb_failed');
  });

  test('self-link, nested link, unterminated quote and duplicate header are refused; BOM and blank cells are handled', () => {
    const code = (fn: () => unknown): string | undefined => { try { fn(); } catch (e) { return (e as { code?: string }).code; } return undefined; };
    assert.equal(code(() => parseFixtureFile('30-t.yaml', 'key: k\nrows:\n  - k: A\n    p: { $link: t/A }\n')), 'unknown_row');
    assert.equal(code(() => parseFixtureFile('30-t.yaml', 'key: k\nrows:\n  - k: A\n    p: [{ $link: u/B }]\n')), 'field_mismatch');
    assert.equal(code(() => parseFixtureFile('10-t.csv', 'k,v\nA,"x\n')), 'wb_failed');
    assert.equal(code(() => parseFixtureFile('10-t.csv', 'k,k\nA,B\n')), 'wb_failed');
    const f = parseFixtureFile('10-t.csv', '\uFEFFk,v,w\nA,,z\n');
    assert.deepEqual(f.rows[0]!.values, { k: 'A', w: 'z' });
  });
});
