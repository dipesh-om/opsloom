// Decides which ui-quality jobs a pull request needs, from the files it changes. The `changes` job in ui-quality.yml runs this.
// Fails closed: if the diff cannot be read, every job runs. A path that matches no rule skips the job, so a rule list must cover what the job builds.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const UI = ['apps/builder/', 'apps/ops/', 'apps/admin/', 'packages/ui/', 'packages/core/', 'packages/forms/', 'scripts/ui-audit/', 'scripts/ci/', '.github/workflows/ui-quality.yml'];
// the composite action every job installs dependencies with (node_modules cache): a change to it can break any of them
const INSTALL = '.github/actions/install/action.yml';
const INSTALL_SH = 'scripts/ci/install-deps.sh';
const FILES = ['package-lock.json', 'package.json', INSTALL, INSTALL_SH];
// page-audit builds the T1 snapshot and starts the server, so a server, schema or stack change can break a page too
// docs/reference/api/ and the reference script are checked against the running server in ci.sh (step 2b)
const AUDIT = [...UI, 'apps/server/', 'db/', 'dev/stack/', 'scripts/lib/', 'docs/reference/api/'];
const AUDIT_FILES = [...FILES, 'scripts/stack.mjs', 'scripts/snapshot.mjs', 'scripts/docs/reference.mjs'];

// platform-tests.yml: unit = every node test (npm test), int = server integration on a T0 stack, pgtap = db tests, e2e_core = @core e2e on a T1 stack
const CODE = ['apps/', 'packages/', 'scripts/', 'examples/'];
const SERVER = ['apps/server/', 'packages/', 'db/', 'dev/stack/', 'scripts/lib/', 'scripts/seed/', 'scripts/mocks/'];
const SERVER_FILES = [...FILES, 'scripts/stack.mjs', 'scripts/snapshot.mjs', 'scripts/db.mjs'];
const PLATFORM_WORKFLOW = '.github/workflows/platform-tests.yml';

export const RULES = {
  storybook: { dirs: UI, files: FILES },
  visual: { dirs: UI, files: FILES },
  page_audit: { dirs: AUDIT, files: AUDIT_FILES },
  unit: { dirs: [...CODE, '.github/workflows/'], files: FILES },
  int: { dirs: SERVER, files: [...SERVER_FILES, PLATFORM_WORKFLOW] },
  pgtap: { dirs: ['db/', 'dev/stack/', 'scripts/lib/db/'], files: ['scripts/db.mjs', 'package-lock.json', INSTALL, INSTALL_SH, PLATFORM_WORKFLOW] },
  e2e_core: { dirs: [...AUDIT, 'scripts/e2e/', 'scripts/seed/', 'scripts/mocks/', 'examples/'], files: [...AUDIT_FILES, PLATFORM_WORKFLOW] },
};

/** @param {string[]} changed repo-relative paths @returns {Record<string, boolean>} job name -> must it run */
export function jobsFor(changed) {
  return Object.fromEntries(Object.entries(RULES).map(([job, r]) => [job, changed.some((f) => r.files.includes(f) || r.dirs.some((d) => f.startsWith(d)))]));
}

/** Every job runs: the answer when the change set is unknown. */
export const all = () => Object.fromEntries(Object.keys(RULES).map((j) => [j, true]));

function main() {
  const args = process.argv.slice(2);
  const [base, head] = args;
  let jobs;
  try {
    if (args.includes('--all')) {
      jobs = all(); // not a pull request (the nightly run on main, a manual run): nothing to diff, every job runs
    } else {
      if (!base || !head) throw new Error('usage: changes.mjs <base-sha> <head-sha> | --all');
      const out = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' });
      jobs = jobsFor(out.split('\n').filter(Boolean));
    }
  } catch (e) {
    console.error(`cannot tell what changed (${e.message}); running every job`);
    jobs = all();
  }
  const lines = Object.entries(jobs).map(([j, v]) => `${j}=${v}`);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
}
if (import.meta.url === `file://${process.argv[1]}`) main();
