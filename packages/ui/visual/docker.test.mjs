import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

const script = path.join(import.meta.dirname, 'docker.sh');

/** Runs docker.sh against a fake `docker` that reports `security` from `info` and prints its `run` arguments. */
function userFor(security) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-docker-'));
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\ncase "$1" in ps) exit 0;; info) echo '${security}';; run) printf '%s\\n' "$@";; esac\n`, { mode: 0o755 });
  const out = execFileSync('bash', [script, 'test'], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' }).split('\n');
  return out[out.indexOf('--user') + 1];
}

describe('[builder-ui] visual docker.sh', () => {
  test('rootless Docker runs as root inside the container', () => {
    assert.equal(userFor('[name=seccomp,profile=builtin name=rootless name=cgroupns]'), '0:0');
  });
  test('rootful Docker keeps the host uid and gid', () => {
    assert.equal(userFor('[name=seccomp,profile=builtin name=cgroupns]'), `${process.getuid()}:${process.getgid()}`);
  });
});

// The visual job left its Playwright tree alive when it ended or was cancelled (8 workers at ~92% CPU for days on wb-box-3 and wb-box-11): `exec docker run` let the
// runner kill the client while the container lived on. The container is now named, labelled, `--init`, time limited, and removed on every way out.
describe('[builder-ui] visual docker.sh leaves no container behind', () => {
  /** A fake docker that logs every call to `calls`; `ps -aq` prints `stale`; `run` sleeps `runSeconds` (an exec, so the shell's pid is the sleeper's). */
  function fake({ stale = '', runSeconds = 0 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-docker-'));
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >>${calls}\ncase "$1" in ps) [ "$2" = -aq ] && printf '%s' '${stale}'; exit 0;; info) echo '[name=cgroupns]';; run) [ ${runSeconds} -gt 0 ] && exec sleep ${runSeconds};; esac\nexit 0\n`, { mode: 0o755 });
    return { dir, calls, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, log: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []) };
  }
  const wait = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  const runName = (log) => /--name (\S+)/.exec(log.find((l) => l.startsWith('run ')))[1];

  test('the container is named, labelled with the checkout, init-reaped, and removed when the run ends', () => {
    const f = fake();
    execFileSync('bash', [script, 'test'], { env: f.env });
    const log = f.log();
    const run = log.find((l) => l.startsWith('run '));
    assert.match(run, /--init /);
    assert.match(run, /--name wb-visual-\d+-\d+ /);
    assert.match(run, /--label wb-visual-runner=\S+ /);
    assert.ok(log.includes(`rm -f ${runName(log)}`), log.join('\n'));
  });

  test('a container left by an earlier job on this runner is removed before the new one starts', () => {
    const f = fake({ stale: 'dead1\ndead2' });
    execFileSync('bash', [script, 'test'], { env: f.env });
    const log = f.log();
    assert.match(log[log.findIndex((l) => l.startsWith('ps -aq'))], /--filter label=wb-visual-runner=/);
    assert.ok(log.findIndex((l) => l.startsWith('rm -f dead1 dead2')) < log.findIndex((l) => l.startsWith('run ')), log.join('\n'));
  });

  test('a cancelled job (SIGTERM mid-run) removes its container and ends', async () => {
    const f = fake({ runSeconds: 60 });
    const child = spawn('bash', [script, 'test'], { env: f.env, stdio: 'ignore' });
    const exited = new Promise((r) => child.on('close', (code, sig) => r({ code, sig })));
    assert.ok(await wait(() => f.log().some((l) => l.startsWith('run '))), 'the container started');
    child.kill('SIGTERM');
    const r = await Promise.race([exited, new Promise((x) => setTimeout(() => x('hung'), 8000))]);
    assert.notEqual(r, 'hung', 'docker.sh ended on SIGTERM');
    assert.ok(f.log().includes(`rm -f ${runName(f.log())}`), f.log().join('\n'));
  });

  test('a stuck run is stopped at the time limit (exit 124, said so) and its container removed', () => {
    const f = fake({ runSeconds: 60 });
    let status = 0, stderr = '';
    try { execFileSync('bash', [script, 'test'], { env: { ...f.env, VISUAL_TIMEOUT_S: '1' }, stdio: 'pipe' }); } catch (e) { status = e.status; stderr = String(e.stderr); }
    assert.equal(status, 124);
    assert.match(stderr, /visual suite stopped after 1 s/);
    assert.ok(f.log().includes(`rm -f ${runName(f.log())}`));
  });

  test('the default time limit is 900 s, far under the jobs\' 30 minute timeout', () => {
    const limit = Number(/VISUAL_TIMEOUT_S:-(\d+)/.exec(fs.readFileSync(script, 'utf8'))?.[1]);
    assert.equal(limit, 900);
  });

  test('the stale sweep matches the RUNNER label, so another checkout\'s leftover on the same runner goes too', () => {
    const f = fake({ stale: 'old1' });
    execFileSync('bash', [script, 'test'], { env: { ...f.env, RUNNER_NAME: 'wb-box-test' } });
    const log = f.log();
    assert.ok(log.includes('ps -aq --filter label=wb-visual-runner=wb-box-test'), log.join('\n'));
    assert.match(log.find((l) => l.startsWith('run ')), /--label wb-visual-runner=wb-box-test /);
    assert.ok(log.includes('rm -f old1'));
  });

  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pidsOf = (marker) => spawnSync('pgrep', ['-f', '--', marker], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);

  test('a SIGKILLed wrapper still gets its container removed, by the detached watchdog', async () => {
    const f = fake({ runSeconds: 60 });
    const child = spawn('bash', [script, 'test'], { env: { ...f.env, VISUAL_TIMEOUT_S: '1', VISUAL_WATCHDOG_GRACE_S: '1' }, stdio: 'ignore' });
    const exited = new Promise((r) => child.on('close', r));
    assert.ok(await wait(() => f.log().some((l) => l.startsWith('run '))), 'the container started');
    const name = runName(f.log());
    assert.ok(!f.log().some((l) => l.startsWith('rm -f wb-visual-')), 'nothing removed yet');
    child.kill('SIGKILL'); // no trap can run
    await exited;
    assert.ok(!f.log().some((l) => l === `rm -f ${name}`), 'the trap did not run: SIGKILL');
    assert.ok(await wait(() => f.log().includes(`rm -f ${name}`), 8000), `the watchdog removed the container: ${f.log().join(' | ')}`);
    assert.deepEqual(pidsOf(`wb-visual-watchdog:${name}`), [], 'the watchdog has finished');
  });

  test('on a normal end the watchdog is stopped (no sleeping process left for the full limit)', async () => {
    const f = fake();
    execFileSync('bash', [script, 'test'], { env: { ...f.env, VISUAL_TIMEOUT_S: '600', VISUAL_WATCHDOG_GRACE_S: '600' } });
    const name = runName(f.log());
    await new Promise((r) => setTimeout(r, 300));
    const left = pidsOf(`wb-visual-watchdog:${name}`).filter(alive);
    assert.deepEqual(left, [], `watchdog still running: ${left}`);
  });
});
