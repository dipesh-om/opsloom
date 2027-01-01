import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { Control } from './control.ts';
import { cases } from './control.testkit.ts';
import { createLogger } from './log.ts';
import { fakeSource, fakeTarget } from './run.testkit.ts';
import { rowIdFor, runMigration, type RunDeps } from './run.ts';
import { defineStep, type Step, type TransformResult } from './step.ts';
import type { KeysetQuery, Row } from './sources/source.ts';

// The alias port: a transform may answer a row with `{ rows: [], alias_of: <canonical legacy id> }`: the row has no target row of its own and a
// ref to its id resolves to the canonical id's row. Checked on both control stores. All data is fictional.

const PEOPLE = '0b1d2c3e-1111-4222-8333-444455557777';
const ORDERS = '0b1d2c3e-1111-4222-8333-444455559999';
const personQuery: KeysetQuery = { table: 'person', columns: ['id', 'name', 'dup_of', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const orderQuery: KeysetQuery = { table: 'orders', columns: ['id', 'person_id', 'ref_source', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const at = (hhmm: string): string => `2026-03-10 ${hhmm}:00+00`;
const person = (id: number, dupOf: number | null = null, extra: Partial<Row> = {}): Row => ({ id, name: `P${id} Test`, dup_of: dupOf, updated_at: at('10:00'), ...extra });
const order = (id: number, personId: number | string, source = 'legacy'): Row => ({ id, person_id: personId, ref_source: source, updated_at: at('11:00') });

const folding = (over: Record<string, unknown> = {}): Step =>
  defineStep<Row, Record<string, unknown>>({
    id: 'people',
    source: { source: 'legacy', sql: 'x' },
    query: personQuery,
    transform: (r: Row): TransformResult<Record<string, unknown>> => {
      if (r.bad === true) return { quarantine: { code: 'bad_person', ref: String(r.id) } };
      return r.dup_of === null || r.dup_of === undefined ? { rows: [{ name: r.name }] } : { rows: [], alias_of: String(r.dup_of) };
    },
    target: { table: 'people', legacyKey: 'id', deleted: { legacy_deleted: true } },
    ...over,
  } as never) as Step;
const ordering = (): Step =>
  defineStep<Row, Record<string, unknown>>({
    id: 'orders',
    dependsOn: ['people'],
    source: { source: 'legacy', sql: 'x' },
    query: orderQuery,
    transform: (r: Row) => ({ rows: [{ person: { source: String(r.ref_source), id: String(r.person_id) } }] }),
    target: { table: 'orders', legacyKey: 'id' },
    columns: { person: { column: 'person_row', ref: { step: 'people' } } },
  } as never) as Step;

describe('[platform] migrate-kit alias port', () => {
  for (const c of cases) {
    describe(`(${c.name})`, () => {
      const dones: (() => Promise<void>)[] = [];
      afterEach(async () => {
        for (const d of dones.splice(0)) await d();
      });
      const setup = async (people: Row[], orders: Row[] = [], steps: Step[] = [folding(), ordering()]) => {
        const made = await c.make();
        dones.push(made.done);
        const target = fakeTarget();
        const byTable: Record<string, Row[]> = { person: people, orders };
        const lines: string[] = [];
        const deps: RunDeps = {
          control: made.control,
          target,
          sources: { legacy: { rows: [], batches: (q: KeysetQuery) => fakeSource(byTable[q.table!]!).batches(q), watermark: fakeSource([]).watermark, async close() {} } as never },
          steps,
          tables: { people: PEOPLE, orders: ORDERS },
          log: createLogger({ strict: true, write: (l) => lines.push(l) }),
          hashKey: 'a11a5feed0123456789abcdef0123456'.repeat(2), // placeholder, 64 hex
        };
        const run = (mode: 'full' | 'delta' = 'full', extra: Record<string, unknown> = {}) => runMigration(deps, { mode, dryRun: false, concurrency: 1, ...extra });
        const sentOrder = (id: string) => target.rowsSent.flat().find((x) => x.legacy?.id === id && x.id === rowIdFor('legacy', ORDERS, id));
        return { control: made.control as Control, target, byTable, deps, lines, run, sentOrder };
      };
      const quarantineOf = async (s: { control: Control }, step: string, runId: string) => (await s.control.listQuarantine(step, { runId })).ids.map((x) => `${x.legacyId}:${x.code}`);

      test('a_ref_to_a_folded_id_resolves_to_the_canonical_row_and_an_unknown_id_is_still_quarantined', async () => {
        // 2 is folded into 4: the secondary is read in an earlier page (3 rows per page) than its canonical
        const s = await setup([person(1), person(2, 4), person(3), person(4), person(5, 1)], [order(10, 2), order(11, 5), order(12, 1), order(13, 99)]);
        const r = await s.run();
        assert.equal(r.ok, true);
        assert.equal(s.sentOrder('10')!.values.person_row, rowIdFor('legacy', PEOPLE, '4'));
        assert.equal(s.sentOrder('11')!.values.person_row, rowIdFor('legacy', PEOPLE, '1'));
        assert.equal(s.sentOrder('12')!.values.person_row, rowIdFor('legacy', PEOPLE, '1'));
        assert.equal(s.sentOrder('13'), undefined);
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['13:fk_orphan']);
        // the folded ids sent no row of their own and were not quarantined
        const sentPeople = s.target.rowsSent.flat().filter((x) => x.id === rowIdFor('legacy', PEOPLE, x.legacy!.id)).map((x) => x.legacy!.id);
        assert.deepEqual(sentPeople.filter((id) => ['1', '2', '3', '4', '5'].includes(id)).sort(), ['1', '3', '4']);
        assert.deepEqual((await s.control.listQuarantine('people', { runId: r.runId! })).counts, {});
        assert.equal(r.counts.people!.aliases, 2);
        assert.equal(r.counts.people!.sent, 3);
        assert.deepEqual(await s.control.aliasCounts(), { people: 2 });
        assert.equal((await s.control.rowHashes('people', ['2', '5'])).size, 2); // the answer is stored: an unchanged alias is not read again
      });

      test('a_second_run_changes_nothing_and_counts_no_new_alias', async () => {
        const s = await setup([person(1), person(2, 1)], [order(10, 2)]);
        await s.run();
        s.target.rowsSent.length = 0;
        const r2 = await s.run();
        assert.equal(r2.counts.people!.aliases ?? 0, 0);
        assert.deepEqual(await s.control.aliasCounts(), { people: 1 });
        const d = await s.run('delta');
        assert.equal(d.counts.people!.aliases ?? 0, 0);
        assert.equal((await s.control.resolveAliases('people', ['2'])).get('2'), '1');
      });

      test('an_alias_is_a_ref_target_only_with_the_ref_steps_own_source', async () => {
        const s = await setup([person(1), person(2, 1)], [order(10, 2, 'old_main'), order(11, 2)]);
        const r = await s.run();
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['10:fk_orphan']);
        assert.ok(s.sentOrder('11'));
      });

      test('an_alias_whose_canonical_was_never_accepted_does_not_resolve', async () => {
        const s = await setup([person(1, null, { bad: true }), person(2, 1), person(3, 77)], [order(10, 2), order(11, 3)]);
        const r = await s.run();
        assert.deepEqual((await s.control.listQuarantine('people', { runId: r.runId! })).counts, { bad_person: 1 });
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['10:fk_orphan', '11:fk_orphan']); // the canonical is quarantined / does not exist
        // once the canonical is fixed the same alias resolves, with no change to the alias row
        delete s.byTable.person![0]!.bad;
        s.byTable.person![0]!.updated_at = at('12:00');
        const r2 = await s.run();
        assert.equal(s.sentOrder('10')!.values.person_row, rowIdFor('legacy', PEOPLE, '1'));
        assert.deepEqual(await quarantineOf(s, 'orders', r2.runId!), ['11:fk_orphan']);
      });

      test('a_dry_run_writes_no_alias_and_counts_it', async () => {
        const s = await setup([person(1), person(2, 1), person(3, 3)], [order(10, 2)]);
        const d = await s.run('full', { dryRun: true });
        assert.equal(d.counts.people!.would_alias, 1);
        assert.equal(d.counts.people!.would_quarantine, 1); // alias_self
        assert.equal(d.counts.people!.would_send, 1);
        assert.deepEqual(await s.control.aliasCounts(), {});
        assert.equal(s.target.calls.length, 0);
        assert.equal(await s.control.latestRun(), undefined);
      });

      test('a_row_cannot_be_its_own_alias_or_alias_and_send_a_row', async () => {
        const step = folding({
          transform: (r: Row): TransformResult<Record<string, unknown>> => (r.id === 3 ? { rows: [{ name: 'x' }], alias_of: '1' } : r.dup_of === null ? { rows: [{ name: r.name }] } : { rows: [], alias_of: String(r.dup_of) }),
        });
        const s = await setup([person(1), person(2, 2), person(3, 1)], [], [step]);
        const r = await s.run();
        assert.deepEqual(await quarantineOf(s, 'people', r.runId!), ['2:alias_self', '3:alias_with_row']);
        assert.deepEqual(await s.control.aliasCounts(), {});
        assert.equal((await s.control.rowHashes('people', ['2', '3'])).size, 0); // not accepted: tried again next run
        assert.equal(s.target.rowsSent.flat().some((x) => x.legacy?.id === '3'), false); // the row is not sent either
      });

      test('a_malformed_alias_of_is_a_transform_error_and_500_characters_is_the_limit', async () => {
        for (const bad of [5, '', 'x'.repeat(501), null, {}]) {
          const step = folding({ transform: (r: Row) => (r.id === 2 ? { rows: [], alias_of: bad } : { rows: [{ name: r.name }] }) });
          const s = await setup([person(1), person(2)], [], [step]);
          const r = await s.run();
          assert.deepEqual(await quarantineOf(s, 'people', r.runId!), ['2:transform_error'], String(bad));
        }
        const long = 'k'.repeat(500);
        const step = folding({ transform: (r: Row) => (r.id === 2 ? { rows: [], alias_of: long } : { rows: [{ name: r.name }] }) });
        const s = await setup([person(1), person(2)], [], [step]);
        await s.run();
        assert.equal((await s.control.resolveAliases('people', ['2'])).get('2'), long);
      });

      test('an_alias_of_an_alias_is_refused_and_the_later_declaration_loses_in_either_order', async () => {
        // 5 -> 1 (1 is real); 6 -> 5 would chain: 6 is refused. Within one run, in key order.
        const s = await setup([person(1), person(5, 1), person(6, 5)]);
        const r = await s.run();
        assert.deepEqual(await quarantineOf(s, 'people', r.runId!), ['6:alias_chain']);
        assert.deepEqual([...(await s.control.resolveAliases('people', ['5', '6']))], [['5', '1']]);
        // reversed order of ids: 2 -> 6, 6 -> 1: the canonical of 2 is an alias declared later in the same page; 6 is the later one and loses
        const t = await setup([person(1), person(2, 6), person(6, 1)]);
        const r2 = await t.run();
        assert.deepEqual(await quarantineOf(t, 'people', r2.runId!), ['6:alias_chain']);
        assert.deepEqual([...(await t.control.resolveAliases('people', ['2', '6']))], [['2', '6']]);
      });

      test('a_chain_across_runs_is_refused_from_either_end', async () => {
        const s = await setup([person(1), person(2, 1)]);
        await s.run();
        // a new row folded into the alias
        s.byTable.person!.push(person(3, 2));
        const r2 = await s.run('delta');
        assert.deepEqual(await quarantineOf(s, 'people', r2.runId!), ['3:alias_chain']);
        // the canonical itself becomes an alias while 2 points at it
        s.byTable.person![0] = person(1, 9, { updated_at: at('13:00') });
        s.byTable.person!.push(person(9));
        const r3 = await s.run('delta');
        assert.ok((await quarantineOf(s, 'people', r3.runId!)).includes('1:alias_chain'));
        assert.equal((await s.control.resolveAliases('people', ['1'])).size, 0);
        assert.equal((await s.control.resolveAliases('people', ['2'])).get('2'), '1');
      });

      test('a_stored_alias_is_a_chain_even_when_its_row_is_in_the_batch_and_not_accepted', async () => {
        // (a) 2 -> 1 is stored; 2 becomes a real row that is quarantined (so its stored alias stays) and 3 folds into 2: refused
        const s = await setup([person(1), person(2, 1)], [order(10, 3)]);
        await s.run();
        s.byTable.person![1] = person(2, null, { bad: true, updated_at: at('15:00') });
        s.byTable.person!.push(person(3, 2));
        const r = await s.run('delta');
        assert.deepEqual(await quarantineOf(s, 'people', r.runId!), ['2:bad_person', '3:alias_chain']);
        assert.deepEqual([...(await s.control.resolveAliases('people', ['2', '3']))], [['2', '1']]);
        assert.equal(s.sentOrder('10'), undefined); // 3 resolves to nothing, not to the row id of 2
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['10:fk_orphan']);
        // (b) 2 -> 1 and 4 -> 1 are stored; 2 now folds into 4 (an alias: refused as alias_chain, keeps 2 -> 1) and 3 folds into 2: refused too
        const t = await setup([person(1), person(2, 1), person(4, 1)]);
        await t.run();
        t.byTable.person![1] = person(2, 4, { updated_at: at('15:00') });
        t.byTable.person!.push(person(3, 2));
        const r2 = await t.run('delta');
        assert.deepEqual(await quarantineOf(t, 'people', r2.runId!), ['2:alias_chain', '3:alias_chain']);
        assert.deepEqual([...(await t.control.resolveAliases('people', ['2', '3', '4']))].sort(), [['2', '1'], ['4', '1']]);
      });

      test('a_ref_follows_exactly_one_hop_even_if_a_chain_is_stored', async () => {
        const s = await setup([person(1), person(2), person(3)], [order(10, 3), order(11, 2)]);
        await s.run();
        // a chain the runner would refuse, put in by hand: 3 -> 2 -> 1
        const run = await s.control.startRun('full');
        await s.control.saveAliases(run, 'people', [{ aliasId: '3', canonicalId: '2' }, { aliasId: '2', canonicalId: '1' }]);
        await s.control.finishRun(run, 'succeeded');
        s.byTable.orders!.forEach((o) => (o.updated_at = at('19:00')));
        s.target.rowsSent.length = 0;
        await s.run('delta');
        assert.equal(s.sentOrder('10')!.values.person_row, rowIdFor('legacy', PEOPLE, '2')); // one hop: the canonical of 3, not of 2
        assert.equal(s.sentOrder('11')!.values.person_row, rowIdFor('legacy', PEOPLE, '1'));
      });

      test('two_secondaries_may_share_a_canonical_and_a_changed_target_replaces_the_old_one', async () => {
        const s = await setup([person(1), person(2), person(3, 1), person(4, 1)], [order(10, 3), order(11, 4)]);
        await s.run();
        assert.equal(s.sentOrder('10')!.values.person_row, s.sentOrder('11')!.values.person_row);
        s.byTable.person![3] = person(4, 2, { updated_at: at('14:00') });
        await s.run('delta');
        assert.equal((await s.control.resolveAliases('people', ['4'])).get('4'), '2');
        assert.equal((await s.control.resolveAliases('people', ['3'])).get('3'), '1');
      });

      test('delta_fold_removed_by_becoming_a_real_row_deletes_the_alias', async () => {
        const s = await setup([person(1), person(2, 1)], [order(10, 2)]);
        await s.run();
        s.byTable.person![1] = person(2, null, { updated_at: at('15:00') }); // no longer folded
        s.target.rowsSent.length = 0;
        const d = await s.run('delta');
        assert.equal(d.counts.people!.aliases_removed, 1);
        assert.deepEqual(await s.control.aliasCounts(), {});
        assert.deepEqual(s.target.rowsSent.flat().map((x) => x.legacy?.id), ['2']); // now sent as its own row
        // a ref to it resolves to its own row from now on
        s.byTable.orders![0]!.updated_at = at('16:00');
        await s.run('delta');
        assert.equal(s.sentOrder('10')!.values.person_row, rowIdFor('legacy', PEOPLE, '2'));
      });

      test('delta_fold_removed_by_an_empty_answer_or_a_deleted_source_row_stops_resolving', async () => {
        const s = await setup([person(1), person(2, 1), person(3, 1)], [order(10, 2), order(11, 3)]);
        await s.run();
        const empty = folding({ transform: (r: Row) => (r.id === 2 ? { rows: [] } : r.dup_of === null ? { rows: [{ name: r.name }] } : { rows: [], alias_of: String(r.dup_of) }) });
        s.deps.steps = [empty, ordering()];
        s.byTable.person![1] = person(2, 1, { updated_at: at('15:00') });
        s.byTable.person!.splice(2, 1); // 3 is gone from the source
        s.target.rowsSent.length = 0;
        const d = await s.run('delta');
        assert.equal(d.counts.people!.aliases_removed, 2);
        assert.deepEqual(await s.control.aliasCounts(), {});
        // no delete marker is sent for a folded id: it never had a target row
        assert.equal(s.target.rowsSent.flat().some((x) => 'legacy_deleted' in x.values), false);
        assert.equal((await s.control.rowHashes('people', ['3'])).size, 0);
        s.byTable.orders!.forEach((o) => (o.updated_at = at('17:00')));
        const r = await s.run('delta');
        // 3 is gone: its ref is an orphan. 2 now answers "no rows" with no alias: it is no longer folded, so a ref to it is the plain
        // ref of a row answered "no rows" (the documented limit: it resolves to its own id, not to the old canonical)
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['11:fk_orphan']);
        assert.equal(s.sentOrder('10')!.values.person_row, rowIdFor('legacy', PEOPLE, '2'));
      });

      test('a_folded_row_that_is_refused_later_keeps_its_old_alias_and_a_deleted_canonical_stops_resolving', async () => {
        const s = await setup([person(1), person(2, 1)], [order(10, 2)]);
        await s.run();
        s.byTable.person!.splice(0, 1); // the canonical is deleted at the source
        s.byTable.person![0] = person(2, 1);
        const d = await s.run('delta');
        assert.equal(d.counts.people!.deleted, 1);
        s.byTable.orders![0]!.updated_at = at('18:00');
        const r = await s.run('delta');
        assert.deepEqual(await quarantineOf(s, 'orders', r.runId!), ['10:fk_orphan']); // the canonical has no accepted row any more
      });

      test('alias_writes_of_a_finished_run_are_refused_and_write_nothing', async () => {
        const s = await setup([person(1), person(2, 1)]);
        const r = await s.run();
        await assert.rejects(s.control.saveAliases(r.runId!, 'people', [{ aliasId: '7', canonicalId: '1' }]), /no longer running/);
        assert.equal((await s.control.resolveAliases('people', ['7'])).size, 0);
      });

      test('steps_that_run_together_keep_their_own_aliases', async () => {
        const other = folding({ id: 'people2', target: { table: 'people', legacyKey: 'id' } });
        const s = await setup([person(1), person(2, 1)], [], [folding(), other]);
        const r = await s.run('full', { concurrency: 2 });
        assert.equal(r.ok, true);
        assert.deepEqual(await s.control.aliasCounts(), { people: 1, people2: 1 });
      });

      test('logs_hold_counts_and_codes_but_never_an_id_or_value', async () => {
        const s = await setup([person(1), person(2, 1), person(3, 3)]);
        await s.run();
        const all = s.lines.join('\n');
        assert.ok(all.includes('aliases'));
        assert.equal(all.includes('P1 Test'), false);
      });
    });
  }
});
