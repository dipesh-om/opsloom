import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Package version of this CLI: the generated workflow installs exactly it, so a run is reproducible. */
const CLI_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export const CI_WORKFLOW_PATH = '.github/workflows/wb.yml';
export const HOOK_PATH = '.githooks/pre-commit';

/** The GitHub Actions workflow for a package repository (`wb init --ci github`). */
export function githubWorkflow(): string {
  return readFileSync(new URL('../../templates/github-wb.yml', import.meta.url), 'utf8').split('__WB_CLI_VERSION__').join(CLI_VERSION);
}

/** Fails closed: a machine without `wb` cannot commit, instead of committing unlinted files. */
export const PRE_COMMIT_HOOK = `#!/bin/sh
# Written by \`wb init --hooks\`: refuses a commit while \`wb lint\` finds errors (a secret value in a file is one).
if ! command -v wb >/dev/null 2>&1; then
  echo 'wb is not installed: install it, then commit again' >&2
  exit 1
fi
exec wb lint
`;

export function makeExecutable(path: string): void {
  chmodSync(path, 0o755);
}

/** Points git at `.githooks`. Returns false when `dir` is not a git working tree (nothing is run then). */
export function setHooksPath(dir: string): boolean {
  if (!existsSync(join(dir, '.git'))) return false;
  const r = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: dir, stdio: 'ignore' });
  return r.status === 0;
}
