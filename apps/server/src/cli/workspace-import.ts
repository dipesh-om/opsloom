// `node dist/cli/workspace-import.js --target <database> --in <directory> --slug <slug> --name <name> [--key <key>] [--execute] [--allow-active-runs] [--allow-active-export]`,
// then `... refresh-views --target <database> --workspace <id>` and `... activate --target <database> --workspace <id> --in <directory> --manifest-sha256 <hash> --accept-overdue <n> [--session-file <file>] [--execute]`:
// see workspace-import.run.ts. Only `activate` boots the key store (the same small module graph as rewrap-dev-kek: no workers, no listeners).
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { dekAad, KEK_PROVIDER, type KekProvider } from '../common/secrets/kek-provider';
import { KEY_STORE, type KeyStore } from '../common/secrets/key-store';
import { DbService } from '../db/db.service';
import { RewrapCliModule } from './rewrap-dev-kek.module';
import { runCli, targetUrl, URL_VARIABLE, type RunDeps } from './workspace-import.run';

/** The server's database (DATABASE_URL) is the `--target` one, so the key check reads the keys of the database that is being activated. */
function sameDatabase(env: NodeJS.ProcessEnv, target: string): boolean {
  try {
    const mine = new URL(env.DATABASE_URL ?? '');
    const want = new URL(targetUrl(env, target) ?? '');
    return mine.hostname === want.hostname && (mine.port || '5432') === (want.port || '5432') && mine.pathname === want.pathname;
  } catch {
    return false;
  }
}

async function main(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  if (argv[0] !== 'activate' || argv.includes('--help')) return runCli(argv, process.env);
  const target = argv[argv.indexOf('--target') + 1] ?? '';
  if (!process.env.DATABASE_URL || !sameDatabase(process.env, target)) {
    return { code: 1, out: [], err: [`refused (target_differs): DATABASE_URL (the server's) must name the same server and database as --target; ${URL_VARIABLE} is the owner login`] };
  }
  // a TERM or INT can land after the server resumed the workspace: say what the database says, else that it is unknown
  let readStatus: (() => Promise<string>) | undefined;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      const unknown = 'interrupted: the resume may or may not have happened; read the workspace status before running activate again';
      if (!readStatus) {
        console.error(unknown);
        process.exit(1);
      }
      void Promise.race([readStatus(), new Promise<string>((r) => setTimeout(() => r(''), 5_000))]).then(
        (st) => console.error(st ? `interrupted: the workspace status on the target is now '${st}'${st === 'active' ? ': it WAS resumed, check it before running anything again' : ''}` : unknown),
        () => console.error(unknown),
      ).finally(() => process.exit(1));
    });
  }
  const app = await NestFactory.createApplicationContext(RewrapCliModule, { logger: false });
  try {
    const db = app.get(DbService);
    const store = app.get<KeyStore>(KEY_STORE);
    const kek = app.get<KekProvider>(KEK_PROVIDER);
    const deps: RunDeps = {
      onActivating: (r) => {
        readStatus = r;
      },
      // unwrap and discard: a version the target's key cannot open (a key still wrapped by the dev key, under a KMS key) is a failed version
      checkKeys: (ws) =>
        db.withWorker(ws, `activate:${ws}`, async (tx) => {
          const rows = await store.list(tx, ws);
          const failed: number[] = [];
          for (const k of rows) {
            let dek: Buffer | null = null;
            try {
              dek = await kek.unwrap(k.wrappedDek, dekAad(ws, k.version), k.kekName);
            } catch {
              failed.push(k.version);
            } finally {
              dek?.fill(0);
            }
          }
          return { tried: rows.length, failed };
        }),
    };
    return await runCli(argv, process.env, deps);
  } finally {
    await app.close();
  }
}

main(process.argv.slice(2)).then(
  ({ code, out, err }) => {
    out.forEach((l) => console.log(l));
    err.forEach((l) => console.error(l));
    process.exit(code);
  },
  (e: unknown) => {
    // class name only: a message could echo the connection string or a token
    console.error(`failed: ${e instanceof Error ? e.name : 'Error'}`);
    process.exit(1);
  },
);
