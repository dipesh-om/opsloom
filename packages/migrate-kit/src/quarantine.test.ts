import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ControlError, type Control } from './control.ts';
import { cases, pgUrl } from './control.testkit.ts';
import { applyOverrides, loadOverrides, OverrideError, quarantineCommand, recordSkip, type Overrides } from './quarantine.ts';

// Quarantine is checked on both control stores (memory always, Postgres when MIGKIT_PG_URL is set; CI requires it). Fictional data only.

const dir = mkdtempSync(join(tmpdir(), 'migkit-q-'));
const file = (name: string, text: string): string => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const YAML_OK = `overrides:
  - step: people
    legacyId: "17"
    code: bad_phone
    action: set
    values: { phone: "+15550100", note: null, vip: true, tier: 2 }
  - step: people
    legacyId: "18"
    code: orphan
    action: skip
`;

describe('[platform] migrate-kit quarantine (postgres leg is required in CI)', () => {
  test('the_postgres_leg_ran_when_required', () => {
    if (process.env.MIGKIT_PG_REQUIRED === '1') assert.ok(pgUrl !== undefined && cases.some((c) => c.name === 'postgres'), 'MIGKIT_PG_REQUIRED=1 but MIGKIT_PG_URL is not set');
  });
});

describe('[platform] migrate-kit overrides file', () => {
  test('load_overrides_reads_yaml_and_csv', () => {
    const y = loadOverrides(file('o.yaml', YAML_OK));
    assert.equal(y.entries.length, 2);
    assert.deepEqual(y.entries[0], { step: 'people', legacyId: '17', code: 'bad_phone', action: 'set', values: { phone: '+15550100', note: null, vip: true, tier: 2 } });
    assert.deepEqual(y.entries[1], { step: 'people', legacyId: '18', code: 'orphan', action: 'skip' });
    const csv = loadOverrides(file('o.csv', 'step,legacyId,code,action,values\r\npeople,17,bad_phone,set,"{""phone"":""+15550100""}"\r\npeople,"1,8",orphan,skip,\r\n'));
    assert.deepEqual(csv.entries, [
      { step: 'people', legacyId: '17', code: 'bad_phone', action: 'set', values: { phone: '+15550100' } },
      { step: 'people', legacyId: '1,8', code: 'orphan', action: 'skip' },
    ]);
    assert.deepEqual(loadOverrides(file('empty.yaml', 'overrides: []\n')).entries, []);
    assert.deepEqual(loadOverrides(join(dir, 'does-not-exist.yaml'), { missingOk: true }).entries, []);
    assert.throws(() => loadOverrides(join(dir, 'does-not-exist.yaml')), OverrideError);
    assert.throws(() => loadOverrides(join(dir, 'does-not-exist.yaml'), { missingOk: 'yes' as unknown as boolean }), OverrideError); // a strict boolean: only true means "missing is fine"
    mkdirSync(join(dir, 'a-folder.yaml'), { recursive: true });
    assert.throws(() => loadOverrides(join(dir, 'a-folder.yaml')), OverrideError); // a directory is a refusal, not a raw system error
    // numbers are accepted when they are exactly what was written
    const ok = loadOverrides(file('num.yaml', 'overrides:\n  - { step: people, legacyId: "007", code: c_one, action: set, values: { a: 9007199254740991, b: -5, c: 1.5, d: "0123", e: 0 } }\n'));
    assert.deepEqual(ok.entries[0]!.values, { a: 9007199254740991, b: -5, c: 1.5, d: '0123', e: 0 });
    assert.deepEqual(loadOverrides(file('num.csv', 'step,legacyId,code,action,values\npeople,007,c_one,set,"{""a"":9007199254740991,""d"":""0123""}"\n')).entries[0]!.values, { a: 9007199254740991, d: '0123' });
  });

  test('load_overrides_refuses_bad_files', () => {
    const bad = (name: string, text: string, why: string | RegExp) => assert.throws(() => loadOverrides(file(name, text)), (e: unknown) => e instanceof OverrideError && (typeof why === 'string' ? e.message.includes(why) : why.test(e.message)), name);
    const row = (extra: string) => `overrides:\n  - step: people\n    legacyId: "1"\n    code: c_one\n${extra}\n`;
    bad('a1.yaml', row('    action: delete'), 'action');
    bad('a2.yaml', row('    action: set'), 'values'); // a set with nothing to set
    bad('a3.yaml', row('    action: skip\n    values: { a: 1 }'), 'values'); // a skip with values
    bad('a4.yaml', row('    action: set\n    values: {}'), 'values');
    bad('a5.yaml', row('    action: set\n    values: { "__proto__": 1 }'), 'column');
    bad('a6.yaml', row('    action: set\n    values: { "bad name": 1 }'), 'column');
    bad('a7.yaml', row('    action: set\n    values: { a: [1] }'), 'value');
    bad('a8.yaml', row('    action: set\n    values: { a: { b: 1 } }'), 'value');
    bad('a9.yaml', row('    action: skip\n    extra: 1'), 'unknown field');
    bad('b1.yaml', 'overrides:\n  - step: People\n    legacyId: "1"\n    code: c_one\n    action: skip\n', 'step');
    bad('b2.yaml', 'overrides:\n  - step: people\n    legacyId: ""\n    code: c_one\n    action: skip\n', 'legacyId');
    bad('b3.yaml', 'overrides:\n  - step: people\n    legacyId: 1.5\n    code: c_one\n    action: skip\n', 'legacyId');
    bad('b4.yaml', 'overrides:\n  - step: people\n    legacyId: 9007199254740993\n    code: c_one\n    action: skip\n', 'legacyId'); // beyond safe integers: the text would be wrong
    bad('b5.yaml', 'overrides:\n  - step: people\n    legacyId: "1"\n    code: "C one"\n    action: skip\n', 'code');
    bad('b6.yaml', 'overrides:\n  - step: people\n    legacyId: "1"\n    code: c_one\n    action: skip\n  - step: people\n    legacyId: "1"\n    code: c_one\n    action: skip\n', 'twice');
    bad('b7.yaml', 'overrides: nope\n', 'list');
    bad('b8.yaml', 'overrides: [1, 2]\n', 'entry');
    bad('b9.yaml', ': : :\n  - [', 'parse');
    // an id written as a bare number is not the number it looks like: refused, whatever it would have been read as
    for (const [i, n] of ['0123', '1e3', '0x1F', '0o17', '1.0', '-0', '18', '+5'].entries()) {
      bad(`n${i}.yaml`, `overrides:\n  - { step: people, legacyId: ${n}, code: c_one, action: skip }\n`, 'legacyId');
    }
    bad('n10.csv', 'step,legacyId,code,action,values\npeople,1,c_one,skip,{"a":1}\n', 'values');
    // numbers in values must be exactly what was written, and safe
    for (const [i, n] of ['0123456', '1e3', '0x1F', '1.50', '9007199254740992', '9007199254740993', '-0', '.inf', '-.inf', '.nan', '1e400'].entries()) {
      bad(`v${i}.yaml`, `overrides:\n  - { step: people, legacyId: "1", code: c_one, action: set, values: { a: ${n} } }\n`, 'value');
    }
    bad('v20.csv', 'step,legacyId,code,action,values\npeople,1,c_one,set,"{""a"":9007199254740993}"\n', 'value');
    bad('v21.csv', 'step,legacyId,code,action,values\npeople,1,c_one,set,"{""a"":1e3}"\n', 'value');
    // the same key twice in values: refused everywhere, not only in yaml
    bad('k1.yaml', 'overrides:\n  - { step: people, legacyId: "1", code: c_one, action: set, values: { a: 1, a: 2 } }\n', 'parse');
    bad('k2.csv', 'step,legacyId,code,action,values\npeople,1,c_one,set,"{""a"":1,""a"":2}"\n', 'values');
    bad('k3.yaml', 'overrides:\n  - { step: people, legacyId: "1", code: c_one, action: skip, action: set }\n', 'parse');
    bad('t1.yaml', `overrides:\n  - { step: people, legacyId: "1", code: c_one, action: set, values: { a: "${'x'.repeat(10_001)}" } }\n`, 'value'); // text is capped
    bad('c0.yaml', 'x: &a [1, 2]\noverrides: *a\n', 'alias'); // aliases are not needed here and are how small files grow huge
    bad('c1.yaml', 'a: &x [*x]\n', /./); // an alias cycle or any other trick is just a refusal
    bad('c2.csv', 'step,legacyId,code\npeople,1,c_one\n', 'header');
    bad('c3.csv', 'step,legacyId,code,action,values\npeople,1,c_one,set,not json\n', 'values');
    bad('c4.csv', 'step,legacyId,code,action,values\npeople,1,c_one\n', 'column');
    bad('c5.csv', 'step,legacyId,code,action,values\npeople,"1,c_one,skip,\n', 'quote');
    bad('d1.txt', 'x', 'extension');
    bad('d2.yaml', `# ${'x'.repeat(4_300_000)}\noverrides: []\n`, 'large');
    bad('d3.yaml', `overrides:\n${Array.from({ length: 20_001 }, (_, i) => `  - {step: p, legacyId: ${i}, code: c, action: skip}\n`).join('')}`, 'too many');
  });

  test('loaded_overrides_cannot_be_changed', () => {
    const o = loadOverrides(file('f.yaml', YAML_OK));
    assert.ok(Object.isFrozen(o) && Object.isFrozen(o.entries) && Object.isFrozen(o.entries[0]));
    assert.throws(() => (o.entries as unknown as unknown[]).push({}), TypeError);
  });

  test('apply_overrides_patches_known_columns_without_touching_the_input', () => {
    const o = loadOverrides(file('g.yaml', YAML_OK));
    const row = { id: 17, phone: 'not a phone', note: 'x', vip: false, tier: 1 };
    const out = applyOverrides(o, 'people', '17', row);
    assert.deepEqual(out, { kind: 'row', row: { id: 17, phone: '+15550100', note: null, vip: true, tier: 2 }, patched: true });
    assert.equal(row.phone, 'not a phone'); // the input is not changed
    const same = applyOverrides(o, 'people', '99', row);
    assert.deepEqual(same, { kind: 'row', row, patched: false });
    assert.deepEqual(applyOverrides(o, 'people', '18', row), { kind: 'skip', codes: ['orphan'] });
    assert.deepEqual(applyOverrides(o, 'orders', '17', row), { kind: 'row', row, patched: false }); // another step
    // a column the row does not have is a mistake in the file, not a new field
    assert.throws(() => applyOverrides(o, 'people', '17', { id: 17 }), OverrideError);
    // ids are compared as text, exactly
    assert.equal(applyOverrides(o, 'people', '017', row).kind, 'row');
    assert.equal((applyOverrides(o, 'people', '017', row) as { patched: boolean }).patched, false);
    assert.throws(() => applyOverrides(o, 'people', 17 as unknown as string, row), OverrideError);
  });

  test('a_skip_wins_over_a_set_for_the_same_row', () => {
    const o = loadOverrides(file('h.yaml', `overrides:
  - { step: people, legacyId: "1", code: c_one, action: set, values: { a: 1 } }
  - { step: people, legacyId: "1", code: c_two, action: skip }
  - { step: people, legacyId: "1", code: c_three, action: set, values: { a: 3 } }
`));
    assert.deepEqual(applyOverrides(o, 'people', '1', { a: 0 }), { kind: 'skip', codes: ['c_two'] });
    const sets = loadOverrides(file('i.yaml', `overrides:
  - { step: people, legacyId: "1", code: c_one, action: set, values: { a: 1, b: 1 } }
  - { step: people, legacyId: "1", code: c_three, action: set, values: { a: 3 } }
`));
    assert.deepEqual((applyOverrides(sets, 'people', '1', { a: 0, b: 0 }) as { row: unknown }).row, { a: 3, b: 1 }); // in file order: the later one wins
  });
});

for (const c of cases) {
  describe(`[platform] migrate-kit quarantine (${c.name})`, () => {
    const setup = async (t: { after(fn: () => Promise<void>): void }): Promise<Control> => {
      const { control, done } = await c.make();
      t.after(done);
      return control;
    };

    test('quarantined_row_is_recorded_once_per_run', async (t) => {
      const control = await setup(t);
      const run1 = await control.startRun('full');
      assert.equal(await control.recordQuarantine(run1, 'people', '17', 'bad_phone'), true);
      assert.equal(await control.recordQuarantine(run1, 'people', '17', 'bad_phone'), false); // the same row, same code, same run: once
      assert.equal(await control.recordQuarantine(run1, 'people', '17', 'bad_email'), true); // another reason is another entry
      assert.equal(await control.recordQuarantine(run1, 'people', '18', 'bad_phone'), true);
      const l1 = await control.listQuarantine('people');
      assert.equal(l1.runId, run1);
      assert.deepEqual(l1.counts, { bad_email: 1, bad_phone: 2 });
      assert.deepEqual(l1.ids.map((e) => `${e.legacyId}:${e.code}`), ['17:bad_email', '17:bad_phone', '18:bad_phone']);
      // a later run records it again
      const run2 = await control.startRun('delta', { takeover: true });
      assert.equal(await control.recordQuarantine(run2, 'people', '17', 'bad_phone'), true);
      const l2 = await control.listQuarantine('people');
      assert.equal(l2.runId, run2);
      assert.deepEqual(l2.counts, { bad_phone: 1 });
      assert.deepEqual((await control.listQuarantine('people', { runId: run1 })).counts, { bad_email: 1, bad_phone: 2 });
    });

    test('quarantine_writes_need_a_running_run', async (t) => {
      const control = await setup(t);
      const old = await control.startRun('full');
      const live = await control.startRun('full', { takeover: true }); // old is aborted
      for (const runId of [old, '00000000-0000-4000-8000-000000000000', 'not-a-run']) {
        await assert.rejects(control.recordQuarantine(runId, 'people', '1', 'bad_phone'), ControlError, runId);
      }
      await control.finishRun(live, 'succeeded');
      await assert.rejects(control.recordQuarantine(live, 'people', '1', 'bad_phone'), ControlError);
      assert.deepEqual((await control.listQuarantine('people', { runId: live })).counts, {});
      // resolving is a person's act and may come after the run is over, but not on a run that does not exist
      await assert.rejects(control.resolveQuarantine('00000000-0000-4000-8000-000000000000', 'people', '1', 'bad_phone', 'Dana Test'), ControlError);
    });

    test('quarantine_inputs_are_validated', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      const rec = (step: unknown, id: unknown, code: unknown) => control.recordQuarantine(run, step as string, id as string, code as string);
      for (const [step, id, code] of [['', '1', 'c'], ['People', '1', 'c'], ['people', '', 'c'], ['people', 7, 'c'], ['people', 'x'.repeat(501), 'c'], ['people', '1', ''], ['people', '1', 'Bad Code'], ['people', '1', 'x'.repeat(65)], ['people', '1', 5]]) {
        await assert.rejects(rec(step, id, code), ControlError, JSON.stringify([step, id, code]));
      }
      for (const by of ['', '  ', 'x'.repeat(201), 'Dana\nTest', 'Dana\u001b[31m', 5]) {
        await assert.rejects(control.resolveQuarantine(run, 'people', '1', 'c_one', by as string), ControlError, JSON.stringify(by));
      }
      for (const limit of [0, -1, 1.5, 5001, Number.NaN, '5']) await assert.rejects(control.listQuarantine('people', { limit: limit as number }), ControlError, String(limit));
      await assert.rejects(control.listQuarantine('people', { code: 'Bad Code' }), ControlError);
      await assert.rejects(control.listQuarantine('people', { runId: 'nope' }), ControlError);
      await assert.rejects(control.listQuarantine(''), ControlError);
    });

    test('resolving_marks_one_entry_once_and_keeps_the_first_name', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      await control.recordQuarantine(run, 'people', '1', 'bad_phone');
      await control.recordQuarantine(run, 'people', '2', 'bad_phone');
      assert.equal(await control.resolveQuarantine(run, 'people', '1', 'bad_phone', 'Dana Test'), true);
      assert.equal(await control.resolveQuarantine(run, 'people', '1', 'bad_phone', 'Eli Test'), false); // already resolved: the first person stays
      assert.equal(await control.resolveQuarantine(run, 'people', '9', 'bad_phone', 'Dana Test'), false); // nothing recorded for it
      const l = await control.listQuarantine('people');
      assert.deepEqual(l.counts, { bad_phone: 1 }); // open entries
      assert.equal(l.resolved, 1);
      assert.deepEqual(l.ids.map((e) => e.legacyId), ['2']);
    });

    test('list_is_scoped_to_the_step_the_code_and_the_limit', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      for (let i = 1; i <= 5; i++) await control.recordQuarantine(run, 'people', String(i), i % 2 ? 'bad_phone' : 'bad_email');
      await control.recordQuarantine(run, 'orders', '1', 'orphan');
      assert.deepEqual((await control.listQuarantine('orders')).counts, { orphan: 1 });
      const bad = await control.listQuarantine('people', { code: 'bad_phone' });
      assert.deepEqual(bad.counts, { bad_phone: 3 });
      assert.deepEqual(bad.ids.map((e) => e.legacyId), ['1', '3', '5']);
      const some = await control.listQuarantine('people', { limit: 2 });
      assert.equal(some.truncated, true);
      assert.equal(some.ids.length, 2);
      assert.deepEqual(some.counts, { bad_email: 2, bad_phone: 3 }); // counts cover everything, ids only the page
      assert.equal((await control.listQuarantine('people', { limit: 5 })).truncated, false);
      assert.equal((await control.listQuarantine('nobody')).runId, run); // no entries is a normal answer
      assert.deepEqual((await control.listQuarantine('nobody')).counts, {});
    });

    test('a_run_that_did_not_cover_the_step_does_not_hide_its_entries', async (t) => {
      const control = await setup(t);
      const run1 = await control.startRun('full', { steps: ['people', 'orders'] });
      await control.recordQuarantine(run1, 'people', '1', 'bad_phone');
      await control.finishRun(run1, 'succeeded');
      const run2 = await control.startRun('delta', { steps: ['orders'] }); // did not run people
      await control.finishRun(run2, 'succeeded');
      assert.equal((await control.listQuarantine('people')).runId, run1);
      assert.deepEqual((await control.listQuarantine('people')).counts, { bad_phone: 1 });
      assert.equal((await control.listQuarantine('orders')).runId, run2);
    });

    test('set_override_fixes_and_clears_on_next_run', async (t) => {
      const control = await setup(t);
      const path = join(dir, `set-${c.name}.yaml`);
      const transform = (r: { id: number; phone: string }): { rows: { id: number; phone: string }[] } | { quarantine: { code: string; ref: string } } => (/^\+\d{8,}$/.test(r.phone) ? { rows: [r] } : { quarantine: { code: 'bad_phone', ref: String(r.id) } });
      const source = [{ id: 1, phone: '+15550101' }, { id: 2, phone: '555-oops' }];
      const runOnce = async (runId: string, overrides: Overrides) => {
        const sent: unknown[] = [];
        for (const row of source) {
          const o = applyOverrides(overrides, 'people', String(row.id), row);
          if (o.kind === 'skip') continue;
          const res = transform(o.row);
          if ('quarantine' in res) await control.recordQuarantine(runId, 'people', res.quarantine.ref, res.quarantine.code);
          else sent.push(...res.rows);
        }
        return sent;
      };
      const run1 = await control.startRun('full');
      assert.equal((await runOnce(run1, loadOverrides(path, { missingOk: true }))).length, 1);
      assert.deepEqual((await control.listQuarantine('people')).counts, { bad_phone: 1 });
      await control.finishRun(run1, 'succeeded');
      // a person fixes it in the file (the rows themselves are never edited) ...
      const out: string[] = [];
      const code = await quarantineCommand(['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'set', '--values', '{"phone":"+15550102"}', '--by', 'Dana Test'], { control, overridesPath: path, io: { out: (l) => out.push(l), err: (l) => out.push(l) } });
      assert.equal(code, 0, out.join('\n'));
      assert.deepEqual((await control.listQuarantine('people')).counts, {}); // resolved, so no longer open
      // ... and the next run sends the fixed row and quarantines nothing
      const run2 = await control.startRun('delta');
      const sent = await runOnce(run2, loadOverrides(path));
      assert.deepEqual(sent, [{ id: 1, phone: '+15550101' }, { id: 2, phone: '+15550102' }]);
      const l = await control.listQuarantine('people');
      assert.equal(l.runId, run2);
      assert.deepEqual(l.counts, {});
      assert.equal(source[1]!.phone, '555-oops'); // the source row is untouched
    });

    test('skip_override_is_recorded_as_resolved', async (t) => {
      const control = await setup(t);
      const o = loadOverrides(file(`skip-${c.name}.yaml`, 'overrides:\n  - { step: people, legacyId: "7", code: orphan, action: skip }\n'));
      const run = await control.startRun('full');
      const applied = applyOverrides(o, 'people', '7', { id: 7 });
      assert.equal(applied.kind, 'skip');
      if (applied.kind !== 'skip') return;
      await recordSkip(control, run, 'people', '7', applied.codes);
      await recordSkip(control, run, 'people', '7', applied.codes); // a second time changes nothing
      const l = await control.listQuarantine('people');
      assert.equal(l.runId, run);
      assert.deepEqual(l.counts, {}); // not open
      assert.equal(l.resolved, 1);
      assert.deepEqual(l.ids, []);
    });

    test('list_prints_ids_and_codes_only', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      // the rows these came from hold a fictional name and phone; neither may reach the output
      const rows = [{ id: 'C-1', name: 'Zelda Fictional', phone: '+1 555 010 0199' }, { id: 'C-2', name: 'Quentin Imaginary', phone: '555-0100' }, { id: 'C\u001b[2J-3', name: 'Mx Madeup', phone: '+44 7700 900123' }];
      for (const r of rows) await control.recordQuarantine(run, 'people', r.id, 'bad_phone');
      const out: string[] = [];
      const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
      const path = join(dir, `list-${c.name}.yaml`);
      assert.equal(await quarantineCommand(['list', '--step', 'people'], { control, overridesPath: path, io }), 0);
      const text = out.join('\n');
      for (const r of rows) {
        assert.ok(!text.includes(r.name) && !text.includes(r.phone), 'no values in the output');
      }
      assert.match(text, /bad_phone\D+3/); // the count by code
      assert.ok(text.includes('C-1') && text.includes('C-2'), 'the ids');
      assert.ok(!text.includes('\u001b'), 'a control character in an id cannot reach the terminal');
      assert.match(text, /C\\x1b\[2J-3/);
      assert.ok(out.every((l) => !/[\u0000-\u001f\u007f-\u009f]/.test(l)));
      // --code narrows it; an unknown code is a usage error, not a crash
      out.length = 0;
      assert.equal(await quarantineCommand(['list', '--step', 'people', '--code', 'nothing_here'], { control, overridesPath: path, io }), 0);
      assert.ok(!out.join('\n').includes('C-1'));
      for (const argv of [['list'], ['list', '--step', 'Bad Step'], ['list', '--step', 'people', '--code', 'Bad Code'], ['list', '--step', 'people', '--code'], ['list', '--step'], ['frobnicate'], [], ['list', '--step', 'people', '--limit', '0']]) {
        out.length = 0;
        assert.equal(await quarantineCommand(argv, { control, overridesPath: path, io }), 2, JSON.stringify(argv));
      }
    });

    test('resolve_writes_the_file_entry_and_names_the_person_without_echoing_values', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      await control.recordQuarantine(run, 'people', '2', 'bad_phone');
      await control.recordQuarantine(run, 'people', '3', 'orphan');
      await control.recordQuarantine(run, 'people', '4', 'bad_phone'); // open, with no file entry: only a bad --values can refuse it
      const path = join(dir, `resolve-${c.name}.csv`);
      const out: string[] = [];
      const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
      const deps = { control, overridesPath: path, io };
      assert.equal(await quarantineCommand(['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'set', '--values', '{"phone":"+15550177"}', '--by', 'Dana Test'], deps), 0);
      assert.ok(!out.join('\n').includes('+15550177'), 'the value is in the file, not echoed');
      assert.equal(await quarantineCommand(['resolve', '--step', 'people', '--id', '3', '--code', 'orphan', '--action', 'skip', '--by', 'Dana Test'], deps), 0);
      const o = loadOverrides(path);
      assert.deepEqual(o.entries.map((e) => `${e.legacyId}:${e.code}:${e.action}`), ['2:bad_phone:set', '3:orphan:skip']);
      assert.deepEqual(o.entries[0]!.values, { phone: '+15550177' });
      assert.equal((await control.listQuarantine('people')).resolved, 2);
      // refusals leave the file and the store alone
      const before = readFileSync(path, 'utf8');
      out.length = 0;
      for (const argv of [
        ['resolve', '--step', 'people', '--id', '4', '--code', 'bad_phone', '--action', 'set', '--values', '{"a":1,"a":2}', '--by', 'Dana Test'], // a key twice
        ['resolve', '--step', 'people', '--id', '4', '--code', 'bad_phone', '--action', 'set', '--values', '{"a":9007199254740993}', '--by', 'Dana Test'],
        ['resolve', '--step', 'people', '--id', '9', '--code', 'bad_phone', '--action', 'skip', '--by', 'Dana Test'], // nothing quarantined for that row
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'skip', '--by', 'Dana Test'], // already has an entry
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'wipe', '--by', 'Dana Test'],
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'set', '--by', 'Dana Test'], // set needs values
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'skip', '--values', '{"a":1}', '--by', 'Dana Test'],
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'skip'], // no name
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'set', '--values', '{"__proto__":1}', '--by', 'Dana Test'],
        ['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'set', '--values', 'not json', '--by', 'Dana Test'],
      ]) {
        assert.notEqual(await quarantineCommand(argv, deps), 0, JSON.stringify(argv));
      }
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.ok(!out.join('\n').includes('not json'));
    });

    test('resolve_refuses_a_row_the_file_already_covers_and_never_writes_a_duplicate', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      await control.recordQuarantine(run, 'people', '2', 'bad_phone'); // still open in the store
      const path = file(`dup-${c.name}.yaml`, 'overrides:\n  - { step: people, legacyId: "2", code: bad_phone, action: skip }\n');
      const before = readFileSync(path, 'utf8');
      const io = { out: () => undefined, err: () => undefined };
      assert.notEqual(await quarantineCommand(['resolve', '--step', 'people', '--id', '2', '--code', 'bad_phone', '--action', 'skip', '--by', 'Dana Test'], { control, overridesPath: path, io }), 0);
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.equal((await control.listQuarantine('people')).resolved, 0);
      loadOverrides(path); // and the file still loads
    });

    test('a_store_failure_is_reported_without_its_text', async (t) => {
      const control = await setup(t);
      const failing: Control = { ...control, listQuarantine: async () => { throw new Error("Duplicate entry 'Zelda Fictional' for key phone at db.example.test"); } };
      const out: string[] = [];
      const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
      assert.equal(await quarantineCommand(['list', '--step', 'people'], { control: failing, overridesPath: join(dir, 'x.yaml'), io }), 1);
      assert.ok(out.length > 0 && !/Zelda|example\.test|Duplicate/.test(out.join('\n')));
    });

    test('resolve_to_a_yaml_file_keeps_the_existing_entries', async (t) => {
      const control = await setup(t);
      const run = await control.startRun('full');
      await control.recordQuarantine(run, 'people', '5', 'bad_phone');
      const path = file(`keep-${c.name}.yaml`, YAML_OK);
      const io = { out: () => undefined, err: () => undefined };
      assert.equal(await quarantineCommand(['resolve', '--step', 'people', '--id', '5', '--code', 'bad_phone', '--action', 'skip', '--by', 'Dana Test'], { control, overridesPath: path, io }), 0);
      const o = loadOverrides(path);
      assert.equal(o.entries.length, 3);
      assert.deepEqual(o.entries.slice(0, 2), loadOverrides(file(`orig-${c.name}.yaml`, YAML_OK)).entries);
      assert.ok(existsSync(path));
    });
  });
}
