// Thin wrapper over the pinned archify CLI. Upgrading archify means bumping ARCHIFY_VERSION and re-finalizing every diagram.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnvError } from './walk.mjs';

export const ARCHIFY_VERSION = '3.0.1';
export const TYPES = ['architecture', 'workflow', 'sequence', 'dataflow', 'lifecycle'];

// flag > $ARCHIFY_HOME > ~/.claude/skills/archify. Returns { home, bin }; throws EnvError when missing or not the pinned version.
export function resolveArchify(flag) {
  const home = path.resolve(flag || process.env.ARCHIFY_HOME || path.join(os.homedir(), '.claude', 'skills', 'archify'));
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(home, 'skill-release.json'), 'utf8')).version;
  } catch {
    throw new EnvError(`archify not found at ${home} (need ${ARCHIFY_VERSION}; set ARCHIFY_HOME or pass --archify)`);
  }
  if (version !== ARCHIFY_VERSION) throw new EnvError(`archify ${version} at ${home}, but this repo pins ${ARCHIFY_VERSION}`);
  const bin = path.join(home, 'bin', 'archify.mjs');
  if (!fs.existsSync(bin)) throw new EnvError(`archify CLI missing at ${bin}`);
  return { home, bin };
}

function run(archify, args, cwd) {
  const r = spawnSync(process.execPath, [archify.bin, ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// archify render <type> <json> <out> --quality showcase --repo-root <root>
export function render(type, json, out, root, archify) {
  return run(archify, ['render', type, json, out, '--quality', 'showcase', '--repo-root', root], root);
}

// archify finalize ... --json; the caller deletes sidecars.
export function finalize(type, json, out, root, outDir, archify) {
  return run(archify, ['finalize', type, json, out, '--repo-root', root, '--quality', 'showcase', '--json', '--out-dir', outDir], root);
}
