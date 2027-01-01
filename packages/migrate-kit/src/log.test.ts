import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LogError, createLogger } from './log.ts';

// All data here is fictional. The logger takes ids, counts, codes and seconds only; anything else is a bug (strict) or is dropped (production).

const capture = (strict: boolean) => {
  const lines: string[] = [];
  return { lines, log: createLogger({ strict, write: (l) => lines.push(l) }) };
};

describe('[platform] migrate-kit log sanitizer', () => {
  test('log_accepts_ids_counts_codes_seconds', () => {
    const { lines, log } = capture(true);
    log.info('step.done', { ids: ['0b1d2c3e-1111-4222-8333-444455556666', 'customers', '42'], counts: { read: 10, sent: 9 }, codes: ['skipped_mapping'], seconds: 1.5 });
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]!), { event: 'step.done', ids: ['0b1d2c3e-1111-4222-8333-444455556666', 'customers', '42'], counts: { read: 10, sent: 9 }, codes: ['skipped_mapping'], seconds: 1.5 });
  });

  test('log_rejects_row_values', () => {
    const { lines, log } = capture(true);
    const bad: unknown[] = [
      { ids: ['ana@example.test'] }, // an email is a value, not an id
      { ids: ['Ana Test'] }, // spaces
      { ids: ['x'.repeat(65)] }, // too long to be an id
      { ids: [42] }, // not text
      { counts: { read: 1.5 } },
      { counts: { read: -1 } },
      { counts: { read: Number.MAX_SAFE_INTEGER + 1 } },
      { counts: { read: '3' } },
      { counts: { 'Ana Test': 1 } }, // a key is not a place for text
      { codes: ['Ana Test'] },
      { codes: ['connection refused at 10.0.0.1'] },
      { seconds: Number.NaN },
      { seconds: -1 },
      { seconds: '3' },
      { name: 'Ana Test' }, // unknown field
      { row: { id: 1 } },
      { ids: 'abc' }, // not a list
    ];
    for (const fields of bad) assert.throws(() => log.info('step.done', fields as never), LogError, JSON.stringify(fields));
    assert.throws(() => log.info('Has Space', {}), LogError);
    assert.throws(() => log.info('step.done', null as never), LogError);
    assert.deepEqual(lines, []); // nothing was written by a refused call
  });

  test('log_drops_bad_fields_in_production', () => {
    const { lines, log } = capture(false);
    log.info('step.done', { ids: ['ana@example.test', 'customers'], counts: { read: 3, bad: 1.5 }, codes: ['Ana Test'], seconds: 2, name: 'Ana Test' } as never);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]!), { event: 'step.done', ids: ['customers'], counts: { read: 3 }, seconds: 2 });
    assert.ok(!lines[0]!.includes('Ana') && !lines[0]!.includes('@'));
    log.info('Has Space', { counts: { read: 1 } }); // a bad event name drops the whole line, it is never echoed
    assert.equal(lines.length, 1);
  });

  test('log_strict_defaults_off_only_in_production', () => {
    const was = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'test';
      assert.throws(() => createLogger({ write: () => {} }).info('x', { name: 'v' } as never), LogError);
      process.env.NODE_ENV = 'production';
      assert.doesNotThrow(() => createLogger({ write: () => {} }).info('x', { name: 'v' } as never));
    } finally {
      if (was === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = was;
    }
  });

  test('log_sources_holds_config_names_only', () => {
    const { lines, log } = capture(false);
    log.info('step.failed', { ids: ['customers'], codes: ['source_refused'], sources: ['nest', 'mysql://u:pw@db.example.test/x', 'Nest Db'] });
    assert.deepEqual(JSON.parse(lines[0]!), { event: 'step.failed', ids: ['customers'], codes: ['source_refused'], sources: ['nest'] });
    assert.throws(() => capture(true).log.info('step.failed', { sources: ['db.example.test:5432'] }), LogError);
  });
});
