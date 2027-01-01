import { statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePackage } from '@wb/config-format';
import { ApplyResultDTOSchema, ConfigDiffDTOSchema, PlanAcceptedDTOSchema, PlanDTOSchema, PushResultDTOSchema } from '@wb/types';
import type { ApplyResultDTO, PlanDTO, PlanRequest } from '@wb/types';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin, type ResolvedEnv } from '../env.ts';
import { readPackageDir } from '../fs-package.ts';
import type { Io } from '../io.ts';
import { CliError, clean, type ExitCode, table, type Out } from '../output.ts';

interface Common {
  dir: string;
  env: string;
  strict: boolean;
}

function connect(io: Io, out: Out, opts: { dir: string; env: string }): { env: ResolvedEnv; client: ConfigClient; base: string } {
  const env = resolveEnv(opts.dir, opts.env);
  const loaded = loadKey(io, opts.env, serverOrigin(env));
  out.guard(loaded.key);
  if (loaded.warning) out.warn(loaded.warning);
  return { env, client: new ConfigClient(env, loaded.key), base: `v1/workspaces/${env.workspace}/config` };
}

/** The local package's files (environment files stay local: the environment travels as the resolved object). */
function localFiles(dir: string): Map<string, string> {
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    /* reported below */
  }
  if (!isDir) throw new CliError(1, `cannot read the package directory ${clean(dir)}`, 'config');
  const files = readPackageDir(dir);
  if (files.size === 0) throw new CliError(1, 'no package files found', 'config');
  for (const p of [...files.keys()]) if (p.startsWith('environments/') || p.startsWith('tests/access/')) files.delete(p);
  return files;
}

function planRequest(env: ResolvedEnv, files: Map<string, string>, replay: number | undefined): PlanRequest {
  const manifest = parsePackage(files).model.manifest;
  const { name, values, schedules, allowedHosts, mocks } = env;
  return {
    files: Object.fromEntries(files),
    environment: { name, values, schedules, allowedHosts, mocks },
    ...(replay === undefined ? {} : { replay }),
    minPlatformVersion: manifest.minPlatformVersion || '0.0.0',
  };
}

const proto = (what: string): CliError => new CliError(1, `the server answered ${what} in a shape this CLI does not understand (is it a newer or older server?)`, 'protocol');

const changeRow = (c: { op: string; kind: string; key: string; fromKey?: string }): string[] => [c.op, c.kind, clean(c.fromKey ? `${c.fromKey} -> ${c.key}` : c.key, 120)];

/**
 * `wb diff`: the changes the local files would make, with no checks. The server computes them (the plan's own computation: placeholders resolved with the
 * environment's values, schedules gated for the environment, renames applied), so an unchanged connector URL or a paused schedule is not shown as a change.
 */
export async function diff(io: Io, out: Out, opts: Common): Promise<ExitCode> {
  const files = localFiles(opts.dir);
  const { env, client, base } = connect(io, out, opts);
  const parsed = ConfigDiffDTOSchema.safeParse(await client.post<unknown>(`${base}/diff`, planRequest(env, files, undefined)));
  if (!parsed.success) throw proto('a diff');
  const changes = parsed.data.changes;
  const rows = changes.map(changeRow);
  out.result({ command: 'diff', env: opts.env, changes: changes.map((c) => ({ op: c.op, kind: c.kind, key: clean(c.key, 120), ...(c.fromKey ? { fromKey: clean(c.fromKey, 120) } : {}), ...(typeof c.blocked === 'string' ? { blocked: c.blocked } : {}) })) }, [
    changes.length === 0 ? `No changes against ${opts.env}.` : `${changes.length} changes against ${opts.env}:`,
    ...(rows.length > 0 ? table(['OP', 'KIND', 'KEY'], rows) : []),
  ]);
  return 0;
}

function showPlan(out: Out, command: string, env: string, p: PlanDTO): void {
  const findings = p.findings.map((f) => [f.verdict, clean(f.code, 60), clean(f.objectId, 120), ...(f.count !== undefined ? [String(f.count)] : [''])]);
  out.result(
    { command, env, plan: { id: p.id, status: p.status, blocked: p.blocked, approved: p.approved ?? false, expiresAt: p.expiresAt, changes: p.changes.length, findings: p.findings.map((f) => ({ verdict: f.verdict, code: f.code, objectId: clean(f.objectId, 120), ...(f.count !== undefined ? { count: f.count } : {}), ...(f.recordKeys ? { recordKeys: f.recordKeys.map((k) => clean(k, 120)) } : {}) })) } },
    [
      `Plan ${p.id} (${p.blocked ? 'blocked' : 'ready'}, expires ${p.expiresAt}): ${p.changes.length} changes, ${p.findings.length} findings.`,
      ...(p.changes.length > 0 ? ['', ...table(['OP', 'KIND', 'KEY'], p.changes.map(changeRow))] : []),
      ...(findings.length > 0 ? ['', ...table(['VERDICT', 'CODE', 'OBJECT', 'COUNT'], findings)] : []),
    ],
  );
}

/** 0 ok, 1 blocked, 2 warnings with `--strict`. */
const verdict = (p: PlanDTO, strict: boolean): ExitCode => (p.blocked || p.findings.some((f) => f.verdict === 'blocks') ? 1 : strict && p.findings.some((f) => f.verdict === 'warns') ? 2 : 0);

async function waitPlan(io: Io, client: ConfigClient, path: string): Promise<PlanDTO> {
  const pollMs = Number(io.env.WB_POLL_MS ?? 1000) || 1000;
  const until = Date.now() + 30 * 60_000;
  for (;;) {
    const r = PlanDTOSchema.safeParse(await client.get<unknown>(path));
    if (!r.success) throw proto('a plan');
    if (r.data.status === 'failed') throw new CliError(1, 'the plan failed on the server (nothing was changed); run it again', 'server_error');
    if (r.data.status !== 'running') return r.data;
    if (Date.now() + pollMs > until) throw new CliError(1, 'gave up waiting for the plan (deadline passed)', 'server_error');
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

/** `wb plan`: the server makes the plan (a job); prints its id, changes and findings. */
export async function plan(io: Io, out: Out, opts: Common & { replay?: number; out?: string }): Promise<ExitCode> {
  const files = localFiles(opts.dir);
  const { env, client, base } = connect(io, out, opts);
  const accepted = PlanAcceptedDTOSchema.safeParse(await client.post<unknown>(`${base}/plans`, planRequest(env, files, opts.replay)));
  if (!accepted.success) throw proto('a plan id');
  const p = await waitPlan(io, client, `${base}/plans/${encodeURIComponent(accepted.data.planId)}`);
  if (opts.out !== undefined) writeFileSync(resolve(io.cwd, opts.out), p.reportMarkdown);
  showPlan(out, 'plan', opts.env, p);
  return verdict(p, opts.strict);
}

function showApply(out: Out, env: string, r: ApplyResultDTO): void {
  out.result({ command: 'apply', env, deployment: { id: r.id, planId: r.planId, result: r.result }, warnings: r.warnings, webhooks: r.webhooks }, [
    `Deployed ${r.id}${r.planId ? ` (plan ${r.planId})` : ''}: ${r.result ?? 'done'}.`,
    ...(r.warnings.length > 0 ? ['', ...table(['WARNING', 'KEY'], r.warnings.map((w) => [w.code, clean(w.key, 120)]))] : []),
    ...(r.webhooks.length > 0 ? ['', ...table(['WEBHOOK', 'KEY', 'STATUS', 'URL'], r.webhooks.map((w) => [w.kind, clean(w.key, 120), w.status, clean(w.url, 300)]))] : []),
  ]);
}

/**
 * `wb apply --plan <id>` applies a plan (this CLI cannot approve: a second person does that in the app). `wb apply` alone plans and pushes in one call (open
 * mode only). The server never self-approves, so a push applies only a plan that is already approved by someone else, which a new plan never is: it answers
 * `needs: approval` (exit 1, `applied: false`, the plan id) and the apply follows with `--plan`.
 */
export async function apply(io: Io, out: Out, opts: Common & { plan?: string; accept: string[]; commit?: string; replay?: number; files?: Map<string, string> }): Promise<ExitCode> {
  const accept = opts.accept.length > 0 ? { accept: opts.accept } : {};
  const commit = opts.commit === undefined ? {} : { commit: opts.commit };
  if (opts.plan !== undefined) {
    const { client, base } = connect(io, out, opts);
    const r = ApplyResultDTOSchema.safeParse(await client.post<unknown>(`${base}/deployments`, { planId: opts.plan, ...accept, ...commit }));
    if (!r.success) throw proto('a deployment');
    showApply(out, opts.env, r.data);
    return opts.strict && r.data.warnings.length > 0 ? 2 : 0;
  }
  const files = opts.files ?? localFiles(opts.dir);
  const { env, client, base } = connect(io, out, opts);
  const r = PushResultDTOSchema.safeParse(await client.post<unknown>(`${base}/push`, { ...planRequest(env, files, opts.replay), ...accept, ...commit }));
  if (!r.success) throw proto('a push result');
  if (r.data.deployment === null) {
    if (!out.json) showPlan(out, 'apply', opts.env, r.data.plan);
    const needs = r.data.needs ?? (r.data.plan.blocked ? 'accept' : null);
    const why =
      r.data.needs === 'approval'
        ? `NOT applied: plan ${r.data.plan.id} needs a second person's approval (this CLI never approves). They approve it in the app, then: wb apply --env ${opts.env} --plan ${r.data.plan.id}`
        : r.data.needs === 'accept' || r.data.plan.blocked
          ? `NOT applied: plan ${r.data.plan.id} is blocked (see the findings); nothing was applied`
          : 'NOT applied: nothing was applied';
    return out.fail(1, why, { planId: r.data.plan.id, blocked: r.data.plan.blocked, applied: false, needs }, 'config');
  }
  showApply(out, opts.env, r.data.deployment);
  return opts.strict && r.data.deployment.warnings.length > 0 ? 2 : 0;
}

