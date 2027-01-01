import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { apply, diff, plan } from './commands/plan.ts';
import { verify } from './commands/verify.ts';
import { docsGenerate, importReviews } from './commands/docs.ts';
import { init } from './commands/init.ts';
import { lint } from './commands/lint.ts';
import { login } from './commands/login.ts';
import { pull } from './commands/pull.ts';
import { rename } from './commands/rename.ts';
import { rollback } from './commands/rollback.ts';
import { secretName, secretsList, secretsSet } from './commands/secrets.ts';
import { status } from './commands/status.ts';
import { testCmd } from './commands/test.ts';
import { upgrade } from './commands/upgrade.ts';
import { watch } from './commands/watch.ts';
import { type Io, processIo } from './io.ts';
import { errText } from './fs-package.ts';
import { CliError, type ExitCode, Out } from './output.ts';

const USAGE = `usage: wb <command> [options]

  wb login --env <name> [--dir <dir>]    store the API key for the environment's server (read from the terminal, never an argument)
  wb init [dir] [--server <url>] [--workspace <ws>] [--force] [--ci github] [--hooks]   --ci writes .github/workflows/wb.yml and the hook; --hooks writes .githooks/pre-commit (runs wb lint) and sets core.hooksPath
  wb upgrade [--dir <dir>]               rewrite the package files to this CLI's formatVersion (a no-op while it is 1)
  wb pull [--env dev] [--adopt] [--dir <dir>]
  wb pull --adopt                        only fetch the objects the workspace has and the files lack (nothing local is overwritten)
  wb diff [--env dev] [--dir <dir>]      the changes the files would make against the environment's workspace (computed by the server, no checks)
  wb plan [--env dev] [--replay N] [--out plan.md] [--strict]   the server plans the files (prints the plan id); exit 1 when blocked, 2 on warnings with --strict
  wb apply --env <name> --plan <id> [--accept <code>...] [--commit <ref>] [--strict]   apply a plan (a second person approves it in the app; this CLI cannot)
  wb apply --env <name> [--accept <code>...]   plan in one call (open mode only): the plan is made and then needs a second person's approval, so this exits 1 with the plan id; apply it with --plan after the approval
  wb status [--env <name>] [--dir <dir>]   per environment: last deployed commit, lock mode and how many objects were edited outside a deploy; exit 3 on drift
  wb rollback --env <name> --to <commit> [--accept <code>...] [--strict]   plan and apply the package as it was at <commit> (git show; same checks as apply); refused when the working tree has uncommitted changes
  wb verify [--env dev] [--deployment <id>] [--json]   test what a deployment changed (the latest by default): exit 1 when any check is failing
  wb watch --env <name> --deployment <id> [--for 30m]   every 60 s, failures before and after the deploy tied to what it changed; exit 2 when one tied to the deploy grew (1 is an error)
  wb lint [--dir <dir>] [--strict]
  wb rename <kind> <from> <to> [--dir <dir>]   rename an object's key in the local files (column: table.col), every reference and the journal included
  wb docs import-reviews <export.json…> --current <items.json> --out <file>   merge reviewers' exports from the docs site: the newest review of each item wins, items changed since their review are listed
  wb secrets set <NAME> --env <name>     set a named secret for the environment (value from a hidden prompt, or stdin when piped; never an argument)
  wb secrets list --env <name>           the names, whether set, who changed them and when (never a value)
  wb docs generate --package <dir> --out <dir>   MDX pages for the package (workflows with state diagrams, forms, rules, functions, reports, connectors, access, schedules); reads files only
  wb test [--env <name>] [--dir <dir>] [--strict]   function and rule tests run locally; with --env the workflow samples run on that server

  --json   machine readable output
  exit codes (spec section 8): 0 ok, 1 blocked (any failure; see "reason" under --json), 2 warnings with --strict, 3 drift
  Keys for wb must be created without request signing (requireSignature) for now: wb does not sign requests yet.
  CI: WB_API_KEY_<ENV> is only used together with WB_SERVER_<ENV> set to the environment server origin.
`;

const OPTIONS = {
  json: { type: 'boolean' },
  env: { type: 'string' },
  dir: { type: 'string' },
  adopt: { type: 'boolean' },
  server: { type: 'string' },
  workspace: { type: 'string' },
  force: { type: 'boolean' },
  strict: { type: 'boolean' },
  ci: { type: 'string' },
  hooks: { type: 'boolean' },
  plan: { type: 'string' },
  replay: { type: 'string' },
  out: { type: 'string' },
  accept: { type: 'string', multiple: true },
  commit: { type: 'string' },
  to: { type: 'string' },
  deployment: { type: 'string' },
  for: { type: 'string' },
  current: { type: 'string' },
  package: { type: 'string' },
} as const;

type Name = keyof typeof OPTIONS;
const ALLOWED: Record<string, Name[]> = {
  login: ['json', 'env', 'dir'],
  init: ['json', 'server', 'workspace', 'force', 'ci', 'hooks'],
  upgrade: ['json', 'dir'],
  pull: ['json', 'env', 'dir', 'adopt'],
  lint: ['json', 'dir', 'strict'],
  diff: ['json', 'env', 'dir'],
  plan: ['json', 'env', 'dir', 'strict', 'replay', 'out'],
  apply: ['json', 'env', 'dir', 'strict', 'plan', 'accept', 'commit', 'replay'],
  rollback: ['json', 'env', 'dir', 'strict', 'accept', 'replay', 'to'],
  watch: ['json', 'env', 'dir', 'deployment', 'for'],
  test: ['json', 'env', 'dir', 'strict'],
  status: ['json', 'env', 'dir'],
  verify: ['json', 'env', 'dir', 'deployment'],
  rename: ['json', 'dir'],
  secrets: ['json', 'env', 'dir'],
  docs: ['json', 'package', 'current', 'out'],
};

/** Runs the CLI and returns the exit code. Arguments are fully validated before any file or network access. */
/** Said whenever `wb secrets` refuses its arguments: a value typed there may already be in the shell's history. Nothing of the arguments is echoed. */
const HISTORY_NOTE = '. If a secret value was typed on the command line it is in your shell history: rotate that secret and clear the history entry';

/** A non-negative whole number option, or a usage error. */
function count(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^\d{1,9}$/.test(v)) throw new CliError(1, '--replay takes a whole number', 'usage');
  return Number(v);
}

export async function run(argv: string[], io: Io): Promise<ExitCode> {
  const json = argv.includes('--json');
  let out = new Out(io, json);
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.stdout.write(USAGE);
    return cmd === undefined ? 1 : 0;
  }
  const allowed = ALLOWED[cmd];
  // nothing the user typed is echoed back for a command or a positional argument: it could be a pasted key
  if (!allowed) return out.fail(1, `unknown command (see usage)\n${USAGE}`);
  try {
    const options = Object.fromEntries(allowed.map((n) => [n, OPTIONS[n]]));
    let args;
    try {
      args = parseArgs({ args: rest, options, allowPositionals: cmd === 'init' || cmd === 'rename' || cmd === 'secrets' || cmd === 'docs', strict: true });
    } catch (e) {
      // Argument text is never echoed, except the name of an unknown flag when it is short, lower-case letters and cannot be the start of a key.
      const code = (e as { code?: string }).code;
      if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
        const m = /(--?[a-z][a-z-]{0,11})(?![\w=-])/.exec(e instanceof Error ? e.message : '');
        // `wb secrets` never names a flag: the argument could be a value typed by mistake (`--value=...`)
        const flag = cmd !== 'secrets' && m && !m[1]!.replace(/^-+/, '').startsWith('wb') ? m[1] : null;
        throw new CliError(1, `${flag ? `unknown option ${flag}` : 'unknown option'}${cmd === 'secrets' ? HISTORY_NOTE : ''}\n${USAGE}`);
      }
      throw new CliError(1, `${code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' ? 'unexpected argument' : 'invalid arguments'} (see usage)${cmd === 'secrets' ? HISTORY_NOTE : ''}\n${USAGE}`);
    }
    const v = args.values as Record<string, string | boolean | string[] | undefined>;
    out = new Out(io, v.json === true);
    const dir = resolve(io.cwd, typeof v.dir === 'string' ? v.dir : '.');
    const env = typeof v.env === 'string' ? v.env : 'dev';
    if (cmd === 'login') {
      if (typeof v.env !== 'string') throw new CliError(1, 'wb login needs --env <name>');
      await login(io, out, { env, dir });
    } else if (cmd === 'init') {
      if (args.positionals.length > 1) throw new CliError(1, 'wb init takes at most one directory');
      init(out, {
        dir: resolve(io.cwd, args.positionals[0] ?? '.'),
        server: typeof v.server === 'string' ? v.server : 'http://localhost:3000',
        workspace: typeof v.workspace === 'string' ? v.workspace : 'my-workspace',
        force: v.force === true,
        ci: typeof v.ci === 'string' ? v.ci : undefined,
        hooks: v.hooks === true,
      });
    } else if (cmd === 'secrets') {
      // every check here is on the arguments only: a value passed as an argument is refused before any file, key or network access, and is not echoed
      const [sub, name, ...extra] = args.positionals;
      if ((sub !== 'set' && sub !== 'list') || extra.length > 0 || (sub === 'list' && name !== undefined) || (sub === 'set' && name === undefined)) {
        throw new CliError(1, 'usage: wb secrets set <NAME> --env <name> (the value is read from a prompt or stdin, never an argument) | wb secrets list --env <name>' + HISTORY_NOTE);
      }
      if (typeof v.env !== 'string') throw new CliError(1, `wb secrets ${sub} needs --env <name>`);
      if (sub === 'set') {
        const n = secretName(name);
        await secretsSet(io, out, { dir, env, name: n });
      } else await secretsList(io, out, { dir, env });
    } else if (cmd === 'docs') {
      const [sub, ...files] = args.positionals;
      if (sub === 'import-reviews') return importReviews(out, { cwd: io.cwd, files, current: typeof v.current === 'string' ? v.current : undefined, out: typeof v.out === 'string' ? v.out : undefined });
      if (args.positionals.length !== 1 || sub !== 'generate') throw new CliError(1, 'usage: wb docs generate --package <dir> --out <dir> | wb docs import-reviews <export.json…> --current <items.json> --out <file>');
      // a missing option is a usage error (exit 2) before any file access
      return docsGenerate(out, { package: typeof v.package === 'string' ? resolve(io.cwd, v.package) : undefined, out: typeof v.out === 'string' ? resolve(io.cwd, v.out) : undefined });
    } else if (cmd === 'rename') {
      const [kind, from, to] = args.positionals;
      if (args.positionals.length !== 3) throw new CliError(1, 'wb rename takes a kind, the current key and the new key (see usage)');
      rename(out, { dir, kind: kind!, from: from!, to: to! });
    } else if (cmd === 'upgrade') upgrade(out, { dir });
    else if (cmd === 'pull') await pull(io, out, { dir, env, adopt: v.adopt === true });
    else if (cmd === 'test') return await testCmd(io, out, { dir, env: typeof v.env === 'string' ? v.env : undefined, strict: v.strict === true });
    else if (cmd === 'status') return await status(io, out, { dir, env: typeof v.env === 'string' ? v.env : undefined });
    else if (cmd === 'verify') {
      if (typeof v.deployment === 'string' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.deployment)) throw new CliError(1, '--deployment must be a deployment id (a uuid)');
      return await verify(io, out, { dir, env, deployment: typeof v.deployment === 'string' ? v.deployment : undefined });
    }
    else if (cmd === 'diff') return await diff(io, out, { dir, env, strict: false });
    else if (cmd === 'rollback') return await rollback(io, out, { dir, env, to: typeof v.to === 'string' ? v.to : undefined, accept: Array.isArray(v.accept) ? v.accept : [], strict: v.strict === true, replay: count(v.replay) });
    else if (cmd === 'watch') return await watch(io, out, { dir, env, deployment: typeof v.deployment === 'string' ? v.deployment : undefined, for: typeof v.for === 'string' ? v.for : undefined });
    else if (cmd === 'plan') return await plan(io, out, { dir, env, strict: v.strict === true, replay: count(v.replay), out: typeof v.out === 'string' ? v.out : undefined });
    else if (cmd === 'apply') return await apply(io, out, { dir, env, strict: v.strict === true, plan: typeof v.plan === 'string' ? v.plan : undefined, accept: Array.isArray(v.accept) ? v.accept : [], commit: typeof v.commit === 'string' ? v.commit : undefined, replay: count(v.replay) });
    else return lint(out, { dir, strict: v.strict === true });
    return 0;
  } catch (e) {
    if (e instanceof CliError) return out.fail(e.code, e.message, {}, e.reason);
    if (e && typeof (e as NodeJS.ErrnoException).code === 'string') return out.fail(1, `local file error: ${errText(e)}`, {}, 'local_io');
    return out.fail(1, `unexpected failure: ${e instanceof Error ? e.name : 'error'}`, {}, 'internal');
  }
}

export async function main(argv: string[]): Promise<ExitCode> {
  return run(argv, processIo());
}
