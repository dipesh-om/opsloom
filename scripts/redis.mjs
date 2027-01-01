#!/usr/bin/env node
// Redis sidecar for a track stack (Supabase reduction §14.2): one `redis:7` container beside the track's database.
//
//   node scripts/redis.mjs up <port-base>      start it on 127.0.0.1:<base>79 (AOF everysec, noeviction); prints REDIS_URL
//   node scripts/redis.mjs down <port-base>    stop and remove it
//   node scripts/redis.mjs status <port-base>  running / stopped / absent, and the URL
//
// The container is `wb-<worktree directory>-redis`, labelled `wb.redis-sidecar`. A container with that name that lacks
// the label is never touched. DOCKER overrides the CLI (e.g. DOCKER="sudo -n docker").

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseConflict, containerName, isOurs, portForBase, runArgs, urlFor } from './lib/redis-sidecar.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [dockerBin, ...dockerPre] = (process.env.DOCKER || 'docker').split(/\s+/);
const docker = (...args) => execFileSync(dockerBin, [...dockerPre, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** `{ state, labels }` of the named container, or null when it does not exist. */
function inspect(name) {
  try {
    const [c] = JSON.parse(docker('inspect', '--type', 'container', name));
    return { state: c.State.Running ? 'running' : 'stopped', labels: c.Config.Labels ?? {} };
  } catch (e) {
    if (/No such (object|container)/i.test(String(e.stderr))) return null;
    throw e;
  }
}

function main(argv) {
  const [cmd, base] = argv;
  if (!['up', 'down', 'status'].includes(cmd) || !base) {
    console.error('usage: node scripts/redis.mjs up|down|status <port-base>');
    return 2;
  }
  const name = containerName(path.basename(root));
  const port = portForBase(base);
  const found = inspect(name);
  if (found && !isOurs(found.labels, name)) {
    console.error(`refusing: container ${name} exists but was not created by scripts/redis.mjs (no wb.redis-sidecar label)`);
    return 1;
  }
  if (cmd === 'status') {
    console.log(`${name}: ${found ? found.state : 'absent'} ${urlFor(port)}`);
    return 0;
  }
  if (cmd === 'down') {
    if (found) docker('rm', '-f', '-v', name);
    console.log(`${name}: removed`);
    return 0;
  }
  const conflict = found && baseConflict(found.labels, name, base);
  if (conflict) {
    console.error(conflict);
    return 1;
  }
  if (!found) docker(...runArgs({ name, port, base }));
  else if (found.state !== 'running') docker('start', name);
  console.log(`REDIS_URL=${urlFor(port)}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
