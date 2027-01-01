import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { checkHashKey, DeltaError, deltaPlan, HASH_KEY_LENGTH, HASH_KEY_RULE, hashRow, isLegacyHash, shiftTimestampText, type DeltaItem, type DeltaSpec } from './delta.ts';
import type { Control } from './control.ts';
import { cases, pgUrl } from './control.testkit.ts';
import type { KeysetQuery, Row, Source } from './sources/source.ts';

// The same delta behaviour is checked on both control stores (memory always, Postgres when MIGKIT_PG_URL is set; CI requires it).
// All data here is fictional.

const query: KeysetQuery = { table: 'person', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const at = (hhmm: string, day = '2026-03-10'): string => `${day} ${hhmm}:00+00`;
/** placeholder row hash keys (never real secrets): 32+ characters */
// placeholder test keys in the required form (64 hex characters), not secrets
const KEY = '0123456789abcdef'.repeat(4);
const KEY2 = 'fedcba9876543210'.repeat(4);
/** Every form of key the one check refuses, with the code it gives. None is trimmed into a good key; none is long-enough-but-not-64. */
const BAD_KEYS: [unknown, 'hash_key_missing' | 'hash_key_invalid'][] = [
  [undefined, 'hash_key_missing'],
  [null, 'hash_key_missing'],
  ['', 'hash_key_missing'],
  [KEY.slice(0, 63), 'hash_key_invalid'], // 63
  [`${KEY}0`, 'hash_key_invalid'], // 65
  [`${KEY}${KEY}`, 'hash_key_invalid'], // 128: long enough is not enough
  ['k'.repeat(64), 'hash_key_invalid'], // 64 but not hex
  [`${KEY.slice(0, 63)}g`, 'hash_key_invalid'], // one non-hex character
  [`${KEY}\n`, 'hash_key_invalid'], // a trailing newline (as from a file)
  [`${KEY.slice(0, 63)}\n`, 'hash_key_invalid'],
  [` ${KEY}`, 'hash_key_invalid'], // a leading space
  [` ${KEY.slice(1)}`, 'hash_key_invalid'],
  [`${KEY} `, 'hash_key_invalid'],
  [' '.repeat(64), 'hash_key_invalid'],
  ['x'.repeat(40), 'hash_key_invalid'], // the old rule (32 or more of anything) passed this
  [42, 'hash_key_invalid'],
  [Buffer.from(KEY), 'hash_key_invalid'], // not a string
  [{ toString: () => KEY }, 'hash_key_invalid'],
];
/** The pieces of a key an error text must not hold. */
const keyParts = (k: unknown): string[] => (typeof k === 'string' && k.trim() !== '' ? [k, k.trim(), k.trim().slice(0, 16), k.trim().slice(-16)] : []);
/** the unkeyed md5 an earlier kit version stored for a row: canonical JSON of the query's columns */
const legacyMd5 = (q: KeysetQuery, row: Row): string => createHash('md5').update(JSON.stringify(Object.fromEntries([...q.columns].sort().map((c) => [c, row[c] ?? null])))).digest('hex');

/** A table in memory that serves keyset batches of 3, honours `since`, and remembers what it was asked. */
function fakeSource(rows: Row[], size = 3) {
  const asked: { since?: string; after?: unknown }[] = [];
  const source: Source = {
    batches(q, after) {
      asked.push({ since: q.since?.value, after });
      const order = (a: Row, b: Row): number => (q.updatedAt === undefined ? 0 : String(a[q.updatedAt]).localeCompare(String(b[q.updatedAt]))) || Number(a[q.id]) - Number(b[q.id]);
      let todo = [...rows].sort(order).filter((r) => q.since === undefined || String(r[q.since.column]) >= q.since.value);
      if (after !== undefined) todo = todo.filter((r) => order(r, { [q.id]: after.id, ...(q.updatedAt === undefined ? {} : { [q.updatedAt]: after.updatedAt }) }) > 0);
      return (async function* () {
        for (let i = 0; i < todo.length; i += size) yield todo.slice(i, i + size).map((r) => ({ ...r }));
      })();
    },
    watermark(q, row) {
      return { id: row[q.id] as number, ...(q.updatedAt === undefined ? {} : { updatedAt: row[q.updatedAt] as string }) };
    },
    async close() {},
  };
  return { source, rows, asked };
}

/** Pull every item, confirming each as a runner does after the target accepts it. */
async function drain(it: AsyncIterable<DeltaItem>, confirm = true): Promise<DeltaItem[]> {
  const out: DeltaItem[] = [];
  for await (const item of it) {
    out.push(item);
    if (confirm) await item.confirm();
  }
  return out;
}
const upserted = (items: DeltaItem[]): number[] => items.flatMap((i) => ('upsert' in i ? i.upsert.map((r) => Number(r.id)) : [])).sort((a, b) => a - b);
const deleted = (items: DeltaItem[]): string[] => items.flatMap((i) => ('deleted' in i ? i.deleted : []));

const people = (): Row[] => [
  { id: 1, name: 'Ana Test', updated_at: at('10:00') },
  { id: 2, name: 'Bo Test', updated_at: at('10:05') },
  { id: 3, name: 'Cy Test', updated_at: at('10:10') },
  { id: 4, name: 'Di Test', updated_at: at('10:20') },
];

describe('[platform] migrate-kit delta engine helpers', () => {
  test('the_postgres_leg_ran_when_required', () => {
    if (process.env.MIGKIT_PG_REQUIRED === '1') assert.ok(pgUrl !== undefined && cases.some((c) => c.name === 'postgres'));
  });

  test('shift_timestamp_text_keeps_the_sources_own_format', () => {
    assert.equal(shiftTimestampText('2026-03-10 10:20:00+00', 15), '2026-03-10 10:05:00+00');
    assert.equal(shiftTimestampText('2026-03-10 10:05:00.123456+05:30', 15), '2026-03-10 09:50:00.123456+05:30');
    assert.equal(shiftTimestampText('2026-03-10 00:10:00', 15), '2026-03-09 23:55:00'); // a zone-less value stays zone-less, across midnight
    assert.equal(shiftTimestampText('2026-03-10T10:20:00.5Z', 15), '2026-03-10T10:05:00.5Z');
    assert.equal(shiftTimestampText('2026-03-10 10:20:00+00', 0), '2026-03-10 10:20:00+00');
    for (const bad of ['', 'yesterday', '2026-13-40 10:20:00', '10:20:00', '2026-03-10', "2026-03-10 10:20:00'; drop table x"]) {
      assert.throws(() => shiftTimestampText(bad, 15), DeltaError, bad);
    }
  });

  test('row_hash_ignores_key_order_and_unqueried_columns_but_not_values', () => {
    const base = hashRow(query, { id: 1, name: 'Ana Test', updated_at: at('10:00') }, KEY);
    assert.match(base, /^h2:[0-9a-f]{64}$/);
    assert.equal(hashRow(query, { updated_at: at('10:00'), name: 'Ana Test', id: 1, extra: 'not selected' }, KEY), base);
    assert.notEqual(hashRow(query, { id: 1, name: 'Ana Tesr', updated_at: at('10:00') }, KEY), base);
    assert.notEqual(hashRow(query, { id: 1, name: null, updated_at: at('10:00') }, KEY), hashRow(query, { id: 1, name: '', updated_at: at('10:00') }, KEY));
    assert.notEqual(hashRow(query, { id: 1, name: '1', updated_at: at('10:00') }, KEY), hashRow(query, { id: 1, name: 1, updated_at: at('10:00') }, KEY)); // text "1" is not number 1
    assert.equal(hashRow(query, { id: 1n, name: 'x', updated_at: at('10:00') }, KEY), hashRow(query, { id: '1', name: 'x', updated_at: at('10:00') }, KEY)); // bigint reads as text
    assert.equal(hashRow({ ...query, columns: ['id', 'seen'] }, { id: 1, seen: new Date('2026-03-10T10:00:00.000Z') }, KEY), hashRow({ ...query, columns: ['id', 'seen'] }, { id: 1, seen: '2026-03-10T10:00:00.000Z' }, KEY));
  });

  test('row_hash_is_keyed_hmac_sha256_with_a_version_prefix', () => {
    const row = { id: 1, name: 'Ana Test', updated_at: at('10:00') };
    const h = hashRow(query, row, KEY);
    assert.match(h, /^h2:[0-9a-f]{64}$/);
    assert.equal(h.length, 67);
    assert.equal(hashRow(query, { ...row }, KEY), h); // deterministic for one key
    assert.notEqual(hashRow(query, row, KEY2), h); // another key, another hash
    assert.notEqual(hashRow(query, { ...row, id: 2 }, KEY), h); // another row, another hash
    // exactly HMAC-SHA256 of the canonical JSON: not the unkeyed md5 (or sha256) an attacker could recompute from a guessed value
    const canonical = JSON.stringify({ id: 1, name: 'Ana Test', updated_at: at('10:00') });
    assert.equal(h, `h2:${createHmac('sha256', KEY).update(canonical).digest('hex')}`);
    assert.equal(legacyMd5(query, row), createHash('md5').update(canonical).digest('hex'));
    assert.ok(!h.includes(legacyMd5(query, row)), 'the hash must not be (or contain) the md5 of the canonical JSON');
    assert.ok(!h.includes(createHash('sha256').update(canonical).digest('hex')), 'the hash must be keyed');
    // only a key of exactly 64 hex characters, as given; any other throws and the error never holds the key
    for (const [bad, code] of BAD_KEYS) {
      assert.throws(() => hashRow(query, row, bad as string), (e: unknown) => e instanceof DeltaError && e.message === `${code}: ${HASH_KEY_RULE}` && keyParts(bad).every((p) => !e.message.includes(p)), String(bad));
    }
    assert.equal(hashRow(query, row, KEY.toUpperCase()).length, 3 + 64); // hex of either case
    assert.notEqual(hashRow(query, row, KEY.toUpperCase()), h); // used as given (its UTF-8 bytes), not hex-decoded
    assert.equal(h, `h2:${createHmac('sha256', Buffer.from(KEY, 'utf8')).update(canonical).digest('hex')}`);
    assert.equal(isLegacyHash(legacyMd5(query, row)), true);
    assert.equal(isLegacyHash(h), false);
    assert.equal(isLegacyHash(undefined), false);
  });

  test('a_delta_needs_a_hash_key', () => {
    const s = fakeSource([]).source;
    for (const [hashKey, code] of BAD_KEYS) {
      assert.throws(
        () => deltaPlan({ id: 'people', delta: { strategy: 'keydiff', query } }, s, {} as Control, { runId: 'r', hashKey: hashKey as string }),
        (e: unknown) => e instanceof DeltaError && e.message === `people: ${code}: ${HASH_KEY_RULE}` && keyParts(hashKey).every((p) => !e.message.includes(p)),
        String(hashKey),
      );
    }
  });

  test('the_hash_key_check_takes_exactly_64_hex_characters_as_given', () => {
    assert.equal(HASH_KEY_LENGTH, 64);
    assert.equal(HASH_KEY_RULE, 'MIG_HASH_KEY must be exactly 64 hex characters');
    for (const good of [KEY, KEY2, KEY.toUpperCase(), 'a'.repeat(64), '0'.repeat(64)]) assert.equal(checkHashKey(good), 'ok', good);
    for (const [bad, code] of BAD_KEYS) assert.equal(checkHashKey(bad), code, JSON.stringify(String(bad)));
    // each length but 64, of valid hex
    for (let n = 0; n <= 130; n++) assert.equal(checkHashKey('a'.repeat(n)), n === 64 ? 'ok' : n === 0 ? 'hash_key_missing' : 'hash_key_invalid', String(n));
    // a single bad character in each position
    for (let i = 0; i < 64; i++) for (const c of ['g', ' ', '\n', '-', 'é']) assert.equal(checkHashKey(KEY.slice(0, i) + c + KEY.slice(i + 1)), 'hash_key_invalid', `${i} ${JSON.stringify(c)}`);
    // the result is a code only
    assert.ok(!String(checkHashKey(`${KEY}\n`)).includes(KEY.slice(0, 8)));
  });

  test('delta_specs_are_validated_where_they_are_written', () => {
    const s = fakeSource([]).source;
    const control = {} as Control;
    const plan = (delta: unknown, q: KeysetQuery = query) => () => deltaPlan({ id: 'people', delta: { ...(delta as object), query: q } as DeltaSpec }, s, control, { runId: 'r', hashKey: KEY });
    assert.throws(plan({ strategy: 'sideways' }), DeltaError);
    assert.throws(plan({ strategy: 'watermark' }, { table: 'person', columns: ['id'], id: 'id' }), /updatedAt/); // no change-time column to follow
    for (const overlapMinutes of [-1, 1.5, 1441, Number.NaN, '15']) assert.throws(plan({ strategy: 'watermark', overlapMinutes }), /overlapMinutes/);
    for (const weeks of [0, 0.5, 521, Number.NaN, '6']) assert.throws(plan({ strategy: 'window', column: 'updated_at', weeks }), /weeks/);
    assert.throws(plan({ strategy: 'window' }), /column/);
    for (const allowMassDelete of ['true', 1, null]) assert.throws(plan({ strategy: 'keydiff', allowMassDelete }), /allowMassDelete/); // a string is not a yes
    for (const maxDeletedFraction of [0, -0.1, 1.1, Number.NaN]) assert.throws(plan({ strategy: 'keydiff', maxDeletedFraction }), /maxDeletedFraction/);
    assert.throws(() => deltaPlan({ id: 'Bad Id', delta: { strategy: 'keydiff', query } }, s, control, { runId: 'r', hashKey: KEY }), DeltaError);
    assert.throws(() => deltaPlan({ id: 'people', delta: { strategy: 'keydiff', query } }, s, control, { runId: '', hashKey: KEY }), DeltaError);
  });
});

for (const c of cases) {
  describe(`[platform] migrate-kit delta engine (${c.name})`, () => {
    const setup = async (t: { after(fn: () => Promise<void>): void }): Promise<Control> => {
      const { control, done } = await c.make();
      t.after(done);
      return control;
    };
    const plan = (control: Control, src: Source, delta: DeltaSpec, runId: string, now?: () => Date) => deltaPlan({ id: 'people', delta }, src, control, { runId, now, hashKey: KEY });

    test('watermark_overlap_catches_late_commits', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const wm: DeltaSpec = { strategy: 'watermark', query };
      const run1 = await control.startRun('delta');
      assert.deepEqual(upserted(await drain(plan(control, s.source, wm, run1))), [1, 2, 3, 4]); // nothing known yet: everything
      assert.equal(s.asked[0]!.since, undefined);
      await control.finishRun(run1, 'succeeded');

      // a transaction that began before the checkpoint commits late, stamped 10:12 although the checkpoint is at 10:20
      s.rows.push({ id: 5, name: 'Ed Test', updated_at: at('10:12') });
      const run2 = await control.startRun('delta');
      const second = await drain(plan(control, s.source, wm, run2));
      assert.equal(s.asked.at(-1)!.since, at('10:05')); // read from 15 minutes before the checkpoint
      assert.deepEqual(upserted(second), [5]); // the late row, and not the re-read rows 2-4 (their hashes match)
      await control.finishRun(run2, 'succeeded');

      // the overlap is the whole guard: without it the late row is missed, and one older than the overlap is not seen either
      const bare = fakeSource([...people(), { id: 6, name: 'Flo Test', updated_at: at('10:12') }]);
      const none = await control.startRun('delta');
      assert.deepEqual(upserted(await drain(plan(control, bare.source, { strategy: 'watermark', query, overlapMinutes: 0 }, none))), [6].filter(() => false));
      bare.rows.push({ id: 7, name: 'Gus Test', updated_at: at('09:00') });
      assert.deepEqual(upserted(await drain(plan(control, bare.source, wm, none))), [6]); // 10:12 is inside the default overlap; 09:00 is far outside
    });

    test('keydiff_reports_deleted', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      const run1 = await control.startRun('delta');
      assert.deepEqual(deleted(await drain(plan(control, s.source, kd, run1))), []);
      s.rows.splice(2, 1); // id 3 is gone from the legacy table
      const run2 = await control.startRun('delta', { takeover: true });
      const items = await drain(plan(control, s.source, kd, run2));
      assert.deepEqual(deleted(items), ['3']);
      assert.deepEqual(upserted(items), []);
      assert.deepEqual([...(await control.rowHashes('people', ['1', '2', '3', '4'])).keys()].sort(), ['1', '2', '4']); // confirmed, so forgotten
      assert.deepEqual(deleted(await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })))), []); // reported once
    });

    test('a_run_that_is_not_running_gets_no_batch_and_stores_no_hash', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const old = await control.startRun('delta');
      const live = await control.startRun('delta', { takeover: true }); // `old` was aborted by the takeover
      await control.finishRun(live, 'succeeded');
      const specs: DeltaSpec[] = [{ strategy: 'watermark', query }, { strategy: 'keydiff', query }, { strategy: 'window', query: { table: 'visit', columns: ['id', 'updated_at'], id: 'id' }, column: 'updated_at' }];
      for (const spec of specs) {
        for (const runId of [old, live, '00000000-0000-4000-8000-000000000000', 'not-a-run']) {
          const yielded: DeltaItem[] = [];
          await assert.rejects(
            (async () => {
              for await (const item of plan(control, s.source, spec, runId)) yielded.push(item);
            })(),
            DeltaError,
            `${spec.strategy} ${runId}`,
          );
          assert.equal(yielded.length, 0);
        }
      }
      assert.equal(s.asked.length, 0); // the source was not even read
      assert.equal((await control.rowHashes('people', ['1', '2', '3', '4'])).size, 0);
    });

    test('rows_the_target_refused_are_offered_again', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      const run1 = await control.startRun('delta');
      for await (const item of plan(control, s.source, kd, run1)) await item.confirm({ notAccepted: ['2', '3'].filter((id) => 'upsert' in item && item.upsert.some((r) => String(r.id) === id)) });
      assert.deepEqual([...(await control.rowHashes('people', ['1', '2', '3', '4'])).keys()].sort(), ['1', '4']); // 2 and 3 were refused: no hash
      const run2 = await control.startRun('delta', { takeover: true });
      assert.deepEqual(upserted(await drain(plan(control, s.source, kd, run2))), [2, 3]); // only they come back
      // the same for deletes: a refused delete keeps its hash, so the key is reported again
      s.rows.splice(0, 2);
      const run3 = await control.startRun('delta', { takeover: true });
      const gone = await drain(plan(control, s.source, { ...kd, allowMassDelete: true }, run3), false);
      assert.deepEqual(deleted(gone), ['1', '2']);
      await gone.find((i) => 'deleted' in i)!.confirm({ notAccepted: ['2'] });
      assert.deepEqual([...(await control.rowHashes('people', ['1', '2'])).keys()], ['2']);
      // naming an id that is not in the batch is a runner bug
      const bad = await control.startRun('delta', { takeover: true });
      const it = plan(control, s.source, { ...kd, allowMassDelete: true }, bad)[Symbol.asyncIterator]();
      const first = await it.next();
      assert.ok(!first.done);
      await assert.rejects(first.value.confirm({ notAccepted: ['999'] }), DeltaError);
      await assert.rejects(first.value.confirm({ notAccepted: 'x' as unknown as string[] }), DeltaError);
    });

    test('a_delete_that_was_not_confirmed_is_reported_again', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      await drain(plan(control, s.source, { strategy: 'keydiff', query }, await control.startRun('delta')));
      s.rows.pop();
      const again = await control.startRun('delta', { takeover: true });
      assert.deepEqual(deleted(await drain(plan(control, s.source, { strategy: 'keydiff', query }, again), false)), ['4']); // the runner died before confirming
      assert.deepEqual(deleted(await drain(plan(control, s.source, { strategy: 'keydiff', query }, again))), ['4']);
    });

    test('keydiff_refuses_a_mass_delete', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      await drain(plan(control, s.source, kd, await control.startRun('delta')));
      const kept = s.rows.splice(1, 3); // 3 of 4 keys vanish: a broken filter or the wrong database, not real deletes
      const run = await control.startRun('delta', { takeover: true });
      await assert.rejects(drain(plan(control, s.source, kd, run)), DeltaError);
      assert.equal((await control.rowHashes('people', ['2', '3', '4'])).size, 3); // nothing was forgotten
      assert.deepEqual(deleted(await drain(plan(control, s.source, { ...kd, allowMassDelete: true }, run))), ['2', '3', '4']);
      // an empty read of a table that had rows is the same mistake, only more so
      s.rows.length = 0;
      await assert.rejects(drain(plan(control, s.source, kd, run)), DeltaError);
      s.rows.push(...kept);
    });

    test('keydiff_refuses_an_empty_read_even_at_a_fraction_of_one', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query, maxDeletedFraction: 1 }; // the fraction rule alone would allow deleting everything
      await drain(plan(control, s.source, kd, await control.startRun('delta')));
      s.rows.length = 0;
      await assert.rejects(drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true }))), DeltaError);
      assert.equal((await control.rowHashes('people', ['1', '2', '3', '4'])).size, 4);
    });

    test('keydiff_deletes_in_chunks_of_5000', async (t) => {
      const control = await setup(t);
      const many = Array.from({ length: 12_000 }, (_, i) => ({ id: i + 1, name: `P${i + 1}`, updated_at: at('10:00') }));
      const s = fakeSource([...many], 5000);
      const kd: DeltaSpec = { strategy: 'keydiff', query, allowMassDelete: true };
      await drain(plan(control, s.source, kd, await control.startRun('delta')));
      s.rows.length = 0;
      s.rows.push(many[0]!);
      const items = await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })));
      assert.deepEqual(items.map((i) => ('deleted' in i ? i.deleted.length : -1)), [5000, 5000, 1999]);
      assert.equal(new Set(deleted(items)).size, 11_999);
    });

    test('window_reloads_last_6_weeks', async (t) => {
      const control = await setup(t);
      const win: DeltaSpec = { strategy: 'window', query: { table: 'visit', columns: ['id', 'note', 'seen_on'], id: 'id' }, column: 'seen_on' };
      const day = (n: number): string => new Date(Date.UTC(2026, 2, 10) - n * 86_400_000).toISOString().slice(0, 10) + ' 00:00:00';
      const s = fakeSource([
        { id: 1, note: 'old', seen_on: day(50) }, // older than 6 weeks (42 days): never reloaded
        { id: 2, note: 'recent a', seen_on: day(41) },
        { id: 3, note: 'recent b', seen_on: day(3) },
        { id: 4, note: 'edge', seen_on: day(42) }, // exactly the cutoff: included
      ]);
      const now = () => new Date('2026-03-10T00:00:00.000Z');
      const first = await drain(plan(control, s.source, win, await control.startRun('delta'), now));
      assert.equal(s.asked[0]!.since, day(42));
      assert.deepEqual(upserted(first), [2, 3, 4]);
      s.rows[2]!.note = 'recent b, edited'; // an edit inside the window is picked up on the next reload; unchanged rows are not re-sent
      s.rows[0]!.note = 'old, edited'; // outside the window it is not
      assert.deepEqual(upserted(await drain(plan(control, s.source, win, await control.startRun('delta', { takeover: true }), now))), [3]);
      // a different width, and the clock moving on, move the cutoff
      await drain(plan(control, s.source, { ...win, weeks: 1 }, await control.startRun('delta', { takeover: true }), now));
      assert.equal(s.asked.at(-1)!.since, day(7));
    });

    test('hash_skips_unchanged_and_catches_silent_edit', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      const first = await drain(plan(control, s.source, kd, await control.startRun('delta')));
      assert.deepEqual(upserted(first), [1, 2, 3, 4]);
      assert.deepEqual(upserted(await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })))), []); // all unchanged: nothing sent
      s.rows[1]!.name = 'Bo Test (edited without touching updated_at)'; // a silent edit: the change time did not move
      assert.deepEqual(upserted(await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })))), [2]);
      assert.equal((await control.rowHashes('people', ['2'])).get('2'), hashRow(query, s.rows[1]!, KEY));
    });

    test('a_legacy_md5_is_never_equal_the_row_goes_again_and_its_hash_is_replaced', async (t) => {
      const made = await c.make();
      t.after(made.done);
      const control = made.control;
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      const first = await drain(plan(control, s.source, kd, await control.startRun('delta')));
      assert.equal(first.reduce((n, i) => n + ('upsert' in i ? i.legacyHashes : 0), 0), 0); // nothing legacy yet
      // rows 1 and 3 hold what an earlier kit version stored: the unkeyed md5 of the very same (unchanged) row
      for (const r of [s.rows[0]!, s.rows[2]!]) await made.seedRowHash('people', String(r.id), legacyMd5(query, r));
      assert.equal(isLegacyHash((await control.rowHashes('people', ['1'])).get('1')), true); // read back as legacy
      const again = await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })));
      assert.deepEqual(upserted(again), [1, 3]); // treated as changed even though the row is not
      assert.equal(again.reduce((n, i) => n + ('upsert' in i ? i.legacyHashes : 0), 0), 2);
      const stored = await control.rowHashes('people', ['1', '3']);
      assert.equal(stored.get('1'), hashRow(query, s.rows[0]!, KEY)); // overwritten by the keyed hash once accepted
      assert.equal(stored.get('3'), hashRow(query, s.rows[2]!, KEY));
      assert.deepEqual(upserted(await drain(plan(control, s.source, kd, await control.startRun('delta', { takeover: true })))), []); // and now skipped
      // a legacy row that is not accepted keeps its legacy value and comes back
      await made.seedRowHash('people', '2', legacyMd5(query, s.rows[1]!));
      const run = await control.startRun('delta', { takeover: true });
      for await (const item of plan(control, s.source, kd, run)) await item.confirm('upsert' in item ? { notAccepted: item.upsert.map((r) => String(r.id)) } : undefined);
      assert.equal((await control.rowHashes('people', ['2'])).get('2'), legacyMd5(query, s.rows[1]!));
    });

    test('a_changed_key_makes_every_row_changed_once', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const kd: DeltaSpec = { strategy: 'keydiff', query };
      const withKey = (hashKey: string, runId: string) => deltaPlan({ id: 'people', delta: kd }, s.source, control, { runId, hashKey });
      assert.deepEqual(upserted(await drain(withKey(KEY, await control.startRun('delta')))), [1, 2, 3, 4]);
      assert.deepEqual(upserted(await drain(withKey(KEY, await control.startRun('delta', { takeover: true })))), []); // same key: unchanged rows skipped
      const rotated = await drain(withKey(KEY2, await control.startRun('delta', { takeover: true })));
      assert.deepEqual(upserted(rotated), [1, 2, 3, 4]); // a new key: every row once
      assert.equal(rotated.reduce((n, i) => n + ('upsert' in i ? i.legacyHashes : 0), 0), 0); // not legacy, just another key
      assert.deepEqual(upserted(await drain(withKey(KEY2, await control.startRun('delta', { takeover: true })))), []);
      assert.deepEqual(deleted(rotated), []); // deletion is by id only: a new key deletes nothing
    });

    test('a_batch_that_was_not_confirmed_is_sent_again_and_does_not_advance_the_checkpoint', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const wm: DeltaSpec = { strategy: 'watermark', query };
      const run = await control.startRun('delta');
      const it = plan(control, s.source, wm, run)[Symbol.asyncIterator]();
      const first = await it.next(); // the target never answers: no confirm
      assert.ok(!first.done && 'upsert' in first.value);
      assert.equal(await control.lastCheckpoint('people'), undefined);
      assert.equal((await control.rowHashes('people', ['1'])).size, 0);
      await assert.rejects(it.next(), DeltaError); // asking for more before confirming is a runner bug, and is refused
      const retry = await control.startRun('delta', { takeover: true });
      assert.deepEqual(upserted(await drain(plan(control, s.source, wm, retry))), [1, 2, 3, 4]); // the whole thing is sent again
    });

    test('unchanged_batches_still_advance_the_checkpoint', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const wm: DeltaSpec = { strategy: 'watermark', query };
      await drain(plan(control, s.source, wm, await control.startRun('delta')));
      const before = await control.lastCheckpoint('people');
      assert.deepEqual(before?.watermark, { id: 4, updatedAt: at('10:20') });
      s.rows.push({ id: 5, name: 'Ed Test', updated_at: at('11:00') });
      const run = await control.startRun('delta', { takeover: true });
      await drain(plan(control, s.source, wm, run));
      const after = await control.lastCheckpoint('people');
      assert.deepEqual(after?.watermark, { id: 5, updatedAt: at('11:00') });
      assert.ok(after!.rowsDone > before!.rowsDone);
      // every row unchanged, still re-read inside the overlap: the checkpoint is rewritten at the same place
      await drain(plan(control, s.source, wm, await control.startRun('delta', { takeover: true })));
      assert.deepEqual((await control.lastCheckpoint('people'))?.watermark, { id: 5, updatedAt: at('11:00') });
    });

    test('watermark_needs_a_checkpoint_it_can_follow', async (t) => {
      const control = await setup(t);
      const s = fakeSource(people());
      const run = await control.startRun('delta');
      await control.checkpoint(run, 'people', { id: 3 }, 3); // an id-only checkpoint, e.g. from a plain bulk load
      await assert.rejects(drain(plan(control, s.source, { strategy: 'watermark', query }, run)), /updatedAt/);
      await control.checkpoint(run, 'people', { id: 3, updatedAt: 'last tuesday' }, 4);
      await assert.rejects(drain(plan(control, s.source, { strategy: 'watermark', query }, run)), DeltaError);
    });

    test('watermark_refuses_a_change_column_that_is_not_timestamp_text', async (t) => {
      const control = await setup(t);
      const s = fakeSource([{ id: 1, name: 'Ana Test', updated_at: 1_700_000_000 }]); // epoch seconds: no overlap can be taken from it
      await assert.rejects(drain(plan(control, s.source, { strategy: 'watermark', query }, await control.startRun('delta'))), /text/);
    });

    test('delta_errors_do_not_echo_row_values', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('delta');
      await control.checkpoint(run, 'people', { id: 3, updatedAt: 'Fictional Person was here' }, 4);
      await assert.rejects(drain(plan(control, fakeSource(people()).source, { strategy: 'watermark', query }, run)), (e: unknown) => e instanceof DeltaError && !/Fictional/.test(e.message));
    });
  });
}
