import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { main, parseArgs, type CliDeps } from './cli.ts';
import { memoryControl } from './control.ts';
import { fakeSource, fakeTarget } from './run.testkit.ts';
import { defineStep, type Check, type Step } from './step.ts';
import { TargetError, TargetRefused } from './target.ts';
import { openSource, SourceError, SourceRefused, type Driver, type KeysetQuery, type Row, type Source, type SourceKind } from './sources/source.ts';

// The CLI is checked with its parts replaced by fakes: the point is the order things happen in, what is printed, and the exit codes.
// All data is fictional; the "secrets" are placeholders.

const WS = '0b1d2c3e-1111-4222-8333-444455556666';
const TABLE = '0b1d2c3e-1111-4222-8333-444455557777';
const SECRETS = { MIG_KEY: 'placeholder-api-key-4711', MIG_LEGACY_URL: 'postgres://legacy-user:placeholder-pw-4711@legacy.test/db', MIG_CONTROL_URL: 'postgres://ctl-user:placeholder-pw-4712@ctl.test/db', MIG_HASH_KEY: '4713c0ffee0123456789abcdef012345'.repeat(2) }; // the hash key: a placeholder in the required form (64 hex)
const query: KeysetQuery = { table: 'customer', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const rows = (): Row[] => [1, 2, 3].map((id) => ({ id, name: `Person ${id} Test`, updated_at: `2026-03-10 10:0${id}:00+00` }));

let dir: string;
let cfg: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'migkit-cli-'));
  cfg = join(dir, 'migrate.json');
  writeFileSync(cfg, JSON.stringify({ target: { url: 'https://staging.example.test', apiKeyEnv: 'MIG_KEY', workspaceId: WS, tables: { customers: TABLE } }, sources: { legacy: { kind: 'postgres', urlEnv: 'MIG_LEGACY_URL' } }, control: { urlEnv: 'MIG_CONTROL_URL' }, steps: './steps.ts', concurrency: 2, overrides: './fixes.csv' }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(opts: { role?: string; checks?: Check[]; env?: Record<string, string | undefined> } = {}) {
  const events: string[] = [];
  const control = memoryControl();
  const target = fakeTarget();
  const source = fakeSource(rows());
  const step: Step = defineStep<Row, Record<string, unknown>>({ id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: (r) => ({ rows: [{ name: r.name }] }), target: { table: 'customers', legacyKey: 'id' }, checks: opts.checks }) as Step;
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    env: opts.env ?? SECRETS,
    openTarget: async (o) => {
      events.push('openTarget');
      assert.equal(o.apiKey, SECRETS.MIG_KEY);
      if ((opts.role ?? 'staging') !== 'staging') throw new TargetRefused(`not a staging deployment (role: ${opts.role})`);
      return target;
    },
    connectControl: async () => {
      events.push('connectControl');
      return { control, init: async () => void events.push('init'), close: async () => void events.push('closeControl') };
    },
    openSource: async (kind) => {
      events.push(`openSource ${kind}`);
      return source;
    },
    loadSteps: async () => {
      events.push('loadSteps');
      return [step];
    },
  };
  const run = (...argv: string[]) => main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, deps);
  const shown = (): string => [...out, ...err].join('\n');
  return { events, control, target, source, out, err, run, shown };
}
const assertNoSecrets = (text: string): void => {
  for (const v of Object.values(SECRETS)) assert.ok(!text.includes(v), 'a secret reached the output');
  assert.ok(!/placeholder-pw|Person \d Test/.test(text), 'a secret or a row value reached the output');
};

describe('[platform] migrate-kit cli', () => {
  test('parses_a_command_with_opt_value_opt_equals_value_and_bare_flags', () => {
    assert.deepEqual(parseArgs(['run', 'x', '--steps', 'a,b', '--concurrency=3', '--dry-run']), { command: 'run', options: { steps: 'a,b', concurrency: '3', 'dry-run': true }, positionals: ['x'] });
    for (const c of ['init', 'run', 'status', 'recon', 'quarantine', 'summary']) assert.ok(!('error' in parseArgs([c])), c);
  });

  test('help_and_unknown_commands', async () => {
    const h = harness();
    assert.equal(await h.run('--help'), 0);
    assert.match(h.out.join('\n'), /usage: migrate/);
    assert.equal(await h.run('nope'), 2);
    assert.match(h.err.join('\n'), /unknown command: nope/);
    assert.equal(await h.run(), 2);
    assert.deepEqual(h.events, []);
  });

  test('usage_errors_exit_2_before_anything_is_touched', async () => {
    const bad: string[][] = [
      ['run'], // no config
      ['run', '--config', cfg], // no mode
      ['run', '--config', cfg, '--mode', 'both'],
      ['run', '--config', cfg, '--mode', 'full', '--dry-run=false'], // a flag is on or absent, never a string
      ['run', '--config', cfg, '--mode', 'full', '--dry-run', 'yes'],
      ['run', '--config', cfg, '--mode', 'full', '--takeover=1'],
      ['run', '--config', cfg, '--mode', 'full', '--allow-after-stop', 'no'],
      ['run', '--config', cfg, '--mode', 'full', '--dryrun'], // a typo is not ignored
      ['run', '--config', cfg, '--mode', 'full', '--steps', 'Bad Name'],
      ['run', '--config', cfg, '--mode', 'full', '--steps', ''],
      ['run', '--config', cfg, '--mode', 'full', 'extra'],
      ['init', '--config', cfg, '--mode', 'full'],
      ['status', '--config', cfg, '--run', 'not-a-uuid'],
      ['status', '--config', join(dir, 'missing.json')],
      ['recon', '--config', cfg, '--dry-run'],
      ['summary', '--config', cfg, '--report'],
    ];
    for (const argv of bad) {
      const h = harness();
      assert.equal(await h.run(...argv), 2, argv.join(' '));
      assert.deepEqual(h.events, [], `${argv.join(' ')} touched ${h.events.join(',')}`);
    }
  });

  test('init_and_run_check_staging_before_they_touch_the_control_database', async () => {
    for (const argv of [['init', '--config', cfg], ['run', '--config', cfg, '--mode', 'full'], ['run', '--config', cfg, '--mode', 'full', '--dry-run']]) {
      const h = harness({ role: 'production' });
      assert.equal(await h.run(...argv), 3, argv.join(' '));
      assert.deepEqual(h.events.filter((e) => e !== 'loadSteps'), ['openTarget'], argv.join(' ')); // the control database was never connected
      assert.match(h.err.join('\n'), /not a staging deployment/);
      assert.equal(await h.control.latestRun(), undefined);
      assert.deepEqual(h.target.calls, []);
      assertNoSecrets(h.shown());
    }
  });

  test('init_applies_the_schema_after_the_staging_check', async () => {
    const h = harness();
    assert.equal(await h.run('init', '--config', cfg), 0);
    assert.deepEqual(h.events, ['openTarget', 'connectControl', 'init', 'closeControl']);
    assertNoSecrets(h.shown());
  });

  test('run_checks_staging_then_connects_then_reads_and_prints_counts_only', async () => {
    const h = harness();
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'full'), 0);
    const order = h.events.filter((e) => e !== 'loadSteps');
    assert.deepEqual(order, ['openTarget', 'connectControl', 'openSource postgres', 'closeControl']);
    assert.equal(h.target.rowsSent.flat().length, 3);
    assert.match(h.out.join('\n'), /customers: done/);
    assert.match(h.out.join('\n'), /sent 3/);
    assertNoSecrets(h.shown());
    // --steps picks steps; delta mode runs the same way
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'delta', '--steps', 'customers'), 0);
    assert.equal(h.target.rowsSent.flat().length, 3); // nothing changed, nothing sent
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'delta', '--steps', 'nope'), 2);
  });

  test('dry_run_sends_nothing_and_still_reports_counts', async () => {
    const h = harness();
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'full', '--dry-run'), 0);
    assert.deepEqual(h.target.calls, []);
    assert.equal(await h.control.latestRun(), undefined);
    assert.match(h.out.join('\n'), /would_send 3/);
    assertNoSecrets(h.shown());
  });

  test('a_real_run_without_a_hash_key_is_refused_before_anything_is_opened', async () => {
    for (const key of [undefined, '']) {
      const h = harness({ env: { ...SECRETS, MIG_HASH_KEY: key } });
      assert.equal(await h.run('run', '--config', cfg, '--mode', 'full'), 3, JSON.stringify(key));
      assert.deepEqual(h.events.filter((e) => e !== 'loadSteps'), []); // no target, control or source was opened
      assert.equal(h.err.join('\n'), 'migrate run: refused: hash_key_missing: a real run needs MIG_HASH_KEY; MIG_HASH_KEY must be exactly 64 hex characters');
      assert.deepEqual(h.out, []);
      assert.equal(await h.control.latestRun(), undefined);
      assertNoSecrets(h.shown());
    }
    // the key in its form runs
    const h = harness();
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'full'), 0);
    assert.ok(!h.shown().includes(SECRETS.MIG_HASH_KEY));
    // a dry run needs no key: it uses a random one and says so by a code, never the key
    const d = harness({ env: { ...SECRETS, MIG_HASH_KEY: undefined } });
    assert.equal(await d.run('run', '--config', cfg, '--mode', 'full', '--dry-run'), 0);
    assert.match(d.err.join('\n'), /hash_key_ephemeral/);
    assert.match(d.out.join('\n'), /would_send 3/);
    assertNoSecrets(d.shown());
    // the usage text tells where the key comes from and its form
    assert.equal(await h.run('--help'), 0);
    assert.match(h.out.join('\n'), /MIG_HASH_KEY for run: a per-environment secret, exactly 64 hex characters \(32 random\s+bytes as hex, no newline\)/);
  });

  test('a_hash_key_in_the_wrong_form_is_refused_by_a_real_run_and_a_dry_run_and_never_printed', async () => {
    const good = SECRETS.MIG_HASH_KEY;
    const bad = [good.slice(0, 63), `${good}0`, `${good}${good}`, `${good.slice(0, 63)}x`, `${good}\n`, `${good}\r\n`, ` ${good}`, ` ${good.slice(1)}`, `${good} `, '   ', 'q'.repeat(40)];
    for (const key of bad) {
      for (const dry of [[], ['--dry-run']]) {
        const h = harness({ env: { ...SECRETS, MIG_HASH_KEY: key } });
        assert.equal(await h.run('run', '--config', cfg, '--mode', 'full', ...dry), 3, `${JSON.stringify(key)} ${dry.join('')}`);
        assert.deepEqual(h.events.filter((e) => e !== 'loadSteps'), []); // refused before anything is opened
        assert.equal(h.err.join('\n'), 'migrate run: refused: hash_key_invalid: MIG_HASH_KEY must be exactly 64 hex characters');
        assert.deepEqual(h.out, []);
        const shown = h.shown();
        for (const p of [key.trim(), key.trim().slice(0, 16), key.trim().slice(-16)].filter((p) => p !== '')) assert.ok(!shown.includes(p), 'the key was printed');
        assert.equal(await h.control.latestRun(), undefined);
        assertNoSecrets(shown);
      }
    }
  });

  test('a_stopped_newest_run_needs_the_explicit_flag', async () => {
    const stop: Check = { id: 'never_agrees', kind: 'count', expected: async () => 1, actual: async () => 2, stop: true };
    const h = harness({ checks: [stop] });
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'full'), 1);
    assert.match(h.out.join('\n') + h.err.join('\n'), /stopped/);
    h.target.calls.length = 0;
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'delta'), 3);
    assert.match(h.err.join('\n'), /--allow-after-stop/);
    assert.deepEqual(h.target.calls, []);
    assert.equal(await h.run('run', '--config', cfg, '--mode', 'delta', '--allow-after-stop'), 1); // it runs again (and the check stops it again)
  });

  test('status_recon_and_summary_read_the_control_database_and_need_no_other_secret', async () => {
    const mismatch: Check = { id: 'counts_agree', kind: 'count', expected: async () => 3, actual: async () => 2 };
    const h = harness({ checks: [mismatch], env: { MIG_CONTROL_URL: SECRETS.MIG_CONTROL_URL } });
    await h.control.startRun('full'); // a run to look at, made without the other variables
    const runId = (await h.control.latestRun())!.id;
    assert.equal(await h.run('status', '--config', cfg), 0);
    assert.match(h.out.join('\n'), new RegExp(runId));
    assert.match(h.out.join('\n'), /running/);
    assert.deepEqual(h.events, ['connectControl', 'closeControl']); // no target, no source, no staging check
    await h.control.recordRecon(runId, [{ stepId: 'customers', checkId: 'counts_agree', expected: '3', actual: '2', ok: false }]);
    h.out.length = 0;
    assert.equal(await h.run('recon', '--config', cfg), 1); // a failed check is a failing exit
    assert.match(h.out.join('\n'), /customers counts_agree expected 3 actual 2 FAIL/);
    h.out.length = 0;
    const report = join(dir, 'report.html');
    assert.equal(await h.run('summary', '--config', cfg, '--report', report), 0);
    assert.match(h.out.join('\n'), /customers/);
    assert.ok(existsSync(report));
    assert.ok(!readFileSync(report, 'utf8').includes('Person'));
    assert.equal(await h.run('status', '--config', cfg, '--run', '00000000-0000-4000-8000-000000000000'), 1); // no such run
    assertNoSecrets(h.shown());
  });

  test('status_and_summary_show_the_alias_count_of_a_step_and_never_an_id', async () => {
    const h = harness({ env: { MIG_CONTROL_URL: SECRETS.MIG_CONTROL_URL } });
    const runId = await h.control.startRun('full');
    await h.control.checkpoint(runId, 'customers', { id: 3 }, 3);
    await h.control.saveAliases(runId, 'customers', [{ aliasId: 'folded-77', canonicalId: 'canon-88' }, { aliasId: 'folded-78', canonicalId: 'canon-88' }]);
    h.out.length = 0;
    assert.equal(await h.run('status', '--config', cfg), 0);
    assert.match(h.out.join('\n'), /customers: 3 rows, \d+s, 2 aliases/);
    h.out.length = 0;
    assert.equal(await h.run('summary', '--config', cfg), 0);
    assert.match(h.out.join('\n'), /customers: 3 rows, \d+s, .*aliases 2/);
    assert.ok(!h.shown().includes('folded-77') && !h.shown().includes('canon-88'));
  });

  test('status_with_no_runs_says_so', async () => {
    const h = harness({ env: { MIG_CONTROL_URL: SECRETS.MIG_CONTROL_URL } });
    assert.equal(await h.run('status', '--config', cfg), 0);
    assert.match(h.out.join('\n'), /no runs/);
  });

  test('quarantine_is_wired_to_the_control_database_and_the_overrides_file', async () => {
    const h = harness({ env: { MIG_CONTROL_URL: SECRETS.MIG_CONTROL_URL } });
    const run = await h.control.startRun('full');
    await h.control.recordQuarantine(run, 'customers', '7', 'bad_status');
    assert.equal(await h.run('quarantine', 'list', '--config', cfg, '--step', 'customers'), 0);
    assert.match(h.out.join('\n'), /bad_status/);
    assert.match(h.out.join('\n'), /7/);
    assert.equal(await h.run('quarantine', 'resolve', '--config', cfg, '--step', 'customers', '--id', '7', '--code', 'bad_status', '--action', 'skip', '--by', 'tester'), 0);
    assert.match(readFileSync(join(dir, 'fixes.csv'), 'utf8'), /customers,7,bad_status,skip/); // the path came from the config
    assert.equal((await h.control.listQuarantine('customers')).resolved, 1);
    assert.equal(await h.run('quarantine', 'list', '--config', cfg), 2); // --step is the quarantine command's own requirement
  });

  test('failures_print_a_code_never_the_errors_own_text', async () => {
    const h = harness();
    const bad = new Error(`connect failed for ${SECRETS.MIG_LEGACY_URL} row Person 1 Test`);
    const deps: CliDeps = {
      env: SECRETS,
      openTarget: async () => h.target,
      connectControl: async () => ({ control: h.control, init: async () => {}, close: async () => {} }),
      openSource: async () => {
        throw bad; // a source that cannot be opened: the message holds a url with a password
      },
      loadSteps: async () => [defineStep<Row, Row>({ id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: () => ({ rows: [] }), target: { table: 'customers', legacyKey: 'id' } }) as Step],
    };
    const out: string[] = [];
    const err: string[] = [];
    assert.equal(await main(['run', '--config', cfg, '--mode', 'full'], { out: (l) => out.push(l), err: (l) => err.push(l) }, deps), 1);
    const text = [...out, ...err].join('\n');
    assertNoSecrets(text);
    assert.match(text, /step_error/);
    assert.equal((await h.control.latestRun()), undefined); // nothing was started
  });

  describe('a failing source is named by its config name, never its url', () => {
    // the fake urls carry a password and a host: neither may reach the output
    const NEST = 'mysql://nest-user:placeholder-pw-4799@nest-db.internal.test:3306/nest';
    const LEDGER = 'postgres://ledger-user:placeholder-pw-4798@ledger-db.internal.test:5432/ledger';
    const env = { ...SECRETS, MIG_NEST_URL: NEST, MIG_LEDGER_URL: LEDGER };
    const noSecrets = (text: string): void => {
      assertNoSecrets(text);
      assert.ok(!/placeholder-pw|internal\.test|nest-user|ledger-user|3306|5432/.test(text), 'a credential or host reached the output');
    };
    /** One source of the given kind, named nest (mysql) or ledger (postgres), read by one step. */
    function setup(kind: SourceKind, open: (kind: SourceKind, url: string) => Promise<Source>) {
      const name = kind === 'mysql' ? 'nest' : 'ledger';
      writeFileSync(cfg, JSON.stringify({ target: { url: 'https://staging.example.test', apiKeyEnv: 'MIG_KEY', workspaceId: WS, tables: { customers: TABLE } }, sources: { [name]: { kind, urlEnv: kind === 'mysql' ? 'MIG_NEST_URL' : 'MIG_LEDGER_URL' } }, control: { urlEnv: 'MIG_CONTROL_URL' }, steps: './steps.ts', concurrency: 1 }));
      const h = harness();
      const step = defineStep<Row, Row>({ id: 'customers', source: { source: name, sql: 'x' }, query, transform: (r) => ({ rows: [{ name: r.name }] }), target: { table: 'customers', legacyKey: 'id' } }) as Step;
      const out: string[] = [];
      const err: string[] = [];
      const deps: CliDeps = {
        env,
        openTarget: async () => h.target,
        connectControl: async () => ({ control: h.control, init: async () => {}, close: async () => {} }),
        openSource: open,
        loadSteps: async () => [step],
      };
      const run = () => main(['run', '--config', cfg, '--mode', 'full'], { out: (l) => out.push(l), err: (l) => err.push(l) }, deps);
      const failedEvents = () => err.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { event: string; codes?: string[]; sources?: string[] }).filter((l) => l.event === 'step.failed');
      return { name, h, out, err, run, failedEvents, text: () => [...out, ...err].join('\n') };
    }
    /** A driver whose session stays writable: the guard refuses it. */
    const writable = (kind: SourceKind): Driver => ({
      async query(sql) {
        if (/^\s*select\s+@@session\.transaction_read_only/i.test(sql)) return [{ ro: 0 }];
        if (/^\s*show\s+transaction_read_only/i.test(sql)) return [{ transaction_read_only: 'off' }];
        if (/^\s*set\s/i.test(sql)) return [];
        throw new Error(`unexpected ${kind} query against ${kind === 'mysql' ? NEST : LEDGER}`);
      },
      async close() {},
    });
    /** A source that opens, then fails its first read with `error`. */
    const failingRead = (error: Error): Source => ({
      batches: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
      }),
      watermark: () => ({ id: 0 }),
      async close() {},
    });

    for (const kind of ['mysql', 'postgres'] as const) {
      test(`a refused ${kind} source at open: the failed line names it, nothing secret is printed`, async () => {
        const s = setup(kind, (k, url) => openSource(k, url, { connect: async () => writable(k) }));
        assert.equal(await s.run(), 1);
        assert.ok(s.err.includes(`migrate run: failed (source_refused; sources: ${s.name})`), s.err.join('\n'));
        noSecrets(s.text());
        assert.equal(await s.h.control.latestRun(), undefined);
      });

      test(`a missing ${kind} driver package: its own code, the package name and the source name`, async () => {
        const pkg = kind === 'mysql' ? 'mysql2/promise' : 'pg';
        const s = setup(kind, async () => {
          throw Object.assign(new SourceRefused(`the "${pkg}" package is not installed`), { code: 'driver_missing' as const, driver: pkg });
        });
        assert.equal(await s.run(), 1);
        assert.ok(s.err.includes(`migrate run: failed (driver_missing: ${pkg}; sources: ${s.name})`), s.err.join('\n'));
        noSecrets(s.text());
      });

      test(`a ${kind} source refused or failing during a read: the step.failed event names it`, async () => {
        for (const [error, code] of [
          [new SourceRefused(`the source transaction is not read-only ${kind === 'mysql' ? NEST : LEDGER}`), 'source_refused'],
          [Object.assign(new SourceRefused('x'), { code: 'driver_missing' as const, driver: 'pg' }), 'driver_missing'],
          [new SourceError('reading the step sql failed'), 'source_error'],
        ] as const) {
          const s = setup(kind, async () => failingRead(error));
          assert.equal(await s.run(), 1);
          assert.deepEqual(s.failedEvents().map((e) => [e.codes, e.sources]), [[[code], [s.name]]], code);
          noSecrets(s.text());
        }
      });
    }

    test('the real loader: mysql2 not installed is driver_missing, named with its package and source', async (t) => {
      try {
        await import('mysql2/promise' as string);
        t.skip('mysql2 is installed here');
        return;
      } catch {
        // not installed: the case under test
      }
      const s = setup('mysql', (k, url) => openSource(k, url));
      assert.equal(await s.run(), 1);
      assert.ok(s.err.includes('migrate run: failed (driver_missing: mysql2/promise; sources: nest)'), s.err.join('\n'));
      noSecrets(s.text());
    });

    test('a failure that is not the source carries no source name', async () => {
      const s = setup('postgres', async () => fakeSource(rows()));
      s.h.target.fail = new TargetError(`bad gateway ${LEDGER}`, 502, 3);
      assert.equal(await s.run(), 1);
      const events = s.failedEvents();
      assert.equal(events.length, 1);
      assert.deepEqual(events[0]!.codes, ['target_error']);
      assert.equal(events[0]!.sources, undefined);
      noSecrets(s.text());
      // and a control failure on its missing driver names the package only
      const c = setup('postgres', async () => fakeSource(rows()));
      const deps: CliDeps = {
        env,
        openTarget: async () => c.h.target,
        connectControl: async () => {
          throw Object.assign(new SourceRefused('the "pg" package is not installed'), { code: 'driver_missing' as const, driver: 'pg' });
        },
        openSource: async () => fakeSource(rows()),
        loadSteps: async () => [],
      };
      const err: string[] = [];
      assert.equal(await main(['run', '--config', cfg, '--mode', 'full'], { out: () => {}, err: (l) => err.push(l) }, deps), 1);
      assert.deepEqual(err, ['migrate run: failed (driver_missing: pg)']);
    });
  });
});
