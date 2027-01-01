// Pure helpers for scripts/stack.mjs (Supabase reduction D1, §14): project names, port allocation, which SQL files to
// load, and .env.stack text. No process, docker or filesystem access here.

/** A 3-digit port base in the track range 554-579, plus the CI runners' 580-650 (same range as track-db and redis.mjs). */
export function checkBase(base) {
  const s = String(base ?? '');
  if (!/^\d{3}$/.test(s) || Number(s) < 554 || Number(s) > 650) throw new Error(`port base must be 3 digits in 554-650, got "${base}"`);
  return s;
}

/** Compose project name `wbs-<dir>` (`wbs-`, not `wb-`: the Supabase CLI's track-db stacks already own `wb-<name>`); a leading `wb-` of the directory name is dropped. */
export function projectName(dirName) {
  const slug = String(dirName).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new Error('cannot derive a project name from an empty name');
  return `wbs-${slug.replace(/^wb-/, '')}`;
}

/** Every port of a stack lives inside `<base>00-<base>99`, so it can never be 3001-3004 (the live site and its mocks). */
export function portsFor(base) {
  const b = Number(checkBase(base)) * 100;
  return { builder: b + 1, ops: b + 2, api: b + 3, mocks: b + 4, pg: b + 22, smtp: b + 25, mail: b + 26, redis: b + 79 };
}

/**
 * What `up` loads, in order, relative to the repo root: `db/bootstrap.sql`, then `{ migrate: true }`: every numbered migration
 * (the baseline included) through `db.mjs migrate`, as wb_owner, sorted and recorded in the migrations table, so a stack
 * matches `db.mjs reset`.
 */
export function loadPlan() {
  return [{ file: 'db/bootstrap.sql' }, { migrate: true }];
}

// NB: `wb_owner_local` must match the wb_owner_password that scripts/stack.mjs passes to bootstrapSql for this stack.
/** The wb_owner login `db.mjs migrate` uses on a stack: the local bootstrap password, the stack's Postgres port and database. */
export function migrateUrl(pgPort) {
  return `postgresql://wb_owner:wb_owner_local@127.0.0.1:${pgPort}/postgres`;
}

export function renderEnv(vars) {
  return Object.entries(vars).map(([k, v]) => `${k}=${/[\s#"'$]/.test(v) ? JSON.stringify(v) : v}`).join('\n') + '\n';
}

export function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    out[m[1]] = m[2].startsWith('"') ? JSON.parse(m[2]) : m[2];
  }
  return out;
}

const TIERS = ['t0', 't1', 't2'];
export const T2_WORLDS = ['sample-ops'];
const OPTIONAL_SERVICES = ['mail', 'mocks'];

/**
 * `up <name> [<base>] [--tier t0|t1|t2] [--world sample-ops] [--with mail,mocks] [--no-dev-seed|--dev-seed]` (argv[0] is `up`).
 * `--flag=value` works too; unknown flags are errors. `devSeed` is false for `--no-dev-seed`, true for `--dev-seed`, else null
 * (the stack decides: see devSeedFor).
 */
export function parseUpArgs(argv) {
  const [, name, ...rest] = argv;
  const pos = [];
  let tier = null;
  let world = null;
  let devSeed = null;
  const withSet = new Set();
  for (let i = 0; i < rest.length; i++) {
    let [flag, val] = rest[i].startsWith('--') && rest[i].includes('=') ? [rest[i].slice(0, rest[i].indexOf('=')), rest[i].slice(rest[i].indexOf('=') + 1)] : [rest[i], undefined];
    if (flag === '--tier' || flag === '--with' || flag === '--world') {
      val ??= rest[++i];
      if (!val) throw new Error(`${flag} needs a value`);
      if (flag === '--tier') {
        if (!TIERS.includes(val)) throw new Error(`unknown tier ${val}`);
        tier = val;
      } else if (flag === '--world') {
        if (!T2_WORLDS.includes(val)) throw new Error(`unknown world ${val}`);
        world = val;
      } else {
        for (const svc of val.split(',').filter(Boolean)) {
          if (!OPTIONAL_SERVICES.includes(svc)) throw new Error(`unknown service ${svc}`);
          withSet.add(svc);
        }
      }
    } else if (flag === '--no-dev-seed' || flag === '--dev-seed') {
      if (val !== undefined) throw new Error(`${flag} takes no value`);
      const want = flag === '--dev-seed';
      if (devSeed !== null && devSeed !== want) throw new Error('pass either --dev-seed or --no-dev-seed, not both');
      devSeed = want;
    } else if (flag.startsWith('--')) throw new Error(`unknown option ${flag}`);
    else pos.push(flag);
  }
  if (pos.length > 1) throw new Error(`unexpected argument ${pos[1]}`);
  if (world && tier !== 't2') throw new Error('--world needs --tier t2');
  if (devSeed === false && (tier === 't1' || tier === 't2')) throw new Error(`--no-dev-seed cannot apply to --tier ${tier}: the snapshot carries the dev seed users`);
  return { name, base: pos[0], tier, with: withSet, world, devSeed };
}

/** The `.env.stack` value that records a stack without the dev seed; `reset` keeps it, like the `--with` services. */
export const DEV_SEED_OFF = 'off';

/**
 * Whether `up` loads db/seed.dev.sql (its users all sign in with a published password): the flag when given, else what the
 * stack's `.env.stack` recorded (`STACK_DEV_SEED=off`), else yes, so local and CI stacks keep the seed users the tests sign in as.
 * A stack recorded as off refuses a t1/t2 restore without an explicit `--dev-seed`, because those snapshots hold the seed users.
 */
export function devSeedFor({ flag, saved, tier = null }) {
  const want = flag ?? saved.STACK_DEV_SEED !== DEV_SEED_OFF;
  if (!want && (tier === 't1' || tier === 't2')) {
    throw new Error(`this stack skips the dev seed (STACK_DEV_SEED=off in .env.stack), but a ${tier} snapshot carries the dev seed users: pass --dev-seed to restore it anyway`);
  }
  return want;
}

/** The `docker compose` arguments for one stack project: only this project (`-p`), the opt-in mail profile when asked for. */
export const composeArgs = (s, composeFile, args) => ['compose', '-p', s.project, '-f', composeFile, ...(s.mail ? ['--profile', 'mail'] : []), ...args];

/** What `up` runs to take a half-started stack down before it waits for the ports: containers only, never `--volumes` (the data directory keeps the password in .env.stack). */
export const RETRY_TEARDOWN_ARGS = ['down'];

/**
 * The arguments of `startWithPortRetry` (lib/stack-ports.mjs) for stack `s`. `compose(s, args)` runs one compose command
 * for a stack; the teardown names the same project with the mail profile on (a `--with mail` container must not outlive it).
 */
export function retryDeps(s, { compose, hostPorts, wait, holders, signal }) {
  return {
    start: () => compose(s, ['up', '-d', '--build', '--wait', '--wait-timeout', '120']),
    teardown: () => compose({ ...s, mail: true }, RETRY_TEARDOWN_ARGS),
    ports: () => hostPorts(s),
    wait: (ports, o) => wait(ports, o),
    holders: holders && (() => holders(hostPorts(s))),
    signal,
  };
}
