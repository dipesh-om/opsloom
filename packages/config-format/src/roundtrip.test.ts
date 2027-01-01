import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { loadFixture } from './__fixtures__/load.ts';
import { parseYaml } from './canonical.ts';
import { locateFile, pathFor } from './layout.ts';
import { FILE_KINDS } from './model.ts';
import type { PackageFiles } from './model.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';

describe('[platform] package round trip', () => {
  it('renderPackage(parsePackage(fixtureFiles).model) equals fixtureFiles byte for byte', () => {
    const fixture = loadFixture();
    const { model, issues } = parsePackage(fixture);
    assert.deepEqual(issues, []);
    const out = renderPackage(model);
    assert.deepEqual([...out.keys()], [...fixture.keys()]);
    for (const [path, text] of fixture) assert.equal(out.get(path), text, path);
  });

  it('a transition with a for_each (inner fire with { id } and input) renders to YAML and reads back unchanged', () => {
    const { model } = parsePackage(loadFixture());
    const loop = {
      key: 'flag_each', kind: 'for_each' as const, table: '', over: 'transforms.plan.items', as: 'item', max: 50, onItemFailure: 'skip' as const,
      effect: { key: 'flag', kind: 'fire_transition' as const, table: 'fee_schemes', target: { id: '{{item.id}}' }, transitionKey: 'flag', input: { note: '{{item.note}}' } },
    };
    model.workflows.car_handover!.transitions.close!.commitEffects = [loop];
    const files = renderPackage(model);
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    assert.deepEqual(again.model.workflows.car_handover!.transitions.close!.commitEffects, [loop]);
    assert.deepEqual([...renderPackage(again.model)], [...files]);
  });

  it('the fixture holds at least one file of every file kind', () => {
    const kinds = new Set([...loadFixture().keys()].map((p) => locateFile(p)?.kind));
    for (const k of FILE_KINDS) assert.ok(kinds.has(k), `no fixture file of kind ${k}`);
  });

  it('locateFile and pathFor are inverse for every fixture path', () => {
    for (const path of loadFixture().keys()) {
      const loc = locateFile(path);
      assert.ok(loc, path);
      assert.equal(pathFor(loc.kind, ...loc.keys), path);
    }
  });

  it('rendering twice gives the same files (a pull with nothing changed is a zero diff)', () => {
    const { model } = parsePackage(loadFixture());
    assert.deepEqual([...renderPackage(model)], [...renderPackage(parsePackage(renderPackage(model)).model)]);
  });

  it('a config table over 200 rows is written as rows.csv and reads back equal', () => {
    const { model } = parsePackage(loadFixture());
    const bundle = model.tables.fee_schemes!;
    const rows = Array.from({ length: 205 }, (_, i) => ({ scheme: `slab_${String(205 - i).padStart(3, '0')}`, daily_fee: 100 + i, active: i % 2 === 0, note: i % 5 === 0 ? 'a, "quoted"\nline' : null }));
    bundle.table.columns = [
      { key: 'scheme', label: 'Scheme', type: 'text', position: 1 },
      { key: 'daily_fee', label: 'Daily fee', type: 'number', position: 2 },
      { key: 'active', label: 'Active', type: 'checkbox', position: 3 },
      { key: 'note', label: 'Note', type: 'long_text', position: 4 },
    ];
    bundle.rows = { rows };
    const files: PackageFiles = renderPackage(model);
    assert.ok(files.has('tables/fee_schemes/rows.csv'));
    assert.ok(!files.has('tables/fee_schemes/rows.yaml'));
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    const sorted = [...rows].sort((a, b) => (a.scheme < b.scheme ? -1 : 1));
    assert.deepEqual(again.model.tables.fee_schemes!.rows!.rows, sorted);
    assert.deepEqual([...renderPackage(again.model)], [...files]);
  });

  it('bulkCapable round trips on a transition: written only when true, read back true, absent reads as not set', () => {
    const { model } = parsePackage(loadFixture());
    const wf = Object.values(model.workflows)[0]!;
    const t = Object.values(wf.transitions)[0]!;
    assert.ok(!t.bulkCapable);
    const plain = renderPackage(model);
    t.bulkCapable = true;
    const files = renderPackage(model);
    const path = [...files.keys()].find((k) => files.get(k) !== plain.get(k));
    assert.ok(path && /bulkCapable: true/.test(files.get(path)!), 'the transition file names bulkCapable');
    assert.ok(![...plain.values()].some((v) => v.includes('bulkCapable')), 'a transition that is not bulk-capable does not write the key');
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    assert.equal(Object.values(Object.values(again.model.workflows)[0]!.transitions)[0]!.bulkCapable, true);
    assert.deepEqual([...renderPackage(again.model)], [...files]);
  });

  it('optional round trips on a transition: written only when true, read back true, absent reads as not set', () => {
    const { model } = parsePackage(loadFixture());
    const wf = Object.values(model.workflows)[0]!;
    const t = Object.values(wf.transitions)[0]!;
    assert.ok(!t.optional);
    const plain = renderPackage(model);
    t.optional = true;
    const files = renderPackage(model);
    const path = [...files.keys()].find((k) => files.get(k) !== plain.get(k));
    assert.ok(path && /optional: true/.test(files.get(path)!), 'the transition file names optional');
    assert.ok(![...plain.values()].some((v) => /^\s*optional:/m.test(v)), 'a transition that is not optional does not write the key');
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    assert.equal(Object.values(Object.values(again.model.workflows)[0]!.transitions)[0]!.optional, true);
    assert.deepEqual([...renderPackage(again.model)], [...files]);
  });

  it('a code_sequence column with options.pattern validates, round-trips, and the committed JSON schema lists the pattern (MIG1-T6)', () => {
    const { model } = parsePackage(loadFixture());
    const bundle = model.tables.fee_schemes!;
    bundle.table.columns = [
      ...bundle.table.columns,
      { key: 'ticket_code', label: 'Ticket code', type: 'code_sequence', position: 40, options: { pattern: 'AAAA0000' } },
    ];
    const files: PackageFiles = renderPackage(model);
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    const col = again.model.tables.fee_schemes!.table.columns.find((c) => c.key === 'ticket_code')!;
    assert.equal(col.type, 'code_sequence');
    assert.deepEqual(col.options, { pattern: 'AAAA0000' });
    assert.deepEqual([...renderPackage(again.model)], [...files]);
    // an unsupported pattern is refused at parse time
    bundle.table.columns[bundle.table.columns.length - 1]!.options = { pattern: 'BBBB0000' } as never;
    assert.notDeepEqual(parsePackage(renderPackage(model)).issues, []);
    // the committed JSON schema (npm run schemas) knows the option
    const json = readFileSync(new URL('../schemas/table.schema.json', import.meta.url), 'utf8');
    assert.ok(json.includes('"pattern"') && json.includes('"AAAA0000"'));
  });

  it('a ledger_post effect with a kind survives render and parse (PAY-GAP-5)', () => {
    const { model } = parsePackage(loadFixture());
    const ledger = { kind: 'down_payment' as const, lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust', bucket: 'down_payment', amount: '500' }] };
    model.workflows.car_handover!.transitions.close!.commitEffects = [{ key: 'dp', kind: 'ledger_post', table: '', ledger }];
    const files = renderPackage(model);
    const again = parsePackage(files);
    assert.deepEqual(again.issues, []);
    assert.deepEqual((again.model.workflows.car_handover!.transitions.close!.commitEffects[0] as { ledger: unknown }).ledger, ledger);
    assert.deepEqual([...renderPackage(again.model)], [...files]);
  });

  it('canonical output has no comments, one trailing LF and no CR', () => {
    for (const [path, text] of renderPackage(parsePackage(loadFixture()).model)) {
      if (path.endsWith('.js')) continue;
      assert.ok(!text.includes('\r'), path);
      assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), path);
      assert.equal(parseYaml(text, path).issues.length, path.endsWith('.csv') ? 1 : 0, path);
    }
  });
});
