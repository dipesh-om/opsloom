import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ControlError } from './control.ts';
import { cases, pgUrl } from './control.testkit.ts';
import { ReconError, runChecks, summary, writeHtmlReport } from './recon.ts';
import { defineStep, type Check, type Step } from './step.ts';

// Reconciliation is checked on both control stores (memory always, Postgres when MIGKIT_PG_URL is set; CI requires it). Fictional data only.

const dir = mkdtempSync(join(tmpdir(), 'migkit-recon-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

describe('[platform] migrate-kit recon (postgres leg is required in CI)', () => {
  test('the_postgres_leg_ran_when_required', () => {
    if (process.env.MIGKIT_PG_REQUIRED === '1') assert.ok(pgUrl !== undefined && cases.some((c) => c.name === 'postgres'), 'MIGKIT_PG_REQUIRED=1 but MIGKIT_PG_URL is not set');
  });
});

const step = (id: string, checks: Check[] = []): Step =>
  defineStep({ id, source: { source: 'legacy', sql: 'select 1' }, transform: (r: unknown) => ({ rows: [r] }), target: { table: 'people', legacyKey: 'legacy_id' }, checks });
const num =
  (n: number) =>
  async (): Promise<number> =>
    n;
const check = (id: string, kind: Check['kind'], expected: number, actual: number, more: Partial<Check> = {}): Check => ({ id, kind, expected: num(expected), actual: num(actual), ...more });
const NO_RUN = '00000000-0000-4000-8000-000000000000';

describe('[platform] migrate-kit checks are validated', () => {
  test('define_step_refuses_bad_checks', () => {
    const c = check('rows_match', 'count', 1, 1);
    const bad = (more: Partial<Check> | Check[], why: RegExp) =>
      assert.throws(() => step('people', Array.isArray(more) ? more : [{ ...c, ...more }]), (e: unknown) => e instanceof Error && why.test(e.message), JSON.stringify(Array.isArray(more) ? 'list' : Object.keys(more)));
    bad({ kind: 'median' as unknown as Check['kind'] }, /kind/);
    bad({ id: 'Bad Id' }, /check id/);
    bad({ tolerance: -1 }, /tolerance/);
    bad({ tolerance: Number.NaN }, /tolerance/);
    bad({ tolerance: Number.POSITIVE_INFINITY }, /tolerance/);
    bad({ tolerance: '1' as unknown as number }, /tolerance/);
    bad({ stop: 'yes' as unknown as boolean }, /stop/); // a strict boolean: "yes" must not read as true
    bad({ stop: 1 as unknown as boolean }, /stop/);
    bad({ expected: 5 as unknown as Check['expected'] }, /expected/);
    bad({ actual: undefined as unknown as Check['actual'] }, /actual/);
    bad([c, { ...c }], /twice/);
    step('people', [c, { ...c, id: 'other_rows' }, { ...c, id: 'tol_zero', tolerance: 0, stop: false }]);
  });
});

for (const k of cases) {
  describe(`[platform] migrate-kit recon (${k.name})`, () => {
    const make = async (t: { after(fn: () => Promise<void>): void }) => {
      const made = await k.make();
      t.after(made.done);
      return made;
    };

    test('count_check_within_tolerance_ok', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const people = step('people', [check('rows_match', 'count', 1000, 1003, { tolerance: 5 }), check('rows_edge', 'count', 1000, 995, { tolerance: 5 }), check('rows_exact', 'count', 7, 7)]);
      const r = await runChecks(control, run, [people]);
      assert.deepEqual({ ok: r.ok, stopped: r.stopped }, { ok: true, stopped: [] });
      assert.deepEqual(await control.listRecon(run), [
        { stepId: 'people', checkId: 'rows_edge', expected: '1000', actual: '995', ok: true },
        { stepId: 'people', checkId: 'rows_exact', expected: '7', actual: '7', ok: true },
        { stepId: 'people', checkId: 'rows_match', expected: '1000', actual: '1003', ok: true },
      ]);
      assert.equal((await control.getRun(run))?.status, 'running'); // a good result does not end the run
    });

    test('no_tolerance_means_exact_and_a_failure_without_stop_does_not_stop', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const r = await runChecks(control, run, [step('people', [check('rows_match', 'count', 1000, 1001), check('rows_stop_off', 'count', 1, 2, { stop: false })])]);
      assert.deepEqual({ ok: r.ok, stopped: r.stopped.length }, { ok: false, stopped: 0 });
      assert.deepEqual((await control.listRecon(run)).map((x) => [x.checkId, x.ok]), [['rows_match', false], ['rows_stop_off', false]]);
      assert.equal((await control.getRun(run))?.status, 'running');
    });

    test('sum_check_off_by_more_than_tolerance_stops', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const total = check('total_paid', 'sum', 1250.5, 1240.25, { tolerance: 0.5, stop: true });
      const fine = check('total_fee', 'sum', 10.25, 10.5, { tolerance: 0.25, stop: true }); // exactly at the tolerance
      const orders = step('orders', [total, fine]);
      const people = step('people', [check('rows_match', 'count', 3, 3, { stop: true })]);
      const r = await runChecks(control, run, [orders, people]);
      assert.equal(r.ok, false);
      assert.deepEqual(r.stopped.map((c) => c.id), ['total_paid']);
      assert.equal(r.stopped[0], total);
      const got = await control.getRun(run);
      assert.equal(got?.status, 'stopped');
      assert.ok(got?.finishedAt !== undefined);
      assert.deepEqual((await control.listRecon(run)).map((x) => [x.stepId, x.checkId, x.expected, x.actual, x.ok]), [
        ['orders', 'total_fee', '10.25', '10.5', true],
        ['orders', 'total_paid', '1250.5', '1240.25', false],
        ['people', 'rows_match', '3', '3', true], // every check is measured, even after one has stopped the run
      ]);
      await assert.rejects(control.recordQuarantine(run, 'orders', '1', 'late_row'), ControlError); // a stopped run writes nothing more
      await assert.rejects(control.checkpoint(run, 'orders', { id: 1 }, 1), ControlError);
      await control.finishRun(run, 'stopped'); // the same status again is fine
      await assert.rejects(control.finishRun(run, 'succeeded'), /already stopped/);
      assert.ok((await control.startRun('delta')).length > 0); // and the next run can start without a takeover
    });

    test('a_check_that_cannot_be_measured_fails_without_echoing_why', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const boom = (): Promise<number> => Promise.reject(new Error('relation "secret.priya_fictional@example.test" does not exist'));
      const odd = (n: number): Check => check(`odd_${String(n).replace(/\W/g, '_').toLowerCase()}`, 'sum', 1, n);
      const checks: Check[] = [
        { id: 'throws', kind: 'count', expected: boom, actual: num(1) },
        { id: 'throws_sync', kind: 'count', expected: num(1), actual: (() => { throw new Error('priya_fictional@example.test'); }) as Check['actual'] },
        odd(Number.NaN),
        odd(Number.POSITIVE_INFINITY),
        check('count_fraction', 'count', 1, 1.5),
        check('count_negative', 'count', 1, -1),
        check('count_unsafe', 'count', 1, 2 ** 60),
        check('fk_fraction', 'fk', 0, 0.5),
        { id: 'not_a_number', kind: 'sql', expected: num(1), actual: (async () => '1') as unknown as Check['actual'] },
      ];
      const r = await runChecks(control, run, [step('people', checks)]);
      assert.equal(r.ok, false);
      const rows = await control.listRecon(run);
      assert.equal(rows.length, checks.length);
      assert.ok(rows.every((x) => x.ok === false));
      assert.ok(rows.every((x) => x.expected === 'n/a' || x.actual === 'n/a'));
      assert.ok(!JSON.stringify(rows).includes('priya_fictional'));
      // a fraction is fine for a sum
      await control.finishRun(run, 'failed');
      const run2 = await control.startRun('full');
      assert.equal((await runChecks(control, run2, [step('orders', [check('total_paid', 'sum', 0.5, 0.5)])])).ok, true);
    });

    test('run_checks_needs_a_running_run_and_measures_nothing_otherwise', async (t) => {
      const { control } = await make(t);
      let calls = 0;
      const counted = (): Check => ({ id: 'rows_match', kind: 'count', expected: async () => (calls++, 1), actual: async () => (calls++, 1) });
      const steps = [step('people', [counted()])];
      const ended = await control.startRun('full');
      await control.finishRun(ended, 'succeeded');
      const stopped = await control.startRun('full');
      await control.finishRun(stopped, 'stopped');
      const taken = await control.startRun('full');
      const live = await control.startRun('full', { takeover: true }); // `taken` is aborted
      for (const [name, id] of [['succeeded', ended], ['stopped', stopped], ['taken over', taken], ['unknown', NO_RUN], ['malformed', 'not-a-run']] as const) {
        await assert.rejects(runChecks(control, id, steps), ControlError, name);
      }
      assert.equal(calls, 0);
      for (const id of [ended, stopped, taken]) assert.deepEqual(await control.listRecon(id), []);
      await assert.rejects(runChecks(control, live, [step('people', [counted()]), step('people', [counted()])]), ControlError); // a step twice
      await assert.rejects(runChecks(control, live, [{ ...steps[0]!, checks: [{ ...counted(), kind: 'median' as unknown as Check['kind'] }] }]), /kind/); // a hand-made step is validated too
      assert.equal(calls, 0);
      assert.deepEqual(await control.listRecon(live), []);
      assert.equal((await runChecks(control, live, steps)).ok, true);
      assert.equal(calls, 2);
    });

    test('a_second_pass_replaces_the_result_instead_of_adding_one', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      let actual = 90;
      const c: Check = { id: 'rows_match', kind: 'count', expected: num(100), actual: async () => actual };
      assert.equal((await runChecks(control, run, [step('people', [c])])).ok, false);
      actual = 100;
      assert.equal((await runChecks(control, run, [step('people', [c])])).ok, true);
      assert.deepEqual(await control.listRecon(run), [{ stepId: 'people', checkId: 'rows_match', expected: '100', actual: '100', ok: true }]);
    });

    test('recon_rows_are_validated_fenced_and_ordered_the_same_way', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const row = { stepId: 'people', checkId: 'rows_match', expected: '5', actual: '5', ok: true };
      const bad = (more: Record<string, unknown>) => assert.rejects(control.recordRecon(run, [{ ...row, ...more }] as never), ControlError, JSON.stringify(more));
      await bad({ expected: '12abc' });
      await bad({ expected: 'NaN' });
      await bad({ actual: '' });
      await bad({ actual: '1'.repeat(65) });
      await bad({ actual: 5 });
      await bad({ ok: 'true' }); // strict booleans
      await bad({ ok: 1 });
      await bad({ ok: undefined });
      await bad({ stepId: 'People' });
      await bad({ checkId: 'a b' });
      await assert.rejects(control.recordRecon(run, [row, { ...row, expected: '6' }]), ControlError); // the same check twice in one call
      await assert.rejects(control.recordRecon(run, Array.from({ length: 1001 }, (_, i) => ({ ...row, checkId: `c_${i}` }))), ControlError);
      await assert.rejects(control.recordRecon(run, 'nope' as never), ControlError);
      await assert.rejects(control.recordRecon(run, [null] as never), ControlError);
      assert.deepEqual(await control.listRecon(run), []); // a refused call writes nothing, not even its good rows
      await assert.rejects(control.recordRecon(run, [{ ...row, checkId: 'ok_one' }, { ...row, ok: 'x' }] as never), ControlError);
      assert.deepEqual(await control.listRecon(run), []);
      // ordering is byte order on both stores: '1' (0x31) sorts before '_' (0x5f) before 'a' (0x61)
      await control.recordRecon(run, ['a_x', 'a1', 'ab', 'a'].map((checkId) => ({ ...row, checkId })));
      await control.recordRecon(run, [{ ...row, stepId: 'b_step', checkId: 'a' }, { ...row, stepId: 'a_step', checkId: 'z' }, { ...row, stepId: 'a1step', checkId: 'z' }]);
      assert.deepEqual((await control.listRecon(run)).map((x) => `${x.stepId}/${x.checkId}`), ['a1step/z', 'a_step/z', 'b_step/a', 'people/a', 'people/a1', 'people/a_x', 'people/ab']);
      await control.recordRecon(run, []); // nothing to write is fine while the run is running
      // the fence
      await control.finishRun(run, 'succeeded');
      await assert.rejects(control.recordRecon(run, [row]), /no longer running/);
      await assert.rejects(control.recordRecon(run, []), /no longer running/); // an empty list does not get past the fence either
      await assert.rejects(control.recordRecon(NO_RUN, [row]), /no such run/);
      await assert.rejects(control.recordRecon('nope', [row]), ControlError);
      assert.equal((await control.listRecon(run)).length, 7);
      assert.deepEqual(await control.listRecon(NO_RUN), []);
      await assert.rejects(control.listRecon('nope'), ControlError);
    });

    test('a_run_that_ends_during_the_pass_is_not_written_to', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const c: Check = {
        id: 'rows_match',
        kind: 'count',
        expected: async () => {
          await control.finishRun(run, 'aborted'); // another runner took over while the check was measuring
          return 1;
        },
        actual: num(1),
      };
      await assert.rejects(runChecks(control, run, [step('people', [c])]), ControlError);
      assert.deepEqual(await control.listRecon(run), []);
      assert.equal((await control.getRun(run))?.status, 'aborted'); // and it is not turned into "stopped"
    });

    test('run_progress_gives_rows_and_whole_seconds_per_step', async (t) => {
      const made = await make(t);
      const { control } = made;
      assert.deepEqual(await control.runProgress(NO_RUN), []);
      const run = await control.startRun('full');
      await control.checkpoint(run, 'people', { id: 40 }, 40);
      await control.checkpoint(run, 'orders', { id: 9 }, 9);
      await control.checkpoint(run, 'a_z', { id: 2 }, 2);
      await control.checkpoint(run, 'ab', { id: 1 }, 1);
      await made.elapse(run, 'people', 7);
      const got = (await control.runProgress(run)).filter((x) => x.stepId !== 'a_z' && x.stepId !== 'ab');
      assert.deepEqual((await control.runProgress(run)).map((x) => x.stepId), ['a_z', 'ab', 'orders', 'people']); // byte order: '_' sorts before 'b'
      assert.deepEqual(got.map((x) => [x.stepId, x.rowsDone]), [['orders', 9], ['people', 40]]);
      assert.equal(got[1]!.seconds, 7);
      assert.ok(Number.isSafeInteger(got[0]!.seconds) && got[0]!.seconds >= 0 && got[0]!.seconds < 5);
      await assert.rejects(control.runProgress('nope'), ControlError);
      await control.checkpoint(run, 'people', { id: 90 }, 90); // later writes move the end, not the start
      assert.ok((await control.runProgress(run)).find((x) => x.stepId === 'people')!.seconds >= 7);
    });

    test('summary_has_no_row_values', async (t) => {
      const { control } = await make(t);
      // fictional rows with personal data go through a transform that quarantines them; only their ids and a code may come out
      const rows = [
        { id: 17, name: 'Priya Fictional', email: 'priya.fictional@example.test', phone: '+15550100' },
        { id: 18, name: 'Arjun Imaginary', email: 'arjun.imaginary@example.test', phone: '+15550111' },
      ];
      const run = await control.startRun('full', { steps: ['people', 'orders'] });
      for (const r of rows) await control.recordQuarantine(run, 'people', String(r.id), 'bad_phone');
      await control.recordQuarantine(run, 'people', '19', 'orphan');
      await control.resolveQuarantine(run, 'people', '19', 'orphan', 'Test Person'); // resolved entries are not counted as open
      await control.checkpoint(run, 'people', { id: 40 }, 40);
      const people = step('people', [
        check('rows_match', 'count', 40, 40),
        { id: 'total_paid', kind: 'sum', expected: num(1), actual: () => Promise.reject(new Error(JSON.stringify(rows))) },
      ]);
      const orders = step('orders');
      await runChecks(control, run, [people, orders]);
      const s = await summary(control, run, [people, orders]);
      assert.deepEqual(s, {
        runId: run,
        status: 'running',
        steps: [
          { id: 'people', rows: 40, aliases: 0, quarantined: { bad_phone: 2 }, checks: { ok: 1, failed: 1 }, seconds: s.steps[0]!.seconds },
          { id: 'orders', rows: 0, aliases: 0, quarantined: {}, checks: { ok: 0, failed: 0 }, seconds: 0 },
        ],
      });
      assert.ok(Number.isSafeInteger(s.steps[0]!.seconds) && s.steps[0]!.seconds >= 0);
      const json = JSON.stringify(s);
      for (const r of rows) for (const v of [r.name, r.email, r.phone]) assert.ok(!json.includes(v), v);
      await assert.rejects(summary(control, NO_RUN, [people]), /no such run/);
      await assert.rejects(summary(control, 'nope', [people]), ControlError);
    });

    test('negative_zero_is_stored_as_zero', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      await runChecks(control, run, [step('orders', [check('total_paid', 'sum', -0, 0)])]);
      assert.deepEqual(await control.listRecon(run), [{ stepId: 'orders', checkId: 'total_paid', expected: '0', actual: '0', ok: true }]);
    });

    test('summary_counts_the_aliases_of_each_step_and_nothing_else_about_them', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full', { steps: ['people', 'orders'] });
      await control.saveAliases(run, 'people', [
        { aliasId: 'secret-id-1', canonicalId: 'secret-id-2' },
        { aliasId: 'secret-id-3', canonicalId: 'secret-id-2' },
      ]);
      const s = await summary(control, run, [step('people'), step('orders')]);
      assert.deepEqual(s.steps.map((x) => [x.id, x.aliases]), [['people', 2], ['orders', 0]]);
      assert.ok(!JSON.stringify(s).includes('secret-id'));
    });

    test('summary_of_an_older_run_shows_that_runs_quarantine_not_the_newest', async (t) => {
      const { control } = await make(t);
      const old = await control.startRun('full');
      await control.recordQuarantine(old, 'people', '1', 'bad_phone');
      await control.finishRun(old, 'succeeded');
      const newer = await control.startRun('delta');
      await control.recordQuarantine(newer, 'people', '2', 'orphan');
      await control.recordQuarantine(newer, 'people', '3', 'orphan');
      const people = step('people');
      assert.deepEqual((await summary(control, old, [people])).steps[0]!.quarantined, { bad_phone: 1 });
      assert.deepEqual((await summary(control, newer, [people])).steps[0]!.quarantined, { orphan: 2 });
    });

    test('numbers_beyond_the_safe_integer_range_cannot_be_measured', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
      const checks: Check[] = [
        check('count_at_max', 'count', MAX, MAX),
        check('sum_at_max', 'sum', MAX, MAX),
        check('sum_negative_at_max', 'sum', -MAX, -MAX),
        check('count_past_max', 'count', MAX + 1, MAX + 1), // both read 9007199254740992: equal, but the digits are not trustworthy
        check('sum_past_max', 'sum', MAX + 1, MAX + 1),
        check('sum_negative_past_max', 'sum', -(MAX + 1), -(MAX + 1)),
        check('sql_past_max', 'sql', MAX + 1, MAX + 1),
      ];
      await runChecks(control, run, [step('orders', checks)]);
      const got = new Map((await control.listRecon(run)).map((r) => [r.checkId, r]));
      for (const id of ['count_at_max', 'sum_at_max', 'sum_negative_at_max']) assert.equal(got.get(id)!.ok, true, id);
      assert.equal(got.get('count_at_max')!.expected, '9007199254740991');
      for (const id of ['count_past_max', 'sum_past_max', 'sum_negative_past_max', 'sql_past_max']) assert.deepEqual([got.get(id)!.ok, got.get(id)!.expected], [false, 'n/a'], id);
    });

    test('a_stop_check_on_a_sum_past_the_safe_range_still_stops_the_run', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      // a bigint sum from SQL, 9007199254740993 vs 9007199254740992, would both read 9007199254740992 as a number
      const r = await runChecks(control, run, [step('orders', [check('total_paid', 'sum', 9007199254740992, 9007199254740992, { stop: true })])]);
      assert.equal(r.stopped.length, 1);
      assert.equal((await control.getRun(run))?.status, 'stopped');
    });

    test('html_report_lists_failed_checks_first', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const people = step('people', [check('zz_sum_total', 'sum', 100, 90, { stop: true }), check('aa_rows_match', 'count', 5, 5)]);
      const orders = step('orders', [check('bb_rows_match', 'count', 8, 8), check('cc_fk_people', 'fk', 0, 3)]);
      await control.recordQuarantine(run, 'orders', '<script>alert(1)</script>', 'bad_ref');
      await runChecks(control, run, [people, orders]);
      const path = join(dir, `${k.name}-report.html`);
      writeFileSync(path, 'old report');
      await writeHtmlReport(control, run, [people, orders], path);
      const html = readFileSync(path, 'utf8');
      const at = (s: string) => {
        const i = html.indexOf(s);
        assert.ok(i >= 0, `${s} is in the report`);
        return i;
      };
      // both failures come before every passing check, though they sort last by name
      assert.ok(Math.max(at('zz_sum_total'), at('cc_fk_people')) < Math.min(at('aa_rows_match'), at('bb_rows_match')));
      assert.ok(at('>100<') > 0 && at('>90<') > 0); // expected and actual are shown
      assert.ok(html.includes('stopped') && html.includes(run));
      // ids are escaped, nothing is fetched from elsewhere, and the old file is gone
      assert.ok(!html.includes('<script') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
      assert.ok(!/https?:\/\//.test(html) && !html.includes('old report'));
      assert.equal(statSync(path).mode & 0o077, 0); // only its owner can read it
      assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp')), []); // no half-written file is left behind
    });

    test('html_report_empty_steps_row_spans_every_column', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      const path = join(dir, `${k.name}-empty-report.html`);
      await writeHtmlReport(control, run, [], path);
      const html = readFileSync(path, 'utf8');
      const cols = (/<h2>[^<]*[Ss]teps?[\s\S]*?<table><tr>([\s\S]*?)<\/tr>/.exec(html)?.[1] ?? html.slice(html.lastIndexOf('<table><tr><th>Step</th><th>Rows')).split('</tr>')[0]!).match(/<th>/g)?.length;
      assert.equal(cols, 7);
      assert.match(html, /<td colspan="7">none<\/td>/);
    });

    test('html_report_refuses_what_it_cannot_write', async (t) => {
      const { control } = await make(t);
      const run = await control.startRun('full');
      mkdirSync(join(dir, 'a-folder.html'), { recursive: true });
      await assert.rejects(writeHtmlReport(control, run, [], join(dir, 'a-folder.html')), ReconError);
      await assert.rejects(writeHtmlReport(control, run, [], join(dir, 'no-such-dir', 'r.html')), (e: unknown) => e instanceof ReconError && !e.message.includes(dir)); // no local paths or system text
      await assert.rejects(writeHtmlReport(control, run, [], ''), ReconError);
      // a file already at the temp name belongs to someone else: the failed write leaves it alone
      const mine = join(dir, 'taken.html');
      writeFileSync(`${mine}.${process.pid}.tmp`, 'not ours');
      await assert.rejects(writeHtmlReport(control, run, [], mine), ReconError);
      assert.equal(readFileSync(`${mine}.${process.pid}.tmp`, 'utf8'), 'not ours');
      rmSync(`${mine}.${process.pid}.tmp`);
      await assert.rejects(writeHtmlReport(control, NO_RUN, [], join(dir, 'x.html')), /no such run/);
      assert.deepEqual(readdirSync(dir).filter((n) => n === 'x.html'), []);
    });
  });
}
