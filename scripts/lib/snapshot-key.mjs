// Content key of a seed snapshot (design §4): the tier plus the git tree ids of the paths that decide what a seed produces.
// A change outside KEY_PATHS reuses the existing snapshot.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// the builder files are part of the key: a changed builder (what it scrubs, how it seeds) must make a new snapshot, not reuse an old one
export const KEY_PATHS = Object.freeze(['db', 'scripts/seed', 'apps/server/src', 'packages/types/src', 'packages/logic/src', 'packages/core/src', 'scripts/snapshot.mjs', 'scripts/lib/snapshot-build.mjs', 'examples/sample-ops', 'packages/cli/src', 'packages/config-format/src']);

/** sha256 hex over `tier\n` + the tree ids joined by `\n` + an optional `\nimport:<version>` (T2's import-mode version). */
export function snapshotKey({ tier, treeIds, importVersion }) {
  if (tier !== 't1' && tier !== 't2') throw new Error(`snapshotKey: tier must be t1 or t2, got ${tier}`);
  if (!Array.isArray(treeIds) || treeIds.length !== KEY_PATHS.length) throw new Error(`snapshotKey: treeIds needs ${KEY_PATHS.length} entries (one per KEY_PATHS)`);
  if (!treeIds.every((x) => /^([0-9a-f]{40,64}|-)$/.test(x))) throw new Error('snapshotKey: treeIds must be git object ids or -');
  if (tier === 't1' && importVersion !== undefined) throw new Error('snapshotKey: importVersion is only for t2');
  const text = `${tier}\n${treeIds.join('\n')}${importVersion === undefined ? '' : `\nimport:${importVersion}`}`;
  return crypto.createHash('sha256').update(text).digest('hex');
}

const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The git tree id of each KEY_PATHS entry at `ref`; `-` where the path does not exist there. An unknown ref or a git failure throws. */
export function treeIdsAt(ref = 'HEAD') {
  if (ref.startsWith('-')) throw new Error(`treeIdsAt: bad ref ${ref}`);
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
  } catch (e) {
    throw new Error(`treeIdsAt: cannot resolve ref ${ref}${e.code === 'ENOENT' ? ' (git not found)' : ''}`);
  }
  return KEY_PATHS.map((p) => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `${ref}:${p}`]);
    } catch (e) {
      if (e.status === 1) return '-';  // --verify --quiet: the path is absent at this ref
      throw e;
    }
  });
}
