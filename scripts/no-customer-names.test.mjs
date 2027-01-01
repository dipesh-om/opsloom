// Guard: the old customer name and its record keys stay out of the repo (CLEAN2 Task 23). The allow-list
// (scripts/customer-names.allow) names each place that still has them and the task or part that removes it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRICT_PREFIXES, parseAllow, scan, staleAllow } from './lib/customer-names.mjs';
import { loadTerms, skipWithout } from './lib/forbidden-terms.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = (p, text) => ({ path: p, bytes: Buffer.from(text) });
// the guarded word is read from scripts/forbidden-terms.txt, which the public snapshot leaves out: the cases that need it skip there
const TERMS = loadTerms(ROOT);
const NAME = TERMS?.[0] ?? '';
// record keys are built, not spelled: the export scans this file too
const KEY = (prefix, n) => `${prefix}-${n}`;
const needTerms = { skip: skipWithout(TERMS) };

describe('[platform] no customer names outside the allow-list', () => {
  test('catches the name in any case, the domain and the workspace key', needTerms, () => {
    const hits = scan([
      file('a.txt', `x ${NAME.toUpperCase()} y`),
      file('b.txt', `mail@${NAME}.co.in`),
      file('c.txt', `${NAME}-operations and ${NAME}_operations and ${NAME}Table`),
    ], [], TERMS);
    assert.deepEqual(hits.map((h) => `${h.path}:${h.line}`), ['a.txt:1', 'b.txt:1', 'c.txt:1']);
  });

  test('catches a record key like a vehicle, hub or dp code', () => {
    const hits = scan([file('a.txt', ['ok', `row ${KEY('VEH', '0012')}`, `${KEY('HUB', '07')} here`, KEY('DP', '001'), KEY('VEH', '1')].join('\n'))], []);
    assert.deepEqual(hits.map((h) => [h.line, h.pattern]), [[2, 'record-keys'], [3, 'record-keys'], [4, 'record-keys']]);
  });

  test('catches the name in a file path', needTerms, () => {
    const hits = scan([file(`docs/${NAME}-notes.md`, 'clean')], [], TERMS);
    assert.deepEqual(hits, [{ path: `docs/${NAME}-notes.md`, line: null, pattern: 'name' }]);
  });

  test('catches the name inside a binary file', needTerms, () => {
    const bytes = Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(NAME.toUpperCase()), Buffer.from([0])]);
    assert.deepEqual(scan([{ path: 'x.bin', bytes }], [], TERMS), [{ path: 'x.bin', line: null, pattern: 'name' }]);
  });

  test('skips the guard\'s own files', needTerms, () => {
    assert.deepEqual(scan([file('scripts/customer-names.allow', NAME), file('scripts/lib/customer-names.mjs', NAME), file('scripts/forbidden-terms.txt', NAME), file('scripts/no-customer-names.test.mjs', NAME)], [], TERMS), []);
  });

  test('skips the internal docs folder', needTerms, () => {
    assert.deepEqual(scan([file(`${['docs', 'internal'].join('/')}/${NAME}.md`, `${NAME} ${KEY('VEH', '0012')}`)], [], TERMS), []);
  });

  test('allowed files are not reported; others are', needTerms, () => {
    const allow = parseAllow(`scripts/seed/**  # Task 24: demo seed\n`);
    const hits = scan([file('scripts/seed/a.mjs', NAME), file('scripts/other.mjs', NAME)], allow, TERMS);
    assert.deepEqual(hits.map((h) => h.path), ['scripts/other.mjs']);
  });

  test('an allow-list line without a reason is refused', () => {
    assert.throws(() => parseAllow('scripts/seed/**\n'), /reason/);
    assert.throws(() => parseAllow('scripts/seed/**  #   \n'), /reason/);
    assert.deepEqual(parseAllow('# comment\n\nx/**  # part 4: docs\n'), [{ glob: 'x/**', reason: 'part 4: docs' }]);
  });

  test('a stale allow-list entry fails', needTerms, () => {
    const allow = parseAllow('a/**  # Task 1: a\nb/**  # Task 2: b\n');
    assert.deepEqual(staleAllow(allow, [file('a/x.txt', NAME), file('b/y.txt', 'clean')], TERMS), ['b/**']);
  });

  test('repo: no unallowed hit, and no stale allow-list entry', () => {
    const paths = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
    const files = paths.filter((p) => fs.existsSync(path.join(ROOT, p))).map((p) => ({ path: p, bytes: fs.readFileSync(path.join(ROOT, p)) }));
    const allow = parseAllow(fs.readFileSync(path.join(ROOT, 'scripts/customer-names.allow'), 'utf8'));
    const hits = scan(files, allow, TERMS);
    assert.deepEqual([...new Set(hits.map((h) => h.path))], [], `${hits.length} hit(s) outside the allow-list, in these files`);
    // without the terms (public CI) the name cannot hit, so every entry would look stale
    if (TERMS) assert.deepEqual(staleAllow(allow, files, TERMS), [], 'allow-list entries that match nothing');
  });

  test('no guard file names a forbidden term', needTerms, () => {
    const re = new RegExp(TERMS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');
    const all = execFileSync('git', ['ls-files', '-z', 'scripts'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
    const guards = all.filter((p) => /^scripts\/[^/]+\.test\.mjs$/.test(p) || p.startsWith('scripts/docs/') || /^scripts\/lib\/(customer-names|no-infra-names|forbidden-terms)\.mjs$/.test(p))
      .filter((p) => fs.existsSync(path.join(ROOT, p)));
    const named = guards.filter((p) => re.test(p) || re.test(fs.readFileSync(path.join(ROOT, p), 'utf8')));
    assert.deepEqual(named, [], 'guard files that spell a forbidden term (read it from scripts/forbidden-terms.txt)');
  });

  test('the allow-list names no scripts/ or apps/ entry once Task 24 turns the strict check on', { todo: 'Task 24: STRICT_PREFIXES entries must be gone' }, () => {
    const allow = parseAllow(fs.readFileSync(path.join(ROOT, 'scripts/customer-names.allow'), 'utf8'));
    assert.deepEqual(allow.filter((a) => STRICT_PREFIXES.some((p) => a.glob.startsWith(p))), []);
  });
});
