// The body of `workspace-import drop-staging-accounts --target <database> --workspace <id> --new-owner <user-id-or-email> [--execute]` (see
// workspace-move/drop-staging.ts for what it removes and refuses). The connection string, with its credential, comes from WB_IMPORT_DATABASE_URL (the owner
// login), never an argument; the deployment role from WB_DEPLOYMENT_ROLE (must be `staging`). Without --execute it is a dry run: everything runs, is counted and
// is rolled back. Output is counts and ids only. Exit codes: 0 done, dry run done, or nothing to drop (a rerun); 1 refused by a guard (not staging, wrong login,
// workspace missing or not suspended); 2 the arguments or the connection variable are wrong (nothing was read); 3 a staging account is not staging-only
// (member elsewhere, platform member, assigned rows, mapped person); 4 --new-owner refused; 5 failed (a database error or timeout: nothing was changed).
import { Client } from 'pg';
import { DropError, dropStagingAccounts, type DropCode } from './workspace-move/drop-staging';

const URL_VARIABLE = 'WB_IMPORT_DATABASE_URL';
export const DROP_USAGE = `usage: workspace-import drop-staging-accounts --target <database> --workspace <id> --new-owner <user id or email> [--execute]
  Removes the staging-only accounts (staging-owner@example.test, staging-approver@example.test) from one SUSPENDED workspace of a staging deployment: run it after
  the restore and before activate. --new-owner (a platform member) becomes the workspace's owner. Without --execute nothing is kept (a dry run with the same counts).
  Reads ${URL_VARIABLE} (the owner login, no database name needed) and WB_DEPLOYMENT_ROLE (must be staging).
  Exit codes: 0 done / nothing to drop, 1 refused (not staging, wrong login, workspace missing or not suspended), 2 wrong arguments, 3 an account is not staging-only,
  4 --new-owner refused, 5 failed (nothing changed).`;

export interface DropArgs {
  target: string;
  workspace: string;
  newOwner: string;
  execute: boolean;
}

/** The arguments, or null when they are not exactly the ones the tool takes (a value never starts with `--`). */
export function parseDropArgs(argv: string[]): DropArgs | null {
  const got: Record<string, string> = {};
  let execute = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--execute' && !execute) execute = true;
    else if ((a === '--target' || a === '--workspace' || a === '--new-owner') && got[a] === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) got[a] = argv[++i]!;
    else return null;
  }
  if (!got['--target'] || !got['--workspace'] || !got['--new-owner']) return null;
  return { target: got['--target'], workspace: got['--workspace'], newOwner: got['--new-owner'], execute };
}

function urlFor(env: Record<string, string | undefined>, database: string): string | null {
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

const CODE_TO_EXIT: Record<DropCode, number> = {
  not_staging: 1,
  login_lacks_right: 1,
  workspace_not_found: 1,
  workspace_state: 1,
  bad_arguments: 2,
  member_elsewhere: 3,
  platform_member: 3,
  assigned_rows: 3,
  mapped_people: 3,
  new_owner_refused: 4,
};

/** The body: no process access. `err` never holds the connection string, an address or a row value. */
export async function runDropStagingAccounts(argv: string[], env: Record<string, string | undefined>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { code: 0, out: [DROP_USAGE], err };
  const args = parseDropArgs(argv);
  if (!args) return { code: 2, out, err: [DROP_USAGE] };
  const url = urlFor(env, args.target);
  if (!url) return { code: 2, out, err: [`${URL_VARIABLE} is not set to a postgres connection string`, DROP_USAGE] };
  const client = new Client({ connectionString: url, application_name: 'workspace-drop-staging-accounts', connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    const r = await dropStagingAccounts(client, { workspaceId: args.workspace, newOwner: args.newOwner, execute: args.execute, deploymentRole: env.WB_DEPLOYMENT_ROLE });
    if (r.userIds.length === 0) {
      out.push(`nothing to drop: workspace ${r.workspaceId} has no staging-only account (a rerun is safe)`);
      return { code: 0, out, err };
    }
    const c = r.counts;
    out.push(`staging accounts: ${c.users} (ids ${r.userIds.join(', ')})`);
    out.push(
      `${r.dryRun ? 'would remove' : 'removed'}: ${c.memberships} memberships, ${c.preferences} notification preferences, ${c.followers} followers, ${c.tableState} table states, ` +
        `${c.idempotency} idempotency keys, ${c.integrationRate} integration counters; revoked ${c.apiKeysRevoked} API keys made by these accounts (they stop working: do not use one afterwards); owner moved to ${r.newOwnerId}: ${c.ownerMoved === 1 ? 'yes' : 'not needed'}`,
    );
    out.push(`kept as history (an id no account answers to now): ${c.auditRowsKept} audit rows`);
    out.push(r.dryRun ? `dry run, nothing kept: workspace ${r.workspaceId}; add --execute to remove them` : `done: workspace ${r.workspaceId}`);
    return { code: 0, out, err };
  } catch (e) {
    if (e instanceof DropError) {
      err.push(`refused (${e.code}): ${e.message}`);
      return { code: CODE_TO_EXIT[e.code], out, err };
    }
    // anything else is reduced to its class and code (a message could echo the connection string)
    err.push(`failed: ${e instanceof Error ? e.name : 'Error'}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code).slice(0, 32)}` : ''}`);
    return { code: 5, out, err };
  } finally {
    await client.end().catch(() => undefined);
  }
}
