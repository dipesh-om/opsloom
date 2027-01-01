import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { diffPackages, draftOnlyIds, FIELD_ORDER, FILE_SCHEMAS, objectFiles, parseYaml, parsePackage, renderYaml } from '@wb/config-format';
import type { RenameEntry } from '@wb/config-format';
import { ConfigExportDTOSchema } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import { applyPackageChanges, readPackageDir, writePackageDir } from '../fs-package.ts';
import type { Io } from '../io.ts';
import { CliError, clean, table, type Out } from '../output.ts';

const RENAMES = 'workspace/renames.yaml';

const OMIT_PATH: Partial<Record<string, (key: string) => string>> = {
  workflow: (k) => `workflows/${k}`,
  form: (k) => `forms/${k}.yaml`,
  function: (k) => `functions/${k}`,
  rule: (k) => `rules/${k}`,
  report: (k) => `reports/${k}.yaml`,
  inflow: (k) => `inflows/${k}`,
};

const parseRenames = (text: string, what: string): RenameEntry[] => {
  const p = parseYaml(text, RENAMES);
  const r = p.issues.length === 0 ? FILE_SCHEMAS.renames.safeParse(p.value) : null;
  if (!r?.success) throw new CliError(1, `${what} ${RENAMES} is not a valid rename journal`, what === 'the local' ? 'config' : 'protocol');
  return (r.data as { renames: RenameEntry[] }).renames;
};

/**
 * The rename journal is merged, never replaced: the local entries stay in order, and server entries not already there are appended
 * (renames made in the builder are recorded by the platform). With no local journal the server's file is used as sent.
 */
export function mergeRenames(local: string | null, server: string): string {
  if (local === null) return server;
  const mine = parseRenames(local, 'the local');
  const same = (a: RenameEntry, b: RenameEntry): boolean => a.kind === b.kind && a.from === b.from && a.to === b.to;
  const added = parseRenames(server, 'the server\'s').filter((s) => !mine.some((m) => same(m, s)));
  return added.length === 0 ? local : renderYaml({ renames: [...mine, ...added] }, FIELD_ORDER.renames);
}

/**
 * Kinds that own whole files: an object the workspace has and the package lacks can be adopted by writing these (a column, an attribute or a state lives in a
 * shared file and is not adopted). `rows` goes with its table: without the rows file the next plan would remove the table's rows. Keep in step with `ADOPTABLE` of the server's `unmanaged` check.
 */
const ADOPT_KINDS = new Set(['table', 'tableAccess', 'view', 'rows', 'role', 'workflow', 'transition', 'form', 'function', 'rule', 'report', 'connector', 'inflow']);

/**
 * `--adopt`: pull only what the package lacks. The objects found only in the workspace (the ones a plan reports as `unmanaged`) get their files written;
 * nothing local is overwritten or deleted.
 */
function adopt(out: Out, opts: { dir: string; env: string }, serverFiles: Map<string, string>, omitted: { kind: string; key: string; reason: string }[]): void {
  const local = readPackageDir(opts.dir);
  const found = diffPackages(parsePackage(serverFiles).model, parsePackage(local).model, { appliedRenames: new Set(), omitted }).filter((c) => c.op === 'remove' && ADOPT_KINDS.has(c.kind));
  const writes = new Map<string, string>();
  for (const c of found) {
    const match = objectFiles(c.id);
    for (const [path, text] of serverFiles) if (match(path) && !local.has(path)) writes.set(path, text);
  }
  const { written } = applyPackageChanges(opts.dir, writes, []);
  const adopted = found.map((c) => ({ kind: c.kind, key: clean(c.key, 120) }));
  out.result({ command: 'pull', env: opts.env, adopt: true, adopted, written }, [
    `Adopted ${adopted.length} objects from ${opts.env} (${written} files written; nothing local was changed).`,
    ...(adopted.length > 0 ? ['', ...table(['KIND', 'KEY'], adopted.map((a) => [a.kind, a.key]))] : []),
  ]);
}

/**
 * An object with no published version comes as a `status: draft-only` stub. A stub never replaces or deletes local files that are not a stub themselves (the
 * work of a person on a draft the workspace does not hold as published): the stub's files are not written, the local ones are kept and reported.
 * Returns the paths to keep.
 */
function keepLocalOverStubs(out: Out, dir: string, map: Map<string, string>): string[] {
  const stubs = draftOnlyIds(parsePackage(map).model);
  if (stubs.size === 0) return [];
  const local = readPackageDir(dir);
  const localStubs = draftOnlyIds(parsePackage(local).model);
  const keep: string[] = [];
  for (const id of stubs) {
    const match = objectFiles(id);
    const kind = id.slice(0, id.indexOf(':'));
    const key = id.slice(id.indexOf(':') + 1);
    if (localStubs.has(id) || ![...local.keys()].some(match) || !OMIT_PATH[kind]) continue;
    for (const path of [...map.keys()]) if (match(path)) map.delete(path);
    keep.push(OMIT_PATH[kind]!(key));
    out.warn(`${kind} ${clean(key, 120)} has no published version in the workspace: its local files are kept (the stub is not written)`);
  }
  return keep;
}

/** `--adopt` pulls only the objects the package lacks; without it the package is made to match the workspace. */
export async function pull(io: Io, out: Out, opts: { dir: string; env: string; adopt: boolean }): Promise<void> {
  const env = resolveEnv(opts.dir, opts.env);
  const origin = serverOrigin(env);
  const loaded = loadKey(io, opts.env, origin);
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  const client = new ConfigClient(env, loaded.key);
  const body = await client.get<unknown>(`v1/workspaces/${env.workspace}/config/export`);
  const parsed = ConfigExportDTOSchema.safeParse(body);
  if (!parsed.success) throw new CliError(1, 'the server answered with an export this CLI does not understand (is it a newer or older server?)', 'protocol');
  const { files, omitted } = parsed.data;
  const map = new Map(Object.entries(files));
  if (opts.adopt) return adopt(out, opts, map, omitted);
  const serverRenames = map.get(RENAMES);
  if (serverRenames !== undefined) {
    let local: string | null = null;
    try {
      local = readFileSync(join(opts.dir, RENAMES), 'utf8');
    } catch {
      /* none yet */
    }
    map.set(RENAMES, mergeRenames(local, serverRenames));
  }
  // Items the server leaves out have no file in the export; their local files stay (the layout path is known for these kinds, not for `connection`).
  const keep = omitted.flatMap((o) => (OMIT_PATH[o.kind] ? [OMIT_PATH[o.kind]!(o.key)] : []));
  keep.push(...keepLocalOverStubs(out, opts.dir, map));
  const { written, deleted, caseKept, keptOmitted } = writePackageDir(opts.dir, map, keep);
  for (const [local, server] of caseKept) out.warn(`${clean(local, 200)} differs from ${clean(server, 200)} only in case: kept, not deleted (rename or remove it by hand)`);
  const omit = omitted.map((o) => ({ kind: o.kind, key: clean(o.key, 120), reason: o.reason }));
  out.result({ command: 'pull', env: opts.env, files: map.size, written, deleted, omitted: omit, caseKept, keptOmitted }, [
    `Pulled ${map.size} files from ${opts.env}: ${written} written, ${deleted} deleted.`,
    ...(keptOmitted.length > 0 ? ['', 'Kept local files of omitted items:', ...keptOmitted.map((p) => `  ${clean(p, 200)}`)] : []),
    ...(omit.length > 0 ? ['', `Left out of the export (${omit.length}):`, ...table(['KIND', 'KEY', 'REASON'], omit.map((o) => [o.kind, o.key, o.reason]))] : []),
  ]);
}
