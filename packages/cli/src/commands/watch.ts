import { DeploymentDTOSchema, WatchDTOSchema } from '@wb/types';
import type { WatchRow } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import type { Io } from '../io.ts';
import { CliError, clean, type ExitCode, type Out, table } from '../output.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `30m`, `2h` or plain minutes: 1 to 1440 (a day). */
export function parseFor(text: string | undefined): number {
  const m = /^(\d{1,4})([mh]?)$/.exec(text ?? '30m');
  const minutes = m ? Number(m[1]) * (m[2] === 'h' ? 60 : 1) : 0;
  if (minutes < 1 || minutes > 1440) throw new CliError(1, '--for must be 1 minute to 24 hours (for example 30m or 2h)');
  return minutes;
}

const proto = (what: string): CliError => new CliError(1, `the server answered ${what} in a shape this CLI does not understand (is it a newer or older server?)`, 'protocol');
const fingerprint = (r: WatchRow): string => `${r.objectId}|${r.before}|${r.after}|${r.changedByDeploy}|${r.via ?? ''}`;

/**
 * `wb watch --env <e> --deployment <id> [--for 30m]`: asks the server every 60 s (`WB_WATCH_POLL_MS` in tests) for the failures before and after the deploy,
 * prints each row when it first appears or changes, and stops when the window after the deploy has ended. The last look decides the exit code: 2 when a failure
 * tied to the deploy grew (`changedByDeploy` and more after than before), so a pipeline can stop on it and tell it from an error (1); 0 otherwise.
 */
export async function watch(io: Io, out: Out, opts: { dir: string; env: string; deployment: string | undefined; for: string | undefined }): Promise<ExitCode> {
  const minutes = parseFor(opts.for);
  if (opts.deployment === undefined || !UUID.test(opts.deployment)) throw new CliError(1, 'wb watch needs --deployment <id> (the id `wb apply` printed)');
  const env = resolveEnv(opts.dir, opts.env);
  const loaded = loadKey(io, opts.env, serverOrigin(env));
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  const client = new ConfigClient(env, loaded.key);
  const base = `v1/workspaces/${env.workspace}/config/deployments/${encodeURIComponent(opts.deployment)}`;
  const pollMs = Number(io.env.WB_WATCH_POLL_MS ?? 60_000) || 60_000;
  const seen = new Set<string>();
  let last: WatchRow[] = [];
  let warned = false;
  for (;;) {
    const d = DeploymentDTOSchema.safeParse(await client.get<unknown>(base));
    if (!d.success) throw proto('a deployment');
    if (d.data.finishedAt === null) throw new CliError(1, 'the deployment has not finished yet; watch it after it has', 'config');
    if (d.data.environment !== opts.env && !warned) {
      out.warn(`the deployment belongs to environment ${clean(d.data.environment, 60)}, not ${clean(opts.env, 60)}`);
      warned = true;
    }
    const end = Date.parse(d.data.finishedAt) + minutes * 60_000;
    const w = WatchDTOSchema.safeParse(await client.post<unknown>(`${base}/watch`, { forMinutes: minutes }));
    if (!w.success) throw proto('a watch');
    last = w.data.rows;
    const fresh = last.filter((r) => !seen.has(fingerprint(r)));
    for (const r of last) {
      seen.add(fingerprint(r));
    }
    if (fresh.length > 0) {
      for (const l of table(['OBJECT', 'BEFORE', 'AFTER', 'DEPLOY', 'VIA'], fresh.map((r) => [clean(r.objectId, 120), String(r.before), String(r.after), r.changedByDeploy ? 'yes' : 'no', clean(r.via ?? '', 120)]))) out.info(l);
    }
    if (Date.now() >= end) break;
    await new Promise((res) => setTimeout(res, pollMs));
  }
  const growing = last.filter((r) => r.changedByDeploy && r.after > r.before);
  const bad = growing.length > 0;
  const rows = last.map((r) => ({ objectId: clean(r.objectId, 120), before: r.before, after: r.after, changedByDeploy: r.changedByDeploy, ...(r.via ? { via: clean(r.via, 120) } : {}) }));
  out.result({ command: 'watch', env: opts.env, deploymentId: opts.deployment, forMinutes: minutes, rows }, [
    last.length === 0 ? `No failures to report for ${minutes} minutes after the deploy.` : `${bad ? `${growing.length} failures tied to the deploy grew` : 'No failure tied to the deploy grew'} (${last.length} rows).`,
  ]);
  return bad ? 2 : 0;
}
