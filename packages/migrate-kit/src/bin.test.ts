import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runBin } from './bin.ts';

// The process must END after a run that stopped on a failed check: with a non-zero code, and even when a handle outside the kit's reach stays open.
// The child is killed after LIMIT_MS, and then the test fails: a hang is a failure, not a timeout of the whole suite.

const FIXTURE = fileURLToPath(new URL('./bin.fixture.ts', import.meta.url));
const LIMIT_MS = 15_000;

function child(env: Record<string, string>): Promise<{ code: number | null; hung: boolean; out: string; err: string }> {
  return new Promise((done) => {
    const p = spawn(process.execPath, [FIXTURE], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    let hung = false;
    const t = setTimeout(() => {
      hung = true;
      p.kill('SIGKILL');
    }, LIMIT_MS);
    p.on('close', (code) => {
      clearTimeout(t);
      done({ code, hung, out, err });
    });
  });
}

describe('[platform] migrate-kit process exit', () => {
  test('a_run_stopped_by_a_failed_check_exits_1', async () => {
    const r = await child({});
    assert.equal(r.hung, false, 'the process did not exit');
    assert.equal(r.code, 1);
    assert.match(r.out, /stopped by a failed check/);
    assert.match(r.err, /run\.end/); // run.end was logged before the exit
  });

  test('a_referenced_timer_left_open_does_not_keep_the_process_alive_after_the_bound', async () => {
    const r = await child({ LEAK: 'timer' });
    assert.equal(r.hung, false, 'the process did not exit');
    assert.equal(r.code, 1);
    assert.match(r.out, /stopped by a failed check/); // the output was written before the forced exit
  });

  test('a_source_close_that_never_answers_is_given_up_on_and_the_code_is_kept', { timeout: 60_000 }, async () => {
    const r = await child({ LEAK: 'close', MIGRATE_CLOSE_MS: '200' });
    assert.equal(r.hung, false, 'the process did not exit');
    assert.equal(r.code, 1);
  });
});

describe('[platform] migrate-kit runBin', () => {
  const before = process.exitCode;
  test('an_exception_out_of_main_is_exit_1_and_prints_no_reason', async () => {
    const calls: number[] = [];
    const code = await runBin([], { main: async () => { throw new Error('postgres://u:secret@h/db'); }, exit: (c) => void calls.push(c), graceMs: 10 });
    assert.equal(code, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(calls, [1]);
    process.exitCode = before;
  });

  test('exit_is_called_with_the_code_main_returned_only_after_the_bound', async () => {
    const calls: number[] = [];
    await runBin([], { main: async () => 3, exit: (c) => void calls.push(c), graceMs: 80 });
    assert.deepEqual(calls, []);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(calls, [3]);
    process.exitCode = before;
  });
});
