import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildRefGraph, lintPackage, objectId, parsePackage, parseYaml } from '@wb/config-format';
import type { ObjectKind } from '@wb/config-format';
import { loadFixture } from '../../config-format/src/__fixtures__/load.ts';
import { applyPackageChanges, readPackageDir } from './fs-package.ts';
import type { Io } from './io.ts';
import { run } from './main.ts';

// The shared fixture with its names swapped for a fictional fleet workspace, so the tests read like the brief: vehicles.puc, car_drop.pending_receive.
const SWAPS: [string, string][] = [['car_handovers', 'vehicles'], ['reg_no', 'puc'], ['car_handover', 'car_drop']];
const swap = (s: string): string => SWAPS.reduce((acc, [a, b]) => acc.split(a).join(b), s);

let tmp: string;
let dir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-rename-'));
  dir = join(tmp, 'pkg');
  for (const [p, t] of loadFixture()) {
    const target = join(dir, swap(p));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, swap(t));
  }
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

interface Run { code: number; out: string; err: string }
async function wb(argv: string[]): Promise<Run> {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin: Readable.from([]),
    env: {},
    cwd: tmp,
    home: join(tmp, 'home'),
    platform: 'linux',
    keychain: false,
  };
  return { code: await run(argv, io), out, err };
}

const rename = (kind: string, from: string, to: string, extra: string[] = []): Promise<Run> => wb(['rename', kind, from, to, '--dir', dir, ...extra]);
const snapshot = (): Map<string, string> => readPackageDir(dir);
const graph = (files: Map<string, string>) => buildRefGraph(parsePackage(files).model);
const refsTo = (files: Map<string, string>, id: string): number => graph(files).edges.filter((e) => e.to === id).length;
const journal = (files: Map<string, string>): { kind: string; from: string; to: string }[] =>
  (parseYaml(files.get('workspace/renames.yaml') ?? 'renames: []\n', 'renames').value as { renames: { kind: string; from: string; to: string }[] }).renames;

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb rename', () => {
  it('wb rename column vehicles.puc vehicles.puc_expiry rewrites every reference, appends the journal entry, and wb lint is clean', async () => {
    const before = snapshot();
    const refs = refsTo(before, 'column:vehicles.puc');
    assert.ok(refs >= 6, 'the fixture references the column from many files');
    const r = await rename('column', 'vehicles.puc', 'vehicles.puc_expiry');
    assert.equal(r.code, 0, r.err);
    const after = snapshot();
    assert.equal(refsTo(after, 'column:vehicles.puc'), 0);
    assert.equal(refsTo(after, 'column:vehicles.puc_expiry'), refs);
    assert.ok(graph(after).nodes.has('column:vehicles.puc_expiry'));
    assert.ok(!graph(after).nodes.has('column:vehicles.puc'));
    // the journal keeps the entries it had, in order, and the new one is last
    assert.deepEqual(journal(after), [...journal(before), { kind: 'column', from: 'vehicles.puc', to: 'vehicles.puc_expiry' }]);
    // files that do not mention the column are untouched
    assert.equal(after.get('forms/receive_form.yaml'), before.get('forms/receive_form.yaml'));
    assert.equal(after.get('wb.yaml'), before.get('wb.yaml'));
    const l = await wb(['lint', '--dir', dir, '--strict']);
    assert.equal(l.code, 0, l.out);
    assert.match(l.out, /no findings/);
  });

  it('refuses a target that exists: exit 1, no file changed', async () => {
    const before = snapshot();
    const r = await rename('column', 'vehicles.status', 'vehicles.days_late');
    assert.equal(r.code, 1);
    assert.deepEqual(snapshot(), before);
    const t = await rename('table', 'vehicles', 'fee_schemes');
    assert.equal(t.code, 1);
    assert.deepEqual(snapshot(), before);
  });

  it('refuses a source that does not exist, a system column, and a malformed key, without echoing the arguments', async () => {
    const before = snapshot();
    for (const [kind, from, to] of [
      ['column', 'vehicles.nope_column', 'vehicles.other'],
      ['column', 'vehicles.created_by', 'vehicles.made_by'],
      ['column', 'vehicles.puc', 'vehicles.Bad Key!'],
      ['column', 'vehicles.puc', 'other_table.puc'],
      ['role', 'admin', 'boss'],
      ['table', 'no_such_table', 'x'],
    ] as const) {
      const r = await rename(kind, from, to);
      assert.equal(r.code, 1, `${kind} refused`);
      assert.ok(!r.err.includes('Bad Key') && !r.err.includes('nope_column') && !r.out.includes('nope_column'), 'the argument text is not echoed');
    }
    assert.deepEqual(snapshot(), before);
  });

  it('an unknown flag exits 1 before any IO, and a wrong argument count exits 1', async () => {
    const missing = join(tmp, 'does-not-exist');
    const r = await wb(['rename', 'column', 'vehicles.puc', 'vehicles.x', '--dir', missing, '--bogus']);
    assert.equal(r.code, 1);
    assert.match(r.err, /unknown option/);
    assert.equal(existsSync(missing), false);
    const before = snapshot();
    assert.equal((await wb(['rename', 'column', 'vehicles.puc', '--dir', dir])).code, 1);
    assert.equal((await wb(['rename', 'column', 'a', 'b', 'c', '--dir', dir])).code, 1);
    assert.equal((await wb(['rename', 'column', 'vehicles.puc', 'vehicles.x', '--dir', dir, '--env', 'dev'])).code, 1);
    assert.equal((await wb(['rename', 'widget', 'a', 'b', '--dir', dir])).code, 1);
    assert.deepEqual(snapshot(), before);
  });

  it('creates workspace/renames.yaml when absent and appends in call order, never sorting', async () => {
    rmSync(join(dir, 'workspace', 'renames.yaml'));
    expectOk(await rename('role', 'hub_manager', 'zz_lead'));
    expectOk(await rename('form', 'receive_form', 'aa_form'));
    assert.deepEqual(journal(snapshot()), [
      { kind: 'role', from: 'hub_manager', to: 'zz_lead' },
      { kind: 'form', from: 'receive_form', to: 'aa_form' },
    ]);
  });

  it('--json reports the rename without a value from the package', async () => {
    const r = await rename('column', 'vehicles.puc', 'vehicles.puc_expiry', ['--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(r.out) as Record<string, unknown>;
    assert.equal(body.command, 'rename');
    assert.equal(body.kind, 'column');
  });

  it('rewrites the local-only environment file (mocks name the operation)', async () => {
    expectOk(await rename('operation', 'crm.search_lead', 'crm.find_lead'));
    const after = snapshot();
    assert.match(after.get('environments/dev.yaml')!, /operation: crm\.find_lead/);
    assert.ok(!after.has('connectors/crm/operations/search_lead.yaml'));
    assert.ok(after.has('connectors/crm/operations/find_lead.yaml'));
  });

  it('refuses to write through a symbolic link at the destination, changing nothing', async () => {
    const outside = join(tmp, 'outside.yaml');
    writeFileSync(outside, 'untouched\n');
    symlinkSync(outside, join(dir, 'forms', 'drop_form.yaml'));
    const before = snapshot();
    const r = await rename('form', 'receive_form', 'drop_form');
    assert.equal(r.code, 1);
    assert.equal(readFileSync(outside, 'utf8'), 'untouched\n');
    assert.deepEqual(snapshot(), before);
  });

  // [kind, from, to, id of the object before, id after, the file (or folder) the object lives in before and after]
  const KINDS: [string, string, string, ObjectKind, string, string][] = [
    ['table', 'vehicles', 'fleet', 'table', 'tables/vehicles/table.yaml', 'tables/fleet/table.yaml'],
    ['column', 'vehicles.puc', 'vehicles.puc_expiry', 'column', 'tables/vehicles/table.yaml', 'tables/vehicles/table.yaml'],
    ['workflow', 'car_drop', 'car_run', 'workflow', 'workflows/car_drop/workflow.yaml', 'workflows/car_run/workflow.yaml'],
    ['state', 'car_drop.pending_receive', 'car_drop.pending_drop', 'state', 'workflows/car_drop/workflow.yaml', 'workflows/car_drop/workflow.yaml'],
    ['transition', 'car_drop.receive', 'car_drop.accept', 'transition', 'workflows/car_drop/transitions/receive.yaml', 'workflows/car_drop/transitions/accept.yaml'],
    ['role', 'hub_manager', 'hub_lead', 'role', 'workspace/roles/hub_manager.yaml', 'workspace/roles/hub_lead.yaml'],
    ['form', 'receive_form', 'drop_form', 'form', 'forms/receive_form.yaml', 'forms/drop_form.yaml'],
    ['function', 'odo_check', 'odo_verify', 'function', 'functions/odo_check/function.yaml', 'functions/odo_verify/function.yaml'],
    ['rule', 'late_fee', 'late_charge', 'rule', 'rules/late_fee/rule.yaml', 'rules/late_charge/rule.yaml'],
    ['report', 'handovers_by_hub', 'drops_by_hub', 'report', 'reports/handovers_by_hub.yaml', 'reports/drops_by_hub.yaml'],
    ['connector', 'crm', 'leads_crm', 'connector', 'connectors/crm/connector.yaml', 'connectors/leads_crm/connector.yaml'],
    ['operation', 'crm.search_lead', 'crm.find_lead', 'operation', 'connectors/crm/operations/search_lead.yaml', 'connectors/crm/operations/find_lead.yaml'],
  ];
  for (const [kind, from, to, idKind, fileBefore, fileAfter] of KINDS) {
    it(`renames a ${kind}: references follow, the object moves, the journal grows, lint is clean`, async () => {
      const before = snapshot();
      const refs = refsTo(before, objectId(idKind, from));
      const r = await rename(kind, from, to);
      assert.equal(r.code, 0, r.err);
      const after = snapshot();
      const g = graph(after);
      assert.ok(g.nodes.has(objectId(idKind, to)), 'the new object exists');
      assert.ok(!g.nodes.has(objectId(idKind, from)), 'the old object is gone');
      assert.equal(refsTo(after, objectId(idKind, from)), 0, 'no reference to the old key is left');
      assert.equal(refsTo(after, objectId(idKind, to)), refs, 'every reference moved');
      assert.ok(before.has(fileBefore) && after.has(fileAfter));
      if (fileBefore !== fileAfter) assert.ok(!after.has(fileBefore), 'the old file is deleted');
      assert.deepEqual(journal(after).at(-1), { kind, from, to });
      assert.equal(journal(after).length, journal(before).length + 1);
      const parsed = parsePackage(after);
      assert.deepEqual(parsed.issues.filter((i) => i.severity === 'error'), []);
      assert.deepEqual(lintPackage(parsed.model).filter((i) => i.severity === 'error'), []);
      const l = await wb(['lint', '--dir', dir]);
      assert.equal(l.code, 0, l.out);
    });
  }

  it('refuses the keys the server refuses, with exit 1 and no file changed', async () => {
    const before = snapshot();
    for (const bad of ['Plate', 'id', 'ctid', 'xmin', 'select', `a${'b'.repeat(69)}`]) {
      const r = await rename('column', 'vehicles.puc', `vehicles.${bad}`);
      assert.equal(r.code, 1, 'column key refused');
      assert.ok(!r.err.includes(bad) && !r.out.includes(bad), 'the argument text is not echoed');
    }
    assert.equal((await rename('table', 'vehicles', 'Vehicles2')).code, 1);
    assert.equal((await rename('form', 'receive_form', 'Receive')).code, 1);
    assert.deepEqual(snapshot(), before);
  });

  it('refuses a rename that only changes the case of a file path (a case-insensitive disk would delete the file it just wrote)', async () => {
    const before = snapshot();
    const r = await rename('workflow', 'car_drop', 'Car_drop');
    assert.equal(r.code, 1);
    assert.match(r.err, /case/);
    assert.deepEqual(snapshot(), before);
    // the function itself, without the CLI, holds the same line
    assert.throws(() => applyPackageChanges(dir, new Map([['forms/Receive_form.yaml', 'x']]), ['forms/receive_form.yaml']), /case/);
    assert.deepEqual(snapshot(), before);
  });

  it('a column rename leaves no text mention of the old key in the package (oracle: a text search of the files, not the reference graph)', async () => {
    const before = snapshot();
    assert.ok([...before].some(([, t]) => /\{\{row\.puc\}\}/.test(t)), 'the fixture has a {{row.puc}} template');
    expectOk(await rename('column', 'vehicles.puc', 'vehicles.puc_expiry'));
    const left = [...snapshot()].filter(([path, t]) => path !== 'workspace/renames.yaml' && /\bpuc\b/.test(t)).map(([path]) => path);
    assert.deepEqual(left, []);
  });

  it('a column rename follows a link_filter over the renamed table in a form of another table, and leaves a binding on another table alone', async () => {
    const path = join(dir, 'forms', 'receive_form.yaml');
    const text = readFileSync(path, 'utf8').replace('      - column: notes\n        key: notes\n', "      - column: notes\n        key: notes\n        rules:\n          table: vehicles\n          link_filter:\n            '==':\n              - var: puc\n              - var: form.puc\n");
    assert.match(text, /link_filter/);
    writeFileSync(path, text.replace(/^table: .*$/m, 'table: fee_schemes'));
    expectOk(await rename('column', 'vehicles.puc', 'vehicles.puc_expiry'));
    const after = readFileSync(path, 'utf8');
    assert.match(after, /- var: puc_expiry\n\s+- var: form\.puc\b/);
  });

  it('a state rename leaves no text mention of the old state key outside the journal', async () => {
    expectOk(await rename('state', 'car_drop.pending_receive', 'car_drop.waiting'));
    const left = [...snapshot()].filter(([path, t]) => path !== 'workspace/renames.yaml' && /\bpending_receive\b/.test(t)).map(([path]) => path);
    assert.deepEqual(left, []);
  });
  it('a column rename follows prefill and visible_if of a form of the table, and refuses a status column', async () => {
    const path = join(dir, 'forms', 'receive_form.yaml');
    const text = readFileSync(path, 'utf8')
      .replace('        key: odometer_out\n', "        key: odometer_out\n        rules:\n          expression:\n            '*':\n              - var: row.puc\n              - 2\n          text: Valid {{row.puc}}\n          path: row.puc\n          inputs:\n            n: '{{row.puc}}'\n        prefill: row.puc\n        visible_if:\n          '!=':\n            - var: row.puc\n            - null\n");
    assert.match(text, /prefill: row\.puc/);
    writeFileSync(path, text);
    expectOk(await rename('column', 'vehicles.puc', 'vehicles.puc_expiry'));
    const after = readFileSync(path, 'utf8');
    assert.match(after, /prefill: row\.puc_expiry/);
    assert.match(after, /var: row\.puc_expiry/);
    assert.match(after, /text: Valid \{\{row\.puc_expiry\}\}/);
    assert.match(after, /path: row\.puc_expiry/);
    assert.match(after, /"n": "\{\{row\.puc_expiry\}\}"/);
    assert.ok(!/row\.puc\b(?!_)/.test(after));
    const before = snapshot();
    const r = await rename('column', 'vehicles.status', 'vehicles.phase');
    assert.equal(r.code, 1);
    assert.match(r.err, /status column/);
    assert.deepEqual(snapshot(), before);
  });

  it('a failure part way through says how to recover (restore from version control, then run it again)', async function () {
    if (process.getuid?.() === 0) return;
    const { chmodSync } = await import('node:fs');
    // a table rename moves its files: the deletes in the old folder fail after the new files are in place
    chmodSync(join(dir, 'tables', 'vehicles'), 0o555);
    try {
      const r = await rename('table', 'vehicles', 'drops');
      assert.equal(r.code, 1);
      assert.match(r.err, /part way/);
      assert.match(r.err, /version control/);
    } finally {
      chmodSync(join(dir, 'tables', 'vehicles'), 0o755);
    }
  });
});
