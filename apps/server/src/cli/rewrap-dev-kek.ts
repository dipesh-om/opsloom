import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { Client } from 'pg';
import { DbService } from '../db/db.service';
import { KEK_PROVIDER, type KekProvider } from '../common/secrets/kek-provider';
import { KEY_STORE, type KeyStore } from '../common/secrets/key-store';
import { RewrapCliModule } from './rewrap-dev-kek.module';
import { runCli, USAGE } from './rewrap-dev-kek.run';

/**
 * `node dist/cli/rewrap-dev-kek.js [--dry-run]`: after restoring a dump built on a dev box, re-wraps every DEK that the
 * public dev KEK wrapped under this deployment's KEK (SECRETS_KEK of the server's env). Refuses when that KEK is the dev key.
 * It boots `RewrapCliModule` only (no workers, schedulers, relay or listeners; see that file).
 * With `--workspaces id,id` (or `-` for stdin) the ids come from the caller and no owner credential is needed. Otherwise the workspaces holding a DEK are listed over REWRAP_DATABASE_URL, or else DATABASE_URL_DIRECT, which is the database
 * OWNER's credential: use it only on the host doing the restore. No tenant-checked query lists them across workspaces.
 * Prints counts and failed workspace ids/versions only, never key material. Exit 0 ok, 1 any failed or refused, 2 usage.
 */
async function listKeyedWorkspaces(url: string): Promise<string[]> {
  const c = new Client({ connectionString: url, application_name: 'wb-rewrap-dev-kek', connectionTimeoutMillis: 10_000 });
  try {
    await c.connect();
    const r = await c.query<{ id: string }>('select distinct workspace_id::text as id from private.workspace_keys order by 1');
    return r.rows.map((x) => x.id);
  } finally {
    await c.end().catch(() => undefined); // also when connect threw
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  // the live restore passes the server env as the process env (never a file in the cwd) and the workspace ids with --workspaces
  if (!process.env.SECRETS_KEK && existsSync('.env')) process.loadEnvFile('.env');
  const supplied = args.includes('--workspaces');
  const listUrl = process.env.REWRAP_DATABASE_URL ?? process.env.DATABASE_URL_DIRECT;
  if (!supplied && !listUrl) {
    console.error('--workspaces <ids> (or REWRAP_DATABASE_URL / DATABASE_URL_DIRECT, an owner credential) is required to know the workspaces that hold a DEK');
    return 1;
  }
  // logger off: Nest would print stacks of a failed bootstrap
  const app = await NestFactory.createApplicationContext(RewrapCliModule, { logger: false });
  try {
    const r = await runCli(args, {
      listWorkspaces: !supplied && listUrl ? () => listKeyedWorkspaces(listUrl) : undefined,
      readStdin: async () => {
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        return Buffer.concat(chunks).toString('utf8');
      },
      db: app.get(DbService),
      store: app.get<KeyStore>(KEY_STORE),
      target: app.get<KekProvider>(KEK_PROVIDER),
    });
    for (const l of r.out) console.log(l);
    for (const l of r.err) console.error(l);
    return r.code;
  } finally {
    await app.close();
  }
}

// A database that never answers must not hang a provisioning run
setTimeout(() => {
  console.error('timed out');
  process.exit(1);
}, 300_000).unref();

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    // class name only: a message could echo a URL or an env value
    console.error(`failed: ${e instanceof Error ? e.name : 'Error'}`);
    process.exit(1);
  },
);
