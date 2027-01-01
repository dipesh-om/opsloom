import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

// The stack start in scripts/ui-audit/ci.sh waited a fixed 180 s per port and gave up under wb-ci load (50-90). It now waits for readiness, fails at
// once when a service's process has exited, and otherwise only stops at one shared ceiling; every failure prints the service's log tail.
const ci = fs.readFileSync(path.join(import.meta.dirname, '../ui-audit/ci.sh'), 'utf8');
const block = ci.slice(ci.indexOf('ports=("$PORT"'), ci.indexOf('# 2a.'));

// No port is picked and bound later (scripts/no-fixed-listener-ports.test.mjs): every listener binds port 0 and the port is read back. A service that is
// "not listening" is port 1 (privileged and unassigned: nothing can bind it, so it is closed for the whole test); a service that starts "late" is a live
// port-0 server that the shell harness swaps in after a few probes (its `sleep` stand-in runs once per failed probe), so nothing waits in real time.
const CLOSED = 1;

/** Runs the real wait block. `server`: 'closed' (never listens), 'up' (listening from the start) or 'late' (closed for its first probes, then listening). */
async function run({ pidLine, budget, server = 'closed', log = 'boot line 1\nboot line 2 FAILED\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-wait-'));
  const up = [];
  const socks = new Set();
  // every server tracks its sockets: close() waits for the probe's connection otherwise, and the unit job then never exits
  const listen = () => new Promise((res) => {
    const sv = net.createServer((c) => { socks.add(c); c.on('close', () => socks.delete(c)); }).listen(0, '127.0.0.1', () => res(sv.address().port));
    sv.unref();
    up.push(sv);
  });
  const live = await Promise.all([listen(), listen(), listen(), listen(), listen()]); // the four other services, and the one under test when it is up or late
  const ports = [server === 'up' ? live[4] : CLOSED, ...live.slice(0, 4)];
  fs.writeFileSync(path.join(dir, 'server.log'), log);
  for (const n of ['server', 'builder', 'ops', 'admin', 'mocks']) fs.writeFileSync(path.join(dir, `${n}.pid`), pidLine(n));
  const swap = server === 'late' ? `probes=$((probes + 1)); if [ "$probes" -ge 3 ]; then port=${live[4]}; fi; ` : '';
  const script = `set -euo pipefail\nprobes=0\nsleep() { ${swap}command sleep 0.05; }\nrun=${dir}\nPORT=${ports[0]}; BUILDER_PORT=${ports[1]}; OPS_PORT=${ports[2]}; admin_port=${ports[3]}; MOCKS_PORT=${ports[4]}\n${block}\necho ready`;
  const child = spawn('bash', ['-c', script], { env: { ...process.env, START_BUDGET_S: String(budget) } });
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => child.on('close', r));
  for (const c of socks) c.destroy();
  for (const sv of up) sv.close();
  fs.rmSync(dir, { recursive: true });
  return { code, out, err };
}

describe('[platform] ui-audit/ci.sh waits for readiness', () => {
  test('the old fixed 180 s wait is gone', () => assert.doesNotMatch(ci, /seq 1 90/));

  test('the ceiling DEFAULT is 900 s (the tests pass their own budget, so read the default)', () => {
    assert.equal(Number(/START_BUDGET_S:-(\d+)/.exec(block)?.[1]), 900);
    assert.match(block, /still not listening after \$\{START_BUDGET_S:-900\} s/);
  });

  test('services that are already up pass at once, with no wait', async () => {
    const r = await run({ pidLine: () => `${process.pid}\n`, budget: 30, server: 'up' });
    assert.equal(r.code, 0, r.err);
  });

  test('a secret-looking line in the log tail is redacted, the rest is kept', async () => {
    const r = await run({ pidLine: () => `${process.pid}\n`, budget: 2, log: 'ok line\nDATABASE_URL=postgres://wb:s3cr3tpw@127.0.0.1:5432/db\nsent Bearer xyz.123 to api\nDATABASE_PASSWORD=hunter2\nAuthorization: Bearer abc.def\nSTRIPE_SECRET_KEY: sk_live_x\nlast line\n' });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.err, /hunter2|abc\.def|sk_live_x|s3cr3tpw|xyz\.123/);
    assert.match(r.err, /ok line/);
    assert.match(r.err, /last line/);
    assert.match(r.err, /PASSWORD=\*\*\*/);
  });

  test('a service that starts late is waited for', async () => {
    const r = await run({ pidLine: () => `${process.pid}\n`, budget: 30, server: 'late' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ready/);
  });

  test('a service whose process exited fails at once, naming it and printing its log tail', async () => {
    const gone = spawnSync('true'); // a pid that no longer exists
    const r = await run({ pidLine: (n) => (n === 'server' ? `${gone.pid}\n` : `${process.pid}\n`), budget: 600 });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.err, /still not listening/, 'failed on the exit, not on the ceiling'); // no wall-time assert: the reason proves it
    assert.match(r.err, /nothing is listening on \d+ \(server\): its process \(pid \d+\) exited/);
    assert.match(r.err, /boot line 2 FAILED/);
  });

  test('a service that died of EMFILE is named as such, with the limits', async () => {
    const gone = spawnSync('true');
    const r = await run({ pidLine: (n) => (n === 'server' ? `${gone.pid}\n` : `${process.pid}\n`), budget: 600, log: 'FATAL: An unexpected Turbopack error occurred\nTurbopackInternalError: Too many open files (os error 24)\n' });
    assert.equal(r.code, 1);
    assert.match(r.err, /its process \(pid \d+\) exited with EMFILE \(Too many open files\): the open-file limit is too low \(now soft \S+, hard \S+\)/);
  });

  test('a live service that never listens stops at the ceiling with the same evidence', async () => {
    const r = await run({ pidLine: () => `${process.pid}\n`, budget: 3 });
    assert.equal(r.code, 1);
    assert.match(r.err, /\(server\): still not listening after 3 s/);
    assert.match(r.err, /boot line 2 FAILED/);
  });
});

describe('[platform] a hung e2e shard is stopped by Playwright, naming the running test', () => {
  const root = path.join(import.meta.dirname, '../..');
  test('the config reads E2E_GLOBAL_TIMEOUT_MS and the e2e-core step sets it below the job timeout', () => {
    assert.match(fs.readFileSync(path.join(root, 'scripts/e2e/playwright.config.ts'), 'utf8'), /globalTimeout: Number\(process\.env\.E2E_GLOBAL_TIMEOUT_MS\) \|\| 0/);
    const wf = fs.readFileSync(path.join(root, '.github/workflows/platform-tests.yml'), 'utf8');
    const job = wf.slice(wf.indexOf('  e2e-core:'));
    const limit = Number(/export E2E_GLOBAL_TIMEOUT_MS=(\d+)/.exec(job)?.[1]);
    const jobMin = Number(/timeout-minutes: (\d+)/.exec(job)?.[1]);
    assert.ok(limit > 0, 'set on the e2e-core step');
    assert.ok(limit / 60_000 + 15 < jobMin, 'the run limit plus the 15 min start ceiling fits inside the job timeout, so the job never dies first');
  });
});

// Next/Turbopack dev servers died with "Too many open files (os error 24)" on the runners (wb#841 run 45689518557): the soft limit is raised before any app starts.
describe('[platform] ui-audit/ci.sh raises the open-file limit before starting the apps', () => {
  const head = ci.slice(ci.indexOf('nofile_hard='), ci.indexOf('# 2. the server'));
  test('it raises the soft limit to the hard one, prints both, and does so before the first service starts', () => {
    assert.ok(ci.indexOf('nofile_hard=') > 0 && ci.indexOf('nofile_hard=') < ci.indexOf('npx nest start'));
    assert.match(head, /ulimit -Sn "\$nofile_hard"/);
    assert.match(head, /open-file limit: soft \$\(ulimit -Sn\), hard \$nofile_hard/);
    assert.match(head, /::warning::hard open-file limit/);
  });

  test('run for real, the soft limit equals the hard limit afterwards', () => {
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nulimit -Sn 256\n${head}\nulimit -Sn`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const hard = spawnSync('bash', ['-c', 'ulimit -Hn'], { encoding: 'utf8' }).stdout.trim();
    assert.match(r.stdout, new RegExp(`open-file limit: soft ${hard}, hard ${hard}`));
  });
});

// An open port is not an answering API: wb#841's page-audit ran `curl -sf .../v1/openapi.json` 8 s after the stack came up and got exit 1.
const api = ci.slice(ci.indexOf('# 2a.'), ci.indexOf('# 2b.'));

/** Runs the real 2a block against a local server that answers `status` after `failFirst` requests (status 0 = never 200). */
async function runApi({ failFirst, budget }) {
  let n = 0;
  const sv = http.createServer((_q, res) => { n += 1; res.statusCode = failFirst >= 0 && n > failFirst ? 200 : 503; res.end('{}'); }).listen(0, '127.0.0.1');
  await new Promise((r) => sv.once('listening', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-wait-'));
  fs.writeFileSync(path.join(dir, 'server.log'), 'nest booting\nDATABASE_PASSWORD=hunter2\n');
  const script = `set -euo pipefail\nsleep() { command sleep 0.05; }\nrun=${dir}\nplatform=http://127.0.0.1:${sv.address().port}\nstart_deadline=$((SECONDS + ${budget}))\n${api}\necho ready`;
  const child = spawn('bash', ['-c', script], { env: { ...process.env, START_BUDGET_S: String(budget) } });
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => child.on('close', r));
  sv.closeAllConnections(); sv.close();
  fs.rmSync(dir, { recursive: true });
  return { code, out, err, requests: n };
}

describe('[platform] ui-audit/ci.sh waits for the OpenAPI document before docs:openapi', () => {
  test('the wait sits after the port wait and before the docs:openapi fetch', () => {
    assert.ok(ci.indexOf('# 2a.') > 0 && ci.indexOf('# 2a.') < ci.indexOf('npm run docs:openapi'));
    assert.ok(ci.indexOf('# 2a.') > ci.indexOf('still not listening after'));
  });

  test('an API that answers 503 first and 200 later is waited for', async () => {
    const r = await runApi({ failFirst: 3, budget: 30 });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ready/);
    assert.equal(r.requests, 4);
  });

  test('an API that never answers 200 stops at the ceiling, with the last status and a redacted log tail', async () => {
    const r = await runApi({ failFirst: -1, budget: 1 });
    assert.equal(r.code, 1);
    assert.match(r.err, /still does not answer 200 after 1 s \(last status: 503\)/);
    assert.match(r.err, /nest booting/);
    assert.doesNotMatch(r.err, /hunter2/);
  });
});
