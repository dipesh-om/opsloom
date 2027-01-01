// `migrate <init|run|status|recon|quarantine|summary> --config <file> [options]`. Plain argv parsing, no framework.
// Exit codes: 0 ok, 1 failed (or a check failed), 2 usage or config error, 3 refused (not a staging target, the newest run was stopped, or
// MIG_HASH_KEY missing or not in its form).
// `init` and `run` check that the target is a staging deployment before they touch the control database. Output is counts, ids and codes.
// MIG_HASH_KEY: the per-environment secret row hashes are keyed with, exactly 64 hex characters (32 random bytes as hex, no newline), used
// as given (never trimmed). It comes from the secret store, like the migration key, and is never in the repo, the config file or argv; it is
// read here from the environment and handed to the runner, never printed. A real run refuses without it (exit 3, hash_key_missing); any run
// refuses one in another form (exit 3, hash_key_invalid); a dry run without one uses a random key instead. Changing it makes every row look
// changed once.

import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig, type MigrateConfig } from './config.ts';
import { ControlError, initControl, pgControl, type Control, type Db } from './control.ts';
import { checkHashKey } from './delta.ts';
import { createLogger } from './log.ts';
import { loadOverrides, OverrideError, quarantineCommand } from './quarantine.ts';
import { summary, writeHtmlReport } from './recon.ts';
import { failureCode, runMigration, RunRefused, type RunDeps } from './run.ts';
import { loadDriver, openSource, SourceRefused, type Source, type SourceKind } from './sources/source.ts';
import type { Step } from './step.ts';
import { openTarget, TargetRefused, type Target, type TargetOptions } from './target.ts';

export const COMMANDS = ['init', 'run', 'status', 'recon', 'quarantine', 'summary'] as const;
export type Command = (typeof COMMANDS)[number];

export interface Parsed {
  command: Command;
  /** `--name value` and `--name=value` options; a bare `--flag` is `true` */
  options: Record<string, string | true>;
  positionals: string[];
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** What the CLI reaches out to; tests replace all of it. */
export interface CliDeps {
  env: Record<string, string | undefined>;
  openTarget: (opts: TargetOptions) => Promise<Target>;
  connectControl: (url: string) => Promise<{ control: Control; init: () => Promise<void>; close: () => Promise<void> }>;
  openSource: (kind: SourceKind, url: string) => Promise<Source>;
  loadSteps: (path: string) => Promise<Step[]>;
}

const USAGE = `usage: migrate init --config <file>
       migrate run --config <file> --mode full|delta [--steps a,b|all] [--dry-run] [--takeover] [--allow-after-stop]
       migrate status|recon --config <file> [--run <id>]
       migrate summary --config <file> [--run <id>] [--report <file.html>]
       migrate quarantine list|resolve --config <file> --step <id> ...
environment: the variables the config names, and MIG_HASH_KEY for run: a per-environment secret, exactly 64 hex characters (32 random
       bytes as hex, no newline), from the secret store, like the migration key; never in the repo or argv. A real run refuses without it,
       any run refuses one in another form; a dry run without one uses a random one (every row then reads as changed). Changing it makes
       every row look changed once.`;

export function parseArgs(argv: string[]): Parsed | { error: string } {
  const [cmd, ...rest] = argv;
  if (!cmd) return { error: 'missing command' };
  if (!(COMMANDS as readonly string[]).includes(cmd)) return { error: `unknown command: ${cmd}` };
  const options: Record<string, string | true> = {};
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) options[a.slice(2, eq)] = a.slice(eq + 1);
    else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith('--')) options[a.slice(2)] = rest[++i]!;
    else options[a.slice(2)] = true;
  }
  return { command: cmd as Command, options, positionals };
}

const CLOSE_MS = Number(process.env.MIGRATE_CLOSE_MS) || 10_000;

/** waits for a close, but never for longer than `ms`, and never fails: a driver that cannot close must not keep the exit code from the caller */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => undefined), new Promise<void>((ok) => (timer = setTimeout(ok, ms)))]);
  clearTimeout(timer);
}

const stdio: Io = { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) };

class Usage extends Error {}

/** A configured source could not be opened: carries its config name (never its url) and the error as it was thrown. */
class SourceOpenFailed extends Error {
  readonly source: string;
  readonly error: unknown;
  constructor(source: string, error: unknown) {
    super('a source could not be opened');
    this.source = source;
    this.error = error;
  }
}
const DRIVER_PACKAGES: ReadonlySet<string> = new Set(['mysql2/promise', 'pg']);
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,39}$/; // as config.ts checks it

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP = /^[a-z][a-z0-9_]{0,63}$/;
const ALLOWED: Record<Command, string[]> = {
  init: ['config'],
  run: ['config', 'mode', 'steps', 'dry-run', 'takeover', 'allow-after-stop'],
  status: ['config', 'run'],
  recon: ['config', 'run'],
  summary: ['config', 'run', 'report'],
  quarantine: [], // its own options are checked by the quarantine command
};

/** A flag is absent or bare: `--dry-run=false` is not a way to say no. */
function flag(o: Parsed['options'], name: string): boolean {
  const v = o[name];
  if (v === undefined) return false;
  if (v !== true) throw new Usage(`--${name} takes no value`);
  return true;
}
function text(o: Parsed['options'], name: string): string | undefined {
  const v = o[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw new Usage(`--${name} needs a value`);
  return v;
}

async function defaultConnectControl(url: string): ReturnType<CliDeps['connectControl']> {
  const mod = await loadDriver<{ default: { Client: new (cfg: object) => { connect(): Promise<void>; query: Db['query']; end(): Promise<void> } } }>('pg');
  const client = new mod.default.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  const db: Db = { query: (sql, params) => client.query(sql, params) };
  return { control: pgControl(db), init: () => initControl(db), close: () => client.end() };
}

async function defaultLoadSteps(path: string): Promise<Step[]> {
  const mod = (await import(pathToFileURL(path).href)) as { steps?: unknown; default?: unknown };
  const list = mod.steps ?? mod.default;
  if (!Array.isArray(list) || list.some((s) => typeof s !== 'object' || s === null || typeof (s as Step).id !== 'string')) throw new Error('not a steps module');
  return list as Step[];
}

export const defaultDeps = (): CliDeps => ({
  env: process.env,
  openTarget,
  connectControl: defaultConnectControl,
  openSource: (kind, url) => openSource(kind, url),
  loadSteps: defaultLoadSteps,
});

export async function main(argv: string[], io: Io = stdio, deps: CliDeps = defaultDeps()): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    io.out(USAGE);
    return 0;
  }
  const p = parseArgs(argv);
  if ('error' in p) {
    io.err(`${p.error}\n${USAGE}`);
    return 2;
  }
  try {
    return await dispatch(p, argv.slice(1), io, deps);
  } catch (e) {
    if (e instanceof Usage || e instanceof ConfigError) {
      io.err(`migrate ${p.command}: ${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof TargetRefused || e instanceof RunRefused) {
      io.err(`migrate ${p.command}: refused: ${e.message}`);
      return 3;
    }
    // ControlError and OverrideError messages are made of ids and codes; any other error's text can hold a url, a query or a value. A missing
    // driver names its package (a fixed name), and a source that could not be opened is named by its config name, never its url.
    const failed = e instanceof SourceOpenFailed ? e.error : e;
    const code = failureCode(failed);
    let detail = '';
    if (failed instanceof ControlError || failed instanceof OverrideError) detail = `: ${failed.message}`;
    else if (failed instanceof SourceRefused && failed.code === 'driver_missing' && DRIVER_PACKAGES.has(failed.driver ?? '')) detail = `: ${failed.driver}`;
    io.err(`migrate ${p.command}: failed (${code}${detail}${e instanceof SourceOpenFailed ? `; sources: ${e.source}` : ''})`);
    return 1;
  }
}

async function dispatch(p: Parsed, rawArgs: string[], io: Io, deps: CliDeps): Promise<number> {
  const o = p.options;
  const configPath = text(o, 'config');
  if (configPath === undefined) throw new Usage('--config <file> is required');
  if (p.command !== 'quarantine') {
    for (const k of Object.keys(o)) if (!ALLOWED[p.command].includes(k)) throw new Usage(`unknown option --${/^[a-z-]{1,30}$/.test(k) ? k : '?'}`);
    if (p.positionals.length > 0) throw new Usage('unexpected argument');
  }

  switch (p.command) {
    case 'init': {
      const cfg = loadConfig(configPath, deps.env, { secrets: 'target' });
      await checkStaging(cfg, deps); // before the control database is touched
      const handle = await deps.connectControl(cfg.secrets.controlUrl);
      try {
        await handle.init();
        io.out('control schema is ready');
        return 0;
      } finally {
        await within(handle.close(), CLOSE_MS);
      }
    }

    case 'run': {
      const mode = text(o, 'mode');
      if (mode !== 'full' && mode !== 'delta') throw new Usage('--mode full|delta is required');
      const dryRun = flag(o, 'dry-run');
      const takeover = flag(o, 'takeover');
      const allowAfterStop = flag(o, 'allow-after-stop');
      const stepsOpt = text(o, 'steps');
      let only: string[] | undefined;
      if (o.steps !== undefined && stepsOpt !== 'all') {
        only = (stepsOpt ?? '').split(',');
        if (only.some((s) => !STEP.test(s))) throw new Usage('--steps is all, or a comma-separated list of step ids');
      } else if (o.steps === true) throw new Usage('--steps needs a value');
      const cfg = loadConfig(configPath, deps.env);
      const steps = await loadStepsOrUsage(cfg, deps);
      if (only !== undefined) {
        const known = new Set(steps.map((s) => s.id));
        if (only.some((s) => !known.has(s))) throw new Usage('--steps names a step that does not exist');
      }
      // refused before anything is opened; the runner checks the same again (never with the key's text in the message)
      const keyCheck = checkHashKey(deps.env.MIG_HASH_KEY);
      if (keyCheck === 'hash_key_invalid' || (keyCheck === 'hash_key_missing' && !dryRun)) throw RunRefused.hashKey(keyCheck);
      const target = await checkStaging(cfg, deps); // (staging first) nothing below runs against a target that is not staging
      const handle = await deps.connectControl(cfg.secrets.controlUrl);
      const opened: Source[] = [];
      try {
        const sources: Record<string, Source> = {};
        for (const name of new Set(steps.map((s) => s.source.source))) {
          const sc = cfg.sources[name];
          if (sc === undefined) continue;
          try {
            opened.push((sources[name] = await deps.openSource(sc.kind, cfg.secrets.sourceUrls[name]!)));
          } catch (e) {
            if (!SOURCE_NAME.test(name)) throw e;
            throw new SourceOpenFailed(name, e);
          }
        }
        const overrides = cfg.overridesPath === undefined ? undefined : loadOverrides(cfg.overridesPath, { missingOk: true });
        const log = createLogger({ strict: false, write: io.err });
        const runDeps: RunDeps = { control: handle.control, target, sources, steps, log, tables: cfg.target.tables, overrides };
        // not enumerable: the key stays out of console.log, util.inspect and JSON.stringify of the deps
        Object.defineProperty(runDeps, 'hashKey', { value: deps.env.MIG_HASH_KEY, enumerable: false });
        const r = await runMigration(runDeps, { mode, only, dryRun, concurrency: cfg.concurrency, takeover, allowAfterStop });
        for (const [id, status] of Object.entries(r.steps)) {
          io.out(`${id}: ${status}`);
          const c = r.counts[id];
          if (c !== undefined) io.out(`  ${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(', ')}`);
        }
        io.out(r.runId === undefined ? 'dry run: nothing was sent or recorded' : `run ${r.runId}: ${r.stopped ? 'stopped by a failed check' : r.ok ? 'finished' : 'failed'}`);
        return r.ok && !r.stopped && r.reconOk ? 0 : 1;
      } finally {
        for (const s of opened) await within(s.close(), CLOSE_MS);
        await within(handle.close(), CLOSE_MS);
      }
    }

    case 'status':
    case 'recon':
    case 'summary': {
      const runOpt = text(o, 'run');
      if (runOpt !== undefined && !UUID.test(runOpt)) throw new Usage('--run must be a run id');
      const report = p.command === 'summary' ? text(o, 'report') : undefined;
      if (o.report !== undefined && report === undefined) throw new Usage('--report needs a file path');
      const cfg = loadConfig(configPath, deps.env, { secrets: 'control' });
      const steps = p.command === 'summary' ? await loadStepsOrUsage(cfg, deps) : [];
      const handle = await deps.connectControl(cfg.secrets.controlUrl);
      try {
        const control = handle.control;
        const run = runOpt === undefined ? await control.latestRun() : await control.getRun(runOpt);
        if (run === undefined) {
          if (runOpt === undefined) {
            io.out('no runs yet');
            return 0;
          }
          io.err(`migrate ${p.command}: no such run`);
          return 1;
        }
        if (p.command === 'status') {
          io.out(`run ${run.id}: ${run.mode}, ${run.status}, started ${run.startedAt}${run.finishedAt === undefined ? '' : `, finished ${run.finishedAt}`}`);
          const aliases = await control.aliasCounts();
          for (const s of await control.runProgress(run.id)) io.out(`  ${s.stepId}: ${s.rowsDone} rows, ${s.seconds}s${aliases[s.stepId] === undefined ? '' : `, ${aliases[s.stepId]} aliases`}`);
          return 0;
        }
        if (p.command === 'recon') {
          const rows = await control.listRecon(run.id);
          io.out(`run ${run.id}: ${rows.length} checks`);
          for (const r of rows) io.out(`${r.stepId} ${r.checkId} expected ${r.expected} actual ${r.actual} ${r.ok ? 'ok' : 'FAIL'}`);
          return rows.every((r) => r.ok) ? 0 : 1;
        }
        const s = await summary(control, run.id, steps);
        io.out(`run ${s.runId}: ${s.status}`);
        for (const st of s.steps) {
          const q = Object.entries(st.quarantined).map(([code, n]) => `${code} ${n}`).join(', ');
          io.out(`${st.id}: ${st.rows} rows, ${st.seconds}s, checks ok ${st.checks.ok} failed ${st.checks.failed}${st.aliases === 0 ? '' : `, aliases ${st.aliases}`}${q === '' ? '' : `, quarantined ${q}`}`);
        }
        if (report !== undefined) {
          await writeHtmlReport(control, run.id, steps, report);
          io.out('report written');
        }
        return 0;
      } finally {
        await within(handle.close(), CLOSE_MS);
      }
    }

    case 'quarantine': {
      const cfg = loadConfig(configPath, deps.env, { secrets: 'control' });
      if (cfg.overridesPath === undefined) throw new Usage('the config needs an "overrides" file path for quarantine resolve');
      const handle = await deps.connectControl(cfg.secrets.controlUrl);
      try {
        return await quarantineCommand(rawArgs, { control: handle.control, overridesPath: cfg.overridesPath, io });
      } finally {
        await within(handle.close(), CLOSE_MS);
      }
    }
  }
}

/** The staging check: `openTarget` asks the target for its role first and throws `TargetRefused` unless it says staging. */
async function checkStaging(cfg: MigrateConfig, deps: CliDeps): Promise<Target> {
  return deps.openTarget({ url: cfg.target.url, apiKey: cfg.secrets.apiKey!, workspaceId: cfg.target.workspaceId });
}

async function loadStepsOrUsage(cfg: MigrateConfig, deps: CliDeps): Promise<Step[]> {
  try {
    return await deps.loadSteps(cfg.stepsPath);
  } catch {
    throw new ConfigError('the steps module could not be loaded'); // its error text can quote anything
  }
}
