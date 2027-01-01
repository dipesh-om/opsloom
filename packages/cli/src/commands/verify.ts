import { statSync } from 'node:fs';
import { parsePackage } from '@wb/config-format';
import { VerifyAcceptedDTOSchema, VerifyDTOSchema } from '@wb/types';
import type { VerifyAccessTest, VerifyDTO } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import { readPackageDir } from '../fs-package.ts';
import type { Io } from '../io.ts';
import { CliError, clean, type ExitCode, table, type Out } from '../output.ts';

const proto = (what: string): CliError => new CliError(1, `the server answered ${what} in a shape this CLI does not understand (is it a newer or older server?)`, 'protocol');

/** The access expectations of `tests/access/*.yaml` in the local files; none when the directory is not a package (verify then checks the deployment only). */
function localAccessTests(dir: string): VerifyAccessTest[] {
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    /* no local package: nothing to read */
  }
  if (!isDir) return [];
  const files = readPackageDir(dir);
  for (const p of [...files.keys()]) if (!p.startsWith('tests/access/')) files.delete(p);
  if (files.size === 0) return [];
  const parsed = parsePackage(files);
  // a test that does not parse is never dropped: the verify would pass without checking it (the path only; a parse message can quote file text)
  const bad = [...new Set(parsed.issues.filter((i) => i.path.startsWith('tests/access/')).map((i) => clean(i.path, 200)))];
  if (bad.length > 0) throw new CliError(1, `these access test files are not valid: ${bad.join(', ')} (run wb lint)`, 'lint');
  return Object.values(parsed.model.accessTests).map((a) => ({
    key: a.key,
    role: a.role,
    table: a.table,
    ...(a.actions ? { actions: a.actions } : {}),
    ...(a.columns ? { columns: a.columns } : {}),
  }));
}

/** Waits for the finished result of this run (`runId`, when the server sends one). A result of an older run is not ours; of a newer run (run ids are time-ordered) means ours was superseded. */
async function waitVerify(io: Io, client: ConfigClient, path: string, runId: string | undefined): Promise<VerifyDTO> {
  const pollMs = Number(io.env.WB_POLL_MS ?? 2500) || 2500;
  const until = Date.now() + 10 * 60_000;
  for (;;) {
    const r = VerifyDTOSchema.safeParse(await client.get<unknown>(path));
    if (!r.success) throw proto('a verify result');
    if (r.data.finishedAt !== undefined) {
      if (runId === undefined || r.data.runId === runId) return r.data;
      if (r.data.runId !== undefined && r.data.runId > runId) throw new CliError(1, 'this verify was superseded by a newer verify of the same deployment; run it again', 'server_error');
    }
    if (Date.now() + pollMs > until) throw new CliError(1, 'gave up waiting for the verify (deadline passed)', 'server_error');
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

/**
 * `wb verify`: asks the server to test what a deployment changed (the latest by default) and prints a row per check. Exit 1 when any row is failing, and when a check was skipped for a reason that hides a possible problem (`blocking`: deadline, missing right, rate limit, no check for the kind).
 * The access expectations in the local `tests/access/` travel with the request; the server never writes workspace data for a verify.
 */
export async function verify(io: Io, out: Out, opts: { dir: string; env: string; deployment?: string }): Promise<ExitCode> {
  const accessTests = localAccessTests(opts.dir);
  const env = resolveEnv(opts.dir, opts.env);
  const loaded = loadKey(io, opts.env, serverOrigin(env));
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  const client = new ConfigClient(env, loaded.key);
  const base = `v1/workspaces/${env.workspace}/config`;
  const accepted = VerifyAcceptedDTOSchema.safeParse(await client.post<unknown>(`${base}/verify`, { ...(opts.deployment === undefined ? {} : { deploymentId: opts.deployment }), accessTests }));
  if (!accepted.success) throw proto('a verify id');
  const v = await waitVerify(io, client, `${base}/verify/${encodeURIComponent(accepted.data.deploymentId)}`, accepted.data.runId);
  const failing = v.rows.filter((r) => r.status === 'failing').length;
  // a skip that hides a possible problem (deadline, missing right, rate limit, no check for the kind) is not a pass: CI must not go green on it
  const blocking = v.rows.filter((r) => r.status === 'skipped' && r.blocking === true).length;
  const rows = v.rows.map((r) => ({ objectId: clean(r.objectId, 120), check: clean(r.check, 80), status: r.status === 'skipped' && r.blocking === true ? 'skipped (not checked)' : r.status, detail: clean(r.detail, 300) }));
  out.result({ command: 'verify', env: opts.env, deploymentId: v.deploymentId, failing, blocking, rows: v.rows.map((r, i) => ({ ...rows[i]!, status: r.status, ...(r.blocking === true ? { blocking: true } : {}) })) }, [
    `Verify of deployment ${v.deploymentId}: ${rows.length} checks, ${failing} failing, ${blocking} not checked.`,
    ...(rows.length > 0 ? ['', ...table(['OBJECT', 'CHECK', 'STATUS', 'DETAIL'], rows.map((r) => [r.objectId, r.check, r.status, r.detail]))] : []),
  ]);
  return failing > 0 || blocking > 0 ? 1 : 0;
}
