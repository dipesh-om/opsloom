import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(HERE, 'check.mjs');
const DIAGRAM = path.join(HERE, 'diagram.mjs');
const INDEX = path.join(HERE, 'index.mjs');
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const tmp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  made.push(d);
  return d;
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 86400;
const T = Math.floor(Date.parse('2026-06-01T12:00:00Z') / 1000);

// Stub archify: html = sha256(json bytes); finalize also drops a .delivery.json sidecar next to the html.
function stubArchify(version = '3.0.1') {
  const dir = tmp('stub-archify-');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'skill-release.json'), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(dir, 'bin', 'archify.mjs'),
    `import crypto from 'node:crypto';import fs from 'node:fs';import path from 'node:path';
const [cmd, , input, out] = process.argv.slice(2);
const html = crypto.createHash('sha256').update(fs.readFileSync(input)).digest('hex');
if (!['render', 'finalize'].includes(cmd)) process.exit(2);
fs.writeFileSync(out, html);
if (cmd === 'finalize') {
  fs.writeFileSync(out.replace(/\\.html$/, '.delivery.json'), '{}');
  console.log(JSON.stringify({ ok: true, status: 'delivered', output: out }));
}
`,
  );
  return dir;
}

function git(dir, args, date) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  if (date) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `${date} +0000`;
  return execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
}

function repo() {
  const dir = tmp('diagrams-');
  git(dir, ['init', '-q', '-b', 'main']);
  return {
    dir,
    commit(files, date = T, msg = 'c') {
      for (const [p, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
        fs.writeFileSync(path.join(dir, p), body);
      }
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '-m', msg, '--allow-empty'], date);
      return git(dir, ['rev-parse', 'HEAD']);
    },
  };
}

const diagramJson = (revision, paths = ['src/a.ts'], extra = {}) =>
  JSON.stringify({
    meta: { title: 'A title', subtitle: 'A subtitle', repository: { url: 'https://github.com/o/r', provider: 'github', link_mode: 'web', revision }, ...extra },
    nodes: paths.map((p, i) => ({ id: `n${i}`, label: p, sources: p ? [{ path: p, line: 1 }] : [] })),
  }, null, 2) + '\n';

// A repo with one valid diagram `a` (type architecture) in docs/concepts/diagrams.
function goodRepo() {
  const r = repo();
  const rev = r.commit({ 'src/a.ts': 'one\n', 'docs/README.md': '# d\n' }, T - 100 * DAY);
  const json = diagramJson(rev);
  r.commit({
    'docs/concepts/diagrams/src/a.json': json,
    'docs/concepts/diagrams/src/TYPES.txt': 'a architecture\n',
    'docs/concepts/diagrams/a.html': sha(json),
  }, T - 90 * DAY);
  return { ...r, rev, json };
}

function check(dir, ...args) {
  const r = spawnSync('node', [CHECK, '--root', dir, '--archify', STUB, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.trim().split('\n') };
}
const found = (r, rule, needle) => r.lines.some((l) => l.includes(`: ${rule}: `) && (!needle || l.includes(needle)));
const STUB = stubArchify();

describe('[testing] docs check: diagram-pairs', () => {
  it('diagram-pairs: a clean pair passes', () => {
    const r = check(goodRepo().dir, '--only', 'diagram-pairs');
    assert.equal(r.code, 0, r.out);
  });
  it('diagram-pairs: JSON without HTML, HTML without JSON, or a JSON missing from TYPES.txt is a problem', () => {
    const g = goodRepo();
    g.commit({
      'docs/concepts/diagrams/src/nohtml.json': '{}',
      'docs/concepts/diagrams/src/notype.json': '{}',
      'docs/concepts/diagrams/notype.html': 'x',
      'docs/concepts/diagrams/orphan.html': 'x',
      'docs/concepts/diagrams/src/TYPES.txt': 'a architecture\nnohtml workflow\nbad nonsense\n',
    });
    const r = check(g.dir, '--only', 'diagram-pairs');
    assert.equal(r.code, 1);
    assert.ok(found(r, 'diagram-pairs', 'nohtml.json'), r.out);
    assert.ok(found(r, 'diagram-pairs', 'orphan.html'), r.out);
    assert.ok(found(r, 'diagram-pairs', 'notype.json'), r.out);
    assert.ok(found(r, 'diagram-pairs', 'nonsense'), r.out);
  });
});

describe('[testing] docs check: diagram-render', () => {
  it('diagram-render: a matching page passes', () => {
    assert.equal(check(goodRepo().dir, '--only', 'diagram-render').code, 0);
  });
  it('diagram-render: a one-byte change in the HTML is a problem', () => {
    const g = goodRepo();
    fs.appendFileSync(path.join(g.dir, 'docs/concepts/diagrams/a.html'), ' ');
    const r = check(g.dir, '--only', 'diagram-render');
    assert.equal(r.code, 1);
    assert.ok(found(r, 'diagram-render', 'a.html'), r.out);
  });
  it('diagram-render: archify other than 3.0.1 exits 3', () => {
    const r = check(goodRepo().dir, '--only', 'diagram-render', '--archify', stubArchify('3.0.2'));
    assert.equal(r.code, 3);
    assert.match(r.err, /3\.0\.1/);
  });
  it('diagram-render: a repo with no diagrams does not need archify', () => {
    const r = repo();
    r.commit({ 'docs/README.md': '# d\n' });
    assert.equal(check(r.dir, '--only', 'diagram-render', '--archify', '/nonexistent').code, 0);
  });
});

describe('[testing] docs check: diagram-sources', () => {
  it('diagram-sources: valid revision and sources pass', () => {
    assert.equal(check(goodRepo().dir, '--only', 'diagram-sources').code, 0);
  });
  it('diagram-sources: a cited path missing at HEAD is a problem', () => {
    const g = goodRepo();
    fs.rmSync(path.join(g.dir, 'src/a.ts'));
    const r = check(g.dir, '--only', 'diagram-sources');
    assert.equal(r.code, 1);
    assert.ok(found(r, 'diagram-sources', 'src/a.ts'), r.out);
  });
  it('diagram-sources: a revision that is not an ancestor of HEAD is a problem', () => {
    const g = goodRepo();
    git(g.dir, ['checkout', '-q', '-b', 'side', g.rev]);
    const other = g.commit({ 'side.txt': 's' });
    git(g.dir, ['checkout', '-q', 'main']);
    const json = diagramJson(other);
    g.commit({ 'docs/concepts/diagrams/src/a.json': json, 'docs/concepts/diagrams/a.html': sha(json) });
    const r = check(g.dir, '--only', 'diagram-sources');
    assert.ok(found(r, 'diagram-sources', 'ancestor'), r.out);
  });
  it('diagram-sources: a revision that is not 40 hex characters is a problem', () => {
    const g = goodRepo();
    const json = diagramJson('abc123');
    g.commit({ 'docs/concepts/diagrams/src/a.json': json, 'docs/concepts/diagrams/a.html': sha(json) });
    assert.ok(found(check(g.dir, '--only', 'diagram-sources'), 'diagram-sources', '40 hex'));
  });
  it('diagram-sources: a diagram with no sources is a problem', () => {
    const g = goodRepo();
    const json = diagramJson(g.rev, ['']);
    g.commit({ 'docs/concepts/diagrams/src/a.json': json, 'docs/concepts/diagrams/a.html': sha(json) });
    const r = check(g.dir, '--only', 'diagram-sources');
    assert.ok(found(r, 'diagram-sources', 'no sources'), r.out);
  });
});

describe('[testing] docs check: diagram-stale', () => {
  const withChange = (days) => {
    const g = goodRepo();
    g.commit({ 'src/a.ts': 'two\n' }, T - days * DAY);
    g.commit({ 'docs/README.md': '# head\n' }, T);
    return g;
  };
  it('diagram-stale: first source change 31 days before HEAD is stale; 29 days is not; a change before the revision is ignored', () => {
    const stale = check(withChange(31).dir, '--only', 'diagram-stale');
    assert.equal(stale.code, 1);
    assert.ok(found(stale, 'diagram-stale', 'src/a.ts'), stale.out);
    assert.ok(found(stale, 'diagram-stale', '31 day'), stale.out);
    assert.equal(check(withChange(29).dir, '--only', 'diagram-stale').code, 0);

    const r = repo();
    r.commit({ 'src/a.ts': 'zero\n' }, T - 200 * DAY);
    const rev = r.commit({ 'docs/README.md': '# d\n' }, T - 100 * DAY);
    const json = diagramJson(rev);
    r.commit({ 'docs/concepts/diagrams/src/a.json': json, 'docs/concepts/diagrams/src/TYPES.txt': 'a architecture\n', 'docs/concepts/diagrams/a.html': sha(json) }, T - 90 * DAY);
    r.commit({ 'docs/README.md': '# head\n' }, T);
    assert.equal(check(r.dir, '--only', 'diagram-stale').code, 0);
  });
  it('diagram-stale: uses the first source change after the revision, not the newest', () => {
    const g = goodRepo();
    g.commit({ 'src/a.ts': 'two\n' }, T - 31 * DAY);
    g.commit({ 'src/a.ts': 'three\n' }, T - 5 * DAY);
    g.commit({ 'docs/README.md': '# head\n' }, T);
    const r = check(g.dir, '--only', 'diagram-stale');
    assert.equal(r.code, 1, r.out);
    assert.ok(found(r, 'diagram-stale', '31 day'), r.out);
  });
  it('diagram-stale: --stale-days overrides the 30-day default', () => {
    assert.equal(check(withChange(29).dir, '--only', 'diagram-stale', '--stale-days', '10').code, 1);
  });
  it('diagram-stale: with --warn diagram-stale the exit code is 0 and the line starts with warning:', () => {
    const r = check(withChange(40).dir, '--only', 'diagram-stale', '--warn', 'diagram-stale');
    assert.equal(r.code, 0, r.out);
    assert.ok(r.lines.some((l) => l.startsWith('warning: ') && l.includes('diagram-stale')), r.out);
  });
});

describe('[testing] docs check: atlas-coverage', () => {
  it('atlas-coverage: a module dir cited by no l3 diagram is a problem', () => {
    const r = repo();
    const rev = r.commit({
      'apps/server/src/modules/foo/foo.module.ts': 'x',
      'apps/server/src/modules/baz/baz.module.ts': 'x',
      'packages/bar/src/index.ts': 'x',
      'apps/docs/package.json': '{}',
    });
    const json = diagramJson(rev, ['apps/server/src/modules/foo/foo.module.ts', 'packages/bar/src/index.ts']);
    r.commit({ 'docs/architecture/atlas/src/l3-foo.json': json, 'docs/architecture/atlas/src/TYPES.txt': 'l3-foo architecture\n' });
    const out = check(r.dir, '--only', 'atlas-coverage');
    assert.equal(out.code, 1);
    assert.ok(found(out, 'atlas-coverage', 'apps/server/src/modules/baz'), out.out);
    assert.ok(!found(out, 'atlas-coverage', 'modules/foo'), out.out);
    assert.ok(!found(out, 'atlas-coverage', 'packages/bar'), out.out);
    assert.ok(!found(out, 'atlas-coverage', 'apps/docs'), out.out); // the docs site is exempt
  });
});

describe('[testing] docs check: index', () => {
  it('index: a diagram missing from index.html is a problem; a regenerated index passes', () => {
    const g = goodRepo();
    const r1 = check(g.dir, '--only', 'index');
    assert.ok(found(r1, 'index', 'index.html'), r1.out);
    const folder = path.join(g.dir, 'docs/concepts/diagrams');
    assert.equal(spawnSync('node', [INDEX, folder], { encoding: 'utf8' }).status, 0);
    assert.equal(check(g.dir, '--only', 'index').code, 0);
    const html = fs.readFileSync(path.join(folder, 'index.html'), 'utf8');
    assert.ok(html.includes('a.html') && html.includes('A title') && html.includes('architecture'));
    const second = JSON.stringify({ meta: { title: 'Second', subtitle: 's' } });
    fs.writeFileSync(path.join(folder, 'src/b.json'), second);
    fs.writeFileSync(path.join(folder, 'src/TYPES.txt'), 'a architecture\nb workflow\n');
    assert.ok(found(check(g.dir, '--only', 'index'), 'index', 'index.html'));
    assert.equal(spawnSync('node', [INDEX, folder, '--check'], { encoding: 'utf8' }).status, 1);
  });
  it('index.mjs: usage errors exit 2', () => {
    assert.equal(spawnSync('node', [INDEX], { encoding: 'utf8' }).status, 2);
  });
});

describe('[testing] diagram.mjs', () => {
  it('diagram.mjs stamp: revision is the merge-base with origin/main, userinfo is stripped from the URL', () => {
    const g = goodRepo();
    git(g.dir, ['remote', 'add', 'origin', 'https://user:secret@github.com/acme/widgets.git']);
    git(g.dir, ['update-ref', 'refs/remotes/origin/main', g.rev]);
    g.commit({ 'later.txt': 'x' });
    const src = path.join(g.dir, 'docs/concepts/diagrams/src/a.json');
    fs.writeFileSync(src, JSON.stringify({ meta: { title: 'T' }, nodes: [] }));
    const r = spawnSync('node', [DIAGRAM, 'stamp', src], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const meta = JSON.parse(fs.readFileSync(src, 'utf8')).meta;
    assert.deepEqual(meta.repository, { url: 'https://github.com/acme/widgets', provider: 'github', link_mode: 'web', revision: g.rev });
    assert.equal(meta.quality_profile, 'showcase');
    assert.ok(!fs.readFileSync(src, 'utf8').includes('secret'));
    assert.ok(fs.readFileSync(src, 'utf8').startsWith('{\n  "meta"'));
  });
  it('diagram.mjs stamp: no origin/main exits 3; a path outside src/ exits 2', () => {
    const g = goodRepo();
    const src = path.join(g.dir, 'docs/concepts/diagrams/src/a.json');
    assert.equal(spawnSync('node', [DIAGRAM, 'stamp', src], { encoding: 'utf8' }).status, 3);
    fs.writeFileSync(path.join(g.dir, 'x.json'), '{}');
    assert.equal(spawnSync('node', [DIAGRAM, 'stamp', path.join(g.dir, 'x.json')], { encoding: 'utf8' }).status, 2);
  });
  it('diagram.mjs finalize: deletes the .delivery.json sidecar; exit 3 without ARCHIFY_CHROME', () => {
    const g = goodRepo();
    const src = path.join(g.dir, 'docs/concepts/diagrams/src/a.json');
    const html = path.join(g.dir, 'docs/concepts/diagrams/a.html');
    fs.rmSync(html);
    const env = { ...process.env, ARCHIFY_HOME: STUB };
    delete env.ARCHIFY_CHROME;
    assert.equal(spawnSync('node', [DIAGRAM, 'finalize', src], { encoding: 'utf8', env }).status, 3);
    const r = spawnSync('node', [DIAGRAM, 'finalize', src], { encoding: 'utf8', env: { ...env, ARCHIFY_CHROME: '/bin/true', TMPDIR: tmp('tmpdir-') } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(fs.readFileSync(html, 'utf8'), sha(g.json));
    assert.ok(!fs.existsSync(path.join(g.dir, 'docs/concepts/diagrams/a.delivery.json')));
  });
});
