import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { check, parseAllow } from './check-commit-authors.mjs';

// Fake history in a temp repo (the identity is set per call through the environment of a throw-away repo, never in a real clone's config).
const ME = 'me@users.noreply.example';
const WEB = 'noreply@github.example';
const UNTIL = '2026-11-25T02:30:00+05:30';
const allow = (dir) => {
  const f = path.join(dir, 'allow');
  fs.writeFileSync(f, `# comment\n${ME.toUpperCase()}\ncommitter-only ${WEB} # web-flow\nmerge-by ${WEB}\nlegacy-until ${UNTIL}\nlegacy r@x\n\n`);
  return f;
};
const git = (dir, args, who = {}) =>
  execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: who.a ?? ME, GIT_COMMITTER_NAME: 'c', GIT_COMMITTER_EMAIL: who.c ?? ME, ...((who.ad ?? who.date) ? { GIT_AUTHOR_DATE: who.ad ?? who.date } : {}), ...((who.cd ?? who.date) ? { GIT_COMMITTER_DATE: who.cd ?? who.date } : {}) },
  });
const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authors-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'old history', '--no-gpg-sign'], { a: 'q@q', c: 'q@q' }); // never read: before the base
  git(dir, ['checkout', '-q', '-b', 'pr']);
  return dir;
};
const commit = (dir, who) => git(dir, ['commit', '-q', '--allow-empty', '-m', 'c', '--no-gpg-sign'], who);

describe('[platform] commit author allow list', () => {
  test('parseAllow: comments, blanks, case, directives', () => {
    const l = parseAllow('# x\nA@B.c # y\n\n  d@e.f \nlegacy R@X\nmerge-by W@G\nlegacy-until 2026-11-25T02:30:00+05:30\n');
    assert.deepEqual([...l.allowed], ['a@b.c', 'd@e.f']);
    assert.deepEqual([...l.legacy], ['r@x']);
    assert.deepEqual([...l.mergeBy], ['w@g']);
    assert.equal(l.until, Date.parse('2026-11-25T02:30:00+05:30'));
    assert.throws(() => parseAllow('legacy-until nonsense'), /bad date/);
  });

  test('a commit with the allowed address (any case) is green; old history before the base is never read', () => {
    const d = repo();
    commit(d, {});
    assert.deepEqual(check('main', 'pr', allow(d), d), []);
  });

  test('a wrong AUTHOR is red', () => {
    const d = repo();
    commit(d, { a: 'z@z' });
    const bad = check('main', 'pr', allow(d), d);
    assert.equal(bad.length, 1);
    assert.deepEqual(bad[0].wrong, ['z@z']);
  });

  test('a wrong COMMITTER is red', () => {
    const d = repo();
    commit(d, { c: 'z@z' });
    assert.equal(check('main', 'pr', allow(d), d).length, 1);
  });

  test('a merge commit by web-flow (committer noreply@github) is green', () => {
    const d = repo();
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge pull request', 'pr'], { c: WEB });
    assert.deepEqual(check('HEAD~1', 'HEAD', allow(d), d), []);
  });

  test('grandfather: a legacy address dated BEFORE the date is green; the same address dated AFTER is red', () => {
    const d = repo();
    commit(d, { a: 'r@x', c: 'r@x', date: '2026-11-24T22:00:00+05:30' });
    assert.deepEqual(check('main', 'pr', allow(d), d), []);
    commit(d, { a: 'r@x', c: 'r@x', date: '2026-11-25T02:31:00+05:30' });
    const bad = check('main', 'pr', allow(d), d);
    assert.equal(bad.length, 1);
    assert.deepEqual(bad[0].wrong, ['r@x']);
  });

  // The cut-off is the COMMITTER instant 2026-11-25T02:30:00+05:30 (= 2026-11-24T21:00:00Z). Fixed dates only: no clock, no sleeping.
  test('boundary: one second before the cut-off is green, the cut-off instant and one second after are red (legacy r@x)', () => {
    const at = (date) => { const d = repo(); commit(d, { a: 'r@x', c: 'r@x', date }); return check('main', 'pr', allow(d), d).length; };
    assert.equal(at('2026-11-25T02:29:59+05:30'), 0, 'just before');
    assert.equal(at('2026-11-25T02:30:00+05:30'), 1, 'exactly at the cut-off');
    assert.equal(at('2026-11-25T02:30:01+05:30'), 1, 'just after');
  });

  test('boundary: the same instant written in UTC or another offset is judged by the instant, not by the text', () => {
    const at = (date) => { const d = repo(); commit(d, { a: 'r@x', c: 'r@x', date }); return check('main', 'pr', allow(d), d).length; };
    assert.equal(at('2026-11-24T20:59:59+00:00'), 0, 'UTC, one second before');
    assert.equal(at('2026-11-24T21:00:00+00:00'), 1, 'UTC, the cut-off');
    assert.equal(at('2026-11-24T16:29:59-04:30'), 0, 'another offset, one second before');
    assert.equal(at('2026-11-24T16:30:00-04:30'), 1, 'another offset, the cut-off');
  });

  test('boundary: web-flow as committer is accepted on both sides of the cut-off (it needs no grandfathering), and a merge by web-flow is not judged on its author', () => {
    for (const date of ['2026-11-25T02:29:59+05:30', '2026-11-25T02:30:01+05:30']) {
      const d = repo();
      commit(d, { a: ME, c: WEB, date });
      assert.deepEqual(check('main', 'pr', allow(d), d), [], `plain commit committed by web-flow, ${date}`);
      // an Update-branch merge: web-flow commits it, the author is the account's own address; after the cut-off a legacy author must still be red on a plain commit
      const e = repo();
      commit(e, { a: ME, date });
      git(e, ['checkout', '-q', 'main']);
      git(e, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge branch main into pr', 'pr'], { a: 'z@z', c: WEB, date });
      assert.deepEqual(check('HEAD~1', 'HEAD', allow(e), e), [], `merge by web-flow, author not judged, ${date}`);
    }
    const x = repo();
    commit(x, { a: 'r@x', c: WEB, date: '2026-11-25T02:30:01+05:30' });
    assert.equal(check('main', 'pr', allow(x), x).length, 1, 'a legacy AUTHOR after the cut-off is red even with web-flow as committer');
  });

  test('grandfather: an address that is NOT listed is still red when dated before', () => {
    const d = repo();
    commit(d, { a: 'z@z', c: 'z@z', date: '2026-11-24T22:00:00+05:30' });
    assert.equal(check('main', 'pr', allow(d), d).length, 1);
  });

  test('the date is the COMMITTER date: old author date + new committer date is red; new author date + old committer date is green', () => {
    const d = repo();
    commit(d, { a: 'r@x', c: 'r@x', ad: '2026-11-24T22:00:00+05:30', cd: '2026-11-26T10:00:00+05:30' });
    assert.equal(check('main', 'pr', allow(d), d).length, 1);
    const e = repo();
    commit(e, { a: 'r@x', c: 'r@x', ad: '2026-11-26T10:00:00+05:30', cd: '2026-11-24T22:00:00+05:30' });
    assert.deepEqual(check('main', 'pr', allow(e), e), []);
  });

  test('noreply@github.com is a COMMITTER only: as author (even with the same committer) a plain commit is red', () => {
    const d = repo();
    commit(d, { a: WEB, c: WEB });
    const bad = check('main', 'pr', allow(d), d);
    assert.equal(bad.length, 1);
    assert.deepEqual(bad[0].wrong, [WEB]);
    const e = repo();
    commit(e, { a: ME, c: WEB }); // committed on github.com for the human: fine
    assert.deepEqual(check('main', 'pr', allow(e), e), []);
  });

  test("Update-branch merge: web-flow committer + the account's own mailbox as author is green; a plain commit like it is red; a merge by someone else is red", () => {
    const d = repo();
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge branch main into pr', 'pr'], { a: 'own@mailbox.example', c: WEB });
    assert.deepEqual(check('HEAD~1', 'HEAD', allow(d), d), []);
    commit(d, { a: 'own@mailbox.example', c: WEB });
    assert.equal(check('HEAD~1', 'HEAD', allow(d), d).length, 1);
    git(d, ['checkout', '-q', '-b', 'pr2', 'HEAD~2']);
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'merge', 'pr2'], { a: 'own@mailbox.example', c: 'z@z' });
    assert.equal(check('HEAD~1', 'HEAD', allow(d), d).length, 1);
  });

  test('one bad commit among good ones is found, and only it', () => {
    const d = repo();
    commit(d, {});
    commit(d, { a: 'z@z' });
    commit(d, {});
    const bad = check('main', 'pr', allow(d), d);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].author, 'z@z');
  });

  test('an empty allow file fails loudly (it would otherwise reject everything or nothing)', () => {
    const d = repo();
    fs.writeFileSync(path.join(d, 'allow'), '# nothing\n');
    assert.throws(() => check('main', 'pr', path.join(d, 'allow'), d), /lists no address/);
  });

  test('the real allow file: repo address, web-flow, legacy clause with its date, no personal mailbox', () => {
    const real = parseAllow(fs.readFileSync(path.join(import.meta.dirname, '../../.github/commit-authors.allow'), 'utf8'));
    assert.ok(real.allowed.has('36335199+dipesh-om@users.noreply.github.com'));
    for (const a of real.allowed) assert.match(a, /@users\.noreply\.github\.com$/);
    assert.deepEqual([...real.committerOnly], ['noreply@github.com']);
    assert.deepEqual([...real.mergeBy], ['noreply@github.com']);
    assert.deepEqual([...real.legacy].sort(), ['a@b', 'r@x', 'v@l']);
    assert.equal(real.until, Date.parse('2026-11-25T02:30:00+05:30'));
  });

  test('the workflow runs from the BASE (pull_request_target), executes no PR code, token read-only, no secrets', () => {
    const raw = fs.readFileSync(path.join(import.meta.dirname, '../../.github/workflows/commit-authors.yml'), 'utf8');
    const y = raw.replace(/^\s*#.*$/gm, '').replace(/ #.*$/gm, '');
    assert.match(y, /^\s*pull_request_target:/m);
    assert.doesNotMatch(y, /^\s*pull_request:/m);
    assert.match(y, /permissions:\s*\n\s*contents: read/);
    assert.doesNotMatch(y, /secrets\./);
    assert.doesNotMatch(y, /\bref:/); // the default checkout of pull_request_target is the base branch: never the PR head
    assert.doesNotMatch(y, /npm |npx |yarn|pnpm|install|setup-node|\bmake\b/);
    assert.match(y, /git fetch --no-tags origin "refs\/pull\/\$PR\/head:refs\/remotes\/pr\/head"/);
    // the fetch of the PR head needs the job token (the private repo; persist-credentials is false): only that step has it, via git's env config
    assert.match(y, /GH_TOKEN: \$\{\{ github\.token \}\}/);
    assert.equal(y.match(/GH_TOKEN:/g).length, 1, 'the token is in exactly one step');
    assert.match(y, /GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
    assert.doesNotMatch(y, /persist-credentials: true/);
    assert.doesNotMatch(y, /\$\{\{ github\.(head_ref|event\.pull_request\.(title|body|head))/); // no PR-controlled text in the shell
    assert.match(y, /check-commit-authors\.mjs "origin\/\$BASE" refs\/remotes\/pr\/head \.github\/commit-authors\.allow/); // base list, base script, origin/<base>..<pr head>
    assert.match(y, /fetch-depth: 0/);
    assert.match(y, /BASE: \$\{\{ github\.event\.pull_request\.base\.ref \}\}/);
  });

  test('a PR that adds its own bad address to the list still fails: the list comes from the base', () => {
    const d = repo();
    fs.writeFileSync(path.join(d, 'allow'), `${ME}\n`);
    git(d, ['add', 'allow']);
    git(d, ['commit', '-q', '-m', 'list', '--no-gpg-sign']);
    git(d, ['checkout', '-q', 'main']);
    git(d, ['merge', '-q', '--ff-only', 'pr']); // the base now has the list
    git(d, ['checkout', '-q', 'pr']);
    fs.writeFileSync(path.join(d, 'allow'), `${ME}\nz@z\n`);
    git(d, ['add', 'allow']);
    git(d, ['commit', '-q', '-m', 'widen the list myself', '--no-gpg-sign'], { a: 'z@z', c: 'z@z' });
    const fromBase = path.join(d, 'base-allow');
    fs.writeFileSync(fromBase, git(d, ['show', 'main:allow'])); // what the workflow uses (its checkout IS the base)
    assert.equal(check('main', 'pr', fromBase, d).length, 1);
    assert.equal(check('main', 'pr', path.join(d, 'allow'), d).length, 0); // the PR's own edited list would have let it through
  });

  test('a .mailmap that maps the bad address onto an allowed one does not help: raw addresses', () => {
    const d = repo();
    fs.writeFileSync(path.join(d, '.mailmap'), `<${ME}> <r@x>\n`);
    git(d, ['add', '.mailmap']);
    git(d, ['commit', '-q', '-m', 'mailmap', '--no-gpg-sign']);
    commit(d, { a: 'r@x', c: 'r@x', date: '2026-12-01T10:00:00+05:30' });
    assert.equal(check('main', 'pr', allow(d), d).length, 1);
  });

  test('main moved on with a bad commit and the PR merges main in: a good merge passes, a merge committed by r@x fails on that merge only', () => {
    const d = repo();
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    commit(d, { a: 'r@x', c: 'r@x', date: '2026-12-01T10:00:00+05:30' }); // on main already: not the PR's
    git(d, ['checkout', '-q', 'pr']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge main into pr', 'main'], { date: '2026-12-01T11:00:00+05:30' });
    assert.deepEqual(check('main', 'pr', allow(d), d), []);
    git(d, ['reset', '-q', '--hard', 'HEAD~1']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge main into pr', 'main'], { a: 'r@x', c: 'r@x', date: '2026-12-01T11:00:00+05:30' });
    const bad = check('main', 'pr', allow(d), d);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].sha, git(d, ['rev-parse', 'HEAD']).trim().slice(0, 9));
  });

  test('main moved on with a bad commit and the PR has NOT merged it: the PR range does not include main-only commits (two dots, not three)', () => {
    const d = repo();
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    commit(d, { a: 'r@x', c: 'r@x', date: '2026-12-01T10:00:00+05:30' });
    assert.deepEqual(check('main', 'pr', allow(d), d), []);
  });

  test('an upper-case commit address passes; an empty range passes', () => {
    const d = repo();
    assert.deepEqual(check('main', 'pr', allow(d), d), []); // empty range
    commit(d, { a: ME.toUpperCase(), c: ME.toUpperCase() });
    assert.deepEqual(check('main', 'pr', allow(d), d), []);
  });

  test("the Update-branch merge as the human's noreply author with web-flow as committer passes", () => {
    const d = repo();
    commit(d, {});
    git(d, ['checkout', '-q', 'main']);
    git(d, ['merge', '-q', '--no-ff', '--no-gpg-sign', '-m', 'Merge branch main into pr', 'pr'], { a: ME, c: WEB });
    assert.deepEqual(check('HEAD~1', 'HEAD', allow(d), d), []);
  });

  test('run as a script: a path with spaces works, exit 1 names the commit, exit 0 when clean', () => {
    const d = repo();
    const dir = path.join(d, 'a dir');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'check.mjs');
    fs.copyFileSync(path.join(import.meta.dirname, 'check-commit-authors.mjs'), script);
    const run = () => spawnSync('node', [script, 'main', 'pr', allow(d)], { cwd: d, encoding: 'utf8' });
    assert.equal(run().status, 0);
    commit(d, { a: 'z@z', c: 'z@z' });
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /author z@z/);
  });
});
