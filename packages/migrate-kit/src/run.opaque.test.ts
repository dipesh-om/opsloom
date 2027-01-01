import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import type { Control } from './control.ts';
import { cases } from './control.testkit.ts';
import { createLogger } from './log.ts';
import type { Overrides } from './quarantine.ts';
import { fakeTarget } from './run.testkit.ts';
import { RunRefused, rowIdFor, runMigration, type RunDeps } from './run.ts';
import { defineStep, type Step, type TransformResult } from './step.ts';
import type { KeysetQuery, Row, Source } from './sources/source.ts';

// `opaqueLegacyId`: a step that turns it on never lets the raw keyset value of a row out of the source read. The legacy id the kit uses
// downstream (target row id, legacy ref, row hashes, checkpoint, quarantine, skips, aliases, refs) is a keyed HMAC of it. Checked on both
// control stores. All ids and keys are fictional.

const CUSTOMERS = '0b1d2c3e-1111-4222-8333-444455557777';
const ORDERS = '0b1d2c3e-1111-4222-8333-444455559999';
/** placeholder keys in the required form (64 hex characters), not real secrets */
const KEY_A = '0a1b2c3d4e5f60718293a4b5c6d7e8f9'.repeat(2);
const KEY_B = 'f9e8d7c6b5a4938271605f4e3d2c1b0a'.repeat(2);
const RAW = [900001, 900002, 900003, 900004, 900005];
const query: KeysetQuery = { table: 'customer', columns: ['id', 'name', 'dup_of', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const orderQuery: KeysetQuery = { table: 'orders', columns: ['id', 'customer_id', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const at = (hhmm: string): string => `2026-03-10 ${hhmm}:00+00`;
const customer = (id: number, hhmm: string, extra: Partial<Row> = {}): Row => ({ id, name: `C${id % 100} Test`, dup_of: null, updated_at: at(hhmm), ...extra });
const customers = (): Row[] => RAW.map((id, i) => customer(id, `10:0${i}`));

/** The construction the kit must use, written out here independently of run.ts. */
const opaque = (raw: string | number, key = KEY_A, source = 'legacy', table = CUSTOMERS): string =>
  `o2:${createHmac('sha256', key).update(`migrate-kit/opaque-legacy-id/v2\u0000${source}\u0000${table}\u0000${String(raw)}`).digest('hex')}`;
const OPAQUE = /^o2:[0-9a-f]{64}$/;
/**
 * A known-answer vector, computed outside the kit and outside this file's `opaque`:
 *   printf '%s\0%s\0%s\0%s' 'migrate-kit/opaque-legacy-id/v2' legacy 0b1d2c3e-1111-4222-8333-444455557777 900001 \
 *     | openssl dgst -sha256 -hmac 0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9
 * (KEY_A, source `legacy`, table CUSTOMERS, raw id 900001).
 */
const KAT_900001 = 'o2:ad5ff2fcbc47e6f2adb4985af683a792cea11b5bd6f5aad004350a37093eaefd';

/** batches of 3 in (updatedAt, id) order, honouring `since` like a real source */
function tableSource(rows: Row[]): Source {
  return {
    batches(q) {
      const order = (a: Row, b: Row): number => String(a[q.updatedAt!]).localeCompare(String(b[q.updatedAt!])) || Number(a[q.id]) - Number(b[q.id]);
      const todo = [...rows].sort(order).filter((r) => q.since === undefined || String(r[q.since.column]) >= q.since.value);
      return (async function* () {
        for (let i = 0; i < todo.length; i += 3) yield todo.slice(i, i + 3).map((r) => ({ ...r }));
      })();
    },
    watermark: (q, row) => ({ id: row[q.id] as number, updatedAt: row[q.updatedAt!] as string }),
    async close() {},
  };
}

const customerStep = (over: Record<string, unknown> = {}): Step =>
  defineStep<Row, Record<string, unknown>>({
    id: 'customers',
    source: { source: 'legacy', sql: 'x' },
    query,
    transform: (r: Row): TransformResult<Record<string, unknown>> => {
      if (r.bad === true) return { quarantine: { code: 'bad_customer', ref: 'x' } };
      if (r.dup_of !== null && r.dup_of !== undefined) return { rows: [], alias_of: String(r.dup_of) };
      return { rows: [{ name: r.name }] };
    },
    target: { table: 'customers', legacyKey: 'id', deleted: { legacy_deleted: true } },
    opaqueLegacyId: true,
    ...over,
  } as never) as Step;
const orderStep = (): Step =>
  defineStep<Row, Record<string, unknown>>({
    id: 'orders',
    dependsOn: ['customers'],
    source: { source: 'shop', sql: 'x' },
    query: orderQuery,
    transform: (r: Row) => ({ rows: [{ customer: { source: 'legacy', id: String(r.customer_id) } }] }),
    target: { table: 'orders', legacyKey: 'id' },
    columns: { customer: { column: 'customer_row', ref: { step: 'customers' } } },
    opaqueLegacyId: true,
  } as never) as Step;

/** Every call into the control store, its arguments as JSON: the raw ids must appear in none of them. */
function spied(control: Control): { control: Control; calls: string[] } {
  const calls: string[] = [];
  const proxy = new Proxy(control, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        calls.push(`${String(k)} ${JSON.stringify(args)}`);
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
  return { control: proxy, calls };
}
// a raw id as a token of its own: inside a hex digest (a random-key opaque id) the same digits can occur by chance
const rawIn = (text: string, raws: (string | number)[] = RAW): string[] =>
  raws.map(String).filter((r) => new RegExp(`(?<![0-9A-Za-z])${r}(?![0-9A-Za-z])`).test(text));

describe('[platform] migrate-kit opaque legacy ids', () => {
  test('defineStep: the flag is a real boolean and is left out when not given', () => {
    const base = { id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: () => ({ rows: [] }), target: { table: 'customers', legacyKey: 'id' } };
    assert.equal('opaqueLegacyId' in defineStep(base as never), false); // today's step object, byte for byte
    assert.equal(defineStep({ ...base, opaqueLegacyId: true } as never).opaqueLegacyId, true);
    assert.equal(defineStep({ ...base, opaqueLegacyId: false } as never).opaqueLegacyId, false);
    for (const bad of ['true', 1, null]) assert.throws(() => defineStep({ ...base, opaqueLegacyId: bad } as never), /opaqueLegacyId must be true or false/);
  });

  for (const c of cases) {
    describe(`(${c.name})`, () => {
      const dones: (() => Promise<void>)[] = [];
      afterEach(async () => {
        for (const d of dones.splice(0)) await d();
      });
      const setup = async (opts: { rows?: Row[]; orders?: Row[]; steps?: Step[]; key?: string | undefined; overrides?: Overrides } = {}) => {
        const made = await c.make();
        dones.push(made.done);
        const spy = spied(made.control);
        const target = fakeTarget();
        const rows = opts.rows ?? customers();
        const orders = opts.orders ?? [];
        const lines: string[] = [];
        const deps: RunDeps = {
          control: spy.control,
          target,
          sources: { legacy: tableSource(rows), shop: tableSource(orders) },
          steps: opts.steps ?? [customerStep()],
          tables: { customers: CUSTOMERS, orders: ORDERS },
          log: createLogger({ strict: true, write: (l) => lines.push(l) }),
          overrides: opts.overrides,
          ...('key' in opts ? (opts.key === undefined ? {} : { hashKey: opts.key }) : { hashKey: KEY_A }),
        };
        const run = (mode: 'full' | 'delta' = 'full', extra: Record<string, unknown> = {}) => runMigration(deps, { mode, dryRun: false, concurrency: 1, ...extra });
        const sent = () => target.rowsSent.flat();
        return { control: made.control as Control, calls: spy.calls, target, rows, orders, lines, run, sent, deps };
      };

      test('flag_off_legacy_ids_and_row_ids_are_the_raw_ones', async () => {
        for (const flag of [undefined, false]) {
          const s = await setup({ steps: [customerStep({ opaqueLegacyId: flag })] });
          s.target.refuseRow = (r) => (r.legacy?.id === '900003' ? 'invalid_values' : undefined);
          const r = await s.run();
          assert.equal(r.ok, true);
          assert.deepEqual(s.sent().map((x) => x.legacy), RAW.map((id) => ({ source: 'legacy', id: String(id) })));
          assert.deepEqual(s.sent().map((x) => x.id), RAW.map((id) => rowIdFor('legacy', CUSTOMERS, String(id))));
          assert.equal((await s.control.rowHashes('customers', RAW.map(String))).size, 4);
          assert.deepEqual((await s.control.listQuarantine('customers', { runId: r.runId })).ids, [{ legacyId: '900003', code: 'invalid_values' }]);
          assert.equal((await s.control.lastCheckpoint('customers'))?.watermark.id, 900005);
        }
      });

      test('flag_on_the_target_the_control_store_and_the_logs_never_see_a_raw_id', async () => {
        const s = await setup();
        const r = await s.run();
        assert.equal(r.ok, true);
        const sent = s.sent();
        assert.deepEqual(sent.map((x) => x.legacy), RAW.map((id) => ({ source: 'legacy', id: opaque(id) })));
        assert.deepEqual(sent.map((x) => x.id), RAW.map((id) => rowIdFor('legacy', CUSTOMERS, opaque(id))));
        for (const x of sent) assert.match(x.legacy!.id, OPAQUE);
        assert.deepEqual(rawIn(JSON.stringify(sent)), []);
        assert.deepEqual(rawIn(s.calls.join('\n')), [], 'a control call carried a raw id');
        assert.deepEqual(rawIn(s.lines.join('\n')), []);
        assert.deepEqual(rawIn(JSON.stringify(r)), []);
        assert.equal((await s.control.rowHashes('customers', RAW.map((id) => opaque(id)))).size, 5); // the id map is keyed by the opaque id
        const cp = await s.control.lastCheckpoint('customers');
        assert.equal(cp?.watermark.id, opaque(900005)); // the stored checkpoint carries the opaque id; resume follows updatedAt
        assert.equal(cp?.watermark.updatedAt, at('10:04'));
        // the key is nowhere either
        for (const text of [JSON.stringify(sent), s.calls.join('\n'), s.lines.join('\n'), JSON.stringify(r)]) assert.equal(text.includes(KEY_A), false);
        // an opaque id never looks like a row hash
        for (const x of sent) assert.equal(x.legacy!.id.startsWith('h2:'), false);
      });

      test('flag_on_the_id_matches_a_literal_known_answer_vector', async () => {
        const s = await setup();
        assert.equal((await s.run()).ok, true);
        assert.equal(s.sent().find((x) => x.id === rowIdFor('legacy', CUSTOMERS, KAT_900001))?.legacy?.id, KAT_900001);
        assert.equal(s.sent()[0]?.legacy?.id, KAT_900001);
        assert.equal(opaque(900001), KAT_900001); // and this file's helper agrees with it
      });

      test('flag_on_two_opaque_steps_on_one_source_with_the_same_raw_id_get_different_legacy_and_quarantine_ids', async () => {
        const rows = customers();
        rows[1]!.bad = true; // 900002 is quarantined by both steps
        const other = customerStep({ id: 'accounts', target: { table: 'orders', legacyKey: 'id' } }); // same source, same raw ids, another table
        const s = await setup({ rows, steps: [customerStep(), other] });
        const r = await s.run();
        assert.equal(r.ok, true);
        const of = (table: string) => s.sent().filter((x) => RAW.some((id) => x.id === rowIdFor('legacy', table, opaque(id, KEY_A, 'legacy', table))));
        const a = of(CUSTOMERS).map((x) => x.legacy!.id);
        const b = of(ORDERS).map((x) => x.legacy!.id);
        assert.equal(a.length, 4);
        assert.equal(b.length, 4);
        for (const id of a) assert.equal(b.includes(id), false, 'one legacy id shared by two steps');
        const qa = (await s.control.listQuarantine('customers', { runId: r.runId })).ids;
        const qb = (await s.control.listQuarantine('accounts', { runId: r.runId })).ids;
        assert.deepEqual(qa, [{ legacyId: opaque(900002), code: 'bad_customer' }]);
        assert.deepEqual(qb, [{ legacyId: opaque(900002, KEY_A, 'legacy', ORDERS), code: 'bad_customer' }]);
        assert.notEqual(qa[0]!.legacyId, qb[0]!.legacyId);
        assert.deepEqual(rawIn(s.calls.join('\n')), []);
      });

      test('flag_on_the_same_raw_id_under_two_sources_gives_different_ids', async () => {
        const shopStep = customerStep({ id: 'shop_customers', source: { source: 'shop', sql: 'x' } }); // same table, same raw ids, another source
        const s = await setup({ orders: customers(), steps: [customerStep(), shopStep] });
        assert.equal((await s.run()).ok, true);
        const legacy = s.sent().filter((x) => x.legacy?.source === 'legacy').map((x) => x.legacy!.id);
        const shop = s.sent().filter((x) => x.legacy?.source === 'shop').map((x) => x.legacy!.id);
        assert.deepEqual(legacy, RAW.map((id) => opaque(id)));
        assert.deepEqual(shop, RAW.map((id) => opaque(id, KEY_A, 'shop')));
        for (let i = 0; i < RAW.length; i++) assert.notEqual(legacy[i], shop[i]);
      });

      for (const [name, key] of [['missing', undefined], ['empty', ''], ['short', KEY_A.slice(0, 63)], ['not hex', 'z'.repeat(64)], ['trailing newline', `${KEY_A}\n`]] as const) {
        test(`flag_on_a_live_run_fails_closed_when_the_key_is_${name.replace(' ', '_')}`, async () => {
          const s = await setup({ key });
          await assert.rejects(s.run(), (e: unknown) => {
            assert.ok(e instanceof RunRefused);
            const text = `${(e as Error).message} ${JSON.stringify(e)}`;
            assert.deepEqual(rawIn(text), []);
            if (key !== undefined && key !== '') assert.equal(text.includes(key.slice(0, 16)), false);
            return true;
          });
          assert.equal(await s.control.latestRun(), undefined);
          assert.deepEqual(s.target.calls, []);
          assert.deepEqual(s.sent(), []);
          assert.deepEqual(rawIn(s.calls.join('\n') + s.lines.join('\n')), []);
        });
      }

      test('flag_on_a_dry_run_derives_alias_targets_as_opaque_ids', async () => {
        const rows = customers();
        rows[1]!.dup_of = 900004; // 900002 folds into 900004
        rows[2]!.dup_of = 900003; // 900003 names itself: alias_self only when both sides are the same (opaque) id
        const s = await setup({ rows });
        const d = await s.run('full', { dryRun: true });
        assert.equal(d.counts.customers!.would_alias, 1);
        assert.equal(d.counts.customers!.would_quarantine, 1);
        assert.equal(d.counts.customers!.would_send, 3);
        assert.deepEqual(rawIn(s.calls.join('\n') + s.lines.join('\n') + JSON.stringify(d)), []);
        assert.deepEqual(s.target.calls, []);
      });

      test('flag_on_quarantine_and_skip_records_carry_only_the_opaque_id_and_overrides_are_keyed_by_it', async () => {
        const rows = customers();
        rows[1]!.bad = true; // 900002: the transform quarantines it
        const overrides: Overrides = { entries: [{ step: 'customers', legacyId: opaque(900004), code: 'known_dup', action: 'skip' }, { step: 'customers', legacyId: opaque(900005), code: 'fix_name', action: 'set', values: { name: 'Patched Test' } }] };
        const s = await setup({ rows, overrides });
        s.target.refuseRow = (r) => (r.legacy?.id === opaque(900003) ? 'invalid_values' : undefined);
        const r = await s.run();
        assert.equal(r.ok, true);
        assert.equal(r.counts.customers!.skipped, 1);
        const q = await s.control.listQuarantine('customers', { runId: r.runId });
        assert.deepEqual(q.ids, [{ legacyId: opaque(900002), code: 'bad_customer' }, { legacyId: opaque(900003), code: 'invalid_values' }].sort((a, b) => (a.legacyId < b.legacyId ? -1 : 1)));
        const records = s.calls.filter((l) => l.startsWith('recordQuarantine ') || l.startsWith('resolveQuarantine '));
        assert.ok(records.some((l) => l.includes(opaque(900004)) && l.includes('known_dup')), 'the skip is recorded under the opaque id');
        assert.deepEqual(rawIn(records.join('\n')), []);
        assert.deepEqual(rawIn(s.calls.join('\n')), []);
        assert.deepEqual(rawIn(s.lines.join('\n')), []);
        const patched = s.sent().find((x) => x.legacy?.id === opaque(900005));
        assert.deepEqual(patched?.values, { name: 'Patched Test' }); // the set override matched by the opaque id
        assert.equal(s.sent().some((x) => x.legacy?.id === opaque(900004)), false);
      });

      test('flag_on_an_override_that_names_a_raw_id_is_refused_before_anything_runs', async () => {
        const overrides: Overrides = { entries: [{ step: 'customers', legacyId: '900004', code: 'known_dup', action: 'skip' }] };
        const s = await setup({ overrides });
        await assert.rejects(s.run(), (e: unknown) => e instanceof RunRefused && /opaque/.test((e as Error).message) && rawIn((e as Error).message).length === 0);
        assert.equal(await s.control.latestRun(), undefined);
        assert.deepEqual(s.target.calls, []);
        // the same override is fine on a step without the flag
        const plain = await setup({ overrides, steps: [customerStep({ opaqueLegacyId: false })] });
        assert.equal((await plain.run()).counts.customers!.skipped, 1);
      });

      test('flag_on_the_same_raw_id_and_key_give_the_same_id_across_runs_and_stores_and_another_key_another', async () => {
        const a1 = await setup();
        await a1.run();
        const a2 = await setup(); // a fresh control store: nothing remembered, the id is derived again
        await a2.run();
        const b = await setup({ key: KEY_B });
        await b.run();
        const ids = (s: { sent: () => { legacy?: { id: string } }[] }) => s.sent().map((x) => x.legacy!.id);
        assert.deepEqual(ids(a1), ids(a2));
        assert.deepEqual(ids(b), RAW.map((id) => opaque(id, KEY_B)));
        for (let i = 0; i < RAW.length; i++) assert.notEqual(ids(a1)[i], ids(b)[i]);
        // the second run with the same key sends nothing: the id map and the hashes line up
        a1.target.rowsSent.length = 0;
        await a1.run();
        assert.deepEqual(a1.sent(), []);
      });

      test('flag_on_a_run_that_fails_mid_step_resumes_with_no_duplicates_or_gaps_and_deletes_use_the_same_ids', async () => {
        const s = await setup();
        let calls = 0;
        const real = s.target.bulkRows.bind(s.target);
        s.target.bulkRows = async (b, rows) => {
          if (++calls === 2) throw new Error('network down');
          return real(b, rows);
        };
        const first = await s.run();
        assert.equal(first.ok, false);
        const firstIds = s.sent().map((x) => x.legacy!.id);
        assert.deepEqual(firstIds, RAW.slice(0, 3).map((id) => opaque(id)));
        s.target.rowsSent.length = 0;
        const second = await s.run();
        assert.equal(second.ok, true);
        const secondIds = s.sent().map((x) => x.legacy!.id);
        assert.deepEqual(secondIds, RAW.slice(3).map((id) => opaque(id))); // only the rest: no duplicate, no gap
        assert.deepEqual([...firstIds, ...secondIds].sort(), RAW.map((id) => opaque(id)).sort());
        // a delete marker lands on the row the insert made
        s.rows.splice(0, 1);
        s.target.rowsSent.length = 0;
        const d = await s.run('delta');
        assert.equal(d.counts.customers!.deleted, 1);
        assert.deepEqual(s.sent().map((x) => ({ id: x.id, legacy: x.legacy, values: x.values })), [{ id: rowIdFor('legacy', CUSTOMERS, opaque(900001)), legacy: { source: 'legacy', id: opaque(900001) }, values: { legacy_deleted: true } }]);
        assert.deepEqual(rawIn(s.calls.join('\n')), []);
      });

      test('flag_on_a_watermark_delta_resumes_from_the_checkpoint', async () => {
        const step = customerStep({ delta: { strategy: 'watermark', query, overlapMinutes: 0 } });
        const s = await setup({ steps: [step] });
        await s.run('full');
        s.rows.push(customer(900006, '11:00'), customer(900007, '11:01'), customer(900008, '11:02'), customer(900009, '11:03'));
        s.rows[1]!.name = 'Edited Test';
        s.rows[1]!.updated_at = at('11:04');
        let calls = 0;
        const real = s.target.bulkRows.bind(s.target);
        s.target.bulkRows = async (b, rows) => {
          if (++calls === 2) throw new Error('network down');
          return real(b, rows);
        };
        s.target.rowsSent.length = 0;
        assert.equal((await s.run('delta')).ok, false);
        const before = s.sent().map((x) => x.legacy!.id);
        s.target.rowsSent.length = 0;
        assert.equal((await s.run('delta')).ok, true);
        const after = s.sent().map((x) => x.legacy!.id);
        const want = [900006, 900007, 900008, 900009, 900002].map((id) => opaque(id));
        assert.deepEqual([...before, ...after].sort(), [...want].sort()); // each changed row exactly once over both runs
        assert.equal(new Set([...before, ...after]).size, want.length);
        assert.equal((await s.control.lastCheckpoint('customers'))?.watermark.updatedAt, at('11:04'));
        assert.deepEqual(rawIn(s.calls.join('\n'), [...RAW, 900006, 900007, 900008, 900009]), []);
      });

      test('flag_on_aliases_and_refs_are_derived_from_the_raw_ids_the_transform_names', async () => {
        const rows = customers();
        rows[1]!.dup_of = 900004; // 900002 folds into 900004
        rows[2]!.dup_of = 900003; // 900003 names itself
        const s = await setup({ rows, orders: [{ id: 700001, customer_id: 900002, updated_at: at('12:00') }, { id: 700002, customer_id: 900001, updated_at: at('12:01') }, { id: 700003, customer_id: 999999, updated_at: at('12:02') }], steps: [customerStep(), orderStep()] });
        const r = await s.run();
        assert.equal(r.ok, true);
        assert.equal(r.counts.customers!.aliases, 1);
        assert.deepEqual([...(await s.control.resolveAliases('customers', [opaque(900002)]))], [[opaque(900002), opaque(900004)]]);
        const q = await s.control.listQuarantine('customers', { runId: r.runId });
        assert.deepEqual(q.ids, [{ legacyId: opaque(900003), code: 'alias_self' }]);
        const order = (id: number) => s.sent().find((x) => x.legacy?.id === opaque(id, KEY_A, 'shop', ORDERS));
        assert.equal(order(700001)?.values.customer_row, rowIdFor('legacy', CUSTOMERS, opaque(900004))); // through the alias
        assert.equal(order(700002)?.values.customer_row, rowIdFor('legacy', CUSTOMERS, opaque(900001)));
        assert.equal(order(700003), undefined);
        assert.deepEqual((await s.control.listQuarantine('orders', { runId: r.runId })).ids, [{ legacyId: opaque(700003, KEY_A, 'shop', ORDERS), code: 'fk_orphan' }]);
        assert.deepEqual(rawIn(s.calls.join('\n'), [...RAW, 700001, 700002, 700003, 999999]), []);
        assert.deepEqual(rawIn(JSON.stringify(s.sent()), [...RAW, 700001, 700002, 700003, 999999]), []);
      });

      test('flag_on_a_dry_run_with_the_key_counts_like_a_real_one_and_without_it_skips_the_delete_count', async () => {
        const s = await setup();
        await s.run();
        s.rows.splice(4, 1);
        s.rows[0]!.name = 'Edited Test';
        s.calls.length = 0;
        const d = await s.run('delta', { dryRun: true });
        assert.equal(d.counts.customers!.would_send, 1);
        assert.equal(d.counts.customers!.would_delete, 1);
        assert.deepEqual(rawIn(s.calls.join('\n') + s.lines.join('\n') + JSON.stringify(d)), []);
        // no key: an ephemeral one, so no opaque id matches a stored one; every row counts as changed, and which stored ids are gone
        // cannot be told (all of them would look gone), so the delete count is left out rather than wrong
        delete s.deps.hashKey;
        s.calls.length = 0;
        const dry = await s.run('delta', { dryRun: true });
        assert.equal(dry.counts.customers!.would_send, 4);
        assert.equal(dry.counts.customers!.would_delete, undefined);
        assert.deepEqual(rawIn(s.calls.join('\n') + s.lines.join('\n') + JSON.stringify(dry)), []);
      });
    });
  }
});
