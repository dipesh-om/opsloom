import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ControlError, initControl, pgControl, type CheckpointMark, type Control, type Db } from './control.ts';
import { cases, pgUrl } from './control.testkit.ts';

// In CI the Postgres cases must run: a missing URL there is a failure, not a silent skip (the int job sets MIGKIT_PG_REQUIRED=1).
describe('[platform] migrate-kit control (postgres leg is required in CI)', () => {
  test('the_postgres_cases_ran_when_required', () => {
    if (process.env.MIGKIT_PG_REQUIRED === '1') assert.ok(pgUrl !== undefined && cases.some((c) => c.name === 'postgres'), 'MIGKIT_PG_REQUIRED=1 but MIGKIT_PG_URL is not set');
  });
});

/** a well-formed stored row hash (`h2:` + 64 hex) */
const H = (c: string): string => `h2:${c.repeat(64)}`;
const ids = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

for (const c of cases) {
  describe(`[platform] migrate-kit control (${c.name})`, () => {
    const fresh = async (t: { after(fn: () => Promise<void>): void }): Promise<Control> => {
      const { control, done } = await c.make();
      t.after(done);
      return control;
    };

    test('init_is_idempotent', async (t) => {
      const { control, done, reinit } = await c.make();
      t.after(done);
      const run = await control.startRun('full');
      await control.checkpoint(run, 'people', { id: 5 }, 5);
      await reinit?.(); // applying the schema again changes nothing and loses nothing
      await reinit?.();
      assert.deepEqual((await control.lastCheckpoint('people'))?.watermark, { id: 5 });
      assert.equal((await control.getRun(run))?.status, 'running');
    });

    test('checkpoint_roundtrip', async (t) => {
      const control = await fresh(t);
      assert.equal(await control.lastCheckpoint('people'), undefined);
      const run = await control.startRun('full', { steps: ['people', 'orders'] });
      const wm: CheckpointMark = { id: 5000, updatedAt: '2026-01-02 03:04:05.123456+05:30' };
      await control.checkpoint(run, 'people', wm, 5000);
      const got = await control.lastCheckpoint('people');
      assert.deepEqual(got?.watermark, wm); // the source's own text, byte for byte
      assert.equal(got?.rowsDone, 5000);
      assert.equal(got?.runId, run);
      assert.equal(await control.lastCheckpoint('orders'), undefined); // steps are separate
      await control.checkpoint(run, 'people', { id: 10000 }, 10000);
      assert.deepEqual((await control.lastCheckpoint('people'))?.watermark, { id: 10000 });
    });

    test('an_older_checkpoint_never_replaces_a_newer_one', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      await control.checkpoint(run, 'people', { id: 10000 }, 10000);
      await control.checkpoint(run, 'people', { id: 5000 }, 5000); // a replayed, stale write
      assert.deepEqual((await control.lastCheckpoint('people'))?.watermark, { id: 10000 });
      assert.equal((await control.lastCheckpoint('people'))?.rowsDone, 10000);
    });

    test('the_latest_checkpoint_across_runs_wins', async (t) => {
      const control = await fresh(t);
      const first = await control.startRun('full');
      await control.checkpoint(first, 'people', { id: 5000 }, 5000);
      await control.finishRun(first, 'failed');
      const second = await control.startRun('full');
      await control.checkpoint(second, 'people', { id: 7000 }, 7000);
      const got = await control.lastCheckpoint('people');
      assert.equal(got?.runId, second);
      assert.deepEqual(got?.watermark, { id: 7000 });
    });

    test('runs_have_a_lifecycle_and_never_overlap_by_accident', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('delta');
      assert.equal((await control.getRun(run))?.status, 'running');
      assert.equal((await control.getRun(run))?.mode, 'delta');
      await assert.rejects(control.startRun('delta'), ControlError); // another run is in progress
      await control.finishRun(run, 'succeeded');
      await control.finishRun(run, 'succeeded'); // the same answer again is fine
      await assert.rejects(control.finishRun(run, 'failed'), ControlError); // a finished run does not change its mind
      const done = await control.getRun(run);
      assert.equal(done?.status, 'succeeded');
      assert.ok(done?.finishedAt);
      // after a kill the run is still "running": a takeover marks it aborted and starts a new one
      const dead = await control.startRun('full');
      const next = await control.startRun('full', { takeover: true });
      assert.notEqual(next, dead);
      assert.equal((await control.getRun(dead))?.status, 'aborted');
      assert.equal((await control.getRun(next))?.status, 'running');
      await assert.rejects(control.finishRun('00000000-0000-4000-8000-000000000000', 'failed'), ControlError);
      await assert.rejects(control.checkpoint('00000000-0000-4000-8000-000000000000', 'people', { id: 1 }, 1), ControlError);
      await assert.rejects(control.finishRun(next, 'running' as 'failed'), ControlError);
    });


    test('latest_run_is_the_newest_started_whatever_its_status', async (t) => {
      const control = await fresh(t);
      assert.equal(await control.latestRun(), undefined); // nothing has run
      const a = await control.startRun('full');
      assert.equal((await control.latestRun())?.id, a);
      assert.equal((await control.latestRun())?.status, 'running');
      await control.finishRun(a, 'stopped');
      const stopped = await control.latestRun();
      assert.equal(stopped?.id, a);
      assert.equal(stopped?.status, 'stopped');
      const b = await control.startRun('delta');
      await control.finishRun(b, 'succeeded');
      assert.deepEqual([(await control.latestRun())?.id, (await control.latestRun())?.status], [b, 'succeeded']); // a newer run hides the older stop
      const c = await control.startRun('delta');
      await control.finishRun(c, 'failed');
      const d = await control.startRun('delta');
      assert.equal((await control.latestRun())?.id, d);
    });


    const NIL = '00000000-0000-4000-8000-000000000000';

    test('a_run_that_is_no_longer_running_cannot_checkpoint', async (t) => {
      const control = await fresh(t);
      const zombie = await control.startRun('full');
      await control.checkpoint(zombie, 'people', { id: 9000 }, 9000);
      const live = await control.startRun('full', { takeover: true }); // the first runner is presumed dead
      await control.checkpoint(live, 'people', { id: 9000 }, 9000);
      await assert.rejects(control.checkpoint(zombie, 'people', { id: 100 }, 100), (e: unknown) => e instanceof ControlError && /no longer running/.test(e.message));
      await assert.rejects(control.checkpoint(zombie, 'orders', { id: 1 }, 1), ControlError);
      assert.equal(await control.lastCheckpoint('orders'), undefined);
      assert.equal((await control.lastCheckpoint('people'))?.runId, live); // the resume point did not move back
      await control.finishRun(live, 'succeeded');
      await assert.rejects(control.checkpoint(live, 'people', { id: 12000 }, 12000), ControlError); // a finished run takes no more
      assert.equal((await control.lastCheckpoint('people'))?.rowsDone, 9000);
    });

    test('takeover_is_a_strict_boolean', async (t) => {
      const control = await fresh(t);
      const live = await control.startRun('full');
      for (const bad of ['false', 'true', 1, 0, null, {}, []]) {
        await assert.rejects(control.startRun('full', { takeover: bad as unknown as boolean }), ControlError, JSON.stringify(bad));
        assert.equal((await control.getRun(live))?.status, 'running'); // the live run was not touched
      }
      await control.startRun('full', { takeover: false }).then(() => assert.fail('should refuse'), (e: unknown) => assert.ok(e instanceof ControlError));
      await control.startRun('full', { takeover: true });
      assert.equal((await control.getRun(live))?.status, 'aborted');
    });

    test('two_takeovers_at_once_leave_exactly_one_live_run', async (t) => {
      const made = await c.make();
      t.after(made.done);
      if (!made.second) return; // needs two connections
      const a = made.control;
      const b = await made.second();
      const first = await a.startRun('full');
      const results = await Promise.allSettled([a.startRun('full', { takeover: true }), b.startRun('full', { takeover: true })]);
      for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof ControlError, String(r.reason));
      const ok = results.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled');
      assert.ok(ok.length >= 1);
      assert.equal((await a.getRun(first))?.status, 'aborted');
      const live = (await Promise.all(ok.map((r) => a.getRun(r.value)))).filter((r) => r?.status === 'running');
      assert.equal(live.length, 1); // never two live runs, and the winner was not aborted by the other's takeover while it was starting
    });

    test('inputs_are_validated_the_same_on_both_stores', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full', { steps: ['people'] });
      for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 9007199254740992, '5' as unknown as number]) {
        await assert.rejects(control.checkpoint(run, 'people', { id: 1 }, n), ControlError, String(n));
      }
      await control.checkpoint(run, 'people', { id: 1 }, 9007199254740991); // the largest safe count is fine
      assert.equal((await control.lastCheckpoint('people'))?.rowsDone, 9007199254740991);
      for (const bad of ['not-a-uuid', '', '1; drop table x', 42 as unknown as string]) {
        await assert.rejects(control.checkpoint(bad, 'people', { id: 1 }, 1), ControlError, `checkpoint ${String(bad)}`);
        await assert.rejects(control.finishRun(bad, 'failed'), ControlError, `finish ${String(bad)}`);
        await assert.rejects(control.getRun(bad), ControlError, `get ${String(bad)}`);
      }
      assert.equal(await control.getRun(NIL), undefined); // a well-formed id nobody has is just not found
      await assert.rejects(control.checkpoint(NIL, 'people', { id: 1 }, 1), ControlError);
      for (const stepId of ['', ' ', 7 as unknown as string]) {
        await assert.rejects(control.checkpoint(run, stepId, { id: 1 }, 1), ControlError, `step ${String(stepId)}`);
        await assert.rejects(control.lastCheckpoint(stepId), ControlError, `last ${String(stepId)}`);
      }
      for (const mode of ['', ' ', 3 as unknown as string]) await assert.rejects(control.startRun(mode), ControlError, `mode ${String(mode)}`);
      for (const steps of ['people' as unknown as string[], [''], [1 as unknown as string], ['a', 'a']]) await assert.rejects(control.startRun('full', { steps }), ControlError, JSON.stringify(steps));
      const marks: unknown[] = [null, 'x', [], [1], {}, { id: {} }, { id: [1] }, { id: true }, { id: null }, { id: Number.NaN }, { id: Number.POSITIVE_INFINITY }, { id: 1, nested: { a: 1 } }];
      for (const mark of marks) await assert.rejects(control.checkpoint(run, 'people', mark as CheckpointMark, 1), ControlError, JSON.stringify(mark));
      await control.checkpoint(run, 'people', { id: 'abc', updatedAt: '2026-01-02 03:04:05.123456+05:30' }, 1); // strings and numbers are fine
    });

    test('timestamps_come_back_as_the_databases_own_text', async (t) => {
      const made = await c.make();
      t.after(made.done);
      const run = await made.control.startRun('full');
      const info = await made.control.getRun(run);
      assert.equal(typeof info?.startedAt, 'string');
      assert.match(info!.startedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}\+00$/); // the same text on both stores: UTC, microseconds, whatever the session's DateStyle or TimeZone
      assert.equal(info?.finishedAt, undefined);
      await made.control.finishRun(run, 'failed');
      assert.equal(typeof (await made.control.getRun(run))?.finishedAt, 'string');
    });


    test('a_takeover_is_one_statement', async (t) => {
      const made = await c.make();
      t.after(made.done);
      if (!made.statements) return;
      await made.control.startRun('full');
      const before = made.statements().length;
      await made.control.startRun('full', { takeover: true });
      assert.equal(made.statements().length - before, 1); // abort-and-insert cannot be split, so two takeovers cannot abort each other's live run
    });

    test('a_checkpoint_waits_for_a_run_that_is_being_aborted', async (t) => {
      const made = await c.make();
      t.after(made.done);
      if (!made.raw) return;
      const run = await made.control.startRun('full');
      // another session is aborting the run right now (not committed yet): a checkpoint must not slip in on the old "running" snapshot
      const pg = (await import('pg')).default;
      const killer = new pg.Client({ connectionString: pgUrl });
      await killer.connect();
      t.after(() => killer.end());
      await killer.query('BEGIN');
      let finished = false;
      try {
        await killer.query(`UPDATE ${made.raw.schema}.run SET status = 'aborted', finished_at = now() WHERE id = $1`, [run]);
        let settled = false;
        const attempt = made.control.checkpoint(run, 'people', { id: 1 }, 1).then(
          () => ((settled = true), 'wrote'),
          (e: unknown) => ((settled = true), e),
        );
        await new Promise((ok) => setTimeout(ok, 150)); // it can only still be pending if it is waiting on the row lock
        const sawAbort = settled;
        await killer.query('COMMIT');
        finished = true;
        const outcome = await attempt;
        assert.equal(sawAbort, false, 'the checkpoint did not wait for the abort');
        assert.ok(outcome instanceof ControlError, String(outcome)); // and once the abort is visible it is refused
        assert.equal(await made.control.lastCheckpoint('people'), undefined);
      } finally {
        if (!finished) await killer.query('ROLLBACK').catch(() => undefined); // never leave the lock held: the schema drop would wait on it
      }
    });

    test('row_hashes_are_kept_per_step', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      assert.deepEqual([...(await control.rowHashes('people', ['a', 'b']))], []);
      await control.saveRowHashes(run, 'people', [{ legacyId: 'a', hash: H('a') }, { legacyId: 'b', hash: H('b') }]);
      await control.saveRowHashes(run, 'orders', [{ legacyId: 'a', hash: H('c') }]);
      assert.deepEqual([...(await control.rowHashes('people', ['a', 'b', 'zzz']))].sort(), [['a', H('a')], ['b', H('b')]]);
      await control.saveRowHashes(run, 'people', [{ legacyId: 'a', hash: H('d') }]); // a changed row's hash is replaced
      assert.equal((await control.rowHashes('people', ['a'])).get('a'), H('d'));
      assert.deepEqual(await control.hashedIds('people', undefined, 10), ['a', 'b']);
      assert.deepEqual(await control.hashedIds('people', 'a', 10), ['b']); // after a key, in order
      assert.deepEqual(await control.hashedIds('people', undefined, 1), ['a']);
      await control.deleteRowHashes(run, 'people', ['a', 'nope']);
      assert.deepEqual(await control.hashedIds('people', undefined, 10), ['b']);
      assert.deepEqual(await control.hashedIds('orders', undefined, 10), ['a']); // the other step is untouched
    });

    test('a_legacy_md5_is_read_as_it_is_and_replaced_by_a_keyed_hash', async (t) => {
      const made = await c.make();
      t.after(made.done);
      const control = made.control;
      const run = await control.startRun('full');
      await made.seedRowHash('people', 'a', 'e'.repeat(32)); // what an earlier kit version stored
      assert.equal((await control.rowHashes('people', ['a'])).get('a'), 'e'.repeat(32));
      await assert.rejects(control.saveRowHashes(run, 'people', [{ legacyId: 'b', hash: 'e'.repeat(32) }]), ControlError); // never written again
      await control.saveRowHashes(run, 'people', [{ legacyId: 'a', hash: H('f') }]);
      assert.deepEqual([...(await control.rowHashes('people', ['a', 'b']))], [['a', H('f')]]); // replaced, not kept beside it
      assert.deepEqual(await control.hashedIds('people', undefined, 10), ['a']);
    });

    test('row_hash_inputs_are_validated', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      const ok = { legacyId: 'a', hash: H('a') };
      for (const bad of [{ legacyId: '', hash: ok.hash }, { legacyId: 5 as unknown as string, hash: ok.hash }, { legacyId: 'a', hash: 'xyz' }, { legacyId: 'a', hash: `h2:${'A'.repeat(64)}` }, { legacyId: 'a', hash: `h2:${'a'.repeat(63)}` }, { legacyId: 'a', hash: `h2:${'a'.repeat(65)}` }, { legacyId: 'a', hash: 'a'.repeat(32) }, { legacyId: 'a', hash: 'a'.repeat(64) }, { legacyId: 'a', md5: 'a'.repeat(32) } as never]) {
        await assert.rejects(control.saveRowHashes(run, 'people', [bad]), ControlError, JSON.stringify(bad));
      }
      await assert.rejects(control.saveRowHashes(run, '', [ok]), ControlError);
      await assert.rejects(control.saveRowHashes(run, 'people', Array.from({ length: 5001 }, (_, i) => ({ legacyId: String(i), hash: ok.hash }))), ControlError); // at most 5000 per call
      await assert.rejects(control.saveRowHashes(run, 'people', [ok, ok]), ControlError); // the same id twice in one call
      await assert.rejects(control.rowHashes('people', ['']), ControlError);
      await assert.rejects(control.rowHashes('people', Array.from({ length: 5001 }, (_, i) => String(i))), ControlError);
      await assert.rejects(control.deleteRowHashes(run, 'people', [7 as unknown as string]), ControlError);
      for (const limit of [0, -1, 1.5, 5001, Number.NaN]) await assert.rejects(control.hashedIds('people', undefined, limit), ControlError, String(limit));
      await assert.rejects(control.hashedIds('people', 3 as unknown as string, 10), ControlError);
      await control.saveRowHashes(run, 'people', []); // nothing to save is fine
      await control.deleteRowHashes(run, 'people', []);
    });

    test('row_hash_writes_need_a_running_run', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      const entry = { legacyId: 'a', hash: H('a') };
      await control.saveRowHashes(run, 'people', [entry]);
      const other = await control.startRun('full', { takeover: true }); // the first run is now aborted
      await assert.rejects(control.saveRowHashes(run, 'people', [{ legacyId: 'b', hash: H('b') }]), ControlError); // a runner that was taken over cannot write
      await assert.rejects(control.deleteRowHashes(run, 'people', ['a']), ControlError);
      await assert.rejects(control.saveRowHashes(run, 'people', []), ControlError); // an empty list is no way around the fence, on either store
      await assert.rejects(control.deleteRowHashes(run, 'people', []), ControlError);
      assert.deepEqual([...(await control.rowHashes('people', ['a', 'b'])).keys()], ['a']); // nothing changed
      await assert.rejects(control.saveRowHashes('00000000-0000-4000-8000-000000000000', 'people', [entry]), ControlError); // no such run
      await assert.rejects(control.saveRowHashes('not-a-run', 'people', [entry]), ControlError);
      await control.finishRun(other, 'succeeded');
      await assert.rejects(control.saveRowHashes(other, 'people', [entry]), ControlError); // finished
      await assert.rejects(control.deleteRowHashes(other, 'people', ['a']), ControlError);
    });

    test('aliases_are_kept_per_step_and_replaced_by_the_same_alias_id', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      assert.equal((await control.resolveAliases('people', ['s1'])).size, 0);
      await control.saveAliases(run, 'people', [
        { aliasId: 's1', canonicalId: 'c1' },
        { aliasId: 's2', canonicalId: 'c1' },
      ]);
      await control.saveAliases(run, 'orders', [{ aliasId: 's1', canonicalId: 'o9' }]);
      assert.deepEqual([...(await control.resolveAliases('people', ['s1', 's2', 'zz']))].sort(), [['s1', 'c1'], ['s2', 'c1']]);
      assert.deepEqual([...(await control.resolveAliases('orders', ['s1']))], [['s1', 'o9']]);
      await control.saveAliases(run, 'people', [{ aliasId: 's1', canonicalId: 'c2' }]); // same alias id: replaced, not added
      await control.saveAliases(run, 'people', [{ aliasId: 's1', canonicalId: 'c2' }]); // idempotent
      assert.equal((await control.resolveAliases('people', ['s1'])).get('s1'), 'c2');
      assert.deepEqual(await control.aliasCounts(), { orders: 1, people: 2 });
      assert.deepEqual([...(await control.aliasTargets('people', ['c1', 'c2', 's1']))].sort(), ['c1', 'c2']); // s1 is nobody's canonical
      await control.deleteAliases(run, 'people', ['s1', 'nope']);
      assert.deepEqual([...(await control.resolveAliases('people', ['s1', 's2']))].map(([k]) => k), ['s2']);
      assert.deepEqual(await control.aliasCounts(), { orders: 1, people: 1 });
    });

    test('alias_inputs_are_validated', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      const bad = (e: unknown): Promise<void> => assert.rejects(control.saveAliases(run, 'people', e as never), ControlError);
      await bad([{ aliasId: 'a', canonicalId: 'a' }]); // an alias is not its own canonical
      await bad([{ aliasId: '', canonicalId: 'a' }]);
      await bad([{ aliasId: 'a', canonicalId: '' }]);
      await bad([{ aliasId: 'x'.repeat(501), canonicalId: 'a' }]);
      await bad([{ aliasId: 'a', canonicalId: 'x'.repeat(501) }]);
      await bad([{ aliasId: 'a', canonicalId: 'b' }, { aliasId: 'a', canonicalId: 'c' }]); // one alias id once per call
      await bad([{ aliasId: 1, canonicalId: 'b' }]);
      await bad('nope');
      await bad(Array.from({ length: 5001 }, (_, i) => ({ aliasId: `a${i}`, canonicalId: 'c' })));
      await assert.rejects(control.saveAliases(run, '', [{ aliasId: 'a', canonicalId: 'b' }]), ControlError);
      await assert.rejects(control.saveAliases('not-a-run', 'people', []), ControlError);
      await assert.rejects(control.resolveAliases('people', [''] as never), ControlError);
      await assert.rejects(control.deleteAliases(run, 'people', [3] as never), ControlError);
      await control.saveAliases(run, 'people', [{ aliasId: 'x'.repeat(500), canonicalId: 'y'.repeat(500) }]); // 500 is the limit
      assert.equal((await control.resolveAliases('people', ['x'.repeat(500)])).size, 1);
    });

    test('alias_writes_need_a_running_run', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      await control.saveAliases(run, 'people', [{ aliasId: 'a', canonicalId: 'b' }]);
      await control.finishRun(run, 'succeeded');
      await assert.rejects(control.saveAliases(run, 'people', [{ aliasId: 'c', canonicalId: 'b' }]), ControlError);
      await assert.rejects(control.saveAliases(run, 'people', []), ControlError);
      await assert.rejects(control.deleteAliases(run, 'people', ['a']), ControlError);
      await assert.rejects(control.deleteAliases(run, 'people', []), ControlError);
      assert.equal((await control.resolveAliases('people', ['a'])).get('a'), 'b'); // reads need no run
      assert.equal((await control.resolveAliases('people', ['c'])).size, 0);
    });

    test('hashed_ids_page_in_one_byte_order_on_both_stores', async (t) => {
      const control = await fresh(t);
      const run = await control.startRun('full');
      const keys = ['B', 'a', '10', '9', 'Z', 'é', '_x'];
      await control.saveRowHashes(run, 'people', keys.map((legacyId) => ({ legacyId, hash: H('0') })));
      const all: string[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await control.hashedIds('people', after, 2);
        if (page.length === 0) break;
        all.push(...page);
        after = page[page.length - 1];
      }
      assert.deepEqual(all, [...keys].sort((x, y) => (Buffer.compare(Buffer.from(x), Buffer.from(y)))));
    });

    // A fake legacy table of 12,000 rows read in keyset batches of 5,000, and a fake target keyed by legacy id (the bulk API is
    // idempotent on it). `kill` stops the "process" at a chosen point; a second run resumes from the control schema.
    const BATCH = 5000;
    const legacy = ids(1, 12000);
    class FakeTarget {
      final = new Map<number, string>();
      sent = 0;
      send(rows: number[]): void {
        for (const id of rows) this.final.set(id, `value-${id}`);
        this.sent += rows.length;
      }
    }
    async function runStep(control: Control, run: string, target: FakeTarget, kill?: { after: number; beforeCheckpoint: boolean }): Promise<void> {
      const last = await control.lastCheckpoint('people');
      let after = typeof last?.watermark.id === 'number' ? last.watermark.id : 0;
      let done = last?.rowsDone ?? 0;
      let batchNo = 0;
      for (;;) {
        const batch = legacy.filter((id) => id > after).slice(0, BATCH);
        if (batch.length === 0) return;
        batchNo++;
        target.send(batch);
        if (kill && batchNo === kill.after && kill.beforeCheckpoint) throw new Error('killed');
        after = batch[batch.length - 1]!;
        done += batch.length;
        await control.checkpoint(run, 'people', { id: after }, done);
        if (kill && batchNo === kill.after) throw new Error('killed');
      }
    }

    test('resume_after_kill_is_idempotent', async (t) => {
      // killed after the 2nd batch was written and checkpointed: the rerun sends only what is left
      const control = await fresh(t);
      const target = new FakeTarget();
      const run = await control.startRun('full');
      await assert.rejects(runStep(control, run, target, { after: 2, beforeCheckpoint: false }), /killed/);
      assert.equal(target.sent, 10000);
      const again = await control.startRun('full', { takeover: true });
      await runStep(control, again, target);
      assert.equal(target.sent, 12000); // every row went out exactly once
      assert.equal(target.final.size, 12000);
      assert.equal((await control.lastCheckpoint('people'))?.rowsDone, 12000);
      await control.finishRun(again, 'succeeded');

      // killed after the 3rd batch was written but before its checkpoint: that batch is sent twice, the target still ends with each id once
      const c2 = await fresh(t);
      const t2 = new FakeTarget();
      const r1 = await c2.startRun('full');
      await assert.rejects(runStep(c2, r1, t2, { after: 3, beforeCheckpoint: true }), /killed/);
      assert.equal((await c2.lastCheckpoint('people'))?.rowsDone, 10000); // the checkpoint is the last completed batch
      const r2 = await c2.startRun('full', { takeover: true });
      await runStep(c2, r2, t2);
      assert.equal(t2.sent, 14000); // 12000 plus the 2000 resent
      assert.equal(t2.final.size, 12000);
      assert.ok([...t2.final].every(([id, v]) => v === `value-${id}`)); // the same final values, no duplicates
      assert.equal((await c2.lastCheckpoint('people'))?.rowsDone, 12000);
    });
  });
}

describe('[platform] migrate-kit control schema file', () => {
  test('mig_sql_creates_only_mig_objects', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../sql/mig.sql', import.meta.url), 'utf8').replace(/--.*$/gm, ''); // comments aside
    for (const table of ['run', 'checkpoint', 'rowhash', 'idalias', 'quarantine', 'files', 'recon']) assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS mig\\.${table}\\b`));
    // nothing outside the kit's own schema is touched, and nothing is destructive
    assert.ok(!/\b(DROP|TRUNCATE|DELETE\s+FROM|ALTER\s+TABLE)\b/i.test(sql));
    assert.ok(!/\bpublic\./i.test(sql));
  });

  test('the_alias_table_is_keyed_by_step_and_alias_id_and_refuses_a_self_alias', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../sql/mig.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '');
    const q = /CREATE TABLE IF NOT EXISTS mig\.idalias \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    assert.match(q, /PRIMARY KEY \(step_id, alias_id\)/);
    assert.match(q, /CHECK \(alias_id <> canonical_id\)/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idalias_canonical ON mig\.idalias \(step_id, canonical_id\)/);
  });

  test('schema_names_are_validated', async () => {
    const db: Db = { query: async () => ({ rows: [] }) };
    for (const schema of ['x; drop schema public', 'A', '', 'a'.repeat(40), 'a b', '1abc', 'public"']) {
      assert.throws(() => pgControl(db, { schema }), ControlError, schema);
      await assert.rejects(initControl(db, { schema }), ControlError, schema);
    }
    pgControl(db, { schema: 'mig_t_ab12' });
    pgControl(db);
  });

  test('a_row_is_quarantined_once_per_run_not_once_ever', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../sql/mig.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '');
    const q = /CREATE TABLE IF NOT EXISTS mig\.quarantine \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    assert.match(q, /PRIMARY KEY \(run_id, step_id, legacy_id, code\)/); // (Task 14: recorded once per run; a later run records it again)
  });
});
