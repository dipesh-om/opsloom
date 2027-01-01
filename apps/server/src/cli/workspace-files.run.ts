// The body of workspace-files (workspace-files.ts is the entry): --workspace <id> --list <files.json> (--bucket <name>=<source>:<target> ... | --from <source> --to <target>) [--execute]
// Copies the attachment objects of files.json from the source store to the target store under the same paths (see the workspace export design, "Files").
// Run at cut-over, by a person. A dry run is the default: it reads, checks and counts, and writes nothing; `--execute` is the only way to write. It only
// adds: an object that exists on the target with another checksum is refused (by its position in the list), nothing is overwritten or deleted. After
// the copy it reads the target back and compares count, bytes and sha256 (computed here on both sides). The storage backend and its credentials come
// from the usual storage environment (`STORAGE_BACKEND`: `local` is the default, `gcs` uses Application Default Credentials and `STORAGE_EMULATOR_HOST`),
// never an argument. With `local` (files 0600, folders 0700, owned by the user who runs the tool: run it as the user the platform runs as; symbolic links are refused) the two values of a pair are directories; with `gcs` they are bucket names. Output holds counts and list positions only.
// Exit codes: 0 done (or --help); 1 refused or failed; 2 the arguments are wrong (nothing was read).
import { readFile } from 'node:fs/promises';
import { Storage } from '@google-cloud/storage';
import { isUuid } from '@wb/types';
import { emulatorStorageOptions } from '../common/storage/gcs-storage';
import { STORAGE_BUCKETS } from '../common/storage/storage-common';
import { MoveError } from './workspace-move/errors';
import { gcsFileStore, localDirStore, type FileStore, type GcsBucketLike } from './workspace-move/file-store';
import { moveFiles, type FilesReport } from './workspace-move/files';

export const USAGE = `usage: workspace-files --workspace <id> --list <files.json> --bucket <name>=<source>:<target> [--bucket ...] [--execute]
       workspace-files --workspace <id> --list <files.json> --from <source> --to <target> [--execute]
  <name> is table-files or inflow-imports; --from/--to are the pair of table-files. A dry run is the default; --execute writes.
  The storage backend and its credentials come from the usual storage environment (STORAGE_BACKEND, STORAGE_EMULATOR_HOST), never an argument.
  It only adds objects: an existing object with another checksum is refused, nothing is overwritten or deleted.
  Objects listed but missing on the source are reported by count (the last line) and the rest is still copied.
  With the local backend run it as the user the platform runs as; symbolic links below a root are refused.
  Exit codes: 0 done, 1 refused or failed, 2 wrong arguments.`;

export interface Pair {
  name: string;
  source: string;
  target: string;
}

export interface FilesArgs {
  workspace: string;
  list: string;
  buckets: Pair[];
  execute: boolean;
}

/** The arguments, or null when they are not exactly the ones the tool takes (a value never starts with `--`). */
export function parseArgs(argv: string[]): FilesArgs | null {
  let workspace: string | undefined;
  let list: string | undefined;
  let from: string | undefined;
  let to: string | undefined;
  let execute = false;
  const buckets: Pair[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--execute' && !execute) {
      execute = true;
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) return null;
    if (a === '--workspace' && workspace === undefined) workspace = v;
    else if (a === '--list' && list === undefined) list = v;
    else if (a === '--from' && from === undefined) from = v;
    else if (a === '--to' && to === undefined) to = v;
    else if (a === '--bucket') {
      const m = /^([a-z-]+)=([^:]+):(.+)$/.exec(v);
      if (!m || !(STORAGE_BUCKETS as readonly string[]).includes(m[1]!) || buckets.some((b) => b.name === m[1])) return null;
      buckets.push({ name: m[1]!, source: m[2]!, target: m[3]! });
    } else return null;
    i++;
  }
  if ((from === undefined) !== (to === undefined)) return null;
  if (from !== undefined && to !== undefined) {
    if (buckets.length > 0) return null;
    buckets.push({ name: 'table-files', source: from, target: to });
  }
  if (!workspace || !isUuid(workspace) || !list || buckets.length === 0) return null;
  return { workspace: workspace.toLowerCase(), list, buckets, execute };
}

function storesFor(pair: Pair, env: Record<string, string | undefined>): { source: FileStore; target: FileStore } {
  if (env.STORAGE_BACKEND === 'gcs') {
    const client = new Storage(env.STORAGE_EMULATOR_HOST ? emulatorStorageOptions(env.STORAGE_EMULATOR_HOST) : {});
    const one = (bucket: string): FileStore => gcsFileStore({ [pair.name]: client.bucket(bucket) as unknown as GcsBucketLike });
    return { source: one(pair.source), target: one(pair.target) };
  }
  return { source: localDirStore(pair.source), target: localDirStore(pair.target) };
}

const line = (label: string, t: FilesReport['totals']): string =>
  `${label}: listed ${t.listed}, bytes ${t.bytes}, under prefix ${t.underPrefix}, not in the list ${t.unlistedObjects}, missing on the source ${t.missingObjects}, to add ${t.toAdd}, already there ${t.present}, added ${t.added}, verified ${t.verified}`;

/** The body of the CLI: no process access. `readList` is the file reader (a test passes its own). Output never holds a path, a location or a credential. */
export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  readList: (file: string) => Promise<string> = (f) => readFile(f, 'utf8'),
  makeStores: (pair: Pair, env: Record<string, string | undefined>) => { source: FileStore; target: FileStore } = storesFor,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { code: 0, out: [USAGE], err };
  const args = parseArgs(argv);
  if (!args) return { code: 2, out, err: [USAGE] };
  try {
    let list: unknown;
    try {
      list = JSON.parse(await readList(args.list));
    } catch {
      throw new MoveError('files_list_invalid', 'the list could not be read as json');
    }
    const report = await moveFiles({
      workspaceId: args.workspace,
      list,
      execute: args.execute,
      buckets: args.buckets.map((p) => ({ name: p.name, ...makeStores(p, env) })),
    });
    for (const b of report.buckets) out.push(line(b.bucket, b));
    out.push(line(report.executed ? 'copied' : 'dry run (nothing written)', report.totals));
    const m = report.totals.missingObjects;
    // the spec reports these by count and stops nothing: the last line says so loudly, the exit code stays 0
    if (m > 0) out.push(`WARNING: ${m} listed object${m === 1 ? ' is' : 's are'} MISSING on the source and ${m === 1 ? 'was' : 'were'} not copied`);
    return { code: 0, out, err };
  } catch (e) {
    // a refusal carries its own code and fixed text (counts and positions); anything else is reduced to its class and code
    if (e instanceof MoveError) err.push(`refused (${e.code}): ${e.message}`);
    else err.push(`failed: ${e instanceof Error ? e.name : 'Error'}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code).slice(0, 32)}` : ''}`);
    return { code: 1, out, err };
  }
}
