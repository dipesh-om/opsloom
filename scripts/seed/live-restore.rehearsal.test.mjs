// Timed rehearsal of the live restore (CLEAN2 Task 4), GATED by LIVE_REHEARSAL_URL: the superuser-ish URL of a SCRATCH Postgres 17 (a non-superuser
// CREATEROLE login standing in for Cloud SQL's `postgres`, ending in /<application database>, e.g. workflow_builder). Never QA, prod or live:
// `live-restore.mjs --rehearsal` refuses any host listed in the env file named by LIVE_ENV_FILE, and copies the files to a local directory.
//
//   LIVE_REHEARSAL_URL=postgresql://postgres:<pw>@127.0.0.1:<port>/workflow_builder LIVE_REHEARSAL_SHA=<40 hex> LIVE_RESTORE_DUMP_DIR=~/seed-cache/release \
//   LIVE_ENV_FILE=<env file listing the live hosts> LIVE_RESTORE_SERVER_ENV_FILE=<server env file pointing at the scratch> LIVE_RESTORE_CONFIRM_NONSEED=<sha8>:0 \
//   SEED_DEMO_PASSWORD_FILE=<mode 0400 file> W1_FIRST_USER_EMAIL=<admin@example.test> LIVE_PLATFORM_URL=http://127.0.0.1:<api> LIVE_BUILDER_URL=http://127.0.0.1:<builder> \
//   LIVE_MOCKS_URL=... LIVE_OPS_URL=... LIVE_SMOKE_DEMO_EMAIL=<a demo account> STORAGE_LOCAL_DIR=<scratch dir> LIVE_RESTORE_SERVER_STOPPED=yes \
//   node --test scripts/seed/live-restore.rehearsal.test.mjs
// The server is started from apps/server/dist with the server env file as its environment (build it first: npm run build -w apps/server).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseDotenv } from '../lib/live-restore.mjs';
import { runSmoke } from './live-restore.mjs';

const url = process.env.LIVE_REHEARSAL_URL;
const BUDGET_SECONDS = 15 * 60;

async function waitReady(base, limitMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < limitMs) {
    try {
      if ((await fetch(`${base}/health/ready`)).ok) return (Date.now() - t0) / 1000;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('/health/ready did not answer in time');
}

describe('[platform] live restore rehearsal (gated)', { skip: url ? false : 'set LIVE_REHEARSAL_URL to a scratch Postgres 17 (non-superuser CREATEROLE login)' }, () => {
  test('restore of the release dump finishes in 15 minutes or less including server start', async () => {
    const sha = process.env.LIVE_REHEARSAL_SHA;
    assert.match(sha ?? '', /^[0-9a-f]{40}$/, 'set LIVE_REHEARSAL_SHA');
    const env = { ...process.env, DB_SUPERUSER_URL: url };
    const r = spawnSync(process.execPath, ['scripts/seed/live-restore.mjs', sha, '--rehearsal'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const result = JSON.parse(fs.readFileSync(path.join(process.env.LIVE_RESTORE_DUMP_DIR, sha, 'restore.json'), 'utf8'));
    assert.equal(result.ok, true);

    // the built server against the scratch database, with the server env file as its environment
    const serverEnv = parseDotenv(fs.readFileSync(process.env.LIVE_RESTORE_SERVER_ENV_FILE, 'utf8'));
    const server = spawn(process.execPath, ['dist/main.js'], { cwd: path.resolve('apps/server'), env: { PATH: process.env.PATH, ...serverEnv }, stdio: 'ignore' });
    let startSeconds;
    try {
      startSeconds = await waitReady(process.env.LIVE_PLATFORM_URL, 120_000);
    } finally {
      // the server is stopped by the test on its way out: only the child this test started
      server.once('exit', () => {});
      const smoked = await (async () => {
        try {
          await runSmoke(sha, env);
          return [];
        } catch (e) {
          return [e.message];
        }
      })();
      server.kill('SIGTERM');
      console.log(`rehearsal: restore ${result.seconds} s, server start ${startSeconds ?? 'n/a'} s, steps ${JSON.stringify(result.steps)}`);
      assert.deepEqual(smoked, []);
    }
    assert.ok(result.seconds + startSeconds <= BUDGET_SECONDS, `restore ${result.seconds} s + start ${startSeconds} s is over ${BUDGET_SECONDS} s`);
  });
});
