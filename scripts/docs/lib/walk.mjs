// File listing for docs checks: git's view of the repo (tracked plus untracked-not-ignored), minus docs/internal/.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class EnvError extends Error {}

export function git(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (e.code === 'ENOENT') throw new EnvError('git is not available');
    throw new EnvError(`not a git repository: ${root}`);
  }
}

export function listFiles(root) {
  git(root, ['rev-parse', '--is-inside-work-tree']);
  const out = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const seen = new Set();
  for (const f of out.split('\0')) {
    if (!f || seen.has(f)) continue;
    if (f === 'docs/internal' || f.startsWith('docs/internal/')) continue;
    if (!fs.existsSync(path.join(root, f))) continue; // deleted in the working tree, still in the index
    seen.add(f);
  }
  return [...seen].sort();
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|ico|pdf|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|mp[34]|webm|mov|wasm|sqlite|db)$/i;
export const isBinaryPath = (p) => BINARY_EXT.test(p);

// Reads a text file; null for binary files.
export function readText(root, p) {
  if (isBinaryPath(p)) return null;
  const buf = fs.readFileSync(path.join(root, p));
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

// `<pattern>  # reason, owner` lines. Patterns: exact path, `dir/` or `dir/**` prefix, `*` within a segment, `**` across segments.
export function parseList(text) {
  return (text ?? '')
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

export function matchesAny(patterns, p) {
  return patterns.some((pat) => {
    if (pat.endsWith('/')) return p.startsWith(pat);
    const re = new RegExp(
      '^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*') + '(/.*)?$',
    );
    return re.test(p);
  });
}
