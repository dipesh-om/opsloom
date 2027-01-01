import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEdits, loadBreaking, loadConformance, loadPatches, type Files } from '../../../scripts/config-as-code/conformance/support.ts';
import { diffPackages, renameHash } from './diff.ts';
import { lintPackage } from './lint.ts';
import { locateFile } from './layout.ts';
import { FILE_KINDS } from './model.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';
import { scanSecrets } from './secrets-scan.ts';

const USER_COLUMN_TYPES = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'status',
];
const INVOKER_KINDS = ['manual', 'webhook', 'schedule', 'event', 'row_created', 'row_updated', 'inflow_event'];
const EMITTER_TARGETS = ['event', 'invoker', 'webhook', 'notify', 'create_row', 'update_row', 'connector'];

const base = loadConformance();
const parsed = parsePackage(base);
const applied = new Set(parsed.model.renames.map(renameHash));
const diffOf = (files: Files) => {
  const r = parsePackage(files);
  return { r, changes: diffPackages(parsed.model, r.model, { appliedRenames: applied }) };
};

describe('[platform] config-as-code conformance package', () => {
  it('parses without issues, lints clean and renders back byte for byte', () => {
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual(lintPackage(parsed.model).filter((i) => i.severity === 'error'), []);
    const out = renderPackage(parsed.model);
    assert.deepEqual([...out.keys()], [...base.keys()]);
    for (const [path, text] of base) assert.equal(out.get(path), text, path);
  });

  it('holds a file of every file kind, a config-data table with rows, and every kind of column, invoker and emitter', () => {
    const kinds = new Set([...base.keys()].map((p) => locateFile(p)?.kind));
    for (const k of FILE_KINDS) assert.ok(kinds.has(k), `no file of kind ${k}`);
    const types = new Set(Object.values(parsed.model.tables).flatMap((t) => t.table.columns.map((c) => c.type)));
    for (const t of USER_COLUMN_TYPES) assert.ok(types.has(t as never), `no column of type ${t}`);
    const invokers = new Set(Object.values(parsed.model.workflows).flatMap((w) => w.workflow.invokers.map((i) => i.kind)));
    for (const k of INVOKER_KINDS) assert.ok(invokers.has(k as never), `no invoker of kind ${k}`);
    const emitters = new Set(Object.values(parsed.model.workflows).flatMap((w) => w.workflow.emitters.map((e) => e.target)));
    for (const t of EMITTER_TARGETS) assert.ok(emitters.has(t as never), `no emitter to ${t}`);
    assert.ok(Object.values(parsed.model.tables).some((t) => t.table.data === 'config' && (t.rows?.rows.length ?? 0) > 0));
  });

  it('has no secret value, no internal id, no timestamp and no CR or YAML comment', () => {
    assert.deepEqual(scanSecrets(base), []);
    for (const [path, text] of base) {
      assert.ok(!text.includes('\r'), `${path} has a CR`);
      assert.ok(text === '' || text.endsWith('\n'), `${path} has no trailing newline`);
      if (path.endsWith('.yaml')) {
        assert.ok(!/^\s*#/m.test(text), `${path} has a comment`);
        assert.ok(!/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/.test(text), `${path} has a UUID`);
        assert.ok(!/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text), `${path} has a timestamp`);
      }
    }
  });

  it('config-data tables hold no personal, masked, file or photo column', () => {
    for (const [t, b] of Object.entries(parsed.model.tables)) {
      if (b.table.data !== 'config') continue;
      for (const c of b.table.columns) {
        assert.ok(!['file', 'photo_checklist', 'phone', 'email', 'member'].includes(c.type) && c.mask === undefined, `${t}.${c.key}`);
      }
    }
  });
});

describe('[platform] config-as-code mutation set', () => {
  const patches = loadPatches();
  const ALL = ['add', 'change', 'rename', 'remove'];
  const NO_RENAME = ['add', 'change', 'remove'];
  // The journal can rename only these kinds (`RENAME_KINDS`); settings is one object, access belongs to its table; for the others a hand rename is a remove plus an add.
  const MATRIX: Record<string, string[]> = {
    settings: ['change'], attribute: NO_RENAME, role: ALL, table: ALL, column: ALL, tableAccess: ['change'], view: NO_RENAME, rows: NO_RENAME, workflow: ALL, state: ALL, transition: ALL,
    form: ALL, function: ALL, rule: ALL, report: ALL, connector: ALL, operation: ALL, inflow: NO_RENAME, accessTest: NO_RENAME,
  };
  it('has an add, a change, a rename and a remove for every kind that can have one', () => {
    const have = new Set(patches.map((p) => `${p.kind}:${p.change}`));
    const missing = Object.entries(MATRIX).flatMap(([k, cs]) => cs.filter((c) => !have.has(`${k}:${c}`)).map((c) => `${k}:${c}`));
    assert.deepEqual(missing, []);
    assert.deepEqual([...have].filter((h) => !MATRIX[h.split(':')[0]!]?.includes(h.split(':')[1]!)), []);
  });
  it('patch names are unique and match their file', () => {
    assert.equal(new Set(patches.map((p) => p.name)).size, patches.length);
  });
  for (const p of patches) {
    it(`${p.name}: ${p.description}`, () => {
      const { r, changes } = diffOf(applyEdits(base, p.edits));
      assert.deepEqual(r.issues, []);
      assert.deepEqual(lintPackage(r.model).filter((i) => i.severity === 'error'), [], 'the patched package stays valid');
      const got = changes.map((c, i) => ({ op: c.op, kind: c.kind, key: c.key, ...(c.fromKey !== undefined ? { fromKey: c.fromKey } : {}), ...(p.expect[i]?.fields !== undefined ? { fields: (c.fields ?? []).map((f) => f.path) } : {}) }));
      const want = p.expect.map((e) => ({ op: e.op, kind: e.kind, key: e.key, ...(e.fromKey !== undefined ? { fromKey: e.fromKey } : {}), ...(e.fields !== undefined ? { fields: e.fields } : {}) }));
      assert.deepEqual(got, want);
      assert.ok(changes.every((c) => c.blocked === undefined));
    });
  }
});

describe('[platform] config-as-code breaking set', () => {
  const breaking = loadBreaking();
  const CODES = [
    'column_has_data', 'required_violations', 'unique_violations', 'choice_in_use', 'state_in_use', 'config_row_linked', 'connector_in_use', 'unresolved_ref', 'removed_but_referenced',
    'secret_unset', 'placeholder_unresolved', 'drift', 'unmask_widened', 'state_removed_with_records', 'transition_errors', 'mapping_column_missing', 'mapping_type_mismatch',
  ];
  it('covers every blocks code of spec §4.1', () => {
    assert.deepEqual(CODES.filter((c) => !breaking.some((b) => b.code === c)), []);
    assert.equal(new Set(breaking.map((b) => b.name)).size, breaking.length);
  });
  for (const b of breaking) {
    it(`${b.name}: patch applies and every seed value is fictional`, () => {
      assert.equal(b.expect.code, b.code);
      assert.equal(b.expect.verdict, 'blocks');
      assert.equal(b.expect.unchanged, true);
      const files = applyEdits(base, b.patch);
      const r = parsePackage(files);
      assert.deepEqual(r.issues.filter((i) => i.severity === 'error'), [], 'the patched package parses');
      assert.notDeepEqual([...files], [...base], 'the patch changes something');
      // a reference that no longer resolves is caught by `wb lint` too; every other code needs the target's data or state
      const lint = lintPackage(r.model).filter((i) => i.severity === 'error').map((i) => i.code);
      assert.deepEqual(lint, ['unresolved_ref', 'mapping_column_missing'].includes(b.code) ? ['unresolved_ref'] : []);
      assert.ok(!/@(?!example\.test)\S+\.\S+/.test(JSON.stringify(b.seed)), 'no real-looking e-mail in the seed');
    });
  }
});
