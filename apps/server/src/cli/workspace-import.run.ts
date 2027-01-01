// The body of workspace-import (workspace-import.ts is the entry): --target <database> --in <directory> --slug <slug> --name <name> [--key <key>] [--execute]
// [--allow-active-runs] [--allow-active-export]. Loads a workspace export (see workspace-export) into the target database as ONE transaction with the same ids, and
// leaves the workspace SUSPENDED. Without --execute it is a dry run: the whole import runs, is read back and compared, and is rolled back; nothing stays.
// The connection string, with its credential, comes from the process environment, never an argument. The login must be the owner login (`wb_owner`).
// The export must come from a suspended workspace (refused as `export_not_suspended` otherwise): --allow-active-export imports one that the exporter's
// --allow-active exported anyway, which can hold a data table that changed while it was read. Connectors, syncs, invokers and connections arrive switched
// off (their secrets are not exported). Exit codes: 0 done (or --help); 1 refused or failed (a refusal prints `refused (<code>)` and leaves nothing);
// 2 the arguments or the connection variable are wrong (nothing was read).
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { KMS_KEK_URI } from '../common/secrets/local-key';
import { activateWorkspace, describeOverdue, refreshViews, RESUME_REASON, type ActivateDeps, type ActivateResult } from './workspace-move/activate';
import { MoveError } from './workspace-move/errors';
import { importWorkspace } from './workspace-move/import';

export const URL_VARIABLE = 'WB_IMPORT_DATABASE_URL';
export const SERVER_VARIABLE = 'WB_ACTIVATE_SERVER_URL';
export const USAGE = `usage: workspace-import --target <database> --in <directory> --slug <slug> --name <name> [--key <key>] [--execute] [--allow-active-runs] [--allow-active-export]
       workspace-import drop-staging-accounts --target <database> --workspace <id> --new-owner <user id or email> [--execute]  (see drop-staging-accounts --help)
  The connection string of the target server (the owner login, no database name needed) is read from ${URL_VARIABLE}.
  Without --execute nothing is kept: the import runs, is verified and is rolled back. With it the workspace is committed, suspended.
  --slug and --name are the new workspace's; --key is its data-schema key (the export's own when absent).
  The export must be of a suspended workspace; --allow-active-export takes one made of an active workspace.
  Key names: the workspace's data key must be wrapped by the dev key (local:v1), or by the key SECRETS_KEK names (a gcp-kms:// key URI, as in the server's
  own environment); any other name is refused (unknown_kek). A dev-key source is re-wrapped under the target's key after the import, before activation.
  Each workspace has a database role (wb_ws_<id>) that is server-wide: the same export cannot go into a second database on one server (role_taken).
  Exit codes: 0 done, 1 refused or failed, 2 wrong arguments.
  After the import, in this order:
    workspace-import refresh-views --target <database> --workspace <id>
    workspace-import activate --target <database> --workspace <id> --in <directory> --manifest-sha256 <hash> --accept-overdue <n> [--session-file <file>] [--execute]
  refresh-views queues one report build per live report that has no view (the platform's workers build them once the workspace is resumed; run it again to see
  the builds by status). activate checks the export directory against --manifest-sha256 (the hash of its manifest.json), re-reads the committed data by the
  imported ids, proves each workspace key opens under the target's key (run rewrap-dev-kek first), counts what fires at once on resume (it must equal
  --accept-overdue), then calls the platform's resume route: ${SERVER_VARIABLE} is the server's base URL, --session-file a mode 0400 file with the platform
  administrator's session token (an aal2 token that is not about to expire). Without --execute nothing is queued or resumed: activate does every check and prints the
  command to run. The server must be https (http only on a loopback address). A server that is down or refuses leaves the workspace as the database says (printed).`;


export interface ImportArgs {
  target: string;
  in: string;
  slug: string;
  name: string;
  key?: string;
  execute: boolean;
  allowActiveRuns: boolean;
  allowActiveExport: boolean;
}

const VALUES = ['target', 'in', 'slug', 'name', 'key'] as const;
const FLAGS = { '--execute': 'execute', '--allow-active-runs': 'allowActiveRuns', '--allow-active-export': 'allowActiveExport' } as const;

/** The arguments, or null when they are not exactly the ones the tool takes (a value never starts with `--`). */
export function parseArgs(argv: string[]): ImportArgs | null {
  const got: Partial<Record<(typeof VALUES)[number], string>> = {};
  const flags = { execute: false, allowActiveRuns: false, allowActiveExport: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const flag = FLAGS[a as keyof typeof FLAGS];
    const value = VALUES.find((v) => a === `--${v}`);
    if (flag && !flags[flag]) flags[flag] = true;
    else if (value && got[value] === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) got[value] = argv[++i];
    else return null;
  }
  if (!got.target || !got.in || !got.slug || !got.name) return null;
  return { target: got.target, in: got.in, slug: got.slug, name: got.name, ...(got.key ? { key: got.key } : {}), ...flags };
}

/** The connection string with the database name of `--target`; null when the variable is missing or is not a connection string. */
export function targetUrl(env: Record<string, string | undefined>, database: string): string | null {
  const raw = env[URL_VARIABLE];
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return null;
    u.pathname = `/${encodeURIComponent(database)}`;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * The key-encryption key names an import accepts: the public dev key (`local:v1`, the one source v1 supports; it is re-wrapped under the target's
 * key after the import and before activation) always, and the target's own key (named by `SECRETS_KEK`) when it has one.
 */
export function knownKeks(env: Record<string, string | undefined>): string[] {
  const kek = env.SECRETS_KEK ?? '';
  const m = KMS_KEK_URI.exec(kek);
  return m ? ['local:v1', m[1]!] : ['local:v1'];
}

export interface SubArgs {
  command: 'activate' | 'refresh-views';
  target: string;
  workspace: string;
  in?: string;
  manifestSha256?: string;
  acceptOverdue?: number;
  sessionFile?: string;
  execute: boolean;
}

const SUB_VALUES = { activate: ['target', 'workspace', 'in', 'manifest-sha256', 'accept-overdue', 'session-file'], 'refresh-views': ['target', 'workspace'] } as const;

/** The arguments of `activate` / `refresh-views`, or null when they are not exactly the ones it takes. */
export function parseSubArgs(argv: string[]): SubArgs | null {
  const command = argv[0];
  if (command !== 'activate' && command !== 'refresh-views') return null;
  const allowed: readonly string[] = SUB_VALUES[command];
  const got: Record<string, string> = {};
  let execute = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--execute' && command === 'activate' && !execute) execute = true;
    else if (a.startsWith('--') && allowed.includes(a.slice(2)) && got[a.slice(2)] === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) got[a.slice(2)] = argv[++i]!;
    else return null;
  }
  if (!got.target || !got.workspace) return null;
  if (command === 'refresh-views') return { command, target: got.target, workspace: got.workspace, execute };
  if (!got.in || !got['manifest-sha256'] || got['accept-overdue'] === undefined || !/^\d{1,9}$/.test(got['accept-overdue'])) return null;
  return {
    command,
    target: got.target,
    workspace: got.workspace,
    in: got.in,
    manifestSha256: got['manifest-sha256'],
    acceptOverdue: Number(got['accept-overdue']),
    ...(got['session-file'] ? { sessionFile: got['session-file'] } : {}),
    execute,
  };
}

/** The session token of a platform administrator, from a file only the owner can read (never an argument or the environment). Null names no reason. */
export async function readSessionFile(file: string): Promise<string> {
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new MoveError('session_file', 'the session file cannot be read');
  }
  if ((mode & 0o077) !== 0 || (mode & 0o200) !== 0) throw new MoveError('session_file', 'the session file must be mode 0400 (readable by its owner only)');
  const token = (await readFile(file, 'utf8')).trim();
  if (token === '' || /\s/.test(token)) throw new MoveError('session_file', 'the session file must hold one token');
  return token;
}

/** The server is https, or http on a loopback address only (the token travels to it). */
export function serverUrlOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Before anything is queued: the token is a JWT that has not expired (and will not within two minutes) and was minted at aal2. Only its own claims
 * are read here (the server is the judge of the signature); the message never holds the token.
 */
export function checkToken(token: string, now = Date.now()): void {
  let claims: { exp?: unknown; aal?: unknown };
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown; aal?: unknown };
  } catch {
    throw new MoveError('session_file', 'the session token is not a JWT');
  }
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < now + 120_000) throw new MoveError('session_file', 'the session token has expired or expires within two minutes: sign in again');
  if (claims.aal !== 'aal2') throw new MoveError('session_file', 'the session token is not aal2: sign in with the second factor');
}

/** The resume route as a platform administrator: `POST <server>/v1/platform/workspaces/<id>/resume`. The answer's status, or a refusal that never echoes the token. */
export function resumeThroughRoute(server: string, token: string, fetcher: typeof fetch = fetch): ActivateDeps['resume'] {
  return async (ws) => {
    let res: Response;
    try {
      res = await fetcher(`${server.replace(/\/+$/, '')}/v1/platform/workspaces/${ws}/resume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: RESUME_REASON }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new MoveError('resume_failed', 'the server cannot be reached: the workspace stays suspended');
    }
    if (!res.ok) {
      // the platform's error code is a fixed word; its text is not printed
      const code = await res.json().then((j: { code?: unknown }) => (typeof j.code === 'string' ? j.code.slice(0, 40) : ''), () => '');
      throw new MoveError('resume_failed', `the resume route answered ${res.status}${code ? ` (${code})` : ''}: the workspace stays suspended`);
    }
    const body = (await res.json().catch(() => ({}))) as { status?: unknown };
    return typeof body.status === 'string' ? body.status.slice(0, 20) : 'unknown';
  };
}

/** What `runCli` needs of the server for `activate`: the key check (Nest) is built by the entry, only when the subcommand runs. */
export interface RunDeps {
  checkKeys?: (ws: string) => Promise<{ tried: number; failed: number[] }>;
  fetcher?: typeof fetch;
  /** Called once the database is connected, with a reader of the workspace's status: the entry's TERM handler prints it. */
  onActivating?: (readStatus: () => Promise<string>) => void;
}

const lines = (r: ActivateResult): string[] => [
  `overdue at resume: ${describeOverdue(r.overdue)}`,
  `report builds by status: ${JSON.stringify(r.views.builds)} (run refresh-views again to see them finish)`,
  `${r.status === 'suspended' ? 'dry run, nothing queued or resumed' : `resumed: status ${r.status}`}: workspace ${r.workspaceId}, ${r.tablesChecked} tables / ${r.rowsChecked} rows verified, ${r.keysChecked} keys open`,
];

async function runSub(args: SubArgs, env: Record<string, string | undefined>, deps: RunDeps): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const url = targetUrl(env, args.target);
  if (!url) return { code: 2, out, err: [`${URL_VARIABLE} is not set to a postgres connection string`, USAGE] };
  const client = new Client({ connectionString: url, application_name: `workspace-import-${args.command}`, connectionTimeoutMillis: 15_000 });
  try {
    let resume: ActivateDeps['resume'] | undefined;
    if (args.command === 'activate') {
      const server = env[SERVER_VARIABLE];
      if (args.execute) {
        if (!server || !serverUrlOk(server)) return { code: 2, out, err: [`${SERVER_VARIABLE} is not set to the server's https base URL (http only on a loopback address)`, USAGE] };
        if (!args.sessionFile) return { code: 2, out, err: ['--session-file is required with --execute (a mode 0400 file with a platform administrator\'s session token)', USAGE] };
      }
      // the token is judged before the database is touched, so a stale or aal1 token queues nothing
      if (args.sessionFile) {
        const token = await readSessionFile(args.sessionFile);
        checkToken(token);
        if (args.execute) resume = resumeThroughRoute(server!, token, deps.fetcher);
      }
    }
    await client.connect();
    if (args.command === 'activate') {
      const id = args.workspace.toLowerCase();
      deps.onActivating?.(async () => String((await client.query('select status from public.workspaces where id = $1', [id])).rows[0]?.status ?? 'unknown'));
      if (!args.execute && !args.sessionFile) out.push('session token not checked: no --session-file given (a dry run cannot know a token problem; --execute requires the file and checks it first)');
    }
    if (args.command === 'refresh-views') {
      const r = await refreshViews(client, args.workspace.toLowerCase());
      out.push(`report views: ${r.reports} live reports, ${r.alreadyBuilt} built, ${r.queued} queued now; builds by status ${JSON.stringify(r.builds)}`);
      out.push('the platform workers build the queued views once the workspace is resumed; run this again to see them by status');
      return { code: 0, out, err };
    }
    if (!deps.checkKeys) return { code: 2, out, err: ['the key check is not available in this process'] };
    const r = await activateWorkspace(
      client,
      { workspaceId: args.workspace, dir: args.in!, manifestSha256: args.manifestSha256!, acceptOverdue: args.acceptOverdue!, dryRun: !args.execute, log: (l) => out.push(l) },
      { checkKeys: deps.checkKeys, resume: resume ?? (async () => 'suspended') },
    );
    out.push(...lines(r));
    if (!args.execute) {
      const next = ['workspace-import activate', `--target ${args.target}`, `--workspace ${r.workspaceId}`, `--in ${args.in}`, `--manifest-sha256 ${args.manifestSha256}`, `--accept-overdue ${args.acceptOverdue}`, '--session-file <0400 file>', '--execute'];
      out.push(`nothing queued or resumed; to resume run: ${next.join(' ')}`);
    }
    return { code: 0, out, err };
  } catch (e) {
    if (e instanceof MoveError) err.push(`refused (${e.code}): ${e.message}`);
    else err.push(`failed: ${e instanceof Error ? e.name : 'Error'}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code).slice(0, 32)}` : ''}`);
    return { code: 1, out, err };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The body of the CLI: no process access. `err` never holds the connection string, a token or a row value. */
export async function runCli(argv: string[], env: Record<string, string | undefined>, deps: RunDeps = {}): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  if (argv[0] === 'activate' || argv[0] === 'refresh-views') {
    const sub = parseSubArgs(argv);
    return sub ? runSub(sub, env, deps) : { code: 2, out, err: [USAGE] };
  }
  if (argv[0] === 'drop-staging-accounts') return (await import('./workspace-drop-staging.run')).runDropStagingAccounts(argv.slice(1), env);
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { code: 0, out: [USAGE], err };
  const args = parseArgs(argv);
  if (!args) return { code: 2, out, err: [USAGE] };
  const url = targetUrl(env, args.target);
  if (!url) return { code: 2, out, err: [`${URL_VARIABLE} is not set to a postgres connection string`, USAGE] };
  const client = new Client({ connectionString: url, application_name: 'workspace-import', connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    const r = await importWorkspace(client, {
      dir: args.in,
      slug: args.slug,
      name: args.name,
      key: args.key,
      execute: args.execute,
      allowActiveRuns: args.allowActiveRuns,
      allowActiveExport: args.allowActiveExport,
      knownKeks: knownKeks(env),
      log: (l) => out.push(l),
    });
    const off = Object.entries(r.disabled).map(([t, n]) => `${t}: ${n}`);
    if (off.length > 0) out.push(`switched off (their secrets are not exported; set them up again, then turn them on): ${off.join(', ')}`);
    out.push(`${r.dryRun ? 'dry run, nothing kept: ' : 'imported (suspended): '}workspace ${r.workspaceId}, ${r.tables} tables, ${r.rows} rows, ${r.dataTables} data tables, ${r.dataRows} data rows, people ${r.people.created} created / ${r.people.linked} linked / ${r.people.mapped} mapped, ${r.keyRows} key rows, ${r.seconds} s`);
    if (r.dryRun) out.push('add --execute to keep it');
    return { code: 0, out, err };
  } catch (e) {
    // a refusal carries its own code and fixed text; anything else is reduced to its class and code (a message could echo the connection string)
    if (e instanceof MoveError) err.push(`refused (${e.code}): ${e.message}`);
    else err.push(`failed: ${e instanceof Error ? e.name : 'Error'}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code).slice(0, 32)}` : ''}`);
    return { code: 1, out, err };
  } finally {
    await client.end().catch(() => undefined);
  }
}
