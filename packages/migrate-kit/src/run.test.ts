import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, mock, test } from 'node:test';
import type { Control } from './control.ts';
import { cases, pgUrl } from './control.testkit.ts';
import { createLogger } from './log.ts';
import { TargetError } from './target.ts';
import { fakeSource, fakeTarget } from './run.testkit.ts';
import { RunRefused, paiseToRupees, rowIdFor, runMigration, type RunDeps } from './run.ts';
import { checkHashKey, hashRow } from './delta.ts';
import { defineStep, type Check, type Step } from './step.ts';
import type { KeysetQuery, Row } from './sources/source.ts';
import type { Overrides } from './quarantine.ts';

// The runner is checked on both control stores (memory always, Postgres when MIGKIT_PG_URL is set; CI requires it). All data is fictional.

const TABLE = '0b1d2c3e-1111-4222-8333-444455557777';
const WF = '0b1d2c3e-1111-4222-8333-444455558888';
const query: KeysetQuery = { table: 'customer', columns: ['id', 'name', 'status', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const at = (hhmm: string): string => `2026-03-10 ${hhmm}:00+00`;
/** a placeholder row hash key in the required form (64 hex characters), not a real secret */
const HASH_KEY = '4711abcdef0123456789abcdef012345'.repeat(2);
/** keys in the wrong form: present, so refused as `hash_key_invalid` by a real run and a dry run alike */
const INVALID_KEYS: unknown[] = [
  HASH_KEY.slice(0, 63),
  `${HASH_KEY}a`,
  `${HASH_KEY}${HASH_KEY}`,
  `${HASH_KEY.slice(0, 63)}z`,
  `${HASH_KEY}\n`,
  ` ${HASH_KEY}`,
  ` ${HASH_KEY.slice(1)}`,
  `${HASH_KEY.slice(1)}\n`,
  '   ',
  'k'.repeat(40), // the old rule (32 or more of anything) passed this
  42,
];
const keyParts = (k: unknown): string[] => (typeof k === 'string' && k.trim() !== '' ? [k.trim(), k.trim().slice(0, 16), k.trim().slice(-16)] : []);
const customers = (): Row[] => [
  { id: 1, name: 'Ana Test', status: 'new', updated_at: at('10:00') },
  { id: 2, name: 'Bo Test', status: 'new', updated_at: at('10:05') },
  { id: 3, name: 'Cy Test', status: 'open', updated_at: at('10:10') },
  { id: 4, name: 'Di Test', status: 'open', updated_at: at('10:20') },
];

const customerStep = (extra: Partial<Parameters<typeof defineStep>[0]> = {}, checks: Check[] = []): Step =>
  defineStep<Row, Record<string, unknown>>({
    id: 'customers',
    source: { source: 'legacy', sql: 'unused' },
    query,
    transform: (r: Row) => ({ rows: [{ name: r.name, status: r.status }] }),
    target: { table: 'customers', legacyKey: 'id', deleted: { legacy_deleted: true }, ...(extra.target as object) },
    checks,
    ...(({ target: _t, ...rest }) => rest)(extra as Record<string, unknown>),
  } as never) as Step;

describe('[platform] migrate-kit runner', () => {
  for (const c of cases) {
    describe(`(${c.name})`, () => {
      const dones: (() => Promise<void>)[] = [];
      afterEach(async () => {
        const all = dones.splice(0);
        for (const d of all) await d(); // every store a test made (some make several), not only the last
      });
      const setup = async (rows = customers(), steps: Step[] = [customerStep()], overrides?: Overrides) => {
        const made = await c.make();
        dones.push(made.done);
        const lines: string[] = [];
        const target = fakeTarget();
        const source = fakeSource(rows);
        const deps: RunDeps = {
          control: made.control,
          target,
          sources: { legacy: source },
          steps,
          tables: { customers: TABLE },
          log: createLogger({ strict: true, write: (l) => lines.push(l) }),
          overrides,
          hashKey: HASH_KEY,
        };
        const run = (mode: 'full' | 'delta', extra: Record<string, unknown> = {}) => runMigration(deps, { mode, dryRun: false, concurrency: 2, ...extra });
        return { control: made.control as Control, target, source, deps, lines, run, seed: made.seedRowHash };
      };

      test('the_postgres_leg_ran_when_required', () => {
        if (process.env.MIGKIT_PG_REQUIRED === '1') assert.ok(pgUrl !== undefined && cases.some((k) => k.name === 'postgres'));
      });

      test('a_full_load_sends_every_row_with_a_stable_id_and_its_legacy_ref', async () => {
        const s = await setup();
        const r = await s.run('full');
        assert.equal(r.ok, true);
        assert.equal(r.steps.customers, 'done');
        const sent = s.target.rowsSent.flat();
        assert.equal(sent.length, 4);
        assert.deepEqual(sent.map((x) => x.legacy), [1, 2, 3, 4].map((id) => ({ source: 'legacy', id: String(id) })));
        assert.deepEqual(sent[0]!.values, { name: 'Ana Test', status: 'new' });
        assert.equal(sent[0]!.id, rowIdFor('legacy', TABLE, '1'));
        assert.match(sent[0]!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(new Set(sent.map((x) => x.id)).size, 4);
        assert.notEqual(rowIdFor('legacy', TABLE, '1'), rowIdFor('legacy2', TABLE, '1'));
        assert.notEqual(rowIdFor('legacy', TABLE, '1'), rowIdFor('legacy', WF, '1'));
        assert.equal((await s.control.getRun(r.runId!))?.status, 'succeeded');
        // a second full load finds every hash and sends nothing
        s.target.rowsSent.length = 0;
        await s.run('full');
        assert.deepEqual(s.target.rowsSent, []);
      });

      test('a_full_load_writes_row_hashes_so_the_first_delta_sees_a_deleted_row', async () => {
        const s = await setup();
        await s.run('full');
        assert.equal((await s.control.rowHashes('customers', ['1', '2', '3', '4'])).size, 4); // (c): the full load stored them
        s.source.rows.splice(1, 1); // customer 2 is deleted in the legacy system
        s.source.rows[0]!.name = 'Ana Edited';
        s.target.rowsSent.length = 0;
        const r = await s.run('delta');
        assert.equal(r.ok, true);
        const sent = s.target.rowsSent.flat();
        assert.deepEqual(sent.map((x) => x.legacy?.id).sort(), ['1', '2']);
        const gone = sent.find((x) => x.legacy?.id === '2')!;
        assert.deepEqual(gone.values, { legacy_deleted: true }); // only the marker is written over the row
        assert.equal(gone.id, rowIdFor('legacy', TABLE, '2'));
        assert.deepEqual(sent.find((x) => x.legacy?.id === '1')!.values, { name: 'Ana Edited', status: 'new' });
        assert.equal(r.counts.customers!.deleted, 1);
        assert.deepEqual([...(await s.control.rowHashes('customers', ['2'])).keys()], []); // forgotten once accepted
      });

      test('a_delete_without_a_deleted_mapping_is_counted_and_not_applied', async () => {
        const step = defineStep<Row, Record<string, unknown>>({ id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: (r) => ({ rows: [{ name: r.name }] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const s = await setup(customers(), [step]);
        await s.run('full');
        s.source.rows.splice(0, 1);
        s.target.rowsSent.length = 0;
        const r = await s.run('delta');
        assert.deepEqual(s.target.rowsSent, []);
        assert.equal(r.counts.customers!.delete_unmapped, 1);
        assert.equal((await s.control.rowHashes('customers', ['1'])).size, 1); // kept, so the next delta reports it again
      });

      test('dry_run_sends_nothing_writes_nothing_and_still_counts', async () => {
        const s = await setup();
        const r = await s.run('full', { dryRun: true });
        assert.deepEqual(s.target.calls, []); // no batch, no rows, no runs
        assert.equal(r.runId, undefined);
        assert.equal(await s.control.latestRun(), undefined); // no control write either
        assert.equal((await s.control.rowHashes('customers', ['1', '2'])).size, 0);
        assert.equal(r.counts.customers!.read, 4);
        assert.equal(r.counts.customers!.would_send, 4);
        // after a real load, a dry delta counts the change and the delete without touching either side
        await s.run('full');
        s.target.calls.length = 0;
        s.source.rows.splice(3, 1);
        s.source.rows[0]!.name = 'Ana Edited';
        const d = await s.run('delta', { dryRun: true });
        assert.deepEqual(s.target.calls, []);
        assert.equal(d.counts.customers!.would_send, 1);
        assert.equal(d.counts.customers!.would_delete, 1);
        assert.equal((await s.control.rowHashes('customers', ['4'])).size, 1);
      });

      test('a_stopped_newest_run_blocks_the_next_run_unless_allowed', async () => {
        const stop: Check = { id: 'always_fails', kind: 'count', expected: async () => 1, actual: async () => 2, stop: true };
        const s = await setup(customers(), [customerStep({}, [stop])]);
        const first = await s.run('full');
        assert.equal(first.stopped, true);
        assert.equal((await s.control.getRun(first.runId!))?.status, 'stopped');
        s.target.calls.length = 0;
        await assert.rejects(s.run('delta'), (e: unknown) => e instanceof RunRefused && /stopped/.test((e as Error).message));
        assert.deepEqual(s.target.calls, []);
        assert.equal((await s.control.latestRun())?.id, first.runId); // no new run was started
        const again = await s.run('delta', { allowAfterStop: true });
        assert.notEqual(again.runId, first.runId);
        // a dry run changes nothing, so it is not blocked
        const dry = await s.run('delta', { dryRun: true });
        assert.equal(dry.runId, undefined);
      });

      test('options_are_strict', async () => {
        const s = await setup();
        for (const bad of [{ dryRun: 'false' }, { dryRun: 1 }, { dryRun: undefined }, { takeover: 'true' }, { allowAfterStop: 1 }, { mode: 'both' }, { concurrency: 0 }, { concurrency: 1.5 }, { only: 'customers' }, { only: ['nope'] }]) {
          await assert.rejects(s.run('full', bad), RunRefused, JSON.stringify(bad));
        }
        assert.equal(await s.control.latestRun(), undefined); // a refused option starts no run
        assert.deepEqual(s.target.calls, []);
      });

      test('a_row_the_target_refuses_is_quarantined_and_comes_back_next_time', async () => {
        const s = await setup();
        s.target.refuseRow = (r) => (r.legacy?.id === '3' ? 'invalid_values' : undefined);
        const r = await s.run('full');
        assert.equal(r.ok, true);
        assert.equal(r.counts.customers!.refused, 1);
        const q = await s.control.listQuarantine('customers', { runId: r.runId });
        assert.deepEqual(q.ids, [{ legacyId: '3', code: 'invalid_values' }]);
        assert.deepEqual([...(await s.control.rowHashes('customers', ['1', '2', '3', '4'])).keys()].sort(), ['1', '2', '4']); // 3 has no hash
        s.target.refuseRow = () => undefined;
        s.target.rowsSent.length = 0;
        await s.run('delta');
        assert.deepEqual(s.target.rowsSent.flat().map((x) => x.legacy?.id), ['3']);
      });

      test('a_refusal_reason_that_is_not_a_code_is_stored_as_refused', async () => {
        const s = await setup();
        s.target.refuseRow = (r) => (r.legacy?.id === '1' ? 'Ana Test cannot be saved' : undefined);
        const r = await s.run('full');
        assert.deepEqual((await s.control.listQuarantine('customers', { runId: r.runId })).ids, [{ legacyId: '1', code: 'refused' }]);
      });

      test('transform_quarantine_throws_and_empty_results_are_handled_without_values', async () => {
        const step = defineStep<Row, Record<string, unknown>>({
          id: 'customers',
          source: { source: 'legacy', sql: 'x' },
          query,
          transform: (r) => {
            if (r.id === 1) return { quarantine: { code: 'bad_status', ref: String(r.id) } };
            if (r.id === 2) throw new Error(`cannot read ${String(r.name)}`);
            if (r.id === 3) return { rows: [] };
            return { rows: [{ name: r.name }] };
          },
          target: { table: 'customers', legacyKey: 'id' },
        }) as Step;
        const s = await setup(customers(), [step]);
        const r = await s.run('full');
        assert.equal(r.ok, true);
        const q = await s.control.listQuarantine('customers', { runId: r.runId });
        assert.deepEqual(q.ids, [{ legacyId: '1', code: 'bad_status' }, { legacyId: '2', code: 'transform_error' }]);
        assert.deepEqual(s.target.rowsSent.flat().map((x) => x.legacy?.id), ['4']);
        assert.deepEqual([...(await s.control.rowHashes('customers', ['1', '2', '3', '4'])).keys()].sort(), ['3', '4']); // an empty result is done; a quarantined row is not
        const out = JSON.stringify(r) + s.lines.join('\n');
        assert.ok(!out.includes('Test'), 'a row value reached the result or the log');
      });

      test('a_row_with_two_results_is_quarantined_not_guessed', async () => {
        const step = defineStep<Row, Record<string, unknown>>({ id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: (r) => ({ rows: [{ a: r.id }, { b: r.id }] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const s = await setup(customers(), [step]);
        const r = await s.run('full');
        assert.deepEqual(s.target.rowsSent, []);
        assert.equal((await s.control.listQuarantine('customers', { runId: r.runId })).counts.too_many_rows, 4);
      });

      test('overrides_patch_and_skip_before_the_transform', async () => {
        const overrides: Overrides = {
          entries: [
            { step: 'customers', legacyId: '1', code: 'bad_status', action: 'set', values: { status: 'fixed' } },
            { step: 'customers', legacyId: '2', code: 'bad_status', action: 'skip' },
          ],
        } as Overrides;
        const s = await setup(customers(), [customerStep()], overrides);
        const r = await s.run('full');
        const sent = s.target.rowsSent.flat();
        assert.deepEqual(sent.map((x) => x.legacy?.id), ['1', '3', '4']);
        assert.deepEqual(sent[0]!.values, { name: 'Ana Test', status: 'fixed' });
        assert.equal(r.counts.customers!.skipped, 1);
        assert.equal((await s.control.listQuarantine('customers', { runId: r.runId })).resolved, 1);
      });

      test('runs_follow_their_rows_and_moved_ones_are_counted', async () => {
        const step = defineStep<Row, Record<string, unknown>>({
          id: 'customers',
          source: { source: 'legacy', sql: 'x' },
          query,
          transform: (r) => ({ rows: [{ name: r.name }] }),
          target: { table: 'customers', legacyKey: 'id', run: (r) => (r.id === 4 ? undefined : { workflowId: WF, stateKey: String(r.status), startedAt: '2026-03-10T10:00:00Z' }) },
        }) as Step;
        const s = await setup(customers(), [step]);
        const first = await s.run('full');
        const items = s.target.runsSent.flat();
        assert.equal(items.length, 3); // customer 4 has no run
        assert.deepEqual(items[0], { rowId: rowIdFor('legacy', TABLE, '1'), workflowId: WF, stateKey: 'new', startedAt: '2026-03-10T10:00:00Z' });
        assert.equal(first.counts.customers!.runs_adopted, 3);
        assert.deepEqual(s.target.policies, ['from_original_start']); // a run keeps the time it had in the old system
        s.source.rows[0]!.status = 'open';
        s.source.rows[0]!.updated_at = at('11:00');
        s.target.runStatus = () => 'moved';
        s.target.refuseRun = (i) => (i.rowId === rowIdFor('legacy', TABLE, '1') ? 'unknown_state' : undefined);
        s.target.runsSent.length = 0;
        const r = await s.run('delta');
        assert.equal(r.counts.customers!.runs_refused, 1);
        assert.deepEqual((await s.control.listQuarantine('customers', { runId: r.runId })).ids, [{ legacyId: '1', code: 'run_unknown_state' }]);
        s.target.refuseRun = () => undefined;
        const again = await s.run('delta');
        assert.equal(again.counts.customers!.runs_moved, 1); // the refused run is offered again and now moves
      });

      test('batches_open_only_when_there_is_something_to_send_and_close_when_the_step_ends', async () => {
        const s = await setup();
        await s.run('full');
        assert.deepEqual(s.target.calls.filter((x) => x.startsWith('openBatch') || x.startsWith('closeBatch')), ['openBatch rows', 'closeBatch batch-1']);
        s.target.calls.length = 0;
        await s.run('delta'); // nothing changed
        assert.deepEqual(s.target.calls, []);
      });

      test('a_failing_step_gives_a_code_skips_its_dependants_and_fails_the_run', async () => {
        const second = defineStep<Row, Record<string, unknown>>({ id: 'orders', dependsOn: ['customers'], source: { source: 'legacy', sql: 'x' }, query, transform: () => ({ rows: [{}] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const s = await setup(customers(), [customerStep(), second]);
        s.target.fail = new TargetError('POST /x answered 500', 500, 5);
        const r = await s.run('full');
        assert.equal(r.ok, false);
        assert.deepEqual(r.steps, { customers: 'failed', orders: 'skipped' });
        assert.equal((await s.control.getRun(r.runId!))?.status, 'failed');
        assert.ok(s.lines.some((l) => JSON.parse(l).event === 'step.failed' && JSON.parse(l).codes[0] === 'target_error'));
        assert.ok(!s.lines.join('').includes('POST'));
      });

      test('a_step_with_no_query_or_an_unknown_source_or_table_fails_by_code', async () => {
        const noQuery = defineStep<Row, Record<string, unknown>>({ id: 'customers', source: { source: 'legacy', sql: 'x' }, transform: () => ({ rows: [] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const noSource = defineStep<Row, Record<string, unknown>>({ id: 'orders', source: { source: 'elsewhere', sql: 'x' }, query, transform: () => ({ rows: [] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const noTable = defineStep<Row, Record<string, unknown>>({ id: 'notes', source: { source: 'legacy', sql: 'x' }, query, transform: () => ({ rows: [] }), target: { table: 'missing', legacyKey: 'id' } }) as Step;
        const s = await setup(customers(), [noQuery, noSource, noTable]);
        const r = await s.run('full');
        assert.deepEqual(r.steps, { customers: 'failed', orders: 'failed', notes: 'failed' });
        const codes = s.lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'step.failed').map((l) => l.codes[0]).sort();
        assert.deepEqual(codes, ['no_query', 'unknown_source', 'unknown_table']);
      });

      test('checks_run_after_the_steps_and_a_failed_one_is_reported', async () => {
        const mismatch: Check = { id: 'counts_agree', kind: 'count', expected: async () => 4, actual: async () => 3 };
        const s = await setup(customers(), [customerStep({}, [mismatch])]);
        const r = await s.run('full');
        assert.equal(r.reconOk, false);
        assert.equal(r.stopped, false);
        assert.equal((await s.control.getRun(r.runId!))?.status, 'succeeded');
        assert.deepEqual((await s.control.listRecon(r.runId!)).map((x) => [x.checkId, x.ok]), [['counts_agree', false]]);
      });

      test('a_refused_delete_marker_keeps_its_hash_so_the_delete_is_retried', async () => {
        const s = await setup();
        await s.run('full');
        s.source.rows.splice(1, 1);
        s.target.refuseRow = (r) => (r.legacy?.id === '2' ? 'invalid_values' : undefined);
        const r = await s.run('delta');
        assert.equal(r.counts.customers!.refused, 1);
        assert.equal(r.counts.customers!.deleted ?? 0, 0);
        assert.deepEqual([...(await s.control.rowHashes('customers', ['2'])).keys()], ['2']); // not forgotten
        s.target.refuseRow = () => undefined;
        s.target.rowsSent.length = 0;
        const again = await s.run('delta');
        assert.deepEqual(s.target.rowsSent.flat().map((x) => x.legacy?.id), ['2']); // retried
        assert.equal(again.counts.customers!.deleted, 1);
      });

      test('checks_that_cannot_run_end_the_run_failed', async () => {
        const ok = customerStep();
        const broken = { ...ok, checks: [{ id: 'Bad Id', kind: 'count', expected: async () => 1, actual: async () => 1 }] } as unknown as Step;
        const s = await setup(customers(), [broken]);
        const r = await s.run('full');
        assert.equal(r.reconOk, false);
        assert.equal((await s.control.getRun(r.runId!))?.status, 'failed');
      });

      test('a_graph_that_cannot_run_ends_the_run_as_failed', async () => {
        const orphan = defineStep<Row, Record<string, unknown>>({ id: 'orders', dependsOn: ['nowhere'], source: { source: 'legacy', sql: 'x' }, query, transform: () => ({ rows: [] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
        const s = await setup(customers(), [customerStep(), orphan]);
        await assert.rejects(s.run('full'), /unknown step/);
        const last = await s.control.latestRun();
        assert.equal(last?.status, 'failed'); // not left "running", which would block every later start
        assert.deepEqual(s.target.calls, []);
      });

      // ---- MIG2-K: column map and pre-checks ----
      const ORDERS = '0b1d2c3e-1111-4222-8333-444455559999';
      const orderQuery: KeysetQuery = { table: 'orders', columns: ['id', 'customer_id', 'fee_paise', 'note', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
      const orderRows = (extra: Row[] = []): Row[] => [{ id: 10, customer_id: 1, fee_paise: 118000, note: 'private', updated_at: at('11:00') }, ...extra];
      const orderStep = (over: Partial<Parameters<typeof defineStep>[0]> = {}): Step =>
        defineStep<Row, Record<string, unknown>>({
          id: 'orders',
          dependsOn: ['customers'],
          source: { source: 'legacy', sql: 'x' },
          query: orderQuery,
          transform: (r: Row) => ({ rows: [{ customer: { source: 'legacy', id: String(r.customer_id) }, fee: r.fee_paise, note: r.note }] }),
          target: { table: 'orders', legacyKey: 'id' },
          columns: { customer: { column: 'customer_row', ref: { step: 'customers' } }, fee: { column: 'fee_rupees', unit: 'paise_to_rupees' } },
          ...over,
        } as never) as Step;
      // one fake source serves both steps: it returns the rows of whichever step asks
      const twoStepSetup = async (orders: Row[], over: Partial<Parameters<typeof defineStep>[0]> = {}, only?: string[]) => {
        const s = await setup(customers(), [customerStep(), orderStep(over)]);
        const byTable: Record<string, Row[]> = { customer: s.source.rows, orders };
        const lookup = (q: KeysetQuery) => fakeSource(byTable[q.table!]!).batches(q);
        s.deps.sources.legacy = { ...s.source, batches: lookup } as never;
        s.deps.tables = { customers: TABLE, orders: ORDERS };
        return { ...s, run2: () => runMigration(s.deps, { mode: 'full', dryRun: false, concurrency: 1, ...(only ? { only } : {}) }) };
      };

      test('unmapped_keys_are_not_sent', async () => {
        const s = await twoStepSetup(orderRows());
        const r = await s.run2();
        assert.equal(r.ok, true);
        const sent = s.target.rowsSent.flat().find((x) => x.legacy?.id === '10')!;
        assert.deepEqual(Object.keys(sent.values).sort(), ['customer_row', 'fee_rupees']); // `note` has no column: dropped, and the keys are renamed
        assert.equal(JSON.stringify(sent).includes('private'), false);
        // a step without a map still sends the transform output as it is
        assert.deepEqual(s.target.rowsSent.flat().find((x) => x.legacy?.id === '1')!.values, { name: 'Ana Test', status: 'new' });
      });

      test('legacy_ref_resolves_to_target_id', async () => {
        const s = await twoStepSetup(orderRows());
        await s.run2();
        const sent = s.target.rowsSent.flat().find((x) => x.legacy?.id === '10')!;
        assert.equal(sent.values.customer_row, rowIdFor('legacy', TABLE, '1'));
        assert.equal(sent.values.customer_row, s.target.rowsSent.flat().find((x) => x.legacy?.id === '1')!.id); // the id the customer row was actually sent under
      });

      test('unresolved_ref_is_fk_orphan', async () => {
        const s = await twoStepSetup(orderRows([{ id: 11, customer_id: 99, fee_paise: 500, note: 'x', updated_at: at('11:05') }]));
        const r = await s.run2();
        assert.equal(r.ok, true);
        const sentIds = s.target.rowsSent.flat().map((x) => x.legacy?.id);
        assert.equal(sentIds.includes('11'), false); // never sent
        assert.equal(sentIds.includes('10'), true);
        const q = await s.control.listQuarantine('orders', { runId: r.runId! });
        assert.deepEqual(q.counts, { fk_orphan: 1 });
        assert.deepEqual(q.ids, [{ legacyId: '11', code: 'fk_orphan' }]);
        assert.equal(r.counts.orders!.quarantined, 1);
        assert.equal((await s.control.rowHashes('orders', ['11'])).size, 0); // not accepted: tried again next run
        // a dry run counts it the same way
        const d = await runMigration(s.deps, { mode: 'full', dryRun: true, concurrency: 1 });
        assert.equal(d.counts.orders!.would_quarantine, 1);
        assert.equal(d.counts.orders!.would_send ?? 0, 0);
      });

      test('paise_column_lands_in_rupees_exactly', async () => {
        const fees = [118000, 5, 99, 100, 0, 1234567890123];
        const rows = fees.map((f, i) => ({ id: 20 + i, customer_id: 1, fee_paise: f, note: 'n', updated_at: at('12:00') }));
        const s = await twoStepSetup(rows);
        await s.run2();
        const got = Object.fromEntries(s.target.rowsSent.flat().filter((x) => Number(x.legacy?.id) >= 20).map((x) => [x.legacy!.id, x.values.fee_rupees]));
        assert.deepEqual(got, { 20: '1180.00', 21: '0.05', 22: '0.99', 23: '1.00', 24: '0.00', 25: '12345678901.23' });
        assert.equal(paiseToRupees(-150), '-1.50');
        assert.equal(paiseToRupees('9007199254740993'), '90071992547409.93'); // past 2^53: still exact
        for (const bad of [1.5, '1.5', NaN, true, {}]) assert.equal(paiseToRupees(bad), undefined);
        // a fee that is not whole paise is quarantined, not rounded
        const s2 = await twoStepSetup([{ id: 30, customer_id: 1, fee_paise: 1.5, note: 'n', updated_at: at('12:00') }]);
        const r2 = await s2.run2();
        assert.equal(s2.target.rowsSent.flat().some((x) => x.legacy?.id === '30'), false);
        assert.deepEqual((await s2.control.listQuarantine('orders', { runId: r2.runId! })).counts, { bad_column_value: 1 });
      });

      test('a_mapped_key_the_transform_did_not_set_is_quarantined_not_sent_as_null', async () => {
        const typo = orderStep({ transform: (r: Row) => ({ rows: [{ customer: { source: 'legacy', id: String(r.customer_id) }, fee_typo: r.fee_paise }] }) } as never);
        const s = await twoStepSetup(orderRows(), {});
        s.deps.steps = [s.deps.steps[0]!, typo];
        const r = await s.run2();
        assert.equal(s.target.rowsSent.flat().some((x) => x.legacy?.id === '10'), false);
        assert.deepEqual((await s.control.listQuarantine('orders', { runId: r.runId! })).counts, { missing_column: 1 });
        // a plain key that is absent is the same, and an explicit null is sent as null
        const plain = orderStep({ columns: { note: 'note_text' }, dependsOn: [], transform: () => ({ rows: [{}] }) } as never);
        const s2 = await twoStepSetup(orderRows());
        s2.deps.steps = [s2.deps.steps[0]!, plain];
        const r2 = await s2.run2();
        assert.deepEqual((await s2.control.listQuarantine('orders', { runId: r2.runId! })).counts, { missing_column: 1 });
        const nul = orderStep({ columns: { note: 'note_text', fee: { column: 'fee_rupees', unit: 'paise_to_rupees' } }, dependsOn: [], transform: () => ({ rows: [{ note: null, fee: null }] }) } as never);
        const s3 = await twoStepSetup(orderRows());
        s3.deps.steps = [s3.deps.steps[0]!, nul];
        await s3.run2();
        assert.deepEqual(s3.target.rowsSent.flat().find((x) => x.legacy?.id === '10')!.values, { note_text: null, fee_rupees: null });
      });

      test('a_ref_with_the_wrong_source_or_unknown_shape_is_an_orphan_and_a_null_ref_stays_null', async () => {
        const wrong = orderStep({ transform: (r: Row) => ({ rows: [{ customer: { source: 'other', id: String(r.customer_id) }, fee: r.fee_paise }] }) } as never);
        const s = await twoStepSetup(orderRows());
        s.deps.steps = [s.deps.steps[0]!, wrong];
        const r = await s.run2();
        assert.deepEqual((await s.control.listQuarantine('orders', { runId: r.runId! })).counts, { fk_orphan: 1 });
        const nullRef = orderStep({ transform: (r: Row) => ({ rows: [{ customer: null, fee: r.fee_paise }] }) } as never);
        const s2 = await twoStepSetup(orderRows());
        s2.deps.steps = [s2.deps.steps[0]!, nullRef];
        await s2.run2();
        assert.equal(s2.target.rowsSent.flat().find((x) => x.legacy?.id === '10')!.values.customer_row, null);
      });

      test('pre_checks_read_the_run_mode_and_honour_tolerance_and_dry_runs_skip_them', async () => {
        const modes: (string | undefined)[] = [];
        const emptyOnFull: Check = { id: 'tables_empty', kind: 'count', expected: async () => 0, actual: async (ctx) => (modes.push(ctx.mode), 0) };
        const s = await setup(customers(), [customerStep({ preChecks: [emptyOnFull] } as never)]);
        await s.run('full');
        await s.run('delta');
        assert.deepEqual(modes, ['full', 'delta']);
        const dry = await setup(customers(), [customerStep({ preChecks: [emptyOnFull] } as never)]);
        modes.length = 0;
        await dry.run('full', { dryRun: true });
        assert.deepEqual(modes, []); // a dry run does not run them
        const within: Check = { id: 'near', kind: 'count', expected: async () => 10, actual: async () => 12, tolerance: 2 };
        const beyond: Check = { id: 'far', kind: 'count', expected: async () => 10, actual: async () => 13, tolerance: 2 };
        assert.equal((await (await setup(customers(), [customerStep({ preChecks: [within] } as never)])).run('full')).ok, true);
        assert.equal((await (await setup(customers(), [customerStep({ preChecks: [beyond] } as never)])).run('full')).ok, false);
      });

      test('pre_check_failure_stops_before_any_write', async () => {
        const failing: Check = { id: 'tables_empty', kind: 'count', expected: async () => 0, actual: async () => 3 };
        const s = await setup(customers(), [customerStep({ preChecks: [failing] } as never)]);
        const r = await s.run('full');
        assert.equal(r.ok, false);
        assert.equal(r.steps.customers, 'failed');
        assert.deepEqual(s.target.calls, []); // no batch opened, no row sent
        assert.equal((await s.control.rowHashes('customers', ['1', '2', '3', '4'])).size, 0);
        const unmeasurable: Check = { id: 'tables_empty', kind: 'count', expected: async () => 0, actual: async () => { throw new Error('db down'); } };
        const s2 = await setup(customers(), [customerStep({ preChecks: [unmeasurable] } as never)]);
        assert.equal((await s2.run('full')).steps.customers, 'failed');
        assert.deepEqual(s2.target.calls, []);
        // a passing pre-check lets the load through, and post-checks still run after it
        const passing: Check = { id: 'tables_empty', kind: 'count', expected: async () => 0, actual: async () => 0 };
        const s3 = await setup(customers(), [customerStep({ preChecks: [passing] } as never, [{ id: 'after', kind: 'count', expected: async () => 4, actual: async () => 4 }])]);
        const r3 = await s3.run('full');
        assert.equal(r3.ok, true);
        assert.equal(s3.target.rowsSent.flat().length, 4);
        assert.deepEqual((await s3.control.listRecon(r3.runId!)).map((x) => x.checkId), ['after']); // pre-checks are not stored as recon rows
      });

      test('the_column_map_and_pre_checks_are_validated', () => {
        const base = { id: 'orders', dependsOn: ['customers'], source: { source: 'legacy', sql: 'x' }, query: orderQuery, transform: () => ({ rows: [{}] }), target: { table: 'orders', legacyKey: 'id' } };
        const make = (extra: Record<string, unknown>) => () => defineStep({ ...base, ...extra } as never);
        assert.throws(make({ columns: {} }), /at least one key/);
        assert.throws(make({ columns: { a: 'x', b: 'x' } }), /mapped twice/);
        assert.throws(make({ columns: { a: 'Bad Name' } }), /invalid column name/);
        assert.throws(make({ columns: { a: { column: 'x', unit: 'kilo' } } }), /unit must be/);
        assert.throws(make({ columns: { a: { column: 'x', ref: { step: 'other' } } } }), /must be in dependsOn/);
        assert.throws(make({ columns: { a: { column: 'x', ref: { step: 'customers' }, unit: 'paise_to_rupees' } } }), /not both/);
        assert.throws(make({ preChecks: [{ id: 'Bad' }] }), /invalid check id/);
        assert.throws(make({ columns: { a: { column: 'x', colum: 'y' } } }), /unknown field/);
        assert.doesNotThrow(make({ columns: { a: 'x', b: { column: 'y', ref: { step: 'customers' } } } }));
      });

      test('takeover_replaces_a_run_that_was_killed', async () => {
        const s = await setup();
        const dead = await s.control.startRun('full');
        await assert.rejects(s.run('full'), Error);
        const r = await s.run('full', { takeover: true });
        assert.equal(r.ok, true);
        assert.equal((await s.control.getRun(dead))?.status, 'aborted');
      });

      // ---- the row hash key ----
      test('a_real_run_refuses_without_a_hash_key_and_starts_with_one', async () => {
        for (const hashKey of [undefined, '']) {
          const s = await setup();
          s.deps.hashKey = hashKey;
          await assert.rejects(s.run('full'), (e: unknown) => e instanceof RunRefused && e.code === 'hash_key_missing' && e.message === 'hash_key_missing: a real run needs MIG_HASH_KEY; MIG_HASH_KEY must be exactly 64 hex characters', JSON.stringify(hashKey));
          assert.equal(await s.control.latestRun(), undefined); // nothing was started
          assert.deepEqual(s.target.calls, []);
          assert.deepEqual(s.lines, []);
        }
        const s = await setup();
        const good = 'ABCDEF0123456789'.repeat(4); // exactly 64 hex, either case
        s.deps.hashKey = good;
        const r = await s.run('full');
        assert.equal(r.ok, true);
        assert.equal(s.target.rowsSent.flat().length, 4);
        assert.equal((await s.control.rowHashes('customers', ['1'])).get('1'), hashRow(query, customers()[0]!, good));
        const all = s.lines.join('\n') + JSON.stringify(r);
        assert.ok(!all.includes(good) && !all.includes(HASH_KEY), 'the key reached a log line or the result');
      });

      test('a_key_in_the_wrong_form_is_refused_by_a_real_run_and_a_dry_run_and_never_shown', async () => {
        for (const hashKey of INVALID_KEYS) {
          for (const dryRun of [false, true]) {
            const s = await setup();
            s.deps.hashKey = hashKey as string;
            let text = '';
            await assert.rejects(s.run('full', { dryRun }), (e: unknown) => {
              text = `${(e as Error).message}\n${(e as Error).stack ?? ''}\n${JSON.stringify(e)}`;
              return e instanceof RunRefused && e.code === 'hash_key_invalid' && e.message === 'hash_key_invalid: MIG_HASH_KEY must be exactly 64 hex characters';
            }, `${JSON.stringify(hashKey)} dry=${dryRun}`);
            for (const p of keyParts(hashKey)) assert.ok(!text.includes(p) && !s.lines.join('\n').includes(p), 'the key reached the error or a log line');
            assert.equal(await s.control.latestRun(), undefined); // nothing was started
            assert.deepEqual(s.target.calls, []);
            assert.deepEqual(s.lines, []);
            assert.deepEqual(s.target.rowsSent, []);
          }
        }
      });

      test('the_hash_key_never_reaches_a_log_line_an_event_or_the_result', async () => {
        const s = await setup();
        const r1 = await s.run('full');
        s.source.rows[0]!.name = 'Ana Test (edited)';
        const r2 = await s.run('delta');
        const d = await s.run('delta', { dryRun: true });
        assert.ok(s.lines.length > 0);
        const all = [...s.lines, JSON.stringify([r1, r2, d])].join('\n');
        assert.ok(!all.includes(HASH_KEY) && !all.includes(HASH_KEY.slice(0, 20)), 'the key reached a log line or the result');
        assert.ok(!s.lines.some((l) => l.includes('hash_key_ephemeral'))); // a configured key is used by the dry run too
        assert.equal(d.counts.customers!.changed ?? 0, 0); // same key: the stored hashes match
      });

      test('a_dry_run_without_a_key_uses_a_fresh_random_one_and_never_prints_it', async () => {
        const s = await setup();
        await s.run('full'); // stored with HASH_KEY
        s.deps.hashKey = undefined;
        const made: string[] = [];
        const real = crypto.randomBytes;
        mock.method(crypto, 'randomBytes', (n: number) => {
          const b = real(n);
          made.push(b.toString('hex'));
          return b;
        });
        syncBuiltinESMExports(); // the runner's named import sees the spy
        let d1, d2;
        try {
          d1 = await s.run('full', { dryRun: true });
          d2 = await s.run('full', { dryRun: true });
        } finally {
          mock.restoreAll();
          syncBuiltinESMExports();
        }
        assert.equal(made.length, 2); // one key per dry run
        assert.notEqual(made[0], made[1]);
        for (const k of made) assert.equal(checkHashKey(k), 'ok'); // the random key is in the same form: 64 hex
        assert.equal(d1.runId, undefined);
        assert.equal(d1.counts.customers!.changed, 4); // another key than the stored hashes': every row reads as changed
        assert.equal(d2.counts.customers!.changed, 4);
        assert.equal(d1.counts.customers!.legacy_hash ?? 0, 0);
        const all = [...s.lines, JSON.stringify([d1, d2])].join('\n');
        for (const k of made) assert.ok(!all.includes(k) && !all.includes(k.slice(0, 16)), 'the ephemeral key reached a log line or the result');
        assert.equal(s.lines.filter((l) => l.includes('hash_key_ephemeral')).length, 2); // the run start says so, by code
        assert.deepEqual((await s.control.latestRun())?.status, 'succeeded'); // the dry runs recorded nothing
      });

      test('a_legacy_md5_row_is_changed_in_a_dry_run_and_a_real_run_and_replaced_once_accepted', async () => {
        const s = await setup();
        await s.run('full');
        const md5 = crypto.createHash('md5').update(JSON.stringify({ id: 2, name: 'Bo Test', status: 'new', updated_at: at('10:05') })).digest('hex');
        await s.seed('customers', '2', md5); // what an earlier kit version stored for the unchanged row 2
        const d = await s.run('delta', { dryRun: true });
        assert.equal(d.counts.customers!.changed, 1);
        assert.equal(d.counts.customers!.legacy_hash, 1);
        assert.equal(d.counts.customers!.would_send, 1);
        assert.equal((await s.control.rowHashes('customers', ['2'])).get('2'), md5); // a dry run writes nothing
        s.target.rowsSent.length = 0;
        const r = await s.run('delta');
        assert.equal(r.counts.customers!.legacy_hash, 1);
        assert.deepEqual(s.target.rowsSent.flat().map((x) => x.legacy?.id), ['2']); // sent again (idempotent on the target)
        assert.equal((await s.control.rowHashes('customers', ['2'])).get('2'), hashRow(query, customers()[1]!, HASH_KEY)); // the md5 is gone
        const after = await s.run('delta', { dryRun: true });
        assert.equal(after.counts.customers!.changed ?? 0, 0);
        assert.equal(after.counts.customers!.legacy_hash ?? 0, 0);
      });

      test('a_changed_key_makes_every_row_changed_once', async () => {
        const s = await setup();
        await s.run('full');
        assert.equal((await s.run('delta')).counts.customers!.changed ?? 0, 0);
        s.deps.hashKey = '4712fedcba9876543210fedcba987654'.repeat(2); // another valid key
        assert.equal((await s.run('delta')).counts.customers!.changed, 4);
        assert.equal((await s.run('delta')).counts.customers!.changed ?? 0, 0);
      });
    });
  }
});
