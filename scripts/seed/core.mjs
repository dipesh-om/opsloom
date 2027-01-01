#!/usr/bin/env node
// T1 core seed entry (`npm run db:seed:core`; seed tiers spec §4, Task 8). Loads the identity rows (scripts/seed/core/identity.mjs) with
// the superuser URL, then runs `seedCore` over /v1 as the core owner. Needs the server (and the mocks, for the connector) running.
// Meant for a stack that is about to become the T1 snapshot (`node scripts/snapshot.mjs build t1`) or an empty local stack; idempotent.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { apiAs, loadSeedEnv, parseEnvFile } from './lib/api.mjs';
import { seedCore } from './core/index.mjs';
import { identitySql } from './core/identity.mjs';
import { CORE, USERS } from './core/data.mjs';
import { seedGlobex } from './lib/globex.mjs';

/** The owner of the outsider workspace Globex (db/seed.dev.sql, every tier): the tenant-isolation specs read its tickets table. */
export const OUTSIDER_EMAIL = 'zed@example.com';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * @param {{loadIdentity: (sql: string) => Promise<void>; apiFor: (email: string) => Promise<any>; log?: (s: string) => void; seed?: typeof seedCore; outsider?: typeof seedGlobex}} o
 */
export async function runCore({ loadIdentity, apiFor, log = (s) => console.log(s), seed = seedCore, outsider = seedGlobex }) {
  const t0 = Date.now();
  await loadIdentity(identitySql());
  log('identity rows loaded');
  const owner = USERS.find((u) => u.role === 'owner');
  const api = await apiFor(owner.email);
  const ids = await seed(api, { ws: CORE.id, log });
  await outsider({ ids, as: () => apiFor(OUTSIDER_EMAIL) });
  log('outsider workspace tickets seeded');
  log(`T1 core seed complete in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return ids;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // the stack's own variables (.env.stack) fill what the shell does not set; nothing is printed
  const stackEnv = path.join(root, '.env.stack');
  if (fs.existsSync(stackEnv)) for (const [k, v] of Object.entries(parseEnvFile(fs.readFileSync(stackEnv, 'utf8')))) process.env[k] ??= v;
  loadSeedEnv();
  const url = process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT;
  if (!url) {
    console.error('db:seed:core needs DATABASE_URL_DIRECT (the superuser URL of the stack, from .env.stack)');
    process.exit(1);
  }
  // the identity rows carry a known dev password: only ever into a local database
  const host = (u) => {
    try {
      return new URL(u).hostname;
    } catch {
      return '';
    }
  };
  for (const [what, u] of [['the database', url], ['PLATFORM_URL', process.env.PLATFORM_URL]]) {
    if (u && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host(u))) {
      console.error(`db:seed:core refuses to run: ${what} is not local (${host(u) || 'unparsable'})`);
      process.exit(1);
    }
  }
  runCore({
    loadIdentity: async (sql) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query(sql);
      } finally {
        await client.end();
      }
    },
    apiFor: (email) => apiAs('owner', { email, password: 'password123' }),
  }).then(
    () => process.exit(0),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
