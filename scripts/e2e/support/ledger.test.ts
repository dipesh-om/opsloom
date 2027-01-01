import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fixtureModuleKey, STALE_AFTER_MS } from './fixture-keys.ts';
import { ledgerName, otherRunLedgers, parseLedger, partitionStale, removeLines, type LedgerLine } from './ledger.ts';

const NOW = 1_790_000_000_000;
const line = (id: string, key: string): LedgerLine => ({ moduleId: id, moduleKey: key, tableIds: [`${id}-t1`, `${id}-t2`] });
const OLD = fixtureModuleKey('ab12cd34', 'aaaaaa', NOW - STALE_AFTER_MS - 5000);
const FRESH = fixtureModuleKey('ab12cd34', 'bbbbbb', NOW - 60_000);

describe('[ops-ui] e2e cleanup ledger', () => {
  test('parses one JSON line per fixture module, skipping blanks', () => {
    const text = `${JSON.stringify(line('m1', OLD))}\n\n${JSON.stringify(line('m2', FRESH))}\n`;
    assert.deepEqual(parseLedger(text).map((l) => l.moduleId), ['m1', 'm2']);
  });

  test('a malformed line is reported and skipped; the lines around it still parse', () => {
    const bad: string[] = [];
    const text = [JSON.stringify(line('m1', OLD)), '{not json', JSON.stringify({ moduleId: 3, tableIds: [] }), 'null', JSON.stringify(line('m2', FRESH))].join('\n');
    const lines = parseLedger(text, (_e, raw) => bad.push(raw));
    assert.deepEqual(lines.map((l) => l.moduleId), ['m1', 'm2']);
    assert.equal(bad.length, 3);
  });

  test('a line without a module key still parses (and is never stale)', () => {
    const [l] = parseLedger(JSON.stringify({ moduleId: 'm1', tableIds: ['t'] }));
    assert.equal(l.moduleKey, '');
    assert.deepEqual(partitionStale([l], NOW), { stale: [], kept: [l] });
  });

  test('stale scoping: only lines older than the threshold are removable', () => {
    const lines = [line('old', OLD), line('fresh', FRESH), line('other', 'sales')];
    const { stale, kept } = partitionStale(lines, NOW);
    assert.deepEqual(stale.map((l) => l.moduleId), ['old']);
    assert.deepEqual(kept.map((l) => l.moduleId), ['fresh', 'other']);
  });

  test('run scoping: the sweep reads every other run ledger and never this run own', () => {
    const names = [ledgerName('ab12cd34'), ledgerName('99999999'), 'notes.txt', '.gitkeep'];
    assert.deepEqual(otherRunLedgers(names, 'ab12cd34'), ['99999999.jsonl']);
    assert.deepEqual(otherRunLedgers(names, '00000000'), ['ab12cd34.jsonl', '99999999.jsonl']);
  });

  test('one bad line does not stop the rest, and is reported', async () => {
    const done: string[] = [];
    const errors: string[] = [];
    await removeLines(
      [line('m1', OLD), line('m2', OLD), line('m3', OLD)],
      async (l) => {
        if (l.moduleId === 'm2') throw new Error('boom');
        done.push(l.moduleId);
      },
      (l, err) => errors.push(`${l.moduleId}: ${(err as Error).message}`),
    );
    assert.deepEqual(done, ['m1', 'm3']);
    assert.deepEqual(errors, ['m2: boom']);
  });
});
