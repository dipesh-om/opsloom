import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { packageModel, type PackageDocModel } from './docs/package-model.ts';
import { renderPackage } from './docs/render-package.ts';
import type { Io } from './io.ts';
import { run } from './main.ts';

const SAMPLE = resolve(import.meta.dirname, '../../../examples/sample-ops');
// Built at run time so this file holds no customer name itself.
const TENANT = new RegExp(['car', 'rum'].join('') + '|' + ['n', 'tc'].join(''), 'i');

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-docs-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const empty = (over: Partial<PackageDocModel> = {}): PackageDocModel => ({
  name: 'Tiny', description: null, tables: [], workflows: [], forms: [], rules: [], functions: [], reports: [], connectors: [],
  access: { roles: [], cells: [] }, schedules: [], ...over,
});
const read = (p: string): string => readFileSync(p, 'utf8');
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

async function wb(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = { stdout: { write: (s) => ((out += s), true) }, stderr: { write: (s) => ((err += s), true) }, stdin: Readable.from([]), env: {}, cwd: tmp, home: join(tmp, 'home'), platform: 'linux', keychain: false };
  return { code: await run(argv, io), out, err };
}

describe('[platform] wb docs generate', () => {
  it('examples/sample-ops renders a page per workflow with a stateDiagram', () => {
    const m = packageModel(SAMPLE);
    assert.ok(m.workflows.length >= 2);
    const files = renderPackage(m, join(tmp, 'out'));
    for (const w of m.workflows) {
      const page = files.find((f) => f.endsWith(`workflows/${w.key}.mdx`));
      assert.ok(page, `page for ${w.key}`);
      assert.match(read(page), /```mermaid\nstateDiagram-v2\n/);
    }
    for (const kind of ['tables', 'forms', 'rules', 'functions', 'reports', 'connectors', 'access', 'schedules', 'index']) assert.ok(files.some((f) => f.endsWith(`/${kind}.mdx`)), kind);
  });

  it('is deterministic: the same package gives the same bytes', () => {
    const a = renderPackage(packageModel(SAMPLE), join(tmp, 'a'));
    const b = renderPackage(packageModel(SAMPLE), join(tmp, 'b'));
    assert.deepEqual(a.map((f) => read(f)), b.map((f) => read(f)));
  });

  it('a workflow with no transitions renders an empty state', () => {
    const out = join(tmp, 'o');
    renderPackage(empty({ workflows: [{ key: 'idle', name: 'Idle', description: null, draftOnly: false, states: [], transitions: [], timers: [] }] }), out);
    const page = read(join(out, 'workflows/idle.mdx'));
    assert.match(page, /No states or transitions in this workflow/);
    assert.doesNotMatch(page, /stateDiagram/);
  });

  it('a form with no fields renders an empty state', () => {
    const out = join(tmp, 'o');
    renderPackage(empty({ forms: [{ key: 'blank', name: 'Blank', description: null, table: null, draftOnly: false, sections: [], actions: [] }] }), out);
    assert.match(read(join(out, 'forms.mdx')), /No fields in this form/);
  });

  it('an empty package renders every kind page with an empty state', () => {
    const out = join(tmp, 'o');
    const files = renderPackage(empty(), out);
    assert.ok(files.length >= 9);
    for (const f of files.filter((x) => x.endsWith('.mdx') && !x.endsWith('index.mdx'))) assert.match(read(f), /No .* in this package|No (tables|schedules)/i, f);
  });

  it('a rule page lists its tests.yaml cases', () => {
    const m = packageModel(SAMPLE);
    const rule = m.rules.find((r) => r.tests.length > 0);
    assert.ok(rule, 'sample-ops has a rule with tests');
    const out = join(tmp, 'o');
    renderPackage(m, out);
    const page = read(join(out, 'rules.mdx'));
    for (const t of rule.tests) assert.ok(page.includes(t.name.replace(/\|/g, '&#124;')), t.name);
  });

  it('escapes MDX-significant characters from package text', () => {
    const out = join(tmp, 'o');
    renderPackage(empty({ name: 'A <b> {x} | y' }), out);
    const page = read(join(out, 'index.mdx'));
    assert.doesNotMatch(page.split('\n').filter((l) => l.startsWith('# ')).join(''), /[<>{}]/);
  });

  it('the generator knows no tenant names: output holds only the package own words', () => {
    const pkg = join(tmp, 'pkg');
    cpSync(SAMPLE, pkg, { recursive: true });
    const manifest = join(pkg, 'wb.yaml');
    writeFileSync(manifest, read(manifest).replace(/sample-ops/g, 'zanzibar-freight'));
    const out = join(tmp, 'o');
    renderPackage(packageModel(pkg), out);
    const all = walk(out).map(read).join('\n');
    assert.match(all, /zanzibar-freight/i);
    assert.doesNotMatch(all, TENANT);
    // the generator source itself carries no tenant word either
    const src = [['docs', 'package-model.ts'], ['docs', 'render-package.ts'], ['commands', 'docs.ts']].map((f) => read(join(import.meta.dirname, ...f))).join('\n');
    assert.doesNotMatch(src, TENANT);
  });

  it('generate exits 2 on a missing --package', async () => {
    const r = await wb(['docs', 'generate', '--out', join(tmp, 'o')]);
    assert.equal(r.code, 2);
    assert.match(r.err + r.out, /--package/);
  });

  it('generate exits 2 on a missing --out', async () => {
    assert.equal((await wb(['docs', 'generate', '--package', SAMPLE])).code, 2);
  });

  it('generate writes the pages and reports the count', async () => {
    const out = join(tmp, 'o');
    mkdirSync(out);
    const r = await wb(['docs', 'generate', '--package', SAMPLE, '--out', out, '--json']);
    assert.equal(r.code, 0, r.err);
    assert.ok(JSON.parse(r.out).pages >= 10);
  });

  it('generate fails closed (1) on a missing package directory', async () => {
    assert.equal((await wb(['docs', 'generate', '--package', join(tmp, 'nope'), '--out', join(tmp, 'o')])).code, 1);
  });
});

const write = (name: string, value: unknown): string => {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify(value));
  return p;
};
const review = (id: string, hash: string, at: string, reviewer: string, verdict = 'approve') => ({ id, hash, verdict, text: '', reviewer, at });

describe('[platform] wb docs import-reviews', () => {
  it('import-reviews writes the merged file', async () => {
    const a = write('a.json', { site: 'flow', reviewer: 'Asha', exportedAt: '2026-10-29T10:00:00.000Z', reviews: [review('t/orders', 'h1', '2026-10-28T09:00:00.000Z', 'Asha'), review('t/items', 'i1', '2026-10-28T09:00:00.000Z', 'Asha')] });
    const b = write('b.json', { site: 'flow', reviewer: 'Ravi', exportedAt: '2026-10-30T10:00:00.000Z', reviews: [review('t/orders', 'h1', '2026-10-29T09:00:00.000Z', 'Ravi', 'change')] });
    const current = write('items.json', { 't/orders': 'h1', 't/items': 'i2' });
    const r = await wb(['docs', 'import-reviews', a, b, '--current', current, '--out', 'out/reviews.json']);
    assert.equal(r.code, 0, r.out + r.err);
    const merged = JSON.parse(readFileSync(join(tmp, 'out/reviews.json'), 'utf8'));
    assert.equal(merged.site, 'flow');
    assert.deepEqual(merged.reviews.map((x: { id: string; reviewer: string }) => [x.id, x.reviewer]), [['t/items', 'Asha'], ['t/orders', 'Ravi']]);
    assert.deepEqual(merged.changedSince, ['t/items']);
  });

  it('exits 1 and writes nothing when the exports name different sites', async () => {
    const a = write('a.json', { site: 'flow', reviewer: 'Asha', exportedAt: '2026-10-29T10:00:00.000Z', reviews: [] });
    const b = write('b.json', { site: 'other', reviewer: 'Ravi', exportedAt: '2026-10-30T10:00:00.000Z', reviews: [] });
    const current = write('items.json', {});
    const r = await wb(['docs', 'import-reviews', a, b, '--current', current, '--out', 'out.json']);
    assert.equal(r.code, 1);
    assert.equal(existsSync(join(tmp, 'out.json')), false);
  });

  it('exits 1 on a missing input file, a malformed export, and missing options', async () => {
    const current = write('items.json', {});
    const bad = write('bad.json', { site: 'flow', reviews: 'nope' });
    assert.equal((await wb(['docs', 'import-reviews', join(tmp, 'missing.json'), '--current', current, '--out', 'o.json'])).code, 1);
    assert.equal((await wb(['docs', 'import-reviews', bad, '--current', current, '--out', 'o.json'])).code, 1);
    assert.equal((await wb(['docs', 'import-reviews', '--current', current, '--out', 'o.json'])).code, 1);
    assert.equal((await wb(['docs', 'import-reviews', bad, '--out', 'o.json'])).code, 1);
    assert.equal((await wb(['docs', 'import-reviews', bad, '--current', current])).code, 1);
    assert.equal((await wb(['docs', 'nope'])).code, 1);
    mkdirSync(join(tmp, 'x'));
    assert.equal(existsSync(join(tmp, 'o.json')), false);
  });
});
