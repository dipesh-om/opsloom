#!/usr/bin/env node
// T1 Sample Ops seed entry (`npm run db:seed:sample-ops`; cleanup-2 plan, Task 8). Loads the identity rows with the superuser URL, applies
// examples/sample-ops with `wb plan` / approval / `wb apply`, adds what the format cannot hold (extras), then loads the generated rows
// over /v1 with live runs and writes `settings.sampleOpsSeed = 'complete'` last. Needs the server and the mocks running; local only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { apiAs, loadSeedEnv, parseEnvFile, signInToken } from './lib/api.mjs';
import { applyPackage } from './sample-ops/apply.mjs';
import { applyExtras } from './sample-ops/extras.mjs';
import { SAMPLE_OPS } from './sample-ops/ids.mjs';
import { USERS, assertLoopbackDatabase, identitySql } from './sample-ops/identity.mjs';
import { loadRowsViaApi } from './sample-ops/load-api.mjs';
import { loadRowsViaImport } from './sample-ops/load-t2.mjs';
import { generateRows } from './sample-ops/rows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PASSWORD = 'password123';
const userOf = (role) => USERS.find((u) => u.role === role);

/**
 * @param {{tier: 't1'|'t2', loadIdentity: (sql: string) => Promise<void>, apiFor: (email: string) => Promise<any>, tokenFor: (email: string) => Promise<string>,
 *   server: string, log?: (s: string) => void, apply?: Function, extras?: Function, load?: Function, loadT2?: Function, sql?: Function}} o
 *   `sql` (t2 only) runs a read-only query with the superuser URL; t2 loads through the migration import path instead of /v1 rows.
 * @returns {Promise<{rows: number, runs: number}>}
 */
export async function runSampleOps({ tier, mocksUrl, loadIdentity, apiFor, tokenFor, server, log = (s) => console.log(s), apply = applyPackage, extras = applyExtras, load = loadRowsViaApi, loadT2 = loadRowsViaImport, sql }) {
  if (tier !== 't1' && tier !== 't2') throw new Error(`sample-ops: tier must be t1 or t2, got ${tier}`);
  const t0 = Date.now();
  const ws = SAMPLE_OPS.id;
  await loadIdentity(identitySql());
  log('identity rows loaded');
  const owner = await apiFor(userOf('owner').email);
  const settings = (await owner.get(`/v1/workspaces/${ws}`)).settings ?? {};
  if (settings.sampleOpsSeed === 'complete') {
    log('sample-ops seed already complete');
    return { rows: 0, runs: 0 };
  }

  // the server merges settings key by key, so only the marker is sent (never the stored config policy, which has its own route)
  const patchSettings = (extra) => owner.patch(`/v1/workspaces/${ws}`, { settings: extra });
  if (settings.sampleOpsApplied) log('package already applied, loading rows');
  else {
    // the plan names the environment the workspace is: set by a person (a session, never a key); `local` is the package's own environment file
    await owner.put(`/v1/workspaces/${ws}/config/policy`, { environment: 'local' });
    await patchSettings({ timezone: 'UTC' }); // for the apply only: see useUtcTimezone in sample-ops/apply.mjs
    const { planId, deploymentId } = await apply({ dir: path.join(root, 'examples/sample-ops'), server, ws, mocksUrl, ownerToken: () => tokenFor(userOf('owner').email), approverToken: () => tokenFor(userOf('approver').email) }); // providers: a 15-minute token is renewed on a 401 (#965)
    log(`package applied (plan ${planId}, deployment ${deploymentId})`);
    await patchSettings({ timezone: 'Asia/Kolkata' }); // the package's own timezone (examples/sample-ops/workspace/settings.yaml), restored now the rules are in
    // a re-run after a failed row load must not re-plan the package (its first pass holds columns back, a second apply would propose removing them)
    await patchSettings({ sampleOpsApplied: true });
  }

  for (const u of USERS.filter((x) => x.region)) await owner.patch(`/v1/workspaces/${ws}/members/${u.id}`, { attributes: { region: u.region } });
  await extras(owner, { ws });
  const res =
    tier === 't2'
      ? await loadT2(owner, { ws, server, apiFor, sql, log })
      : await load(owner, generateRows({ scale: 't1' }), { ws, liveRuns: true, technicianMember: userOf('technician').id, apiFor: (role) => apiFor(userOf(role).email), log });
  log(`rows loaded: ${res.rows} rows, ${res.runs} runs`);

  // last: a half-finished seed is never marked complete
  await patchSettings({ sampleOpsSeed: 'complete' });
  log(`${tier.toUpperCase()} sample-ops seed complete in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const stackEnv = path.join(root, '.env.stack');
  if (fs.existsSync(stackEnv)) for (const [k, v] of Object.entries(parseEnvFile(fs.readFileSync(stackEnv, 'utf8')))) process.env[k] ??= v;
  const env = loadSeedEnv();
  const tierArg = process.argv.indexOf('--tier');
  const tier = tierArg > 0 ? process.argv[tierArg + 1] : 't1';
  const url = process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT;
  const fail = (m) => {
    console.error(m);
    process.exit(1);
  };
  if (!url) fail('db:seed:sample-ops needs DATABASE_URL_DIRECT (the superuser URL of the stack, from .env.stack)');
  try {
    assertLoopbackDatabase(url);
    assertLoopbackDatabase(env.PLATFORM_URL ?? `http://127.0.0.1:${env.PORT}`);
  } catch (e) {
    fail(`db:seed:sample-ops refuses to run: ${e.message}`);
  }
  const withClient = async (fn) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  };
  const server = (env.PLATFORM_URL ?? `http://127.0.0.1:${env.PORT}`).replace(/\/$/, '');
  runSampleOps({
    tier,
    server,
    mocksUrl: env.MOCKS_URL,
    loadIdentity: async (text) => (await withClient((c) => c.query(text))) && undefined,
    sql: async (text, params) => (await withClient((c) => c.query(text, params))).rows,
    apiFor: (email) => apiAs('owner', { email, password: PASSWORD }),
    tokenFor: (email) => signInToken('owner', { email, password: PASSWORD }),
  }).then(
    () => process.exit(0),
    (e) => fail(e instanceof Error ? e.message : String(e)),
  );
}
