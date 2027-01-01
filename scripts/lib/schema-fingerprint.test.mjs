import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { FINGERPRINT_SQL, fingerprint, fingerprintDiff } from './schema-fingerprint.mjs';

describe('[platform] schema fingerprint', () => {
  test('same lines in any order give the same fingerprint', () => {
    assert.equal(fingerprint(['b', 'a', 'c']), fingerprint(['c', 'b', 'a']));
    assert.match(fingerprint(['a']), /^[0-9a-f]{64}$/);
  });

  test('one changed line changes the fingerprint', () => {
    assert.notEqual(fingerprint(['a', 'b']), fingerprint(['a', 'b2']));
    assert.notEqual(fingerprint(['a', 'b']), fingerprint(['a']));
  });

  test('diff lists added and removed lines with + and -', () => {
    assert.deepEqual(fingerprintDiff(['a', 'b'], ['b', 'c']), ['- a', '+ c']);
    assert.deepEqual(fingerprintDiff(['a'], ['a']), []);
    const many = Array.from({ length: 80 }, (_, i) => `l${i}`);
    assert.equal(fingerprintDiff(many, []).length, 50);
  });

  test('the SQL covers columns, functions, triggers, indexes and policies of the four schemas', () => {
    for (const w of ['pg_attribute', 'pg_proc', 'md5', 'pg_trigger', 'pg_indexes', 'pg_policies', 'identity', 'extensions', 'private', 'public']) assert.match(FINGERPRINT_SQL, new RegExp(w));
  });

  test('the SQL also covers constraints, enum labels, sequences, view definitions and function security', () => {
    for (const w of ['pg_get_constraintdef', 'pg_enum', 'enumlabel', 'pg_sequence', 'pg_get_viewdef', 'prosecdef', 'proconfig', 'provolatile']) assert.match(FINGERPRINT_SQL, new RegExp(w));
  });

  test('no "char" column is concatenated bare: citext adds ||(text, citext), which makes text || "char" ambiguous', () => {
    assert.doesNotMatch(FINGERPRINT_SQL, /\|\| p\.provolatile(?!::text)/);
  });

  // GATED: any database that has the citext extension (a baseline or a restored dump); the query must run there
  const url = process.env.FINGERPRINT_TEST_URL;
  test('the query runs on a database with citext installed', { skip: url ? false : 'set FINGERPRINT_TEST_URL to a database with the citext extension' }, async () => {
    const pg = (await import('pg')).default;
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      assert.ok((await c.query(FINGERPRINT_SQL)).rows.length > 0);
    } finally {
      await c.end();
    }
  });
});
