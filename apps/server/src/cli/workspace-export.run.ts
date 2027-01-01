// The body of workspace-export (workspace-export.ts is the entry): --source <database> --workspace <slug> --out <directory> [--allow-active-runs] [--allow-active]
// Writes one workspace of the source database as files (see the workspace export design). The connection string, with its credential, comes from
// the process environment, never an argument; `--source` names the database on that server. Output holds table names and counts only.
// The workspace must be suspended (refused as `workspace_not_suspended` otherwise): a suspended workspace takes no schema change, so the snapshot
// and the data tables cannot drift apart. `--allow-active` exports an active one anyway; a truncate or rewrite that lands during the export is then
// detected only in part (the tool locks each data table and compares it with the snapshot), so use it only when the workspace cannot be suspended.
// Exit codes: 0 exported (or --help); 1 refused or failed (a refusal prints `refused (<code>)`, nothing is left in the directory); 2 the arguments or
// the connection variable are wrong (nothing was read). The login is the owner login (`wb_owner`); it reads the data schemas by `SET ROLE wb_ddl`.
import { Client } from 'pg';
import { MoveError } from './workspace-move/errors';
import { exportWorkspace } from './workspace-move/export';

export const URL_VARIABLE = 'WB_EXPORT_DATABASE_URL';
export const USAGE = `usage: workspace-export --source <database> --workspace <slug> --out <directory> [--allow-active-runs] [--allow-active]
  The connection string of the source server (the owner login, no database name needed) is read from ${URL_VARIABLE}.
  The workspace must be suspended; --allow-active exports an active one, but a schema change during the export is then detected only in part.
  Exit codes: 0 done, 1 refused or failed, 2 wrong arguments.`;

export interface ExportArgs {
  allowActive: boolean;
  source: string;
  workspace: string;
  out: string;
  allowActiveRuns: boolean;
}

/** The arguments, or null when they are not exactly the ones the tool takes (a value never starts with `--`). */
export function parseArgs(argv: string[]): ExportArgs | null {
  const got: Partial<Record<'source' | 'workspace' | 'out', string>> = {};
  let allowActiveRuns = false;
  let allowActive = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--allow-active-runs' && !allowActiveRuns) allowActiveRuns = true;
    else if (a === '--allow-active' && !allowActive) allowActive = true;
    else if ((a === '--source' || a === '--workspace' || a === '--out') && got[a.slice(2) as 'source'] === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) got[a.slice(2) as 'source'] = argv[++i];
    else return null;
  }
  return got.source && got.workspace && got.out ? { source: got.source, workspace: got.workspace, out: got.out, allowActiveRuns, allowActive } : null;
}

/** The connection string with the database name of `--source`; null when the variable is missing or is not a connection string. */
export function sourceUrl(env: Record<string, string | undefined>, database: string): string | null {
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

/** The body of the CLI: no process access. `err` never holds the connection string or a row value. */
export async function runCli(argv: string[], env: Record<string, string | undefined>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { code: 0, out: [USAGE], err };
  const args = parseArgs(argv);
  if (!args) return { code: 2, out, err: [USAGE] };
  const url = sourceUrl(env, args.source);
  if (!url) return { code: 2, out, err: [`${URL_VARIABLE} is not set to a postgres connection string`, USAGE] };
  const client = new Client({ connectionString: url, application_name: 'workspace-export', connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    const m = await exportWorkspace(client, { slug: args.workspace, outDir: args.out, allowActiveRuns: args.allowActiveRuns, allowActive: args.allowActive, log: (l) => out.push(l) });
    out.push(`exported workspace ${m.workspaceId}: ${Object.keys(m.tables).length} tables, ${m.data.tables.length} data tables, ${m.people} people into ${args.out}`);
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
