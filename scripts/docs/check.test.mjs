import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadTerms, skipWithout } from '../lib/forbidden-terms.mjs';

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check.mjs');
// the customer word is read from scripts/forbidden-terms.txt, which the public snapshot leaves out: the cases that need it skip there
const TERMS = loadTerms(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const NAME = TERMS?.[0] ?? '';
const TERMS_FILE = { 'scripts/forbidden-terms.txt': `${NAME}\n` };
const needTerms = { skip: skipWithout(TERMS) };
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function repo(files, { git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-'));
  made.push(dir);
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
  }
  return dir;
}

function check(dir, ...args) {
  const r = spawnSync('node', [CHECK, '--root', dir, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.trim().split('\n') };
}
const found = (r, rule, needle) => r.lines.some((l) => l.includes(`: ${rule}: `) && (!needle || l.includes(needle)));

describe('[testing] docs check: layout', () => {
  it('layout: docs/superpowers/ and a tracked .claude/shots file are problems', () => {
    const r = check(repo({ 'docs/README.md': '# d\n', 'docs/superpowers/x.md': 'x', '.claude/shots/a.txt': 'x' }), '--only', 'layout');
    assert.equal(r.code, 1);
    assert.ok(found(r, 'layout', 'docs/superpowers'));
    assert.ok(found(r, 'layout', '.claude/shots/a.txt'));
  });
  it('layout: a tracked x.delivery.json under docs/ is a problem', () => {
    const r = check(repo({ 'docs/concepts/x.delivery.json': '{}', 'docs/concepts/y.md': 'y' }), '--only', 'layout');
    assert.ok(found(r, 'layout', 'x.delivery.json'));
  });
  it('layout: the workspace profile allows its own top-level set', () => {
    const dir = repo({ 'docs/flows/a.md': 'a', 'docs/concepts/b.md': 'b' });
    const r = check(dir, '--only', 'layout', '--profile', 'workspace');
    assert.ok(found(r, 'layout', 'docs/concepts'));
    assert.ok(!found(r, 'layout', 'docs/flows'));
  });
});

describe('[testing] docs check: links', () => {
  it('links: a moved target and a missing #anchor are problems; http(s), mailto and bare #top are skipped; links in fenced code are skipped', () => {
    const dir = repo({
      'docs/README.md': [
        '# Title', '', '## Real Section', '',
        '[ok](guides/a.md#real-section-1) [moved](old/a.md) [bad anchor](guides/a.md#nope)',
        '[web](https://example.com/x) [mail](mailto:a@example.com) [top](#top) [self](#title)',
        '```', '[in fence](gone.md)', '```', 'and `[in code](gone2.md)`',
      ].join('\n'),
      'docs/guides/a.md': '# A\n\n## Real Section\n\n## Real Section\n',
    });
    const r = check(dir, '--only', 'links');
    assert.equal(r.code, 1);
    assert.ok(found(r, 'links', 'old/a.md'));
    assert.ok(found(r, 'links', '#nope'));
    assert.equal(r.lines.filter((l) => l.includes(': links: ')).length, 2, r.out);
  });
  it('links: href in docs/architecture/atlas/index.html is checked; archify HTML (a sibling src/<name>.json exists) is not parsed', () => {
    const dir = repo({
      'docs/architecture/atlas/index.html': '<a href="gone.html">x</a><a href="ok.html">y</a>',
      'docs/architecture/atlas/ok.html': '<a href="nowhere.html">z</a>',
      'docs/architecture/atlas/src/ok.json': '{}',
    });
    const r = check(dir, '--only', 'links');
    assert.ok(found(r, 'links', 'gone.html'));
    assert.ok(!found(r, 'links', 'nowhere.html'));
  });
});

describe('[testing] docs check: code-refs', () => {
  it('code-refs: a comment naming a missing docs path, and one naming docs/internal/, are problems; an ignored path is skipped', () => {
    const dir = repo({
      'docs/guides/real.md': '# r\n',
      'src/a.ts': '// see docs/guides/real.md and docs/guides/gone.md\n// also docs/internal/plan.md\n',
      'db/migrations/001.sql': '-- docs/guides/missing.md\n',
      'scripts/docs/code-refs-ignore.txt': 'db/migrations/**  # frozen\n',
    });
    const r = check(dir, '--only', 'code-refs');
    assert.ok(found(r, 'code-refs', 'docs/guides/gone.md'));
    assert.ok(found(r, 'code-refs', 'docs/internal'));
    assert.ok(!r.out.includes('real.md'));
    assert.ok(!r.out.includes('db/migrations'));
  });
});

describe('[testing] docs check: links into docs/internal and linked images', () => {
  it('links: a public doc linking into docs/internal/ is a problem', () => {
    const dir = repo({ 'docs/guides/a.md': '[x](../internal/p.md)\n', 'docs/internal/p.md': '# p\n' });
    const r = check(dir, '--only', 'links');
    assert.ok(found(r, 'links', 'internal'), r.out);
  });
  it('code-refs: relative and templated references into docs/internal/ are problems', () => {
    const dir = repo({
      'src/a.ts': "// ../../docs/internal/p.md\n// docs/internal/*.md and docs/internal/${x}\n",
      'docs/internal/p.md': '# p\n',
    });
    const r = check(dir, '--only', 'code-refs');
    assert.equal(r.lines.filter((l) => l.includes(': code-refs: ')).length, 3, r.out);
  });
  it('links: a linked image checks both the image and the outer link', () => {
    const dir = repo({ 'docs/guides/a.md': '[![b](x.png)](y.md)\n' });
    const r = check(dir, '--only', 'links');
    assert.ok(found(r, 'links', 'x.png'), r.out);
    assert.ok(found(r, 'links', 'y.md'), r.out);
  });
});

describe('[testing] docs check: customer-names rule', () => {
  it('the customer name in a concepts page, a diagram JSON and a file name are problems; docs/internal is skipped; an allow-listed path is not', needTerms, () => {
    const dir = repo({
      ...TERMS_FILE,
      'docs/concepts/a.md': `Built for ${NAME} ops.\n`,
      'docs/concepts/diagrams/src/d.json': `{"title":"${NAME.toUpperCase()} flow"}`,
      [`docs/concepts/${NAME}-notes.md`]: 'clean body',
      'docs/internal/x.md': `${NAME} is fine here`,
      'docs/guides/allowed.md': `${NAME}-operations`,
      'scripts/docs/term-allow.txt': 'docs/guides/allowed.md  # legacy, owner\n',
    });
    const r = check(dir, '--only', 'customer-names');
    assert.ok(found(r, 'customer-names', 'docs/concepts/a.md'));
    assert.ok(found(r, 'customer-names', 'd.json'));
    assert.ok(r.lines.some((l) => l.startsWith(`docs/concepts/${NAME}-notes.md: customer-names: file or folder name`)));
    assert.ok(!r.out.includes('x.md'));
    assert.ok(!r.out.includes('allowed.md'));
  });
});

describe('[testing] docs check: personal', () => {
  it('personal: a gmail address, a 10-digit mobile number and /Users/<name> are problems; alice@example.com is not', () => {
    const dir = repo({
      'docs/guides/a.md': 'mail bob@gmail.com\n',
      'docs/guides/b.md': 'call 9000000008 now\n',
      'docs/guides/c.md': 'cd /Users/bob/work\n',
      'docs/guides/d.md': 'alice@example.com, noreply@anthropic.com, /Users/<name>, 12345678901\n',
    });
    const r = check(dir, '--only', 'personal');
    assert.ok(found(r, 'personal', 'a.md'));
    assert.ok(found(r, 'personal', 'b.md'));
    assert.ok(found(r, 'personal', 'c.md'));
    assert.ok(!r.out.includes('d.md'));
  });
});

describe('[testing] docs check: images', () => {
  it('images: a PNG outside docs/assets/shots, or not in shots.json, is a problem', () => {
    const png = 'x';
    const dir = repo({
      'docs/concepts/a.png': png,
      'docs/assets/shots/listed.png': png,
      'docs/assets/shots/unlisted.png': png,
      'scripts/docs/shots.json': '["listed.png"]',
    });
    const r = check(dir, '--only', 'images');
    assert.ok(found(r, 'images', 'docs/concepts/a.png'));
    assert.ok(found(r, 'images', 'unlisted.png'));
    assert.ok(!r.out.includes('listed.png: images') || r.out.includes('unlisted.png'));
    assert.equal(r.lines.filter((l) => l.includes(': images: ')).length, 2);
  });

  it('images: a shots.json entry with an id lists docs/assets/shots/<id>.png', () => {
    const dir = repo({
      'docs/assets/shots/ops-grid.png': 'x',
      'docs/assets/shots/other.png': 'x',
      'scripts/docs/shots.json': JSON.stringify([{ id: 'ops-grid' }]),
    });
    const r = check(dir, '--only', 'images');
    assert.ok(found(r, 'images', 'other.png'));
    assert.equal(r.lines.filter((l) => l.includes(': images: ')).length, 1);
  });
});

describe('[testing] docs check: snippets', () => {
  it('snippets: a fenced block that differs from its cited file range is a problem', () => {
    const dir = repo({
      'src/a.txt': 'one\ntwo\nthree\n',
      'docs/guides/a.md': [
        '<!-- snippet: src/a.txt#L2-L3 -->', '```', 'two', 'three', '```', '',
        '<!-- snippet: src/a.txt -->', '```', 'one', 'two', 'three', '```', '',
        '<!-- snippet: src/a.txt#L1-L2 -->', '```', 'one', 'TWO', '```',
      ].join('\n'),
    });
    const r = check(dir, '--only', 'snippets');
    assert.equal(r.lines.filter((l) => l.includes(': snippets: ')).length, 1, r.out);
    assert.ok(found(r, 'snippets', 'line 14'));
  });
});

describe('[testing] docs check: cli', () => {
  it('cli: unknown flag exits 2; --only with an unknown rule exits 2; outside a git repo exits 3; clean fixture exits 0 and prints docs-check: ok', () => {
    const ok = repo({ 'docs/README.md': '# d\n' });
    assert.equal(check(ok, '--bogus').code, 2);
    assert.equal(check(ok, '--only', 'nope').code, 2);
    assert.equal(check(ok, '--only').code, 2);
    assert.equal(check(repo({ 'docs/README.md': '# d\n' }, { git: false })).code, 3);
    const r = check(ok);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.lines.at(-1), 'docs-check: ok');
  });
  it('cli: --warn prints warning lines and keeps exit 0; the summary counts problems per rule', () => {
    const dir = repo({ 'docs/README.md': '[x](gone.md)\nbob@gmail.com\n' });
    const w = check(dir, '--warn', 'links', '--only', 'links');
    assert.equal(w.code, 0);
    assert.ok(w.lines.some((l) => l.startsWith('warning: docs/README.md: links:')));
    const r = check(dir, '--only', 'links,personal');
    assert.equal(r.code, 1);
    assert.equal(r.lines.at(-1), 'docs-check: 2 problem(s) — links 1, personal 1');
  });
});

describe('[testing] docs check: docs site', () => {
  it('the docs check reports a tenant term placed under apps/docs', needTerms, () => {
    const dir = repo({
      ...TERMS_FILE,
      'apps/docs/docusaurus.config.ts': 'export default {};\n',
      'apps/docs/src/pages/index.mdx': `Built for ${NAME} ops.\n`,
      'apps/docs/data/t.json': `{"name":"${NAME.toUpperCase()}"}`,
    });
    // generated pages are git-ignored but still scanned
    fs.mkdirSync(path.join(dir, 'apps/docs/generated'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'apps/docs/generated/p.mdx'), NAME);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'apps/docs/generated/\n');
    const r = check(dir, '--only', 'customer-names');
    assert.equal(r.code, 1, r.out);
    assert.ok(found(r, 'customer-names', 'apps/docs/src/pages/index.mdx'), r.out);
    assert.ok(found(r, 'customer-names', 'apps/docs/data/t.json'), r.out);
    assert.ok(found(r, 'customer-names', 'apps/docs/generated/p.mdx'), r.out);
  });
  it('without scripts/forbidden-terms.txt the customer-names rule prints the skip line and passes', () => {
    const r = check(repo({ 'docs/concepts/a.md': 'anything\n' }), '--only', 'customer-names');
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes('forbidden-terms.txt absent: skipped'), r.out);
  });
});
