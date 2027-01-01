import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CliError, type Out } from '../output.ts';
import { CI_WORKFLOW_PATH, githubWorkflow, HOOK_PATH, PRE_COMMIT_HOOK, setHooksPath } from './init-ci.ts';

export function init(out: Out, opts: { dir: string; server: string; workspace: string; force: boolean; ci?: string; hooks?: boolean }): void {
  const dir = resolve(opts.dir);
  if (opts.ci !== undefined && opts.ci !== 'github') throw new CliError(1, 'wb init --ci supports only: github');
  const name = basename(dir).replace(/[^A-Za-z0-9_-]/g, '-') || 'workspace';
  // --ci and --hooks on an existing package add their files and leave the package alone
  const addOnly = (opts.ci !== undefined || opts.hooks === true) && existsSync(join(dir, 'wb.yaml'));
  const files: [string, string][] = addOnly
    ? []
    : [
        ['wb.yaml', `name: ${name}\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n`],
        ['environments/dev.yaml', `key: dev\nserver: ${JSON.stringify(opts.server)}\nworkspace: ${JSON.stringify(opts.workspace)}\nlock: open\n`],
        ['workspace/settings.yaml', 'modules: []\ndefaultRoleKeys: []\n'],
      ];
  const hooks = opts.hooks === true || opts.ci !== undefined;
  if (opts.ci !== undefined) files.push([CI_WORKFLOW_PATH, githubWorkflow()]);
  if (hooks) files.push([HOOK_PATH, PRE_COMMIT_HOOK]);
  const existing = files.filter(([p]) => existsSync(join(dir, p))).map(([p]) => p);
  if (existing.length > 0 && !opts.force) throw new CliError(1, `${existing.join(', ')} already exist (use --force to overwrite)`);
  for (const [p, text] of files) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
    if (p === HOOK_PATH) chmodSync(join(dir, p), 0o755);
  }
  const hooksSet = hooks ? setHooksPath(dir) : false;
  const next = hooks && !hooksSet ? ['Not a git repository yet: after git init run `git config core.hooksPath .githooks` to turn the pre-commit hook on.'] : [];
  if (opts.ci !== undefined) {
    next.push('Set WB_API_KEY_QA and WB_API_KEY_PROD as repository secrets (plan-only keys: config:read, config:plan) and again as secrets of the qa and prod environments (keys that also have config:apply); set the variables WB_SERVER_QA and WB_SERVER_PROD.');
    next.push('Prod is gated by the gate inside the pinned @wb/cli package: an admin comments `wb-plan-approved <plan-id> <sha>` on the merged pull request, then re-runs deploy-prod (each merge shows a failed deploy-prod until then). No environment reviewer is needed.');
    next.push('Protect the gate: limit the deployment branches of the prod and qa environments to main, protect main with required review, and put .github/** under an admin CODEOWNER. Each of these needs a paid plan on private repositories; if your plan has none, keep the apply keys out of repository-level secrets (only the prod and qa environments hold them).');
  }
  else if (!addOnly) next.push('Next: wb login --env dev, then wb pull.');
  out.result({ command: 'init', dir, written: files.map(([p]) => p), hooksPath: hooksSet }, [`Initialised ${dir}`, ...files.map(([p]) => `  wrote ${p}`), ...next]);
}
