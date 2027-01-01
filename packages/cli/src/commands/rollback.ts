import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { isPackageFile, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from '../fs-package.ts';
import type { Io } from '../io.ts';
import { CliError, clean, type ExitCode, type Out } from '../output.ts';
import { apply } from './plan.ts';

const REF = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,199}$/;

function git(cwd: string, args: string[], maxBuffer = 1024 * 1024): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    throw new CliError(1, 'git could not answer (is the package directory in a git repository, and is the commit one of it?)', 'config');
  }
}

/**
 * `wb rollback --env <e> --to <commit>`: the package as it was at `<commit>` (`git show <commit>:<path>` for each file under the package directory)
 * goes through the same plan and apply as `wb apply`: the same checks, the same approval rule, the commit recorded on the deployment. It reads git only:
 * the working tree is never changed, and a tree with uncommitted changes is refused, so the answer to "what is deployed" stays a commit.
 */
export async function rollback(io: Io, out: Out, opts: { dir: string; env: string; to: string | undefined; accept: string[]; strict: boolean; replay?: number }): Promise<ExitCode> {
  if (opts.to === undefined || !REF.test(opts.to)) throw new CliError(1, 'wb rollback needs --to <commit> (a commit id, tag or branch name)');
  // git answers where the package is, so a symlinked path to it (or to the repository) makes no difference
  const top = git(opts.dir, ['rev-parse', '--show-toplevel']).trim();
  const prefix = git(opts.dir, ['rev-parse', '--show-prefix']).trim().replace(/\/$/, '');
  if (git(top, ['status', '--porcelain', '--untracked-files=normal']).trim() !== '') {
    throw new CliError(1, 'the working tree has uncommitted changes; commit or discard them first (a rollback deploys a commit, and leaves your files alone)', 'config');
  }
  const sha = git(top, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${opts.to}^{commit}`]).trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new CliError(1, 'that is not a commit of this repository', 'config');
  // the same files `wb apply` reads from disk: the package layout only, and only regular files (a symlink is mode 120000, a submodule 160000)
  const entries = git(top, ['ls-tree', '-r', '-z', sha, '--', prefix === '' ? '.' : prefix], 64 * 1024 * 1024).split('\0').filter(Boolean);
  const files = new Map<string, string>();
  let total = 0;
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const mode = entry.slice(0, entry.indexOf(' '));
    const full = entry.slice(tab + 1);
    if (mode !== '100644' && mode !== '100755') continue;
    const rel = prefix === '' ? full : posix.relative(prefix, full);
    if (rel.startsWith('..') || rel.startsWith('environments/') || rel.startsWith('tests/access/') || !isPackageFile(rel)) continue;
    if (files.size >= MAX_FILES) throw new CliError(1, `the package at that commit has more than ${MAX_FILES} files`, 'protocol');
    const bytes = Number(git(top, ['cat-file', '-s', `${sha}:${full}`]).trim());
    if (!(bytes <= MAX_FILE_BYTES)) throw new CliError(1, `a file of the package at that commit is larger than ${MAX_FILE_BYTES} bytes`, 'protocol');
    total += bytes;
    if (total > MAX_TOTAL_BYTES) throw new CliError(1, 'the package at that commit is larger than the CLI accepts', 'protocol');
    files.set(rel, git(top, ['show', `${sha}:${full}`], MAX_FILE_BYTES + 1024));
  }
  if (files.size === 0) throw new CliError(1, `no package files found at commit ${clean(sha.slice(0, 12))}`, 'config');
  return apply(io, out, { dir: opts.dir, env: opts.env, strict: opts.strict, accept: opts.accept, commit: sha, replay: opts.replay, files });
}
