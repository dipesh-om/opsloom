import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { StatusDTOSchema, type StatusDTO } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import type { Io } from '../io.ts';
import { CliError, clean, table, type ExitCode, type Out } from '../output.ts';

/** The environments of `environments/*.yaml`, by name. */
function environments(dir: string): string[] {
  try {
    return readdirSync(join(dir, 'environments')).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -'.yaml'.length)).sort();
  } catch {
    throw new CliError(1, 'cannot read the environments/ directory: run wb init, or pass --dir', 'config');
  }
}

/**
 * `wb status`: one line per environment (or the one named by --env): the last deployed commit, the lock mode and the number of objects edited outside a
 * deploy. Exit 3 when any environment has drift (spec section 8); object ids are listed under each drifted environment, never a value.
 */
export async function status(io: Io, out: Out, opts: { dir: string; env?: string }): Promise<ExitCode> {
  const names = opts.env === undefined ? environments(opts.dir) : [opts.env];
  if (names.length === 0) throw new CliError(1, 'no environment files in environments/: run wb init', 'config');
  const rows: { env: string; commit: string | null; mode: StatusDTO['mode']; unlockedUntil: string | null; drift: string[] }[] = [];
  for (const name of names) {
    const env = resolveEnv(opts.dir, name);
    const loaded = loadKey(io, name, serverOrigin(env));
    out.guard(loaded.key);
    if (loaded.warning) out.warn(loaded.warning);
    const parsed = StatusDTOSchema.safeParse(await new ConfigClient(env, loaded.key).get<unknown>(`v1/workspaces/${env.workspace}/config/status`));
    if (!parsed.success) throw new CliError(1, 'the server answered with a status this CLI does not understand (is it a newer or older server?)', 'protocol');
    const s = parsed.data;
    rows.push({ env: name, commit: s.lastDeployment?.commit ?? null, mode: s.mode, unlockedUntil: s.unlockedUntil, drift: s.drift.map((d) => clean(d.objectId, 120)) });
  }
  const drifted = rows.some((r) => r.drift.length > 0);
  const human = table(['ENV', 'COMMIT', 'MODE', 'DRIFT'], rows.map((r) => [clean(r.env, 40), r.commit === null ? '-' : clean(r.commit, 40), r.unlockedUntil ? `${r.mode} (unlocked until ${clean(r.unlockedUntil, 40)})` : r.mode, String(r.drift.length)]));
  for (const r of rows) for (const id of r.drift) human.push(`drift  ${r.env}  ${id}`);
  out.result({ command: 'status', drift: drifted, environments: rows }, human);
  return drifted ? 3 : 0;
}
